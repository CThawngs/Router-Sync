import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  NINE_ROUTER_EXPECTED_APP_VERSION,
  appendApplyReceipt,
  clearConfiguredRouterDbPaths,
  openBetterSqlite3,
  setConfiguredRouterDbPaths,
} from '@routersync/core';
import { providerToRouter } from '../src/apps/drift.js';
import { getHarnessWriteAdapter } from '../src/apps/write-adapter.js';
import { matchedExternalRecord } from '../src/commands/dead-models.js';
import { runDiffCommand } from '../src/commands/diff.js';
import { canonicalProvider } from '../src/commands/discover.js';
import { runStatusCommand } from '../src/commands/status.js';
import { runSyncStatusCommand } from '../src/commands/sync/sync-cli.js';
import {
  confirm,
  confirmWordMatches,
  normalizeConfirmWord,
  recordLastAppliedFromRouters,
} from '../src/commands/sync/sync-state.js';
import { runTickCommand } from '../src/commands/tick.js';
import { runVerifyCommand } from '../src/commands/verify.js';
import { _resetLowResourceCache } from '../src/low-resource.js';
import {
  computeComboContentHash,
  computeRouterCombosDigest,
  detectDirectWriteDrift,
} from '../src/sync/combo-content-hash.js';
import { computeAddPlanHashFromBody } from '../src/sync/add-plan.js';
import { canonicalPrefix } from '../src/sync/providers.js';
import { PROVIDER_ALIASES as L2_PROVIDER_ALIASES } from '../src/verify/l2-scanner.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

function createTempNineRouterDb(
  dir: string,
  combos: Array<{ id: string; name: string; models: string[]; updatedAt?: string }>
): string {
  const dbPath = path.join(dir, 'nine-c75.sqlite');
  const db = openBetterSqlite3(dbPath, { restrictToDir: dir });
  db.exec('CREATE TABLE _meta (key TEXT PRIMARY KEY, value TEXT)');
  db.prepare('INSERT INTO _meta (key, value) VALUES (?, ?)').run(
    'appVersion',
    NINE_ROUTER_EXPECTED_APP_VERSION
  );
  db.exec('CREATE TABLE kv (scope TEXT, key TEXT, value TEXT, PRIMARY KEY (scope, key))');
  db.exec('CREATE TABLE keyValue (namespace TEXT, key TEXT, value TEXT)');
  db.exec('CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT)');
  db.exec(
    'CREATE TABLE providerConnections (id TEXT PRIMARY KEY, provider TEXT, name TEXT, authType TEXT, isActive INTEGER, apiKey TEXT, providerSpecificData TEXT, data TEXT)'
  );
  db.exec('CREATE TABLE providerNodes (id TEXT PRIMARY KEY, data TEXT)');
  db.exec(
    'CREATE TABLE combos (id TEXT PRIMARY KEY, name TEXT, models TEXT, data TEXT, kind TEXT, sortOrder INTEGER, createdAt TEXT, updatedAt TEXT)'
  );
  const insertCombo = db.prepare(
    'INSERT INTO combos (id, name, models, data, kind, sortOrder, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
  );
  combos.forEach((c, idx) => {
    const ts = c.updatedAt ?? '2026-12-05T00:00:00.000Z';
    insertCombo.run(
      c.id,
      c.name,
      JSON.stringify(c.models),
      null,
      'free',
      idx,
      ts,
      ts
    );
  });
  db.close();
  return dbPath;
}

function createTempOmniRouteDb(
  dir: string,
  combos: Array<{ id: string; name: string; models: string[]; updatedAt?: string }>
): string {
  const dbPath = path.join(dir, 'omni-c75.sqlite');
  const db = openBetterSqlite3(dbPath, { restrictToDir: dir });
  db.exec('CREATE TABLE key_value (namespace TEXT, key TEXT, value TEXT, PRIMARY KEY (namespace, key))');
  db.exec(
    'CREATE TABLE provider_connections (id TEXT PRIMARY KEY, provider TEXT, name TEXT, auth_type TEXT, is_active INTEGER, api_key TEXT, provider_specific_data TEXT)'
  );
  db.exec('CREATE TABLE provider_nodes (id TEXT PRIMARY KEY, prefix TEXT, base_url TEXT)');
  db.exec(
    'CREATE TABLE combos (id TEXT PRIMARY KEY, name TEXT, data TEXT, sort_order INTEGER, created_at TEXT, updated_at TEXT)'
  );
  const insertCombo = db.prepare(
    'INSERT INTO combos (id, name, data, sort_order, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)'
  );
  combos.forEach((c, idx) => {
    const ts = c.updatedAt ?? '2026-12-05T00:00:00.000Z';
    insertCombo.run(
      c.id,
      c.name,
      JSON.stringify({ name: c.name, models: c.models.map((m) => ({ model: m, weight: 1 })) }),
      idx,
      ts,
      ts
    );
  });
  db.close();
  return dbPath;
}

describe('C75 §4.1 — CLI Provider Alias Normalization (hf / huggingface / hugging-face variants)', () => {
  let tmpDir: string;
  let prevLowRes: string | undefined;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rs-c75-s41-'));
    prevLowRes = process.env['ROUTERSYNC_LOW_RESOURCE'];
    process.env['ROUTERSYNC_LOW_RESOURCE'] = '0';
    _resetLowResourceCache();
  });

  afterEach(() => {
    if (prevLowRes === undefined) delete process.env['ROUTERSYNC_LOW_RESOURCE'];
    else process.env['ROUTERSYNC_LOW_RESOURCE'] = prevLowRes;
    _resetLowResourceCache();
    clearConfiguredRouterDbPaths();
    vi.restoreAllMocks();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('normalizes hugging-face and defensive variants across sync/providers, l2-scanner, dead-models, and discover while preserving drift routing', () => {
    for (const variant of [
      'hf',
      'huggingface',
      'hugging-face',
      'Hugging-Face',
      'hugging_face',
      'hf-inference',
      'huggingface-inference',
    ]) {
      expect(canonicalPrefix(variant), `canonicalPrefix(${variant})`).toBe('huggingface');
      expect(canonicalProvider(variant), `canonicalProvider(${variant})`).toBe('huggingface');
    }

    expect(L2_PROVIDER_ALIASES['hugging-face']).toBe('huggingface');
    expect(L2_PROVIDER_ALIASES['hugging_face']).toBe('huggingface');

    const mdByProvider = new Map<string, ReadonlySet<string>>([
      ['huggingface', new Set(['meta-llama/Llama-3.3-70B-Instruct'])],
    ]);
    expect(
      matchedExternalRecord(
        'hugging-face',
        'meta-llama/Llama-3.3-70B-Instruct',
        'hugging-face/meta-llama/Llama-3.3-70B-Instruct',
        mdByProvider,
        new Set()
      )
    ).toBe('models-dev:huggingface/meta-llama/Llama-3.3-70B-Instruct');

    // Guardrail: drift.ts providerToRouter('hugging-face') must remain UNKNOWN
    expect(providerToRouter('hugging-face')).toBe('UNKNOWN');
  });

  it('RF-4.1-01: tick-catalog.json keyed by "hf" resolves "hugging-face", "Hugging-Face", "hugging_face", and "hf-inference" without CHƯA-QUÉT', async () => {
    const stateDir = path.join(tmpDir, 'state');
    fs.mkdirSync(stateDir, { recursive: true });
    const nowIso = '2026-12-04T20:00:00.000Z';
    const nowMs = Date.parse(nowIso);
    const liveModel = 'meta-llama/Llama-3.3-70B-Instruct';

    const nineDb = createTempNineRouterDb(tmpDir, [
      {
        id: 'c1',
        name: 'Synthetic-Agent',
        models: [
          `hugging-face/${liveModel}`,
          `hf-inference/${liveModel}`,
          `huggingface-inference/${liveModel}`,
        ],
      },
    ]);
    const omniDb = createTempOmniRouteDb(tmpDir, []);
    setConfiguredRouterDbPaths({ '9router': nineDb, omniroute: omniDb });

    fs.writeFileSync(
      path.join(stateDir, 'tick-catalog.json'),
      JSON.stringify(
        {
          version: 1,
          updatedAt: nowIso,
          providers: {
            hf: {
              prefix: 'hf',
              router: '9router',
              contentHash: 'abcd1234abcd1234',
              hash: 'abcd1234abcd1234',
              ids: [liveModel],
              absenceCounts: {},
              consecutiveFailures: 0,
              backoffUntilMs: 0,
              lastStatus: 200,
              lastLabel: 'OK',
              updatedAt: nowIso,
            },
          },
        },
        null,
        2
      ),
      'utf8'
    );

    const mockFetch = vi.fn(async (input: Parameters<typeof fetch>[0]) => {
      const url = String(input);
      if (url.includes('openrouter.ai/api/v1/models')) {
        return new Response(JSON.stringify({ data: [] }), { status: 200 });
      }
      if (url.includes('models.dev/api.json')) {
        return new Response(
          JSON.stringify({
            huggingface: { models: { [liveModel]: { cost: { input: 0, output: 0 } } } },
          }),
          { status: 200 }
        );
      }
      return new Response('<html></html>', { status: 200 });
    });

    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    let verifySummary: Awaited<ReturnType<typeof runVerifyCommand>>;
    try {
      verifySummary = await runVerifyCommand({
        stateDir,
        fetchFn: mockFetch as unknown as typeof fetch,
      });

      const configPath = path.join(tmpDir, 'routersync.yaml');
      fs.writeFileSync(
        configPath,
        [
          'version: 1',
          'routers:',
          '  - id: nine',
          '    adapter: 9router',
          '    isolated: true',
          '    db:',
          `      path: "${nineDb.replace(/\\/g, '/')}"`,
          'policy:',
          '  mode: manual',
          '',
        ].join('\n'),
        'utf8'
      );

      await runTickCommand({
        configPath,
        stateDir,
        homeDir: path.join(tmpDir, 'isolated-home'),
        mode: 'propose',
        nowMs,
        fetchFn: mockFetch as unknown as typeof fetch,
        harnessTargets: [
          {
            harnessId: 'hermes',
            configPath: path.join(tmpDir, 'hermes-config.yaml'),
            defaultModels: [],
            providers: [
              { providerId: 'hugging-face', models: [liveModel], keyPresent: true },
              { providerId: 'Hugging-Face', models: [liveModel], keyPresent: true },
              { providerId: 'hugging_face', models: [liveModel], keyPresent: true },
            ],
          },
        ],
      });
    } finally {
      logSpy.mockRestore();
    }

    for (const step of [
      `hugging-face/${liveModel}`,
      `hf-inference/${liveModel}`,
      `huggingface-inference/${liveModel}`,
    ]) {
      const rec = verifySummary.records.find((r) => r.fullStep === step);
      expect(rec, `missing verify record for ${step}`).toBeDefined();
      expect(rec?.label, `${step} must not be CHƯA-QUÉT`).not.toBe('CHƯA-QUÉT');
      expect(rec?.l1.exists).toBe(true);
    }

    const verifyStatusDisk = JSON.parse(
      fs.readFileSync(path.join(stateDir, 'verify-status.json'), 'utf8')
    ) as { records: Array<{ fullStep: string; label: string; l1: { exists: boolean } }> };

    for (const variant of ['hugging-face', 'Hugging-Face', 'hugging_face']) {
      const rec = verifyStatusDisk.records.find((r) => r.fullStep === `${variant}/${liveModel}`);
      expect(rec, `tick verify-status record for ${variant}/${liveModel}`).toBeDefined();
      expect(rec?.label, `${variant} must not be CHƯA-QUÉT in tick`).not.toBe('CHƯA-QUÉT');
      expect(rec?.l1.exists).toBe(true);
    }
  });

  it('RF-4.1-02: reverse lookup when catalog stores "huggingface" and harness/combo uses "hf" or "hugging-face" (preserving raw harness providerId)', async () => {
    const stateDir = path.join(tmpDir, 'state-rev');
    fs.mkdirSync(stateDir, { recursive: true });
    const nowIso = '2026-12-04T20:15:00.000Z';
    const nowMs = Date.parse(nowIso);
    const liveModel = 'Qwen/Qwen3-32B';
    const retiredModel = 'Qwen/Qwen1.5-7B-Retired';

    const nineDb = createTempNineRouterDb(tmpDir, [
      { id: 'c1', name: 'Synthetic-Dev', models: [`hf/${liveModel}`] },
    ]);
    const omniDb = createTempOmniRouteDb(tmpDir, []);
    setConfiguredRouterDbPaths({ '9router': nineDb, omniroute: omniDb });

    fs.writeFileSync(
      path.join(stateDir, 'tick-catalog.json'),
      JSON.stringify(
        {
          version: 1,
          updatedAt: nowIso,
          providers: {
            huggingface: {
              prefix: 'huggingface',
              router: 'omniroute',
              contentHash: 'ef012345ef012345',
              hash: 'ef012345ef012345',
              ids: [liveModel],
              absenceCounts: { [retiredModel]: 3 },
              firstAbsentAt: { [retiredModel]: '2026-12-01T00:00:00.000Z' },
              consecutiveFailures: 0,
              backoffUntilMs: 0,
              lastStatus: 200,
              lastLabel: 'OK',
              updatedAt: nowIso,
            },
          },
        },
        null,
        2
      ),
      'utf8'
    );

    fs.writeFileSync(
      path.join(stateDir, 'research-evidence.json'),
      JSON.stringify(
        {
          version: 1,
          updatedAt: nowIso,
          records: [
            {
              recordId: 'ev-sec-1',
              id: `hugging-face/${retiredModel}`,
              provider: 'huggingface',
              modelId: retiredModel,
              verdict: 'deprecated',
              sourceTier: 'secondary',
              domainVerified: false,
              url: 'https://example.org/model-retirement-note',
              summary: 'Secondary note',
              submittedAt: '2026-12-04T00:00:00.000Z',
            },
          ],
        },
        null,
        2
      ),
      'utf8'
    );

    const hermesCfgPath = path.join(tmpDir, 'hermes-hf.yaml');
    fs.writeFileSync(
      hermesCfgPath,
      [
        'model:',
        '  provider: hugging-face',
        `  default: hugging-face/${liveModel}`,
        'providers:',
        '  hugging-face:',
        '    api_key: test-synthetic-token-placeholder',
        '    models:',
        `      - ${retiredModel}`,
        '',
      ].join('\n'),
      'utf8'
    );

    const adapter = getHarnessWriteAdapter('hermes');
    expect(adapter).toBeDefined();
    const harnessPlan = await adapter!.plan({
      configPath: hermesCfgPath,
      homeDir: tmpDir,
      processRunner: () => '',
      catalog: {
        huggingface: {
          liveModels: [liveModel],
          deprecatedModels: [retiredModel],
        },
      },
    });
    expect(harnessPlan.targetProviders).toContain('hugging-face');
    expect(harnessPlan.removals).toEqual([
      { provider: 'hugging-face', model: retiredModel, reason: 'deprecated-upstream' },
    ]);
    expect(harnessPlan.additions).toEqual([{ provider: 'hugging-face', model: liveModel }]);

    const configPath = path.join(tmpDir, 'routersync-rev.yaml');
    fs.writeFileSync(
      configPath,
      [
        'version: 1',
        'routers:',
        '  - id: nine',
        '    adapter: 9router',
        '    isolated: true',
        '    db:',
        `      path: "${nineDb.replace(/\\/g, '/')}"`,
        'policy:',
        '  mode: manual',
        '',
      ].join('\n'),
      'utf8'
    );

    const mockFetch = vi.fn(async (input: Parameters<typeof fetch>[0]) => {
      const url = String(input);
      if (url.includes('openrouter.ai/api/v1/models')) {
        return new Response(JSON.stringify({ data: [] }), { status: 200 });
      }
      if (url.includes('models.dev/api.json')) {
        return new Response(JSON.stringify({}), { status: 200 });
      }
      return new Response('<html></html>', { status: 200 });
    });

    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await runTickCommand({
        configPath,
        stateDir,
        homeDir: path.join(tmpDir, 'isolated-home'),
        mode: 'propose',
        nowMs,
        fetchFn: mockFetch as unknown as typeof fetch,
        harnessTargets: [
          {
            harnessId: 'hermes',
            configPath: hermesCfgPath,
            defaultModels: [],
            providers: [
              { providerId: 'hugging-face', models: [liveModel, retiredModel], keyPresent: true },
            ],
          },
        ],
      });
    } finally {
      logSpy.mockRestore();
    }

    const tickPlan = JSON.parse(
      fs.readFileSync(path.join(stateDir, 'plans', 'tick-plan.json'), 'utf8')
    ) as {
      blockedRemovals: Array<{ provider: string; modelId: string; blockedReason: string }>;
    };

    const falseUnverifiable = tickPlan.blockedRemovals.filter(
      (b) => b.provider === 'hugging-face' && b.blockedReason === 'UNVERIFIABLE_NOT_ABSENT'
    );
    expect(falseUnverifiable).toEqual([]);
  });
});

describe('C75 §4.2 — Canonical Combo Content Hash, Direct-Write Drift Detection & TTY Confirmation', () => {
  let tmpDir: string;
  let syncStateDir: string;
  let prevSyncStateEnv: string | undefined;
  let prevLowRes: string | undefined;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rs-c75-s42-'));
    syncStateDir = path.join(tmpDir, 'sync-state');
    prevSyncStateEnv = process.env['ROUTERSYNC_SYNC_STATE_DIR'];
    prevLowRes = process.env['ROUTERSYNC_LOW_RESOURCE'];
    process.env['ROUTERSYNC_SYNC_STATE_DIR'] = syncStateDir;
    process.env['ROUTERSYNC_LOW_RESOURCE'] = '0';
    _resetLowResourceCache();
  });

  afterEach(() => {
    if (prevSyncStateEnv === undefined) delete process.env['ROUTERSYNC_SYNC_STATE_DIR'];
    else process.env['ROUTERSYNC_SYNC_STATE_DIR'] = prevSyncStateEnv;
    if (prevLowRes === undefined) delete process.env['ROUTERSYNC_LOW_RESOURCE'];
    else process.env['ROUTERSYNC_LOW_RESOURCE'] = prevLowRes;
    _resetLowResourceCache();
    clearConfiguredRouterDbPaths();
    vi.restoreAllMocks();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('(d) TTY confirmation word accepts both "chạy" and "chay", folds "đ" -> "d", and blocks non-TTY/env', async () => {
    expect(normalizeConfirmWord('  Chạy  ')).toBe('chay');
    expect(normalizeConfirmWord('chay')).toBe('chay');
    expect(normalizeConfirmWord('Đồng ý')).toBe('dong y');
    expect(confirmWordMatches('chạy', 'chay')).toBe(true);
    expect(confirmWordMatches('CHẠY', 'chạy')).toBe(true);
    expect(confirmWordMatches('chay', 'chạy')).toBe(true);
    expect(confirmWordMatches('huy', 'chay')).toBe(false);

    const prevTty = process.stdin.isTTY;
    const prevEnv = process.env['ROUTERSYNC_SYNC_CONFIRM'];
    Object.defineProperty(process.stdin, 'isTTY', { value: false, configurable: true });
    process.env['ROUTERSYNC_SYNC_CONFIRM'] = 'chạy';
    try {
      await expect(confirm('chay', 'prompt')).rejects.toThrow(/auto-fill/);
      delete process.env['ROUTERSYNC_SYNC_CONFIRM'];
      await expect(confirm('chay', 'prompt')).rejects.toThrow(/not a TTY/);
    } finally {
      Object.defineProperty(process.stdin, 'isTTY', { value: prevTty, configurable: true });
      if (prevEnv === undefined) delete process.env['ROUTERSYNC_SYNC_CONFIRM'];
      else process.env['ROUTERSYNC_SYNC_CONFIRM'] = prevEnv;
    }
  });

  it('RF-4.2-01 (a): swapping 2 combo steps while preserving updatedAt/updated_at triggers DIRECT_WRITE_DETECTED with updatedAtUnchanged=true and orderDiffCount=2', () => {
    const fixedTs = '2026-12-04T18:00:00.000Z';
    const nineDb = createTempNineRouterDb(tmpDir, [
      {
        id: 'nine-1',
        name: '9Router-Agent',
        models: ['openai/gpt-5', 'gemini/gemini-2.5-pro', 'groq/llama-3.3-70b'],
        updatedAt: fixedTs,
      },
    ]);
    const omniDb = createTempOmniRouteDb(tmpDir, [
      {
        id: 'omni-1',
        name: 'OmniRoute-Agent',
        models: ['openrouter/qwen/qwen3-coder:free', 'nvidia/nemotron-70b'],
        updatedAt: fixedTs,
      },
    ]);
    setConfiguredRouterDbPaths({ '9router': nineDb, omniroute: omniDb });

    recordLastAppliedFromRouters(['9router', 'omniroute']);

    const beforeDrift = detectDirectWriteDrift({
      syncStateDir,
      dbPaths: { '9router': nineDb, omniroute: omniDb },
    });
    expect(beforeDrift.baselinePresent).toBe(true);
    expect(beforeDrift.drifted).toBe(false);
    expect(beforeDrift.findings).toEqual([]);

    // Simulate Batch #3 external out-of-band SQLite write (outside RouterSync): swap step 0 and step 1 WITHOUT changing updatedAt / updated_at
    const rawNine = new Database(nineDb);
    rawNine
      .prepare('UPDATE combos SET models = ? WHERE id = ?')
      .run(
        JSON.stringify(['gemini/gemini-2.5-pro', 'openai/gpt-5', 'groq/llama-3.3-70b']),
        'nine-1'
      );
    rawNine.close();

    const rawOmni = new Database(omniDb);
    rawOmni
      .prepare('UPDATE combos SET data = ? WHERE id = ?')
      .run(
        JSON.stringify({
          name: 'OmniRoute-Agent',
          models: [
            { model: 'nvidia/nemotron-70b', weight: 1 },
            { model: 'openrouter/qwen/qwen3-coder:free', weight: 1 },
          ],
        }),
        'omni-1'
      );
    rawOmni.close();

    const afterDrift = detectDirectWriteDrift({
      syncStateDir,
      dbPaths: { '9router': nineDb, omniroute: omniDb },
    });
    expect(afterDrift.baselinePresent).toBe(true);
    expect(afterDrift.drifted).toBe(true);
    expect(afterDrift.findings).toHaveLength(2);

    for (const item of afterDrift.findings) {
      expect(item.code).toBe('DIRECT_WRITE_DETECTED');
      expect(item.updatedAtUnchanged).toBe(true);
      expect(item.orderDiffCount).toBe(2);
      expect(item.expectedHash).toMatch(/^[0-9a-f]{64}$/);
      expect(item.actualHash).toMatch(/^[0-9a-f]{64}$/);
      expect(item.expectedHash).not.toBe(item.actualHash);
    }
  });

  it('RF-4.2-02 (b): JSON whitespace differences and timestamp metadata fields produce identical hashes and zero false positives', () => {
    const fixedTs = '2026-12-04T18:30:00.000Z';
    const steps = ['openai/gpt-5', 'gemini/gemini-2.5-pro'];

    const hCompact = computeComboContentHash({
      router: '9router',
      name: '  main  ',
      models: '["openai/gpt-5","gemini/gemini-2.5-pro"]',
      updatedAt: '2026-01-01T00:00:00.000Z',
      createdAt: '2025-01-01T00:00:00.000Z',
    });
    const hPretty = computeComboContentHash({
      router: '9router',
      name: 'main',
      models: '[\n  "openai/gpt-5" ,\n  "gemini/gemini-2.5-pro"\n]',
      updatedAt: '2026-12-05T00:00:00.000Z',
      updated_at: '2026-12-05T00:00:00.000Z',
    });
    expect(hCompact).toBe(hPretty);

    const hSwapped = computeComboContentHash({
      router: '9router',
      name: 'main',
      models: ['gemini/gemini-2.5-pro', 'openai/gpt-5'],
    });
    expect(hSwapped).not.toBe(hCompact);

    const d1 = computeRouterCombosDigest([
      { router: 'omniroute', name: 'B', models: steps },
      { router: '9router', name: 'A', models: steps },
    ]);
    const d2 = computeRouterCombosDigest([
      { router: '9router', name: 'A', models: steps },
      { router: 'omniroute', name: 'B', models: steps },
    ]);
    expect(d1).toBe(d2);

    const nineDb = createTempNineRouterDb(tmpDir, [
      { id: 'c1', name: 'MainCombo', models: steps, updatedAt: fixedTs },
    ]);
    const omniDb = createTempOmniRouteDb(tmpDir, [
      { id: 'c2', name: 'OmniCombo', models: steps, updatedAt: fixedTs },
    ]);
    setConfiguredRouterDbPaths({ '9router': nineDb, omniroute: omniDb });

    recordLastAppliedFromRouters(['9router', 'omniroute']);

    const rawNine = new Database(nineDb);
    rawNine
      .prepare('UPDATE combos SET models = ?, updatedAt = ? WHERE id = ?')
      .run('[\n  "openai/gpt-5",\n  "gemini/gemini-2.5-pro"\n]', '2026-12-04T19:00:00.000Z', 'c1');
    rawNine.close();

    const rawOmni = new Database(omniDb);
    rawOmni
      .prepare('UPDATE combos SET data = ? WHERE id = ?')
      .run(
        '{\n  "updated_at": "ignored",\n  "models": [\n    { "weight": 1, "updatedAt": "ignored", "model": "openai/gpt-5" },\n    { "model": "gemini/gemini-2.5-pro", "created_at": "ignored" }\n  ],\n  "name": "OmniCombo"\n}',
        'c2'
      );
    rawOmni.close();

    const res = detectDirectWriteDrift({
      syncStateDir,
      dbPaths: { '9router': nineDb, omniroute: omniDb },
    });
    expect(res.drifted).toBe(false);
    expect(res.findings).toEqual([]);
  });

  it('RF-4.2-03 (c): backward compatibility with legacy last-applied.json lacking comboContentHashes without mutating disk file', () => {
    const fixedTs = '2026-12-04T18:00:00.000Z';
    const nineDb = createTempNineRouterDb(tmpDir, [
      {
        id: 'c1',
        name: 'main',
        models: ['openai/gpt-5', 'groq/llama-3.3-70b'],
        updatedAt: fixedTs,
      },
    ]);
    setConfiguredRouterDbPaths({ '9router': nineDb });

    fs.mkdirSync(syncStateDir, { recursive: true });
    const legacyPath = path.join(syncStateDir, 'last-applied.json');
    const legacyContent = `${JSON.stringify(
      {
        router: 'all',
        combos: {
          '9router/main': '["openai/gpt-5","groq/llama-3.3-70b"]',
        },
      },
      null,
      2
    )}\n`;
    fs.writeFileSync(legacyPath, legacyContent, 'utf8');

    const cleanCheck = detectDirectWriteDrift({
      syncStateDir,
      dbPaths: { '9router': nineDb },
    });
    expect(cleanCheck.baselinePresent).toBe(true);
    expect(cleanCheck.drifted).toBe(false);

    const rawNine = new Database(nineDb);
    rawNine
      .prepare('UPDATE combos SET models = ? WHERE id = ?')
      .run('["groq/llama-3.3-70b","openai/gpt-5"]', 'c1');
    rawNine.close();

    const driftedCheck = detectDirectWriteDrift({
      syncStateDir,
      dbPaths: { '9router': nineDb },
    });
    expect(driftedCheck.baselinePresent).toBe(true);
    expect(driftedCheck.drifted).toBe(true);
    expect(driftedCheck.findings).toHaveLength(1);
    expect(driftedCheck.findings[0]).toMatchObject({
      code: 'DIRECT_WRITE_DETECTED',
      router: '9router',
      comboName: 'main',
      updatedAtUnchanged: true,
      orderDiffCount: 2,
    });

    expect(fs.readFileSync(legacyPath, 'utf8')).toBe(legacyContent);
  });

  it.each(['match', 'different plan', 'absent', 'other combo', 'superseded', 'rolled back', 'unverified', 'invalid ledger'])(
    'interrupted insert: %s', async scenario => {
      const combo = '9Router-Agent';
      const target = 'router:9router/' + combo;
      const models = ['openrouter/test/a:free', 'openrouter/test/b:free'];
      const appliedAt = '2026-12-22T14:23:30.513Z';
      const db = createTempNineRouterDb(tmpDir, [{ id: 'c1', name: combo, models, updatedAt: appliedAt }]);
      setConfiguredRouterDbPaths({ '9router': db, omniroute: createTempOmniRouteDb(tmpDir, []) });
      const configPath = path.join(tmpDir, 'test.yaml');
      fs.writeFileSync(configPath, JSON.stringify({
        version: 1, routers: [{ id: 'nine', adapter: '9router', isolated: true, db: { path: db } }],
        policy: { mode: 'manual' },
      }));
      const stateDir = path.join(tmpDir, 'state');
      fs.mkdirSync(stateDir);
      fs.mkdirSync(syncStateDir);
      const baseline = path.join(syncStateDir, 'last-applied.json');
      const history = path.join(stateDir, 'apply-history.json');
      const original = JSON.stringify({ version: 2, router: 'all', combos: {
        ['9router/' + combo]: JSON.stringify(models.slice(0, 1)), '9router/untouched': '["keep"]',
      } });
      fs.writeFileSync(baseline, original);
      const planHash = computeAddPlanHashFromBody({ combo, models });
      const receipt = {
        target: scenario === 'other combo' ? 'router:9router/Dev' : target,
        planHash: scenario === 'different plan' ? planHash.slice(0, 60) + 'ffff' : planHash,
        appliedAt, appliedAtLevel: 'auto-safe', authorizedVia: 'standing-consent', success: false,
        readBackVerified: false, readBackLevel: 'db-only', rolledBack: scenario === 'rolled back',
        snapshotOrBackupRef: 'fixture', build: 'test', operation: 'tick-auto-safe', source: 'routersync-tick',
        sourceOrigin: scenario === 'unverified' ? 'unverified' : 'verified',
      } as const;
      const fixture = { allowSyntheticFixture: true };
      if (scenario !== 'absent') appendApplyReceipt(stateDir, receipt, fixture);
      if (scenario === 'superseded') appendApplyReceipt(stateDir, {
        ...receipt, success: true, readBackVerified: true,
      }, fixture); // Same timestamp, later ledger position.
      if (scenario === 'invalid ledger') fs.writeFileSync(history, '{}');
      const historyBytes = () => fs.existsSync(history) ? fs.readFileSync(history, 'utf8') : null;
      const before = historyBytes();
      const dbBefore = fs.readFileSync(db);
      vi.spyOn(console, 'log').mockImplementation(() => {});
      const tick = (offset: number) => runTickCommand({
        configPath, stateDir, homeDir: path.join(tmpDir, 'home'), mode: 'propose',
        nowMs: Date.parse(appliedAt) + offset, fetchFn: async () => new Response('{}'),
      });
      await tick(600000);
      const recovered = scenario === 'match';
      const plan = JSON.parse(fs.readFileSync(path.join(stateDir, 'plans', 'tick-plan.json'), 'utf8'));
      expect(plan.directWriteDrift.drifted).toBe(!recovered);
      expect(plan.directWriteDrift.findings).toHaveLength(recovered ? 0 : 1);
      const after = fs.readFileSync(baseline, 'utf8');
      if (recovered) {
        expect(JSON.parse(after).combos).toEqual({ ['9router/' + combo]: JSON.stringify(models), '9router/untouched': '["keep"]' });
        await tick(1200000);
        expect(fs.readFileSync(baseline, 'utf8')).toBe(after);
      } else expect(after).toBe(original);
      const log = fs.readFileSync(path.join(stateDir, 'tick.log'), 'utf8');
      expect(log.includes('DIRECT_WRITE_DETECTED')).toBe(!recovered);
      expect(log.split('[APPLY-INTERRUPTED-RECOVERED]').length - 1).toBe(recovered ? 1 : 0);
      expect(historyBytes()).toBe(before);
      expect(fs.readFileSync(db).equals(dbBefore)).toBe(true);
    }
  );

  it('RF-4.2-04: preserves AT-157 zero-write invariant on status/sync-status/diff and surfaces DIRECT_WRITE_DETECTED across status, diff, and tick', async () => {
    const fixedTs = '2026-12-04T18:00:00.000Z';
    const nineDb = createTempNineRouterDb(tmpDir, [
      {
        id: 'c1',
        name: '9Router-Agent',
        models: ['openai/gpt-5', 'gemini/gemini-2.5-pro'],
        updatedAt: fixedTs,
      },
    ]);
    const omniDb = createTempOmniRouteDb(tmpDir, []);
    setConfiguredRouterDbPaths({ '9router': nineDb, omniroute: omniDb });

    const configPath = path.join(tmpDir, 'routersync-s42.yaml');
    fs.writeFileSync(
      configPath,
      [
        'version: 1',
        'routers:',
        '  - id: nine',
        '    adapter: 9router',
        '    isolated: true',
        '    db:',
        `      path: "${nineDb.replace(/\\/g, '/')}"`,
        'policy:',
        '  mode: manual',
        '',
      ].join('\n'),
      'utf8'
    );

    const missingControlDir = path.join(tmpDir, 'nonexistent-control-dir');
    const missingCatalogDir = path.join(tmpDir, 'nonexistent-catalog-dir');
    const statusLogs1: string[] = [];
    const logSpy1 = vi.spyOn(console, 'log').mockImplementation((...args) => {
      statusLogs1.push(args.map(String).join(' '));
    });
    try {
      await runStatusCommand({ configPath, stateDir: missingControlDir, json: true });
      await runDiffCommand({ catalogDir: missingCatalogDir });
    } finally {
      logSpy1.mockRestore();
    }
    expect(fs.existsSync(missingControlDir)).toBe(false);
    expect(fs.existsSync(syncStateDir)).toBe(false);
    const parsedNoBaseline = JSON.parse(statusLogs1[0]!) as {
      directWriteDrift?: { baselinePresent: boolean; drifted: boolean; findings: unknown[] };
    };
    expect(parsedNoBaseline.directWriteDrift).toEqual({
      baselinePresent: false,
      drifted: false,
      findings: [],
    });

    fs.mkdirSync(syncStateDir, { recursive: true });
    fs.writeFileSync(
      path.join(syncStateDir, 'last-applied.json'),
      JSON.stringify(
        {
          version: 2,
          router: 'all',
          combos: {
            '9router/9Router-Agent': JSON.stringify(['openai/gpt-5', 'gemini/gemini-2.5-pro']),
          },
          comboUpdatedAt: {
            '9router/9Router-Agent': fixedTs,
          },
        },
        null,
        2
      ),
      'utf8'
    );

    const rawNine = new Database(nineDb);
    rawNine
      .prepare('UPDATE combos SET models = ? WHERE id = ?')
      .run(JSON.stringify(['gemini/gemini-2.5-pro', 'openai/gpt-5']), 'c1');
    rawNine.close();

    const statusLogs2: string[] = [];
    const syncStatusLogs: string[] = [];
    const diffLogs: string[] = [];
    const spyStatus = vi.spyOn(console, 'log').mockImplementation((...args) => {
      statusLogs2.push(args.map(String).join(' '));
    });
    try {
      await runStatusCommand({ configPath, stateDir: missingControlDir, json: true });
    } finally {
      spyStatus.mockRestore();
    }
    expect(fs.existsSync(missingControlDir)).toBe(false);
    const parsedDriftedStatus = JSON.parse(statusLogs2[0]!) as {
      directWriteDrift: {
        baselinePresent: boolean;
        drifted: boolean;
        findings: Array<{ code: string; comboName: string; updatedAtUnchanged: boolean; orderDiffCount: number }>;
      };
    };
    expect(parsedDriftedStatus.directWriteDrift.drifted).toBe(true);
    expect(parsedDriftedStatus.directWriteDrift.findings[0]).toMatchObject({
      code: 'DIRECT_WRITE_DETECTED',
      comboName: '9Router-Agent',
      updatedAtUnchanged: true,
      orderDiffCount: 2,
    });

    const spySyncStatus = vi.spyOn(console, 'log').mockImplementation((...args) => {
      syncStatusLogs.push(args.map(String).join(' '));
    });
    try {
      await runSyncStatusCommand({ configPath, json: true });
    } finally {
      spySyncStatus.mockRestore();
    }
    expect(syncStatusLogs.join('\n')).toContain('DIRECT_WRITE_DETECTED');

    const spyDiff = vi.spyOn(console, 'log').mockImplementation((...args) => {
      diffLogs.push(args.map(String).join(' '));
    });
    try {
      await runDiffCommand({ catalogDir: missingCatalogDir });
    } finally {
      spyDiff.mockRestore();
    }
    expect(diffLogs.join('\n')).toContain('DIRECT-WRITE-CHECK');
    expect(diffLogs.join('\n')).toContain('DIRECT_WRITE_DETECTED');

    const tickStateDir = path.join(tmpDir, 'tick-state');
    fs.mkdirSync(tickStateDir, { recursive: true });
    const mockFetch = vi.fn(async (input: Parameters<typeof fetch>[0]) => {
      const url = String(input);
      if (url.includes('openrouter.ai/api/v1/models')) {
        return new Response(JSON.stringify({ data: [] }), { status: 200 });
      }
      if (url.includes('models.dev/api.json')) {
        return new Response(JSON.stringify({}), { status: 200 });
      }
      return new Response('<html></html>', { status: 200 });
    });

    const spyTick = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await runTickCommand({
        configPath,
        stateDir: tickStateDir,
        homeDir: path.join(tmpDir, 'isolated-home'),
        mode: 'propose',
        nowMs: Date.parse('2026-12-04T20:30:00.000Z'),
        fetchFn: mockFetch as unknown as typeof fetch,
      });
    } finally {
      spyTick.mockRestore();
    }

    const tickLog = fs.readFileSync(path.join(tickStateDir, 'tick.log'), 'utf8');
    expect(tickLog).toContain('DIRECT_WRITE_DETECTED');

    const tickPlan = JSON.parse(
      fs.readFileSync(path.join(tickStateDir, 'plans', 'tick-plan.json'), 'utf8')
    ) as { directWriteDrift?: { drifted: boolean; findings: unknown[] } };
    expect(tickPlan.directWriteDrift?.drifted).toBe(true);
    expect(tickPlan.directWriteDrift?.findings).toHaveLength(1);

    const inbox = JSON.parse(
      fs.readFileSync(path.join(tickStateDir, 'inbox.json'), 'utf8')
    ) as { items: Array<{ label?: string; title: string }> };
    expect(
      inbox.items.some(
        (i) => i.label === 'DIRECT_WRITE_DETECTED' || i.title.includes('DIRECT_WRITE_DETECTED')
      )
    ).toBe(true);

    const verifyDb = openBetterSqlite3(nineDb, { readOnly: true });
    const rowAfterTick = verifyDb.prepare('SELECT models FROM combos WHERE id = ?').get('c1') as {
      models: string;
    };
    verifyDb.close();
    expect(JSON.parse(rowAfterTick.models)).toEqual(['gemini/gemini-2.5-pro', 'openai/gpt-5']);
  });

  it('RF-4.1-03: static hygiene check — C75 ADR, new modules, and tests contain zero personal paths or C64 forbidden tokens', () => {
    const filesToCheck = [
      'docs/adr/ADR-C75-DIRECT-WRITE-CONTENT-HASH.md',
      'packages/core/src/domain/provider-aliases.ts',
      'packages/core/test/c75-provider-aliases.test.ts',
      'packages/cli/src/sync/combo-content-hash.ts',
      'packages/cli/test/c75-provider-alias-and-content-hash.test.ts',
    ];
    const forbiddenC64 = [
      ['VERI', 'FIED'].join(''),
      ['xo', 'ng'].join(''),
      ['sẵn', ' sàng'].join(''),
      ['100', '%'].join(''),
      ['xanh', ' toàn bộ'].join(''),
    ];
    for (const rel of filesToCheck) {
      const abs = path.join(REPO_ROOT, rel);
      expect(fs.existsSync(abs), `${rel} must exist`).toBe(true);
      const content = fs.readFileSync(abs, 'utf8');
      for (const token of forbiddenC64) {
        expect(content.includes(token), `${rel} must not contain C64 forbidden token`).toBe(false);
      }
      expect(content).not.toMatch(/[A-Za-z]:[\\/]+Users[\\/]+/i);
    }
  });
});
