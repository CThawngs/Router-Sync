/**
 * packages/cli/test/tick-removal-circuit.test.ts
 *
 * C162 §4 Red-First tests:
 *  1. Adopted combo with UUID id matched by name is permitted to be modified (passes I5).
 *  2. Unadopted unmanaged combo is still blocked by I5.
 *  3. Same auto-safe tick with invalid-proof REMOVE_MODEL + valid free-model addition:
 *     addition IS applied, invalid removal IS skipped, inbox has ONE deduplicated
 *     `[AUTO-SAFE-SKIPPED] REMOVAL_EVIDENCE_INVALID <model>` warning across 2 combos, NO freeze.
 *  4. Invalid write-boundary clock still trips autoSafeCircuitTripped and stops the entire auto-safe phase.
 *  5. Invalid removal on a target WITHOUT auto-safe consent does NOT affect, skip, or warn on a consented target.
 *  6. L2_MODELS_DEV_DEPRECATED persists firstAbsentAt to tick-catalog.json on tick 1 (no removal < 24h),
 *     and only becomes eligible and removes after >= 24h.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  appendApplyReceipt,
  appendResearchEvidence,
  readFreezeState,
} from '@routersync/core';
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

const BASE_MS = Date.now() + 60_000;
const T0_ISO = new Date(BASE_MS).toISOString();
const OR_NEW_MODEL = 'vendor/brand-new-free:free';

const DIRS: string[] = [];
afterEach(() => {
  process.exitCode = 0;
  vi.unstubAllEnvs();
  while (DIRS.length) fs.rmSync(DIRS.pop()!, { recursive: true, force: true });
});

interface ComboSeed {
  id: string;
  name: string;
  kind?: string | null;
  models: string[];
}

interface SandboxOptions {
  combos: ComboSeed[];
  adoptedNames?: string[];
  consentedCombos?: string[];
  providers?: Array<{ id: string; provider: string }>;
}

interface Sandbox {
  root: string;
  stateDir: string;
  dbPath: string;
  configPath: string;
}

async function buildSandbox(opts: SandboxOptions): Promise<Sandbox> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rs-tick-removal-circuit-'));
  DIRS.push(root);
  const stateDir = path.join(root, 'state');
  const home = path.join(root, 'home');
  const cfgHome = path.join(root, 'cfg');
  const routerDir = path.join(root, 'router');
  for (const d of [stateDir, home, path.join(cfgHome, 'routersync'), routerDir]) {
    fs.mkdirSync(d, { recursive: true });
  }
  fs.writeFileSync(path.join(cfgHome, 'routersync', 'ranking.yaml'), 'version: 1\n', 'utf8');
  vi.stubEnv('ROUTERSYNC_STATE_DIR', stateDir);
  vi.stubEnv('ROUTERSYNC_HOME', home);
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  vi.stubEnv('APPDATA', cfgHome);
  vi.stubEnv('XDG_CONFIG_HOME', cfgHome);
  vi.stubEnv('LOCALAPPDATA', path.join(root, 'localappdata'));
  vi.stubEnv('XDG_STATE_HOME', path.join(root, 'xdg-state'));

  const dbPath = path.join(routerDir, 'data.sqlite');
  vi.stubEnv('ROUTERSYNC_9ROUTER_DB', dbPath);
  vi.stubEnv('ROUTERSYNC_OMNIROUTE_DB', path.join(routerDir, 'absent-omni.sqlite'));
  const db = new Database(dbPath);
  db.exec(SCHEMA);
  db.prepare("INSERT INTO _meta VALUES ('appVersion','0.6.2')").run();
  db.prepare('INSERT INTO settings VALUES (1, ?)').run('{}');

  const conn = db.prepare('INSERT INTO providerConnections VALUES (?,?,?,?,?,?,?,?,?,?)');
  const providers = opts.providers ?? [
    { id: 'pc-or', provider: 'openrouter' },
    { id: 'pc-oai', provider: 'openai' },
  ];
  providers.forEach((p, idx) => {
    const baseUrl =
      p.provider === 'openrouter'
        ? 'https://openrouter.ai/api/v1'
        : p.provider === 'openai'
          ? 'https://api.openai.com/v1'
          : undefined;
    conn.run(
      p.id,
      p.provider,
      'apikey',
      p.provider.toUpperCase(),
      `${p.provider}@example.invalid`,
      idx + 1,
      1,
      JSON.stringify({
        apiKey: 'dummy-fixture-api-key',
        ...(baseUrl ? { baseUrl } : {}),
        prefix: p.provider,
      }),
      T0_ISO,
      T0_ISO
    );
  });

  const insCombo = db.prepare('INSERT INTO combos VALUES (?,?,?,?,?,?)');
  for (const c of opts.combos) {
    insCombo.run(c.id, c.name, c.kind ?? null, JSON.stringify(c.models), T0_ISO, T0_ISO);
  }
  db.close();

  const adoptYaml =
    opts.adoptedNames && opts.adoptedNames.length > 0
      ? [
          'adopt:',
          ...opts.adoptedNames.flatMap((name) => [
            '  - router: 9router',
            `    name: ${JSON.stringify(name)}`,
            '    mode: full',
          ]),
        ]
      : [];

  const configPath = path.join(routerDir, 'routersync.yaml');
  fs.writeFileSync(
    configPath,
    [
      'version: 1',
      'routers:',
      '  - id: 9router',
      '    adapter: 9router',
      '    isolated: false',
      '    baseUrl: http://127.0.0.1:9',
      '    db:',
      `      path: ${JSON.stringify(dbPath)}`,
      '    reload:',
      '      type: none',
      ...adoptYaml,
      'schedule:',
      '  intervalMinutes: 15',
      'research:',
      '  maxWeeklyResearchSessions: 5',
      '',
    ].join('\n'),
    'utf8'
  );

  for (const comboName of opts.consentedCombos ?? []) {
    const target = `router:9router/${comboName}`;
    appendApplyReceipt(
      stateDir,
      {
        target,
        planHash: 'a'.repeat(64),
        appliedAt: new Date(BASE_MS - 60_000).toISOString(),
        appliedAtLevel: 'propose',
        authorizedVia: 'interactive-tty',
        success: true,
        readBackVerified: true,
        readBackLevel: 'db-only',
        rolledBack: false,
        snapshotOrBackupRef: 'fixture-snapshot',
        build: 'test-build',
        operation: 'tick-removal-circuit-fixture',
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
  }

  return { root, stateDir, dbPath, configPath };
}

function readComboModels(dbPath: string, name: string): string[] {
  const db = new Database(dbPath, { readonly: true });
  try {
    const row = db.prepare('SELECT models FROM combos WHERE name = ?').get(name) as {
      models: string;
    };
    return JSON.parse(row.models) as string[];
  } finally {
    db.close();
  }
}

function readInbox(stateDir: string): Array<{ id: string; title: string; body?: string }> {
  const p = path.join(stateDir, 'inbox.json');
  if (!fs.existsSync(p)) return [];
  const parsed = JSON.parse(fs.readFileSync(p, 'utf8'));
  return Array.isArray(parsed) ? parsed : (parsed.items ?? []);
}

const jsonResponse = (body: unknown): Response =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });

function tenModelsWith(first: string): string[] {
  return [
    first,
    'openrouter/keep-1:free',
    'openrouter/keep-2:free',
    'openrouter/keep-3:free',
    'openrouter/keep-4:free',
    'openrouter/keep-5:free',
    'openrouter/keep-6:free',
    'openrouter/keep-7:free',
    'openrouter/keep-8:free',
    'openrouter/keep-9:free',
  ];
}

function createStandardFetch(extra?: {
  openaiLiveIds?: string[];
  modelsDevBody?: Record<string, unknown>;
  includeOrNewFree?: boolean;
}): typeof globalThis.fetch {
  return async (input) => {
    const url =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    if (url.includes('openrouter.ai')) {
      const base = Array.from({ length: 9 }, (_, i) => ({
        id: `keep-${i + 1}:free`,
        name: `Keep ${i + 1}`,
        context_length: 131_072,
        pricing: { prompt: '0', completion: '0' },
        architecture: { modality: 'text->text', output_modalities: ['text'] },
      }));
      if (extra?.includeOrNewFree !== false) {
        base.push({
          id: OR_NEW_MODEL,
          name: 'Brand New Free',
          context_length: 262_144,
          pricing: { prompt: '0', completion: '0' },
          architecture: { modality: 'text->text', output_modalities: ['text'] },
        });
      }
      return jsonResponse({ data: base });
    }
    if (url.includes('api.openai.com/v1/models')) {
      const ids = extra?.openaiLiveIds ?? ['gpt-4.1'];
      return jsonResponse({ data: ids.map((id) => ({ id })) });
    }
    if (url.includes('models.dev')) {
      return jsonResponse(extra?.modelsDevBody ?? {});
    }
    return jsonResponse({ data: [] });
  };
}

describe('C162 §4: I5 UUID adopt, per-action removal skip, consent scoping, and L2 24h maturation', () => {
  it('1) permits modifying an adopted combo with UUID id matched by name (passes I5)', async () => {
    const comboName = 'Adopted-UUID-Combo';
    const sb = await buildSandbox({
      combos: [
        {
          id: '11111111-2222-4333-8444-555555555555',
          name: comboName,
          models: tenModelsWith('openai/gpt-legacy-dead'),
        },
      ],
      adoptedNames: [comboName],
      consentedCombos: [comboName],
    });

    appendResearchEvidence(sb.stateDir, {
      provider: 'openai',
      modelId: 'gpt-legacy-dead',
      verdict: 'deprecated',
      url: 'https://platform.openai.com/docs/deprecations',
      quote: 'gpt-legacy-dead is deprecated and retired.',
      publishedAt: new Date(BASE_MS - 48 * 3600 * 1000).toISOString(),
      submittedAt: new Date(BASE_MS - 47 * 3600 * 1000).toISOString(),
      submittedVia: 'cli',
    });

    await runTickCommand({
      configPath: sb.configPath,
      stateDir: sb.stateDir,
      mode: 'auto-safe',
      clock: () => BASE_MS,
      minScanIntervalMs: 0,
      fetchFn: createStandardFetch({ includeOrNewFree: false }),
      harnessTargets: [],
      json: true,
    });

    const modelsAfter = readComboModels(sb.dbPath, comboName);
    expect(modelsAfter).not.toContain('openai/gpt-legacy-dead');
    const inbox = readInbox(sb.stateDir);
    expect(inbox.some((i) => i.title.includes('Invariant violation'))).toBe(false);
  });

  it('2) still blocks an unadopted unmanaged combo via I5 during auto-safe tick', async () => {
    const comboName = 'Unadopted-Unmanaged-Combo';
    const scannerCombo = 'Adopted-Scanner-Combo';
    const sb = await buildSandbox({
      combos: [
        {
          id: '99999999-8888-4777-8666-555555555555',
          name: comboName,
          models: tenModelsWith('openai/gpt-legacy-dead'),
        },
        {
          id: '77777777-8888-4777-8666-555555555555',
          name: scannerCombo,
          models: ['openai/gpt-4.1', 'openrouter/keep-1:free'],
        },
      ],
      adoptedNames: [scannerCombo], // comboName is NOT adopted
      consentedCombos: [comboName],
    });

    appendResearchEvidence(sb.stateDir, {
      provider: 'openai',
      modelId: 'gpt-legacy-dead',
      verdict: 'deprecated',
      url: 'https://platform.openai.com/docs/deprecations',
      quote: 'gpt-legacy-dead is deprecated and retired.',
      publishedAt: new Date(BASE_MS - 48 * 3600 * 1000).toISOString(),
      submittedAt: new Date(BASE_MS - 47 * 3600 * 1000).toISOString(),
      submittedVia: 'cli',
    });

    await runTickCommand({
      configPath: sb.configPath,
      stateDir: sb.stateDir,
      mode: 'auto-safe',
      clock: () => BASE_MS,
      minScanIntervalMs: 0,
      fetchFn: createStandardFetch({ includeOrNewFree: false }),
      harnessTargets: [],
      json: true,
    });

    const modelsAfter = readComboModels(sb.dbPath, comboName);
    expect(modelsAfter).toContain('openai/gpt-legacy-dead');
    const inbox = readInbox(sb.stateDir);
    expect(
      inbox.some((i) => i.title.includes('[AUTO-SAFE-BLOCKED] Invariant violation') && i.body?.includes('I5'))
    ).toBe(true);
  });

  it('3) skips only the invalid-proof removal, applies valid free-model addition, emits one deduplicated [AUTO-SAFE-SKIPPED] warning, and does not freeze', async () => {
    const comboA = 'Consented-Combo-A';
    const comboB = 'Consented-Combo-B';
    const sb = await buildSandbox({
      combos: [
        {
          id: 'aaaa1111-1111-4111-8111-111111111111',
          name: comboA,
          models: tenModelsWith('openai/gpt-invalid-proof'),
        },
        {
          id: 'bbbb2222-2222-4222-8222-222222222222',
          name: comboB,
          models: tenModelsWith('openai/gpt-invalid-proof'),
        },
      ],
      adoptedNames: [comboA, comboB],
      consentedCombos: [comboA, comboB],
    });

    // Valid official notice + seeded tick-catalog entry with future firstAbsentAt
    // (under MIN_INTERVAL_SKIPPED so the scan preserves it): checkRemovalEligibility
    // plans REMOVE_MODEL, while deriveRemovalSettlementMs rejects removedMs < firstObservedMs.
    appendResearchEvidence(sb.stateDir, {
      provider: 'openai',
      modelId: 'gpt-invalid-proof',
      verdict: 'deprecated',
      url: 'https://platform.openai.com/docs/deprecations',
      quote: 'gpt-invalid-proof is deprecated.',
      publishedAt: new Date(BASE_MS - 48 * 3600 * 1000).toISOString(),
      submittedAt: new Date(BASE_MS - 47 * 3600 * 1000).toISOString(),
      submittedVia: 'cli',
    });
    fs.writeFileSync(
      path.join(sb.stateDir, 'tick-catalog.json'),
      JSON.stringify(
        {
          version: 1,
          updatedAt: new Date(BASE_MS - 1000).toISOString(),
          providers: {
            openai: {
              prefix: 'openai',
              router: '9router',
              hash: 'seed',
              ids: ['gpt-4.1'],
              absenceCounts: { 'gpt-invalid-proof': 1 },
              firstAbsentAt: {
                'gpt-invalid-proof': new Date(BASE_MS + 3600 * 1000).toISOString(),
              },
              consecutiveFailures: 0,
              backoffUntilMs: 0,
              lastStatus: 200,
              lastLabel: 'OK',
              updatedAt: new Date(BASE_MS - 1000).toISOString(),
            },
          },
        },
        null,
        2
      ),
      'utf8'
    );

    await runTickCommand({
      configPath: sb.configPath,
      stateDir: sb.stateDir,
      mode: 'auto-safe',
      clock: () => BASE_MS,
      minScanIntervalMs: 60_000,
      fetchFn: createStandardFetch({ includeOrNewFree: true }),
      harnessTargets: [],
      json: true,
    });

    const modelsA = readComboModels(sb.dbPath, comboA);
    const modelsB = readComboModels(sb.dbPath, comboB);
    // Invalid removal was skipped in both combos
    expect(modelsA).toContain('openai/gpt-invalid-proof');
    expect(modelsB).toContain('openai/gpt-invalid-proof');
    // Valid free-model addition still ran!
    expect(modelsA).toContain(`openrouter/${OR_NEW_MODEL}`);
    expect(modelsB).toContain(`openrouter/${OR_NEW_MODEL}`);

    const inbox = readInbox(sb.stateDir);
    const skippedWarnings = inbox.filter((i) =>
      i.title.includes('[AUTO-SAFE-SKIPPED] REMOVAL_EVIDENCE_INVALID openai/gpt-invalid-proof')
    );
    expect(skippedWarnings).toHaveLength(1);
    expect(inbox.some((i) => i.title.includes('[AUTO-SAFE-BLOCKED] REMOVAL_EVIDENCE_INVALID'))).toBe(
      false
    );
    expect(readFreezeState(sb.stateDir).frozen).toBe(false);
  });

  it('4) invalid write-boundary clock still trips autoSafeCircuitTripped and halts the entire auto-safe phase', async () => {
    const comboName = 'Clock-Trip-Combo';
    const sb = await buildSandbox({
      combos: [
        {
          id: 'cccc3333-3333-4333-8333-333333333333',
          name: comboName,
          models: tenModelsWith('openai/gpt-valid-proof'),
        },
      ],
      adoptedNames: [comboName],
      consentedCombos: [comboName],
    });

    appendResearchEvidence(sb.stateDir, {
      provider: 'openai',
      modelId: 'gpt-valid-proof',
      verdict: 'deprecated',
      url: 'https://platform.openai.com/docs/deprecations',
      quote: 'gpt-valid-proof is retired.',
      publishedAt: new Date(BASE_MS - 48 * 3600 * 1000).toISOString(),
      submittedAt: new Date(BASE_MS - 47 * 3600 * 1000).toISOString(),
      submittedVia: 'cli',
    });

    const planPath = path.join(sb.stateDir, 'plans', 'tick-plan.json');
    const clock = vi.fn(() =>
      fs.existsSync(planPath) && fs.readFileSync(planPath, 'utf8').includes(T0_ISO)
        ? BASE_MS - 60_000
        : BASE_MS
    );

    await runTickCommand({
      configPath: sb.configPath,
      stateDir: sb.stateDir,
      mode: 'auto-safe',
      clock,
      minScanIntervalMs: 0,
      fetchFn: createStandardFetch({ includeOrNewFree: true }),
      harnessTargets: [],
      json: true,
    });

    const modelsAfter = readComboModels(sb.dbPath, comboName);
    // Neither removal nor free-model addition executed
    expect(modelsAfter).toContain('openai/gpt-valid-proof');
    expect(modelsAfter).not.toContain(`openrouter/${OR_NEW_MODEL}`);
    const inbox = readInbox(sb.stateDir);
    expect(inbox.some((i) => i.title.includes('[AUTO-SAFE-BLOCKED] REMOVAL_EVIDENCE_INVALID'))).toBe(
      true
    );
  });

  it('5) invalid removal on an unconsented target does not affect, skip, or warn on a consented target', async () => {
    const unconsentedCombo = 'Unconsented-Combo';
    const consentedCombo = 'Consented-Combo';
    const sb = await buildSandbox({
      combos: [
        {
          id: 'dddd4444-4444-4444-8444-444444444444',
          name: unconsentedCombo,
          models: tenModelsWith('openai/gpt-unconsented-invalid'),
        },
        {
          id: 'eeee5555-5555-4555-8555-555555555555',
          name: consentedCombo,
          models: ['openrouter/keep-1:free', 'openrouter/keep-2:free'],
        },
      ],
      adoptedNames: [unconsentedCombo, consentedCombo],
      consentedCombos: [consentedCombo], // ONLY consentedCombo has auto-safe consent
    });

    appendResearchEvidence(sb.stateDir, {
      provider: 'openai',
      modelId: 'gpt-unconsented-invalid',
      verdict: 'deprecated',
      url: 'https://platform.openai.com/docs/deprecations',
      quote: 'gpt-unconsented-invalid is deprecated.',
      publishedAt: new Date(BASE_MS - 48 * 3600 * 1000).toISOString(),
      submittedAt: new Date(BASE_MS - 47 * 3600 * 1000).toISOString(),
      submittedVia: 'cli',
    });
    fs.writeFileSync(
      path.join(sb.stateDir, 'tick-catalog.json'),
      JSON.stringify(
        {
          version: 1,
          updatedAt: new Date(BASE_MS - 1000).toISOString(),
          providers: {
            openai: {
              prefix: 'openai',
              router: '9router',
              hash: 'seed',
              ids: ['gpt-4.1'],
              absenceCounts: { 'gpt-unconsented-invalid': 1 },
              firstAbsentAt: {
                'gpt-unconsented-invalid': new Date(BASE_MS + 3600 * 1000).toISOString(),
              },
              consecutiveFailures: 0,
              backoffUntilMs: 0,
              lastStatus: 200,
              lastLabel: 'OK',
              updatedAt: new Date(BASE_MS - 1000).toISOString(),
            },
          },
        },
        null,
        2
      ),
      'utf8'
    );

    await runTickCommand({
      configPath: sb.configPath,
      stateDir: sb.stateDir,
      mode: 'auto-safe',
      clock: () => BASE_MS,
      minScanIntervalMs: 60_000,
      fetchFn: createStandardFetch({ includeOrNewFree: true }),
      harnessTargets: [],
      json: true,
    });

    expect(readComboModels(sb.dbPath, consentedCombo)).toContain(`openrouter/${OR_NEW_MODEL}`);
    expect(readComboModels(sb.dbPath, unconsentedCombo)).toContain('openai/gpt-unconsented-invalid');
    const inbox = readInbox(sb.stateDir);
    expect(inbox.some((i) => i.title.includes('REMOVAL_EVIDENCE_INVALID'))).toBe(false);
    expect(readFreezeState(sb.stateDir).frozen).toBe(false);
  });

  it('6) persists firstAbsentAt for L2_MODELS_DEV_DEPRECATED on tick 1 (<24h no removal) and removes only after >=24h', async () => {
    const comboName = 'OpenCode-L2-Combo';
    const sb = await buildSandbox({
      combos: [
        {
          id: 'ffff6666-6666-4666-8666-666666666666',
          name: comboName,
          models: tenModelsWith('oc/legacy-opencode-model'),
        },
      ],
      adoptedNames: [comboName],
      consentedCombos: [comboName],
      providers: [{ id: 'pc-or', provider: 'openrouter' }],
    });

    const fetchFn = createStandardFetch({
      includeOrNewFree: false,
      modelsDevBody: {
        opencode: {
          models: {
            'legacy-opencode-model': { status: 'deprecated' },
            'active-opencode-model': { status: 'active' },
          },
        },
      },
    });

    // Tick 1 at T0: records firstAbsentAt in tick-catalog.json, does NOT remove (<24h)
    await runTickCommand({
      configPath: sb.configPath,
      stateDir: sb.stateDir,
      mode: 'auto-safe',
      clock: () => BASE_MS,
      minScanIntervalMs: 0,
      fetchFn,
      harnessTargets: [],
      json: true,
    });

    const catalogAfterTick1 = JSON.parse(
      fs.readFileSync(path.join(sb.stateDir, 'tick-catalog.json'), 'utf8')
    );
    expect(catalogAfterTick1.providers?.oc?.firstAbsentAt?.['legacy-opencode-model']).toBe(T0_ISO);
    expect(readComboModels(sb.dbPath, comboName)).toContain('oc/legacy-opencode-model');
    const inboxAfterTick1 = readInbox(sb.stateDir);
    expect(
      inboxAfterTick1.some(
        (i) => i.title === '[AUTO-SAFE-SKIPPED] REMOVAL_EVIDENCE_INVALID oc/legacy-opencode-model'
      )
    ).toBe(true);
    expect(
      inboxAfterTick1.some((i) => i.title.includes('[AUTO-SAFE-BLOCKED] REMOVAL_EVIDENCE_INVALID'))
    ).toBe(false);
    expect(readFreezeState(sb.stateDir).frozen).toBe(false);

    // Tick 2 at T0 + 23h (<24h): still NOT removed, firstAbsentAt preserved
    await runTickCommand({
      configPath: sb.configPath,
      stateDir: sb.stateDir,
      mode: 'auto-safe',
      clock: () => BASE_MS + 23 * 3600 * 1000,
      minScanIntervalMs: 0,
      fetchFn,
      harnessTargets: [],
      json: true,
    });

    const catalogAfterTick2 = JSON.parse(
      fs.readFileSync(path.join(sb.stateDir, 'tick-catalog.json'), 'utf8')
    );
    expect(catalogAfterTick2.providers?.oc?.firstAbsentAt?.['legacy-opencode-model']).toBe(T0_ISO);
    expect(readComboModels(sb.dbPath, comboName)).toContain('oc/legacy-opencode-model');

    // Tick 3 at T0 + 25h (>=24h): eligible and removed cleanly!
    const skippedCountBeforeTick3 = readInbox(sb.stateDir).filter(
      (i) => i.title === '[AUTO-SAFE-SKIPPED] REMOVAL_EVIDENCE_INVALID oc/legacy-opencode-model'
    ).length;
    await runTickCommand({
      configPath: sb.configPath,
      stateDir: sb.stateDir,
      mode: 'auto-safe',
      clock: () => BASE_MS + 25 * 3600 * 1000,
      minScanIntervalMs: 0,
      fetchFn,
      harnessTargets: [],
      json: true,
    });

    expect(readComboModels(sb.dbPath, comboName)).not.toContain('oc/legacy-opencode-model');
    const inboxAfterTick3 = readInbox(sb.stateDir);
    expect(
      inboxAfterTick3.filter(
        (i) => i.title === '[AUTO-SAFE-SKIPPED] REMOVAL_EVIDENCE_INVALID oc/legacy-opencode-model'
      )
    ).toHaveLength(skippedCountBeforeTick3);
    expect(
      inboxAfterTick3.some((i) => i.title.includes('[AUTO-SAFE-BLOCKED] REMOVAL_EVIDENCE_INVALID'))
    ).toBe(false);
    expect(readFreezeState(sb.stateDir).frozen).toBe(false);
  });
});
