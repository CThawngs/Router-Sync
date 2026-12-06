/**
 * packages/cli/test/apply-plan-static.test.ts
 *
 * Hermetic Red-First & integration suite for PR-A (`routersync apply-plan`).
 * Strictly isolated inside `os.tmpdir()` (`rs-c93-pra-*`) with zero touches to
 * live router databases, live state directories, or repository dist artifacts.
 *
 * Covers:
 *  - T1a/b/c: planHash lock & raw JSON tamper detection (kills PRA-M01, PRA-M02)
 *  - T2a/b/c: missing/shifted target step & cross-router atomicity (kills PRA-M03)
 *  - T3a/b/c: comboContentHash drift, UUID mismatch, in-tx TOCTOU (kills PRA-M05, PRA-M06)
 *  - T3d (1/2/3): C93 §2.1 live WAL uncheckpointed drift (`wal_autocheckpoint = 0`,
 *    proving `?immutable=1` reads stale data while `mode=ro` & `BEGIN IMMEDIATE` catch `-wal`) (kills PRA-M15)
 *  - T4a/b/c: non-TTY matrix, env-var bypass matrix (in-process + subprocess), CLI unknown flags,
 *    and path-bound ApprovalToken swap rejection (kills PRA-M07, PRA-M08, PRA-M09)
 *  - T5a/b/c: zero canary secret leakage across stdout/stderr/errors/JSON/receipts (kills PRA-M13)
 *  - T6a/b/c/d/e: R5 integer gate boundaries (60 vs 61, 25% vs >25%, 72 multi-combo),
 *    DUP index-exact removal preserving `weight`, ordered read-back + auto-rollback compensation,
 *    and byte-exact `routersync undo` across 9router & omniroute (kills PRA-M04, PRA-M10..M12, PRA-M14)
 *  - T6f: C93 §2.4 combined 765-step boundary (`"764"` and `"766"` rejected with exitCode=2,
 *    0 writes, 0 backups; `"765"` + `"chay"` succeeds `962 -> 197`) (kills PRA-M17)
 *  - T-EOL-410 (1/2/3/4): C93 §2.2 strict `EOL-410` enum + `{ httpStatus: 410, eolDate }` evidence
 *    and distinct `EOL-410` preview/JSON table rendering (kills PRA-M16)
 *  - T-INV-1/2/3: read-only preview zero-mutation, `MIN_STEPS = 2`, and `/^test-\d+$/i` exclusion
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  APPROVAL_TOKENS_FILENAME,
  canonicalJsonStringify,
  containsSecretLikeContent,
  openBetterSqlite3,
  readApplyHistory,
} from '@routersync/core';
import { clearInstalledRouterDbPaths } from '../src/config/loader.js';
import {
  computeComboContentHash,
  detectDirectWriteDrift,
  extractOrderedComboSteps,
} from '../src/sync/combo-content-hash.js';
import {
  applyStepRemovals,
  diffFenceTables,
  mintCliHumanConfirmedToken,
  tableFenceDetail,
  verifyOrderedStepsReadBack,
} from '../src/sync/write.js';
import {
  openWalSafeReadOnlySqlite,
  validateAndVerifyStaticPlan,
  type StaticPlanCombo,
  type StaticPlanFile,
  type StaticPlanRemovalItem,
} from '../src/sync/static-plan.js';
import { runApplyPlanCommand } from '../src/commands/sync/apply-plan-cli.js';
import { runUndoCommand } from '../src/commands/sync/sync-cli.js';

const requireCjs = createRequire(import.meta.url);
const hereDir = path.dirname(fileURLToPath(import.meta.url));
const cliDistEntry = path.resolve(hereDir, '../dist/index.js');

interface SqliteUriHandle {
  prepare(sql: string): { get(...params: unknown[]): Record<string, unknown> | undefined };
  close(): void;
}

function openNodeSqliteImmutableUri(dbPath: string): SqliteUriHandle {
  const { DatabaseSync } = requireCjs('node:sqlite') as {
    DatabaseSync: new (uri: string, opts?: { open?: boolean; readOnly?: boolean }) => SqliteUriHandle;
  };
  const uri = `${pathToFileURL(dbPath).href}?immutable=1`;
  try {
    return new DatabaseSync(uri, { open: true, readOnly: true });
  } catch {
    return new DatabaseSync(uri, { open: true });
  }
}

interface BetterSqliteRawHandle {
  pragma(sql: string): unknown;
  prepare(sql: string): {
    run(...params: unknown[]): unknown;
    get(...params: unknown[]): Record<string, unknown> | undefined;
  };
  close(): void;
}

function openRawBetterSqliteWrite(dbPath: string): BetterSqliteRawHandle {
  const Database = requireCjs('better-sqlite3') as new (
    file: string,
    opts?: Record<string, unknown>
  ) => BetterSqliteRawHandle;
  return new Database(dbPath);
}

interface PraSandboxFixture {
  tmpRoot: string;
  stateDir: string;
  syncStateDir: string;
  backupsDir: string;
  nineDbPath: string;
  omniDbPath: string;
  configPath: string;
  planFilePath: string;
  preNineFileSha256: string;
  preOmniFileSha256: string;
  preNineCombosSha256: string;
  preOmniCombosSha256: string;
}

const ENV_KEYS_TO_SCRUB = [
  'CI',
  'GITHUB_ACTIONS',
  'ROUTERSYNC_CONFIRM',
  'ROUTERSYNC_SYNC_CONFIRM',
  'ROUTERSYNC_TEST_FAST',
  'ROUTERSYNC_TEST_CONFIRM',
  'ROUTERSYNC_ALLOW_LIVE_HOME_WRITE',
  'ROUTERSYNC_ALLOW_LIVE_ROUTER_WRITE',
  'ROUTERSYNC_LIVE_WRITE_TOKEN',
  'ROUTERSYNC_AUTO_APPROVE',
  'ROUTERSYNC_PRUNE_BACKUPS',
  'ROUTERSYNC_CONFIG',
  'OMNIROUTE_API_KEY',
  'OPENAI_API_KEY',
] as const;

function sha256Hex(data: Buffer | string): string {
  return crypto.createHash('sha256').update(data).digest('hex').toLowerCase();
}

function flipLastHexChar(hash64: string): string {
  const last = hash64.slice(-1).toLowerCase();
  const next = last === '0' ? '1' : '0';
  return `${hash64.slice(0, -1)}${next}`;
}

function initNineRouterDb(
  dbPath: string,
  combos: Array<{
    id: string;
    name: string;
    modelsJson: string;
    createdAt?: string;
    updatedAt?: string;
  }>
): void {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  fs.rmSync(dbPath, { force: true });
  fs.rmSync(`${dbPath}-wal`, { force: true });
  fs.rmSync(`${dbPath}-shm`, { force: true });
  const db = openBetterSqlite3(dbPath, { allowLiveDbWrite: true });
  try {
    db.exec(`
      CREATE TABLE combos (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        models TEXT NOT NULL,
        createdAt TEXT NOT NULL,
        updatedAt TEXT NOT NULL,
        kind TEXT
      );
      CREATE TABLE settings (
        id INTEGER PRIMARY KEY,
        data TEXT NOT NULL
      );
      CREATE TABLE providerConnections (
        id TEXT PRIMARY KEY,
        provider TEXT,
        name TEXT,
        authType TEXT,
        isActive INTEGER,
        data TEXT
      );
      CREATE TABLE providerNodes (
        id TEXT PRIMARY KEY,
        data TEXT
      );
    `);
    db.prepare('INSERT INTO settings (id, data) VALUES (?, ?)').run(
      1,
      JSON.stringify({ comboStrategies: { default: 'priority' } })
    );
    const ins = db.prepare(
      'INSERT INTO combos (id, name, models, createdAt, updatedAt, kind) VALUES (?, ?, ?, ?, ?, ?)'
    );
    for (const c of combos) {
      const ts = c.updatedAt ?? '2026-12-05T10:00:00.000Z';
      ins.run(c.id, c.name, c.modelsJson, c.createdAt ?? ts, ts, 'custom');
    }
  } finally {
    db.close();
  }
}

function initOmniRouteDb(
  dbPath: string,
  combos: Array<{
    id: string;
    name: string;
    dataJson: string;
    createdAt?: string;
    updatedAt?: string;
    sortOrder?: number;
  }>
): void {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  fs.rmSync(dbPath, { force: true });
  fs.rmSync(`${dbPath}-wal`, { force: true });
  fs.rmSync(`${dbPath}-shm`, { force: true });
  const db = openBetterSqlite3(dbPath, { allowLiveDbWrite: true });
  try {
    db.exec(`
      CREATE TABLE combos (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        data TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        sort_order INTEGER NOT NULL,
        system_message TEXT NOT NULL
      );
      CREATE TABLE provider_connections (
        id TEXT PRIMARY KEY,
        provider TEXT,
        name TEXT,
        auth_type TEXT,
        is_active INTEGER,
        api_key TEXT,
        provider_specific_data TEXT
      );
      CREATE TABLE provider_nodes (
        id TEXT PRIMARY KEY,
        prefix TEXT,
        base_url TEXT
      );
    `);
    const ins = db.prepare(
      'INSERT INTO combos (id, name, data, created_at, updated_at, sort_order, system_message) VALUES (?, ?, ?, ?, ?, ?, ?)'
    );
    combos.forEach((c, idx) => {
      const ts = c.updatedAt ?? '2026-12-05T10:00:00.000Z';
      ins.run(c.id, c.name, c.dataJson, c.createdAt ?? ts, ts, c.sortOrder ?? idx, '');
    });
  } finally {
    db.close();
  }
}

function hashCombosTableRows(dbPath: string): string {
  const db = openBetterSqlite3(dbPath, { readOnly: true, busyTimeoutMs: 5000 });
  try {
    const rows = db.prepare('SELECT * FROM combos ORDER BY id ASC').all();
    return sha256Hex(canonicalJsonStringify(rows));
  } finally {
    db.close();
  }
}

function refreshFixtureBaselineHashes(fx: PraSandboxFixture): void {
  fx.preNineFileSha256 = sha256Hex(fs.readFileSync(fx.nineDbPath));
  fx.preOmniFileSha256 = sha256Hex(fs.readFileSync(fx.omniDbPath));
  fx.preNineCombosSha256 = hashCombosTableRows(fx.nineDbPath);
  fx.preOmniCombosSha256 = hashCombosTableRows(fx.omniDbPath);
}

function assertZeroMutations(fx: PraSandboxFixture): void {
  expect(sha256Hex(fs.readFileSync(fx.nineDbPath))).toBe(fx.preNineFileSha256);
  expect(sha256Hex(fs.readFileSync(fx.omniDbPath))).toBe(fx.preOmniFileSha256);
  expect(hashCombosTableRows(fx.nineDbPath)).toBe(fx.preNineCombosSha256);
  expect(hashCombosTableRows(fx.omniDbPath)).toBe(fx.preOmniCombosSha256);

  if (fs.existsSync(fx.backupsDir)) {
    const sqliteBackups = fs
      .readdirSync(fx.backupsDir)
      .filter((f) => f.endsWith('.sqlite'));
    expect(sqliteBackups).toEqual([]);
  }

  const tokenStorePath = path.join(fx.stateDir, APPROVAL_TOKENS_FILENAME);
  if (fs.existsSync(tokenStorePath)) {
    const parsed = JSON.parse(fs.readFileSync(tokenStorePath, 'utf8')) as { tokens?: unknown[] };
    expect(parsed.tokens ?? []).toEqual([]);
  }

  const history = readApplyHistory(fx.stateDir);
  expect(history.receipts).toEqual([]);
}

function buildPlanCombo(params: {
  router: '9router' | 'omniroute';
  comboId: string;
  comboName: string;
  stepsBefore: string[];
  removals: StaticPlanRemovalItem[];
}): StaticPlanCombo {
  const removedIdx = new Set(params.removals.map((r) => r.indexBefore));
  const stepsAfter = params.stepsBefore.filter((_, idx) => !removedIdx.has(idx));
  return {
    router: params.router,
    comboId: params.comboId,
    comboName: params.comboName,
    preComboSha256: computeComboContentHash({
      router: params.router,
      name: params.comboName,
      models: params.stepsBefore,
    }),
    postComboSha256: computeComboContentHash({
      router: params.router,
      name: params.comboName,
      models: stepsAfter,
    }),
    stepsBefore: params.stepsBefore,
    stepsAfter,
    removals: params.removals,
  };
}

function finalizeStaticPlan(combos: StaticPlanCombo[]): StaticPlanFile {
  const bodyWithoutHash = {
    schemaVersion: 1 as const,
    combos,
  };
  const planHash = sha256Hex(canonicalJsonStringify(bodyWithoutHash));
  return {
    schemaVersion: 1,
    planHash,
    combos,
  };
}

function writePlanJson(filePath: string, plan: unknown): string {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const text = `${JSON.stringify(plan, null, 2)}\n`;
  fs.writeFileSync(filePath, text, 'utf8');
  return text;
}

function setTtyState(stdinTty: boolean | undefined, stdoutTty: boolean | undefined): void {
  Object.defineProperty(process.stdin, 'isTTY', { value: stdinTty, configurable: true });
  Object.defineProperty(process.stdout, 'isTTY', { value: stdoutTty, configurable: true });
}

function makePromptFeeder(answers: readonly string[]): {
  promptLine: (prompt: string) => Promise<string>;
  promptsSeen: string[];
} {
  const promptsSeen: string[] = [];
  let cursor = 0;
  return {
    promptsSeen,
    promptLine: async (prompt: string): Promise<string> => {
      promptsSeen.push(prompt);
      const next = answers[cursor] ?? '';
      cursor += 1;
      return next;
    },
  };
}

describe('PR-A static plan apply (`routersync apply-plan`)', () => {
  let fx: PraSandboxFixture;
  const savedEnv: Record<string, string | undefined> = {};
  const origStdinTty = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');
  const origStdoutTty = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY');

  beforeEach(() => {
    for (const k of [
      ...ENV_KEYS_TO_SCRUB,
      'ROUTERSYNC_STATE_DIR',
      'ROUTERSYNC_SYNC_STATE_DIR',
      'LOCALAPPDATA',
      'XDG_STATE_HOME',
      'ROUTERSYNC_9ROUTER_DB',
      'ROUTERSYNC_OMNIROUTE_DB',
      'VITEST',
    ]) {
      savedEnv[k] = process.env[k];
    }
    for (const k of ENV_KEYS_TO_SCRUB) {
      delete process.env[k];
    }
    process.exitCode = 0;
    clearInstalledRouterDbPaths();

    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'rs-c93-pra-'));
    const localAppData = path.join(tmpRoot, 'localappdata');
    const stateDir = path.join(tmpRoot, 'state');
    const syncStateDir = path.join(localAppData, 'routersync');
    const backupsDir = path.join(syncStateDir, 'backups');
    const nineDbPath = path.join(tmpRoot, 'dbs', '9router', 'data.sqlite');
    const omniDbPath = path.join(tmpRoot, 'dbs', 'omniroute', 'storage.sqlite');
    const configPath = path.join(tmpRoot, 'appdata', 'routersync', 'config.yaml');
    const planFilePath = path.join(tmpRoot, 'plans', 'static-plan.json');

    process.env['ROUTERSYNC_STATE_DIR'] = stateDir;
    process.env['ROUTERSYNC_SYNC_STATE_DIR'] = syncStateDir;
    process.env['LOCALAPPDATA'] = localAppData;
    process.env['XDG_STATE_HOME'] = localAppData;
    process.env['ROUTERSYNC_9ROUTER_DB'] = nineDbPath;
    process.env['ROUTERSYNC_OMNIROUTE_DB'] = omniDbPath;

    const nineModels = [
      'groq/llama-3.3-70b',
      'openrouter/free-alpha',
      'openai/paid-gpt4',
      'nvidia/nemotron-4-340b',
      'groq/mixtral-8x7b',
      'mistral/codestral-free',
    ];
    const omniModels = [
      { model: 'groq/llama-3.3-70b', weight: 1 },
      { model: 'openrouter/free-beta', weight: 1 },
      { model: 'openai/paid-gpt4o', weight: 1 },
      { model: 'nvidia/llama-3.1-nemotron-70b', weight: 1 },
      { model: 'groq/gemma2-9b', weight: 1 },
    ];

    initNineRouterDb(nineDbPath, [
      {
        id: '9r-dev-id-001',
        name: '9Router-Dev',
        modelsJson: JSON.stringify(nineModels, null, 2),
      },
    ]);
    initOmniRouteDb(omniDbPath, [
      {
        id: 'or-dev-id-001',
        name: 'OmniRoute-Dev',
        dataJson: JSON.stringify({
          name: 'OmniRoute-Dev',
          strategy: 'round-robin',
          managed: false,
          models: omniModels,
        }),
      },
    ]);

    fx = {
      tmpRoot,
      stateDir,
      syncStateDir,
      backupsDir,
      nineDbPath,
      omniDbPath,
      configPath,
      planFilePath,
      preNineFileSha256: '',
      preOmniFileSha256: '',
      preNineCombosSha256: '',
      preOmniCombosSha256: '',
    };
    refreshFixtureBaselineHashes(fx);
    setTtyState(true, true);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    clearInstalledRouterDbPaths();
    process.exitCode = 0;
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    if (origStdinTty) Object.defineProperty(process.stdin, 'isTTY', origStdinTty);
    else setTtyState(undefined, undefined);
    if (origStdoutTty) Object.defineProperty(process.stdout, 'isTTY', origStdoutTty);
    fs.rmSync(fx.tmpRoot, { recursive: true, force: true });
  });

  // ---------------------------------------------------------------------------
  // T1: planHash Lock & Tamper Detection (PRA-M01, PRA-M02)
  // ---------------------------------------------------------------------------
  describe('T1: planHash double-verification & body tamper lock', () => {
    it('T1a: rejects when --expected-plan-hash flips 64th hex char (PLAN_HASH_MISMATCH, 0 mutations)', async () => {
      const plan = finalizeStaticPlan([
        buildPlanCombo({
          router: '9router',
          comboId: '9r-dev-id-001',
          comboName: '9Router-Dev',
          stepsBefore: [
            'groq/llama-3.3-70b',
            'openrouter/free-alpha',
            'openai/paid-gpt4',
            'nvidia/nemotron-4-340b',
            'groq/mixtral-8x7b',
            'mistral/codestral-free',
          ],
          removals: [{ indexBefore: 2, modelId: 'openai/paid-gpt4', reason: 'PAID' }],
        }),
      ]);
      writePlanJson(fx.planFilePath, plan);
      const { promptLine } = makePromptFeeder(['chay']);

      await expect(
        runApplyPlanCommand({
          filePath: fx.planFilePath,
          expectedPlanHash: flipLastHexChar(plan.planHash),
          apply: true,
          stateDir: fx.stateDir,
          promptLine,
        })
      ).rejects.toThrow(/PLAN_HASH_MISMATCH/);

      assertZeroMutations(fx);
    });

    it('T1b: rejects tampered JSON body even when file.planHash === --expected-plan-hash (kills PRA-M01)', async () => {
      const plan = finalizeStaticPlan([
        buildPlanCombo({
          router: 'omniroute',
          comboId: 'or-dev-id-001',
          comboName: 'OmniRoute-Dev',
          stepsBefore: [
            'groq/llama-3.3-70b',
            'openrouter/free-beta',
            'openai/paid-gpt4o',
            'nvidia/llama-3.1-nemotron-70b',
            'groq/gemma2-9b',
          ],
          removals: [{ indexBefore: 2, modelId: 'openai/paid-gpt4o', reason: 'PAID' }],
        }),
      ]);
      const originalHash = plan.planHash;
      // Tamper body while keeping stale planHash === originalHash
      const tampered = structuredClone(plan);
      tampered.combos[0]!.removals[0] = {
        indexBefore: 1,
        modelId: 'openrouter/free-beta',
        reason: 'PU',
      };
      tampered.combos[0]!.stepsAfter = [
        'groq/llama-3.3-70b',
        'openai/paid-gpt4o',
        'nvidia/llama-3.1-nemotron-70b',
        'groq/gemma2-9b',
      ];
      tampered.combos[0]!.postComboSha256 = computeComboContentHash({
        router: 'omniroute',
        name: 'OmniRoute-Dev',
        models: tampered.combos[0]!.stepsAfter,
      });
      tampered.planHash = originalHash;
      writePlanJson(fx.planFilePath, tampered);

      const { promptLine } = makePromptFeeder(['chay']);
      await expect(
        runApplyPlanCommand({
          filePath: fx.planFilePath,
          expectedPlanHash: originalHash,
          apply: true,
          stateDir: fx.stateDir,
          promptLine,
        })
      ).rejects.toThrow(/PLAN_HASH_MISMATCH/);

      assertZeroMutations(fx);
    });

    it('T1c: rejects empty or 16-char truncated --expected-plan-hash (INVALID_PLAN_HASH, kills PRA-M02)', async () => {
      const plan = finalizeStaticPlan([
        buildPlanCombo({
          router: '9router',
          comboId: '9r-dev-id-001',
          comboName: '9Router-Dev',
          stepsBefore: [
            'groq/llama-3.3-70b',
            'openrouter/free-alpha',
            'openai/paid-gpt4',
            'nvidia/nemotron-4-340b',
            'groq/mixtral-8x7b',
            'mistral/codestral-free',
          ],
          removals: [{ indexBefore: 2, modelId: 'openai/paid-gpt4', reason: 'PAID' }],
        }),
      ]);
      writePlanJson(fx.planFilePath, plan);

      await expect(
        runApplyPlanCommand({
          filePath: fx.planFilePath,
          expectedPlanHash: '',
          apply: true,
          stateDir: fx.stateDir,
        })
      ).rejects.toThrow(/INVALID_PLAN_HASH/);

      await expect(
        runApplyPlanCommand({
          filePath: fx.planFilePath,
          expectedPlanHash: plan.planHash.slice(0, 16),
          apply: true,
          stateDir: fx.stateDir,
        })
      ).rejects.toThrow(/INVALID_PLAN_HASH/);

      assertZeroMutations(fx);
    });
  });

  // ---------------------------------------------------------------------------
  // T2: Missing / Shifted Target Step & Cross-Router Atomicity (PRA-M03)
  // ---------------------------------------------------------------------------
  describe('T2: missing/shifted target step & cross-router atomicity', () => {
    it('T2a: rejects when target step was already removed from live SQLite (MISSING_TARGET_STEP, 0 writes)', async () => {
      const steps10 = Array.from({ length: 10 }, (_, i) =>
        i === 9 ? 'openai/paid-last' : `groq/free-step-${i}`
      );
      initOmniRouteDb(fx.omniDbPath, [
        {
          id: 'or-10',
          name: 'OmniRoute-Dev',
          dataJson: JSON.stringify({ name: 'OmniRoute-Dev', models: steps10 }),
        },
      ]);
      const plan = finalizeStaticPlan([
        buildPlanCombo({
          router: 'omniroute',
          comboId: 'or-10',
          comboName: 'OmniRoute-Dev',
          stepsBefore: steps10,
          removals: [{ indexBefore: 9, modelId: 'openai/paid-last', reason: 'PAID' }],
        }),
      ]);
      writePlanJson(fx.planFilePath, plan);

      // Mutate live DB to remove index 9 (leaving 9 steps) before running apply-plan
      initOmniRouteDb(fx.omniDbPath, [
        {
          id: 'or-10',
          name: 'OmniRoute-Dev',
          dataJson: JSON.stringify({ name: 'OmniRoute-Dev', models: steps10.slice(0, 9) }),
        },
      ]);
      refreshFixtureBaselineHashes(fx);

      await expect(
        runApplyPlanCommand({
          filePath: fx.planFilePath,
          expectedPlanHash: plan.planHash,
          apply: true,
          stateDir: fx.stateDir,
          promptLine: makePromptFeeder(['chay']).promptLine,
        })
      ).rejects.toThrow(/MISSING_TARGET_STEP/);

      assertZeroMutations(fx);
    });

    it('T2b: rejects when step count is unchanged but model at indexBefore changed (STEP_MISMATCH_AT_INDEX)', async () => {
      const steps10 = Array.from({ length: 10 }, (_, i) =>
        i === 4 ? 'openai/paid-alpha' : `groq/free-step-${i}`
      );
      initOmniRouteDb(fx.omniDbPath, [
        {
          id: 'or-10b',
          name: 'OmniRoute-Dev',
          dataJson: JSON.stringify({ name: 'OmniRoute-Dev', models: steps10 }),
        },
      ]);
      const plan = finalizeStaticPlan([
        buildPlanCombo({
          router: 'omniroute',
          comboId: 'or-10b',
          comboName: 'OmniRoute-Dev',
          stepsBefore: steps10,
          removals: [{ indexBefore: 4, modelId: 'openai/paid-alpha', reason: 'PAID' }],
        }),
      ]);
      writePlanJson(fx.planFilePath, plan);

      const replaced = [...steps10];
      replaced[4] = 'groq/live-free-beta';
      initOmniRouteDb(fx.omniDbPath, [
        {
          id: 'or-10b',
          name: 'OmniRoute-Dev',
          dataJson: JSON.stringify({ name: 'OmniRoute-Dev', models: replaced }),
        },
      ]);
      refreshFixtureBaselineHashes(fx);

      await expect(
        runApplyPlanCommand({
          filePath: fx.planFilePath,
          expectedPlanHash: plan.planHash,
          apply: true,
          stateDir: fx.stateDir,
          promptLine: makePromptFeeder(['chay']).promptLine,
        })
      ).rejects.toThrow(/STEP_MISMATCH_AT_INDEX/);

      assertZeroMutations(fx);
    });

    it('T2c: aborts globally across both routers when second router lacks target step (0 backups, 0 writes on 9router & omniroute)', async () => {
      const nineSteps = [
        'groq/llama-3.3-70b',
        'openrouter/free-alpha',
        'openai/paid-gpt4',
        'nvidia/nemotron-4-340b',
        'groq/mixtral-8x7b',
        'mistral/codestral-free',
      ];
      const omniSteps = [
        'groq/llama-3.3-70b',
        'openrouter/free-beta',
        'openai/paid-gpt4o',
        'nvidia/llama-3.1-nemotron-70b',
        'groq/gemma2-9b',
      ];
      const plan = finalizeStaticPlan([
        buildPlanCombo({
          router: '9router',
          comboId: '9r-dev-id-001',
          comboName: '9Router-Dev',
          stepsBefore: nineSteps,
          removals: [{ indexBefore: 2, modelId: 'openai/paid-gpt4', reason: 'PAID' }],
        }),
        buildPlanCombo({
          router: 'omniroute',
          comboId: 'or-dev-id-001',
          comboName: 'OmniRoute-Dev',
          stepsBefore: omniSteps,
          removals: [{ indexBefore: 2, modelId: 'openai/paid-gpt4o', reason: 'PAID' }],
        }),
      ]);
      writePlanJson(fx.planFilePath, plan);

      // Mutate only omniroute at indexBefore = 2; 9router stays completely valid
      initOmniRouteDb(fx.omniDbPath, [
        {
          id: 'or-dev-id-001',
          name: 'OmniRoute-Dev',
          dataJson: JSON.stringify({
            name: 'OmniRoute-Dev',
            models: [
              'groq/llama-3.3-70b',
              'openrouter/free-beta',
              'groq/replaced-step',
              'nvidia/llama-3.1-nemotron-70b',
              'groq/gemma2-9b',
            ],
          }),
        },
      ]);
      refreshFixtureBaselineHashes(fx);

      await expect(
        runApplyPlanCommand({
          filePath: fx.planFilePath,
          expectedPlanHash: plan.planHash,
          apply: true,
          stateDir: fx.stateDir,
          promptLine: makePromptFeeder(['chay']).promptLine,
        })
      ).rejects.toThrow(/STEP_MISMATCH_AT_INDEX|MISSING_TARGET_STEP/);

      assertZeroMutations(fx);

      // Direct write.ts guard check so mutating write.ts alone also kills PRA-M03
      const tok = mintCliHumanConfirmedToken({
        stateDir: fx.stateDir,
        targetPaths: [fx.omniDbPath],
        planHash: plan.planHash,
        targets: ['router:omniroute/OmniRoute-Dev'],
      });
      expect(() =>
        applyStepRemovals(
          'omniroute',
          [
            {
              id: 'or-dev-id-001',
              name: 'OmniRoute-Dev',
              remove: ['openai/paid-gpt4o'],
              removeIndices: [2],
            },
          ],
          {
            operation: 'apply-plan',
            planHash: plan.planHash,
            source: 'routersync-cli',
            build: 'test@1.0.0',
            stateDir: fx.stateDir,
            approvalToken: tok,
            targets: ['router:omniroute/OmniRoute-Dev'],
          }
        )
      ).toThrow(/MISSING_TARGET_STEP/);
    });
  });

  // ---------------------------------------------------------------------------
  // T3: comboContentHash Drift, UUID Mismatch, In-Tx TOCTOU, & Live WAL (T3d)
  // ---------------------------------------------------------------------------
  describe('T3: comboContentHash drift, UUID lock, TOCTOU, and C93 §2.1 live WAL', () => {
    it('T3a: rejects swapped surviving steps when step count and updatedAt are unchanged (COMBO_CONTENT_DRIFT, kills PRA-M05)', async () => {
      const stepsBefore = ['groq/a', 'groq/b', 'openai/x-drop', 'groq/c', 'groq/d', 'groq/e'];
      const fixedTs = '2026-12-05T10:00:00.000Z';
      initNineRouterDb(fx.nineDbPath, [
        {
          id: '9r-drift',
          name: '9Router-Dev',
          modelsJson: JSON.stringify(stepsBefore),
          updatedAt: fixedTs,
        },
      ]);
      const plan = finalizeStaticPlan([
        buildPlanCombo({
          router: '9router',
          comboId: '9r-drift',
          comboName: '9Router-Dev',
          stepsBefore,
          removals: [{ indexBefore: 2, modelId: 'openai/x-drop', reason: 'PAID' }],
        }),
      ]);
      writePlanJson(fx.planFilePath, plan);

      // Swap A and B while keeping length = 6, index 2 = openai/x-drop, and updatedAt identical
      initNineRouterDb(fx.nineDbPath, [
        {
          id: '9r-drift',
          name: '9Router-Dev',
          modelsJson: JSON.stringify([
            'groq/b',
            'groq/a',
            'openai/x-drop',
            'groq/c',
            'groq/d',
            'groq/e',
          ]),
          updatedAt: fixedTs,
        },
      ]);
      refreshFixtureBaselineHashes(fx);

      await expect(
        runApplyPlanCommand({
          filePath: fx.planFilePath,
          expectedPlanHash: plan.planHash,
          apply: true,
          stateDir: fx.stateDir,
          promptLine: makePromptFeeder(['chay']).promptLine,
        })
      ).rejects.toThrow(/COMBO_CONTENT_DRIFT/);

      assertZeroMutations(fx);
    });

    it('T3b: rejects combos.id UUID mismatch even when comboName and steps match (COMBO_ID_MISMATCH)', async () => {
      const omniSteps = [
        'groq/llama-3.3-70b',
        'openrouter/free-beta',
        'openai/paid-gpt4o',
        'nvidia/llama-3.1-nemotron-70b',
        'groq/gemma2-9b',
      ];
      const plan = finalizeStaticPlan([
        buildPlanCombo({
          router: 'omniroute',
          comboId: 'different-uuid-999',
          comboName: 'OmniRoute-Dev',
          stepsBefore: omniSteps,
          removals: [{ indexBefore: 2, modelId: 'openai/paid-gpt4o', reason: 'PAID' }],
        }),
      ]);
      writePlanJson(fx.planFilePath, plan);

      await expect(
        runApplyPlanCommand({
          filePath: fx.planFilePath,
          expectedPlanHash: plan.planHash,
          apply: true,
          stateDir: fx.stateDir,
          promptLine: makePromptFeeder(['chay']).promptLine,
        })
      ).rejects.toThrow(/COMBO_ID_MISMATCH/);

      assertZeroMutations(fx);
    });

    it('T3c: catches in-transaction TOCTOU drift injected after "chay" confirmation and rolls back preserving concurrent write (kills PRA-M06)', async () => {
      const omniSteps = [
        'groq/llama-3.3-70b',
        'openrouter/free-beta',
        'openai/paid-gpt4o',
        'nvidia/llama-3.1-nemotron-70b',
        'groq/gemma2-9b',
      ];
      const plan = finalizeStaticPlan([
        buildPlanCombo({
          router: 'omniroute',
          comboId: 'or-dev-id-001',
          comboName: 'OmniRoute-Dev',
          stepsBefore: omniSteps,
          removals: [{ indexBefore: 2, modelId: 'openai/paid-gpt4o', reason: 'PAID' }],
        }),
      ]);
      writePlanJson(fx.planFilePath, plan);

      const concurrentSteps = [
        'openrouter/free-beta',
        'groq/llama-3.3-70b',
        'openai/paid-gpt4o',
        'nvidia/llama-3.1-nemotron-70b',
        'groq/gemma2-9b',
      ];

      await expect(
        runApplyPlanCommand({
          filePath: fx.planFilePath,
          expectedPlanHash: plan.planHash,
          apply: true,
          stateDir: fx.stateDir,
          promptLine: makePromptFeeder(['chay']).promptLine,
          beforeRouterWriteHook: (_router, dbPath) => {
            const writer = openRawBetterSqliteWrite(dbPath);
            try {
              writer
                .prepare('UPDATE combos SET data = ? WHERE id = ?')
                .run(JSON.stringify({ name: 'OmniRoute-Dev', models: concurrentSteps }), 'or-dev-id-001');
            } finally {
              writer.close();
            }
          },
        })
      ).rejects.toThrow(/COMBO_CONTENT_DRIFT_TOCTOU/);

      // Verify concurrent write was preserved (not clobbered!)
      const checkDb = openBetterSqlite3(fx.omniDbPath, { readOnly: true });
      try {
        const row = checkDb
          .prepare('SELECT data FROM combos WHERE id = ?')
          .get('or-dev-id-001') as { data: string };
        expect(extractOrderedComboSteps(row.data)).toEqual(concurrentSteps);
      } finally {
        checkDb.close();
      }

      const hist = readApplyHistory(fx.stateDir);
      expect(hist.valid).toBe(true);
      expect(hist.receipts.length).toBeGreaterThanOrEqual(1);
      const lastReceipt = hist.receipts[hist.receipts.length - 1]!;
      expect(lastReceipt.success).toBe(false);
      expect(lastReceipt.readBackVerified).toBe(false);
    });

    it('T3d-1 & T3d-3: detects uncheckpointed WAL drift via mode=ro while proving ?immutable=1 sees stale data & is forbidden (C93 §2.1, kills PRA-M15)', async () => {
      const omniSteps = [
        'groq/llama-3.3-70b',
        'openrouter/free-beta',
        'openai/paid-gpt4o',
        'nvidia/llama-3.1-nemotron-70b',
        'groq/gemma2-9b',
      ];
      // Switch OmniRoute DB to WAL mode and truncate checkpoint
      const setupDb = openRawBetterSqliteWrite(fx.omniDbPath);
      setupDb.pragma('journal_mode = WAL');
      setupDb.pragma('wal_checkpoint(TRUNCATE)');
      setupDb.close();

      const plan = finalizeStaticPlan([
        buildPlanCombo({
          router: 'omniroute',
          comboId: 'or-dev-id-001',
          comboName: 'OmniRoute-Dev',
          stepsBefore: omniSteps,
          removals: [{ indexBefore: 2, modelId: 'openai/paid-gpt4o', reason: 'PAID' }],
        }),
      ]);
      writePlanJson(fx.planFilePath, plan);

      // Keep writer open with wal_autocheckpoint = 0 so committed frames stay strictly inside -wal
      const walWriter = openRawBetterSqliteWrite(fx.omniDbPath);
      const walSwappedSteps = [
        'openrouter/free-beta',
        'groq/llama-3.3-70b',
        'openai/paid-gpt4o',
        'nvidia/llama-3.1-nemotron-70b',
        'groq/gemma2-9b',
      ];
      try {
        walWriter.pragma('wal_autocheckpoint = 0');
        walWriter
          .prepare('UPDATE combos SET data = ? WHERE id = ?')
          .run(JSON.stringify({ name: 'OmniRoute-Dev', models: walSwappedSteps }), 'or-dev-id-001');

        const walPath = `${fx.omniDbPath}-wal`;
        expect(fs.existsSync(walPath)).toBe(true);
        expect(fs.statSync(walPath).size).toBeGreaterThan(0);

        // Control proof: ?immutable=1 bypasses -wal and sees STALE pre-WAL steps!
        const immDb = openNodeSqliteImmutableUri(fx.omniDbPath);
        try {
          const staleRow = immDb
            .prepare('SELECT data FROM combos WHERE id = ?')
            .get('or-dev-id-001');
          expect(staleRow).toBeDefined();
          expect(extractOrderedComboSteps(String(staleRow!['data']))).toEqual(omniSteps);
        } finally {
          immDb.close();
        }

        // T3d-3: openWalSafeReadOnlySqlite explicitly forbids immutable=1 URIs
        const forbiddenUri = `${pathToFileURL(fx.omniDbPath).href}?immutable=1`;
        expect(() => openWalSafeReadOnlySqlite(forbiddenUri)).toThrow(/IMMUTABLE_URI_FORBIDDEN/);

        // T3d-1: both preview and --apply open via mode=ro, see uncheckpointed -wal, and reject COMBO_CONTENT_DRIFT
        await expect(
          runApplyPlanCommand({
            filePath: fx.planFilePath,
            expectedPlanHash: plan.planHash,
            apply: false,
            stateDir: fx.stateDir,
          })
        ).rejects.toThrow(/COMBO_CONTENT_DRIFT/);

        await expect(
          runApplyPlanCommand({
            filePath: fx.planFilePath,
            expectedPlanHash: plan.planHash,
            apply: true,
            stateDir: fx.stateDir,
            promptLine: makePromptFeeder(['chay']).promptLine,
          })
        ).rejects.toThrow(/COMBO_CONTENT_DRIFT/);

        // Zero backups and zero tokens minted
        expect(fs.existsSync(fx.backupsDir)).toBe(false);
        expect(readApplyHistory(fx.stateDir).receipts).toEqual([]);
      } finally {
        walWriter.close();
      }
    });

    it('T3d-2: catches uncheckpointed WAL write inside BEGIN IMMEDIATE after pre-flight & "chay" confirmation (C93 §2.1)', async () => {
      const omniSteps = [
        'groq/llama-3.3-70b',
        'openrouter/free-beta',
        'openai/paid-gpt4o',
        'nvidia/llama-3.1-nemotron-70b',
        'groq/gemma2-9b',
      ];
      const setupDb = openRawBetterSqliteWrite(fx.omniDbPath);
      setupDb.pragma('journal_mode = WAL');
      setupDb.pragma('wal_checkpoint(TRUNCATE)');
      setupDb.close();

      const plan = finalizeStaticPlan([
        buildPlanCombo({
          router: 'omniroute',
          comboId: 'or-dev-id-001',
          comboName: 'OmniRoute-Dev',
          stepsBefore: omniSteps,
          removals: [{ indexBefore: 2, modelId: 'openai/paid-gpt4o', reason: 'PAID' }],
        }),
      ]);
      writePlanJson(fx.planFilePath, plan);

      const walLateSteps = [
        'groq/gemma2-9b',
        'openrouter/free-beta',
        'openai/paid-gpt4o',
        'nvidia/llama-3.1-nemotron-70b',
        'groq/llama-3.3-70b',
      ];

      await expect(
        runApplyPlanCommand({
          filePath: fx.planFilePath,
          expectedPlanHash: plan.planHash,
          apply: true,
          stateDir: fx.stateDir,
          promptLine: makePromptFeeder(['chay']).promptLine,
          beforeRouterWriteHook: (_router, dbPath) => {
            const walWriter = openRawBetterSqliteWrite(dbPath);
            try {
              walWriter.pragma('wal_autocheckpoint = 0');
              walWriter
                .prepare('UPDATE combos SET data = ? WHERE id = ?')
                .run(JSON.stringify({ name: 'OmniRoute-Dev', models: walLateSteps }), 'or-dev-id-001');
              expect(fs.statSync(`${dbPath}-wal`).size).toBeGreaterThan(0);
            } finally {
              walWriter.close();
            }
          },
        })
      ).rejects.toThrow(/COMBO_CONTENT_DRIFT_TOCTOU/);

      const roCheck = openWalSafeReadOnlySqlite(fx.omniDbPath);
      try {
        const row = roCheck
          .prepare('SELECT data FROM combos WHERE id = ?')
          .get('or-dev-id-001') as { data: string };
        expect(extractOrderedComboSteps(row.data)).toEqual(walLateSteps);
      } finally {
        roCheck.close();
      }
    });
  });

  // ---------------------------------------------------------------------------
  // T4: Non-TTY, Env-Var Bypass Matrix, Unknown Flags, Path-Bound Token Swap
  // ---------------------------------------------------------------------------
  describe('T4: strict TTY gate, zero env-var bypasses, unknown CLI flags, and path swap guard', () => {
    it('T4a: rejects all non-TTY stdin/stdout combinations with exitCode = 1 and 0 mutations (kills PRA-M07)', async () => {
      const plan = finalizeStaticPlan([
        buildPlanCombo({
          router: '9router',
          comboId: '9r-dev-id-001',
          comboName: '9Router-Dev',
          stepsBefore: [
            'groq/llama-3.3-70b',
            'openrouter/free-alpha',
            'openai/paid-gpt4',
            'nvidia/nemotron-4-340b',
            'groq/mixtral-8x7b',
            'mistral/codestral-free',
          ],
          removals: [{ indexBefore: 2, modelId: 'openai/paid-gpt4', reason: 'PAID' }],
        }),
      ]);
      writePlanJson(fx.planFilePath, plan);

      for (const [inTty, outTty] of [
        [false, true],
        [true, false],
        [undefined, undefined],
      ] as const) {
        process.exitCode = 0;
        setTtyState(inTty, outTty);
        await expect(
          runApplyPlanCommand({
            filePath: fx.planFilePath,
            expectedPlanHash: plan.planHash,
            apply: true,
            stateDir: fx.stateDir,
            promptLine: makePromptFeeder(['chay']).promptLine,
          })
        ).rejects.toThrow(/interactive.*TTY/i);
        expect(process.exitCode).toBe(1);
        assertZeroMutations(fx);
      }
    });

    it('T4b: rejects full environment-variable bypass matrix in-process, on TTY refusal, and in real subprocess (kills PRA-M08)', async () => {
      const plan = finalizeStaticPlan([
        buildPlanCombo({
          router: '9router',
          comboId: '9r-dev-id-001',
          comboName: '9Router-Dev',
          stepsBefore: [
            'groq/llama-3.3-70b',
            'openrouter/free-alpha',
            'openai/paid-gpt4',
            'nvidia/nemotron-4-340b',
            'groq/mixtral-8x7b',
            'mistral/codestral-free',
          ],
          removals: [{ indexBefore: 2, modelId: 'openai/paid-gpt4', reason: 'PAID' }],
        }),
      ]);
      writePlanJson(fx.planFilePath, plan);

      const bypassEnv: Record<string, string> = {
        CI: '1',
        GITHUB_ACTIONS: 'true',
        ROUTERSYNC_CONFIRM: 'chay',
        ROUTERSYNC_SYNC_CONFIRM: 'chay',
        ROUTERSYNC_TEST_FAST: '1',
        ROUTERSYNC_TEST_CONFIRM: 'chay',
        ROUTERSYNC_ALLOW_LIVE_HOME_WRITE: '1',
        ROUTERSYNC_ALLOW_LIVE_ROUTER_WRITE: '1',
        ROUTERSYNC_LIVE_WRITE_TOKEN: 'forged-live-token',
        ROUTERSYNC_AUTO_APPROVE: '1',
      };
      for (const [k, v] of Object.entries(bypassEnv)) {
        process.env[k] = v;
      }
      delete process.env['VITEST'];

      // 1. In-process non-TTY with all bypass env vars set
      setTtyState(false, false);
      await expect(
        runApplyPlanCommand({
          filePath: fx.planFilePath,
          expectedPlanHash: plan.planHash,
          apply: true,
          stateDir: fx.stateDir,
        })
      ).rejects.toThrow(/interactive.*TTY/i);
      assertZeroMutations(fx);

      // 2. In-process TTY=true with all bypass env vars set, human types "khong" -> must NOT auto-approve!
      setTtyState(true, true);
      process.exitCode = 0;
      await runApplyPlanCommand({
        filePath: fx.planFilePath,
        expectedPlanHash: plan.planHash,
        apply: true,
        stateDir: fx.stateDir,
        promptLine: makePromptFeeder(['khong']).promptLine,
      });
      expect(process.exitCode).toBe(2);
      assertZeroMutations(fx);

      // 3. Real subprocess execution against built CLI entry
      const childEnv: NodeJS.ProcessEnv = {
        ...process.env,
        ...bypassEnv,
        ROUTERSYNC_STATE_DIR: fx.stateDir,
        ROUTERSYNC_SYNC_STATE_DIR: fx.syncStateDir,
        LOCALAPPDATA: path.dirname(fx.syncStateDir),
        XDG_STATE_HOME: path.dirname(fx.syncStateDir),
        ROUTERSYNC_9ROUTER_DB: fx.nineDbPath,
        ROUTERSYNC_OMNIROUTE_DB: fx.omniDbPath,
      };
      delete childEnv['VITEST'];

      const sub = spawnSync(
        process.execPath,
        [
          cliDistEntry,
          'apply-plan',
          '--file',
          fx.planFilePath,
          '--expected-plan-hash',
          plan.planHash,
          '--apply',
        ],
        {
          input: '72\nchay\n',
          encoding: 'utf8',
          env: childEnv,
          timeout: 15000,
        }
      );
      expect(sub.status).not.toBe(0);
      const combined = `${sub.stdout ?? ''}\n${sub.stderr ?? ''}`;
      expect(combined).toMatch(/interactive.*TTY/i);
      expect(combined).not.toContain('NOT_IMPLEMENTED_RED_FIRST');
      assertZeroMutations(fx);
    });

    it('T4c: rejects unknown CLI flags (--yes, -y, --force, --non-interactive) and blocks cross-DB path swaps', async () => {
      const { createCliProgram } = await import('../src/index.js');
      for (const badFlag of ['--yes', '-y', '--force', '--non-interactive']) {
        const program = createCliProgram();
        program.exitOverride();
        for (const subCmd of program.commands) {
          subCmd.exitOverride();
          subCmd.configureOutput({ writeOut: () => {}, writeErr: () => {} });
        }
        program.configureOutput({ writeOut: () => {}, writeErr: () => {} });
        await expect(
          program.parseAsync([
            'node',
            'routersync',
            'apply-plan',
            '--file',
            fx.planFilePath,
            '--expected-plan-hash',
            'a'.repeat(64),
            '--apply',
            badFlag,
          ])
        ).rejects.toThrow(/unknown option/i);
      }
      assertZeroMutations(fx);

      // Cross-DB swap on applyStepRemovals using mintCliHumanConfirmedToken
      const secondOmniDb = path.join(fx.tmpRoot, 'other-dir', 'storage.sqlite');
      initOmniRouteDb(secondOmniDb, [
        {
          id: 'or-dev-id-001',
          name: 'OmniRoute-Dev',
          dataJson: JSON.stringify({
            name: 'OmniRoute-Dev',
            models: ['groq/llama-3.3-70b', 'openrouter/free-beta', 'openai/paid-gpt4o'],
          }),
        },
      ]);
      const preSecondSha = sha256Hex(fs.readFileSync(secondOmniDb));

      setTtyState(true, true);
      const tokenForFirstDb = mintCliHumanConfirmedToken({
        stateDir: fx.stateDir,
        targetPaths: [fx.omniDbPath],
        planHash: 'e'.repeat(64),
        targets: ['router:omniroute/OmniRoute-Dev'],
      });

      // Swap environment to point locateRouterDb('omniroute') at secondOmniDb
      process.env['ROUTERSYNC_OMNIROUTE_DB'] = secondOmniDb;
      expect(() =>
        applyStepRemovals(
          'omniroute',
          [{ id: 'or-dev-id-001', name: 'OmniRoute-Dev', remove: ['openai/paid-gpt4o'] }],
          {
            operation: 'apply-plan',
            planHash: 'e'.repeat(64),
            source: 'routersync-cli',
            build: 'test@1.0.0',
            stateDir: fx.stateDir,
            approvalToken: tokenForFirstDb,
            targets: ['router:omniroute/OmniRoute-Dev'],
          }
        )
      ).toThrow(/target_path_mismatch/);

      expect(sha256Hex(fs.readFileSync(secondOmniDb))).toBe(preSecondSha);
      expect(sha256Hex(fs.readFileSync(fx.omniDbPath))).toBe(fx.preOmniFileSha256);
    });
  });

  // ---------------------------------------------------------------------------
  // T5: End-to-End Secret Redaction (PRA-M13)
  // ---------------------------------------------------------------------------
  describe('T5: zero canary secret leakage across preview, apply, receipts, and error paths', () => {
    it('T5a/b/c: emits 0 canary substrings and containsSecretLikeContent === false across all outputs & files', async () => {
      const canary9rOpenai = ['sk', 'proj', 'c93', 'nine', 'canary111111111111'].join('-');
      const canaryOrGroq = ['gsk', 'c93', 'omni', 'canary22222222222222'].join('_');
      const canaryOrGoogle = ['AI', 'za', 'SyC93CanaryGoogleKey333333333333333'].join('');
      const canaryEnvPat = ['ghp', 'C93CanaryGitHubToken4444444444444444'].join('_');
      const canaryEnvBear = ['sk', 'c93', 'env', 'bearer', 'canary5555555555'].join('-');
      const allCanaries = [
        canary9rOpenai,
        canaryOrGroq,
        canaryOrGoogle,
        canaryEnvPat,
        canaryEnvBear,
      ];

      // Seed canaries into providerConnections / provider_connections & process.env
      const d9 = openRawBetterSqliteWrite(fx.nineDbPath);
      d9.prepare(
        'INSERT INTO providerConnections (id, provider, name, authType, isActive, data) VALUES (?, ?, ?, ?, ?, ?)'
      ).run(
        'conn-9r-1',
        'openai',
        'OpenAI-Main',
        'apikey',
        1,
        JSON.stringify({ apiKey: canary9rOpenai, baseUrl: 'https://api.openai.com/v1' })
      );
      d9.close();

      const dOmni = openRawBetterSqliteWrite(fx.omniDbPath);
      dOmni
        .prepare(
          'INSERT INTO provider_connections (id, provider, name, auth_type, is_active, api_key, provider_specific_data) VALUES (?, ?, ?, ?, ?, ?, ?)'
        )
        .run(
          'conn-or-1',
          'groq',
          'Groq-Main',
          'apikey',
          1,
          canaryOrGroq,
          JSON.stringify({ googleKey: canaryOrGoogle })
        );
      dOmni.close();

      process.env['OMNIROUTE_API_KEY'] = canaryEnvPat;
      process.env['OPENAI_API_KEY'] = canaryEnvBear;

      const capturedLogs: string[] = [];
      const logSpy = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
        capturedLogs.push(args.map(String).join(' '));
      });
      const errSpy = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
        capturedLogs.push(args.map(String).join(' '));
      });
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => {
        capturedLogs.push(args.map(String).join(' '));
      });

      try {
        const plan = finalizeStaticPlan([
          buildPlanCombo({
            router: '9router',
            comboId: '9r-dev-id-001',
            comboName: '9Router-Dev',
            stepsBefore: [
              'groq/llama-3.3-70b',
              'openrouter/free-alpha',
              'openai/paid-gpt4',
              'nvidia/nemotron-4-340b',
              'groq/mixtral-8x7b',
              'mistral/codestral-free',
            ],
            removals: [{ indexBefore: 2, modelId: 'openai/paid-gpt4', reason: 'PAID' }],
          }),
          buildPlanCombo({
            router: 'omniroute',
            comboId: 'or-dev-id-001',
            comboName: 'OmniRoute-Dev',
            stepsBefore: [
              'groq/llama-3.3-70b',
              'openrouter/free-beta',
              'openai/paid-gpt4o',
              'nvidia/llama-3.1-nemotron-70b',
              'groq/gemma2-9b',
            ],
            removals: [{ indexBefore: 2, modelId: 'openai/paid-gpt4o', reason: 'PAID' }],
          }),
        ]);
        writePlanJson(fx.planFilePath, plan);

        // T5a: Preview text + --json
        await runApplyPlanCommand({
          filePath: fx.planFilePath,
          expectedPlanHash: plan.planHash,
          apply: false,
          stateDir: fx.stateDir,
        });
        await runApplyPlanCommand({
          filePath: fx.planFilePath,
          expectedPlanHash: plan.planHash,
          apply: false,
          json: true,
          stateDir: fx.stateDir,
        });

        // T5b: Full apply producing receipts & state files
        await runApplyPlanCommand({
          filePath: fx.planFilePath,
          expectedPlanHash: plan.planHash,
          apply: true,
          stateDir: fx.stateDir,
          promptLine: makePromptFeeder(['chay']).promptLine,
        });

        // T5c: Forced error path carrying an embedded Bearer canary token in untrusted modelId
        const poisonedPlan = finalizeStaticPlan([
          buildPlanCombo({
            router: '9router',
            comboId: '9r-dev-id-001',
            comboName: '9Router-Dev',
            stepsBefore: [
              'groq/llama-3.3-70b',
              'openrouter/free-alpha',
              `Bearer ${canaryEnvBear}`,
              'nvidia/nemotron-4-340b',
            ],
            removals: [{ indexBefore: 2, modelId: `Bearer ${canaryEnvBear}`, reason: 'PAID' }],
          }),
        ]);
        const poisonedFile = path.join(fx.tmpRoot, 'plans', 'poisoned.json');
        writePlanJson(poisonedFile, poisonedPlan);

        let caughtErrText = '';
        try {
          await runApplyPlanCommand({
            filePath: poisonedFile,
            expectedPlanHash: poisonedPlan.planHash,
            apply: true,
            stateDir: fx.stateDir,
            promptLine: makePromptFeeder(['chay']).promptLine,
          });
        } catch (err) {
          caughtErrText = `${err instanceof Error ? `${err.message}\n${err.stack ?? ''}` : String(err)}`;
        }
        expect(caughtErrText).toMatch(/STEP_MISMATCH_AT_INDEX|MISSING_TARGET_STEP/);
        capturedLogs.push(caughtErrText);

        const signingKeyPath = path.join(fx.stateDir, 'consent-signing.key');
        const signingKeyHex = fs.existsSync(signingKeyPath)
          ? fs.readFileSync(signingKeyPath, 'utf8').trim()
          : '';

        const stateFilesToScan = [
          path.join(fx.stateDir, 'apply-history.json'),
          path.join(fx.syncStateDir, 'last-applied.json'),
          path.join(fx.syncStateDir, 'sync-last.json'),
        ];
        for (const sf of stateFilesToScan) {
          expect(fs.existsSync(sf)).toBe(true);
          capturedLogs.push(fs.readFileSync(sf, 'utf8'));
        }

        const fullHaystack = capturedLogs.join('\n');
        for (const secret of allCanaries) {
          expect(fullHaystack.includes(secret)).toBe(false);
        }
        if (signingKeyHex.length > 0) {
          expect(fullHaystack.includes(signingKeyHex)).toBe(false);
        }
        expect(containsSecretLikeContent(fullHaystack)).toBe(false);
      } finally {
        logSpy.mockRestore();
        errSpy.mockRestore();
        warnSpy.mockRestore();
      }
    });
  });

  // ---------------------------------------------------------------------------
  // T6: R5 Integer Gate Boundaries, 765-Step Boundary (T6f), DUP Weight, & Undo
  // ---------------------------------------------------------------------------
  describe('T6: R5 integer gate boundaries, 765-step gate, DUP weight preservation, compensation, and byte-exact undo', () => {
    it('T6a: 60/240 (25.00%) does NOT ask for integer confirmation (1 prompt: "chay" only, kills PRA-M10)', async () => {
      const steps240 = Array.from({ length: 240 }, (_, i) => `groq/model-${i}`);
      initOmniRouteDb(fx.omniDbPath, [
        {
          id: 'or-240',
          name: 'OmniRoute-Dev',
          dataJson: JSON.stringify({ name: 'OmniRoute-Dev', models: steps240 }),
        },
      ]);
      const removals: StaticPlanRemovalItem[] = Array.from({ length: 60 }, (_, i) => ({
        indexBefore: i,
        modelId: steps240[i]!,
        reason: 'PU',
      }));
      const plan = finalizeStaticPlan([
        buildPlanCombo({
          router: 'omniroute',
          comboId: 'or-240',
          comboName: 'OmniRoute-Dev',
          stepsBefore: steps240,
          removals,
        }),
      ]);
      writePlanJson(fx.planFilePath, plan);

      const feeder = makePromptFeeder(['chay']);
      await runApplyPlanCommand({
        filePath: fx.planFilePath,
        expectedPlanHash: plan.planHash,
        apply: true,
        stateDir: fx.stateDir,
        promptLine: feeder.promptLine,
      });

      expect(feeder.promptsSeen).toHaveLength(1);
      const ro = openWalSafeReadOnlySqlite(fx.omniDbPath);
      try {
        const row = ro.prepare('SELECT data FROM combos WHERE id = ?').get('or-240') as {
          data: string;
        };
        expect(extractOrderedComboSteps(row.data)).toHaveLength(180);
      } finally {
        ro.close();
      }
    });

    it('T6b: 61/250 (24.40%) and 4-combo 72-step nvidia plan BOTH require integer confirmation before "chay" (kills PRA-M10)', async () => {
      // T6b-1: 61 / 250
      const steps250 = Array.from({ length: 250 }, (_, i) => `groq/m250-${i}`);
      initOmniRouteDb(fx.omniDbPath, [
        {
          id: 'or-250',
          name: 'OmniRoute-Dev',
          dataJson: JSON.stringify({ name: 'OmniRoute-Dev', models: steps250 }),
        },
      ]);
      const plan61 = finalizeStaticPlan([
        buildPlanCombo({
          router: 'omniroute',
          comboId: 'or-250',
          comboName: 'OmniRoute-Dev',
          stepsBefore: steps250,
          removals: Array.from({ length: 61 }, (_, i) => ({
            indexBefore: i,
            modelId: steps250[i]!,
            reason: 'PU' as const,
          })),
        }),
      ]);
      writePlanJson(fx.planFilePath, plan61);

      const feeder61 = makePromptFeeder(['61', 'chay']);
      await runApplyPlanCommand({
        filePath: fx.planFilePath,
        expectedPlanHash: plan61.planHash,
        apply: true,
        stateDir: fx.stateDir,
        promptLine: feeder61.promptLine,
      });
      expect(feeder61.promptsSeen).toHaveLength(2);

      // T6b-2: 4 combos (230, 230, 251, 251) removing 16 + 16 + 20 + 20 = 72 EOL-410 steps
      const nAgent = Array.from({ length: 230 }, (_, i) =>
        i < 16 ? `nvidia/eol-model-${i}` : `groq/n-agent-${i}`
      );
      const nDev = Array.from({ length: 230 }, (_, i) =>
        i < 16 ? `nvidia/eol-model-${i}` : `groq/n-dev-${i}`
      );
      const oAgent = Array.from({ length: 251 }, (_, i) =>
        i < 20 ? `nvidia/eol-model-${i}` : `groq/o-agent-${i}`
      );
      const oDev = Array.from({ length: 251 }, (_, i) =>
        i < 20 ? `nvidia/eol-model-${i}` : `groq/o-dev-${i}`
      );
      fs.rmSync(fx.nineDbPath, { force: true });
      fs.rmSync(fx.omniDbPath, { force: true });
      initNineRouterDb(fx.nineDbPath, [
        { id: '9r-ag', name: '9Router-Agent', modelsJson: JSON.stringify(nAgent) },
        { id: '9r-dv', name: '9Router-Dev', modelsJson: JSON.stringify(nDev) },
      ]);
      initOmniRouteDb(fx.omniDbPath, [
        {
          id: 'or-ag',
          name: 'OmniRoute-Agent',
          dataJson: JSON.stringify({ name: 'OmniRoute-Agent', models: oAgent }),
        },
        {
          id: 'or-dv',
          name: 'OmniRoute-Dev',
          dataJson: JSON.stringify({ name: 'OmniRoute-Dev', models: oDev }),
        },
      ]);

      const mkEolRemovals = (steps: string[], count: number): StaticPlanRemovalItem[] =>
        Array.from({ length: count }, (_, i) => ({
          indexBefore: i,
          modelId: steps[i]!,
          reason: 'EOL-410' as const,
          evidence: { httpStatus: 410 as const, eolDate: '2026-11-15' },
        }));

      const plan72 = finalizeStaticPlan([
        buildPlanCombo({
          router: '9router',
          comboId: '9r-ag',
          comboName: '9Router-Agent',
          stepsBefore: nAgent,
          removals: mkEolRemovals(nAgent, 16),
        }),
        buildPlanCombo({
          router: '9router',
          comboId: '9r-dv',
          comboName: '9Router-Dev',
          stepsBefore: nDev,
          removals: mkEolRemovals(nDev, 16),
        }),
        buildPlanCombo({
          router: 'omniroute',
          comboId: 'or-ag',
          comboName: 'OmniRoute-Agent',
          stepsBefore: oAgent,
          removals: mkEolRemovals(oAgent, 20),
        }),
        buildPlanCombo({
          router: 'omniroute',
          comboId: 'or-dv',
          comboName: 'OmniRoute-Dev',
          stepsBefore: oDev,
          removals: mkEolRemovals(oDev, 20),
        }),
      ]);
      writePlanJson(fx.planFilePath, plan72);

      const feeder72 = makePromptFeeder(['72', 'chay']);
      await runApplyPlanCommand({
        filePath: fx.planFilePath,
        expectedPlanHash: plan72.planHash,
        apply: true,
        stateDir: fx.stateDir,
        promptLine: feeder72.promptLine,
      });
      expect(feeder72.promptsSeen).toHaveLength(2);
    });

    it('T6c: enforces exact 25% ratio boundary (25/100 -> 1 prompt; 26/100 and 25/99 -> 2 prompts, kills PRA-M11)', async () => {
      const runRatioCase = async (total: number, drop: number, answers: string[]): Promise<number> => {
        const steps = Array.from({ length: total }, (_, i) => `groq/ratio-${total}-${i}`);
        fs.rmSync(fx.omniDbPath, { force: true });
        initOmniRouteDb(fx.omniDbPath, [
          {
            id: `or-${total}-${drop}`,
            name: 'OmniRoute-Dev',
            dataJson: JSON.stringify({ name: 'OmniRoute-Dev', models: steps }),
          },
        ]);
        const p = finalizeStaticPlan([
          buildPlanCombo({
            router: 'omniroute',
            comboId: `or-${total}-${drop}`,
            comboName: 'OmniRoute-Dev',
            stepsBefore: steps,
            removals: Array.from({ length: drop }, (_, i) => ({
              indexBefore: i,
              modelId: steps[i]!,
              reason: 'PU' as const,
            })),
          }),
        ]);
        writePlanJson(fx.planFilePath, p);
        const feeder = makePromptFeeder(answers);
        process.exitCode = 0;
        await runApplyPlanCommand({
          filePath: fx.planFilePath,
          expectedPlanHash: p.planHash,
          apply: true,
          stateDir: fx.stateDir,
          promptLine: feeder.promptLine,
        });
        expect(process.exitCode).toBe(0);
        return feeder.promptsSeen.length;
      };

      expect(await runRatioCase(100, 25, ['chay'])).toBe(1);
      expect(await runRatioCase(100, 26, ['26', 'chay'])).toBe(2);
      expect(await runRatioCase(99, 25, ['25', 'chay'])).toBe(2);
    });

    it('T6d: rejects wrong integer answers without falling through to "chay" (exitCode = 2, 0 writes, kills PRA-M12)', async () => {
      const steps250 = Array.from({ length: 250 }, (_, i) => `groq/m61-${i}`);
      fs.rmSync(fx.omniDbPath, { force: true });
      initOmniRouteDb(fx.omniDbPath, [
        {
          id: 'or-61-guard',
          name: 'OmniRoute-Dev',
          dataJson: JSON.stringify({ name: 'OmniRoute-Dev', models: steps250 }),
        },
      ]);
      refreshFixtureBaselineHashes(fx);

      const plan61 = finalizeStaticPlan([
        buildPlanCombo({
          router: 'omniroute',
          comboId: 'or-61-guard',
          comboName: 'OmniRoute-Dev',
          stepsBefore: steps250,
          removals: Array.from({ length: 61 }, (_, i) => ({
            indexBefore: i,
            modelId: steps250[i]!,
            reason: 'PU' as const,
          })),
        }),
      ]);
      writePlanJson(fx.planFilePath, plan61);

      for (const badAnswers of [
        ['60', 'chay'],
        ['62', 'chay'],
        ['', 'chay'],
        ['chay', 'chay'],
        ['61abc', 'chay'],
        ['+61', 'chay'],
        ['061', 'chay'],
      ]) {
        process.exitCode = 0;
        const feeder = makePromptFeeder(badAnswers);
        await runApplyPlanCommand({
          filePath: fx.planFilePath,
          expectedPlanHash: plan61.planHash,
          apply: true,
          stateDir: fx.stateDir,
          promptLine: feeder.promptLine,
        });
        expect(process.exitCode).toBe(2);
        // Must abort immediately on wrong integer without prompting "chay"
        expect(feeder.promptsSeen).toHaveLength(1);
        assertZeroMutations(fx);
      }

      // Correct integer "61" followed by non-"chay" also exits 2 with 0 mutations
      process.exitCode = 0;
      const refuseChay = makePromptFeeder(['61', 'khong']);
      await runApplyPlanCommand({
        filePath: fx.planFilePath,
        expectedPlanHash: plan61.planHash,
        apply: true,
        stateDir: fx.stateDir,
        promptLine: refuseChay.promptLine,
      });
      expect(process.exitCode).toBe(2);
      expect(refuseChay.promptsSeen).toHaveLength(2);
      assertZeroMutations(fx);
    });

    it('T6e: preserves DUP primary weight, keeps old backups, compensates on post-write corruption, and restores byte-exact raw JSON on undo (kills PRA-M04, PRA-M14)', async () => {
      // Seed 6 pre-existing backup files to prove pruneBackups=false default preserves them
      fs.mkdirSync(fx.backupsDir, { recursive: true });
      const oldBackupNames: string[] = [];
      for (let i = 1; i <= 6; i += 1) {
        const name = `omniroute-2026-11-0${i}T00-00-00-000Z.sqlite`;
        fs.copyFileSync(fx.omniDbPath, path.join(fx.backupsDir, name));
        oldBackupNames.push(name);
      }

      const nineSteps12 = Array.from({ length: 12 }, (_, i) => `groq/nine-step-${i}`);
      const preApplyRawModels = `[\n${nineSteps12.map((s) => `  "${s}"`).join(',\n')}\n]`;

      const omniObjects12 = Array.from({ length: 12 }, (_, i) => {
        if (i === 1) return { model: 'groq/llama-fast', weight: 0.85 };
        if (i === 9) return { model: 'groq/llama-fast', weight: 0.25 };
        return { model: `groq/omni-step-${i}`, weight: 1 };
      });
      const preApplyRawData = JSON.stringify(
        {
          name: 'OmniRoute-Dev',
          strategy: 'round-robin',
          managed: false,
          models: omniObjects12,
        },
        null,
        2
      );

      fs.rmSync(fx.nineDbPath, { force: true });
      fs.rmSync(fx.omniDbPath, { force: true });
      initNineRouterDb(fx.nineDbPath, [
        { id: '9r-12', name: '9Router-Dev', modelsJson: preApplyRawModels },
      ]);
      initOmniRouteDb(fx.omniDbPath, [
        { id: 'or-12', name: 'OmniRoute-Dev', dataJson: preApplyRawData },
      ]);

      const omniSteps12 = extractOrderedComboSteps(preApplyRawData);
      const plan = finalizeStaticPlan([
        buildPlanCombo({
          router: '9router',
          comboId: '9r-12',
          comboName: '9Router-Dev',
          stepsBefore: nineSteps12,
          removals: [
            { indexBefore: 2, modelId: nineSteps12[2]!, reason: 'PU' },
            { indexBefore: 5, modelId: nineSteps12[5]!, reason: 'PAID' },
            { indexBefore: 8, modelId: nineSteps12[8]!, reason: 'ABS' },
          ],
        }),
        buildPlanCombo({
          router: 'omniroute',
          comboId: 'or-12',
          comboName: 'OmniRoute-Dev',
          stepsBefore: omniSteps12,
          removals: [
            { indexBefore: 3, modelId: omniSteps12[3]!, reason: 'PU' },
            { indexBefore: 6, modelId: omniSteps12[6]!, reason: 'PAID' },
            { indexBefore: 9, modelId: 'groq/llama-fast', reason: 'DUP' },
          ],
        }),
      ]);
      writePlanJson(fx.planFilePath, plan);

      const fence9Before = tableFenceDetail('9router');
      const fenceOmniBefore = tableFenceDetail('omniroute');

      // Part A: Simulate post-write corruption (same length, corrupted step order/name) -> auto-rollback compensation!
      await expect(
        runApplyPlanCommand({
          filePath: fx.planFilePath,
          expectedPlanHash: plan.planHash,
          apply: true,
          stateDir: fx.stateDir,
          promptLine: makePromptFeeder(['chay']).promptLine,
          afterRouterWriteBeforeVerifyHook: (router, dbPath) => {
            if (router === '9router') {
              const corruptor = openRawBetterSqliteWrite(dbPath);
              try {
                const wrongSameLen = [...plan.combos[0]!.stepsAfter];
                wrongSameLen[0] = 'groq/corrupted-same-length-step';
                corruptor
                  .prepare('UPDATE combos SET models = ? WHERE id = ?')
                  .run(JSON.stringify(wrongSameLen), '9r-12');
              } finally {
                corruptor.close();
              }
            }
          },
        })
      ).rejects.toThrow(/READ_BACK|read-back|post-write/i);

      // Compensation must have restored 9Router-Dev back to preApplyRawModels and marked receipt rolledBack: true
      const compHist = readApplyHistory(fx.stateDir);
      expect(compHist.valid).toBe(true);
      expect(compHist.receipts.some((r) => r.rolledBack === true && r.success === false)).toBe(
        true
      );
      const check9AfterComp = openWalSafeReadOnlySqlite(fx.nineDbPath);
      try {
        const r9 = check9AfterComp.prepare('SELECT models FROM combos WHERE id = ?').get('9r-12') as {
          models: string;
        };
        expect(r9.models).toBe(preApplyRawModels);
      } finally {
        check9AfterComp.close();
      }

      // Part B: Clean apply + DUP weight verification + byte-exact `routersync undo`
      await runApplyPlanCommand({
        filePath: fx.planFilePath,
        expectedPlanHash: plan.planHash,
        apply: true,
        stateDir: fx.stateDir,
        promptLine: makePromptFeeder(['chay']).promptLine,
      });

      // All 6 old backups preserved + new backups created with integrity === 'ok'
      const backupFiles = fs.readdirSync(fx.backupsDir).filter((f) => f.endsWith('.sqlite'));
      for (const oldName of oldBackupNames) {
        expect(backupFiles).toContain(oldName);
      }
      const newNineBackups = backupFiles.filter((f) => f.startsWith('9router-'));
      const newOmniBackups = backupFiles
        .filter((f) => f.startsWith('omniroute-') && !oldBackupNames.includes(f));
      expect(newNineBackups.length).toBeGreaterThanOrEqual(1);
      expect(newOmniBackups.length).toBeGreaterThanOrEqual(1);

      // Table fence PASS
      expect(diffFenceTables(fence9Before, tableFenceDetail('9router')).verdict).toBe('PASS');
      expect(diffFenceTables(fenceOmniBefore, tableFenceDetail('omniroute')).verdict).toBe('PASS');

      // Verify DUP removal kept idx=1 `{ model: 'groq/llama-fast', weight: 0.85 }` intact and removed only idx=9!
      const roOmni = openWalSafeReadOnlySqlite(fx.omniDbPath);
      try {
        const row = roOmni.prepare('SELECT data FROM combos WHERE id = ?').get('or-12') as {
          data: string;
        };
        const parsedData = JSON.parse(row.data) as {
          strategy: string;
          managed: boolean;
          models: Array<{ model: string; weight: number }>;
        };
        expect(parsedData.strategy).toBe('round-robin');
        expect(parsedData.managed).toBe(false);
        expect(parsedData.models).toHaveLength(9);
        expect(parsedData.models[1]).toEqual({ model: 'groq/llama-fast', weight: 0.85 });
        expect(
          parsedData.models.filter((m) => m.model === 'groq/llama-fast')
        ).toEqual([{ model: 'groq/llama-fast', weight: 0.85 }]);
      } finally {
        roOmni.close();
      }

      expect(
        verifyOrderedStepsReadBack(
          'omniroute',
          [
            {
              id: 'or-12',
              name: 'OmniRoute-Dev',
              remove: ['groq/llama-fast'],
              expectedStepsAfter: plan.combos[1]!.stepsAfter,
              expectedPostComboSha256: plan.combos[1]!.postComboSha256,
            },
          ],
          fx.omniDbPath
        )
      ).toBe(true);

      const histAfterApply = readApplyHistory(fx.stateDir);
      expect(histAfterApply.valid).toBe(true);
      const okReceipts = histAfterApply.receipts.filter(
        (r) => r.operation === 'apply-plan' && r.success === true
      );
      expect(okReceipts.length).toBeGreaterThanOrEqual(2);
      expect(okReceipts.every((r) => r.readBackVerified === true)).toBe(true);

      const driftAfterApply = detectDirectWriteDrift({
        syncStateDir: fx.syncStateDir,
        controlStateDir: fx.stateDir,
        dbPaths: { '9router': fx.nineDbPath, omniroute: fx.omniDbPath },
      });
      expect(driftAfterApply.drifted).toBe(false);
      expect(driftAfterApply.findings).toEqual([]);

      // Execute `runUndoCommand --apply` for both omniroute and 9router and assert byte-exact raw restore
      const latestNineBackup = path.join(
        fx.backupsDir,
        newNineBackups.sort()[newNineBackups.length - 1]!
      );
      const latestOmniBackup = path.join(
        fx.backupsDir,
        newOmniBackups.sort()[newOmniBackups.length - 1]!
      );

      const runInteractiveUndo = async (
        router: '9router' | 'omniroute',
        backup: string
      ): Promise<void> => {
        const timer = setTimeout(() => {
          process.stdin.emit('data', Buffer.from('chay\n'));
        }, 15);
        try {
          await runUndoCommand({ router, backup, apply: true });
        } finally {
          clearTimeout(timer);
          process.stdin.pause();
        }
      };

      await runInteractiveUndo('omniroute', latestOmniBackup);
      await runInteractiveUndo('9router', latestNineBackup);

      const ro9Undo = openWalSafeReadOnlySqlite(fx.nineDbPath);
      const roOmniUndo = openWalSafeReadOnlySqlite(fx.omniDbPath);
      try {
        const postUndo9 = ro9Undo.prepare('SELECT models FROM combos WHERE id = ?').get('9r-12') as {
          models: string;
        };
        const postUndoOmni = roOmniUndo
          .prepare('SELECT data FROM combos WHERE id = ?')
          .get('or-12') as { data: string };

        expect(postUndo9.models).toBe(preApplyRawModels);
        expect(postUndoOmni.data).toBe(preApplyRawData);
      } finally {
        ro9Undo.close();
        roOmniUndo.close();
      }
    });

    it('T6f & T-EOL-4: enforces combined 765-step boundary ("764" & "766" rejected exitCode=2; "765" + "chay" succeeds 962 -> 197) and renders EOL-410 separately (C93 §2.2, §2.4, kills PRA-M16, PRA-M17)', async () => {
      // Exact topology:
      // OmniRoute-Dev: 251 -> 53 (-198: 135 PU, 32 PAID, 8 ABS, 3 DUP, 20 EOL-410)
      // OmniRoute-Agent: 251 -> 53 (-198: 135 PU, 32 PAID, 8 ABS, 3 DUP, 20 EOL-410)
      // 9Router-Agent: 230 -> 46 (-184: 127 PU, 31 PAID, 8 ABS, 2 DUP, 16 EOL-410)
      // 9Router-Dev: 230 -> 45 (-185: 128 PU, 31 PAID, 8 ABS, 2 DUP, 16 EOL-410)
      // Totals: 962 -> 197 (-765: 525 PU + 126 PAID + 32 ABS + 10 DUP + 72 EOL-410 = 765)
      const makeTopologyCombo = (params: {
        router: '9router' | 'omniroute';
        id: string;
        name: string;
        total: number;
        pu: number;
        paid: number;
        abs: number;
        dup: number;
        eol: number;
      }): { stepsBefore: string[]; combo: StaticPlanCombo } => {
        const dropTotal = params.pu + params.paid + params.abs + params.dup + params.eol;
        const keepTotal = params.total - dropTotal;
        const steps: string[] = [];
        const removals: StaticPlanRemovalItem[] = [];

        // Keep `keepTotal` steps at the front (including primary copies of DUP models at indices 0..dup-1)
        for (let i = 0; i < keepTotal; i += 1) {
          if (i < params.dup) {
            steps.push(`groq/dup-shared-${i}`);
          } else {
            steps.push(`groq/keep-${params.id}-${i}`);
          }
        }

        let idx = keepTotal;
        for (let i = 0; i < params.pu; i += 1, idx += 1) {
          const m = `openrouter/pu-${params.id}-${i}`;
          steps.push(m);
          removals.push({ indexBefore: idx, modelId: m, reason: 'PU' });
        }
        for (let i = 0; i < params.paid; i += 1, idx += 1) {
          const m = `openai/paid-${params.id}-${i}`;
          steps.push(m);
          removals.push({ indexBefore: idx, modelId: m, reason: 'PAID' });
        }
        for (let i = 0; i < params.abs; i += 1, idx += 1) {
          const m = `mistral/abs-${params.id}-${i}`;
          steps.push(m);
          removals.push({ indexBefore: idx, modelId: m, reason: 'ABS' });
        }
        for (let i = 0; i < params.dup; i += 1, idx += 1) {
          const m = `groq/dup-shared-${i}`;
          steps.push(m);
          removals.push({ indexBefore: idx, modelId: m, reason: 'DUP' });
        }
        for (let i = 0; i < params.eol; i += 1, idx += 1) {
          const m = `nvidia/eol-410-model-${i}`;
          steps.push(m);
          removals.push({
            indexBefore: idx,
            modelId: m,
            reason: 'EOL-410',
            evidence: { httpStatus: 410, eolDate: '2026-11-20' },
          });
        }

        return {
          stepsBefore: steps,
          combo: buildPlanCombo({
            router: params.router,
            comboId: params.id,
            comboName: params.name,
            stepsBefore: steps,
            removals,
          }),
        };
      };

      const orDev = makeTopologyCombo({
        router: 'omniroute',
        id: 'or-dev-765',
        name: 'OmniRoute-Dev',
        total: 251,
        pu: 135,
        paid: 32,
        abs: 8,
        dup: 3,
        eol: 20,
      });
      const orAg = makeTopologyCombo({
        router: 'omniroute',
        id: 'or-ag-765',
        name: 'OmniRoute-Agent',
        total: 251,
        pu: 135,
        paid: 32,
        abs: 8,
        dup: 3,
        eol: 20,
      });
      const nrAg = makeTopologyCombo({
        router: '9router',
        id: '9r-ag-765',
        name: '9Router-Agent',
        total: 230,
        pu: 127,
        paid: 31,
        abs: 8,
        dup: 2,
        eol: 16,
      });
      const nrDev = makeTopologyCombo({
        router: '9router',
        id: '9r-dev-765',
        name: '9Router-Dev',
        total: 230,
        pu: 128,
        paid: 31,
        abs: 8,
        dup: 2,
        eol: 16,
      });

      fs.rmSync(fx.nineDbPath, { force: true });
      fs.rmSync(fx.omniDbPath, { force: true });
      initNineRouterDb(fx.nineDbPath, [
        { id: '9r-ag-765', name: '9Router-Agent', modelsJson: JSON.stringify(nrAg.stepsBefore) },
        { id: '9r-dev-765', name: '9Router-Dev', modelsJson: JSON.stringify(nrDev.stepsBefore) },
      ]);
      initOmniRouteDb(fx.omniDbPath, [
        {
          id: 'or-dev-765',
          name: 'OmniRoute-Dev',
          dataJson: JSON.stringify({ name: 'OmniRoute-Dev', models: orDev.stepsBefore }),
        },
        {
          id: 'or-ag-765',
          name: 'OmniRoute-Agent',
          dataJson: JSON.stringify({ name: 'OmniRoute-Agent', models: orAg.stepsBefore }),
        },
      ]);
      refreshFixtureBaselineHashes(fx);

      const plan765 = finalizeStaticPlan([orDev.combo, orAg.combo, nrAg.combo, nrDev.combo]);
      writePlanJson(fx.planFilePath, plan765);

      // T-EOL-4: Verify preview text & --json render EOL-410 separately (525 / 126 / 32 / 10 / 72 = 765)
      const textLines: string[] = [];
      const textSpy = vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => {
        textLines.push(a.map(String).join(' '));
      });
      await runApplyPlanCommand({
        filePath: fx.planFilePath,
        expectedPlanHash: plan765.planHash,
        apply: false,
        stateDir: fx.stateDir,
      });
      textSpy.mockRestore();
      const previewText = textLines.join('\n');
      expect(previewText).toContain('EOL-410');
      expect(previewText).toContain('525');
      expect(previewText).toContain('126');
      expect(previewText).toContain('32');
      expect(previewText).toContain('10');
      expect(previewText).toContain('72');
      expect(previewText).toContain('765');

      const jsonLines: string[] = [];
      const jsonSpy = vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => {
        jsonLines.push(a.map(String).join(' '));
      });
      await runApplyPlanCommand({
        filePath: fx.planFilePath,
        expectedPlanHash: plan765.planHash,
        apply: false,
        json: true,
        stateDir: fx.stateDir,
      });
      jsonSpy.mockRestore();
      const previewJson = JSON.parse(jsonLines.join('\n')) as {
        totalRemovals: number;
        requiresIntegerConfirmation: boolean;
        reasonCounts: Record<string, number>;
      };
      expect(previewJson.totalRemovals).toBe(765);
      expect(previewJson.requiresIntegerConfirmation).toBe(true);
      expect(previewJson.reasonCounts).toEqual({
        PU: 525,
        PAID: 126,
        ABS: 32,
        DUP: 10,
        'EOL-410': 72,
      });
      assertZeroMutations(fx);

      // T6f off-by-one rejections: "764" and "766" MUST exit 2 without prompting "chay"
      for (const offByOne of ['764', '766']) {
        process.exitCode = 0;
        const feeder = makePromptFeeder([offByOne, 'chay']);
        await runApplyPlanCommand({
          filePath: fx.planFilePath,
          expectedPlanHash: plan765.planHash,
          apply: true,
          stateDir: fx.stateDir,
          promptLine: feeder.promptLine,
        });
        expect(process.exitCode).toBe(2);
        expect(feeder.promptsSeen).toHaveLength(1);
        assertZeroMutations(fx);
      }

      // Exact "765" + "chay" succeeds (962 -> 197: 53, 53, 46, 45)
      process.exitCode = 0;
      const okFeeder = makePromptFeeder(['765', 'chay']);
      await runApplyPlanCommand({
        filePath: fx.planFilePath,
        expectedPlanHash: plan765.planHash,
        apply: true,
        stateDir: fx.stateDir,
        promptLine: okFeeder.promptLine,
      });
      expect(process.exitCode).toBe(0);
      expect(okFeeder.promptsSeen).toHaveLength(2);

      const ro9 = openWalSafeReadOnlySqlite(fx.nineDbPath);
      const roOr = openWalSafeReadOnlySqlite(fx.omniDbPath);
      try {
        const r9Ag = ro9.prepare('SELECT models FROM combos WHERE id = ?').get('9r-ag-765') as {
          models: string;
        };
        const r9Dv = ro9.prepare('SELECT models FROM combos WHERE id = ?').get('9r-dev-765') as {
          models: string;
        };
        const rOrDv = roOr.prepare('SELECT data FROM combos WHERE id = ?').get('or-dev-765') as {
          data: string;
        };
        const rOrAg = roOr.prepare('SELECT data FROM combos WHERE id = ?').get('or-ag-765') as {
          data: string;
        };

        expect(extractOrderedComboSteps(rOrDv.data)).toEqual(orDev.combo.stepsAfter);
        expect(extractOrderedComboSteps(rOrDv.data)).toHaveLength(53);
        expect(extractOrderedComboSteps(rOrAg.data)).toEqual(orAg.combo.stepsAfter);
        expect(extractOrderedComboSteps(rOrAg.data)).toHaveLength(53);
        expect(extractOrderedComboSteps(r9Ag.models)).toEqual(nrAg.combo.stepsAfter);
        expect(extractOrderedComboSteps(r9Ag.models)).toHaveLength(46);
        expect(extractOrderedComboSteps(r9Dv.models)).toEqual(nrDev.combo.stepsAfter);
        expect(extractOrderedComboSteps(r9Dv.models)).toHaveLength(45);
      } finally {
        ro9.close();
        roOr.close();
      }
    });
  });

  // ---------------------------------------------------------------------------
  // T-EOL-410 & T-INV-1..3: Schema & Structural Invariants (C93 §2.2)
  // ---------------------------------------------------------------------------
  describe('T-EOL-410 & T-INV-1..3: strict EOL-410 evidence and structural invariants', () => {
    it('T-EOL-1: rejects generic "EOL" and "OTHER" reason strings (STATIC_PLAN_SCHEMA_INVALID)', () => {
      for (const badReason of ['EOL', 'OTHER']) {
        const rawCombo = {
          router: '9router',
          comboId: '9r-dev-id-001',
          comboName: '9Router-Dev',
          preComboSha256: 'a'.repeat(64),
          postComboSha256: 'b'.repeat(64),
          stepsBefore: ['groq/a', 'groq/b', 'nvidia/dead'],
          stepsAfter: ['groq/a', 'groq/b'],
          removals: [{ indexBefore: 2, modelId: 'nvidia/dead', reason: badReason }],
        };
        const rawBody = { schemaVersion: 1, combos: [rawCombo] };
        const hash = sha256Hex(canonicalJsonStringify(rawBody));
        const rawJson = JSON.stringify({ ...rawBody, planHash: hash });
        expect(() => validateAndVerifyStaticPlan(rawJson, hash)).toThrow(
          /STATIC_PLAN_SCHEMA_INVALID/
        );
      }
      assertZeroMutations(fx);
    });

    it('T-EOL-2: rejects EOL-410 missing evidence, non-410 httpStatus, invalid eolDate, or conflicting eolDate across combos (EOL_410_EVIDENCE_INVALID, kills PRA-M16)', () => {
      const steps = ['groq/a', 'groq/b', 'nvidia/nemotron-4-340b'];
      const pre = computeComboContentHash({
        router: '9router',
        name: '9Router-Dev',
        models: steps,
      });
      const post = computeComboContentHash({
        router: '9router',
        name: '9Router-Dev',
        models: ['groq/a', 'groq/b'],
      });

      const invalidEvidenceVariants: Array<Record<string, unknown>> = [
        { indexBefore: 2, modelId: 'nvidia/nemotron-4-340b', reason: 'EOL-410' },
        {
          indexBefore: 2,
          modelId: 'nvidia/nemotron-4-340b',
          reason: 'EOL-410',
          evidence: { httpStatus: 404, eolDate: '2026-11-15' },
        },
        {
          indexBefore: 2,
          modelId: 'nvidia/nemotron-4-340b',
          reason: 'EOL-410',
          evidence: { httpStatus: 200, eolDate: '2026-11-15' },
        },
        {
          indexBefore: 2,
          modelId: 'nvidia/nemotron-4-340b',
          reason: 'EOL-410',
          evidence: { httpStatus: 410, eolDate: '' },
        },
        {
          indexBefore: 2,
          modelId: 'nvidia/nemotron-4-340b',
          reason: 'EOL-410',
          evidence: { httpStatus: 410, eolDate: 'TBD' },
        },
        {
          indexBefore: 2,
          modelId: 'nvidia/nemotron-4-340b',
          reason: 'EOL-410',
          evidence: { httpStatus: 410, eolDate: '2026-02-30' },
        },
      ];

      for (const badRemoval of invalidEvidenceVariants) {
        const body = {
          schemaVersion: 1,
          combos: [
            {
              router: '9router',
              comboId: '9r-dev-id-001',
              comboName: '9Router-Dev',
              preComboSha256: pre,
              postComboSha256: post,
              stepsBefore: steps,
              stepsAfter: ['groq/a', 'groq/b'],
              removals: [badRemoval],
            },
          ],
        };
        const h = sha256Hex(canonicalJsonStringify(body));
        expect(() =>
          validateAndVerifyStaticPlan(JSON.stringify({ ...body, planHash: h }), h)
        ).toThrow(/EOL_410_EVIDENCE_INVALID/);
      }

      // Conflicting eolDate for the same modelId across two combos
      const conflictingPlan = finalizeStaticPlan([
        buildPlanCombo({
          router: '9router',
          comboId: '9r-1',
          comboName: '9Router-Dev',
          stepsBefore: steps,
          removals: [
            {
              indexBefore: 2,
              modelId: 'nvidia/nemotron-4-340b',
              reason: 'EOL-410',
              evidence: { httpStatus: 410, eolDate: '2026-11-15' },
            },
          ],
        }),
        buildPlanCombo({
          router: 'omniroute',
          comboId: 'or-1',
          comboName: 'OmniRoute-Dev',
          stepsBefore: steps,
          removals: [
            {
              indexBefore: 2,
              modelId: 'nvidia/nemotron-4-340b',
              reason: 'EOL-410',
              evidence: { httpStatus: 410, eolDate: '2026-11-29' },
            },
          ],
        }),
      ]);
      expect(() =>
        validateAndVerifyStaticPlan(JSON.stringify(conflictingPlan), conflictingPlan.planHash)
      ).toThrow(/EOL_410_EVIDENCE_INVALID/);
      assertZeroMutations(fx);
    });

    it('T-EOL-3: rejects evidence attached to non-EOL-410 reasons under strict schema', () => {
      for (const reason of ['PU', 'PAID', 'ABS', 'DUP']) {
        const steps = ['groq/a', 'groq/b', 'openai/drop'];
        const body = {
          schemaVersion: 1,
          combos: [
            {
              router: '9router',
              comboId: '9r-dev-id-001',
              comboName: '9Router-Dev',
              preComboSha256: computeComboContentHash({
                router: '9router',
                name: '9Router-Dev',
                models: steps,
              }),
              postComboSha256: computeComboContentHash({
                router: '9router',
                name: '9Router-Dev',
                models: ['groq/a', 'groq/b'],
              }),
              stepsBefore: steps,
              stepsAfter: ['groq/a', 'groq/b'],
              removals: [
                {
                  indexBefore: 2,
                  modelId: 'openai/drop',
                  reason,
                  evidence: { httpStatus: 410, eolDate: '2026-11-15' },
                },
              ],
            },
          ],
        };
        const h = sha256Hex(canonicalJsonStringify(body));
        expect(() =>
          validateAndVerifyStaticPlan(JSON.stringify({ ...body, planHash: h }), h)
        ).toThrow(/STATIC_PLAN_SCHEMA_INVALID/);
      }
    });

    it('T-INV-1: preview mode (without --apply) performs 0 mutations even on non-TTY', async () => {
      setTtyState(false, false);
      const plan = finalizeStaticPlan([
        buildPlanCombo({
          router: '9router',
          comboId: '9r-dev-id-001',
          comboName: '9Router-Dev',
          stepsBefore: [
            'groq/llama-3.3-70b',
            'openrouter/free-alpha',
            'openai/paid-gpt4',
            'nvidia/nemotron-4-340b',
            'groq/mixtral-8x7b',
            'mistral/codestral-free',
          ],
          removals: [{ indexBefore: 2, modelId: 'openai/paid-gpt4', reason: 'PAID' }],
        }),
      ]);
      writePlanJson(fx.planFilePath, plan);

      const outLines: string[] = [];
      const spy = vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => {
        outLines.push(a.map(String).join(' '));
      });
      try {
        await runApplyPlanCommand({
          filePath: fx.planFilePath,
          expectedPlanHash: plan.planHash,
          apply: false,
          stateDir: fx.stateDir,
        });
      } finally {
        spy.mockRestore();
      }
      expect(outLines.join('\n')).toContain('9Router-Dev');
      assertZeroMutations(fx);
    });

    it('T-INV-2: rejects plans leaving fewer than 2 steps (MIN_STEPS_VIOLATION: 5 -> 1 and 2 -> 0)', () => {
      const fiveToOne = finalizeStaticPlan([
        buildPlanCombo({
          router: '9router',
          comboId: '9r-min-1',
          comboName: '9Router-Dev',
          stepsBefore: ['groq/1', 'groq/2', 'groq/3', 'groq/4', 'groq/5'],
          removals: [
            { indexBefore: 1, modelId: 'groq/2', reason: 'PU' },
            { indexBefore: 2, modelId: 'groq/3', reason: 'PU' },
            { indexBefore: 3, modelId: 'groq/4', reason: 'PU' },
            { indexBefore: 4, modelId: 'groq/5', reason: 'PU' },
          ],
        }),
      ]);
      expect(() =>
        validateAndVerifyStaticPlan(JSON.stringify(fiveToOne), fiveToOne.planHash)
      ).toThrow(/MIN_STEPS_VIOLATION/);

      const twoToZero = finalizeStaticPlan([
        buildPlanCombo({
          router: '9router',
          comboId: '9r-min-0',
          comboName: '9Router-Dev',
          stepsBefore: ['groq/1', 'groq/2'],
          removals: [
            { indexBefore: 0, modelId: 'groq/1', reason: 'PU' },
            { indexBefore: 1, modelId: 'groq/2', reason: 'PU' },
          ],
        }),
      ]);
      expect(() =>
        validateAndVerifyStaticPlan(JSON.stringify(twoToZero), twoToZero.planHash)
      ).toThrow(/MIN_STEPS_VIOLATION/);
      assertZeroMutations(fx);
    });

    it('T-INV-3: rejects excluded test combo names matching /^test-\\d+$/i (EXCLUDED_TEST_COMBO)', () => {
      for (const badName of ['test-1', 'test-2', 'TEST-3']) {
        const testComboPlan = finalizeStaticPlan([
          buildPlanCombo({
            router: '9router',
            comboId: '9r-test-id',
            comboName: badName,
            stepsBefore: ['groq/a', 'groq/b', 'groq/c'],
            removals: [{ indexBefore: 2, modelId: 'groq/c', reason: 'PU' }],
          }),
        ]);
        expect(() =>
          validateAndVerifyStaticPlan(JSON.stringify(testComboPlan), testComboPlan.planHash)
        ).toThrow(/EXCLUDED_TEST_COMBO/);
      }
      assertZeroMutations(fx);
    });
  });
});
