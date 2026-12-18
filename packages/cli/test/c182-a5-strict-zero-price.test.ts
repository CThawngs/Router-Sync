/** Issue #139 (C182 A5): Opt-in `strictZeroPrice` policy (default `false`) & HTTP 429 non-removal. */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { appendApplyReceipt, canonicalProviderId } from '@routersync/core';
import { runConsentGrantCommand } from '../src/commands/consent.js';
import { runAddPlanCommand } from '../src/commands/sync/add-plan-cli.js';
import { runTickCommand } from '../src/commands/tick.js';
import { RouterSyncConfigSchema } from '../src/config/schema.js';
import { rankingConfigSchema } from '../src/rank/config.js';
import {
  computeAddPlanHashFromBody,
  previewAddPlanAgainstLiveDb,
  validateAndVerifyAddPlan,
  type AddPlanPreview,
  type AddPlanPreviewOptions,
} from '../src/sync/add-plan.js';
import { generateAddPlan, type GenerateAddPlanOptions } from '../src/sync/add-plan-generator.js';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

type ExtPreviewOpts = AddPlanPreviewOptions & { strictZeroPrice?: boolean | undefined };
type ExtPreview = AddPlanPreview & { warnings?: Array<{ code: string; provider: string; model: string }> };
type ExtGenOpts = GenerateAddPlanOptions & { strictZeroPrice?: boolean | undefined };
interface InboxItem { id: string; title: string; type: string; label?: string; action?: string }

const SCHEMA = `
  CREATE TABLE _meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE combos (id TEXT PRIMARY KEY, name TEXT UNIQUE NOT NULL, kind TEXT, models TEXT NOT NULL, createdAt TEXT NOT NULL, updatedAt TEXT NOT NULL);
  CREATE TABLE kv (scope TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY (scope, key));
  CREATE TABLE providerConnections (id TEXT PRIMARY KEY, provider TEXT NOT NULL, authType TEXT NOT NULL, name TEXT, email TEXT, priority INTEGER, isActive INTEGER DEFAULT 1, data TEXT NOT NULL, createdAt TEXT NOT NULL, updatedAt TEXT NOT NULL);
  CREATE TABLE providerNodes (id TEXT PRIMARY KEY, type TEXT, name TEXT, data TEXT NOT NULL, createdAt TEXT NOT NULL, updatedAt TEXT NOT NULL);
  CREATE TABLE settings (id INTEGER PRIMARY KEY CHECK (id = 1), data TEXT NOT NULL);
`;
const T0 = '2026-12-01T00:00:00.000Z';
const NOW_MS = Date.parse('2026-12-12T12:00:00.000Z');
const COMBO = '9Router-Agent';
const EXISTING_GROQ = 'groq/llama-3.1-8b-instant';
const NEW_GROQ_QUOTA = 'groq-quota-maverick-128k';
const NEW_GROQ_ZERO = 'groq-exact-zero-128k';
const DIRS: string[] = [];

afterEach(() => {
  process.exitCode = 0;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  while (DIRS.length) fs.rmSync(DIRS.pop()!, { recursive: true, force: true });
});

async function buildSandbox(strictZeroPriceYaml?: boolean) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rs-c182-a5-'));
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
  const conn = db.prepare('INSERT INTO providerConnections VALUES (?,?,?,?,?,?,?,?,?,?)');
  for (const [idx, prov] of (['groq', 'gemini', 'cohere', 'openrouter'] as const).entries()) {
    const base = prov === 'groq' ? '{"baseUrl":"https://api.groq.com/openai/v1","apiKey":"gsk_dummy"}' : '{}';
    conn.run(`pc-${prov}`, prov, 'api_key', prov.toUpperCase(), `${prov}@example.invalid`, idx + 1, 1, base, T0, T0);
  }
  const initialModels = [EXISTING_GROQ, ...Array.from({ length: 9 }, (_, i) => `openrouter/keep-${i + 1}:free`)];
  db.prepare('INSERT INTO combos VALUES (?,?,?,?,?,?)').run('c1', COMBO, 'free', JSON.stringify(initialModels), T0, T0);
  db.close();

  const strictLine = strictZeroPriceYaml === undefined ? '' : `strictZeroPrice: ${strictZeroPriceYaml}\n`;
  const configPath = path.join(routerDir, 'routersync.yaml');
  fs.writeFileSync(configPath, `version: 1\n${strictLine}routers:\n  - id: nine\n    adapter: 9router\n    isolated: true\n    baseUrl: http://127.0.0.1:9\n    db:\n      path: ${JSON.stringify(dbPath)}\n    reload:\n      type: none\n`, 'utf8');
  const target = `router:9router/${COMBO}`;
  appendApplyReceipt(stateDir, {
    target, planHash: 'a'.repeat(64), appliedAt: T0, appliedAtLevel: 'propose', authorizedVia: 'interactive-tty',
    success: true, readBackVerified: true, readBackLevel: 'db-only', rolledBack: false,
    snapshotOrBackupRef: 'fixture-snapshot', build: 'test-build', operation: 'c182-a5-fixture',
    source: 'routersync-test', sourceOrigin: 'verified',
  }, { allowSyntheticFixture: true });
  await runConsentGrantCommand({ target, level: 'auto-safe', stateDir, isTTY: true, promptFn: async () => 'consent', json: true, nowMs: NOW_MS - 10_000 });
  return { root, stateDir, dbPath, configPath };
}

function readComboModels(dbPath: string): string[] {
  const db = new Database(dbPath, { readonly: true });
  try { return JSON.parse((db.prepare('SELECT models FROM combos WHERE name = ?').get(COMBO) as { models: string }).models) as string[]; }
  finally { db.close(); }
}

function readInbox(stateDir: string): InboxItem[] {
  const p = path.join(stateDir, 'inbox.json');
  return fs.existsSync(p) ? ((JSON.parse(fs.readFileSync(p, 'utf8')) as { items?: InboxItem[] }).items ?? []) : [];
}

function makeSignedPlan(provider: string, model: string, inputPrice: number, outputPrice: number) {
  const body = {
    schemaVersion: 1 as const, router: '9router' as const,
    providerActivations: [{ provider, model, type: 'llm' as const, evidence: { priceUsd: { input: inputPrice, output: outputPrice }, contextTokens: 131_072, outputModalities: ['text'], sources: [{ url: 'https://models.dev/api.json', retrievedAt: '2026-12-12T00:00:00Z' }] } }],
    comboInsertions: [{ combo: COMBO, model: `${provider}/${model}`, position: 0, reason: 'Free-tier policy test.' }],
  };
  const planHash = computeAddPlanHashFromBody(body);
  return validateAndVerifyAddPlan(JSON.stringify({ ...body, planHash }), planHash);
}

function createTickFetch(opts: { groqStatus?: number; includeZeroGroq?: boolean } = {}): typeof globalThis.fetch {
  return async (input) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json' } });
    if (url.includes('api.groq.com')) {
      if (opts.groqStatus === 429) return json({ error: { message: 'Rate limit reached', type: 'rate_limit_exceeded' } }, 429);
      return json({ data: [{ id: 'llama-3.1-8b-instant' }, { id: NEW_GROQ_QUOTA }, ...(opts.includeZeroGroq ? [{ id: NEW_GROQ_ZERO }] : [])] });
    }
    if (url.includes('openrouter.ai')) {
      return json({ data: Array.from({ length: 9 }, (_, i) => ({
        id: `keep-${i + 1}:free`, name: `Keep ${i + 1}`, context_length: 131_072,
        pricing: { prompt: '0', completion: '0' }, architecture: { modality: 'text->text', output_modalities: ['text'] },
      })) });
    }
    if (url.includes('models.dev')) {
      return json({ groq: { models: {
        'llama-3.1-8b-instant': { cost: { input: 0.05, output: 0.08 }, limit: { context: 131_072 }, modalities: { output: ['text'] } },
        [NEW_GROQ_QUOTA]: { cost: { input: 0.2, output: 0.6 }, limit: { context: 262_144 }, modalities: { output: ['text'] } },
        ...(opts.includeZeroGroq ? { [NEW_GROQ_ZERO]: { cost: { input: 0, output: 0 }, limit: { context: 262_144 }, modalities: { output: ['text'] } } } : {}),
      } } });
    }
    return json({ data: [] });
  };
}

describe('C182 A5 (#139): opt-in strictZeroPrice policy & HTTP 429 non-removal', () => {
  it('(1) defaults strictZeroPrice to false in RouterSyncConfigSchema and rankingConfigSchema and accepts opt-in true', () => {
    const defCfg = RouterSyncConfigSchema.parse({ version: 1, routers: [{ id: 'nine', adapter: '9router' }] }) as { strictZeroPrice?: boolean; policy: { strictZeroPrice?: boolean } };
    expect(defCfg.strictZeroPrice).toBe(false);
    expect(defCfg.policy.strictZeroPrice).toBe(false);
    const optInCfg = RouterSyncConfigSchema.parse({ version: 1, strictZeroPrice: true, routers: [{ id: 'nine', adapter: '9router' }], policy: { strictZeroPrice: true } }) as { strictZeroPrice?: boolean; policy: { strictZeroPrice?: boolean } };
    expect(optInCfg.strictZeroPrice).toBe(true);
    expect(optInCfg.policy.strictZeroPrice).toBe(true);
    expect((rankingConfigSchema.parse({}) as { strictZeroPrice?: boolean }).strictZeroPrice).toBe(false);
    expect((rankingConfigSchema.parse({ strictZeroPrice: true }) as { strictZeroPrice?: boolean }).strictZeroPrice).toBe(true);
  });

  it('(2) default mode (strictZeroPrice=false/omitted) accepts Gemini/Groq/Cohere L2 > 0 with informational warning only, and inserts in tick auto-safe', async () => {
    const sb = await buildSandbox();
    const avail = { runtimeVersion: '0.6.2', byProvider: new Map(['groq', 'gemini', 'cohere', 'openrouter'].map((p) => [canonicalProviderId(p), new Set([`existing-${p}`])])) };
    for (const prov of ['groq', 'gemini', 'cohere'] as const) {
      const preview = previewAddPlanAgainstLiveDb(makeSignedPlan(prov, `${prov}-new-128k`, 0.25, 0.75), { dbPath: sb.dbPath, availableModels: avail } as ExtPreviewOpts) as ExtPreview;
      expect(preview.status).toBe('ready');
      expect(preview.providerActivations[0]?.blockers).toEqual([]);
      expect(preview.warnings?.some((w) => w.code === 'free-tier-nonzero-l2-price' && w.provider === prov)).toBe(true);
    }
    const groqPlanFile = path.join(sb.root, 'groq-plan.json');
    const groqPlan = makeSignedPlan('groq', NEW_GROQ_QUOTA, 0.2, 0.6);
    fs.writeFileSync(groqPlanFile, JSON.stringify(groqPlan), 'utf8');
    const cliPreview = (await runAddPlanCommand({ filePath: groqPlanFile, expectedPlanHash: groqPlan.planHash, configPath: sb.configPath, json: true })) as ExtPreview;
    expect(cliPreview.status).toBe('ready');
    expect(process.exitCode ?? 0).toBe(0);

    expect(previewAddPlanAgainstLiveDb(makeSignedPlan('openrouter', 'paid/vendor-model', 0.1, 0.2), { dbPath: sb.dbPath, availableModels: avail }).status).toBe('rejected');
    expect(generateAddPlan({
      dbPath: sb.dbPath, provider: 'groq', availableModels: avail, rankingConfig: rankingConfigSchema.parse({}), combos: [COMBO],
      snapshots: [{ sourceUrl: 'https://models.dev/api.json', retrievedAt: '2026-12-12T00:00:00Z', models: [{ id: 'unpriced-groq', contextLength: 262_144, outputModalities: ['text'] }] }],
    })).toBeNull();

    const summary = await runTickCommand({ configPath: sb.configPath, stateDir: sb.stateDir, mode: 'auto-safe', nowMs: NOW_MS, minScanIntervalMs: 0, fetchFn: createTickFetch(), json: true });
    expect(summary.effectiveMode).toBe('auto-safe');
    expect(readComboModels(sb.dbPath)).toEqual(expect.arrayContaining([EXISTING_GROQ, `groq/${NEW_GROQ_QUOTA}`]));
    const infoItems = readInbox(sb.stateDir).filter((i) => i.label === 'FREE-TIER-PRICE-INFO');
    expect(infoItems).toHaveLength(1);
    expect(infoItems[0]?.type).toBe('info');
  });

  it('(3) opt-in mode (strictZeroPrice=true) blocks/filters L2 > 0 additions in add-plan and tick auto-safe, accepts $0/$0, and never deletes running steps', async () => {
    const sb = await buildSandbox(true);
    const avail = { runtimeVersion: '0.6.2', byProvider: new Map([[canonicalProviderId('groq'), new Set(['existing-g'])]]) };
    const nonZeroGroqPlan = makeSignedPlan('groq', NEW_GROQ_QUOTA, 0.2, 0.6);
    const rejected = previewAddPlanAgainstLiveDb(nonZeroGroqPlan, { dbPath: sb.dbPath, availableModels: avail, strictZeroPrice: true } as ExtPreviewOpts);
    expect(rejected.status).toBe('rejected');
    expect(rejected.providerActivations[0]?.blockers.map((b) => b.code)).toContain('price-not-zero');

    const planFile = path.join(sb.root, 'strict-groq-plan.json');
    fs.writeFileSync(planFile, JSON.stringify(nonZeroGroqPlan), 'utf8');
    const cliRejected = await runAddPlanCommand({ filePath: planFile, expectedPlanHash: nonZeroGroqPlan.planHash, configPath: sb.configPath, json: true });
    expect(cliRejected.status).toBe('rejected');
    expect(process.exitCode).toBe(1);
    process.exitCode = 0;

    const genStrict = generateAddPlan({
      dbPath: sb.dbPath, provider: 'groq', availableModels: avail, rankingConfig: rankingConfigSchema.parse({}), strictZeroPrice: true, combos: [COMBO],
      snapshots: [{ sourceUrl: 'https://models.dev/api.json', retrievedAt: '2026-12-12T00:00:00Z', models: [
        { id: NEW_GROQ_QUOTA, contextLength: 262_144, outputModalities: ['text'], pricing: { promptCostPerToken: 0.2, completionCostPerToken: 0.6 } },
        { id: NEW_GROQ_ZERO, contextLength: 262_144, outputModalities: ['text'], pricing: { promptCostPerToken: 0, completionCostPerToken: 0 } },
      ] }],
    } as ExtGenOpts);
    expect(genStrict?.providerActivations.map((a) => a.model)).toEqual([NEW_GROQ_ZERO]);

    await runTickCommand({ configPath: sb.configPath, stateDir: sb.stateDir, mode: 'auto-safe', nowMs: NOW_MS, minScanIntervalMs: 0, fetchFn: createTickFetch({ includeZeroGroq: true }), json: true });
    const afterModels = readComboModels(sb.dbPath);
    expect(afterModels).toContain(EXISTING_GROQ);
    expect(afterModels).not.toContain(`groq/${NEW_GROQ_QUOTA}`);
    expect(afterModels).toContain(`groq/${NEW_GROQ_ZERO}`);
    const strictWarnings = readInbox(sb.stateDir).filter((i) => i.label === 'STRICT-ZERO-PRICE');
    expect(strictWarnings).toHaveLength(1);
    expect(strictWarnings[0]?.type).toBe('warning');
  });

  it('(4) HTTP 429 rate-limit is never treated as unhealthy and never triggers auto-removal under strictZeroPrice=false or true', async () => {
    for (const strictMode of [false, true] as const) {
      const sb = await buildSandbox(strictMode);
      const fetch429 = createTickFetch({ groqStatus: 429 });
      for (let cycle = 0; cycle < 4; cycle += 1) {
        const sum = await runTickCommand({ configPath: sb.configPath, stateDir: sb.stateDir, mode: 'auto-safe', nowMs: NOW_MS + cycle * 24 * 3600 * 1000, minScanIntervalMs: 0, graceCycles: 2, fetchFn: fetch429, json: true });
        const groqSummary = sum.providers.find((p) => p.prefix === 'groq');
        if (groqSummary && groqSummary.label !== 'BACKOFF') {
          expect(groqSummary.status).toBe(429);
          expect(groqSummary.label).toBe('QUOTA');
          expect(groqSummary.deadConfirmed).toEqual([]);
        }
      }
      expect(readComboModels(sb.dbPath)).toContain(EXISTING_GROQ);
      expect(readInbox(sb.stateDir).filter((i) => i.action === 'REMOVE_MODEL')).toEqual([]);
    }
  });
});
