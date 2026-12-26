/**
 * packages/cli/test/add-plan-generator.test.ts
 *
 * Red-first contract for the deterministic (0 LLM calls) add-plan generator and
 * the auto-safe add pass. Every fixture lives under os.tmpdir().
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { canonicalProviderId, issueSandboxTestApprovalToken } from '@routersync/core';
import { rankingConfigSchema } from '../src/rank/config.js';
import {
  previewAddPlanAgainstLiveDb,
  validateAndVerifyAddPlan,
  type AddPlanAvailableModels,
} from '../src/sync/add-plan.js';
import { applyAddPlanToNineRouterDb } from '../src/sync/add-plan-apply.js';
import {
  defaultBackupsDir,
  generateAddPlan,
  generateAvailableInsertions,
  generateComboOnlyInsertions,
  modelsDevCandidates,
  runAutoSafeAddPass,
  runAvailableInsertPass,
  runComboOnlyInsertPass,
  type CatalogModel,
  type CatalogSnapshot,
} from '../src/sync/add-plan-generator.js';


// Windows CI runners are slow with real SQLite fixtures; keep a generous per-test budget.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const DIRS: string[] = [];
afterEach(() => {
  while (DIRS.length) fs.rmSync(DIRS.pop()!, { recursive: true, force: true });
});

const SCHEMA = `
  CREATE TABLE _meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE apiKeys (id TEXT PRIMARY KEY, key TEXT UNIQUE NOT NULL, name TEXT, machineId TEXT, isActive INTEGER DEFAULT 1, createdAt TEXT NOT NULL, accessRestricted INTEGER DEFAULT 0, accessAllow TEXT, note TEXT, limitType TEXT, limitValue REAL, limitReset TEXT, expiresAt TEXT);
  CREATE TABLE combos (id TEXT PRIMARY KEY, name TEXT UNIQUE NOT NULL, kind TEXT, models TEXT NOT NULL, createdAt TEXT NOT NULL, updatedAt TEXT NOT NULL);
  CREATE TABLE kv (scope TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY (scope, key));
  CREATE TABLE providerConnections (id TEXT PRIMARY KEY, provider TEXT NOT NULL, authType TEXT NOT NULL, name TEXT, email TEXT, priority INTEGER, isActive INTEGER DEFAULT 1, data TEXT NOT NULL, createdAt TEXT NOT NULL, updatedAt TEXT NOT NULL);
  CREATE TABLE providerNodes (id TEXT PRIMARY KEY, type TEXT, name TEXT, data TEXT NOT NULL, createdAt TEXT NOT NULL, updatedAt TEXT NOT NULL);
  CREATE TABLE proxyPools (id TEXT PRIMARY KEY, isActive INTEGER DEFAULT 1, testStatus TEXT, data TEXT NOT NULL, createdAt TEXT NOT NULL, updatedAt TEXT NOT NULL);
  CREATE TABLE requestDetails (id TEXT PRIMARY KEY, timestamp TEXT NOT NULL, provider TEXT, model TEXT, connectionId TEXT, status TEXT, data TEXT NOT NULL);
  CREATE TABLE settings (id INTEGER PRIMARY KEY CHECK (id = 1), data TEXT NOT NULL);
  CREATE TABLE usageDaily (dateKey TEXT PRIMARY KEY, data TEXT NOT NULL);
  CREATE TABLE usageHistory (id INTEGER PRIMARY KEY AUTOINCREMENT, timestamp TEXT NOT NULL, provider TEXT, model TEXT, connectionId TEXT, apiKey TEXT, endpoint TEXT, promptTokens INTEGER DEFAULT 0, completionTokens INTEGER DEFAULT 0, cost REAL DEFAULT 0, status TEXT, tokens TEXT, meta TEXT);
`;
const T0 = '2026-12-01T00:00:00.000Z';

function fixture(opts: { orActive?: boolean } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rs-ws2-gen-'));
  DIRS.push(root);
  const dbPath = path.join(root, 'data.sqlite');
  const backupsDir = path.join(root, 'backups');
  const stateDir = path.join(root, 'state');
  fs.mkdirSync(backupsDir);
  fs.mkdirSync(stateDir);
  const db = new Database(dbPath);
  db.exec(SCHEMA);
  db.prepare("INSERT INTO _meta VALUES ('appVersion','0.6.2')").run();
  db.prepare('INSERT INTO providerConnections VALUES (?,?,?,?,?,?,?,?,?,?)').run(
    'pc-or', 'openrouter', 'api_key', 'OR', 'x@example.invalid', 1, opts.orActive === false ? 0 : 1, '{}', T0, T0
  );
  db.prepare('INSERT INTO settings VALUES (1, ?)').run('{}');
  db.prepare("INSERT INTO kv VALUES ('customModels', ?, ?)").run(
    'openrouter|old/custom:free|llm', JSON.stringify({ providerAlias: 'openrouter', id: 'old/custom:free', type: 'llm' })
  );
  const ins = db.prepare('INSERT INTO combos VALUES (?,?,?,?,?,?)');
  ins.run('c1', '9Router-Agent', null, JSON.stringify(['openrouter/in/combo:free', 'groq/llama-a']), T0, T0);
  ins.run('c2', '9Router-Dev', null, JSON.stringify(['groq/llama-b', 'groq/llama-c']), T0, T0);
  db.close();
  return { root, dbPath, backupsDir, stateDir };
}

const m = (id: string, o: Partial<CatalogModel> = {}): CatalogModel => ({
  id,
  contextLength: 262_144,
  outputModalities: ['text'],
  pricing: { promptCostPerToken: 0, completionCostPerToken: 0 },
  ...o,
});
const snap = (models: CatalogModel[], url = 'https://openrouter.ai/api/v1/models'): CatalogSnapshot => ({
  sourceUrl: url,
  retrievedAt: '2026-12-15T18:12:51Z',
  models,
});
const available = (ids: string[] = ['openai/gpt-4o']): AddPlanAvailableModels => ({
  runtimeVersion: '0.6.2',
  byProvider: new Map([[canonicalProviderId('openrouter'), new Set(ids)]]),
});
const rankingConfig = rankingConfigSchema.parse({});

const QUALIFYING = [
  m('meta/muse-ember-1.1:free', { contextLength: 1_048_576 }),
  m('recursive/flint-v1.1:free'),
];
const REJECTED = [
  m('scaledown/toolcall:free', { contextLength: 1_000_000 }), // toolcall-only
  m('paid/model', { pricing: { promptCostPerToken: 0.000001, completionCostPerToken: 0 } }), // not $0 both ways
  m('half/paid:free', { pricing: { promptCostPerToken: 0, completionCostPerToken: 0.000002 } }),
  m('small/ctx:free', { contextLength: 64_000 }),
  m('img/only:free', { outputModalities: ['image'] }),
  m('no/modality:free', { outputModalities: undefined }),
  m('embed/text-embedding-3:free'), // non-chat
  m('in/combo:free'), // already in the combo
  m('old/custom:free'), // already in customModels
  m('openai/gpt-4o'), // already Available
];

describe('generateAddPlan', () => {
  it('keeps only $0/>=128k/text/chat models that are not already present and passes preview', () => {
    const f = fixture();
    const plan = generateAddPlan({
      dbPath: f.dbPath,
      availableModels: available(),
      rankingConfig,
      snapshots: [snap([...QUALIFYING, ...REJECTED])],
      combos: ['9Router-Agent'],
    });
    expect(plan).not.toBeNull();
    const ids = plan!.providerActivations.map((a) => a.model).sort();
    expect(ids).toEqual(['meta/muse-ember-1.1:free', 'recursive/flint-v1.1:free']);
    expect(plan!.providerActivations[0]!.evidence.sources[0]!.url).toBe('https://openrouter.ai/api/v1/models');
    expect(plan!.comboInsertions.every((c) => c.combo === '9Router-Agent')).toBe(true);
    // Hash-locked: round-trips through the strict validator.
    expect(() => validateAndVerifyAddPlan(JSON.stringify(plan), plan!.planHash)).not.toThrow();
    const preview = previewAddPlanAgainstLiveDb(plan!, { dbPath: f.dbPath, availableModels: available() });
    expect(preview.status).toBe('ready');
  });

  it('is deterministic and caps additions per combo (default 3)', () => {
    const f = fixture();
    const many = Array.from({ length: 6 }, (_, i) => m(`vendor/model-${i}:free`, { contextLength: 200_000 + i }));
    const opts = {
      dbPath: f.dbPath,
      availableModels: available(),
      rankingConfig,
      snapshots: [snap(many)],
      combos: ['9Router-Dev'],
    };
    const a = generateAddPlan(opts)!;
    const b = generateAddPlan({ ...opts, snapshots: [snap([...many].reverse())] })!;
    expect(a.planHash).toBe(b.planHash);
    expect(a.comboInsertions).toHaveLength(3);
    expect(generateAddPlan({ ...opts, maxAddsPerCombo: 1 })!.comboInsertions).toHaveLength(1);
  });

  it('requires every snapshot that lists a model to agree on $0', () => {
    const f = fixture();
    const plan = generateAddPlan({
      dbPath: f.dbPath,
      availableModels: available(),
      rankingConfig,
      snapshots: [
        snap([m('vendor/x:free')]),
        snap([m('vendor/x:free', { pricing: { promptCostPerToken: 0.1, completionCostPerToken: 0.1 } })], 'https://models.dev/api.json'),
      ],
      combos: ['9Router-Agent'],
    });
    expect(plan).toBeNull();
  });

  it('returns null when the provider connection is inactive or nothing qualifies', () => {
    const inactive = fixture({ orActive: false });
    const base = { availableModels: available(), rankingConfig, combos: ['9Router-Agent'] };
    expect(generateAddPlan({ ...base, dbPath: inactive.dbPath, snapshots: [snap(QUALIFYING)] })).toBeNull();
    const ok = fixture();
    expect(generateAddPlan({ ...base, dbPath: ok.dbPath, snapshots: [snap(REJECTED)] })).toBeNull();
  });
});

describe('runAutoSafeAddPass', () => {
  it('applies a generated plan at level auto-safe, with read-back, and is idempotent', async () => {
    const f = fixture();
    const run = () =>
      runAutoSafeAddPass({
        dbPath: f.dbPath,
        stateDir: f.stateDir,
        backupsDir: f.backupsDir,
        availableModels: available(),
        rankingConfig,
        snapshots: [snap(QUALIFYING)],
        combos: ['9Router-Agent'],
        issueToken: (planHash, targets) =>
          issueSandboxTestApprovalToken({ stateDir: f.stateDir, targetPaths: [f.dbPath], planHash, targets }).token,
        sandboxRehearsal: true,
      });
    const first = await run();
    expect(first.status).toBe('applied');
    expect(first.appliedAtLevel).toBe('auto-safe');
    const db = new Database(f.dbPath, { readonly: true });
    const models = JSON.parse((db.prepare("SELECT models FROM combos WHERE name='9Router-Agent'").get() as { models: string }).models) as string[];
    const kv = db.prepare("SELECT COUNT(*) n FROM kv WHERE scope='customModels'").get() as { n: number };
    db.close();
    expect(models).toContain('openrouter/meta/muse-ember-1.1:free');
    expect(kv.n).toBe(3);
    expect((await run()).status).toBe('none');
  });

  it('fails closed (no write, no backup) when the token cannot be issued', async () => {
    const f = fixture();
    const before = fs.readFileSync(f.dbPath);
    const res = await runAutoSafeAddPass({
      dbPath: f.dbPath,
      stateDir: f.stateDir,
      backupsDir: f.backupsDir,
      availableModels: available(),
      rankingConfig,
      snapshots: [snap(QUALIFYING)],
      combos: ['9Router-Agent'],
      issueToken: () => {
        throw new Error('WRITE_FROZEN');
      },
    });
    expect(res.status).toBe('blocked');
    expect(fs.readFileSync(f.dbPath).equals(before)).toBe(true);
    expect(fs.readdirSync(f.backupsDir)).toHaveLength(0);
  });

  it('end-to-end: a generated plan is accepted by the guarded apply layer', async () => {
    const f = fixture();
    const plan = generateAddPlan({
      dbPath: f.dbPath, availableModels: available(), rankingConfig,
      snapshots: [snap(QUALIFYING)], combos: ['9Router-Agent'],
    })!;
    const res = await applyAddPlanToNineRouterDb({
      dbPath: f.dbPath, plan, expectedPlanHash: plan.planHash, backupsDir: f.backupsDir,
      stateDir: f.stateDir, availableModels: available(), sandboxRehearsal: true,
    });
    expect(res.readBackVerified).toBe(true);
  });
});

describe('Branch 2: free models already Available at runtime', () => {
  const OR_AVAILABLE = ['meta/muse-ember-1.1:free', 'recursive/flint-v1.1:free', 'off/disabled:free', 'paid/avail', 'in/combo:free'];
  const catalog = (): CatalogModel[] => [
    ...QUALIFYING,
    m('off/disabled:free'),
    m('paid/avail', { pricing: { promptCostPerToken: 0.000001, completionCostPerToken: 0 } }),
    m('in/combo:free'),
    m('small/ctx:free', { contextLength: 64_000 }),
    m('img/only:free', { outputModalities: ['image'] }),
    m('scaledown/toolcall:free', { contextLength: 1_000_000 }),
  ];
  const avail = () => available(OR_AVAILABLE);

  function withDisabled(dbPath: string): void {
    const db = new Database(dbPath);
    db.prepare("INSERT INTO kv VALUES ('disabledModels', 'openrouter', ?)").run(JSON.stringify(['off/disabled:free']));
    db.close();
  }

  it('Branch 1 never proposes models that are already Available (no dead-end self-match)', () => {
    const f = fixture();
    expect(
      generateAddPlan({ dbPath: f.dbPath, availableModels: avail(), rankingConfig, snapshots: [snap(catalog())], combos: ['9Router-Agent'] })
    ).toBeNull();
  });

  it('proposes only free, >=128k, text, chat, enabled, not-in-combo models, capped at 3 per combo', () => {
    const f = fixture();
    withDisabled(f.dbPath);
    const got = generateAvailableInsertions({
      dbPath: f.dbPath, availableModels: avail(), rankingConfig, snapshots: [snap(catalog())], combos: ['9Router-Agent', '9Router-Dev'],
    });
    expect(got.map((p) => p.combo)).toEqual(['9Router-Agent', '9Router-Dev']);
    const [agent, dev] = got;
    expect(agent!.added.slice().sort()).toEqual(['openrouter/meta/muse-ember-1.1:free', 'openrouter/recursive/flint-v1.1:free']);
    expect(dev!.added).toHaveLength(3);
    expect(dev!.added).toContain('openrouter/in/combo:free');
    expect(agent!.current.filter((x) => x === 'openrouter/in/combo:free')).toHaveLength(1);
    const flat = got.flatMap((p) => p.added).join(' ');
    for (const bad of ['disabled', 'paid/avail', 'small/ctx', 'img/only', 'toolcall']) expect(flat).not.toContain(bad);
    const capped = generateAvailableInsertions({
      dbPath: f.dbPath, availableModels: available(['a/1:free', 'a/2:free', 'a/3:free', 'a/4:free', 'a/5:free']), rankingConfig,
      snapshots: [snap(['a/1:free', 'a/2:free', 'a/3:free', 'a/4:free', 'a/5:free'].map((id) => m(id)))], combos: ['9Router-Dev'],
    });
    expect(capped[0]!.added).toHaveLength(3);
  });

  it('fails closed on a malformed disabledModels row and when the provider connection is inactive', () => {
    const f = fixture();
    const db = new Database(f.dbPath);
    db.prepare("INSERT INTO kv VALUES ('disabledModels', 'openrouter', 'not-json')").run();
    db.close();
    const o = { dbPath: f.dbPath, availableModels: avail(), rankingConfig, snapshots: [snap(catalog())], combos: ['9Router-Dev'] };
    expect(generateAvailableInsertions(o)).toEqual([]);
    const g = fixture({ orActive: false });
    expect(generateAvailableInsertions({ ...o, dbPath: g.dbPath })).toEqual([]);
  });

  it('applies per combo through the injected writer, reports applied, and stops at the first failure', async () => {
    const f = fixture();
    const calls: string[] = [];
    const ok = await runAvailableInsertPass({
      dbPath: f.dbPath, availableModels: avail(), rankingConfig, snapshots: [snap(catalog())], combos: ['9Router-Agent', '9Router-Dev'],
      applyCombo: async (combo, models, hash) => {
        calls.push(combo);
        expect(hash).toMatch(/^[0-9a-f]{64}$/);
        expect(models.length).toBeGreaterThan(2);
        return { ok: true };
      },
    });
    expect(ok.status).toBe('applied');
    expect(ok.insertedModels).toHaveLength(6);
    expect(calls).toEqual(['9Router-Agent', '9Router-Dev']);
    const calls2: string[] = [];
    const bad = await runAvailableInsertPass({
      dbPath: f.dbPath, availableModels: avail(), rankingConfig, snapshots: [snap(catalog())], combos: ['9Router-Agent', '9Router-Dev'],
      applyCombo: async (combo) => (calls2.push(combo), { ok: false, error: 'readback' }),
    });
    expect(bad.status).toBe('failed');
    expect(calls2).toEqual(['9Router-Agent']);
    const none = await runAvailableInsertPass({
      dbPath: f.dbPath, availableModels: available(), rankingConfig, snapshots: [snap([])], combos: ['9Router-Dev'],
      applyCombo: async () => ({ ok: true }),
    });
    expect(none.status).toBe('none');
  });
});

describe('defaultBackupsDir', () => {
  it('anchors backups under an explicit stateDir (sandbox-safe) and keeps the legacy default otherwise', () => {
    const sd = path.join(os.tmpdir(), 'rs-ws2-state');
    expect(defaultBackupsDir(sd)).toBe(path.join(path.resolve(sd), 'backups'));
    expect(path.relative(sd, defaultBackupsDir(sd)).startsWith('..')).toBe(false);
    expect(defaultBackupsDir()).toMatch(/routersync[\\/]backups$/);
  });
});

describe('candidate gates (mutation-hardening) and Branch 1 / OmniRoute wiring', () => {
  const planFor = (snapshots: CatalogSnapshot[], cfg = rankingConfig) => {
    const f = fixture();
    return generateAddPlan({ dbPath: f.dbPath, availableModels: available(), rankingConfig: cfg, snapshots, combos: ['9Router-Agent'] });
  };

  it('requires text output from EVERY source that lists the model (everyTextOut)', () => {
    const id = 'multi/source-model:free';
    const textSnap = snap([m(id)]);
    const imageSnap = snap([m(id, { outputModalities: ['image'] })], 'https://models.dev/api.json');
    expect(planFor([textSnap, snap([m(id)], 'https://models.dev/api.json')])).not.toBeNull();
    expect(planFor([textSnap, imageSnap])).toBeNull();
  });

  it('drops models matching configured nonChatPatterns even when $0/$0, >=128k and text', () => {
    const cfg = rankingConfigSchema.parse({ nonChatPatterns: ['whisper', 'tts', 'rerank', 'guard'] });
    const ids = ['speech/whisper-large-v3:free', 'voice/tts-1:free', 'rank/rerank-2:free', 'safe/guard-3:free'];
    for (const id of ids) expect(planFor([snap([m(id)])], cfg)).toBeNull();
    expect(planFor([snap([m('chat/good-model:free')])], cfg)).not.toBeNull();
  });

  it('Branch 1 targets a non-OpenRouter provider that is not yet in its Available list', () => {
    const f = fixture();
    const db = new Database(f.dbPath);
    db.prepare('INSERT INTO providerConnections VALUES (?,?,?,?,?,?,?,?,?,?)').run('pc-g', 'groq', 'api_key', 'G', 'g@example.invalid', 2, 1, '{}', T0, T0);
    db.close();
    const availableGroq: AddPlanAvailableModels = {
      runtimeVersion: '0.6.2',
      byProvider: new Map([[canonicalProviderId('groq'), new Set(['llama-a', 'llama-b', 'llama-c'])]]),
    };
    const plan = generateAddPlan({
      dbPath: f.dbPath, availableModels: availableGroq, rankingConfig, provider: 'groq', combos: ['9Router-Dev'],
      snapshots: [snap([m('llama-a'), m('brand-new-free-model'), m('tiny-ctx', { contextLength: 8000 })], 'https://models.dev/api.json')],
    });
    expect(plan).not.toBeNull();
    expect(plan!.providerActivations.map((a) => `${a.provider}/${a.model}`)).toEqual(['groq/brand-new-free-model']);
    expect(plan!.comboInsertions.every((c) => c.model.startsWith('groq/'))).toBe(true);
  });

  it('OmniRoute insertions apply the same $0/$0, >=128k, text, chat-only gates with a 3-per-combo cap', () => {
    const combos = new Map([['omni-main', ['openrouter/in/combo:free', 'groq/llama-a']]]);
    const many = Array.from({ length: 5 }, (_, i) => m(`vendor/model-${i}:free`, { contextLength: 200_000 + i }));
    const placed = generateComboOnlyInsertions({
      provider: 'openrouter', router: 'omniroute', combos, rankingConfig, snapshots: [snap([...QUALIFYING, ...REJECTED, ...many])],
    });
    expect(placed).toHaveLength(1);
    expect(placed[0]!.added).toHaveLength(3);
    const flat = placed[0]!.added.join(' ');
    for (const bad of ['paid/model', 'half/paid', 'small/ctx', 'img/only', 'no/modality', 'toolcall', 'embed/', 'in/combo']) expect(flat).not.toContain(bad);
    expect(placed[0]!.current.filter((x) => x === 'openrouter/in/combo:free')).toHaveLength(1);
  });

  it('OmniRoute insertions never re-add a model the user disabled on the router', () => {
    const combos = new Map([['omni-main', ['openrouter/in/combo:free']]]);
    const o = { provider: 'openrouter', router: 'omniroute' as const, combos, rankingConfig, snapshots: [snap(QUALIFYING)] };
    const all = generateComboOnlyInsertions(o)[0]!.added;
    expect(all.length).toBeGreaterThan(0);
    const victim = all[0]!;
    const bare = victim.replace(/^openrouter\//, '');
    const filtered = generateComboOnlyInsertions({ ...o, disabled: new Set([bare]) });
    expect(filtered.flatMap((p) => p.added)).not.toContain(victim);
  });

  it('propagates the real rolledBack flag from a failed OmniRoute or Branch 2 write', async () => {
    const combos = new Map([['omni-main', ['openrouter/in/combo:free']]]);
    const o = { provider: 'openrouter', router: 'omniroute' as const, combos, rankingConfig, snapshots: [snap(QUALIFYING)] };
    const rolled = await runComboOnlyInsertPass({ ...o, applyCombo: async () => ({ ok: false, error: 'readback', rolledBack: true }) });
    expect(rolled).toMatchObject({ status: 'failed', rolledBack: true });
    const unconfirmed = await runComboOnlyInsertPass({ ...o, applyCombo: async () => ({ ok: false, error: 'readback' }) });
    expect(unconfirmed).toMatchObject({ status: 'failed', rolledBack: false });
    const f = fixture();
    const branch2 = await runAvailableInsertPass({
      dbPath: f.dbPath, availableModels: available(QUALIFYING.map((q) => q.id)), rankingConfig, snapshots: [snap(QUALIFYING)], combos: ['9Router-Dev'],
      applyCombo: async () => ({ ok: false, error: 'readback', rolledBack: true }),
    });
    expect(branch2).toMatchObject({ status: 'failed', rolledBack: true });
  });

  it('drops a model whose contextLength is missing (undefined is never assumed to be >=128k)', () => {
    expect(planFor([snap([m('vendor/no-ctx:free', { contextLength: undefined })])])).toBeNull();
    expect(planFor([snap([m('vendor/has-ctx:free')])])).not.toBeNull();
  });

  it('honours an exact bare-id blacklist entry (=id) that the ranker alone would not match', () => {
    const cfg = rankingConfigSchema.parse({ blacklist: ['=vendor/bad-model:free'] });
    expect(planFor([snap([m('vendor/bad-model:free')])], cfg)).toBeNull();
    expect(planFor([snap([m('vendor/good-model:free')])], cfg)).not.toBeNull();
  });

  it('Branch 1 never proposes models.dev entries marked deprecated, nor OpenRouter-sourced entries', () => {
    const rows = modelsDevCandidates('groq', [
      { id: 'old-model', provider: 'groq', status: 'deprecated', contextLength: 200_000, outputModalities: ['text'], inputPrice: 0, outputPrice: 0 },
      { id: 'live-model', provider: 'groq', status: 'active', contextLength: 200_000, outputModalities: ['text'], inputPrice: 0, outputPrice: 0 },
      { id: 'or-model', provider: 'groq', source: 'openrouter', contextLength: 200_000 },
      { id: 'other-provider-model', provider: 'openai', contextLength: 200_000 },
    ]);
    expect(rows.map((r) => r.id)).toEqual(['live-model']);
    expect(rows[0]).toMatchObject({ contextLength: 200_000, pricing: { promptCostPerToken: 0, completionCostPerToken: 0 } });
  });

  it('skips tilde alias ids (~prefix and /~segment) across generateAddPlan, generateAvailableInsertions, and generateComboOnlyInsertions while keeping pinned version ids', () => {
    const leadingAlias = '~z-ai/glm-latest:free';
    const scopedAlias = 'z-ai/~glm-latest:free';
    const pinnedModel = 'z-ai/glm-5.3:free';
    const mixedCatalog = [m(leadingAlias), m(scopedAlias), m(pinnedModel)];

    expect(planFor([snap([m(leadingAlias)])])).toBeNull();
    expect(planFor([snap([m(scopedAlias)])])).toBeNull();

    const f1 = fixture();
    const plan = generateAddPlan({
      dbPath: f1.dbPath,
      availableModels: available(),
      rankingConfig,
      snapshots: [snap(mixedCatalog)],
      combos: ['9Router-Agent'],
    });
    expect(plan).not.toBeNull();
    expect(plan!.providerActivations.map((a) => a.model)).toEqual([pinnedModel]);
    expect(plan!.comboInsertions.map((c) => c.model)).toEqual([`openrouter/${pinnedModel}`]);

    const f2 = fixture();
    const availInsertions = generateAvailableInsertions({
      dbPath: f2.dbPath,
      availableModels: available([leadingAlias, scopedAlias, pinnedModel]),
      rankingConfig,
      snapshots: [snap(mixedCatalog)],
      combos: ['9Router-Agent'],
    });
    expect(availInsertions).toHaveLength(1);
    expect(availInsertions[0]!.added).toEqual([`openrouter/${pinnedModel}`]);

    const omniCombos = new Map([['omni-main', ['openrouter/in/combo:free']]]);
    const omniInsertions = generateComboOnlyInsertions({
      provider: 'openrouter',
      router: 'omniroute',
      combos: omniCombos,
      rankingConfig,
      snapshots: [snap(mixedCatalog)],
    });
    expect(omniInsertions).toHaveLength(1);
    expect(omniInsertions[0]!.added).toEqual([`openrouter/${pinnedModel}`]);
  });

  it('places unmatched unprofiled provider candidates strictly at the end of the combo while keeping ranked placement for profiled providers', () => {
    const unprofiledCfg = rankingConfigSchema.parse({
      providerPriority: ['groq'],
      tierRules: { tier1: ['different-model'] },
    });
    const profiledCfg = rankingConfigSchema.parse({
      providerPriority: ['openrouter', 'groq'],
      tierRules: { tier1: ['mega-strong'] },
    });
    const candId = 'vendor/mega-strong:free';
    const candStep = `openrouter/${candId}`;
    const snapCand = [snap([m(candId, { contextLength: 1_048_576 })])];

    // generateAddPlan: unprofiled provider must append at the very end (index 2), never cutting ahead of existing models
    const f1 = fixture();
    const unprofiledPlan = generateAddPlan({
      dbPath: f1.dbPath,
      availableModels: available(),
      rankingConfig: unprofiledCfg,
      snapshots: snapCand,
      combos: ['9Router-Dev'],
    });
    expect(unprofiledPlan).not.toBeNull();
    expect(unprofiledPlan!.comboInsertions).toHaveLength(1);
    expect(unprofiledPlan!.comboInsertions[0]!.model).toBe(candStep);
    expect(unprofiledPlan!.comboInsertions[0]!.position).toBe(2);

    // generateAvailableInsertions: unprofiled provider appends at end
    const f2 = fixture();
    const unprofiledAvail = generateAvailableInsertions({
      dbPath: f2.dbPath,
      availableModels: available([candId]),
      rankingConfig: unprofiledCfg,
      snapshots: snapCand,
      combos: ['9Router-Dev'],
    });
    expect(unprofiledAvail).toHaveLength(1);
    expect(unprofiledAvail[0]!.current).toEqual(['groq/llama-b', 'groq/llama-c', candStep]);

    // generateComboOnlyInsertions: unprofiled provider appends at end
    const omniCombos = new Map([['omni-main', ['groq/llama-b', 'groq/llama-c']]]);
    const unprofiledOmni = generateComboOnlyInsertions({
      provider: 'openrouter',
      router: 'omniroute',
      combos: omniCombos,
      rankingConfig: unprofiledCfg,
      snapshots: snapCand,
    });
    expect(unprofiledOmni).toHaveLength(1);
    expect(unprofiledOmni[0]!.current).toEqual(['groq/llama-b', 'groq/llama-c', candStep]);

    // Profiled provider keeps ranked placement (tier-1 candidate placed at index 0)
    const profiledAvail = generateAvailableInsertions({
      dbPath: f2.dbPath,
      availableModels: available([candId]),
      rankingConfig: profiledCfg,
      snapshots: snapCand,
      combos: ['9Router-Dev'],
    });
    expect(profiledAvail).toHaveLength(1);
    expect(profiledAvail[0]!.current[0]).toBe(candStep);
  });
});
