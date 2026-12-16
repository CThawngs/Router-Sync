/**
 * packages/cli/test/add-plan-v1-apply.test.ts
 *
 * Hermetic Red-First contract for C159 PR-A: guarded library apply layer for
 * 9Router `add-plan` v1 built against the real 9Router 0.6.2 `sqlite_master` DDL
 * (zero personal data, zero real credentials, every fixture strictly under os.tmpdir()).
 */

import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import {
  activateFreeze,
  assertEligibleForAutoSafe,
  canonicalJsonStringify,
  canonicalProviderId,
  ConsentValidationError,
  readApplyHistory,
} from '@routersync/core';
import {
  ADD_PLAN_PREVIEW_VERIFIED_NINE_ROUTER_VERSIONS,
  AddPlanValidationError,
  validateAndVerifyAddPlan,
  type AddPlanAvailableModels,
} from '../src/sync/add-plan.js';
import {
  ADD_PLAN_APPLY_SUPPORTED_NINE_ROUTER_VERSIONS,
  AddPlanApplyError,
  applyAddPlanToNineRouterDb,
} from '../src/sync/add-plan-apply.js';
import { backupSqliteDbAtPath } from '../src/sync/write.js';

const TEMP_DIRS: string[] = [];
const CREDENTIAL_CANARY = 'add-plan-apply-credential-canary-must-not-leak';

/**
 * Exact `sqlite_master` DDL captured read-only from 9Router 0.6.2 (zero data, zero keys).
 */
const NINE_ROUTER_062_SCHEMA_SQL = `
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
  CREATE INDEX idx_ak_key ON apiKeys(key);
  CREATE INDEX idx_combo_name ON combos(name);
  CREATE INDEX idx_kv_scope ON kv(scope);
  CREATE INDEX idx_pc_priority ON providerConnections(provider, priority);
  CREATE INDEX idx_pc_provider ON providerConnections(provider);
  CREATE INDEX idx_pc_provider_active ON providerConnections(provider, isActive);
  CREATE INDEX idx_pn_type ON providerNodes(type);
  CREATE INDEX idx_pp_active ON proxyPools(isActive);
  CREATE INDEX idx_pp_status ON proxyPools(testStatus);
  CREATE INDEX idx_rd_conn ON requestDetails(connectionId);
  CREATE INDEX idx_rd_model ON requestDetails(model);
  CREATE INDEX idx_rd_provider ON requestDetails(provider);
  CREATE INDEX idx_rd_ts ON requestDetails(timestamp DESC);
  CREATE INDEX idx_uh_conn ON usageHistory(connectionId);
  CREATE INDEX idx_uh_key_ts ON usageHistory(apiKey, timestamp);
  CREATE INDEX idx_uh_model ON usageHistory(model);
  CREATE INDEX idx_uh_provider ON usageHistory(provider);
  CREATE INDEX idx_uh_ts ON usageHistory(timestamp DESC);
`;

interface ProviderActivationInput {
  provider: string;
  model: string;
  type: 'llm';
  evidence: {
    priceUsd: { input: number; output: number };
    contextTokens: number;
    outputModalities: string[];
    sources: Array<{ url: string; retrievedAt: string }>;
  };
}

interface ComboInsertionInput {
  combo: string;
  model: string;
  position: number;
  reason: string;
}

interface AddPlanBodyInput {
  schemaVersion: 1;
  router: string;
  providerActivations: ProviderActivationInput[];
  comboInsertions: ComboInsertionInput[];
}

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rs-c159-add-plan-apply-'));
  TEMP_DIRS.push(dir);
  return dir;
}

function canonicalHash(body: unknown): string {
  return createHash('sha256')
    .update(canonicalJsonStringify(body), 'utf8')
    .digest('hex')
    .toLowerCase();
}

function makeEvidence(
  overrides?: Partial<ProviderActivationInput['evidence']>
): ProviderActivationInput['evidence'] {
  return {
    priceUsd: { input: 0, output: 0 },
    contextTokens: 262_144,
    outputModalities: ['text'],
    sources: [
      {
        url: 'https://openrouter.ai/api/v1/models',
        retrievedAt: '2026-12-15T18:12:51Z',
      },
      {
        url: 'https://models.dev/api.json',
        retrievedAt: '2026-12-15T18:12:51Z',
      },
    ],
    ...overrides,
  };
}

function makePlanBody(overrides?: Partial<AddPlanBodyInput>): AddPlanBodyInput {
  return {
    schemaVersion: 1,
    router: '9router',
    providerActivations: [
      {
        provider: 'openrouter',
        model: 'meta/muse-ember-1.1:free',
        type: 'llm',
        evidence: makeEvidence({ contextTokens: 1_048_576 }),
      },
      {
        provider: 'groq',
        model: 'recursive/flint-v1.1:free',
        type: 'llm',
        evidence: makeEvidence({ contextTokens: 262_144 }),
      },
    ],
    comboInsertions: [
      {
        combo: '9Router-Agent',
        model: 'openrouter/meta/muse-ember-1.1:free',
        position: 0,
        reason: 'Insert free 1M-context model at head of 9Router-Agent.',
      },
      {
        combo: '9Router-Agent',
        model: 'groq/recursive/flint-v1.1:free',
        position: 2,
        reason: 'Insert free 262k-context model at index 2 of 9Router-Agent.',
      },
      {
        combo: '9Router-Dev',
        model: 'openrouter/meta/muse-ember-1.1:free',
        position: 1,
        reason: 'Insert free 1M-context model at index 1 of 9Router-Dev.',
      },
    ],
    ...overrides,
  };
}

function makeRawPlan(body: AddPlanBodyInput = makePlanBody()): {
  rawJson: string;
  planHash: string;
} {
  const planHash = canonicalHash(body);
  const full = { ...body, planHash };
  return { rawJson: JSON.stringify(full), planHash };
}

function makeAvailableModels(
  runtimeVersion = '0.6.2',
  providers: Readonly<Record<string, readonly string[]>> = {
    openrouter: ['openai/gpt-4o'],
    groq: ['llama-3.3-70b-versatile'],
  }
): AddPlanAvailableModels {
  return {
    runtimeVersion,
    byProvider: new Map(
      Object.entries(providers).map(([provider, modelIds]) => [
        canonicalProviderId(provider),
        new Set(modelIds),
      ])
    ),
  };
}

interface FixtureOptions {
  appVersion?: string | null;
  dropMetaTable?: boolean;
  openrouterActive?: boolean;
  groqActive?: boolean;
}

interface FixturePaths {
  rootDir: string;
  dbPath: string;
  backupsDir: string;
  stateDir: string;
}

function createNineRouter062Fixture(options: FixtureOptions = {}): FixturePaths {
  const rootDir = createTempDir();
  const dbPath = path.join(rootDir, 'data.sqlite');
  const backupsDir = path.join(rootDir, 'backups');
  const stateDir = path.join(rootDir, 'state');
  fs.mkdirSync(backupsDir, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });

  const db = new Database(dbPath);
  db.exec(NINE_ROUTER_062_SCHEMA_SQL);

  if (options.dropMetaTable) {
    db.exec('DROP TABLE _meta');
  } else if (options.appVersion !== null) {
    db.prepare("INSERT INTO _meta (key, value) VALUES ('appVersion', ?)").run(
      options.appVersion ?? '0.6.2'
    );
  }

  db.prepare(
    'INSERT INTO apiKeys (id, key, name, machineId, isActive, createdAt) VALUES (?, ?, ?, ?, ?, ?)'
  ).run('ak-1', `key-${CREDENTIAL_CANARY}`, 'synthetic-key', 'm-1', 1, '2026-12-01T00:00:00.000Z');

  db.prepare(
    `INSERT INTO providerConnections
      (id, provider, authType, name, email, priority, isActive, data, createdAt, updatedAt)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    'pc-or',
    'openrouter',
    'api_key',
    'OpenRouter',
    'not@example.invalid',
    1,
    options.openrouterActive === false ? 0 : 1,
    JSON.stringify({ secret: CREDENTIAL_CANARY }),
    '2026-12-01T00:00:00.000Z',
    '2026-12-01T00:00:00.000Z'
  );

  db.prepare(
    `INSERT INTO providerConnections
      (id, provider, authType, name, email, priority, isActive, data, createdAt, updatedAt)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    'pc-groq',
    'groq',
    'api_key',
    'Groq',
    'not@example.invalid',
    1,
    options.groqActive === false ? 0 : 1,
    JSON.stringify({ secret: CREDENTIAL_CANARY }),
    '2026-12-01T00:00:00.000Z',
    '2026-12-01T00:00:00.000Z'
  );

  db.prepare(
    'INSERT INTO providerNodes (id, type, name, data, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)'
  ).run(
    'pn-1',
    'openai-compatible',
    'SyntheticNode',
    JSON.stringify({ prefix: 'syn', baseUrl: 'https://models.example.invalid/v1' }),
    '2026-12-01T00:00:00.000Z',
    '2026-12-01T00:00:00.000Z'
  );

  db.prepare(
    'INSERT INTO proxyPools (id, isActive, testStatus, data, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)'
  ).run('pp-1', 1, 'ok', '{}', '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z');

  db.prepare(
    'INSERT INTO requestDetails (id, timestamp, provider, model, connectionId, status, data) VALUES (?, ?, ?, ?, ?, ?, ?)'
  ).run('rd-1', '2026-12-15T00:00:00.000Z', 'openrouter', 'existing/a', 'pc-or', '200', '{}');

  db.prepare('INSERT INTO settings (id, data) VALUES (1, ?)').run(
    JSON.stringify({ comboStrategies: { default: 'fallback' } })
  );

  db.prepare('INSERT INTO usageDaily (dateKey, data) VALUES (?, ?)').run(
    '2026-12-15',
    JSON.stringify({ requests: 5, cost: 0 })
  );

  db.prepare(
    'INSERT INTO usageHistory (timestamp, provider, model, connectionId, apiKey, endpoint, promptTokens, completionTokens, cost, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
  ).run('2026-12-15T00:00:00.000Z', 'openrouter', 'existing/a', 'pc-or', 'masked', '/v1/chat', 10, 20, 0, '200');

  // Existing unrelated kv rows (both disabledModels and an older customModels row)
  db.prepare("INSERT INTO kv (scope, key, value) VALUES ('disabledModels', ?, ?)").run(
    'openrouter',
    JSON.stringify(['legacy/disabled-model'])
  );
  db.prepare("INSERT INTO kv (scope, key, value) VALUES ('customModels', ?, ?)").run(
    'openrouter|existing/custom-free:free|llm',
    JSON.stringify({
      providerAlias: 'openrouter',
      id: 'existing/custom-free:free',
      type: 'llm',
      name: 'existing/custom-free:free',
    })
  );

  // Target combos + an untouched combo
  db.prepare(
    'INSERT INTO combos (id, name, kind, models, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)'
  ).run(
    'combo-agent',
    '9Router-Agent',
    null,
    JSON.stringify(['openrouter/existing-a', 'groq/existing-b']),
    '2026-12-01T00:00:00.000Z',
    '2026-12-13T16:58:51.138Z'
  );
  db.prepare(
    'INSERT INTO combos (id, name, kind, models, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)'
  ).run(
    'combo-dev',
    '9Router-Dev',
    null,
    JSON.stringify(['openrouter/dev-a', 'groq/dev-b']),
    '2026-12-01T00:00:00.000Z',
    '2026-12-13T16:58:51.138Z'
  );
  db.prepare(
    'INSERT INTO combos (id, name, kind, models, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)'
  ).run(
    'combo-untouched',
    'Untouched-Combo',
    null,
    JSON.stringify(['openrouter/keep-1']),
    '2026-12-01T00:00:00.000Z',
    '2026-12-10T00:00:00.000Z'
  );

  db.close();
  return { rootDir, dbPath, backupsDir, stateDir };
}

function hashAllTablesByName(dbPath: string): Record<string, string> {
  const db = new Database(dbPath, { readonly: true });
  try {
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name ASC")
      .all() as Array<{ name: string }>;
    const out: Record<string, string> = {};
    for (const { name } of tables) {
      const rows = db.prepare(`SELECT * FROM "${name.replace(/"/g, '""')}"`).all();
      const sorted = rows.map((row) => canonicalJsonStringify(row)).sort();
      out[name] = createHash('sha256').update(sorted.join('\n'), 'utf8').digest('hex');
    }
    return out;
  } finally {
    db.close();
  }
}

afterEach(() => {
  while (TEMP_DIRS.length > 0) {
    const dir = TEMP_DIRS.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('C159 PR-A — guarded apply layer for 9Router add-plan v1', { timeout: 60_000 }, () => {
  it('keeps ADD_PLAN_APPLY_SUPPORTED_NINE_ROUTER_VERSIONS separate from preview allowlist and restricted to 0.6.2', () => {
    expect(ADD_PLAN_APPLY_SUPPORTED_NINE_ROUTER_VERSIONS).toEqual(['0.6.2']);
    expect(ADD_PLAN_PREVIEW_VERIFIED_NINE_ROUTER_VERSIONS).toEqual(['0.5.119', '0.6.2']);
    expect(ADD_PLAN_APPLY_SUPPORTED_NINE_ROUTER_VERSIONS).not.toBe(
      ADD_PLAN_PREVIEW_VERIFIED_NINE_ROUTER_VERSIONS
    );
  });

  it('inserts missing customModels kv rows, inserts combo models at exact positions on 0.6.2 schema DB, leaves other tables unchanged, and records auto-safe-eligible propose receipts', async () => {
    const fixture = createNineRouter062Fixture();
    const hashesBefore = hashAllTablesByName(fixture.dbPath);
    const { rawJson, planHash } = makeRawPlan();
    const validated = validateAndVerifyAddPlan(rawJson, planHash);

    const result = await applyAddPlanToNineRouterDb({
      dbPath: fixture.dbPath,
      plan: validated,
      expectedPlanHash: planHash,
      backupsDir: fixture.backupsDir,
      stateDir: fixture.stateDir,
      availableModels: makeAvailableModels('0.6.2'),
      sandboxRehearsal: true,
    });

    expect(result.status).toBe('applied');
    expect(result.router).toBe('9router');
    expect(result.runtimeVersion).toBe('0.6.2');
    expect(result.planHash).toBe(planHash);
    expect(result.backupIntegrity).toBe('ok');
    expect(fs.existsSync(result.backupPath)).toBe(true);
    expect(result.readBackVerified).toBe(true);
    expect(result.appliedAtLevel).toBe('propose');
    expect(result.nonTargetTablesHashBefore).toBe(result.nonTargetTablesHashAfter);
    expect(result.insertedCustomModelKeys).toEqual([
      'openrouter|meta/muse-ember-1.1:free|llm',
      'groq|recursive/flint-v1.1:free|llm',
    ]);
    expect(JSON.stringify(result)).not.toContain(CREDENTIAL_CANARY);

    // Verify exact SQLite state after close
    const db = new Database(fixture.dbPath, { readonly: true });
    try {
      const kvRows = db
        .prepare('SELECT scope, key, value FROM kv ORDER BY scope ASC, key ASC')
        .all() as Array<{ scope: string; key: string; value: string }>;
      expect(kvRows).toEqual([
        {
          scope: 'customModels',
          key: 'groq|recursive/flint-v1.1:free|llm',
          value: JSON.stringify({
            providerAlias: 'groq',
            id: 'recursive/flint-v1.1:free',
            type: 'llm',
            name: 'recursive/flint-v1.1:free',
          }),
        },
        {
          scope: 'customModels',
          key: 'openrouter|existing/custom-free:free|llm',
          value: JSON.stringify({
            providerAlias: 'openrouter',
            id: 'existing/custom-free:free',
            type: 'llm',
            name: 'existing/custom-free:free',
          }),
        },
        {
          scope: 'customModels',
          key: 'openrouter|meta/muse-ember-1.1:free|llm',
          value: JSON.stringify({
            providerAlias: 'openrouter',
            id: 'meta/muse-ember-1.1:free',
            type: 'llm',
            name: 'meta/muse-ember-1.1:free',
          }),
        },
        {
          scope: 'disabledModels',
          key: 'openrouter',
          value: JSON.stringify(['legacy/disabled-model']),
        },
      ]);

      const agentRow = db
        .prepare("SELECT models FROM combos WHERE name = '9Router-Agent'")
        .get() as { models: string };
      expect(JSON.parse(agentRow.models)).toEqual([
        'openrouter/meta/muse-ember-1.1:free',
        'openrouter/existing-a',
        'groq/recursive/flint-v1.1:free',
        'groq/existing-b',
      ]);

      const devRow = db
        .prepare("SELECT models FROM combos WHERE name = '9Router-Dev'")
        .get() as { models: string };
      expect(JSON.parse(devRow.models)).toEqual([
        'openrouter/dev-a',
        'openrouter/meta/muse-ember-1.1:free',
        'groq/dev-b',
      ]);

      const untouchedRow = db
        .prepare("SELECT models, updatedAt FROM combos WHERE name = 'Untouched-Combo'")
        .get() as { models: string; updatedAt: string };
      expect(JSON.parse(untouchedRow.models)).toEqual(['openrouter/keep-1']);
      expect(untouchedRow.updatedAt).toBe('2026-12-10T00:00:00.000Z');
    } finally {
      db.close();
    }

    // Verify every non-target table hash is byte-for-byte identical
    const hashesAfter = hashAllTablesByName(fixture.dbPath);
    for (const [tableName, beforeHash] of Object.entries(hashesBefore)) {
      if (tableName === 'kv' || tableName === 'combos') continue;
      expect(hashesAfter[tableName], `table ${tableName} must not change`).toBe(beforeHash);
    }

    // Verify receipts in apply-history.json & assertEligibleForAutoSafe
    const history = readApplyHistory(fixture.stateDir);
    expect(history.present).toBe(true);
    expect(history.valid).toBe(true);
    expect(history.receipts).toHaveLength(2);
    for (const receipt of history.receipts) {
      expect(receipt.appliedAtLevel).toBe('propose');
      expect(receipt.success).toBe(true);
      expect(receipt.readBackVerified).toBe(true);
      expect(receipt.readBackLevel).toBe('db-real');
      expect(receipt.rolledBack).toBe(false);
      expect(receipt.operation).toBe('add-plan');
    }
    expect(
      assertEligibleForAutoSafe(fixture.stateDir, 'router:9router/9Router-Agent').planHash
    ).toBe(planHash);
    expect(
      assertEligibleForAutoSafe(fixture.stateDir, 'router:9router/9Router-Dev').planHash
    ).toBe(planHash);
  });

  it('refuses a repeat apply of the same plan with explicit preview blockers and zero extra backups or writes', async () => {
    const fixture = createNineRouter062Fixture();
    const { rawJson, planHash } = makeRawPlan();
    const validated = validateAndVerifyAddPlan(rawJson, planHash);

    await applyAddPlanToNineRouterDb({
      dbPath: fixture.dbPath,
      plan: validated,
      expectedPlanHash: planHash,
      backupsDir: fixture.backupsDir,
      stateDir: fixture.stateDir,
      availableModels: makeAvailableModels('0.6.2'),
      sandboxRehearsal: true,
    });

    const backupsAfterFirst = fs.readdirSync(fixture.backupsDir);
    const hashesAfterFirst = hashAllTablesByName(fixture.dbPath);

    let repeatError: unknown;
    try {
      await applyAddPlanToNineRouterDb({
        dbPath: fixture.dbPath,
        plan: validated,
        expectedPlanHash: planHash,
        backupsDir: fixture.backupsDir,
        stateDir: fixture.stateDir,
        availableModels: makeAvailableModels('0.6.2'),
        sandboxRehearsal: true,
      });
    } catch (err) {
      repeatError = err;
    }

    expect(repeatError).toBeInstanceOf(AddPlanApplyError);
    const typed = repeatError as AddPlanApplyError;
    expect(typed.code).toBe('add-plan-preview-blocked');
    const blockerCodes = typed.blockers.map((b) => b.code);
    expect(blockerCodes).toContain('model-already-custom');
    expect(blockerCodes).toContain('combo-model-already-present');
    expect(fs.readdirSync(fixture.backupsDir)).toEqual(backupsAfterFirst);
    expect(hashAllTablesByName(fixture.dbPath)).toEqual(hashesAfterFirst);
  });

  it('rejects planHash mismatch (wrong expectedPlanHash or tampered plan object) with zero backups and zero writes', async () => {
    const fixture = createNineRouter062Fixture();
    const hashesBefore = hashAllTablesByName(fixture.dbPath);
    const { rawJson, planHash } = makeRawPlan();
    const validated = validateAndVerifyAddPlan(rawJson, planHash);

    await expect(
      applyAddPlanToNineRouterDb({
        dbPath: fixture.dbPath,
        plan: validated,
        expectedPlanHash: '0'.repeat(64),
        backupsDir: fixture.backupsDir,
        stateDir: fixture.stateDir,
        availableModels: makeAvailableModels('0.6.2'),
        sandboxRehearsal: true,
      })
    ).rejects.toMatchObject({
      name: 'AddPlanValidationError',
      code: 'add-plan-hash-mismatch',
    });

    const tampered = {
      ...validated,
      comboInsertions: validated.comboInsertions.map((ins, i) =>
        i === 0 ? { ...ins, position: 1 } : ins
      ),
    };
    await expect(
      applyAddPlanToNineRouterDb({
        dbPath: fixture.dbPath,
        plan: tampered,
        expectedPlanHash: planHash,
        backupsDir: fixture.backupsDir,
        stateDir: fixture.stateDir,
        availableModels: makeAvailableModels('0.6.2'),
        sandboxRehearsal: true,
      })
    ).rejects.toMatchObject({
      name: 'AddPlanValidationError',
      code: 'add-plan-hash-mismatch',
    });

    expect(fs.readdirSync(fixture.backupsDir)).toEqual([]);
    expect(hashAllTablesByName(fixture.dbPath)).toEqual(hashesBefore);
  });

  it('rejects when preview reports any blocker (non-zero price, inactive provider, or empty catalog)', async () => {
    const fixture = createNineRouter062Fixture({ groqActive: false });
    const hashesBefore = hashAllTablesByName(fixture.dbPath);
    const { rawJson, planHash } = makeRawPlan(
      makePlanBody({
        providerActivations: [
          {
            provider: 'openrouter',
            model: 'meta/paid-model',
            type: 'llm',
            evidence: makeEvidence({ priceUsd: { input: 0, output: 0.5 } }),
          },
          {
            provider: 'groq',
            model: 'recursive/flint-v1.1:free',
            type: 'llm',
            evidence: makeEvidence(),
          },
        ],
        comboInsertions: [
          {
            combo: '9Router-Agent',
            model: 'openrouter/meta/paid-model',
            position: 0,
            reason: 'Paid model must be blocked.',
          },
          {
            combo: '9Router-Dev',
            model: 'groq/recursive/flint-v1.1:free',
            position: 0,
            reason: 'Inactive provider must be blocked.',
          },
        ],
      })
    );
    const validated = validateAndVerifyAddPlan(rawJson, planHash);

    let caught: unknown;
    try {
      await applyAddPlanToNineRouterDb({
        dbPath: fixture.dbPath,
        plan: validated,
        expectedPlanHash: planHash,
        backupsDir: fixture.backupsDir,
        stateDir: fixture.stateDir,
        availableModels: makeAvailableModels('0.6.2', { openrouter: [], groq: ['llama-3.3-70b-versatile'] }),
        sandboxRehearsal: true,
      });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(AddPlanApplyError);
    const typed = caught as AddPlanApplyError;
    expect(typed.code).toBe('add-plan-preview-blocked');
    const codes = typed.blockers.map((b) => b.code);
    expect(codes).toContain('price-not-zero');
    expect(codes).toContain('provider-connection-inactive');
    expect(codes).toContain('available-models-unverified');
    expect(fs.readdirSync(fixture.backupsDir)).toEqual([]);
    expect(hashAllTablesByName(fixture.dbPath)).toEqual(hashesBefore);
  });

  it.each([
    { label: '0.6.1', opts: { appVersion: '0.6.1' }, ver: '0.6.1' },
    { label: '0.7.0', opts: { appVersion: '0.7.0' }, ver: '0.7.0' },
    { label: '0.5.119 (preview-only, not apply-supported)', opts: { appVersion: '0.5.119' }, ver: '0.5.119' },
    { label: 'missing appVersion row', opts: { appVersion: null }, ver: '0.6.2' },
    { label: 'unreadable _meta table', opts: { dropMetaTable: true }, ver: '0.6.2' },
  ])('rejects unsupported or unreadable runtime version ($label) before creating backup or writing', async ({ opts, ver }) => {
    const fixture = createNineRouter062Fixture(opts);
    const hashesBefore = hashAllTablesByName(fixture.dbPath);
    const { rawJson, planHash } = makeRawPlan();
    const validated = validateAndVerifyAddPlan(rawJson, planHash);

    await expect(
      applyAddPlanToNineRouterDb({
        dbPath: fixture.dbPath,
        plan: validated,
        expectedPlanHash: planHash,
        backupsDir: fixture.backupsDir,
        stateDir: fixture.stateDir,
        availableModels: makeAvailableModels(ver),
        sandboxRehearsal: true,
      })
    ).rejects.toMatchObject({
      name: 'AddPlanApplyError',
      code: 'apply-runtime-version-unsupported',
    });

    expect(fs.readdirSync(fixture.backupsDir)).toEqual([]);
    expect(hashAllTablesByName(fixture.dbPath)).toEqual(hashesBefore);
  });

  it.each(['omniroute', 'litellm'])('rejects unsupported router "%s" with add-unsupported-router', async (routerName) => {
    const fixture = createNineRouter062Fixture();
    const hashesBefore = hashAllTablesByName(fixture.dbPath);
    const body = makePlanBody({ router: routerName });
    const planHash = canonicalHash(body);
    const rawPlan = JSON.stringify({ ...body, planHash });

    await expect(
      applyAddPlanToNineRouterDb({
        dbPath: fixture.dbPath,
        plan: rawPlan,
        expectedPlanHash: planHash,
        backupsDir: fixture.backupsDir,
        stateDir: fixture.stateDir,
        availableModels: makeAvailableModels('0.6.2'),
        sandboxRehearsal: true,
      })
    ).rejects.toSatisfy((err: unknown) => {
      return err instanceof AddPlanValidationError && err.code === 'add-unsupported-router';
    });

    expect(fs.readdirSync(fixture.backupsDir)).toEqual([]);
    expect(hashAllTablesByName(fixture.dbPath)).toEqual(hashesBefore);
  });

  it('aborts the single transaction when a combo hash drifts mid-flight (COMBO_CONTENT_DRIFT_TOCTOU), leaving zero kv or combo writes', async () => {
    const fixture = createNineRouter062Fixture();
    const { rawJson, planHash } = makeRawPlan();
    const validated = validateAndVerifyAddPlan(rawJson, planHash);

    await expect(
      applyAddPlanToNineRouterDb({
        dbPath: fixture.dbPath,
        plan: validated,
        expectedPlanHash: planHash,
        backupsDir: fixture.backupsDir,
        stateDir: fixture.stateDir,
        availableModels: makeAvailableModels('0.6.2'),
        sandboxRehearsal: true,
        beforeTxHook: (targetDbPath) => {
          // Mutate the second combo (9Router-Dev) after preview & backup succeed,
          // proving both kv inserts and the first combo update roll back atomically.
          const concurrent = new Database(targetDbPath);
          concurrent
            .prepare("UPDATE combos SET models = ? WHERE name = '9Router-Dev'")
            .run(JSON.stringify(['openrouter/dev-a', 'groq/dev-b', 'openrouter/external-drift']));
          concurrent.close();
        },
      })
    ).rejects.toMatchObject({
      name: 'AddPlanApplyError',
      code: 'COMBO_CONTENT_DRIFT_TOCTOU',
    });

    const db = new Database(fixture.dbPath, { readonly: true });
    try {
      const customCount = db
        .prepare("SELECT COUNT(*) AS n FROM kv WHERE scope = 'customModels'")
        .get() as { n: number };
      // Only the 1 pre-existing customModels row remains; neither of the 2 planned rows was committed!
      expect(customCount.n).toBe(1);

      const agentRow = db
        .prepare("SELECT models FROM combos WHERE name = '9Router-Agent'")
        .get() as { models: string };
      expect(JSON.parse(agentRow.models)).toEqual(['openrouter/existing-a', 'groq/existing-b']);
    } finally {
      db.close();
    }

    const history = readApplyHistory(fixture.stateDir);
    expect(history.valid).toBe(true);
    for (const r of history.receipts) {
      expect(r.success).toBe(false);
      expect(r.readBackVerified).toBe(false);
    }
  });

  it.each([
    {
      faultName: 'corrupted kv customModels row',
      injectFault: (targetDbPath: string) => {
        const faultDb = new Database(targetDbPath);
        faultDb
          .prepare("DELETE FROM kv WHERE scope = 'customModels' AND key = ?")
          .run('groq|recursive/flint-v1.1:free|llm');
        faultDb.close();
      },
    },
    {
      faultName: 'corrupted combo step order',
      injectFault: (targetDbPath: string) => {
        const faultDb = new Database(targetDbPath);
        faultDb
          .prepare("UPDATE combos SET models = ? WHERE name = '9Router-Agent'")
          .run(
            JSON.stringify([
              'openrouter/existing-a',
              'openrouter/meta/muse-ember-1.1:free',
              'groq/recursive/flint-v1.1:free',
              'groq/existing-b',
            ])
          );
        faultDb.close();
      },
    },
    {
      faultName: 'unexpected mutation in non-target table settings',
      injectFault: (targetDbPath: string) => {
        const faultDb = new Database(targetDbPath);
        faultDb
          .prepare('UPDATE settings SET data = ? WHERE id = 1')
          .run(JSON.stringify({ tampered: true }));
        faultDb.close();
      },
    },
  ])('rolls back the entire database from backup when post-write read-back detects $faultName', async ({ injectFault }) => {
    const fixture = createNineRouter062Fixture();
    const hashesBefore = hashAllTablesByName(fixture.dbPath);
    const { rawJson, planHash } = makeRawPlan();
    const validated = validateAndVerifyAddPlan(rawJson, planHash);

    await expect(
      applyAddPlanToNineRouterDb({
        dbPath: fixture.dbPath,
        plan: validated,
        expectedPlanHash: planHash,
        backupsDir: fixture.backupsDir,
        stateDir: fixture.stateDir,
        availableModels: makeAvailableModels('0.6.2'),
        sandboxRehearsal: true,
        afterWriteBeforeVerifyHook: injectFault,
      })
    ).rejects.toMatchObject({
      name: 'AddPlanApplyError',
      code: 'add-plan-readback-failed',
      rolledBack: true,
    });

    // Every single table (including kv, combos, and settings) must match pre-apply state!
    expect(hashAllTablesByName(fixture.dbPath)).toEqual(hashesBefore);

    const history = readApplyHistory(fixture.stateDir);
    expect(history.valid).toBe(true);
    expect(history.receipts).toHaveLength(2);
    for (const r of history.receipts) {
      expect(r.success).toBe(false);
      expect(r.readBackVerified).toBe(false);
      expect(r.rolledBack).toBe(true);
    }
  });

  it('does not write to the database or record receipts when backup creation or integrity check fails', async () => {
    const fixture = createNineRouter062Fixture();
    const hashesBefore = hashAllTablesByName(fixture.dbPath);
    const { rawJson, planHash } = makeRawPlan();
    const validated = validateAndVerifyAddPlan(rawJson, planHash);

    // Case A: backupsDir points to an existing regular file so backupSqliteDbAtPath fails
    const invalidBackupsFile = path.join(fixture.rootDir, 'not-a-directory.txt');
    fs.writeFileSync(invalidBackupsFile, 'blocker', 'utf8');

    await expect(
      applyAddPlanToNineRouterDb({
        dbPath: fixture.dbPath,
        plan: validated,
        expectedPlanHash: planHash,
        backupsDir: invalidBackupsFile,
        stateDir: fixture.stateDir,
        availableModels: makeAvailableModels('0.6.2'),
        sandboxRehearsal: true,
      })
    ).rejects.toMatchObject({
      name: 'AddPlanApplyError',
      code: 'add-plan-backup-failed',
    });

    // Case B: backupFn returns non-ok integrity
    const badBackupFile = path.join(fixture.backupsDir, 'corrupt.sqlite');
    fs.writeFileSync(badBackupFile, 'corrupt', 'utf8');
    await expect(
      applyAddPlanToNineRouterDb({
        dbPath: fixture.dbPath,
        plan: validated,
        expectedPlanHash: planHash,
        backupsDir: fixture.backupsDir,
        stateDir: fixture.stateDir,
        availableModels: makeAvailableModels('0.6.2'),
        sandboxRehearsal: true,
        backupFn: () => ({
          path: badBackupFile,
          integrity: 'corrupt page 1',
          bytes: 7,
        }),
      })
    ).rejects.toMatchObject({
      name: 'AddPlanApplyError',
      code: 'add-plan-backup-failed',
    });

    expect(hashAllTablesByName(fixture.dbPath)).toEqual(hashesBefore);
    expect(readApplyHistory(fixture.stateDir).present).toBe(false);
  });

  it('fails closed without ApprovalToken when sandboxRehearsal is omitted on non-TTY and never leaks credential canary', async () => {
    if (process.stdin.isTTY === true && process.stdout.isTTY === true) {
      return;
    }
    const fixture = createNineRouter062Fixture();
    const hashesBefore = hashAllTablesByName(fixture.dbPath);
    const { rawJson, planHash } = makeRawPlan();
    const validated = validateAndVerifyAddPlan(rawJson, planHash);

    let errCaught: unknown;
    try {
      await applyAddPlanToNineRouterDb({
        dbPath: fixture.dbPath,
        plan: validated,
        expectedPlanHash: planHash,
        backupsDir: fixture.backupsDir,
        stateDir: fixture.stateDir,
        availableModels: makeAvailableModels('0.6.2'),
      });
    } catch (err) {
      errCaught = err;
    }

    expect(errCaught).toBeInstanceOf(ConsentValidationError);
    expect((errCaught as ConsentValidationError).code).toBe('APPROVAL_TOKEN_REQUIRED');
    expect(String(errCaught)).not.toContain(CREDENTIAL_CANARY);
    expect(fs.readdirSync(fixture.backupsDir)).toEqual([]);
    expect(hashAllTablesByName(fixture.dbPath)).toEqual(hashesBefore);
  });
});

describe('C159 PR-A rework — negative guards, read-back fences and hot-table fence', { timeout: 60_000 }, () => {
  function setup(): {
    fixture: FixturePaths;
    planHash: string;
    base: Parameters<typeof applyAddPlanToNineRouterDb>[0];
  } {
    const fixture = createNineRouter062Fixture();
    const { rawJson, planHash } = makeRawPlan();
    return {
      fixture,
      planHash,
      base: {
        dbPath: fixture.dbPath,
        plan: validateAndVerifyAddPlan(rawJson, planHash),
        expectedPlanHash: planHash,
        backupsDir: fixture.backupsDir,
        stateDir: fixture.stateDir,
        availableModels: makeAvailableModels('0.6.2'),
        sandboxRehearsal: true,
      },
    };
  }

  function exec(dbPath: string, sql: string, ...params: unknown[]): void {
    const db = new Database(dbPath);
    try {
      db.prepare(sql).run(...params);
    } finally {
      db.close();
    }
  }

  it('aborts when appVersion changes to an unsupported value inside the transaction window', async () => {
    const { fixture, base } = setup();
    const before = hashAllTablesByName(fixture.dbPath);
    await expect(
      applyAddPlanToNineRouterDb({
        ...base,
        beforeTxHook: (p) => exec(p, "UPDATE _meta SET value = '0.7.0' WHERE key = 'appVersion'"),
      })
    ).rejects.toMatchObject({ name: 'AddPlanApplyError', code: 'apply-runtime-version-unsupported' });
    const after = hashAllTablesByName(fixture.dbPath);
    expect(after['kv']).toBe(before['kv']);
    expect(after['combos']).toBe(before['combos']);
  });

  it('rejects a pre-built audit whose planHash differs from the verified plan, before any backup', async () => {
    const { fixture, base } = setup();
    const before = hashAllTablesByName(fixture.dbPath);
    await expect(
      applyAddPlanToNineRouterDb({
        ...base,
        sandboxRehearsal: undefined,
        audit: {
          operation: 'add-plan',
          planHash: 'f'.repeat(64),
          source: 'routersync-cli',
          build: 'test',
          stateDir: fixture.stateDir,
          approvalToken: 'synthetic-token',
        },
      })
    ).rejects.toMatchObject({ name: 'AddPlanValidationError', code: 'add-plan-hash-mismatch' });
    expect(fs.readdirSync(fixture.backupsDir)).toEqual([]);
    expect(hashAllTablesByName(fixture.dbPath)).toEqual(before);
  });

  it.each([
    { label: 'combo row deleted', sql: "DELETE FROM combos WHERE name = '9Router-Agent'" },
    {
      label: 'combo id replaced (same name and models)',
      sql: "UPDATE combos SET id = 'combo-agent-replaced' WHERE name = '9Router-Agent'",
    },
  ])('aborts atomically with COMBO_CONTENT_DRIFT_TOCTOU when $label after preview', async ({ sql }) => {
    const { fixture, base } = setup();
    await expect(
      applyAddPlanToNineRouterDb({ ...base, beforeTxHook: (p) => exec(p, sql) })
    ).rejects.toMatchObject({ name: 'AddPlanApplyError', code: 'COMBO_CONTENT_DRIFT_TOCTOU' });
    const db = new Database(fixture.dbPath, { readonly: true });
    try {
      expect((db.prepare("SELECT COUNT(*) AS n FROM kv WHERE scope = 'customModels'").get() as { n: number }).n).toBe(1);
      const dev = db.prepare("SELECT models FROM combos WHERE name = '9Router-Dev'").get() as { models: string };
      expect(JSON.parse(dev.models)).toEqual(['openrouter/dev-a', 'groq/dev-b']);
    } finally {
      db.close();
    }
  });

  it.each([
    { combo: '9Router-Agent', position: 3 },
    { combo: '9Router-Dev', position: 3 },
  ])('blocks a final position outside the resulting combo length before any write ($combo @ $position)', async ({ combo, position }) => {
    const fixture = createNineRouter062Fixture();
    const before = hashAllTablesByName(fixture.dbPath);
    const body = makePlanBody({
      providerActivations: [
        {
          provider: 'openrouter',
          model: 'meta/muse-ember-1.1:free',
          type: 'llm',
          evidence: makeEvidence(),
        },
      ],
      comboInsertions: [
        { combo, model: 'openrouter/meta/muse-ember-1.1:free', position, reason: 'Out-of-range position must block.' },
      ],
    });
    const { rawJson, planHash } = makeRawPlan(body);
    let caught: unknown;
    try {
      await applyAddPlanToNineRouterDb({
        dbPath: fixture.dbPath,
        plan: validateAndVerifyAddPlan(rawJson, planHash),
        expectedPlanHash: planHash,
        backupsDir: fixture.backupsDir,
        stateDir: fixture.stateDir,
        availableModels: makeAvailableModels('0.6.2'),
        sandboxRehearsal: true,
      });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(AddPlanApplyError);
    expect((caught as AddPlanApplyError).code).toBe('add-plan-preview-blocked');
    expect((caught as AddPlanApplyError).blockers.map((b) => b.code)).toContain('combo-position-out-of-range');
    expect(fs.readdirSync(fixture.backupsDir)).toEqual([]);
    expect(hashAllTablesByName(fixture.dbPath)).toEqual(before);
  });

  it.each([
    {
      label: 'a cold table changes (settings)',
      reason: 'table "settings" mutated',
      fault: (p: string) => exec(p, 'UPDATE settings SET data = ? WHERE id = 1', JSON.stringify({ tampered: 1 })),
    },
    {
      label: 'another cold table changes (providerConnections)',
      reason: 'table "providerConnections" mutated',
      fault: (p: string) => exec(p, "UPDATE providerConnections SET name = 'renamed' WHERE id = 'pc-or'"),
    },
    {
      label: 'kv gains an unrelated row (count mismatch)',
      reason: 'kv count mismatch',
      fault: (p: string) => exec(p, "INSERT INTO kv (scope, key, value) VALUES ('customModels', 'rogue|x|llm', '{}')"),
    },
    {
      label: 'kv value changes on an existing row (content mismatch)',
      reason: 'kv content mismatch',
      fault: (p: string) => exec(p, "UPDATE kv SET value = '[]' WHERE scope = 'disabledModels' AND key = 'openrouter'"),
    },
    {
      label: 'a combo outside the plan is mutated',
      reason: 'untouched combo "Untouched-Combo" mutated',
      fault: (p: string) => exec(p, "UPDATE combos SET models = '[\"x/y\"]' WHERE name = 'Untouched-Combo'"),
    },
    {
      label: 'a combo kind changes',
      reason: 'metadata mismatch',
      fault: (p: string) => exec(p, "UPDATE combos SET kind = 'paid' WHERE name = '9Router-Dev'"),
    },
  ])('read-back detects $label and restores the cold tables from backup', async ({ reason, fault }) => {
    const { fixture, base } = setup();
    const before = hashAllTablesByName(fixture.dbPath);
    let caught: unknown;
    try {
      await applyAddPlanToNineRouterDb({ ...base, afterWriteBeforeVerifyHook: fault });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(AddPlanApplyError);
    expect((caught as AddPlanApplyError).code).toBe('add-plan-readback-failed');
    expect((caught as AddPlanApplyError).rolledBack).toBe(true);
    expect(String(caught)).toContain(reason);
    expect(hashAllTablesByName(fixture.dbPath)).toEqual(before);
  });

  it('does not false-rollback when only hot telemetry tables receive traffic during the write window', async () => {
    const { fixture, base } = setup();
    const result = await applyAddPlanToNineRouterDb({
      ...base,
      afterWriteBeforeVerifyHook: (p) => {
        exec(p, "INSERT INTO usageHistory (timestamp, provider, model, status) VALUES ('2026-12-16T00:00:00.000Z', 'groq', 'live/a', '200')");
        exec(p, "INSERT INTO requestDetails (id, timestamp, provider, model, status, data) VALUES ('rd-live', '2026-12-16T00:00:00.000Z', 'groq', 'live/a', '200', '{}')");
        exec(p, "UPDATE usageDaily SET data = '{\"requests\":6}' WHERE dateKey = '2026-12-15'");
        exec(p, "UPDATE proxyPools SET testStatus = 'busy' WHERE id = 'pp-1'");
      },
    });
    expect(result.status).toBe('applied');
    expect(result.readBackVerified).toBe(true);
    const db = new Database(fixture.dbPath, { readonly: true });
    try {
      expect((db.prepare('SELECT COUNT(*) AS n FROM usageHistory').get() as { n: number }).n).toBe(2);
      expect((db.prepare('SELECT COUNT(*) AS n FROM requestDetails').get() as { n: number }).n).toBe(2);
    } finally {
      db.close();
    }
  });

  it('rollback restores cold tables but never deletes or overwrites live hot-table rows or the autoincrement counter', async () => {
    const { fixture, base } = setup();
    await expect(
      applyAddPlanToNineRouterDb({
        ...base,
        afterWriteBeforeVerifyHook: (p) => {
          exec(p, "INSERT INTO usageHistory (timestamp, provider, model, status) VALUES ('2026-12-16T00:00:00.000Z', 'groq', 'live/a', '200')");
          exec(p, "INSERT INTO requestDetails (id, timestamp, provider, model, status, data) VALUES ('rd-live', '2026-12-16T00:00:00.000Z', 'groq', 'live/a', '200', '{}')");
          exec(p, 'UPDATE settings SET data = ? WHERE id = 1', JSON.stringify({ tampered: 1 }));
        },
      })
    ).rejects.toMatchObject({ code: 'add-plan-readback-failed', rolledBack: true });
    const db = new Database(fixture.dbPath, { readonly: true });
    try {
      expect((db.prepare('SELECT COUNT(*) AS n FROM usageHistory').get() as { n: number }).n).toBe(2);
      expect((db.prepare("SELECT COUNT(*) AS n FROM requestDetails WHERE id = 'rd-live'").get() as { n: number }).n).toBe(1);
      expect((db.prepare('SELECT data FROM settings WHERE id = 1').get() as { data: string }).data).toBe(
        JSON.stringify({ comboStrategies: { default: 'fallback' } })
      );
      expect((db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'usageHistory'").get() as { seq: number }).seq).toBe(2);
    } finally {
      db.close();
    }
  });

  it('refuses to create a backup or write while the emergency freeze is active', async () => {
    const { fixture, base } = setup();
    const before = hashAllTablesByName(fixture.dbPath);
    activateFreeze(fixture.stateDir, 'qa-freeze-test');
    await expect(applyAddPlanToNineRouterDb(base)).rejects.toMatchObject({
      name: 'ConsentValidationError',
      code: 'WRITE_FROZEN',
    });
    expect(fs.readdirSync(fixture.backupsDir)).toEqual([]);
    expect(hashAllTablesByName(fixture.dbPath)).toEqual(before);
  });
});

describe('C159 PR-A Wave 2C — final mutant-killing negative tests', { timeout: 60_000 }, () => {
  function setup(): {
    fixture: FixturePaths;
    base: Parameters<typeof applyAddPlanToNineRouterDb>[0];
  } {
    const fixture = createNineRouter062Fixture();
    const { rawJson, planHash } = makeRawPlan();
    return {
      fixture,
      base: {
        dbPath: fixture.dbPath,
        plan: validateAndVerifyAddPlan(rawJson, planHash),
        expectedPlanHash: planHash,
        backupsDir: fixture.backupsDir,
        stateDir: fixture.stateDir,
        availableModels: makeAvailableModels('0.6.2'),
        sandboxRehearsal: true,
      },
    };
  }

  function execSql(dbPath: string, ...statements: string[]): void {
    const db = new Database(dbPath);
    try {
      for (const s of statements) db.exec(s);
    } finally {
      db.close();
    }
  }

  const TAMPER_SETTINGS = (p: string): void =>
    execSql(p, `UPDATE settings SET data = '{"tampered":1}' WHERE id = 1`);

  async function capture(run: () => Promise<unknown>): Promise<AddPlanApplyError> {
    try {
      await run();
    } catch (err) {
      expect(err).toBeInstanceOf(AddPlanApplyError);
      return err as AddPlanApplyError;
    }
    throw new Error('expected applyAddPlanToNineRouterDb to reject');
  }

  it('detects an extra cold table created after the pre-snapshot (table-set size mismatch)', async () => {
    const { fixture, base } = setup();
    const err = await capture(() =>
      applyAddPlanToNineRouterDb({
        ...base,
        backupFn: (dbPath, dir, router, opts) => {
          const backup = backupSqliteDbAtPath(dbPath, dir, router, opts);
          execSql(dbPath, 'CREATE TABLE extra_cold_table (id TEXT)');
          return backup;
        },
      })
    );
    expect(err.code).toBe('add-plan-readback-failed');
    expect(String(err)).toContain('non-target table set mismatch');
    expect(readApplyHistory(fixture.stateDir).present).toBe(true);
  });

  it('detects a rogue combo row appearing during the write (combos count mismatch) and rolls back', async () => {
    const { fixture, base } = setup();
    execSql(
      fixture.dbPath,
      `CREATE TRIGGER rogue_combo AFTER UPDATE ON combos BEGIN
         INSERT OR IGNORE INTO combos (id, name, models, kind, createdAt, updatedAt)
         VALUES ('rogue-id', 'RogueCombo', '[]', NULL, '2026-01-01', '2026-01-01');
       END;`
    );
    const err = await capture(() => applyAddPlanToNineRouterDb(base));
    expect(err.code).toBe('add-plan-readback-failed');
    expect(String(err)).toContain('combos count mismatch');
    expect(err.rolledBack).toBe(true);
    const db = new Database(fixture.dbPath, { readonly: true });
    try {
      expect((db.prepare("SELECT COUNT(*) AS n FROM combos WHERE name = 'RogueCombo'").get() as { n: number }).n).toBe(0);
      expect((db.prepare("SELECT COUNT(*) AS n FROM kv WHERE key LIKE '%muse-ember%'").get() as { n: number }).n).toBe(0);
    } finally {
      db.close();
    }
  });

  it('refuses to restore from a backup that fails PRAGMA integrity_check (rolledBack false)', async () => {
    const { base } = setup();
    const err = await capture(() =>
      applyAddPlanToNineRouterDb({
        ...base,
        afterWriteBeforeVerifyHook: TAMPER_SETTINGS,
        backupFn: (dbPath, dir, router, opts) => {
          const backup = backupSqliteDbAtPath(dbPath, dir, router, opts);
          // Append one orphan page and bump the header page count: data stays readable, but
          // PRAGMA integrity_check reports the page as "never used" and cannot return 'ok'.
          const fd = fs.openSync(backup.path, 'r+');
          try {
            const header = Buffer.alloc(100);
            fs.readSync(fd, header, 0, 100, 0);
            const rawPageSize = header.readUInt16BE(16);
            const pageSize = rawPageSize === 1 ? 65536 : rawPageSize;
            const pageCount = header.readUInt32BE(28);
            fs.writeSync(fd, Buffer.alloc(pageSize), 0, pageSize, pageCount * pageSize);
            const bumped = Buffer.alloc(4);
            bumped.writeUInt32BE(pageCount + 1, 0);
            fs.writeSync(fd, bumped, 0, 4, 28);
          } finally {
            fs.closeSync(fd);
          }
          return backup;
        },
      })
    );
    expect(err.code).toBe('add-plan-readback-failed');
    expect(err.rolledBack).toBe(false);
  });

  it('reports rolledBack false when the restored state still differs from the pre-snapshot', async () => {
    const { base } = setup();
    const err = await capture(() =>
      applyAddPlanToNineRouterDb({
        ...base,
        afterWriteBeforeVerifyHook: TAMPER_SETTINGS,
        backupFn: (dbPath, dir, router, opts) => {
          const backup = backupSqliteDbAtPath(dbPath, dir, router, opts);
          execSql(backup.path, `UPDATE settings SET data = '{"backupDrift":1}' WHERE id = 1`);
          return backup;
        },
      })
    );
    expect(err.code).toBe('add-plan-readback-failed');
    expect(err.rolledBack).toBe(false);
  });

  it('rejects sandboxRehearsal with a stateDir outside os.tmpdir() before any backup or write', async () => {
    const { fixture, base } = setup();
    const before = hashAllTablesByName(fixture.dbPath);
    const outside = path.resolve('rs-non-tmp-state-dir-must-not-be-created');
    try {
      await expect(applyAddPlanToNineRouterDb({ ...base, stateDir: outside })).rejects.toThrow();
      expect(fs.readdirSync(fixture.backupsDir)).toEqual([]);
      expect(hashAllTablesByName(fixture.dbPath)).toEqual(before);
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it('reports rolledBack false when the backup lacks a kv row present in the pre-snapshot (kv size mismatch)', async () => {
    const { base } = setup();
    const err = await capture(() =>
      applyAddPlanToNineRouterDb({
        ...base,
        afterWriteBeforeVerifyHook: TAMPER_SETTINGS,
        backupFn: (dbPath, dir, router, opts) => {
          const backup = backupSqliteDbAtPath(dbPath, dir, router, opts);
          // Backup is a strict subset of the pre-snapshot kv rows: the restored DB has fewer rows.
          execSql(backup.path, "DELETE FROM kv WHERE scope = 'disabledModels'");
          return backup;
        },
      })
    );
    expect(err.code).toBe('add-plan-readback-failed');
    expect(err.rolledBack).toBe(false);
  });

  it('M06: reports rolledBack false when the backup lacks a combo row present in the pre-snapshot (combos size mismatch)', async () => {
    const { base } = setup();
    const err = await capture(() =>
      applyAddPlanToNineRouterDb({
        ...base,
        afterWriteBeforeVerifyHook: TAMPER_SETTINGS,
        backupFn: (dbPath, dir, router, opts) => {
          const backup = backupSqliteDbAtPath(dbPath, dir, router, opts);
          execSql(backup.path, "DELETE FROM combos WHERE name = 'Untouched-Combo'");
          return backup;
        },
      })
    );
    expect(err.code).toBe('add-plan-readback-failed');
    expect(err.rolledBack).toBe(false);
  });

  it('M07: reports rolledBack false when a backup kv value differs while the kv row count is equal', async () => {
    const { base } = setup();
    const err = await capture(() =>
      applyAddPlanToNineRouterDb({
        ...base,
        afterWriteBeforeVerifyHook: TAMPER_SETTINGS,
        backupFn: (dbPath, dir, router, opts) => {
          const backup = backupSqliteDbAtPath(dbPath, dir, router, opts);
          execSql(backup.path, `UPDATE kv SET value = '["tampered"]' WHERE scope = 'disabledModels'`);
          return backup;
        },
      })
    );
    expect(err.code).toBe('add-plan-readback-failed');
    expect(err.rolledBack).toBe(false);
  });

  it('M14: createdAt drift is caught by verifyAfterWrite (rolled back) and by snapEquals after restore (rolledBack false)', async () => {
    const live = setup();
    execSql(
      live.fixture.dbPath,
      `CREATE TRIGGER drift_created AFTER UPDATE ON combos WHEN NEW.name = '9Router-Dev' BEGIN
         UPDATE combos SET createdAt = '1999-01-01' WHERE name = '9Router-Dev';
       END;`
    );
    const errLive = await capture(() => applyAddPlanToNineRouterDb(live.base));
    expect(errLive.code).toBe('add-plan-readback-failed');
    expect(String(errLive)).toContain('metadata mismatch');
    expect(errLive.rolledBack).toBe(true);

    const restored = setup();
    const errRestore = await capture(() =>
      applyAddPlanToNineRouterDb({
        ...restored.base,
        afterWriteBeforeVerifyHook: TAMPER_SETTINGS,
        backupFn: (dbPath, dir, router, opts) => {
          const backup = backupSqliteDbAtPath(dbPath, dir, router, opts);
          execSql(backup.path, `UPDATE combos SET createdAt = '1999-01-01' WHERE name = 'Untouched-Combo'`);
          return backup;
        },
      })
    );
    expect(errRestore.code).toBe('add-plan-readback-failed');
    expect(errRestore.rolledBack).toBe(false);
  });

  it('M15: updatedAt drift is caught by verifyAfterWrite (rolled back) and by snapEquals after restore (rolledBack false)', async () => {
    const live = setup();
    execSql(
      live.fixture.dbPath,
      `CREATE TRIGGER drift_updated AFTER UPDATE ON combos WHEN NEW.name = '9Router-Dev' BEGIN
         UPDATE combos SET updatedAt = '1999-01-01' WHERE name = 'Untouched-Combo';
       END;`
    );
    const errLive = await capture(() => applyAddPlanToNineRouterDb(live.base));
    expect(errLive.code).toBe('add-plan-readback-failed');
    expect(String(errLive)).toContain('untouched combo');
    expect(errLive.rolledBack).toBe(true);

    const restored = setup();
    const errRestore = await capture(() =>
      applyAddPlanToNineRouterDb({
        ...restored.base,
        afterWriteBeforeVerifyHook: TAMPER_SETTINGS,
        backupFn: (dbPath, dir, router, opts) => {
          const backup = backupSqliteDbAtPath(dbPath, dir, router, opts);
          execSql(backup.path, `UPDATE combos SET updatedAt = '1999-01-01' WHERE name = 'Untouched-Combo'`);
          return backup;
        },
      })
    );
    expect(errRestore.code).toBe('add-plan-readback-failed');
    expect(errRestore.rolledBack).toBe(false);
  });
});