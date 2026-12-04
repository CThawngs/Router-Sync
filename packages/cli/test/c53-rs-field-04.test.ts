/**
 * packages/cli/test/c53-rs-field-04.test.ts
 *
 * Ticket RS-FIELD-04 (C53):
 *  - Bidirectional leading `^models/` namespace normalization across:
 *    1) `resolveCatalogPresence` & `runTickCommand` (`propose` / non-observe absence counting,
 *       unchanged-catalog shortcut, `prevSet`/`added` transitions, and `REMOVE_MODEL` proposals)
 *    2) `runFieldReportCommand` (`models.json` present/absent & transition counts)
 *    3) `detectFieldAnomalies` (`COMBO_MODEL_MISSING_FROM_CATALOGS` & `PROVIDER_ROUTER_LIST_MISMATCH`)
 *  - Exact parity with `step-exists.ts:24-28`: strips ONLY leading `^models/` notation;
 *    NEVER strips `:free`, `-free`, `-preview`, date suffixes, or provider prefixes.
 *  - 100% synthetic identifiers in `os.tmpdir()` with zero network calls.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  NINE_ROUTER_EXPECTED_APP_VERSION,
  appendApplyReceipt,
  openBetterSqlite3,
  readApplyHistory,
  upsertStandingConsentTarget,
} from '@routersync/core';
import { runFieldReportCommand } from '../src/commands/field-report.js';
import { detectFieldAnomalies } from '../src/commands/field-report-anomalies.js';
import {
  resolveCatalogPresence,
  runTickCommand,
  type ProviderCatalogEntry,
} from '../src/commands/tick.js';

function makeCatalogEntry(overrides: Partial<ProviderCatalogEntry>): ProviderCatalogEntry {
  return {
    prefix: 'synth-prov',
    router: 'omniroute',
    hash: 'synth-hash-001',
    ids: ['models/synth-live-a', 'models/synth-live-b'],
    absenceCounts: {},
    consecutiveFailures: 0,
    backoffUntilMs: 0,
    lastStatus: 200,
    lastLabel: 'OK',
    updatedAt: '2026-11-29T00:00:00.000Z',
    ...overrides,
  };
}

describe('C53 RS-FIELD-04: Leading ^models/ namespace normalization', () => {
  let tmpDir: string;
  const origEnv = { ...process.env };

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rs-c53-f04-'));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    process.env = { ...origEnv };
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('1. resolveCatalogPresence matches models/<id> <-> <id> in both directions without stripping :free or suffixes', () => {
    // Forward: catalog stores models/<id>, combo queries bare <id>
    for (const status of [200, 304, 429] as const) {
      const entry = makeCatalogEntry({ lastStatus: status });
      expect(resolveCatalogPresence(entry, 'synth-live-a')).toEqual({
        l1Exists: true,
        absenceCount: 0,
        scanFailed: false,
      });
      expect(resolveCatalogPresence(entry, 'models/synth-live-a')).toEqual({
        l1Exists: true,
        absenceCount: 0,
        scanFailed: false,
      });
    }

    // Reverse: catalog stores bare <id>, combo queries models/<id>
    for (const status of [200, 429] as const) {
      const bareEntry = makeCatalogEntry({
        ids: ['synth-live-a', 'synth-live-b'],
        lastStatus: status,
      });
      expect(resolveCatalogPresence(bareEntry, 'models/synth-live-a')).toEqual({
        l1Exists: true,
        absenceCount: 0,
        scanFailed: false,
      });
    }

    // Dead model remains absent
    const okEntry = makeCatalogEntry({ lastStatus: 200 });
    expect(resolveCatalogPresence(okEntry, 'synth-dead-z')).toEqual({
      l1Exists: false,
      absenceCount: 1,
      scanFailed: false,
    });

    // Variant suffixes (:free, -free, -preview, date) MUST NEVER be stripped
    expect(resolveCatalogPresence(okEntry, 'synth-live-a:free')).toEqual({
      l1Exists: false,
      absenceCount: 1,
      scanFailed: false,
    });
    expect(resolveCatalogPresence(okEntry, 'synth-live-a-free')).toEqual({
      l1Exists: false,
      absenceCount: 1,
      scanFailed: false,
    });
    expect(
      resolveCatalogPresence(
        makeCatalogEntry({ ids: ['models/synth-live-a:free'] }),
        'synth-live-a'
      )
    ).toEqual({
      l1Exists: false,
      absenceCount: 1,
      scanFailed: false,
    });

    // Grace-period recorded absence under models/<id> still reports l1Exists: false when queried as bare <id>
    const graceEntry = makeCatalogEntry({
      ids: ['models/synth-live-a', 'models/synth-dead-z'],
      absenceCounts: { 'models/synth-dead-z': 2 },
    });
    expect(resolveCatalogPresence(graceEntry, 'synth-dead-z')).toEqual({
      l1Exists: false,
      absenceCount: 2,
      scanFailed: false,
    });
  });

  it('2. runTickCommand (propose mode): keeps absenceCounts=0 and emits zero REMOVE_MODEL for live models/<id> <-> <id>, while dead models still increment absenceCounts', async () => {
    const stateDir = path.join(tmpDir, 'state');
    const emptyHome = path.join(tmpDir, 'isolated-home');
    fs.mkdirSync(stateDir, { recursive: true });
    fs.mkdirSync(emptyHome, { recursive: true });

    const baseMs = Date.parse('2026-11-28T00:00:00.000Z');
    const freshIso = new Date(baseMs + 48 * 3600 * 1000).toISOString();

    // Pre-seed fresh L2/L3 caches so tick makes zero external L2/L3 HTTP requests
    fs.writeFileSync(
      path.join(stateDir, 'l2-cache.json'),
      JSON.stringify({ version: 1, updatedAt: freshIso, models: {} }),
      'utf8'
    );
    fs.writeFileSync(
      path.join(stateDir, 'l3-cache.json'),
      JSON.stringify({ version: 1, updatedAt: freshIso, sourceHashes: {}, notices: [] }),
      'utf8'
    );

    // Declare synthetic providers + synthetic gateway without single-model GET for deterministic offline check
    const synthGwDir = path.join(tmpDir, 'synth-cwd');
    fs.mkdirSync(path.join(synthGwDir, 'registry'), { recursive: true });
    fs.writeFileSync(
      path.join(synthGwDir, 'registry', 'providers.yaml'),
      [
        'version: 1',
        'providers:',
        '  synth-prov: https://synth-prov.example.test/v1',
        '  synth-bare: https://synth-bare.example.test/v1',
        'alias: {}',
        'noKeyPublic: []',
        '',
      ].join('\n'),
      'utf8'
    );
    fs.writeFileSync(
      path.join(synthGwDir, 'registry', 'gateways.yaml'),
      [
        'gateways:',
        '  - id: synth-prov',
        '    name: Synthetic Models-Prefix Gateway',
        '    hasSingleModelGet: false',
        '    reason: synthetic test fixture',
        '',
      ].join('\n'),
      'utf8'
    );
    fs.writeFileSync(
      path.join(synthGwDir, 'registry', 'sources.yaml'),
      'sources: []\n',
      'utf8'
    );

    const nineDbPath = path.join(tmpDir, 'synth-9router.sqlite');
    const nineDb = openBetterSqlite3(nineDbPath, { restrictToDir: tmpDir });
    nineDb.exec(`
      CREATE TABLE providerConnections (provider TEXT, name TEXT, authType TEXT, isActive INTEGER, data TEXT);
      CREATE TABLE providerNodes (id TEXT, data TEXT);
      CREATE TABLE combos (id TEXT PRIMARY KEY, name TEXT, kind TEXT, models TEXT, createdAt TEXT, updatedAt TEXT);
      CREATE TABLE kv (scope TEXT, key TEXT, value TEXT);
      CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT);
    `);
    nineDb.close();

    const omniDbPath = path.join(tmpDir, 'synth-omni.sqlite');
    const omniDb = openBetterSqlite3(omniDbPath, { restrictToDir: tmpDir });
    omniDb.exec(`
      CREATE TABLE provider_connections (id TEXT PRIMARY KEY, provider TEXT, name TEXT, auth_type TEXT, is_active INTEGER, api_key TEXT, provider_specific_data TEXT);
      CREATE TABLE provider_nodes (id TEXT PRIMARY KEY, prefix TEXT, base_url TEXT);
      CREATE TABLE combos (id TEXT PRIMARY KEY, name TEXT UNIQUE, data TEXT, created_at TEXT, updated_at TEXT, sort_order INTEGER, system_message TEXT);
      CREATE TABLE key_value (namespace, key, value);
    `);

    omniDb
      .prepare(
        'INSERT INTO provider_connections (id, provider, name, auth_type, is_active, api_key, provider_specific_data) VALUES (?, ?, ?, ?, ?, ?, ?)'
      )
      .run(
        'conn-synth-prov',
        'synth-prov',
        'Synthetic Prefix Provider',
        'api_key',
        1,
        'synth-token-alpha',
        JSON.stringify({ prefix: 'synth-prov', baseUrl: 'https://synth-prov.example.test/v1' })
      );

    omniDb
      .prepare(
        'INSERT INTO provider_connections (id, provider, name, auth_type, is_active, api_key, provider_specific_data) VALUES (?, ?, ?, ?, ?, ?, ?)'
      )
      .run(
        'conn-synth-bare',
        'synth-bare',
        'Synthetic Bare Provider',
        'api_key',
        1,
        'synth-token-beta',
        JSON.stringify({ prefix: 'synth-bare', baseUrl: 'https://synth-bare.example.test/v1' })
      );

    const padSteps = Array.from({ length: 8 }, (_, idx) => `synth-prov/synth-pad-${idx + 1}`);
    const comboSteps = [
      'synth-prov/synth-live-a',
      'synth-prov/synth-live-b',
      'synth-prov/synth-dead-z',
      'synth-bare/models/synth-live-c',
      ...padSteps,
    ];

    omniDb
      .prepare(
        'INSERT INTO combos (id, name, data, created_at, updated_at, sort_order, system_message) VALUES (?, ?, ?, ?, ?, ?, ?)'
      )
      .run(
        'combo-rs04',
        'synth-combo-rs04',
        JSON.stringify({
          models: comboSteps.map((m) => ({ model: m })),
          strategy: 'priority',
        }),
        new Date(baseMs).toISOString(),
        new Date(baseMs).toISOString(),
        0,
        ''
      );
    omniDb.close();

    const configPath = path.join(tmpDir, 'routersync-rs04.yaml');
    fs.writeFileSync(
      configPath,
      [
        'version: 1',
        'routers:',
        '  - id: synth-omni',
        '    adapter: omniroute',
        '    baseUrl: "http://127.0.0.1:9/v1"',
        '    db:',
        `      path: "${omniDbPath.replace(/\\/g, '/')}"`,
        '    isolated: true',
        'policy:',
        '  mode: shadow',
        '  schedule:',
        '    sync: "every 15m"',
        '    health: "every 5m"',
        'combos:',
        '  - name: synth-combo-rs04',
        '    role: coding',
        '    routers: [synth-omni]',
        '    size: 12',
        '',
      ].join('\n'),
      'utf8'
    );

    process.env['ROUTERSYNC_STATE_DIR'] = stateDir;
    process.env['ROUTERSYNC_HOME'] = emptyHome;
    process.env['ROUTERSYNC_9ROUTER_DB'] = nineDbPath;
    process.env['ROUTERSYNC_OMNIROUTE_DB'] = omniDbPath;
    process.env['ROUTERSYNC_PROVIDERS_LOCAL'] = '';
    vi.spyOn(process, 'cwd').mockReturnValue(synthGwDir);

    let bareReturnsPrefixed = false;
    const livePrefixedModels = [
      'models/synth-live-a',
      'models/synth-live-b',
      ...Array.from({ length: 8 }, (_, idx) => `models/synth-pad-${idx + 1}`),
    ];

    const mockFetch: typeof globalThis.fetch = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('synth-prov.example.test')) {
        return new Response(
          JSON.stringify({ data: livePrefixedModels.map((id) => ({ id })) }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (url.includes('synth-bare.example.test')) {
        const bareModelId = bareReturnsPrefixed ? 'models/synth-live-c' : 'synth-live-c';
        return new Response(
          JSON.stringify({ data: [{ id: bareModelId }] }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      throw new Error(`Unexpected fetch URL in RS-FIELD-04 test: ${url}`);
    };

    // Run 3 propose ticks spanning 26 hours (>= 3 cycles and >= 24h)
    for (let cycle = 0; cycle < 3; cycle++) {
      await runTickCommand({
        configPath,
        stateDir,
        homeDir: emptyHome,
        mode: 'propose',
        nowMs: baseMs + cycle * 13 * 3600 * 1000,
        minScanIntervalMs: 0,
        fetchFn: mockFetch,
        env: process.env,
        json: true,
      });
    }

    const catalogAfter3 = JSON.parse(
      fs.readFileSync(path.join(stateDir, 'tick-catalog.json'), 'utf8')
    ) as {
      providers: Record<string, ProviderCatalogEntry>;
      absenceDetections?: Array<{ provider: string; modelId: string }>;
    };

    const synthProvEntry = catalogAfter3.providers['synth-prov']!;
    expect(synthProvEntry).toBeDefined();
    // Live models with models/ prefix MUST have 0 absenceCounts; ONLY synth-dead-z increments to 3
    expect(synthProvEntry.absenceCounts['synth-live-a']).toBeUndefined();
    expect(synthProvEntry.absenceCounts['models/synth-live-a']).toBeUndefined();
    expect(synthProvEntry.absenceCounts['synth-live-b']).toBeUndefined();
    expect(synthProvEntry.absenceCounts['synth-dead-z']).toBe(3);

    const synthBareEntry = catalogAfter3.providers['synth-bare']!;
    expect(synthBareEntry).toBeDefined();
    // Reverse direction: bare catalog + models/ combo step MUST have 0 absenceCounts
    expect(synthBareEntry.absenceCounts).toEqual({});

    // Check tick-plan.json & inbox.json: ZERO REMOVE_MODEL for live models, ONLY synth-dead-z eligible
    const tickPlan = JSON.parse(
      fs.readFileSync(path.join(stateDir, 'plans', 'tick-plan.json'), 'utf8')
    ) as {
      routerActions: Array<{ action: string; provider: string; modelId: string; fullStep: string }>;
    };
    const removedSteps = tickPlan.routerActions
      .filter((a) => a.action === 'REMOVE_MODEL')
      .map((a) => a.fullStep);
    expect(removedSteps).not.toContain('synth-prov/synth-live-a');
    expect(removedSteps).not.toContain('synth-prov/synth-live-b');
    expect(removedSteps).not.toContain('synth-bare/models/synth-live-c');
    expect(removedSteps).toEqual(['synth-prov/synth-dead-z']);

    const inbox = JSON.parse(fs.readFileSync(path.join(stateDir, 'inbox.json'), 'utf8')) as {
      items: Array<{ action?: string; provider?: string; modelId?: string }>;
    };
    const removeInboxIds = inbox.items
      .filter((item) => item.action === 'REMOVE_MODEL')
      .map((item) => `${item.provider}/${item.modelId}`);
    expect(removeInboxIds).not.toContain('synth-prov/synth-live-a');
    expect(removeInboxIds).not.toContain('synth-bare/models/synth-live-c');
    expect(removeInboxIds).toContain('synth-prov/synth-dead-z');

    // Cycle 4: synth-bare switches from bare 'synth-live-c' to 'models/synth-live-c' -> no spurious added/absent!
    bareReturnsPrefixed = true;
    const summary4 = await runTickCommand({
      configPath,
      stateDir,
      homeDir: emptyHome,
      mode: 'propose',
      nowMs: baseMs + 39 * 3600 * 1000,
      minScanIntervalMs: 0,
      fetchFn: mockFetch,
      env: process.env,
      json: true,
    });
    const bareSummary4 = summary4.providers.find((p) => p.prefix === 'synth-bare')!;
    expect(bareSummary4.added).toEqual([]);
    expect(bareSummary4.graceAbsent).toEqual([]);
    expect(bareSummary4.deadConfirmed).toEqual([]);
  });

  it('3. field-report & field-report-anomalies: matches models/<id> <-> <id> without stripping :free and suppresses false missing-catalog / list-mismatch anomalies', async () => {
    const stateDir = path.join(tmpDir, 'fr-state');
    const outDir = path.join(tmpDir, 'fr-out');
    fs.mkdirSync(path.join(stateDir, 'plans'), { recursive: true });

    const configPath = path.join(tmpDir, 'fr-routersync.yaml');
    fs.writeFileSync(
      configPath,
      [
        'version: 1',
        'routers:',
        '  - id: synth-omni',
        '    adapter: omniroute',
        '    baseUrl: "http://127.0.0.1:9/v1"',
        '    isolated: true',
        'policy:',
        '  mode: shadow',
        '  schedule:',
        '    sync: "every 15m"',
        '    health: "every 5m"',
        'combos:',
        '  - name: synth-combo-clean',
        '    role: coding',
        '    routers: [synth-omni]',
        '    size: 3',
        '  - name: synth-combo-mixed',
        '    role: coding',
        '    routers: [synth-omni]',
        '    size: 3',
        '',
      ].join('\n'),
      'utf8'
    );

    const makeTele = (startedAt: string, endedAt: string, toggleBareNotation: boolean) => ({
      startedAt,
      endedAt,
      durationMs: 120,
      resources: { rssBytes: 50_000_000, heapUsedBytes: 20_000_000, cpuUserMs: 10, cpuSystemMs: 5 },
      providers: [
        {
          providerId: 'synth-prov',
          router: 'omniroute',
          scanned: true,
          ok: true,
          status: 200,
          label: 'OK',
          errorCode: null,
          latencyMs: 40,
          unverifiable: false,
          scannedModels: toggleBareNotation
            ? ['synth-live-a', 'models/synth-live-b']
            : ['models/synth-live-a', 'models/synth-live-b'],
          routerModels: null,
        },
        {
          providerId: 'synth-bare',
          router: 'omniroute',
          scanned: true,
          ok: true,
          status: 200,
          label: 'OK',
          errorCode: null,
          latencyMs: 35,
          unverifiable: false,
          scannedModels: ['synth-live-c'],
          routerModels: ['models/synth-live-c'],
        },
      ],
      combos: [
        {
          router: 'synth-omni',
          name: 'synth-combo-clean',
          models: [
            'synth-prov/synth-live-a',
            'synth-prov/synth-live-b',
            'synth-bare/models/synth-live-c',
          ],
        },
        {
          router: 'synth-omni',
          name: 'synth-combo-mixed',
          models: [
            'synth-prov/synth-live-a',
            'synth-prov/synth-dead-z',
            'synth-prov/synth-live-a:free',
          ],
        },
      ],
      blockedRemovals: [],
    });

    const t1 = makeTele('2026-11-29T00:00:00.000Z', '2026-11-29T00:00:00.120Z', false);
    const t2 = makeTele('2026-11-29T00:15:00.000Z', '2026-11-29T00:15:00.120Z', true);

    fs.writeFileSync(
      path.join(stateDir, 'tick.log'),
      [
        `2026-11-29T00:00:00.000Z mode=observe requests=2 changed=2 unchanged=0 backoff=0 inbox_added=0 paid-requests=0 tokens=0 llm-calls=0 shrink_blocks={} research_queue=0 detection_latency_ms=na field_telemetry=${JSON.stringify(t1)}`,
        `2026-11-29T00:15:00.000Z mode=observe requests=2 changed=0 unchanged=2 backoff=0 inbox_added=0 paid-requests=0 tokens=0 llm-calls=0 shrink_blocks={} research_queue=0 detection_latency_ms=na field_telemetry=${JSON.stringify(t2)}`,
        '',
      ].join('\n'),
      'utf8'
    );

    await runFieldReportCommand({
      out: outDir,
      stateDir,
      config: configPath,
      nowMs: Date.parse('2026-11-29T00:20:00.000Z'),
      silent: true,
    });

    const modelsDoc = JSON.parse(fs.readFileSync(path.join(outDir, 'models.json'), 'utf8')) as {
      models: Array<{
        fullStep: string;
        presentCount: number;
        absentCount: number;
        transitions: number;
      }>;
    };
    const byStep = new Map(modelsDoc.models.map((m) => [m.fullStep, m]));

    expect(byStep.get('synth-prov/synth-live-a')).toMatchObject({
      presentCount: 2,
      absentCount: 0,
      transitions: 0,
    });
    expect(byStep.get('synth-prov/synth-live-b')).toMatchObject({
      presentCount: 2,
      absentCount: 0,
      transitions: 0,
    });
    expect(byStep.get('synth-bare/models/synth-live-c')).toMatchObject({
      presentCount: 2,
      absentCount: 0,
      transitions: 0,
    });
    expect(byStep.get('synth-prov/synth-dead-z')).toMatchObject({
      presentCount: 0,
      absentCount: 2,
    });
    // :free MUST NOT be stripped!
    expect(byStep.get('synth-prov/synth-live-a:free')).toMatchObject({
      presentCount: 0,
      absentCount: 2,
    });

    const anomaliesDoc = JSON.parse(
      fs.readFileSync(path.join(outDir, 'anomalies.json'), 'utf8')
    ) as {
      anomalies: Array<{
        code: string;
        subject: string;
        metrics: Record<string, unknown>;
      }>;
    };

    const missingAnoms = anomaliesDoc.anomalies.filter(
      (a) => a.code === 'COMBO_MODEL_MISSING_FROM_CATALOGS'
    );
    expect(missingAnoms.find((a) => a.subject === 'combo:synth-omni/synth-combo-clean')).toBeUndefined();

    const mixedMissing = missingAnoms.find(
      (a) => a.subject === 'combo:synth-omni/synth-combo-mixed'
    );
    expect(mixedMissing).toBeDefined();
    expect(mixedMissing!.metrics['missingModels']).toEqual([
      'synth-prov/synth-dead-z',
      'synth-prov/synth-live-a:free',
    ]);

    // synth-bare has scannedModels=['synth-live-c'] and routerModels=['models/synth-live-c'] -> 0 mismatch!
    const mismatches = anomaliesDoc.anomalies.filter(
      (a) => a.code === 'PROVIDER_ROUTER_LIST_MISMATCH'
    );
    expect(mismatches).toEqual([]);

    // Direct detectFieldAnomalies check when providerCatalogIds has models/ and routerModelIds is bare
    const directMismatches = detectFieldAnomalies({
      timeline: [
        {
          id: 'evt-0001',
          line: 1,
          kind: 'tick',
          startedAt: '2026-11-29T00:00:00.000Z',
          endedAt: '2026-11-29T00:00:00.100Z',
          durationMs: 100,
          mode: 'observe',
          outcome: 'ok',
          sourceFile: 'tick.log',
          metadata: {},
        },
      ],
      providers: [
        {
          providerId: 'synth-prov',
          scanCount: 1,
          okCount: 1,
          errorCount: 0,
          errorCodes: {},
          latencyMs: { min: 10, p50: 10, p95: 10, max: 10 },
          unverifiableCount: 0,
          unverifiableRate: 0,
          errorRate: 0,
        },
      ],
      models: [],
      combos: [],
      providerCatalogIds: {
        'synth-prov': {
          ids: ['models/synth-live-a', 'models/synth-upstream-extra'],
          verified: true,
          sourceFile: 'tick.log',
        },
      },
      routerModelIds: {
        'synth-prov': {
          ids: ['synth-live-a'],
          sourceFile: 'tick.log',
        },
      },
      shrinkBlocks: [],
      thresholds: {
        errorRateThreshold: 0.2,
        expectedIntervalMs: null,
        intervalDriftToleranceRatio: 0.5,
        slowTickMs: 30_000,
        shrinkCapRatio: 0.1,
      },
      windowBounds: { startMs: null, endMs: null },
    });
    const provMismatch = directMismatches.find(
      (a) => a.code === 'PROVIDER_ROUTER_LIST_MISMATCH' && a.subject === 'provider:synth-prov'
    );
    expect(provMismatch).toBeDefined();
    expect(provMismatch!.severity).toBe('info');
    expect(provMismatch!.metrics['onlyInProviderCount']).toBe(1);
    expect(provMismatch!.metrics['onlyInRouterCount']).toBe(0);
  });

  it('4. auto-safe + episode settlement: model previously live as models/<id> (combo configured bare <id>) removes cleanly without REMOVAL_EVIDENCE_INVALID, resists premature live-verified settlement while still in combo, and closes episode + pendingEpisodes cleanly', async () => {
    const stateDir = path.join(tmpDir, 'as-state');
    const emptyHome = path.join(tmpDir, 'as-home');
    const routerDir = path.join(tmpDir, 'as-router');
    const synthGwDir = path.join(tmpDir, 'as-cwd');
    fs.mkdirSync(stateDir, { recursive: true });
    fs.mkdirSync(emptyHome, { recursive: true });
    fs.mkdirSync(routerDir, { recursive: true });
    fs.mkdirSync(path.join(synthGwDir, 'registry'), { recursive: true });

    const baseMs = Date.parse('2026-11-26T00:00:00.000Z');
    const freshCacheIso = new Date(baseMs + 96 * 3600 * 1000).toISOString();

    fs.writeFileSync(
      path.join(stateDir, 'l2-cache.json'),
      JSON.stringify({ version: 1, updatedAt: freshCacheIso, models: {} }),
      'utf8'
    );
    fs.writeFileSync(
      path.join(stateDir, 'l3-cache.json'),
      JSON.stringify({ version: 1, updatedAt: freshCacheIso, sourceHashes: {}, notices: [] }),
      'utf8'
    );

    fs.writeFileSync(
      path.join(synthGwDir, 'registry', 'providers.yaml'),
      [
        'version: 1',
        'providers:',
        '  synth-prov: https://synth-prov.example.test/v1',
        'alias: {}',
        'noKeyPublic: []',
        '',
      ].join('\n'),
      'utf8'
    );
    fs.writeFileSync(
      path.join(synthGwDir, 'registry', 'gateways.yaml'),
      [
        'gateways:',
        '  - id: synth-prov',
        '    name: Synthetic Models-Prefix Gateway',
        '    hasSingleModelGet: false',
        '    reason: synthetic test fixture',
        '',
      ].join('\n'),
      'utf8'
    );
    fs.writeFileSync(
      path.join(synthGwDir, 'registry', 'sources.yaml'),
      'sources: []\n',
      'utf8'
    );

    const liveNineBare = Array.from({ length: 9 }, (_, idx) => `synth-live-${idx + 1}`);
    const initialTenSteps = [
      'synth-prov/synth-dead-prev',
      ...liveNineBare.map((m) => `synth-prov/${m}`),
    ];

    const nineDbPath = path.join(routerDir, 'synth-nine-as04.sqlite');
    const db = openBetterSqlite3(nineDbPath, { restrictToDir: routerDir });
    db.exec(`
      CREATE TABLE combos (
        id TEXT PRIMARY KEY,
        name TEXT UNIQUE NOT NULL,
        kind TEXT,
        models TEXT NOT NULL,
        createdAt TEXT NOT NULL,
        updatedAt TEXT NOT NULL
      );
      CREATE TABLE providerConnections (
        id TEXT PRIMARY KEY,
        provider TEXT NOT NULL,
        authType TEXT NOT NULL,
        name TEXT,
        email TEXT,
        priority INTEGER DEFAULT 1,
        isActive INTEGER DEFAULT 1,
        data TEXT NOT NULL,
        createdAt TEXT NOT NULL,
        updatedAt TEXT NOT NULL
      );
      CREATE TABLE providerNodes (
        id TEXT PRIMARY KEY,
        type TEXT,
        name TEXT,
        data TEXT,
        createdAt TEXT,
        updatedAt TEXT
      );
      CREATE TABLE models (
        id TEXT PRIMARY KEY,
        provider TEXT NOT NULL,
        modelId TEXT NOT NULL,
        isActive INTEGER DEFAULT 1
      );
      CREATE TABLE kv (
        scope TEXT NOT NULL,
        key TEXT NOT NULL,
        value TEXT NOT NULL,
        PRIMARY KEY (scope, key)
      );
      CREATE TABLE settings (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        data TEXT NOT NULL
      );
      CREATE TABLE _meta (key TEXT PRIMARY KEY, value TEXT);
      INSERT INTO settings (id, data) VALUES (1, '{}');
    `);
    for (const fullStep of initialTenSteps) {
      db.prepare('INSERT INTO models (id, provider, modelId, isActive) VALUES (?, ?, ?, 1)').run(
        fullStep,
        'synth-prov',
        fullStep.split('/')[1]!
      );
    }
    db.prepare('INSERT INTO _meta (key, value) VALUES (?, ?)').run(
      'appVersion',
      NINE_ROUTER_EXPECTED_APP_VERSION
    );
    const initIso = new Date(baseMs).toISOString();
    db.prepare(
      'INSERT INTO providerConnections (id, provider, authType, name, email, priority, isActive, data, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
    ).run(
      'conn-synth-prov',
      'synth-prov',
      'apikey',
      'Synthetic Provider AS04',
      null,
      1,
      1,
      JSON.stringify({
        apiKey: 'synth-token-as04',
        baseUrl: 'https://synth-prov.example.test/v1',
        prefix: 'synth-prov',
      }),
      initIso,
      initIso
    );
    db.prepare(
      'INSERT INTO combos (id, name, kind, models, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)'
    ).run(
      'synth-combo-as04',
      'synth-combo-as04',
      null,
      JSON.stringify(initialTenSteps),
      initIso,
      initIso
    );
    db.close();

    const absentOmniPath = path.join(routerDir, 'absent-omni.sqlite');
    const configPath = path.join(routerDir, 'routersync-as04.yaml');
    fs.writeFileSync(
      configPath,
      [
        'version: 1',
        'routers:',
        '  - id: synth-nine',
        '    adapter: 9router',
        '    isolated: false',
        '    baseUrl: "http://127.0.0.1:9"',
        '    db:',
        `      path: ${JSON.stringify(nineDbPath)}`,
        '    reload:',
        '      type: none',
        'policy:',
        '  mode: shadow',
        '  schedule:',
        '    sync: "every 15m"',
        '    health: "every 5m"',
        'combos:',
        '  - name: synth-combo-as04',
        '    role: coding',
        '    routers: [synth-nine]',
        '    size: 10',
        '    constraints:',
        '      freeOnly: false',
        '    autoMaintain: true',
        'adopt:',
        '  - router: synth-nine',
        '    name: synth-combo-as04',
        '    mode: full',
        '',
      ].join('\n'),
      'utf8'
    );

    process.env['ROUTERSYNC_STATE_DIR'] = stateDir;
    process.env['ROUTERSYNC_HOME'] = emptyHome;
    process.env['ROUTERSYNC_9ROUTER_DB'] = nineDbPath;
    process.env['ROUTERSYNC_OMNIROUTE_DB'] = absentOmniPath;
    process.env['ROUTERSYNC_PROVIDERS_LOCAL'] = '';
    vi.spyOn(process, 'cwd').mockReturnValue(synthGwDir);

    let deadPrevAlive = true;
    const mockFetch: typeof globalThis.fetch = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (!url.includes('synth-prov.example.test')) {
        throw new Error(`Unexpected fetch URL in Test 4: ${url}`);
      }
      const models = [
        ...(deadPrevAlive ? ['models/synth-dead-prev'] : []),
        ...liveNineBare.map((m) => `models/${m}`),
      ];
      return new Response(
        JSON.stringify({ data: models.map((id) => ({ id })) }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    };

    const readComboModels = (): string[] => {
      const ro = openBetterSqlite3(nineDbPath, { readOnly: true, restrictToDir: routerDir });
      try {
        const row = ro
          .prepare('SELECT models FROM combos WHERE name = ?')
          .get('synth-combo-as04') as { models: string };
        return JSON.parse(row.models) as string[];
      } finally {
        ro.close();
      }
    };

    // Cycle 0: 'models/synth-dead-prev' is LIVE in prevIds
    await runTickCommand({
      configPath,
      stateDir,
      homeDir: emptyHome,
      harnessTargets: [],
      mode: 'propose',
      nowMs: baseMs,
      minScanIntervalMs: 0,
      fetchFn: mockFetch,
      env: process.env,
      json: true,
    });

    // Cycle 1: 'models/synth-dead-prev' disappears -> episode opens under 'models/synth-dead-prev'
    deadPrevAlive = false;
    const t1Ms = baseMs + 1 * 3600 * 1000;
    await runTickCommand({
      configPath,
      stateDir,
      homeDir: emptyHome,
      harnessTargets: [],
      mode: 'propose',
      nowMs: t1Ms,
      minScanIntervalMs: 0,
      fetchFn: mockFetch,
      env: process.env,
      json: true,
    });

    const catAfter1 = JSON.parse(
      fs.readFileSync(path.join(stateDir, 'tick-catalog.json'), 'utf8')
    ) as {
      providers: Record<string, ProviderCatalogEntry>;
      absenceDetections?: Array<{
        episodeId: string;
        provider: string;
        modelId: string;
        fullStep: string;
        removedAt?: string;
      }>;
    };
    const openEp1 = (catAfter1.absenceDetections ?? []).find(
      (ep) => ep.provider === 'synth-prov' && ep.removedAt === undefined
    );
    expect(openEp1).toBeDefined();
    expect(openEp1!.modelId).toBe('models/synth-dead-prev');

    // Seed verified propose receipt (without removedModels) AFTER t1Ms while combo STILL contains 'synth-prov/synth-dead-prev',
    // and promote standing consent to auto-safe.
    appendApplyReceipt(stateDir, {
      build: 'test@1.0.0',
      operation: 'test-fixture',
      source: 'vitest',
      sourceOrigin: 'verified',
      target: 'router:synth-nine/synth-combo-as04',
      appliedAtLevel: 'propose',
      authorizedVia: 'interactive-tty',
      planHash: 'b'.repeat(64),
      appliedAt: new Date(t1Ms + 60_000).toISOString(),
      preDigest: '1'.repeat(64),
      postDigest: '2'.repeat(64),
      snapshotOrBackupRef: 'snap-propose-04',
      success: true,
      readBackVerified: true,
      readBackLevel: 'full',
      rolledBack: false,
    });
    upsertStandingConsentTarget(stateDir, {
      target: 'router:synth-nine/synth-combo-as04',
      level: 'auto-safe',
      nowMs: t1Ms + 61_000,
    });

    // Cycle 2 (absenceCount = 2): combo STILL holds 'synth-prov/synth-dead-prev'.
    // Verify isTargetGroupVerifiedAbsentLive does NOT falsely return true and close the episode prematurely!
    const t2Ms = baseMs + 14 * 3600 * 1000;
    await runTickCommand({
      configPath,
      stateDir,
      homeDir: emptyHome,
      harnessTargets: [],
      mode: 'auto-safe',
      nowMs: t2Ms,
      minScanIntervalMs: 0,
      fetchFn: mockFetch,
      env: process.env,
      json: true,
    });
    const catAfter2 = JSON.parse(
      fs.readFileSync(path.join(stateDir, 'tick-catalog.json'), 'utf8')
    ) as {
      absenceDetections?: Array<{ episodeId: string; removedAt?: string }>;
    };
    const epAfter2 = (catAfter2.absenceDetections ?? []).find(
      (ep) => ep.episodeId === openEp1!.episodeId
    );
    expect(epAfter2).toBeDefined();
    expect(epAfter2!.removedAt).toBeUndefined();
    expect(readComboModels()).toContain('synth-prov/synth-dead-prev');

    // Also verify Harness REMOVE_MODEL episodeId lookup (L2868) matches pendingEpisodes['models/synth-dead-prev']
    // before auto-safe settles the router target on Cycle 3:
    const synthHarnessCfg = path.join(tmpDir, 'synth-harness.yaml');
    fs.writeFileSync(synthHarnessCfg, 'models: []\n', 'utf8');
    const t3Ms = baseMs + 27 * 3600 * 1000;

    // Cycle 3 (absenceCount = 3, >= 24h): auto-safe executes router removal AND plans harness action
    let phaseClockMs = t3Ms;
    await runTickCommand({
      configPath,
      stateDir,
      homeDir: emptyHome,
      harnessTargets: [
        {
          harnessId: 'synth-harness',
          configPath: synthHarnessCfg,
          providers: [
            {
              providerId: 'synth-prov',
              models: ['synth-dead-prev', ...liveNineBare],
              keyPresent: true,
            },
          ],
        },
      ],
      mode: 'auto-safe',
      clock: () => {
        const cur = phaseClockMs;
        phaseClockMs += 10;
        return cur;
      },
      minScanIntervalMs: 0,
      fetchFn: mockFetch,
      env: process.env,
      json: true,
    });

    // Verify Harness REMOVE_MODEL action reused openEp1.episodeId (via lookupModelRecordValue)
    const tickPlan3 = JSON.parse(
      fs.readFileSync(path.join(stateDir, 'plans', 'tick-plan.json'), 'utf8')
    ) as {
      harnessActions: Array<{ action: string; providerId: string; modelId: string; episodeId?: string | null }>;
    };
    const harnessRem = tickPlan3.harnessActions.find(
      (a) => a.action === 'REMOVE_MODEL' && a.modelId === 'synth-dead-prev'
    );
    expect(harnessRem).toBeDefined();
    expect(harnessRem!.episodeId).toBe(openEp1!.episodeId);

    // Verify auto-safe removed 'synth-prov/synth-dead-prev' WITHOUT tripping REMOVAL_EVIDENCE_INVALID
    const inbox3 = JSON.parse(fs.readFileSync(path.join(stateDir, 'inbox.json'), 'utf8')) as {
      items: Array<{ title: string; label?: string }>;
    };
    expect(
      inbox3.items.some((item) => item.title.includes('REMOVAL_EVIDENCE_INVALID'))
    ).toBe(false);
    expect(inbox3.items.some((item) => item.label === 'AUTO-SAFE-APPLIED')).toBe(true);
    expect(readComboModels()).not.toContain('synth-prov/synth-dead-prev');
    expect(readComboModels()).toHaveLength(9);

    const historyAfter3 = readApplyHistory(stateDir);
    expect(historyAfter3.valid).toBe(true);
    const autoSafeReceipt = historyAfter3.receipts.find((r) => r.appliedAtLevel === 'auto-safe');
    expect(autoSafeReceipt).toBeDefined();
    expect(autoSafeReceipt!.success).toBe(true);
    expect(autoSafeReceipt!.removedModels?.[0]).toMatchObject({
      provider: 'synth-prov',
      modelId: 'synth-dead-prev',
      qualifyingScanCount: 3,
      detectionEpisodeId: openEp1!.episodeId,
    });

    // Re-run one clean tick with harnessTargets: [] so episode with router-only settlement closes cleanly
    // (Note: openEp1 was created on Cycle 1 when harnessTargets was [], so openEp1.targetsAffected ONLY has the router combo!
    // Thus openEp1 MUST ALREADY be settled at the end of Cycle 3!)
    const catAfter3 = JSON.parse(
      fs.readFileSync(path.join(stateDir, 'tick-catalog.json'), 'utf8')
    ) as {
      providers: Record<string, ProviderCatalogEntry>;
      absenceDetections?: Array<{ episodeId: string; removedAt?: string }>;
    };
    const epAfter3 = (catAfter3.absenceDetections ?? []).find(
      (ep) => ep.episodeId === openEp1!.episodeId
    );
    expect(epAfter3).toBeDefined();
    expect(epAfter3!.removedAt).toBeDefined();
    expect(catAfter3.providers['synth-prov']?.pendingEpisodes ?? {}).toEqual({});
  });

  it('5. pre-upgrade split-brain self-heal: ids=["models/synth-live-a"] + absenceCounts={"synth-live-a":3} heals on 304 Not Modified and MIN_INTERVAL_SKIPPED while preserving real grace-absent models', async () => {
    // 5a. Direct resolveCatalogPresence checks across 200, 304, 429
    for (const status of [200, 304, 429] as const) {
      const splitBrainEntry = makeCatalogEntry({
        ids: ['models/synth-live-a', 'models/synth-dead-z'],
        absenceCounts: {
          'synth-live-a': 3,
          'models/synth-dead-z': 2,
        },
        lastStatus: status,
      });
      expect(resolveCatalogPresence(splitBrainEntry, 'synth-live-a')).toEqual({
        l1Exists: true,
        absenceCount: 0,
        scanFailed: false,
      });
      expect(resolveCatalogPresence(splitBrainEntry, 'models/synth-live-a')).toEqual({
        l1Exists: true,
        absenceCount: 0,
        scanFailed: false,
      });
      expect(resolveCatalogPresence(splitBrainEntry, 'synth-dead-z')).toEqual({
        l1Exists: false,
        absenceCount: 2,
        scanFailed: false,
      });
    }

    // 5b. End-to-end MIN_INTERVAL_SKIPPED & 304 Not Modified on pre-upgrade tick-catalog.json
    const stateDir = path.join(tmpDir, 'sb-state');
    const emptyHome = path.join(tmpDir, 'sb-home');
    const synthGwDir = path.join(tmpDir, 'sb-cwd');
    fs.mkdirSync(stateDir, { recursive: true });
    fs.mkdirSync(emptyHome, { recursive: true });
    fs.mkdirSync(path.join(synthGwDir, 'registry'), { recursive: true });

    const nowMs = Date.parse('2026-11-29T12:00:00.000Z');
    const recentScanIso = new Date(nowMs - 2 * 60_000).toISOString();
    const stale26hAgoIso = new Date(nowMs - 26 * 3600 * 1000).toISOString();
    const grace12hAgoIso = new Date(nowMs - 12 * 3600 * 1000).toISOString();
    const freshCacheIso = new Date(nowMs + 24 * 3600 * 1000).toISOString();

    fs.writeFileSync(
      path.join(stateDir, 'l2-cache.json'),
      JSON.stringify({ version: 1, updatedAt: freshCacheIso, models: {} }),
      'utf8'
    );
    fs.writeFileSync(
      path.join(stateDir, 'l3-cache.json'),
      JSON.stringify({ version: 1, updatedAt: freshCacheIso, sourceHashes: {}, notices: [] }),
      'utf8'
    );

    fs.writeFileSync(
      path.join(synthGwDir, 'registry', 'providers.yaml'),
      [
        'version: 1',
        'providers:',
        '  synth-prov: https://synth-prov.example.test/v1',
        'alias: {}',
        'noKeyPublic: []',
        '',
      ].join('\n'),
      'utf8'
    );
    fs.writeFileSync(
      path.join(synthGwDir, 'registry', 'gateways.yaml'),
      [
        'gateways:',
        '  - id: synth-prov',
        '    name: Synthetic Models-Prefix Gateway',
        '    hasSingleModelGet: false',
        '    reason: synthetic test fixture',
        '',
      ].join('\n'),
      'utf8'
    );
    fs.writeFileSync(
      path.join(synthGwDir, 'registry', 'sources.yaml'),
      'sources: []\n',
      'utf8'
    );

    const nineDbPath = path.join(tmpDir, 'sb-9router.sqlite');
    const nineDb = openBetterSqlite3(nineDbPath, { restrictToDir: tmpDir });
    nineDb.exec(`
      CREATE TABLE providerConnections (provider TEXT, name TEXT, authType TEXT, isActive INTEGER, data TEXT);
      CREATE TABLE providerNodes (id TEXT, data TEXT);
      CREATE TABLE combos (id TEXT PRIMARY KEY, name TEXT, kind TEXT, models TEXT, createdAt TEXT, updatedAt TEXT);
      CREATE TABLE kv (scope TEXT, key TEXT, value TEXT);
      CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT);
    `);
    nineDb.close();

    const omniDbPath = path.join(tmpDir, 'sb-omni.sqlite');
    const omniDb = openBetterSqlite3(omniDbPath, { restrictToDir: tmpDir });
    omniDb.exec(`
      CREATE TABLE provider_connections (id TEXT PRIMARY KEY, provider TEXT, name TEXT, auth_type TEXT, is_active INTEGER, api_key TEXT, provider_specific_data TEXT);
      CREATE TABLE provider_nodes (id TEXT PRIMARY KEY, prefix TEXT, base_url TEXT);
      CREATE TABLE combos (id TEXT PRIMARY KEY, name TEXT UNIQUE, data TEXT, created_at TEXT, updated_at TEXT, sort_order INTEGER, system_message TEXT);
      CREATE TABLE key_value (namespace, key, value);
    `);
    omniDb
      .prepare(
        'INSERT INTO provider_connections (id, provider, name, auth_type, is_active, api_key, provider_specific_data) VALUES (?, ?, ?, ?, ?, ?, ?)'
      )
      .run(
        'conn-synth-prov',
        'synth-prov',
        'Synthetic Split-Brain Provider',
        'api_key',
        1,
        'synth-token-sb05',
        JSON.stringify({ prefix: 'synth-prov', baseUrl: 'https://synth-prov.example.test/v1' })
      );

    const padBare = Array.from({ length: 8 }, (_, idx) => `synth-pad-${idx + 1}`);
    const comboSteps = [
      'synth-prov/synth-live-a',
      'synth-prov/synth-dead-z',
      ...padBare.map((m) => `synth-prov/${m}`),
    ];
    omniDb
      .prepare(
        'INSERT INTO combos (id, name, data, created_at, updated_at, sort_order, system_message) VALUES (?, ?, ?, ?, ?, ?, ?)'
      )
      .run(
        'combo-sb05',
        'synth-combo-sb05',
        JSON.stringify({
          models: comboSteps.map((m) => ({ model: m })),
          strategy: 'priority',
        }),
        recentScanIso,
        recentScanIso,
        0,
        ''
      );
    omniDb.close();

    const configPath = path.join(tmpDir, 'routersync-sb05.yaml');
    fs.writeFileSync(
      configPath,
      [
        'version: 1',
        'routers:',
        '  - id: synth-omni',
        '    adapter: omniroute',
        '    baseUrl: "http://127.0.0.1:9/v1"',
        '    db:',
        `      path: "${omniDbPath.replace(/\\/g, '/')}"`,
        '    isolated: true',
        'policy:',
        '  mode: shadow',
        '  schedule:',
        '    sync: "every 15m"',
        '    health: "every 5m"',
        'combos:',
        '  - name: synth-combo-sb05',
        '    role: coding',
        '    routers: [synth-omni]',
        '    size: 10',
        '',
      ].join('\n'),
      'utf8'
    );

    const seedSplitBrainCatalog = () => {
      fs.writeFileSync(
        path.join(stateDir, 'tick-catalog.json'),
        JSON.stringify(
          {
            version: 1,
            updatedAt: recentScanIso,
            providers: {
              'synth-prov': {
                prefix: 'synth-prov',
                router: 'synth-omni',
                contentHash: 'synth-preupgrade-hash',
                hash: 'synth-preupgrade-hash',
                serverEtag: '"etag-sb-001"',
                ids: [
                  'models/synth-live-a',
                  'models/synth-dead-z',
                  ...padBare.map((m) => `models/${m}`),
                ],
                absenceCounts: {
                  'synth-live-a': 3,
                  'models/synth-dead-z': 2,
                },
                firstAbsentAt: {
                  'synth-live-a': stale26hAgoIso,
                  'models/synth-dead-z': grace12hAgoIso,
                },
                pendingEpisodes: {
                  'synth-live-a': 'ep-stale-split-001',
                },
                consecutiveFailures: 0,
                backoffUntilMs: 0,
                lastStatus: 200,
                lastLabel: 'OK',
                updatedAt: recentScanIso,
              },
            },
            absenceDetections: [
              {
                episodeId: 'ep-stale-split-001',
                provider: 'synth-prov',
                modelId: 'synth-live-a',
                fullStep: 'synth-prov/synth-live-a',
                status: 'model_pending',
                scanStartedAt: stale26hAgoIso,
                modelPendingAt: stale26hAgoIso,
                detectionMs: 1,
                targetsAffected: ['router:synth-omni/synth-combo-sb05'],
              },
            ],
          },
          null,
          2
        ),
        'utf8'
      );
    };

    process.env['ROUTERSYNC_STATE_DIR'] = stateDir;
    process.env['ROUTERSYNC_HOME'] = emptyHome;
    process.env['ROUTERSYNC_9ROUTER_DB'] = nineDbPath;
    process.env['ROUTERSYNC_OMNIROUTE_DB'] = omniDbPath;
    process.env['ROUTERSYNC_PROVIDERS_LOCAL'] = '';
    vi.spyOn(process, 'cwd').mockReturnValue(synthGwDir);

    // Phase 1: MIN_INTERVAL_SKIPPED (0 upstream requests)
    seedSplitBrainCatalog();
    const skipSummary = await runTickCommand({
      configPath,
      stateDir,
      homeDir: emptyHome,
      harnessTargets: [],
      mode: 'propose',
      nowMs,
      minScanIntervalMs: 15 * 60_000,
      fetchFn: async () => {
        throw new Error('Should not fetch during MIN_INTERVAL_SKIPPED');
      },
      env: process.env,
      json: true,
    });
    expect(skipSummary.providers[0]?.skipReason).toBe('MIN_INTERVAL_SKIPPED');

    const skipPlan = JSON.parse(
      fs.readFileSync(path.join(stateDir, 'plans', 'tick-plan.json'), 'utf8')
    ) as { routerActions: Array<{ action: string; fullStep: string }> };
    expect(skipPlan.routerActions.filter((a) => a.action === 'REMOVE_MODEL')).toEqual([]);

    const healedAfterSkip = JSON.parse(
      fs.readFileSync(path.join(stateDir, 'tick-catalog.json'), 'utf8')
    ) as { providers: Record<string, ProviderCatalogEntry> };
    const skipEntry = healedAfterSkip.providers['synth-prov']!;
    expect(resolveCatalogPresence(skipEntry, 'synth-live-a')).toEqual({
      l1Exists: true,
      absenceCount: 0,
      scanFailed: false,
    });
    expect(resolveCatalogPresence(skipEntry, 'synth-dead-z')).toEqual({
      l1Exists: false,
      absenceCount: 2,
      scanFailed: false,
    });
    expect(skipEntry.absenceCounts['synth-live-a']).toBeUndefined();
    expect(skipEntry.absenceCounts['models/synth-dead-z']).toBe(2);
    expect(skipEntry.pendingEpisodes?.['synth-live-a']).toBeUndefined();

    // Phase 2: 304 Not Modified on pre-upgrade split-brain catalog
    seedSplitBrainCatalog();
    fs.rmSync(path.join(stateDir, 'tick.log'), { force: true });
    const notModSummary = await runTickCommand({
      configPath,
      stateDir,
      homeDir: emptyHome,
      harnessTargets: [],
      mode: 'propose',
      nowMs: nowMs + 20 * 60_000,
      minScanIntervalMs: 0,
      fetchFn: async () => new Response(null, { status: 304 }),
      env: process.env,
      json: true,
    });
    expect(notModSummary.providers[0]?.skipReason).toBe('304_NOT_MODIFIED');

    const tickLogLines = fs
      .readFileSync(path.join(stateDir, 'tick.log'), 'utf8')
      .trim()
      .split(/\r?\n/);
    const lastLine = tickLogLines[tickLogLines.length - 1]!;
    const teleJson = lastLine.slice(lastLine.indexOf('field_telemetry=') + 'field_telemetry='.length);
    const tele = JSON.parse(teleJson) as {
      providers: Array<{ providerId: string; scannedModels: string[] | null }>;
    };
    const provTele = tele.providers.find((p) => p.providerId === 'synth-prov')!;
    expect(provTele.scannedModels).toContain('models/synth-live-a');
    expect(provTele.scannedModels).not.toContain('models/synth-dead-z');

    const notModPlan = JSON.parse(
      fs.readFileSync(path.join(stateDir, 'plans', 'tick-plan.json'), 'utf8')
    ) as { routerActions: Array<{ action: string; fullStep: string }> };
    expect(notModPlan.routerActions.filter((a) => a.action === 'REMOVE_MODEL')).toEqual([]);

    const healedAfter304 = JSON.parse(
      fs.readFileSync(path.join(stateDir, 'tick-catalog.json'), 'utf8')
    ) as { providers: Record<string, ProviderCatalogEntry> };
    const entry304 = healedAfter304.providers['synth-prov']!;
    expect(resolveCatalogPresence(entry304, 'synth-live-a')).toEqual({
      l1Exists: true,
      absenceCount: 0,
      scanFailed: false,
    });
    expect(resolveCatalogPresence(entry304, 'synth-dead-z')).toEqual({
      l1Exists: false,
      absenceCount: 2,
      scanFailed: false,
    });
  });
});
