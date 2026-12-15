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
import { afterEach, describe, expect, it } from 'vitest';
import { canonicalProviderId, issueSandboxTestApprovalToken } from '@routersync/core';
import { rankingConfigSchema } from '../src/rank/config.js';
import {
  previewAddPlanAgainstLiveDb,
  validateAndVerifyAddPlan,
  type AddPlanAvailableModels,
} from '../src/sync/add-plan.js';
import { applyAddPlanToNineRouterDb } from '../src/sync/add-plan-apply.js';
import {
  generateAddPlan,
  runAutoSafeAddPass,
  type CatalogModel,
  type CatalogSnapshot,
} from '../src/sync/add-plan-generator.js';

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
