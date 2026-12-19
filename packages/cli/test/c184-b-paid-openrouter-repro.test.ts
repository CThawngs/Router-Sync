/**
 * C184 §4(B) + C185 §2g — Red-First suite for Hotfix A8:
 * Positive free-price proof ONLY for newly added `auto-safe` steps:
 *  1. L2 price > 0 NOT added (including free-tier quota providers §2d)
 *  2. Missing L2 entry NOT added (both `freeOnly: false` and `freeOnly: true`, plus single-source/hidden-zero)
 *  3. `~...` and `/~...` aliases NOT added
 *  4. L2 price === 0 + `source === 'both'` + `!isZeroPriceHidden` IS added
 *  5. `ev.official?.verdict === 'pricing_confirmed'` IS added
 *  6. Both bare key (`<id>`) AND prefixed key (`<provider>/<id>`) L2 lookups work
 *  7. Skipped action emits `AUTO-SAFE-SKIPPED` with `PRICE_UNPROVEN` once (deduped), no freeze, existing steps preserved (§2e)
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { appendApplyReceipt, appendResearchEvidence, readFreezeState } from '@routersync/core';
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
const NOW_MS = Date.parse('2026-12-19T00:00:00.000Z');
const COMBO_NULL = '9Router-Agent';
const COMBO_FREE = '9Router-Free';
const PAID_REGULAR = 'google/gemini-helium';
const PAID_TILDE_ALIAS = '~google/gemini-helium-latest';
const DIRS: string[] = [];

interface InboxItem { id: string; title: string; type: string; body: string; label?: string }

afterEach(() => {
  process.exitCode = 0;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  while (DIRS.length) fs.rmSync(DIRS.pop()!, { recursive: true, force: true });
});

function readComboModels(dbPath: string, comboName = COMBO_NULL): string[] {
  const db = new Database(dbPath, { readonly: true });
  try {
    return JSON.parse((db.prepare('SELECT models FROM combos WHERE name = ?').get(comboName) as { models: string }).models) as string[];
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

async function buildFixture(opts: { includeFreeCombo?: boolean; includeGroq?: boolean; legacyUnpricedInNullCombo?: boolean } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rs-c185-a8-'));
  DIRS.push(root);
  const [stateDir, home, cfgHome, routerDir] = ['state', 'home', 'cfg', 'router'].map((n) => path.join(root, n));
  for (const d of [stateDir, home, path.join(cfgHome, 'routersync'), routerDir]) fs.mkdirSync(d, { recursive: true });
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
  const insConn = db.prepare('INSERT INTO providerConnections VALUES (?,?,?,?,?,?,?,?,?,?)');
  insConn.run('pc-or', 'openrouter', 'apikey', 'OpenRouter', 'or@example.invalid', 1, 1, '{"baseUrl":"https://openrouter.ai/api/v1","apiKey":"or_dummy_test"}', T0, T0);
  if (opts.includeGroq) {
    insConn.run('pc-groq', 'groq', 'apikey', 'Groq', 'groq@example.invalid', 2, 1, '{"baseUrl":"https://api.groq.com/openai/v1","apiKey":"gsk_dummy_test"}', T0, T0);
  }
  const baseSteps = [
    'openrouter/keep-1:free',
    'openrouter/keep-2:free',
    ...(opts.includeGroq ? ['groq/keep-g'] : []),
  ];
  const nullComboSteps = opts.legacyUnpricedInNullCombo ? [...baseSteps, 'openrouter/legacy-unpriced-existing'] : baseSteps;
  db.prepare('INSERT INTO combos VALUES (?,?,?,?,?,?)').run('c1', COMBO_NULL, null, JSON.stringify(nullComboSteps), T0, T0);
  if (opts.includeFreeCombo) {
    db.prepare('INSERT INTO combos VALUES (?,?,?,?,?,?)').run('c2', COMBO_FREE, 'free', JSON.stringify(baseSteps), T0, T0);
  }
  db.close();

  const comboNames = [COMBO_NULL, ...(opts.includeFreeCombo ? [COMBO_FREE] : [])];
  const adoptYaml = comboNames.map((n) => `  - router: 9router\n    name: ${n}\n    mode: guard`).join('\n');
  const configPath = path.join(routerDir, 'routersync.yaml');
  fs.writeFileSync(
    configPath,
    `version: 1\nadopt:\n${adoptYaml}\nrouters:\n  - id: nine\n    adapter: 9router\n    isolated: true\n    baseUrl: http://127.0.0.1:9\n    db:\n      path: ${JSON.stringify(dbPath)}\n    reload:\n      type: none\n`,
    'utf8'
  );

  for (const name of comboNames) {
    const target = `router:9router/${name}`;
    appendApplyReceipt(stateDir, {
      target, planHash: 'b'.repeat(64), appliedAt: T0, appliedAtLevel: 'propose', authorizedVia: 'interactive-tty',
      success: true, readBackVerified: true, readBackLevel: 'db-only', rolledBack: false,
      snapshotOrBackupRef: 'fixture-snapshot', build: 'test-build', operation: 'c185-a8-fixture',
      source: 'routersync-test', sourceOrigin: 'verified',
    }, { allowSyntheticFixture: true });
    await runConsentGrantCommand({ target, level: 'auto-safe', stateDir, isTTY: true, promptFn: async () => 'consent', json: true, nowMs: NOW_MS - 120_000 });
  }

  return { root, stateDir, dbPath, configPath };
}

function writeFreshL2Cache(stateDir: string, nowMs: number, extraModels: Record<string, unknown>) {
  fs.writeFileSync(path.join(stateDir, 'l2-cache.json'), JSON.stringify({
    version: 1,
    updatedAt: new Date(nowMs - 30_000).toISOString(),
    models: {
      'keep-1:free': { id: 'keep-1:free', price: 0, isZeroPriceHidden: false, source: 'both' },
      'keep-2:free': { id: 'keep-2:free', price: 0, isZeroPriceHidden: false, source: 'both' },
      'groq/keep-g': { id: 'keep-g', provider: 'groq', price: 0, isZeroPriceHidden: false, source: 'both' },
      ...extraModels,
    },
  }), 'utf8');
}

describe('C184 §4(B) & C185 §2g: positive free-price proof for auto-safe ADD_MODEL', () => {
  it('(1) excludes paid OpenRouter L1 delta models (google/gemini-helium & ~google/gemini-helium-latest) when combos.kind is null', async () => {
    const { stateDir, dbPath, configPath } = await buildFixture();
    await runTickCommand({
      configPath, stateDir, mode: 'observe', nowMs: NOW_MS - 3_600_000, minScanIntervalMs: 0, json: true,
      fetchFn: async (input) => (urlOf(input).includes('openrouter.ai') ? jsonResp({ data: [{ id: 'keep-1:free' }, { id: 'keep-2:free' }] }) : jsonResp({})),
    });
    writeFreshL2Cache(stateDir, NOW_MS, {
      [PAID_REGULAR]: { id: PAID_REGULAR, price: 9, inputPrice: 1.5, outputPrice: 7.5, isZeroPriceHidden: false, source: 'openrouter' },
      [PAID_TILDE_ALIAS]: { id: PAID_TILDE_ALIAS, price: 9, inputPrice: 1.5, outputPrice: 7.5, isZeroPriceHidden: false, source: 'openrouter' },
    });
    await runTickCommand({
      configPath, stateDir, mode: 'auto-safe', nowMs: NOW_MS, minScanIntervalMs: 0, json: true,
      fetchFn: async (input) => (urlOf(input).includes('openrouter.ai')
        ? jsonResp({ data: [{ id: 'keep-1:free' }, { id: 'keep-2:free' }, { id: PAID_REGULAR }, { id: PAID_TILDE_ALIAS }] })
        : jsonResp({})),
    });
    const afterModels = readComboModels(dbPath);
    expect(afterModels).not.toContain(`openrouter/${PAID_REGULAR}`);
    expect(afterModels).not.toContain(`openrouter/${PAID_TILDE_ALIAS}`);
  });

  it('(2) blocks missing-L2 (freeOnly=false & freeOnly=true), single-source/hidden $0, free-tier L2>0 (§2d), and ~/~ aliases while preserving legacy unpriced steps (§2e)', async () => {
    const { stateDir, dbPath, configPath } = await buildFixture({ includeFreeCombo: true, includeGroq: true, legacyUnpricedInNullCombo: true });
    const baseOr = ['keep-1:free', 'keep-2:free', 'legacy-unpriced-existing'];
    await runTickCommand({
      configPath, stateDir, mode: 'observe', nowMs: NOW_MS - 3_600_000, minScanIntervalMs: 0, json: true,
      fetchFn: async (input) => {
        const u = urlOf(input);
        if (u.includes('openrouter.ai')) return jsonResp({ data: baseOr.map((id) => ({ id })) });
        if (u.includes('api.groq.com')) return jsonResp({ data: [{ id: 'keep-g' }] });
        return jsonResp({});
      },
    });
    writeFreshL2Cache(stateDir, NOW_MS, {
      'a-paid/model': { id: 'a-paid/model', price: 5, isZeroPriceHidden: false, source: 'both' },
      'c-single/openrouter-only': { id: 'c-single/openrouter-only', price: 0, isZeroPriceHidden: false, source: 'openrouter' },
      'd-hidden/zero-hidden': { id: 'd-hidden/zero-hidden', price: 0, isZeroPriceHidden: true, source: 'both' },
      '~tilde/even-if-free': { id: '~tilde/even-if-free', price: 0, isZeroPriceHidden: false, source: 'both' },
      'vendor/~nested-tilde': { id: 'vendor/~nested-tilde', price: 0, isZeroPriceHidden: false, source: 'both' },
      'groq/groq-quota-paid': { id: 'groq-quota-paid', provider: 'groq', price: 0.59, isZeroPriceHidden: false, source: 'both' },
      'z-valid/both-free': { id: 'z-valid/both-free', price: 0, isZeroPriceHidden: false, source: 'both' },
    });
    const deltaOr = [...baseOr, 'a-paid/model', 'b-missing/no-l2', 'c-single/openrouter-only', 'd-hidden/zero-hidden', '~tilde/even-if-free', 'vendor/~nested-tilde', 'z-valid/both-free'];
    await runTickCommand({
      configPath, stateDir, mode: 'auto-safe', nowMs: NOW_MS, minScanIntervalMs: 0, json: true,
      fetchFn: async (input) => {
        const u = urlOf(input);
        if (u.includes('openrouter.ai')) return jsonResp({ data: deltaOr.map((id) => ({ id })) });
        if (u.includes('api.groq.com')) return jsonResp({ data: [{ id: 'keep-g' }, { id: 'groq-quota-paid' }] });
        return jsonResp({});
      },
    });

    for (const combo of [COMBO_NULL, COMBO_FREE]) {
      const models = readComboModels(dbPath, combo);
      expect(models).toContain('openrouter/z-valid/both-free');
      for (const forbidden of [
        'openrouter/a-paid/model',
        'openrouter/b-missing/no-l2',
        'openrouter/c-single/openrouter-only',
        'openrouter/d-hidden/zero-hidden',
        'openrouter/~tilde/even-if-free',
        'openrouter/vendor/~nested-tilde',
        'groq/groq-quota-paid',
      ]) {
        expect(models).not.toContain(forbidden);
      }
    }
    expect(readComboModels(dbPath, COMBO_NULL)).toContain('openrouter/legacy-unpriced-existing');
  });

  it('(3) adds models proven free via bare L2 key, prefixed L2 key (price=0, source=both, !isZeroPriceHidden), or official pricing_confirmed evidence', async () => {
    const { stateDir, dbPath, configPath } = await buildFixture({ includeFreeCombo: true, includeGroq: true });
    await runTickCommand({
      configPath, stateDir, mode: 'observe', nowMs: NOW_MS - 3_600_000, minScanIntervalMs: 0, json: true,
      fetchFn: async (input) => {
        const u = urlOf(input);
        if (u.includes('openrouter.ai')) return jsonResp({ data: [{ id: 'keep-1:free' }, { id: 'keep-2:free' }] });
        if (u.includes('api.groq.com')) return jsonResp({ data: [{ id: 'keep-g' }] });
        return jsonResp({});
      },
    });

    appendResearchEvidence(stateDir, {
      provider: 'openrouter',
      modelId: 'vendor/official-confirmed-free',
      verdict: 'pricing_confirmed',
      pricingTier: 'free',
      url: 'https://openrouter.ai/docs/models',
      quote: 'Official pricing confirmed $0/$0.',
      submittedAt: new Date(NOW_MS - 10_000).toISOString(),
      claimedSourceTier: 'official',
      submittedVia: 'mcp',
    });

    writeFreshL2Cache(stateDir, NOW_MS, {
      'bare/verified-free': { id: 'bare/verified-free', price: 0, isZeroPriceHidden: false, source: 'both' },
      'groq/prefixed-verified-free': { id: 'prefixed-verified-free', provider: 'groq', price: 0, isZeroPriceHidden: false, source: 'both' },
      'openrouter/prefixed/paid-block': { id: 'prefixed/paid-block', provider: 'openrouter', price: 3, isZeroPriceHidden: false, source: 'both' },
    });

    await runTickCommand({
      configPath, stateDir, mode: 'auto-safe', nowMs: NOW_MS, minScanIntervalMs: 0, json: true,
      fetchFn: async (input) => {
        const u = urlOf(input);
        if (u.includes('openrouter.ai')) {
          return jsonResp({ data: ['keep-1:free', 'keep-2:free', 'bare/verified-free', 'vendor/official-confirmed-free', 'prefixed/paid-block'].map((id) => ({ id })) });
        }
        if (u.includes('api.groq.com')) return jsonResp({ data: [{ id: 'keep-g' }, { id: 'prefixed-verified-free' }] });
        return jsonResp({});
      },
    });

    for (const combo of [COMBO_NULL, COMBO_FREE]) {
      const models = readComboModels(dbPath, combo);
      expect(models).toContain('openrouter/bare/verified-free');
      expect(models).toContain('groq/prefixed-verified-free');
      expect(models).toContain('openrouter/vendor/official-confirmed-free');
      expect(models).not.toContain('openrouter/prefixed/paid-block');
    }
  });

  it('(4) emits AUTO-SAFE-SKIPPED with PRICE_UNPROVEN once per skipped step (deduped across combos & ticks) without failing or freezing', async () => {
    const { stateDir, dbPath, configPath } = await buildFixture({ includeFreeCombo: true });
    const runBaseline = (atMs: number) =>
      runTickCommand({
        configPath, stateDir, mode: 'observe', nowMs: atMs, minScanIntervalMs: 0, json: true,
        fetchFn: async (input) => (urlOf(input).includes('openrouter.ai') ? jsonResp({ data: [{ id: 'keep-1:free' }, { id: 'keep-2:free' }] }) : jsonResp({})),
      });

    await runBaseline(NOW_MS - 7_200_000);
    writeFreshL2Cache(stateDir, NOW_MS - 3_600_000, {
      'vendor/paid-skip': { id: 'vendor/paid-skip', price: 4, isZeroPriceHidden: false, source: 'openrouter' },
      'vendor/ok-both-zero': { id: 'vendor/ok-both-zero', price: 0, isZeroPriceHidden: false, source: 'both' },
    });

    const deltaFetch = async (input: RequestInfo | URL) =>
      urlOf(input).includes('openrouter.ai')
        ? jsonResp({ data: ['keep-1:free', 'keep-2:free', 'vendor/unproven-skip', 'vendor/paid-skip', 'vendor/ok-both-zero'].map((id) => ({ id })) })
        : jsonResp({});

    const sum1 = await runTickCommand({ configPath, stateDir, mode: 'auto-safe', nowMs: NOW_MS - 3_600_000, minScanIntervalMs: 0, json: true, fetchFn: deltaFetch });
    expect(sum1.effectiveMode).toBe('auto-safe');

    // Clear graceAbsent across 2 observe scans and re-trigger same unproven/paid L1 delta on a 2nd auto-safe tick to verify cross-tick dedup
    await runBaseline(NOW_MS - 2_400_000);
    await runBaseline(NOW_MS - 1_800_000);
    writeFreshL2Cache(stateDir, NOW_MS, {
      'vendor/paid-skip': { id: 'vendor/paid-skip', price: 4, isZeroPriceHidden: false, source: 'openrouter' },
      'vendor/ok-both-zero': { id: 'vendor/ok-both-zero', price: 0, isZeroPriceHidden: false, source: 'both' },
    });
    const sum2 = await runTickCommand({ configPath, stateDir, mode: 'auto-safe', nowMs: NOW_MS, minScanIntervalMs: 0, json: true, fetchFn: deltaFetch });
    expect(sum2.effectiveMode).toBe('auto-safe');
    expect(readFreezeState(stateDir).frozen).toBe(false);
    expect(readComboModels(dbPath, COMBO_NULL)).toContain('openrouter/vendor/ok-both-zero');

    const inbox = readInbox(stateDir);
    const skippedUnproven = inbox.filter((i) => i.title.includes('AUTO-SAFE-SKIPPED') && i.title.includes('PRICE_UNPROVEN') && i.title.includes('openrouter/vendor/unproven-skip'));
    const skippedPaid = inbox.filter((i) => i.title.includes('AUTO-SAFE-SKIPPED') && i.title.includes('PRICE_UNPROVEN') && i.title.includes('openrouter/vendor/paid-skip'));
    expect(skippedUnproven).toHaveLength(1);
    expect(skippedPaid).toHaveLength(1);
    expect(skippedUnproven[0]).toMatchObject({ id: 'auto-safe-skipped-price-unproven-openrouter/vendor/unproven-skip', label: 'AUTO-SAFE-SKIPPED', type: 'warning' });
    expect(skippedPaid[0]).toMatchObject({ id: 'auto-safe-skipped-price-unproven-openrouter/vendor/paid-skip', label: 'AUTO-SAFE-SKIPPED', type: 'warning' });
  });
});
