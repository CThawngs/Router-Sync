/**
 * packages/cli/test/tick-autosafe-add.test.ts
 *
 * Integration contract for block `1b` of `runTickCommand({ mode: 'auto-safe' })` (free-model additions):
 *  - backups of the Branch 1 write live under `<stateDir>/backups` (never an OS-global directory);
 *  - the REAL `rolledBack` outcome reaches the AUTO-ROLLBACK inbox entry for Branch 1 and Branch 2.
 * Every fixture lives under os.tmpdir(); no network (fetch is mocked), no live router.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { appendApplyReceipt, readApplyHistory, readFreezeState } from '@routersync/core';
import { runConsentGrantCommand } from '../src/commands/consent.js';
import { runTickCommand } from '../src/commands/tick.js';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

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
const COMBO = '9Router-Agent';
const OR_NEW_MODEL = 'vendor/brand-new-free:free';
const GROQ_NEW_MODEL = 'brand-new-groq-free';

const DIRS: string[] = [];
afterEach(() => {
  process.exitCode = 0;
  vi.unstubAllEnvs();
  while (DIRS.length) fs.rmSync(DIRS.pop()!, { recursive: true, force: true });
});

interface Sandbox {
  root: string;
  stateDir: string;
  dbPath: string;
  configPath: string;
}

async function buildSandbox(routerDirOverride?: string): Promise<Sandbox> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rs-tick-autosafe-add-'));
  DIRS.push(root);
  const stateDir = path.join(root, 'state');
  const home = path.join(root, 'home');
  const cfgHome = path.join(root, 'cfg');
  const routerDir = routerDirOverride ?? path.join(root, 'router');
  for (const d of [stateDir, home, path.join(cfgHome, 'routersync'), routerDir]) fs.mkdirSync(d, { recursive: true });
  // A non-default ranking policy file is required before any auto-safe addition may write.
  fs.writeFileSync(path.join(cfgHome, 'routersync', 'ranking.yaml'), 'version: 1\n', 'utf8');
  vi.stubEnv('ROUTERSYNC_STATE_DIR', stateDir);
  vi.stubEnv('ROUTERSYNC_HOME', home);
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  vi.stubEnv('APPDATA', cfgHome);
  vi.stubEnv('XDG_CONFIG_HOME', cfgHome);
  // A regression that falls back to the OS-default backup directory must land inside the sandbox, never a real one.
  vi.stubEnv('LOCALAPPDATA', path.join(root, 'localappdata'));
  vi.stubEnv('XDG_STATE_HOME', path.join(root, 'xdg-state'));

  const dbPath = path.join(routerDir, 'data.sqlite');
  const db = new Database(dbPath);
  db.exec(SCHEMA);
  db.prepare("INSERT INTO _meta VALUES ('appVersion','0.6.2')").run();
  db.prepare('INSERT INTO settings VALUES (1, ?)').run('{}');
  const conn = db.prepare('INSERT INTO providerConnections VALUES (?,?,?,?,?,?,?,?,?,?)');
  conn.run('pc-or', 'openrouter', 'api_key', 'OR', 'x@example.invalid', 1, 1, '{}', T0, T0);
  conn.run('pc-g', 'groq', 'api_key', 'G', 'g@example.invalid', 2, 1, '{}', T0, T0);
  db.prepare('INSERT INTO combos VALUES (?,?,?,?,?,?)').run(
    'c1',
    COMBO,
    null,
    JSON.stringify(['openrouter/in/combo:free', 'groq/llama-a']),
    T0,
    T0
  );
  db.close();

  const configPath = path.join(routerDir, 'routersync.yaml');
  fs.writeFileSync(
    configPath,
    [
      'version: 1',
      'routers:',
      '  - id: nine',
      '    adapter: 9router',
      '    isolated: false',
      '    baseUrl: http://127.0.0.1:9',
      '    db:',
      `      path: ${JSON.stringify(dbPath)}`,
      '    reload:',
      '      type: none',
      'schedule:',
      '  intervalMinutes: 15',
      'research:',
      '  maxWeeklyResearchSessions: 5',
      '',
    ].join('\n'),
    'utf8'
  );

  // Promotion gate: a verified `propose` receipt must exist before `auto-safe` can be granted.
  const target = `router:9router/${COMBO}`;
  appendApplyReceipt(
    stateDir,
    {
      target,
      planHash: 'a'.repeat(64),
      appliedAt: new Date().toISOString(),
      appliedAtLevel: 'propose',
      authorizedVia: 'interactive-tty',
      success: true,
      readBackVerified: true,
      readBackLevel: 'db-only',
      rolledBack: false,
      snapshotOrBackupRef: 'fixture-snapshot',
      build: 'test-build',
      operation: 'tick-autosafe-add-fixture',
      source: 'routersync-test',
      sourceOrigin: 'verified',
    },
    { allowSyntheticFixture: true }
  );
  await runConsentGrantCommand({
    target,
    level: 'auto-safe',
    stateDir,
    isTTY: true,
    promptFn: async () => 'consent',
    json: true,
  });
  return { root, stateDir, dbPath, configPath };
}

const jsonResponse = (body: unknown): Response =>
  new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });

const mockFetch: typeof globalThis.fetch = async (input) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
  if (url.includes('openrouter.ai')) {
    return jsonResponse({
      data: [
        {
          id: OR_NEW_MODEL,
          name: 'Brand New Free',
          context_length: 262_144,
          pricing: { prompt: '0', completion: '0' },
          architecture: { modality: 'text->text', output_modalities: ['text'] },
        },
      ],
    });
  }
  if (url.includes('models.dev')) {
    return jsonResponse({
      groq: {
        models: {
          [GROQ_NEW_MODEL]: {
            cost: { input: 0, output: 0 },
            limit: { context: 262_144 },
            modalities: { output: ['text'] },
          },
        },
      },
    });
  }
  return jsonResponse({ data: [] });
};

function runAutoSafeTick(sb: Sandbox): ReturnType<typeof runTickCommand> {
  return runTickCommand({
    configPath: sb.configPath,
    stateDir: sb.stateDir,
    mode: 'auto-safe',
    nowMs: Date.now(),
    minScanIntervalMs: 0,
    fetchFn: mockFetch,
    json: true,
  });
}

function readAllStateText(stateDir: string): string {
  const chunks: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.(json|jsonl|log|txt)$/i.test(entry.name)) chunks.push(fs.readFileSync(full, 'utf8'));
    }
  };
  walk(stateDir);
  return chunks.join('\n');
}

function comboModels(dbPath: string, name = COMBO): string[] {
  const db = new Database(dbPath, { readonly: true });
  try {
    const row = db.prepare('SELECT models FROM combos WHERE name = ?').get(name) as { models: string };
    return JSON.parse(row.models) as string[];
  } finally {
    db.close();
  }
}

const OMNI_COMBO = 'Omni-Agent';
const OMNI_SEED_STEP = 'openrouter/seed/free:free';
const OMNI_SCHEMA = `
  CREATE TABLE combos (id TEXT PRIMARY KEY, name TEXT, data TEXT, created_at TEXT, updated_at TEXT, sort_order INTEGER, system_message TEXT);
  CREATE TABLE key_value (namespace TEXT, key TEXT, value TEXT);
  CREATE TABLE provider_connections (id TEXT PRIMARY KEY, provider TEXT, name TEXT, auth_type TEXT, is_active INTEGER, api_key TEXT, provider_specific_data TEXT);
`;
/** Fires only when the combo payload GROWS, so restoring the pre-write payload from the snapshot is not reverted. */
const SABOTAGE_OMNI_STEP = `
  CREATE TRIGGER sabotage_omni_step AFTER UPDATE ON combos
  WHEN length(NEW.data) > length(OLD.data)
  BEGIN
    UPDATE combos SET data = OLD.data WHERE id = NEW.id;
  END;
`;

/** OmniRoute-only sandbox: fake DB with the real adapter schema, consent granted for router:omniroute/<combo>. */
async function buildOmniSandbox(opts?: { allowAutoSafeAdditions?: boolean; routerDirOverride?: string }): Promise<Sandbox> {
  const routerDirOverride = opts?.routerDirOverride;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rs-tick-autosafe-omni-'));
  DIRS.push(root);
  const stateDir = path.join(root, 'state');
  const home = path.join(root, 'home');
  const cfgHome = path.join(root, 'cfg');
  const routerDir = routerDirOverride ?? path.join(root, 'router');
  for (const d of [stateDir, home, path.join(cfgHome, 'routersync'), routerDir]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(cfgHome, 'routersync', 'ranking.yaml'), 'version: 1\n', 'utf8');
  vi.stubEnv('ROUTERSYNC_STATE_DIR', stateDir);
  vi.stubEnv('ROUTERSYNC_HOME', home);
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  vi.stubEnv('APPDATA', cfgHome);
  vi.stubEnv('XDG_CONFIG_HOME', cfgHome);
  vi.stubEnv('LOCALAPPDATA', path.join(root, 'localappdata'));
  vi.stubEnv('XDG_STATE_HOME', path.join(root, 'xdg-state'));

  const dbPath = path.join(routerDir, 'omniroute.sqlite');
  const db = new Database(dbPath);
  db.exec(OMNI_SCHEMA);
  db.prepare('INSERT INTO provider_connections VALUES (?,?,?,?,?,?,?)').run('pc1', 'openrouter', 'OR', 'api_key', 1, 'test-key-not-real', '{}');
  db.prepare('INSERT INTO combos VALUES (?,?,?,?,?,?,?)').run(
    'o1',
    OMNI_COMBO,
    JSON.stringify({ strategy: 'priority', models: [OMNI_SEED_STEP], managed: true }),
    T0,
    T0,
    0,
    null
  );
  db.close();

  const configPath = path.join(routerDir, 'routersync.yaml');
  fs.writeFileSync(
    configPath,
    [
      'version: 1',
      'routers:',
      '  - id: omni',
      '    adapter: omniroute',
      '    write: db',
      '    isolated: false',
      ...(opts?.allowAutoSafeAdditions !== undefined
        ? [`    allowAutoSafeAdditions: ${opts.allowAutoSafeAdditions}`]
        : []),
      '    baseUrl: http://127.0.0.1:9',
      '    db:',
      `      path: ${JSON.stringify(dbPath)}`,
      '    reload:',
      '      type: none',
      'schedule:',
      '  intervalMinutes: 15',
      'research:',
      '  maxWeeklyResearchSessions: 5',
      '',
    ].join('\n'),
    'utf8'
  );

  const target = `router:omniroute/${OMNI_COMBO}`;
  appendApplyReceipt(
    stateDir,
    {
      target,
      planHash: 'b'.repeat(64),
      appliedAt: new Date().toISOString(),
      appliedAtLevel: 'propose',
      authorizedVia: 'interactive-tty',
      success: true,
      readBackVerified: true,
      readBackLevel: 'db-only',
      rolledBack: false,
      snapshotOrBackupRef: 'fixture-snapshot',
      build: 'test-build',
      operation: 'tick-autosafe-add-fixture',
      source: 'routersync-test',
      sourceOrigin: 'verified',
    },
    { allowSyntheticFixture: true }
  );
  await runConsentGrantCommand({
    target,
    level: 'auto-safe',
    stateDir,
    isTTY: true,
    promptFn: async () => 'consent',
    json: true,
  });
  return { root, stateDir, dbPath, configPath };
}

function omniComboModels(dbPath: string): string[] {
  const db = new Database(dbPath, { readonly: true });
  try {
    const row = db.prepare('SELECT data FROM combos WHERE name = ?').get(OMNI_COMBO) as { data: string };
    return (JSON.parse(row.data) as { models: string[] }).models;
  } finally {
    db.close();
  }
}
/** Fires only when a step is ADDED, so restoring the pre-write combo from backup is not reverted. */
const SABOTAGE_NEW_STEP = `
  CREATE TRIGGER sabotage_new_step AFTER UPDATE ON combos
  WHEN json_array_length(NEW.models) > json_array_length(OLD.models)
  BEGIN
    UPDATE combos SET models = OLD.models WHERE id = NEW.id;
  END;
`;

describe('tick auto-safe block 1b (free-model additions) integration', () => {
  it('Branch 1 (non-OpenRouter, via models.dev) writes its backup under <stateDir>/backups', async () => {
    const sb = await buildSandbox();
    const backupsDir = path.join(sb.stateDir, 'backups');
    expect(fs.existsSync(backupsDir)).toBe(false);
    await runAutoSafeTick(sb);
    expect(comboModels(sb.dbPath)).toContain(`groq/${GROQ_NEW_MODEL}`);
    expect(fs.existsSync(backupsDir)).toBe(true);
    expect(fs.readdirSync(backupsDir).length).toBeGreaterThan(0);
  });

  it('Branch 1 failure that is rolled back records "Rolled back" (rolledBack === true) and trips the freeze', async () => {
    const sb = await buildSandbox();
    const before = comboModels(sb.dbPath);
    const db = new Database(sb.dbPath);
    db.exec(SABOTAGE_NEW_STEP);
    db.close();
    await runAutoSafeTick(sb);
    expect(comboModels(sb.dbPath)).toEqual(before);
    const text = readAllStateText(sb.stateDir);
    expect(text).toContain('[AUTO-ROLLBACK] Rolled back router:9router/add-plan');
    expect(text).not.toContain('Rollback unconfirmed for router:9router/add-plan');
    expect(readFreezeState(sb.stateDir).frozen).toBe(true);
  });

  it('Branch 2 (OpenRouter already Available) failure that is rolled back records "Rolled back" and trips the freeze', async () => {
    const sb = await buildSandbox();
    // Take Branch 1 out of play (no models.dev candidates) so only the OpenRouter insertion path writes.
    const noMd: typeof globalThis.fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      return url.includes('models.dev') ? jsonResponse({}) : mockFetch(input, init);
    };
    const before = comboModels(sb.dbPath);
    const db = new Database(sb.dbPath);
    db.exec(SABOTAGE_NEW_STEP);
    db.close();
    await runTickCommand({
      configPath: sb.configPath,
      stateDir: sb.stateDir,
      mode: 'auto-safe',
      nowMs: Date.now(),
      minScanIntervalMs: 0,
      fetchFn: noMd,
      json: true,
    });
    expect(comboModels(sb.dbPath)).toEqual(before);
    const text = readAllStateText(sb.stateDir);
    expect(text).toContain('[AUTO-ROLLBACK] Rolled back router:9router/add-available');
    expect(text).not.toContain('Rollback unconfirmed for router:9router/add-available');
    expect(readFreezeState(sb.stateDir).frozen).toBe(true);
  });

  it('Branch 2 success inserts the OpenRouter free model without any rollback record', async () => {
    const sb = await buildSandbox();
    const noMd: typeof globalThis.fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      return url.includes('models.dev') ? jsonResponse({}) : mockFetch(input, init);
    };
    await runTickCommand({
      configPath: sb.configPath,
      stateDir: sb.stateDir,
      mode: 'auto-safe',
      nowMs: Date.now(),
      minScanIntervalMs: 0,
      fetchFn: noMd,
      json: true,
    });
    expect(comboModels(sb.dbPath)).toContain(`openrouter/${OR_NEW_MODEL}`);
    expect(readAllStateText(sb.stateDir)).not.toContain('[AUTO-ROLLBACK]');
  });

  it('auto-safe tick skips tilde alias OpenRouter ids (~z-ai/glm-latest:free and z-ai/~glm-latest:free) while inserting pinned z-ai/glm-5.3:free', async () => {
    const tildeFetch: typeof globalThis.fetch = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('openrouter.ai')) {
        return jsonResponse({
          data: [
            {
              id: '~z-ai/glm-latest:free',
              name: 'GLM Latest Alias',
              context_length: 262_144,
              pricing: { prompt: '0', completion: '0' },
              architecture: { modality: 'text->text', output_modalities: ['text'] },
            },
            {
              id: 'z-ai/~glm-latest:free',
              name: 'GLM Scoped Alias',
              context_length: 262_144,
              pricing: { prompt: '0', completion: '0' },
              architecture: { modality: 'text->text', output_modalities: ['text'] },
            },
            {
              id: 'z-ai/glm-5.3:free',
              name: 'GLM 5.3 Pinned',
              context_length: 262_144,
              pricing: { prompt: '0', completion: '0' },
              architecture: { modality: 'text->text', output_modalities: ['text'] },
            },
          ],
        });
      }
      if (url.includes('models.dev')) {
        return jsonResponse({});
      }
      return jsonResponse({ data: [] });
    };

    const sbNine = await buildSandbox();
    await runTickCommand({
      configPath: sbNine.configPath,
      stateDir: sbNine.stateDir,
      mode: 'auto-safe',
      nowMs: Date.now(),
      minScanIntervalMs: 0,
      fetchFn: tildeFetch,
      json: true,
    });
    const nineSteps = comboModels(sbNine.dbPath);
    expect(nineSteps).toContain('openrouter/z-ai/glm-5.3:free');
    expect(nineSteps).not.toContain('openrouter/~z-ai/glm-latest:free');
    expect(nineSteps).not.toContain('openrouter/z-ai/~glm-latest:free');

    const sbOmni = await buildOmniSandbox({ allowAutoSafeAdditions: true });
    await runTickCommand({
      configPath: sbOmni.configPath,
      stateDir: sbOmni.stateDir,
      mode: 'auto-safe',
      nowMs: Date.now(),
      minScanIntervalMs: 0,
      fetchFn: tildeFetch,
      json: true,
    });
    const omniSteps = omniComboModels(sbOmni.dbPath);
    expect(omniSteps).toContain('openrouter/z-ai/glm-5.3:free');
    expect(omniSteps).not.toContain('openrouter/~z-ai/glm-latest:free');
    expect(omniSteps).not.toContain('openrouter/z-ai/~glm-latest:free');
  });

  async function buildFourProviderSandbox(): Promise<{
    sb: Sandbox;
    seedSteps: string[];
    fetchFn: typeof globalThis.fetch;
  }> {
    const sb = await buildSandbox();
    const seedSteps = [
      'openrouter/in/combo:free',
      'groq/llama-a',
      'cerebras/seed-cer',
      'mistral/seed-mis',
    ];
    const db = new Database(sb.dbPath);
    const conn = db.prepare('INSERT INTO providerConnections VALUES (?,?,?,?,?,?,?,?,?,?)');
    conn.run('pc-cer', 'cerebras', 'api_key', 'CER', 'c@example.invalid', 3, 1, '{}', T0, T0);
    conn.run('pc-mis', 'mistral', 'api_key', 'MIS', 'm@example.invalid', 4, 1, '{}', T0, T0);
    db.prepare('UPDATE combos SET models = ? WHERE name = ?').run(JSON.stringify(seedSteps), COMBO);
    db.close();

    const makeMdModels = (prefix: string) =>
      Object.fromEntries(
        Array.from({ length: 5 }, (_, i) => [
          `${prefix}-free-${i + 1}`,
          {
            cost: { input: 0, output: 0 },
            limit: { context: 262_144 + i },
            modalities: { output: ['text'] },
          },
        ])
      );

    const fetchFn: typeof globalThis.fetch = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('openrouter.ai')) {
        return jsonResponse({
          data: Array.from({ length: 5 }, (_, i) => ({
            id: `vendor/or-free-${i + 1}:free`,
            name: `OR Free ${i + 1}`,
            context_length: 262_144 + i,
            pricing: { prompt: '0', completion: '0' },
            architecture: { modality: 'text->text', output_modalities: ['text'] },
          })),
        });
      }
      if (url.includes('models.dev')) {
        return jsonResponse({
          groq: { models: makeMdModels('groq') },
          cerebras: { models: makeMdModels('cerebras') },
          mistral: { models: makeMdModels('mistral') },
        });
      }
      return jsonResponse({ data: [] });
    };

    return { sb, seedSteps, fetchFn };
  }

  it('caps total additions per combo to 3 in one auto-safe tick across 4 providers (20 candidates total)', async () => {
    const { sb, seedSteps, fetchFn } = await buildFourProviderSandbox();
    await runTickCommand({
      configPath: sb.configPath,
      stateDir: sb.stateDir,
      mode: 'auto-safe',
      nowMs: Date.now(),
      minScanIntervalMs: 0,
      fetchFn,
      json: true,
    });
    const after = comboModels(sb.dbPath);
    const added = after.filter((step) => !seedSteps.includes(step));
    expect(added).toHaveLength(3);
  });

  it('adds 3 models on tick 1 and up to 3 more (6 total) on tick 2 across consecutive auto-safe ticks', async () => {
    const { sb, seedSteps, fetchFn } = await buildFourProviderSandbox();
    const t1 = Date.now();
    await runTickCommand({
      configPath: sb.configPath,
      stateDir: sb.stateDir,
      mode: 'auto-safe',
      nowMs: t1,
      minScanIntervalMs: 0,
      fetchFn,
      json: true,
    });
    const afterTick1 = comboModels(sb.dbPath);
    const addedTick1 = afterTick1.filter((step) => !seedSteps.includes(step));
    expect(addedTick1).toHaveLength(3);

    await runTickCommand({
      configPath: sb.configPath,
      stateDir: sb.stateDir,
      mode: 'auto-safe',
      nowMs: t1 + 60_000,
      minScanIntervalMs: 0,
      fetchFn,
      json: true,
    });
    const afterTick2 = comboModels(sb.dbPath);
    const addedTotal = afterTick2.filter((step) => !seedSteps.includes(step));
    expect(addedTotal).toHaveLength(6);
    expect(new Set(addedTotal).size).toBe(6);
  });

  it('caps Block 1 routerActions ADD_MODEL additions to 3 per combo in one auto-safe tick', async () => {
    const sb = await buildSandbox();
    vi.stubEnv('ROUTERSYNC_9ROUTER_DB', sb.dbPath);
    vi.stubEnv('ROUTERSYNC_OMNIROUTE_DB', path.join(sb.root, 'absent-omni.sqlite'));
    const seedStep = 'oc/seed-opencode-free';
    const db = new Database(sb.dbPath);
    db.prepare('INSERT INTO providerConnections VALUES (?,?,?,?,?,?,?,?,?,?)').run(
      'pc-oc',
      'oc',
      'apikey',
      'OC',
      'oc@example.invalid',
      3,
      1,
      JSON.stringify({ apiKey: 'dummy-fixture-api-key', prefix: 'oc' }),
      T0,
      T0
    );
    db.prepare('UPDATE combos SET models = ? WHERE name = ?').run(JSON.stringify([seedStep]), COMBO);
    db.close();

    const cfgText = fs.readFileSync(sb.configPath, 'utf8');
    fs.writeFileSync(
      sb.configPath,
      `${cfgText}adopt:\n  - router: nine\n    name: ${JSON.stringify(COMBO)}\n    mode: full\n`,
      'utf8'
    );

    const ocModels = Object.fromEntries(
      Array.from({ length: 5 }, (_, i) => [
        `oc-block1-${i + 1}-free`,
        {
          status: 'active',
          cost: { input: 0, output: 0 },
          limit: { context: 262_144 + i },
          modalities: { output: ['text'] },
        },
      ])
    );
    const fetchFn: typeof globalThis.fetch = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('models.dev')) {
        return jsonResponse({ opencode: { models: ocModels } });
      }
      return jsonResponse({ data: [] });
    };

    await runTickCommand({
      configPath: sb.configPath,
      stateDir: sb.stateDir,
      mode: 'auto-safe',
      nowMs: Date.now(),
      minScanIntervalMs: 0,
      fetchFn,
      json: true,
    });

    const tickPlan = JSON.parse(
      fs.readFileSync(path.join(sb.stateDir, 'plans', 'tick-plan.json'), 'utf8')
    ) as { routerActions: Array<{ action: string; comboName: string; fullStep: string }> };
    const block1Adds = tickPlan.routerActions.filter(
      (a) => a.comboName === COMBO && a.action === 'ADD_MODEL'
    );
    expect(block1Adds.length).toBeGreaterThanOrEqual(5);

    const after = comboModels(sb.dbPath);
    const added = after.filter((step) => step !== seedStep);
    expect(added).toHaveLength(3);
  });

  it('enforces maxAddsByCombo across Branch 1 and Branch 2 when Combo A exhausts budget in Branch 1 and Combo B still has budget', async () => {
    const sb = await buildSandbox();
    const comboB = '9Router-Dev';
    const seedA = ['openrouter/in/combo:free', 'groq/llama-a'];
    const seedB = [
      'openrouter/in/combo:free',
      'groq/groq-b1-1',
      'groq/groq-b1-2',
      'groq/groq-b1-3',
    ];
    const db = new Database(sb.dbPath);
    db.prepare('INSERT INTO combos VALUES (?,?,?,?,?,?)').run(
      'c2',
      comboB,
      null,
      JSON.stringify(seedB),
      T0,
      T0
    );
    db.close();

    const targetB = `router:9router/${comboB}`;
    appendApplyReceipt(
      sb.stateDir,
      {
        target: targetB,
        planHash: 'b'.repeat(64),
        appliedAt: new Date().toISOString(),
        appliedAtLevel: 'propose',
        authorizedVia: 'interactive-tty',
        success: true,
        readBackVerified: true,
        readBackLevel: 'db-only',
        rolledBack: false,
        snapshotOrBackupRef: 'fixture-snapshot',
        build: 'test-build',
        operation: 'tick-autosafe-add-fixture',
        source: 'routersync-test',
        sourceOrigin: 'verified',
      },
      { allowSyntheticFixture: true }
    );
    await runConsentGrantCommand({
      target: targetB,
      level: 'auto-safe',
      stateDir: sb.stateDir,
      isTTY: true,
      promptFn: async () => 'consent',
      json: true,
    });

    const fetchFn: typeof globalThis.fetch = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('openrouter.ai')) {
        return jsonResponse({
          data: Array.from({ length: 4 }, (_, i) => ({
            id: `vendor/or-b2-${i + 1}:free`,
            name: `OR Branch2 ${i + 1}`,
            context_length: 262_144 + i,
            pricing: { prompt: '0', completion: '0' },
            architecture: { modality: 'text->text', output_modalities: ['text'] },
          })),
        });
      }
      if (url.includes('models.dev')) {
        return jsonResponse({
          groq: {
            models: Object.fromEntries(
              Array.from({ length: 3 }, (_, i) => [
                `groq-b1-${i + 1}`,
                {
                  cost: { input: 0, output: 0 },
                  limit: { context: 262_144 + i },
                  modalities: { output: ['text'] },
                },
              ])
            ),
          },
        });
      }
      return jsonResponse({ data: [] });
    };

    await runTickCommand({
      configPath: sb.configPath,
      stateDir: sb.stateDir,
      mode: 'auto-safe',
      nowMs: Date.now(),
      minScanIntervalMs: 0,
      fetchFn,
      json: true,
    });

    const addedA = comboModels(sb.dbPath, COMBO).filter((s) => !seedA.includes(s));
    const addedB = comboModels(sb.dbPath, comboB).filter((s) => !seedB.includes(s));
    expect(addedA).toHaveLength(3);
    expect(addedA.every((s) => s.startsWith('groq/'))).toBe(true);
    expect(addedA.filter((s) => s.startsWith('openrouter/'))).toHaveLength(0);
    expect(addedB).toHaveLength(3);
    expect(addedB.every((s) => s.startsWith('openrouter/'))).toBe(true);
  });
});

describe('tick auto-safe block 1b OmniRoute path', () => {
  it('OmniRoute failure that is rolled back records "Rolled back" (rolledBack === true) and trips the freeze', async () => {
    const sb = await buildOmniSandbox({ allowAutoSafeAdditions: true });
    const before = omniComboModels(sb.dbPath);
    const db = new Database(sb.dbPath);
    db.exec(SABOTAGE_OMNI_STEP);
    db.close();
    await runAutoSafeTick(sb);
    expect(omniComboModels(sb.dbPath)).toEqual(before);
    const text = readAllStateText(sb.stateDir);
    expect(text).toContain('[AUTO-ROLLBACK] Rolled back router:omniroute/add-available');
    expect(text).not.toContain('Rollback unconfirmed for router:omniroute/add-available');
    expect(readFreezeState(sb.stateDir).frozen).toBe(true);
  });

  it('OmniRoute success inserts the ranked free model without any rollback record', async () => {
    const sb = await buildOmniSandbox({ allowAutoSafeAdditions: true });
    await runAutoSafeTick(sb);
    expect(omniComboModels(sb.dbPath)).toContain(`openrouter/${OR_NEW_MODEL}`);
    expect(readAllStateText(sb.stateDir)).not.toContain('[AUTO-ROLLBACK]');
  });

  it('OmniRoute keeps combos untouched with zero write receipts when allowAutoSafeAdditions is omitted or false', async () => {
    for (const flag of [undefined, false] as const) {
      const sb = await buildOmniSandbox(flag === undefined ? undefined : { allowAutoSafeAdditions: flag });
      const before = omniComboModels(sb.dbPath);
      await runAutoSafeTick(sb);
      expect(omniComboModels(sb.dbPath)).toEqual(before);
      const writeReceipts = readApplyHistory(sb.stateDir).receipts.filter(
        (r) => r.operation !== 'tick-autosafe-add-fixture'
      );
      expect(writeReceipts).toHaveLength(0);
    }
  });
});
describe('tick auto-safe transparency: AUTO-SAFE-NOT-RUN (C173)', () => {
  const readInboxItems = (stateDir: string): Array<{ id: string; title: string; type: string; label?: string; body: string }> => {
    const raw = JSON.parse(fs.readFileSync(path.join(stateDir, 'inbox.json'), 'utf8')) as { items: never[] };
    return raw.items;
  };

  it('emits exactly one deduplicated warning when the ranking policy file is missing, across repeated ticks', async () => {
    const sb = await buildSandbox();
    fs.rmSync(path.join(sb.root, 'cfg', 'routersync', 'ranking.yaml'));
    const before = comboModels(sb.dbPath);
    await runAutoSafeTick(sb);
    await runAutoSafeTick(sb);
    await runAutoSafeTick(sb);

    // Gate defaults are unchanged: nothing was added and no ranking file was created.
    expect(comboModels(sb.dbPath)).toEqual(before);
    expect(fs.existsSync(path.join(sb.root, 'cfg', 'routersync', 'ranking.yaml'))).toBe(false);

    const notRun = readInboxItems(sb.stateDir).filter((i) => i.label === 'AUTO-SAFE-NOT-RUN');
    expect(notRun).toHaveLength(1);
    expect(notRun[0]?.id).toBe('auto-safe-not-run-MISSING_RANKING_POLICY');
    expect(notRun[0]?.title).toBe('[AUTO-SAFE-NOT-RUN] MISSING_RANKING_POLICY');
    expect(notRun[0]?.type).toBe('warning');
    expect(notRun[0]?.body).not.toContain(sb.root);
    expect(notRun[0]?.body).not.toContain(os.homedir());
  });

  it('emits no AUTO-SAFE-NOT-RUN item when the ranking policy exists and additions are allowed to run', async () => {
    const sb = await buildSandbox();
    await runAutoSafeTick(sb);
    const items = fs.existsSync(path.join(sb.stateDir, 'inbox.json')) ? readInboxItems(sb.stateDir) : [];
    expect(items.filter((i) => i.label === 'AUTO-SAFE-NOT-RUN')).toHaveLength(0);
  });

  /** Runs `body` with a router DB directory inside the worktree (outside os.tmpdir()), always removed in `finally`. */
  const withOutsideTmpRouterDir = async (body: (routerDir: string) => Promise<void>): Promise<void> => {
    const routerDir = path.join(process.cwd(), `.tmp-sandbox-outside-test-${Date.now()}-${process.pid}`);
    fs.mkdirSync(routerDir, { recursive: true });
    try {
      // The live-write opt-in must be off so the sandbox gate refuses a DB outside os.tmpdir().
      vi.stubEnv('ROUTERSYNC_ALLOW_LIVE_ROUTER_WRITE', '');
      const rel = path.relative(fs.realpathSync(os.tmpdir()), fs.realpathSync(routerDir));
      // Different Windows drives yield an absolute relative path instead of a '..' prefix.
      expect(path.isAbsolute(rel) || rel.startsWith('..')).toBe(true);
      await body(routerDir);
    } finally {
      fs.rmSync(routerDir, { recursive: true, force: true });
    }
  };

  const expectSingleNotRunItem = (sb: Sandbox, reason: string, forbiddenFragments: string[]): void => {
    const notRun = readInboxItems(sb.stateDir).filter((i) => i.label === 'AUTO-SAFE-NOT-RUN');
    expect(notRun).toHaveLength(1);
    expect(notRun[0]?.id).toBe(`auto-safe-not-run-${reason}`);
    expect(notRun[0]?.title).toBe(`[AUTO-SAFE-NOT-RUN] ${reason}`);
    expect(notRun[0]?.type).toBe('warning');
    for (const fragment of forbiddenFragments) expect(JSON.stringify(notRun[0])).not.toContain(fragment);
  };

  it('emits exactly one deduplicated SANDBOX_OUTSIDE_TMPDIR warning for a 9router DB outside os.tmpdir(), across repeated ticks', async () => {
    await withOutsideTmpRouterDir(async (routerDir) => {
      const sb = await buildSandbox(routerDir);
      const before = comboModels(sb.dbPath);
      await runAutoSafeTick(sb);
      await runAutoSafeTick(sb);
      await runAutoSafeTick(sb);

      expect(comboModels(sb.dbPath)).toEqual(before);
      expectSingleNotRunItem(sb, 'SANDBOX_OUTSIDE_TMPDIR', [routerDir, process.cwd(), sb.root, os.homedir()]);
    });
  });

  it('emits exactly one deduplicated SANDBOX_OUTSIDE_TMPDIR warning for an OmniRoute DB outside os.tmpdir(), across repeated ticks', async () => {
    await withOutsideTmpRouterDir(async (routerDir) => {
      const sb = await buildOmniSandbox({ allowAutoSafeAdditions: true, routerDirOverride: routerDir });
      const before = omniComboModels(sb.dbPath);
      await runAutoSafeTick(sb);
      await runAutoSafeTick(sb);
      await runAutoSafeTick(sb);

      expect(omniComboModels(sb.dbPath)).toEqual(before);
      expectSingleNotRunItem(sb, 'SANDBOX_OUTSIDE_TMPDIR', [routerDir, process.cwd(), sb.root, os.homedir()]);
    });
  });

  it('emits exactly one deduplicated DETECTION_HISTORY_CAP_EXCEEDED warning when the detection history is at its cap, across repeated ticks', async () => {
    const sb = await buildSandbox();
    const before = comboModels(sb.dbPath);
    // 500 open (non-terminal) episodes are never pruned, so the persisted cap error stays in force.
    const openEpisodes = Array.from({ length: 500 }, (_, index) => ({
      episodeId: `ep-cap-fixture-${index}`,
      provider: 'cap-fixture',
      modelId: `model-${index}`,
      fullStep: `cap-fixture/model-${index}`,
      status: 'model_pending',
      scanStartedAt: T0,
      modelPendingAt: T0,
      detectionMs: 1,
      targetsAffected: [`router:9router/${COMBO}`],
    }));
    fs.writeFileSync(
      path.join(sb.stateDir, 'tick-catalog.json'),
      JSON.stringify({
        version: 1,
        updatedAt: T0,
        providers: {},
        detectionHistoryError: 'DETECTION_HISTORY_CAP_EXCEEDED',
        absenceDetections: openEpisodes,
        officialNoticeDetections: [],
      }),
      'utf8'
    );
    await runAutoSafeTick(sb);
    await runAutoSafeTick(sb);

    expect(comboModels(sb.dbPath)).toEqual(before);
    expectSingleNotRunItem(sb, 'DETECTION_HISTORY_CAP_EXCEEDED', [sb.root, os.homedir()]);
  });

  it('R2: an arbitrary non-sandbox error in the addition branch does NOT emit SANDBOX_OUTSIDE_TMPDIR', async () => {
    const sb = await buildSandbox();
    // Break the router DB schema so the addition branch throws a plain SQLite error (code SQLITE_ERROR), not the sandbox gate error.
    const db = new Database(sb.dbPath);
    try {
      db.exec('DROP TABLE _meta');
    } finally {
      db.close();
    }
    await runAutoSafeTick(sb);
    await runAutoSafeTick(sb);

    const inboxPath = path.join(sb.stateDir, 'inbox.json');
    const items = fs.existsSync(inboxPath) ? readInboxItems(sb.stateDir) : [];
    expect(items.filter((i) => i.title === '[AUTO-SAFE-NOT-RUN] SANDBOX_OUTSIDE_TMPDIR')).toHaveLength(0);
    expect(items.filter((i) => i.label === 'AUTO-SAFE-NOT-RUN' && i.id.endsWith('SANDBOX_OUTSIDE_TMPDIR'))).toHaveLength(0);
  });

  it('R4: DETECTION_HISTORY_CAP_EXCEEDED without effective auto-safe consent does NOT emit the AUTO-SAFE-NOT-RUN warning', async () => {
    const sb = await buildSandbox();
    // Remove the granted standing consent so no auto-safe consent is in force.
    fs.rmSync(path.join(sb.stateDir, 'standing-consent.json'), { force: true });
    const before = comboModels(sb.dbPath);
    const openEpisodes = Array.from({ length: 500 }, (_, index) => ({
      episodeId: `ep-cap-fixture-${index}`,
      provider: 'cap-fixture',
      modelId: `model-${index}`,
      fullStep: `cap-fixture/model-${index}`,
      status: 'model_pending',
      scanStartedAt: T0,
      modelPendingAt: T0,
      detectionMs: 1,
      targetsAffected: [`router:9router/${COMBO}`],
    }));
    fs.writeFileSync(
      path.join(sb.stateDir, 'tick-catalog.json'),
      JSON.stringify({
        version: 1,
        updatedAt: T0,
        providers: {},
        detectionHistoryError: 'DETECTION_HISTORY_CAP_EXCEEDED',
        absenceDetections: openEpisodes,
        officialNoticeDetections: [],
      }),
      'utf8'
    );
    await runAutoSafeTick(sb);
    await runAutoSafeTick(sb);

    expect(comboModels(sb.dbPath)).toEqual(before);
    const inboxPath = path.join(sb.stateDir, 'inbox.json');
    const items = fs.existsSync(inboxPath) ? readInboxItems(sb.stateDir) : [];
    expect(items.filter((i) => i.title === '[AUTO-SAFE-NOT-RUN] DETECTION_HISTORY_CAP_EXCEEDED')).toHaveLength(0);
    expect(items.filter((i) => i.label === 'AUTO-SAFE-NOT-RUN')).toHaveLength(0);
  });});
