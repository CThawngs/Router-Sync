/**
 * C185 §4 — Red-First suite for Draft PR A9:
 * Pre-write paid-step detector guard in `tick --mode auto-safe`:
 *  (a) Managed combo containing Group (iii) paid steps (bare & prefixed L2 keys, including
 *      `openrouter/google/...` with L2 `provider: 'google'`) -> 0 router writes across Block 1 &
 *      Branch 2, paid steps untouched, `frozen === false`, deduplicated `[PAID-STEP-DETECTED]` +
 *      `[AUTO-SAFE-NOT-RUN] PAID_STEP_PRESENT`.
 *  (b) Removing the paid steps from the combo -> normal `auto-safe` writes immediately resume.
 *  (c) Free-tier quota provider steps (`gemini`, `google`, `groq`, `cohere`) with L2 price > 0 ->
 *      no `[PAID-STEP-DETECTED]` or `PAID_STEP_PRESENT`, normal `auto-safe` writes proceed.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { appendApplyReceipt, appendResearchEvidence, readApplyHistory, readFreezeState } from '@routersync/core';
import { runConsentGrantCommand } from '../src/commands/consent.js';
import { runTickCommand } from '../src/commands/tick.js';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const SCHEMA = `
  CREATE TABLE _meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE combos (id TEXT PRIMARY KEY, name TEXT UNIQUE NOT NULL, kind TEXT, models TEXT NOT NULL, createdAt TEXT NOT NULL, updatedAt TEXT NOT NULL);
  CREATE TABLE kv (scope TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY (scope, key));
  CREATE TABLE providerConnections (id TEXT PRIMARY KEY, provider TEXT NOT NULL, authType TEXT NOT NULL, name TEXT, email TEXT, priority INTEGER, isActive INTEGER DEFAULT 1, data TEXT NOT NULL, createdAt TEXT NOT NULL, updatedAt TEXT NOT NULL);
  CREATE TABLE providerNodes (id TEXT PRIMARY KEY, type TEXT, name TEXT, data TEXT NOT NULL, createdAt TEXT NOT NULL, updatedAt TEXT NOT NULL);
  CREATE TABLE settings (id INTEGER PRIMARY KEY CHECK (id = 1), data TEXT NOT NULL);
`;
const T0 = '2026-12-01T00:00:00.000Z';
const NOW_MS = Date.parse('2026-12-19T02:00:00.000Z');
const COMBO = '9Router-Agent';
const BARE_PAID_ID = 'google/gemini-helium';
const PREFIXED_PAID_ID = 'anthropic/claude-opus-paid';
const NEW_FREE_OR_ID = 'qwen/qwen3-coder-new:free';
const DEPRECATED_OR_ID = 'legacy/retired-free:free';
const DIRS: string[] = [];

interface InboxItem { id: string; title: string; type: string; body: string; label?: string }

afterEach(() => {
  process.exitCode = 0;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  while (DIRS.length) fs.rmSync(DIRS.pop()!, { recursive: true, force: true });
});

function readComboModels(dbPath: string, comboName = COMBO): string[] {
  const db = new Database(dbPath, { readonly: true });
  try {
    return JSON.parse((db.prepare('SELECT models FROM combos WHERE name = ?').get(comboName) as { models: string }).models) as string[];
  } finally {
    db.close();
  }
}

function writeComboModels(dbPath: string, models: string[], comboName = COMBO): void {
  const db = new Database(dbPath);
  try {
    db.prepare('UPDATE combos SET models = ? WHERE name = ?').run(JSON.stringify(models), comboName);
  } finally {
    db.close();
  }
}

function readInbox(stateDir: string): InboxItem[] {
  const p = path.join(stateDir, 'inbox.json');
  return fs.existsSync(p) ? ((JSON.parse(fs.readFileSync(p, 'utf8')) as { items?: InboxItem[] }).items ?? []) : [];
}

const jsonResp = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
const urlOf = (input: RequestInfo | URL) => (typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);

async function buildSandbox(initialSteps: string[]) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rs-c185-a9-'));
  DIRS.push(root);
  const [stateDir, home, cfgHome, routerDir, backupsDir] = ['state', 'home', 'cfg', 'router', 'backups'].map((n) => path.join(root, n));
  for (const d of [stateDir, home, path.join(cfgHome, 'routersync'), routerDir, backupsDir]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(cfgHome, 'routersync', 'ranking.yaml'), 'version: 1\n', 'utf8');
  const dbPath = path.join(routerDir, 'data.sqlite');

  for (const [k, v] of Object.entries({
    ROUTERSYNC_STATE_DIR: stateDir, ROUTERSYNC_HOME: home, HOME: home, USERPROFILE: home, APPDATA: cfgHome, XDG_CONFIG_HOME: cfgHome,
    LOCALAPPDATA: path.join(root, 'localappdata'), XDG_STATE_HOME: path.join(root, 'xdg-state'),
    ROUTERSYNC_9ROUTER_DB: dbPath, ROUTERSYNC_OMNIROUTE_DB: path.join(routerDir, 'absent-omni.sqlite'),
  })) vi.stubEnv(k, v);

  const db = new Database(dbPath);
  db.exec(SCHEMA);
  db.prepare("INSERT INTO _meta VALUES ('appVersion','0.6.2')").run();
  db.prepare('INSERT INTO settings VALUES (1, ?)').run('{}');
  db.prepare('INSERT INTO providerConnections VALUES (?,?,?,?,?,?,?,?,?,?)').run(
    'pc-or', 'openrouter', 'apikey', 'OpenRouter', 'or@example.invalid', 1, 1,
    '{"baseUrl":"https://openrouter.ai/api/v1","apiKey":"or_dummy_test"}', T0, T0
  );
  db.prepare('INSERT INTO combos VALUES (?,?,?,?,?,?)').run('c1', COMBO, null, JSON.stringify(initialSteps), T0, T0);
  db.close();

  const configPath = path.join(routerDir, 'routersync.yaml');
  fs.writeFileSync(
    configPath,
    `version: 1\nadopt:\n  - router: 9router\n    name: ${COMBO}\n    mode: guard\nrouters:\n  - id: nine\n    adapter: 9router\n    isolated: true\n    baseUrl: http://127.0.0.1:9\n    db:\n      path: ${JSON.stringify(dbPath)}\n    reload:\n      type: none\n`,
    'utf8'
  );

  const target = `router:9router/${COMBO}`;
  appendApplyReceipt(stateDir, {
    target, planHash: 'c'.repeat(64), appliedAt: T0, appliedAtLevel: 'propose', authorizedVia: 'interactive-tty',
    success: true, readBackVerified: true, readBackLevel: 'db-only', rolledBack: false,
    snapshotOrBackupRef: 'fixture-snapshot', build: 'test-build', operation: 'c185-a9-fixture',
    source: 'routersync-test', sourceOrigin: 'verified',
  }, { allowSyntheticFixture: true });
  await runConsentGrantCommand({ target, level: 'auto-safe', stateDir, isTTY: true, promptFn: async () => 'consent', json: true, nowMs: NOW_MS - 300_000 });

  return { root, stateDir, dbPath, configPath, backupsDir };
}

function writeFreshL2Cache(stateDir: string, atMs: number, models: Record<string, unknown>): void {
  fs.writeFileSync(path.join(stateDir, 'l2-cache.json'), JSON.stringify({ version: 1, updatedAt: new Date(atMs - 30_000).toISOString(), models }), 'utf8');
}

function makeOpenRouterCatalogFetch(freeCandidateId: string, extraBareIds: string[]) {
  return async (input: RequestInfo | URL) => {
    if (!urlOf(input).includes('openrouter.ai')) return jsonResp({});
    const toRow = (id: string) => ({
      id, name: id, context_length: 131072, pricing: { prompt: '0', completion: '0' },
      architecture: { input_modalities: ['text'], output_modalities: ['text'] },
    });
    return jsonResp({ data: [toRow(freeCandidateId), ...extraBareIds.map(toRow)] });
  };
}

describe('C185 §4 (A9): pre-write paid-step detector guard in auto-safe mode', () => {
  it('(a) & (b) blocks all auto-safe router writes (Block 1 & Branch 2) without removing paid steps or freezing when Group (iii) paid steps exist, dedupes inbox alerts, and resumes writes once removed', async () => {
    const keepIds = Array.from({ length: 9 }, (_, i) => `keep-${i + 1}:free`);
    const initialSteps = [...keepIds.map((id) => `openrouter/${id}`), `openrouter/${DEPRECATED_OR_ID}`, `openrouter/${BARE_PAID_ID}`, `openrouter/${PREFIXED_PAID_ID}`];
    const { stateDir, dbPath, configPath, backupsDir } = await buildSandbox(initialSteps);
    const liveBareIds = [...keepIds, BARE_PAID_ID, PREFIXED_PAID_ID];

    await runTickCommand({
      configPath, stateDir, backupsDir, mode: 'observe', nowMs: NOW_MS - 120_000, minScanIntervalMs: 0, json: true,
      fetchFn: makeOpenRouterCatalogFetch('keep-1:free', [...liveBareIds.slice(1), DEPRECATED_OR_ID]),
    });
    appendResearchEvidence(stateDir, {
      provider: 'openrouter', modelId: DEPRECATED_OR_ID, verdict: 'deprecated',
      url: 'https://openrouter.ai/docs/models', quote: 'Model retired.',
      publishedAt: '2026-12-10T00:00:00.000Z', shutdownDate: '2026-12-10',
      submittedAt: new Date(NOW_MS - 90_000).toISOString(), claimedSourceTier: 'official', submittedVia: 'mcp',
    });

    const l2Models = {
      'keep-1:free': { id: 'keep-1:free', price: 0, isZeroPriceHidden: false, source: 'both' },
      [BARE_PAID_ID]: { id: 'gemini-helium', provider: 'google', price: 9, inputPrice: 1.5, outputPrice: 7.5, isZeroPriceHidden: false, source: 'models.dev' },
      [`openrouter/${PREFIXED_PAID_ID}`]: { id: PREFIXED_PAID_ID, provider: 'openrouter', price: 15, isZeroPriceHidden: false, source: 'openrouter' },
      [NEW_FREE_OR_ID]: { id: NEW_FREE_OR_ID, price: 0, isZeroPriceHidden: false, source: 'both' },
    };

    const receiptsBefore = readApplyHistory(stateDir).receipts.length;
    for (const tickMs of [NOW_MS - 60_000, NOW_MS]) {
      writeFreshL2Cache(stateDir, tickMs, l2Models);
      await runTickCommand({
        configPath, stateDir, backupsDir, mode: 'auto-safe', nowMs: tickMs, minScanIntervalMs: 0, json: true,
        fetchFn: makeOpenRouterCatalogFetch(NEW_FREE_OR_ID, liveBareIds),
      });
    }

    expect(readComboModels(dbPath)).toEqual(initialSteps);
    expect(readComboModels(dbPath)).toContain(`openrouter/${BARE_PAID_ID}`);
    expect(readComboModels(dbPath)).toContain(`openrouter/${PREFIXED_PAID_ID}`);
    expect(readComboModels(dbPath)).not.toContain(`openrouter/${NEW_FREE_OR_ID}`);
    expect(readApplyHistory(stateDir).receipts.length).toBe(receiptsBefore);
    expect(readFreezeState(stateDir).frozen).toBe(false);

    const inboxAfterBlocked = readInbox(stateDir);
    const barePaidAlerts = inboxAfterBlocked.filter((i) => i.id === `paid-step-detected-${COMBO}-openrouter/${BARE_PAID_ID}`);
    const prefixedPaidAlerts = inboxAfterBlocked.filter((i) => i.id === `paid-step-detected-${COMBO}-openrouter/${PREFIXED_PAID_ID}`);
    const notRunAlerts = inboxAfterBlocked.filter((i) => i.id === 'auto-safe-not-run-PAID_STEP_PRESENT' && i.title === '[AUTO-SAFE-NOT-RUN] PAID_STEP_PRESENT');
    expect(barePaidAlerts).toHaveLength(1);
    expect(barePaidAlerts[0]?.title).toContain('[PAID-STEP-DETECTED]');
    expect(barePaidAlerts[0]?.body).not.toContain('or_dummy_test');
    expect(prefixedPaidAlerts).toHaveLength(1);
    expect(prefixedPaidAlerts[0]?.title).toContain('[PAID-STEP-DETECTED]');
    expect(notRunAlerts).toHaveLength(1);
    expect(notRunAlerts[0]).toMatchObject({ label: 'AUTO-SAFE-NOT-RUN', type: 'warning' });

    // (b) Once paid steps are removed from the combo, normal auto-safe writes immediately resume
    writeComboModels(dbPath, initialSteps.filter((s) => s !== `openrouter/${BARE_PAID_ID}` && s !== `openrouter/${PREFIXED_PAID_ID}`));
    writeFreshL2Cache(stateDir, NOW_MS + 60_000, l2Models);
    await runTickCommand({
      configPath, stateDir, backupsDir, mode: 'auto-safe', nowMs: NOW_MS + 60_000, minScanIntervalMs: 0, json: true,
      fetchFn: makeOpenRouterCatalogFetch(NEW_FREE_OR_ID, liveBareIds),
    });

    const modelsAfterResume = readComboModels(dbPath);
    expect(modelsAfterResume).toContain(`openrouter/${NEW_FREE_OR_ID}`);
    expect(modelsAfterResume).not.toContain(`openrouter/${DEPRECATED_OR_ID}`);
    expect(readApplyHistory(stateDir).receipts.length).toBeGreaterThan(receiptsBefore);
  });

  it('(c) allows normal auto-safe writes when L2 price > 0 steps belong to free-tier quota providers (gemini, google, groq, cohere)', async () => {
    const quotaSteps = ['openrouter/keep-1:free', 'openrouter/keep-2:free', 'gemini/gemini-2.5-pro', 'google/gemini-2.5-flash', 'groq/llama-3.3-70b-versatile', 'cohere/command-a-03-2025'];
    const { stateDir, dbPath, configPath, backupsDir } = await buildSandbox(quotaSteps);

    writeFreshL2Cache(stateDir, NOW_MS, {
      'keep-1:free': { id: 'keep-1:free', price: 0, isZeroPriceHidden: false, source: 'both' },
      'keep-2:free': { id: 'keep-2:free', price: 0, isZeroPriceHidden: false, source: 'both' },
      'gemini/gemini-2.5-pro': { id: 'gemini-2.5-pro', provider: 'gemini', price: 11.25, isZeroPriceHidden: false, source: 'models.dev' },
      'google/gemini-2.5-flash': { id: 'gemini-2.5-flash', provider: 'google', price: 2.8, isZeroPriceHidden: false, source: 'models.dev' },
      'groq/llama-3.3-70b-versatile': { id: 'llama-3.3-70b-versatile', provider: 'groq', price: 1.38, isZeroPriceHidden: false, source: 'models.dev' },
      'cohere/command-a-03-2025': { id: 'command-a-03-2025', provider: 'cohere', price: 12.5, isZeroPriceHidden: false, source: 'models.dev' },
      [NEW_FREE_OR_ID]: { id: NEW_FREE_OR_ID, price: 0, isZeroPriceHidden: false, source: 'both' },
    });

    await runTickCommand({
      configPath, stateDir, backupsDir, mode: 'auto-safe', nowMs: NOW_MS, minScanIntervalMs: 0, json: true,
      fetchFn: makeOpenRouterCatalogFetch(NEW_FREE_OR_ID, ['keep-1:free', 'keep-2:free']),
    });

    const afterModels = readComboModels(dbPath);
    expect(afterModels).toContain(`openrouter/${NEW_FREE_OR_ID}`);
    for (const kept of quotaSteps) expect(afterModels).toContain(kept);

    const inbox = readInbox(stateDir);
    expect(inbox.some((i) => i.title.includes('[PAID-STEP-DETECTED]'))).toBe(false);
    expect(inbox.some((i) => i.title.includes('PAID_STEP_PRESENT'))).toBe(false);
    expect(readFreezeState(stateDir).frozen).toBe(false);
  });
});
