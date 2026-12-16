/**
 * packages/cli/test/add-plan-v1-preview.test.ts
 *
 * Hermetic Red-First contract for C147 `routersync add-plan` v1.
 *
 * The suite proves four boundaries:
 *  - strict schema + canonical SHA-256 plan lock;
 *  - read-only live-state preflight for provider activation and combo insertion;
 *  - fail-closed evidence/version/provider/combo checks with explicit reason codes;
 *  - zero router writes, zero backups, and no `--apply` escape hatch.
 *
 * Every fixture lives under os.tmpdir() and contains a credential-shaped canary
 * that must never appear in output or errors.
 */

import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  canonicalJsonStringify,
  canonicalProviderId,
  type SqliteDriver,
} from '@routersync/core';
import {
  AddPlanValidationError,
  openAddPlanReadOnlyDb,
  previewAddPlanAgainstLiveDb,
  readAddPlanLiveStateInSnapshot,
  validateAndVerifyAddPlan,
  type AddPlanAvailableModels,
  type AddPlanBlocker,
  type ValidatedAddPlan,
} from '../src/sync/add-plan.js';
import { createCliProgram } from '../src/index.js';

const TEMP_DIRS: string[] = [];
const CREDENTIAL_CANARY = 'add-plan-credential-canary-must-not-leak';
const ORIGINAL_EXIT_CODE = process.exitCode;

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

function canonicalHash(body: unknown): string {
  return createHash('sha256')
    .update(canonicalJsonStringify(body), 'utf8')
    .digest('hex')
    .toLowerCase();
}

function makeEvidence(overrides?: Partial<ProviderActivationInput['evidence']>): ProviderActivationInput['evidence'] {
  return {
    priceUsd: { input: 0, output: 0 },
    contextTokens: 262_144,
    outputModalities: ['text'],
    sources: [
      {
        url: 'https://models.example.invalid/catalog',
        retrievedAt: '2026-12-15T10:00:00+07:00',
      },
    ],
    ...overrides,
  };
}

function makePlanBody(
  overrides?: Partial<AddPlanBodyInput>
): AddPlanBodyInput {
  return {
    schemaVersion: 1,
    router: '9router',
    providerActivations: [
      {
        provider: 'openrouter',
        model: 'meta/new-free-model',
        type: 'llm',
        evidence: makeEvidence(),
      },
    ],
    comboInsertions: [
      {
        combo: 'Agent',
        model: 'openrouter/meta/new-free-model',
        position: 0,
        reason: 'Free text model with sufficient context for the Agent combo.',
      },
    ],
    ...overrides,
  };
}

function makePlan(body: AddPlanBodyInput = makePlanBody()): AddPlanBodyInput & { planHash: string } {
  return {
    ...body,
    planHash: canonicalHash(body),
  };
}

function makeAvailableModels(
  runtimeVersion = '0.5.119',
  providers: Readonly<Record<string, readonly string[]>> = {
    openrouter: ['openai/gpt-4o'],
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

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rs-c147-add-plan-'));
  TEMP_DIRS.push(dir);
  return dir;
}

interface FixtureOptions {
  appVersion?: string;
  providerActive?: boolean;
  includeProvider?: boolean;
  customModelKeys?: string[];
  disabledModelKeys?: string[];
  comboName?: string;
  comboModels?: string[];
  includeSchema?: boolean;
}

function createRouterFixture(options: FixtureOptions = {}): string {
  const dir = createTempDir();
  const dbPath = path.join(dir, 'data.sqlite');
  const db = new Database(dbPath);

  if (options.includeSchema !== false) {
    db.exec(`
      CREATE TABLE _meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE kv (
        scope TEXT NOT NULL,
        key TEXT NOT NULL,
        value TEXT NOT NULL,
        PRIMARY KEY (scope, key)
      );
      CREATE TABLE providerConnections (
        id TEXT PRIMARY KEY,
        provider TEXT NOT NULL,
        authType TEXT NOT NULL,
        name TEXT,
        email TEXT,
        priority INTEGER,
        isActive INTEGER DEFAULT 1,
        data TEXT NOT NULL,
        createdAt TEXT NOT NULL,
        updatedAt TEXT NOT NULL
      );
      CREATE TABLE combos (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL UNIQUE,
        kind TEXT,
        models TEXT NOT NULL,
        createdAt TEXT NOT NULL,
        updatedAt TEXT NOT NULL
      );
    `);

    db.prepare("INSERT INTO _meta (key, value) VALUES ('appVersion', ?)").run(
      options.appVersion ?? '0.5.119'
    );

    if (options.includeProvider !== false) {
      db.prepare(
        `INSERT INTO providerConnections
          (id, provider, authType, name, email, priority, isActive, data, createdAt, updatedAt)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        'provider-1',
        'openrouter',
        'api_key',
        'OpenRouter',
        'not@example.invalid',
        1,
        options.providerActive === false ? 0 : 1,
        JSON.stringify({ credential: CREDENTIAL_CANARY }),
        '2026-12-15T00:00:00.000Z',
        '2026-12-15T00:00:00.000Z'
      );
    }

    const insertCustom = db.prepare(
      "INSERT INTO kv (scope, key, value) VALUES ('customModels', ?, ?)"
    );
    for (const key of options.customModelKeys ?? []) {
      insertCustom.run(key, JSON.stringify({ providerAlias: 'openrouter', id: 'existing', type: 'llm' }));
    }

    const insertDisabled = db.prepare(
      "INSERT INTO kv (scope, key, value) VALUES ('disabledModels', ?, ?)"
    );
    for (const key of options.disabledModelKeys ?? []) {
      insertDisabled.run(key, JSON.stringify(['meta/new-free-model']));
    }

    db.prepare(
      `INSERT INTO combos (id, name, kind, models, createdAt, updatedAt)
       VALUES (?, ?, ?, ?, ?, ?)`
    ).run(
      'combo-1',
      options.comboName ?? 'Agent',
      null,
      JSON.stringify(options.comboModels ?? ['openrouter/existing-model']),
      '2026-12-15T00:00:00.000Z',
      '2026-12-15T00:00:00.000Z'
    );
  }

  db.close();
  return dbPath;
}

function validatePlan(plan: ReturnType<typeof makePlan>): ValidatedAddPlan {
  return validateAndVerifyAddPlan(JSON.stringify(plan), plan.planHash);
}

function createCliFixture(
  plan: ReturnType<typeof makePlan>,
  options: { providerActive?: boolean; appVersion?: string } = {}
): { dbPath: string; planPath: string; configPath: string } {
  const dir = createTempDir();
  const dbPath = createRouterFixture({
    ...options,
    appVersion: options.appVersion ?? '0.6.2',
  });
  const planPath = path.join(dir, 'plan.json');
  const configPath = path.join(dir, 'routersync.yaml');
  fs.writeFileSync(planPath, JSON.stringify(plan, null, 2));
  fs.writeFileSync(
    configPath,
    [
      'version: 1',
      'routers:',
      '  - id: nine',
      '    adapter: 9router',
      `    db: { path: "${dbPath.replace(/\\/g, '/')}" }`,
      '    write: db',
      '',
    ].join('\n')
  );
  return { dbPath, planPath, configPath };
}

function createOpenRouterFetch(modelIds: readonly string[] = ['openai/gpt-4o']): typeof fetch {
  return (async () =>
    new Response(
      JSON.stringify({
        data: modelIds.map((id) => ({ id, name: id })),
      }),
      {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }
    )) as typeof fetch;
}

function blockerCodes(blockers: readonly AddPlanBlocker[]): string[] {
  return blockers.map((blocker) => blocker.code);
}

function expectValidationError(
  action: () => unknown,
  expectedCode: string
): AddPlanValidationError {
  try {
    action();
  } catch (error) {
    expect(error).toBeInstanceOf(AddPlanValidationError);
    expect((error as AddPlanValidationError).code).toBe(expectedCode);
    return error as AddPlanValidationError;
  }
  throw new Error(`Expected AddPlanValidationError with code ${expectedCode}`);
}

afterEach(() => {
  vi.restoreAllMocks();
  process.exitCode = ORIGINAL_EXIT_CODE;
  for (const dir of TEMP_DIRS.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('add-plan v1: strict schema and hash lock', () => {
  it('accepts a strict v1 plan whose embedded and external hashes match', () => {
    const plan = makePlan();
    const validated = validatePlan(plan);

    expect(validated.schemaVersion).toBe(1);
    expect(validated.router).toBe('9router');
    expect(validated.planHash).toBe(plan.planHash);
    expect(validated.providerActivations).toHaveLength(1);
    expect(validated.comboInsertions).toHaveLength(1);
  });

  it('rejects unknown root fields with add-plan-schema-invalid', () => {
    const body = { ...makePlanBody(), unexpected: true } as AddPlanBodyInput;
    const plan = makePlan(body);

    const error = expectValidationError(
      () => validateAndVerifyAddPlan(JSON.stringify(plan), plan.planHash),
      'add-plan-schema-invalid'
    );
    expect(error.fieldPaths.join(',')).toContain('unexpected');
  });

  it('rejects unknown nested fields with add-plan-schema-invalid', () => {
    const body = makePlanBody();
    const activation = body.providerActivations[0];
    if (!activation) throw new Error('Expected a provider activation fixture.');
    const tamperedActivation = {
      ...activation,
      evidence: {
        ...activation.evidence,
        unexpected: true,
      },
    };
    const tamperedBody = {
      ...body,
      providerActivations: [tamperedActivation],
    };
    const plan = makePlan(tamperedBody);

    const error = expectValidationError(
      () => validateAndVerifyAddPlan(JSON.stringify(plan), plan.planHash),
      'add-plan-schema-invalid'
    );
    expect(error.fieldPaths.join(',')).toContain('unexpected');
  });

  it('rejects malformed JSON with add-plan-invalid-json', () => {
    expectValidationError(
      () => validateAndVerifyAddPlan('{not-json', 'a'.repeat(64)),
      'add-plan-invalid-json'
    );
  });

  it('rejects a malformed external hash with add-plan-hash-invalid', () => {
    const plan = makePlan();

    expectValidationError(
      () => validateAndVerifyAddPlan(JSON.stringify(plan), 'not-a-sha256'),
      'add-plan-hash-invalid'
    );
    expectValidationError(
      () => validateAndVerifyAddPlan(JSON.stringify(plan), ` ${plan.planHash} `),
      'add-plan-hash-invalid'
    );
  });

  it('rejects a mismatched external hash with add-plan-hash-mismatch', () => {
    const plan = makePlan();

    expectValidationError(
      () => validateAndVerifyAddPlan(JSON.stringify(plan), '0'.repeat(64)),
      'add-plan-hash-mismatch'
    );
  });

  it('rejects a tampered embedded hash even when the external hash is correct', () => {
    const plan = makePlan();
    const tamperedPlan = {
      ...plan,
      planHash: '0'.repeat(64),
    };

    expectValidationError(
      () => validateAndVerifyAddPlan(JSON.stringify(tamperedPlan), plan.planHash),
      'add-plan-hash-mismatch'
    );
  });

  it('rejects a router other than 9router with add-unsupported-router', () => {
    const plan = makePlan(makePlanBody({ router: 'omniroute' }));

    expectValidationError(
      () => validateAndVerifyAddPlan(JSON.stringify(plan), plan.planHash),
      'add-unsupported-router'
    );
  });
});

describe('add-plan v1: read-only live preflight', () => {
  it('previews provider registration and ordered combo insertion without writing', () => {
    const dbPath = createRouterFixture();
    const before = fs.readFileSync(dbPath);

    const preview = previewAddPlanAgainstLiveDb(validatePlan(makePlan()), {
      dbPath,
      availableModels: makeAvailableModels(),
    });

    expect(preview.status).toBe('ready');
    expect(preview.blockers).toEqual([]);
    expect(preview.providerActivations[0]).toMatchObject({
      provider: 'openrouter',
      model: 'meta/new-free-model',
      type: 'llm',
      customModelKey: 'openrouter|meta/new-free-model|llm',
      state: 'ready',
    });
    expect(preview.comboInsertions[0]).toMatchObject({
      combo: 'Agent',
      model: 'openrouter/meta/new-free-model',
      position: 0,
      state: 'ready',
      resultingModels: [
        'openrouter/meta/new-free-model',
        'openrouter/existing-model',
      ],
    });
    expect(preview.writes).toBe(0);
    expect(preview.backups).toBe(0);

    expect(fs.readFileSync(dbPath).equals(before)).toBe(true);
    expect(fs.readdirSync(path.dirname(dbPath))).toEqual(['data.sqlite']);
  });

  it('opens the live database with SQLite read-only enforcement', () => {
    const dbPath = createRouterFixture();
    const db = openAddPlanReadOnlyDb(dbPath);

    try {
      expect(() =>
        db.prepare("UPDATE _meta SET value = 'tampered' WHERE key = 'appVersion'").run()
      ).toThrow();
      const row = db
        .prepare("SELECT value FROM _meta WHERE key = 'appVersion'")
        .get() as { value?: unknown } | undefined;
      expect(row?.value).toBe('0.5.119');
    } finally {
      db.close();
    }
  });

  it('reads all live state from one SQLite snapshot', () => {
    const dbPath = createRouterFixture({
      comboModels: ['openrouter/original-model'],
    });
    const setupDb = new Database(dbPath);
    setupDb.pragma('journal_mode = WAL');
    setupDb.close();

    const reader = openAddPlanReadOnlyDb(dbPath);
    let mutationInjected = false;
    const snapshotDriver: SqliteDriver = {
      exec: (sql) => reader.exec(sql),
      prepare: (sql) => {
        const statement = reader.prepare(sql);
        return {
          all: (...params) => {
            const rows = statement.all(...params);
            if (!mutationInjected && sql.includes('sqlite_master')) {
              mutationInjected = true;
              const writer = new Database(dbPath);
              writer
                .prepare("UPDATE _meta SET value = '0.6.99' WHERE key = 'appVersion'")
                .run();
              writer
                .prepare('UPDATE combos SET models = ? WHERE name = ?')
                .run(JSON.stringify(['openrouter/mutated-model']), 'Agent');
              writer.close();
            }
            return rows;
          },
          get: (...params) => statement.get(...params),
          run: (...params) => statement.run(...params),
        };
      },
      transaction: <T>(fn: () => T): T => reader.transaction(fn),
      pragma: (name) => reader.pragma(name),
      backup: (destPath) => reader.backup(destPath),
      close: () => reader.close(),
    };

    try {
      const live = readAddPlanLiveStateInSnapshot(snapshotDriver);

      expect(mutationInjected).toBe(true);
      expect(live.state.appVersion).toBe('0.5.119');
      expect(live.state.combos.get('Agent')?.models).toEqual([
        'openrouter/original-model',
      ]);
    } finally {
      reader.close();
    }
  });

  it('accepts 9Router 0.6.2 for preview-only validation', () => {
    const dbPath = createRouterFixture({ appVersion: '0.6.2' });

    const preview = previewAddPlanAgainstLiveDb(validatePlan(makePlan()), {
      dbPath,
      availableModels: makeAvailableModels('0.6.2'),
    });

    expect(preview.status).toBe('ready');
    expect(preview.blockers).toEqual([]);
    expect(preview.writes).toBe(0);
    expect(preview.backups).toBe(0);
  });

  it('rejects a model already present in customModels', () => {
    const dbPath = createRouterFixture({
      customModelKeys: ['openrouter|meta/new-free-model|llm'],
    });

    const preview = previewAddPlanAgainstLiveDb(validatePlan(makePlan()), {
      dbPath,
      availableModels: makeAvailableModels(),
    });

    expect(preview.status).toBe('rejected');
    expect(blockerCodes(preview.providerActivations[0].blockers)).toContain(
      'model-already-custom'
    );
  });

  it('normalizes provider aliases when checking live customModels', () => {
    const dbPath = createRouterFixture({
      customModelKeys: ['or|meta/new-free-model|llm'],
    });

    const preview = previewAddPlanAgainstLiveDb(validatePlan(makePlan()), {
      dbPath,
      availableModels: makeAvailableModels(),
    });

    expect(preview.status).toBe('rejected');
    expect(blockerCodes(preview.providerActivations[0].blockers)).toContain(
      'model-already-custom'
    );
  });

  it('fails closed when Available evidence targets a different runtime version', () => {
    const dbPath = createRouterFixture({ appVersion: '0.6.2' });

    const preview = previewAddPlanAgainstLiveDb(validatePlan(makePlan()), {
      dbPath,
      availableModels: makeAvailableModels('0.5.119'),
    });

    expect(preview.status).toBe('rejected');
    expect(blockerCodes(preview.providerActivations[0].blockers)).toContain(
      'available-models-unverified'
    );
  });

  it('fails closed when the provider has no verified Available evidence', () => {
    const dbPath = createRouterFixture();

    const preview = previewAddPlanAgainstLiveDb(validatePlan(makePlan()), {
      dbPath,
      availableModels: makeAvailableModels('0.5.119', {}),
    });

    expect(preview.status).toBe('rejected');
    expect(blockerCodes(preview.providerActivations[0].blockers)).toContain(
      'available-models-unverified'
    );
  });

  it('rejects a model already present in Available models', () => {
    const dbPath = createRouterFixture();

    const preview = previewAddPlanAgainstLiveDb(validatePlan(makePlan()), {
      dbPath,
      availableModels: makeAvailableModels('0.5.119', {
        openrouter: ['meta/new-free-model'],
      }),
    });

    expect(preview.status).toBe('rejected');
    expect(blockerCodes(preview.providerActivations[0].blockers)).toContain(
      'model-already-available'
    );
  });

  it('rejects a missing or inactive provider connection', () => {
    const missingDb = createRouterFixture({ includeProvider: false });
    const missing = previewAddPlanAgainstLiveDb(validatePlan(makePlan()), {
      dbPath: missingDb,
      availableModels: makeAvailableModels(),
    });
    expect(blockerCodes(missing.providerActivations[0].blockers)).toContain(
      'provider-connection-missing'
    );

    const inactiveDb = createRouterFixture({ providerActive: false });
    const inactive = previewAddPlanAgainstLiveDb(validatePlan(makePlan()), {
      dbPath: inactiveDb,
      availableModels: makeAvailableModels(),
    });
    expect(blockerCodes(inactive.providerActivations[0].blockers)).toContain(
      'provider-connection-inactive'
    );
  });

  it('rejects duplicate provider activations per item', () => {
    const dbPath = createRouterFixture();
    const activation = {
      provider: 'openrouter',
      model: 'meta/new-free-model',
      type: 'llm' as const,
      evidence: makeEvidence(),
    };
    const plan = makePlan(
      makePlanBody({
        providerActivations: [activation, { ...activation, provider: 'or' }],
        comboInsertions: [],
      })
    );

    const preview = previewAddPlanAgainstLiveDb(validatePlan(plan), {
      dbPath,
      availableModels: makeAvailableModels(),
    });

    expect(preview.status).toBe('rejected');
    expect(blockerCodes(preview.providerActivations[0].blockers)).toContain(
      'duplicate-provider-activation'
    );
    expect(blockerCodes(preview.providerActivations[1].blockers)).toContain(
      'duplicate-provider-activation'
    );
  });

  it('fails closed when the live runtime version is not verified', () => {
    const dbPath = createRouterFixture({ appVersion: '0.6.99' });

    const preview = previewAddPlanAgainstLiveDb(validatePlan(makePlan()), {
      dbPath,
      availableModels: makeAvailableModels(),
    });

    expect(preview.status).toBe('rejected');
    expect(blockerCodes(preview.blockers)).toContain('runtime-version-unverified');
  });

  it('rejects insufficient context, non-zero price, and non-text output separately', () => {
    const dbPath = createRouterFixture();
    const plan = makePlan(
      makePlanBody({
        providerActivations: [
          {
            provider: 'openrouter',
            model: 'meta/low-context',
            type: 'llm',
            evidence: makeEvidence({ contextTokens: 127_999 }),
          },
          {
            provider: 'openrouter',
            model: 'meta/paid',
            type: 'llm',
            evidence: makeEvidence({ priceUsd: { input: 0, output: 0.01 } }),
          },
          {
            provider: 'openrouter',
            model: 'meta/audio-only',
            type: 'llm',
            evidence: makeEvidence({ outputModalities: ['audio'] }),
          },
        ],
        comboInsertions: [],
      })
    );

    const preview = previewAddPlanAgainstLiveDb(validatePlan(plan), {
      dbPath,
      availableModels: makeAvailableModels(),
    });

    expect(blockerCodes(preview.providerActivations[0].blockers)).toContain(
      'context-below-minimum'
    );
    expect(blockerCodes(preview.providerActivations[1].blockers)).toContain(
      'price-not-zero'
    );
    expect(blockerCodes(preview.providerActivations[2].blockers)).toContain(
      'output-not-text'
    );
  });

  it('rejects an invalid custom-model key shape', () => {
    const dbPath = createRouterFixture();
    const plan = makePlan(
      makePlanBody({
        providerActivations: [
          {
            provider: 'openrouter',
            model: 'meta|invalid',
            type: 'llm',
            evidence: makeEvidence(),
          },
        ],
        comboInsertions: [],
      })
    );

    const preview = previewAddPlanAgainstLiveDb(validatePlan(plan), {
      dbPath,
      availableModels: makeAvailableModels(),
    });

    expect(blockerCodes(preview.providerActivations[0].blockers)).toContain(
      'model-key-invalid'
    );
  });
});

describe('add-plan v1: combo insertion preflight', () => {
  it('rejects a missing combo', () => {
    const dbPath = createRouterFixture({ comboName: 'Dev' });

    const preview = previewAddPlanAgainstLiveDb(validatePlan(makePlan()), {
      dbPath,
      availableModels: makeAvailableModels(),
    });

    expect(blockerCodes(preview.comboInsertions[0].blockers)).toContain('combo-not-found');
  });

  it('rejects a model that is already in the target combo', () => {
    const dbPath = createRouterFixture({
      comboModels: ['openrouter/meta/new-free-model'],
    });

    const preview = previewAddPlanAgainstLiveDb(validatePlan(makePlan()), {
      dbPath,
      availableModels: makeAvailableModels(),
    });

    expect(blockerCodes(preview.comboInsertions[0].blockers)).toContain(
      'combo-model-already-present'
    );
  });

  it('rejects duplicate model insertions in the same combo per item', () => {
    const dbPath = createRouterFixture();
    const plan = makePlan(
      makePlanBody({
        comboInsertions: [
          {
            combo: 'Agent',
            model: 'openrouter/meta/new-free-model',
            position: 0,
            reason: 'First duplicate insertion.',
          },
          {
            combo: 'Agent',
            model: 'openrouter/meta/new-free-model',
            position: 1,
            reason: 'Second duplicate insertion.',
          },
        ],
      })
    );

    const preview = previewAddPlanAgainstLiveDb(validatePlan(plan), {
      dbPath,
      availableModels: makeAvailableModels(),
    });

    expect(preview.status).toBe('rejected');
    expect(blockerCodes(preview.comboInsertions[0].blockers)).toContain(
      'duplicate-combo-insertion'
    );
    expect(blockerCodes(preview.comboInsertions[1].blockers)).toContain(
      'duplicate-combo-insertion'
    );
  });

  it('rejects a combo model that was not declared in providerActivations', () => {
    const dbPath = createRouterFixture();
    const plan = makePlan(
      makePlanBody({
        comboInsertions: [
          {
            combo: 'Agent',
            model: 'openrouter/meta/not-planned',
            position: 0,
            reason: 'Not declared in tier one.',
          },
        ],
      })
    );

    const preview = previewAddPlanAgainstLiveDb(validatePlan(plan), {
      dbPath,
      availableModels: makeAvailableModels(),
    });

    expect(blockerCodes(preview.comboInsertions[0].blockers)).toContain(
      'combo-model-not-planned'
    );
  });

  it('rejects duplicate final positions in the same combo', () => {
    const dbPath = createRouterFixture();
    const plan = makePlan(
      makePlanBody({
        providerActivations: [
          {
            provider: 'openrouter',
            model: 'meta/first',
            type: 'llm',
            evidence: makeEvidence(),
          },
          {
            provider: 'openrouter',
            model: 'meta/second',
            type: 'llm',
            evidence: makeEvidence(),
          },
        ],
        comboInsertions: [
          {
            combo: 'Agent',
            model: 'openrouter/meta/first',
            position: 0,
            reason: 'First candidate.',
          },
          {
            combo: 'Agent',
            model: 'openrouter/meta/second',
            position: 0,
            reason: 'Second candidate.',
          },
        ],
      })
    );

    const preview = previewAddPlanAgainstLiveDb(validatePlan(plan), {
      dbPath,
      availableModels: makeAvailableModels(),
    });

    expect(blockerCodes(preview.comboInsertions[0].blockers)).toContain(
      'combo-position-conflict'
    );
    expect(blockerCodes(preview.comboInsertions[1].blockers)).toContain(
      'combo-position-conflict'
    );
  });

  it('projects distinct final positions into the resulting combo order', () => {
    const dbPath = createRouterFixture({
      comboModels: ['openrouter/existing-a', 'openrouter/existing-b'],
    });
    const plan = makePlan(
      makePlanBody({
        providerActivations: [
          {
            provider: 'openrouter',
            model: 'meta/first',
            type: 'llm',
            evidence: makeEvidence(),
          },
          {
            provider: 'openrouter',
            model: 'meta/second',
            type: 'llm',
            evidence: makeEvidence(),
          },
        ],
        comboInsertions: [
          {
            combo: 'Agent',
            model: 'openrouter/meta/first',
            position: 0,
            reason: 'First candidate.',
          },
          {
            combo: 'Agent',
            model: 'openrouter/meta/second',
            position: 2,
            reason: 'Second candidate.',
          },
        ],
      })
    );

    const preview = previewAddPlanAgainstLiveDb(validatePlan(plan), {
      dbPath,
      availableModels: makeAvailableModels(),
    });
    const expected = [
      'openrouter/meta/first',
      'openrouter/existing-a',
      'openrouter/meta/second',
      'openrouter/existing-b',
    ];

    expect(preview.comboInsertions[0]?.resultingModels).toEqual(expected);
    expect(preview.comboInsertions[1]?.resultingModels).toEqual(expected);
    expect(expected[preview.comboInsertions[0]?.position ?? -1]).toBe(
      'openrouter/meta/first'
    );
    expect(expected[preview.comboInsertions[1]?.position ?? -1]).toBe(
      'openrouter/meta/second'
    );
  });

  it('rejects a final position outside the resulting combo length', () => {
    const dbPath = createRouterFixture();
    const plan = makePlan(
      makePlanBody({
        comboInsertions: [
          {
            combo: 'Agent',
            model: 'openrouter/meta/new-free-model',
            position: 99,
            reason: 'Invalid final position.',
          },
        ],
      })
    );

    const preview = previewAddPlanAgainstLiveDb(validatePlan(plan), {
      dbPath,
      availableModels: makeAvailableModels(),
    });

    expect(blockerCodes(preview.comboInsertions[0].blockers)).toContain(
      'combo-position-out-of-range'
    );
  });
});

describe('add-plan v1: CLI boundary', () => {
  it('previews read-only by default and --apply refuses without an interactive TTY', async () => {
    const plan = makePlan();
    const { planPath, configPath } = createCliFixture(plan);

    const logs: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      logs.push(args.map(String).join(' '));
    });

    const program = createCliProgram({ fetchFn: createOpenRouterFetch() });
    program.exitOverride();
    program.configureOutput({
      writeOut: () => undefined,
      writeErr: () => undefined,
    });

    await program.parseAsync([
      'node',
      'routersync',
      'add-plan',
      '--file',
      planPath,
      '--expected-plan-hash',
      plan.planHash,
      '--config',
      configPath,
      '--json',
    ]);

    const payload = JSON.parse(logs.join('\n')) as {
      status: string;
      writes: number;
      backups: number;
    };
    expect(payload.status).toBe('ready');
    expect(payload.writes).toBe(0);
    expect(payload.backups).toBe(0);
    expect(process.exitCode ?? 0).toBe(0);
    expect(logs.join('\n')).not.toContain(CREDENTIAL_CANARY);

    const applyProgram = createCliProgram({ fetchFn: createOpenRouterFetch() });
    applyProgram.exitOverride();
    applyProgram.configureOutput({
      writeOut: () => undefined,
      writeErr: () => undefined,
    });

    await expect(
      applyProgram.parseAsync([
        'node',
        'routersync',
        'add-plan',
        '--file',
        planPath,
        '--expected-plan-hash',
        plan.planHash,
        '--config',
        configPath,
        '--apply',
      ])
    ).rejects.toThrow(/TTY/);
  });

  it('uses the live 0.6.2 OpenRouter catalog for Available evidence', async () => {
    const plan = makePlan();
    const { planPath, configPath } = createCliFixture(plan);
    const logs: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      logs.push(args.map(String).join(' '));
    });

    const program = createCliProgram({
      fetchFn: createOpenRouterFetch(['meta/new-free-model']),
    });
    program.exitOverride();
    program.configureOutput({
      writeOut: () => undefined,
      writeErr: () => undefined,
    });

    await program.parseAsync([
      'node',
      'routersync',
      'add-plan',
      '--file',
      planPath,
      '--expected-plan-hash',
      plan.planHash,
      '--config',
      configPath,
      '--json',
    ]);

    const payload = JSON.parse(logs.join('\n')) as {
      status: string;
      providerActivations: Array<{ blockers: Array<{ code: string }> }>;
    };
    expect(payload.status).toBe('rejected');
    expect(
      payload.providerActivations[0]?.blockers.map((blocker) => blocker.code)
    ).toContain('model-already-available');
    expect(process.exitCode).toBe(1);
  });

  it('uses one live SQLite snapshot for the complete CLI preview', async () => {
    const plan = makePlan();
    const { dbPath, planPath, configPath } = createCliFixture(plan);
    const logs: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      logs.push(args.map(String).join(' '));
    });

    let mutationInjected = false;
    const mutatingFetch = (async () => {
      if (!mutationInjected) {
        mutationInjected = true;
        const writer = new Database(dbPath);
        writer
          .prepare("UPDATE _meta SET value = '0.6.99' WHERE key = 'appVersion'")
          .run();
        writer
          .prepare(
            "INSERT INTO kv (scope, key, value) VALUES ('customModels', ?, ?)"
          )
          .run(
            'openrouter|meta/new-free-model|llm',
            JSON.stringify({
              id: 'meta/new-free-model',
              name: 'meta/new-free-model',
              providerAlias: 'openrouter',
              type: 'llm',
            })
          );
        writer.close();
      }

      return new Response(
        JSON.stringify({ data: [{ id: 'openai/gpt-4o', name: 'openai/gpt-4o' }] }),
        {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }
      );
    }) as typeof fetch;

    const program = createCliProgram({ fetchFn: mutatingFetch });
    program.exitOverride();
    program.configureOutput({
      writeOut: () => undefined,
      writeErr: () => undefined,
    });

    await program.parseAsync([
      'node',
      'routersync',
      'add-plan',
      '--file',
      planPath,
      '--expected-plan-hash',
      plan.planHash,
      '--config',
      configPath,
      '--json',
    ]);

    const payload = JSON.parse(logs.join('\n')) as {
      status: string;
      blockers: Array<{ code: string }>;
      providerActivations: Array<{ blockers: Array<{ code: string }> }>;
    };
    expect(mutationInjected).toBe(true);
    expect(payload.status).toBe('ready');
    expect(payload.blockers.map((blocker) => blocker.code)).not.toContain(
      'runtime-version-unverified'
    );
    expect(
      payload.providerActivations[0]?.blockers.map((blocker) => blocker.code)
    ).not.toContain('model-already-custom');
  });

  it('fails closed when the runtime Available catalog is empty', async () => {
    const plan = makePlan();
    const { planPath, configPath } = createCliFixture(plan);
    const logs: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      logs.push(args.map(String).join(' '));
    });

    const program = createCliProgram({ fetchFn: createOpenRouterFetch([]) });
    program.exitOverride();
    program.configureOutput({
      writeOut: () => undefined,
      writeErr: () => undefined,
    });

    await program.parseAsync([
      'node',
      'routersync',
      'add-plan',
      '--file',
      planPath,
      '--expected-plan-hash',
      plan.planHash,
      '--config',
      configPath,
      '--json',
    ]);

    const payload = JSON.parse(logs.join('\n')) as {
      status: string;
      providerActivations: Array<{ blockers: Array<{ code: string }> }>;
    };
    expect(payload.status).toBe('rejected');
    expect(
      payload.providerActivations[0]?.blockers.map((blocker) => blocker.code)
    ).toContain('available-models-unverified');
    expect(process.exitCode).toBe(1);
  });

  it('fails closed when the runtime Available catalog cannot be verified', async () => {
    const plan = makePlan();
    const { planPath, configPath } = createCliFixture(plan);
    const logs: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      logs.push(args.map(String).join(' '));
    });

    const failingFetch = (async () => {
      throw new Error('catalog unavailable');
    }) as typeof fetch;
    const program = createCliProgram({ fetchFn: failingFetch });
    program.exitOverride();
    program.configureOutput({
      writeOut: () => undefined,
      writeErr: () => undefined,
    });

    await program.parseAsync([
      'node',
      'routersync',
      'add-plan',
      '--file',
      planPath,
      '--expected-plan-hash',
      plan.planHash,
      '--config',
      configPath,
      '--json',
    ]);

    const payload = JSON.parse(logs.join('\n')) as {
      status: string;
      providerActivations: Array<{ blockers: Array<{ code: string }> }>;
    };
    expect(payload.status).toBe('rejected');
    expect(
      payload.providerActivations[0]?.blockers.map((blocker) => blocker.code)
    ).toContain('available-models-unverified');
    expect(process.exitCode).toBe(1);
  });

  it('exits 1 for a rejected preview without leaking credential data', async () => {
    const plan = makePlan();
    const { planPath, configPath } = createCliFixture(plan, { providerActive: false });
    const logs: string[] = [];
    const errors: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      logs.push(args.map(String).join(' '));
    });
    vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      errors.push(args.map(String).join(' '));
    });

    const program = createCliProgram({ fetchFn: createOpenRouterFetch() });
    program.exitOverride();
    program.configureOutput({
      writeOut: () => undefined,
      writeErr: () => undefined,
    });

    await program.parseAsync([
      'node',
      'routersync',
      'add-plan',
      '--file',
      planPath,
      '--expected-plan-hash',
      plan.planHash,
      '--config',
      configPath,
      '--json',
    ]);

    const payload = JSON.parse(logs.join('\n')) as { status: string };
    expect(payload.status).toBe('rejected');
    expect(process.exitCode).toBe(1);
    expect(logs.join('\n')).not.toContain(CREDENTIAL_CANARY);
    expect(errors.join('\n')).not.toContain(CREDENTIAL_CANARY);
  });

  it('prints per-item blocker reason codes in text mode', async () => {
    const plan = makePlan();
    const { planPath, configPath } = createCliFixture(plan, { providerActive: false });
    const logs: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      logs.push(args.map(String).join(' '));
    });

    const program = createCliProgram({ fetchFn: createOpenRouterFetch() });
    program.exitOverride();
    program.configureOutput({
      writeOut: () => undefined,
      writeErr: () => undefined,
    });

    await program.parseAsync([
      'node',
      'routersync',
      'add-plan',
      '--file',
      planPath,
      '--expected-plan-hash',
      plan.planHash,
      '--config',
      configPath,
    ]);

    expect(logs.join('\n')).toContain('provider-connection-inactive');
    expect(process.exitCode).toBe(1);
  });
});
