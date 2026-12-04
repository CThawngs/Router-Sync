/**
 * packages/cli/test/c74-cost-and-mutations.test.ts
 *
 * C74 Red-First & Mutation-Hardening Suite:
 *  - §4.2 Wildcard cost-matching precedence (`:free`, `-free`, `/free`, `cline-free/`,
 *         `openrouter/free`, catalog `$0` BEFORE family wildcards `minimax-*`, `deepseek-v*`,
 *         `qwen*`, `glm-5*`) + `PRICE_UNVERIFIED` labeling for subscription OAuth and
 *         private OpenAI-compatible gateways.
 *  - §4.3 Kills all 5 C73 surviving mutants:
 *         * M1 (PR105-M3): `NineRouterAdapter.{applyPlan,rollback}` & `OmniRouteAdapter.{applyPlan,rollback}`
 *           gate enforcement before DB open + mandatory 4 provenance fields (`build`, `operation`,
 *           `source`, `sourceOrigin`) on new receipts in `appendApplyReceipt`.
 *         * M2 (PR107-M2): `runTickCommand` end-to-end `tick.log` rotation -> `tick.log.1`.
 *         * M3 (PR107-M3): `applyStepRemovals('omniroute')` backfills `data.name = row.name`
 *           when `combos.data` initially lacks `name`.
 *         * M4 (PR108-M3): `readLockPayloadWithInitGrace` / `tryAcquireTickLock` / `compareAndSwapTickLock`
 *           preserve newly created 0-byte lock files inside `graceMs` (`initializing: true`).
 *         * M5 (PR109-M3): `runVerifyPhase` isolates gateway-domain L3 notices (`groq.com`,
 *           `together.ai`, `fireworks.ai`, `sambanova.ai`) from non-matching provider prefixes.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ConsentValidationError,
  NINE_ROUTER_EXPECTED_APP_VERSION,
  appendApplyReceipt,
  calculateCostFromTokens,
  canonicalJsonStringify,
  clearConfiguredRouterDbPaths,
  compareAndSwapTickLock,
  computeHmacSha256Hex,
  ensureConsentSigningKey,
  issueSandboxTestApprovalToken,
  liveRouterDirs,
  normalizeUsageHistoryRow,
  openBetterSqlite3,
  readApplyHistory,
  readLockPayloadWithInitGrace,
  setConfiguredRouterDbPaths,
  summarizeUsageHistoryCost,
  tryAcquireTickLock,
} from '@routersync/core';
import { NineRouterAdapter } from '@routersync/adapter-9router';
import { OmniRouteAdapter } from '@routersync/adapter-omniroute';
import type { Plan, Snapshot } from '@routersync/adapter-sdk';
import { MAX_TICK_LOG_BYTES, runTickCommand } from '../src/commands/tick.js';
import { applyStepRemovals } from '../src/sync/write.js';
import { runVerifyPhase } from '../src/verify/verifier.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

describe('C74 §4.2 — UsageHistory Wildcard Cost Precedence & PRICE_UNVERIFIED', () => {
  it('evaluates :free, -free, /free, cline-free/, openrouter/free, and $0 catalog entries to $0 BEFORE family wildcards', () => {
    const fixture = [
      // Free variants that previously matched minimax-* / deepseek-v* / qwen* / glm-5* wildcards
      {
        provider: 'openrouter',
        model: 'openrouter/minimax/minimax-m3.1-flash:free',
        promptTokens: 2_000_000,
        completionTokens: 50_000,
        recordedCostUsd: 1.1,
      },
      {
        provider: 'openrouter',
        model: 'minimax/minimax-m3:free',
        promptTokens: 1_000_000,
        completionTokens: 25_000,
        recordedCostUsd: 0.55,
      },
      {
        provider: 'opencode',
        model: 'opencode/deepseek-v4.1-flash-free',
        promptTokens: 3_000_000,
        completionTokens: 100_000,
        recordedCostUsd: 0.448,
      },
      {
        provider: 'opencode',
        model: 'deepseek-v4-flash-free',
        promptTokens: 1_000_000,
        completionTokens: 20_000,
        recordedCostUsd: 0.1456,
      },
      {
        provider: 'openrouter',
        model: 'qwen/qwen3-coder/free',
        promptTokens: 500_000,
        completionTokens: 10_000,
      },
      {
        provider: 'cline',
        model: 'cline-free/glm-5.3-flash',
        promptTokens: 500_000,
        completionTokens: 10_000,
      },
      {
        provider: 'openrouter',
        model: 'openrouter/free',
        promptTokens: 500_000,
        completionTokens: 10_000,
      },
      {
        provider: 'openrouter',
        model: 'qwen/qwen3-special-zero',
        promptTokens: 800_000,
        completionTokens: 20_000,
      },
      // Genuine paid models on verified public pay-per-token providers
      {
        provider: 'openrouter',
        model: 'minimax/minimax-m3.1-flash',
        promptTokens: 1_000_000,
        cachedTokens: 200_000,
        completionTokens: 100_000,
        reasoningTokens: 50_000,
      },
      {
        provider: 'deepseek',
        model: 'deepseek-v4.1-flash',
        promptTokens: 1_000_000,
        completionTokens: 100_000,
      },
      {
        provider: 'openai',
        model: 'gpt-4.1',
        promptTokens: 500_000,
        completionTokens: 50_000,
      },
    ];

    const summary = summarizeUsageHistoryCost(fixture, {
      catalogPricing: {
        'qwen/qwen3-special-zero': { promptPerMillion: 0, completionPerMillion: 0 },
      },
    });

    // Every single free variant (indices 0..7) MUST have costUsd === 0 and FREE_VARIANT status
    for (let i = 0; i < 8; i += 1) {
      expect(summary.rows[i]!.costUsd, `row[${i}] ${summary.rows[i]!.model} must be $0`).toBe(0);
      expect(summary.rows[i]!.status).toBe('FREE_VARIANT');
    }

    // Paid models (indices 8..10) MUST be VERIFIED_PAID with exact positive token math
    // minimax-m3.1-flash: (800k * 0.5 + 200k * 0.25 + 100k * 2.0 + 50k * 3.0) / 1M = 0.4 + 0.05 + 0.2 + 0.15 = 0.8
    expect(summary.rows[8]!.status).toBe('VERIFIED_PAID');
    expect(summary.rows[8]!.costUsd).toBeCloseTo(0.8, 6);

    // deepseek-v4.1-flash: (1M * 0.14 + 100k * 0.28) / 1M = 0.168
    expect(summary.rows[9]!.status).toBe('VERIFIED_PAID');
    expect(summary.rows[9]!.costUsd).toBeCloseTo(0.168, 6);

    // gpt-4.1: (500k * 2.0 + 50k * 8.0) / 1M = 1.0 + 0.4 = 1.4
    expect(summary.rows[10]!.status).toBe('VERIFIED_PAID');
    expect(summary.rows[10]!.costUsd).toBeCloseTo(1.4, 6);

    expect(summary.countsByStatus.FREE_VARIANT).toBe(8);
    expect(summary.countsByStatus.VERIFIED_PAID).toBe(3);
    expect(summary.verifiedCostUsd).toBeCloseTo(2.368, 6);
  });

  it('labels subscription OAuth and private OpenAI-compatible / UUID gateways as PRICE_UNVERIFIED instead of verified spend', () => {
    const antigravityRow = normalizeUsageHistoryRow({
      provider: 'antigravity',
      model: 'gemini-3.8-flash-high',
      promptTokens: 10_000_000,
      completionTokens: 200_000,
    });
    expect(antigravityRow.status).toBe('PRICE_UNVERIFIED');
    expect(antigravityRow.costUsd).toBe(0);
    expect(antigravityRow.unverifiedEstimateUsd).toBeGreaterThan(0);

    const uuidGatewayRow = normalizeUsageHistoryRow({
      provider: '5c7bdb86-1111-4222-8333-444455556666',
      model: 'qwen3.8-flash',
      promptTokens: 5_000_000,
      completionTokens: 100_000,
    });
    expect(uuidGatewayRow.status).toBe('PRICE_UNVERIFIED');
    expect(uuidGatewayRow.costUsd).toBe(0);
    expect(uuidGatewayRow.unverifiedEstimateUsd).toBeGreaterThan(0);

    const compatGatewayRow = normalizeUsageHistoryRow({
      provider: 'openai-compat-private-gateway',
      model: 'glm-5.3-flash',
      promptTokens: 2_000_000,
      completionTokens: 50_000,
    });
    expect(compatGatewayRow.status).toBe('PRICE_UNVERIFIED');
    expect(compatGatewayRow.costUsd).toBe(0);
    expect(compatGatewayRow.unverifiedEstimateUsd).toBeGreaterThan(0);

    // Direct formula check with cacheCreationInputTokens
    const exact = calculateCostFromTokens(
      {
        promptTokens: 1_000_000,
        cachedTokens: 300_000,
        cacheCreationInputTokens: 200_000,
        completionTokens: 100_000,
        reasoningTokens: 50_000,
      },
      {
        inputPerMillion: 3.0,
        cachedInputPerMillion: 0.3,
        cacheCreationPerMillion: 3.75,
        outputPerMillion: 15.0,
        reasoningPerMillion: 15.0,
      }
    );
    // uncached = 500k * 3 = 1.5; cached = 300k * 0.3 = 0.09; create = 200k * 3.75 = 0.75; out = 100k * 15 = 1.5; reas = 50k * 15 = 0.75 => 4.59
    expect(exact).toBeCloseTo(4.59, 6);
  });
});

describe('C74 §4.3 — Closing All 5 Surviving C73 Mutations', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rs-c74-mut-'));
  });

  afterEach(() => {
    clearConfiguredRouterDbPaths();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('M1a (PR105-M3): NineRouterAdapter.{applyPlan,rollback} and OmniRouteAdapter.{applyPlan,rollback} enforce executeGuardedRouterWrite and reject unapproved writes with 0 DB opens', async () => {
    const adapterSpecs = [
      {
        file: path.join(REPO_ROOT, 'packages/adapter-9router/src/index.ts'),
        methods: ['applyPlan', 'rollback'],
      },
      {
        file: path.join(REPO_ROOT, 'packages/adapter-omniroute/src/index.ts'),
        methods: ['applyPlan', 'rollback'],
      },
    ];

    for (const spec of adapterSpecs) {
      const src = fs.readFileSync(spec.file, 'utf8');
      for (const method of spec.methods) {
        const sigIdx = src.indexOf(`async ${method}(`);
        expect(sigIdx, `${method} signature missing in ${spec.file}`).toBeGreaterThan(-1);
        const nextMethodIdx = src.indexOf('\n  async ', sigIdx + 10);
        const nextPrivIdx = src.indexOf('\n  private ', sigIdx + 10);
        const endCandidates = [nextMethodIdx, nextPrivIdx].filter((n) => n > -1);
        const endIdx = endCandidates.length > 0 ? Math.min(...endCandidates) : src.length;
        const body = src.slice(sigIdx, endIdx);
        expect(body, `${method} must delegate to executeGuardedRouterWrite`).toContain(
          'executeGuardedRouterWrite('
        );
      }
    }

    // Behavioral check: pointing at a live router directory path without a valid ApprovalToken
    // MUST fail closed BEFORE openDb is ever called (0 DB opens across all 4 methods)
    const liveCandidateDir = liveRouterDirs()[0] ?? os.homedir();
    const fakeLiveNinePath = path.join(liveCandidateDir, 'never-open-9router.sqlite');
    const fakeLiveOmniPath = path.join(liveCandidateDir, 'never-open-omniroute.sqlite');
    const stateDir = path.join(tmpDir, 'state');
    fs.mkdirSync(stateDir, { recursive: true });

    const nineOpenSpy = vi.fn(() => {
      throw new Error('DB_MUST_NOT_OPEN');
    });
    const omniOpenSpy = vi.fn(() => {
      throw new Error('DB_MUST_NOT_OPEN');
    });

    const nine = new NineRouterAdapter({
      dbPath: fakeLiveNinePath,
      isolated: true,
      openDriver: nineOpenSpy as never,
    });
    const omni = new OmniRouteAdapter({
      dbPath: fakeLiveOmniPath,
      isolated: true,
      openDriver: omniOpenSpy as never,
    });

    const dummyPlan: Plan = {
      id: 'plan-m1',
      createdAt: new Date().toISOString(),
      target: 'test',
      additions: [],
      modifications: [],
      deletions: [],
      reasons: {},
    };
    const dummySnap: Snapshot = {
      id: 'snap-m1',
      timestamp: new Date().toISOString(),
      target: 'test',
      combos: [],
    };
    const badAudit = {
      operation: 'm1-check',
      planHash: 'hash-m1',
      source: 'test',
      build: '1.0.0',
      stateDir,
      approvalToken: `${'a'.repeat(64)}.${'b'.repeat(64)}`,
    };

    await expect(nine.applyPlan(dummyPlan, badAudit)).rejects.toThrow(/APPROVAL_TOKEN_REQUIRED/);
    await expect(nine.rollback(dummySnap, badAudit)).rejects.toThrow(/APPROVAL_TOKEN_REQUIRED/);
    await expect(omni.applyPlan(dummyPlan, badAudit)).rejects.toThrow(/APPROVAL_TOKEN_REQUIRED/);
    await expect(omni.rollback(dummySnap, badAudit)).rejects.toThrow(/APPROVAL_TOKEN_REQUIRED/);

    expect(nineOpenSpy).toHaveBeenCalledTimes(0);
    expect(omniOpenSpy).toHaveBeenCalledTimes(0);
  });

  it('M1b (PR105-M3): appendApplyReceipt requires all 4 provenance fields (build, operation, source, sourceOrigin) on new receipts while readApplyHistory still reads legacy on-disk receipts', () => {
    const stateDir = path.join(tmpDir, 'provenance-state');
    fs.mkdirSync(stateDir, { recursive: true });

    const validNewInput = {
      target: 'router:omniroute/OmniCombo',
      planHash: 'hash-c74-prov',
      appliedAt: '2026-12-04T12:00:00.000Z',
      appliedAtLevel: 'propose' as const,
      authorizedVia: 'interactive-tty' as const,
      success: true,
      readBackVerified: true,
      readBackLevel: 'db-only',
      rolledBack: false,
      snapshotOrBackupRef: 'snap-c74',
      build: '@routersync/cli@1.0.0',
      operation: 'c74-test',
      source: 'routersync-cli',
      sourceOrigin: 'verified' as const,
    };

    for (const missingKey of ['build', 'operation', 'source', 'sourceOrigin'] as const) {
      const incomplete = { ...validNewInput };
      delete (incomplete as Record<string, unknown>)[missingKey];
      expect(
        () => appendApplyReceipt(stateDir, incomplete),
        `missing ${missingKey} must throw ConsentValidationError`
      ).toThrow(ConsentValidationError);
    }

    const ok = appendApplyReceipt(stateDir, validNewInput);
    expect(ok.build).toBe('@routersync/cli@1.0.0');
    expect(ok.operation).toBe('c74-test');
    expect(ok.source).toBe('routersync-cli');
    expect(ok.sourceOrigin).toBe('verified');

    // Legacy receipts already persisted on disk before C74 remain readable by readApplyHistory
    const legacyStateDir = path.join(tmpDir, 'legacy-disk-state');
    fs.mkdirSync(legacyStateDir, { recursive: true });
    const signingKey = ensureConsentSigningKey(legacyStateDir);
    const legacyReceipts = [
      {
        receiptId: 'legacy-receipt-0001',
        target: 'harness:hermes',
        planHash: 'legacy-hash',
        appliedAt: '2026-11-20T00:00:00.000Z',
        appliedAtLevel: 'propose',
        authorizedVia: 'interactive-tty',
        success: true,
        readBackVerified: true,
        readBackLevel: 'file',
        rolledBack: false,
        snapshotOrBackupRef: 'legacy.bak',
      },
    ];
    const updatedAt = '2026-11-20T00:00:01.000Z';
    const hmacSha256 = computeHmacSha256Hex(
      signingKey,
      canonicalJsonStringify({ version: 1, updatedAt, receipts: legacyReceipts })
    );
    fs.writeFileSync(
      path.join(legacyStateDir, 'apply-history.json'),
      JSON.stringify({ version: 1, updatedAt, receipts: legacyReceipts, hmacSha256 }, null, 2),
      'utf8'
    );
    const loadedLegacy = readApplyHistory(legacyStateDir);
    expect(loadedLegacy.valid).toBe(true);
    expect(loadedLegacy.receipts).toHaveLength(1);
  });

  it('M2 (PR107-M2): runTickCommand rotates oversized tick.log (>= 5 MiB) to tick.log.1 before appending new tick line', async () => {
    const stateDir = path.join(tmpDir, 'tick-rot-state');
    fs.mkdirSync(stateDir, { recursive: true });
    const tickLogPath = path.join(stateDir, 'tick.log');
    const rotatedPath = `${tickLogPath}.1`;

    // Pre-populate tick.log right at MAX_TICK_LOG_BYTES (5 MiB)
    const oversizedMarker = 'OLD-TICK-MARKER-LINE\n';
    const padLen = MAX_TICK_LOG_BYTES - Buffer.byteLength(oversizedMarker, 'utf8') + 16;
    fs.writeFileSync(tickLogPath, oversizedMarker + 'x'.repeat(padLen), 'utf8');
    expect(fs.statSync(tickLogPath).size).toBeGreaterThanOrEqual(MAX_TICK_LOG_BYTES);

    const dbPath = path.join(tmpDir, 'nine-rot.sqlite');
    const db = openBetterSqlite3(dbPath, { restrictToDir: tmpDir });
    db.exec('CREATE TABLE _meta (key TEXT PRIMARY KEY, value TEXT)');
    db.prepare('INSERT INTO _meta (key, value) VALUES (?, ?)').run(
      'appVersion',
      NINE_ROUTER_EXPECTED_APP_VERSION
    );
    db.exec('CREATE TABLE keyValue (namespace TEXT, key TEXT, value TEXT)');
    db.exec('CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT)');
    db.exec(
      'CREATE TABLE providerConnections (id TEXT PRIMARY KEY, provider TEXT, name TEXT, authType TEXT, isActive INTEGER, apiKey TEXT, providerSpecificData TEXT, data TEXT)'
    );
    db.exec('CREATE TABLE providerNodes (id TEXT PRIMARY KEY, data TEXT)');
    db.exec(
      'CREATE TABLE combos (id TEXT PRIMARY KEY, name TEXT, models TEXT, data TEXT, kind TEXT, sortOrder INTEGER, createdAt TEXT, updatedAt TEXT)'
    );
    db.close();

    setConfiguredRouterDbPaths({
      '9router': dbPath,
      omniroute: path.join(tmpDir, 'omni-rot.sqlite'),
    });

    const configPath = path.join(tmpDir, 'routersync-rot.yaml');
    fs.writeFileSync(
      configPath,
      [
        'version: 1',
        'routers:',
        '  - id: nine',
        '    adapter: 9router',
        '    isolated: true',
        '    db:',
        `      path: "${dbPath.replace(/\\/g, '/')}"`,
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
        homeDir: path.join(tmpDir, 'empty-home'),
        mode: 'observe',
        nowMs: Date.parse('2026-12-04T12:00:00.000Z'),
        fetchFn: mockFetch as unknown as typeof fetch,
      });
    } finally {
      logSpy.mockRestore();
    }

    expect(fs.existsSync(rotatedPath), 'tick.log.1 must be created by runTickCommand').toBe(true);
    expect(fs.statSync(rotatedPath).size).toBeGreaterThanOrEqual(MAX_TICK_LOG_BYTES);
    expect(fs.readFileSync(rotatedPath, 'utf8').startsWith(oversizedMarker)).toBe(true);

    const freshLog = fs.readFileSync(tickLogPath, 'utf8');
    expect(Buffer.byteLength(freshLog, 'utf8')).toBeLessThan(64 * 1024);
    expect(freshLog).toContain('mode=observe');
  });

  it('M3 (PR107-M3): applyStepRemovals on OmniRoute backfills data.name = row.name when combos.data initially lacks name', () => {
    const omniDbPath = path.join(tmpDir, 'omni-m3.sqlite');
    const stateDir = path.join(tmpDir, 'omni-m3-state');
    fs.mkdirSync(stateDir, { recursive: true });

    const db = openBetterSqlite3(omniDbPath, { restrictToDir: tmpDir });
    db.exec(`
      CREATE TABLE combos (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL UNIQUE,
        data TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        sort_order INTEGER NOT NULL DEFAULT 0,
        system_message TEXT DEFAULT NULL
      );
    `);
    // Seed row WITHOUT "name" inside data JSON
    db.prepare(
      'INSERT INTO combos (id, name, data, created_at, updated_at, sort_order, system_message) VALUES (?, ?, ?, ?, ?, ?, ?)'
    ).run(
      'combo-no-name-1',
      'OmniLegacyMissingName',
      JSON.stringify({
        models: ['openai/gpt-4.1', 'openai/gpt-4o-legacy'],
        strategy: 'priority',
      }),
      '2026-12-01T00:00:00.000Z',
      '2026-12-01T00:00:00.000Z',
      0,
      null
    );
    db.close();

    setConfiguredRouterDbPaths({ omniroute: omniDbPath });

    const tok = issueSandboxTestApprovalToken({
      stateDir,
      targetPaths: [omniDbPath],
      planHash: 'plan-m3-backfill',
      targets: ['router:omniroute/OmniLegacyMissingName'],
    });

    const outcome = applyStepRemovals(
      'omniroute',
      [
        {
          id: 'combo-no-name-1',
          name: 'OmniLegacyMissingName',
          remove: ['openai/gpt-4o-legacy'],
        },
      ],
      {
        operation: 'sync-removal',
        planHash: 'plan-m3-backfill',
        source: 'routersync-cli',
        build: '@routersync/cli@1.0.0',
        stateDir,
        approvalToken: tok.token,
        targets: ['router:omniroute/OmniLegacyMissingName'],
      }
    );

    expect(outcome.errors).toEqual([]);
    expect(outcome.before['OmniLegacyMissingName']).toBe(2);
    expect(outcome.after['OmniLegacyMissingName']).toBe(1);

    const checkDb = openBetterSqlite3(omniDbPath, { readOnly: true });
    try {
      const row = checkDb
        .prepare('SELECT name, data FROM combos WHERE id = ?')
        .get('combo-no-name-1') as { name: string; data: string };
      const parsedData = JSON.parse(row.data) as Record<string, unknown>;
      expect(parsedData['name']).toBe('OmniLegacyMissingName');
      expect(parsedData['models']).toEqual(['openai/gpt-4.1']);
      expect(parsedData['strategy']).toBe('priority');
    } finally {
      checkDb.close();
    }
  });

  it('M4 (PR108-M3): readLockPayloadWithInitGrace and tryAcquireTickLock treat newly created 0-byte lock files within graceMs as initializing (never unlinking as orphan)', () => {
    const lockStateDir = path.join(tmpDir, 'cas-grace-state');
    fs.mkdirSync(lockStateDir, { recursive: true });

    const zeroCasPath = path.join(lockStateDir, 'zero.lock.cas');
    fs.writeFileSync(zeroCasPath, '', 'utf8');
    expect(fs.statSync(zeroCasPath).size).toBe(0);

    const graceRes = readLockPayloadWithInitGrace(zeroCasPath, 5_000);
    expect(graceRes).toEqual({ payload: null, initializing: true });
    expect(fs.existsSync(zeroCasPath)).toBe(true);

    // Also verify tryAcquireTickLock respects initializing: true on a fresh 0-byte tick.lock
    const tickLockPath = path.join(lockStateDir, 'tick.lock');
    fs.writeFileSync(tickLockPath, '', 'utf8');
    const acquireRes = tryAcquireTickLock(lockStateDir, process.pid + 9999);
    expect(acquireRes.acquired).toBe(false);
    expect(acquireRes.staleRecovered).toBe(false);
    expect(fs.existsSync(tickLockPath)).toBe(true);
    expect(fs.statSync(tickLockPath).size).toBe(0);

    // Once mtime is older than graceMs, readLockPayloadWithInitGrace returns initializing: false
    const oldTimeSec = (Date.now() - 10_000) / 1000;
    fs.utimesSync(zeroCasPath, oldTimeSec, oldTimeSec);
    const expiredGraceRes = readLockPayloadWithInitGrace(zeroCasPath, 5_000);
    expect(expiredGraceRes).toEqual({ payload: null, initializing: false });

    // Also verify compareAndSwapTickLock returns false without unlinking a fresh 0-byte tick.lock.cas
    // (we use a short timeout check by pre-creating tick.lock and fresh 0-byte tick.lock.cas)
    fs.writeFileSync(
      tickLockPath,
      JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }) + '\n',
      'utf8'
    );
    const realCasPath = path.join(lockStateDir, 'tick.lock.cas');
    fs.writeFileSync(realCasPath, '', 'utf8');
    const casSwapped = compareAndSwapTickLock(
      lockStateDir,
      { expectedPids: [process.pid] },
      { pid: process.pid, startedAt: new Date().toISOString() }
    );
    expect(casSwapped).toBe(false);
    expect(fs.existsSync(realCasPath), 'fresh 0-byte tick.lock.cas must NOT be unlinked').toBe(true);
  });

  it('M5 (PR109-M3): runVerifyPhase isolates L3 deprecation notices from groq.com, together.ai, fireworks.ai, and sambanova.ai so other provider prefixes are never cross-tainted', async () => {
    const verifyStateDir = path.join(tmpDir, 'verify-m5-state');
    fs.mkdirSync(verifyStateDir, { recursive: true });
    const nowMs = Date.parse('2026-12-04T12:00:00.000Z');

    // Pre-seed fresh L2 and L3 caches inside verifyStateDir so runVerifyPhase uses exact controlled notices
    const nowIso = new Date(nowMs).toISOString();
    fs.writeFileSync(
      path.join(verifyStateDir, 'l2-cache.json'),
      JSON.stringify({
        version: 1,
        updatedAt: nowIso,
        etagOpenRouter: null,
        etagModelsDev: null,
        models: {
          'llama-3.3-70b-versatile': { id: 'llama-3.3-70b-versatile', source: 'openrouter' },
          'Qwen2.5-72B-Instruct': { id: 'Qwen2.5-72B-Instruct', source: 'openrouter' },
          'deepseek-r1': { id: 'deepseek-r1', source: 'openrouter' },
          'Meta-Llama-3.1-8B-Instruct': { id: 'Meta-Llama-3.1-8B-Instruct', source: 'openrouter' },
        },
      }),
      'utf8'
    );

    fs.writeFileSync(
      path.join(verifyStateDir, 'l3-cache.json'),
      JSON.stringify({
        version: 1,
        updatedAt: nowIso,
        sourceHashes: {},
        notices: [
          {
            sourceId: 'groq-deprecations',
            url: 'https://console.groq.com/docs/deprecations',
            title: 'llama-3.3-70b-versatile | Shutdown date 2026-11-01',
            noticeType: 'deprecated',
            date: '2026-11-01',
            modelMatches: ['llama-3.3-70b-versatile'],
            shutdownDate: '2026-11-01',
          },
          {
            sourceId: 'together-deprecations',
            url: 'https://docs.together.ai/docs/deprecations',
            title: 'Qwen2.5-72B-Instruct | Shutdown date 2026-11-01',
            noticeType: 'deprecated',
            date: '2026-11-01',
            modelMatches: ['Qwen2.5-72B-Instruct'],
            shutdownDate: '2026-11-01',
          },
          {
            sourceId: 'fireworks-deprecations',
            url: 'https://docs.fireworks.ai/deprecations',
            title: 'deepseek-r1 | Shutdown date 2026-11-01',
            noticeType: 'deprecated',
            date: '2026-11-01',
            modelMatches: ['deepseek-r1'],
            shutdownDate: '2026-11-01',
          },
          {
            sourceId: 'sambanova-deprecations',
            url: 'https://docs.sambanova.ai/deprecations',
            title: 'Meta-Llama-3.1-8B-Instruct | Shutdown date 2026-11-01',
            noticeType: 'deprecated',
            date: '2026-11-01',
            modelMatches: ['Meta-Llama-3.1-8B-Instruct'],
            shutdownDate: '2026-11-01',
          },
        ],
      }),
      'utf8'
    );

    const res = await runVerifyPhase({
      stateDir: verifyStateDir,
      nowMs,
      models: [
        // Matching gateway prefixes -> SHOULD attach L3 notice
        { prefix: 'groq', id: 'llama-3.3-70b-versatile', l1Status: 200, l1Exists: true },
        { prefix: 'together', id: 'Qwen2.5-72B-Instruct', l1Status: 200, l1Exists: true },
        { prefix: 'fireworks', id: 'deepseek-r1', l1Status: 200, l1Exists: true },
        { prefix: 'sambanova', id: 'Meta-Llama-3.1-8B-Instruct', l1Status: 200, l1Exists: true },
        // Non-matching provider prefixes with identical model IDs -> MUST NOT attach L3 notice!
        { prefix: 'openrouter', id: 'llama-3.3-70b-versatile', l1Status: 200, l1Exists: true },
        { prefix: 'nvidia', id: 'Qwen2.5-72B-Instruct', l1Status: 200, l1Exists: true },
        { prefix: 'cerebras', id: 'deepseek-r1', l1Status: 200, l1Exists: true },
        { prefix: 'huggingface', id: 'Meta-Llama-3.1-8B-Instruct', l1Status: 200, l1Exists: true },
      ],
    });

    const byStep = new Map(res.records.map((r) => [r.fullStep, r]));

    expect(byStep.get('groq/llama-3.3-70b-versatile')?.l3.hasNotice).toBe(true);
    expect(byStep.get('groq/llama-3.3-70b-versatile')?.l3.noticeType).toBe('deprecated');
    expect(byStep.get('together/Qwen2.5-72B-Instruct')?.l3.hasNotice).toBe(true);
    expect(byStep.get('together/Qwen2.5-72B-Instruct')?.l3.noticeType).toBe('deprecated');
    expect(byStep.get('fireworks/deepseek-r1')?.l3.hasNotice).toBe(true);
    expect(byStep.get('fireworks/deepseek-r1')?.l3.noticeType).toBe('deprecated');
    expect(byStep.get('sambanova/Meta-Llama-3.1-8B-Instruct')?.l3.hasNotice).toBe(true);
    expect(byStep.get('sambanova/Meta-Llama-3.1-8B-Instruct')?.l3.noticeType).toBe('deprecated');

    expect(byStep.get('openrouter/llama-3.3-70b-versatile')?.l3.hasNotice).toBe(false);
    expect(byStep.get('openrouter/llama-3.3-70b-versatile')?.label).toBe('ĐÃ-XÁC-NHẬN-CÒN');

    expect(byStep.get('nvidia/Qwen2.5-72B-Instruct')?.l3.hasNotice).toBe(false);
    expect(byStep.get('nvidia/Qwen2.5-72B-Instruct')?.label).toBe('ĐÃ-XÁC-NHẬN-CÒN');

    expect(byStep.get('cerebras/deepseek-r1')?.l3.hasNotice).toBe(false);
    expect(byStep.get('cerebras/deepseek-r1')?.label).toBe('ĐÃ-XÁC-NHẬN-CÒN');

    expect(byStep.get('huggingface/Meta-Llama-3.1-8B-Instruct')?.l3.hasNotice).toBe(false);
    expect(byStep.get('huggingface/Meta-Llama-3.1-8B-Instruct')?.label).toBe('ĐÃ-XÁC-NHẬN-CÒN');
  });
});
