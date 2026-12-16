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
 *  - T2d (1/2): C94 §2.2 cross-router rollback restoring router 1 to exact `preComboSha256` and raw JSON
 *    when router 2 fails during `BEGIN IMMEDIATE` write or post-write read-back (kills PRA-M18)
 *  - T-NONCHAT (1/2/3): C94 §3.2 & §3.3 strict `NON-CHAT` modality evidence, `provenance` hash-lock,
 *    `781`-step `R5` integer gate (`"780"` / `"782"` rejected), and 7-column preview/JSON breakdown (kills PRA-M19)
 *  - T-LOWCTX (1/2/3): C95 §3.1 strict `LOW-CTX` `< 128k` `contextLength` evidence (`1..127999`),
 *    `789`-step `R5` integer gate (`"788"` / `"790"` rejected; `"789"` + `"chay"` -> `44, 44, 43, 42`),
 *    and 7-column preview/JSON breakdown (kills PRA-M20)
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
import {
  KNOWN_HOT_TABLES,
  NEVER_HOT_CONFIG_TABLES,
  fingerprintDb,
  hashRows,
  isNeverHotConfigTable,
  runFence,
  type Opener as FenceOpener,
} from '@routersync/daemon';
import { clearInstalledRouterDbPaths } from '../src/config/loader.js';
import {
  computeComboContentHash,
  detectDirectWriteDrift,
  extractOrderedComboSteps,
} from '../src/sync/combo-content-hash.js';
import {
  HOT_TABLES,
  applyStepRemovals,
  detectDynamicNoisyTables,
  diffFenceTables,
  mintCliHumanConfirmedToken,
  tableFenceAtPath,
  tableFenceDetail,
  verifyOrderedStepsReadBack,
} from '../src/sync/write.js';
import {
  openWalSafeReadOnlySqlite,
  validateAndVerifyStaticPlan,
  type LowCtxEvidence,
  type NonChatEvidence,
  type StaticPlanCombo,
  type StaticPlanFile,
  type StaticPlanProvenance,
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

type TestPlanRemovalItem =
  | StaticPlanRemovalItem
  | {
      indexBefore: number;
      modelId: string;
      reason: 'NON-CHAT';
      evidence: NonChatEvidence;
    }
  | {
      indexBefore: number;
      modelId: string;
      reason: 'LOW-CTX';
      evidence: LowCtxEvidence;
    };

function buildPlanCombo(params: {
  router: '9router' | 'omniroute';
  comboId: string;
  comboName: string;
  stepsBefore: string[];
  removals: TestPlanRemovalItem[];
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
    removals: params.removals as StaticPlanRemovalItem[],
  };
}

function finalizeStaticPlan(
  combos: StaticPlanCombo[],
  provenance?: StaticPlanProvenance
): StaticPlanFile & { provenance?: StaticPlanProvenance } {
  const bodyWithoutHash = {
    schemaVersion: 1 as const,
    ...(provenance ? { provenance } : {}),
    combos,
  };
  const planHash = sha256Hex(canonicalJsonStringify(bodyWithoutHash));
  return {
    schemaVersion: 1,
    planHash,
    ...(provenance ? { provenance } : {}),
    combos,
  } as StaticPlanFile & { provenance?: StaticPlanProvenance };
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

    it('T2d: rolls back already-committed router 1 to exact preComboSha256 and raw JSON when router 2 fails during write (T2d-1) or post-write verify (T2d-2) (C94 §2.2, kills PRA-M18)', async () => {
      const fixedNow = '2026-12-06T19:00:00.000Z';
      const nineSteps = [
        'groq/llama-3.3-70b',
        'openrouter/free-alpha',
        'openai/paid-gpt4',
        'nvidia/nemotron-3-ultra',
        'groq/mixtral-8x7b',
        'mistral/codestral-free',
      ];
      const omniWeightedModels = [
        { model: 'groq/llama-3.3-70b', weight: 1 },
        { model: 'openrouter/free-beta', weight: 0.9 },
        { model: 'openai/paid-gpt4o', weight: 1 },
        { model: 'nvidia/nemotron-3-super', weight: 1 },
        { model: 'groq/gemma2-9b', weight: 0.75 },
      ];
      const preApplyRawModels = JSON.stringify(nineSteps, null, 2);
      const preApplyRawData = JSON.stringify(
        {
          name: 'OmniRoute-Dev',
          strategy: 'round-robin',
          managed: false,
          models: omniWeightedModels,
        },
        null,
        2
      );

      const plan = finalizeStaticPlan([
        buildPlanCombo({
          router: '9router',
          comboId: '9r-t2d',
          comboName: '9Router-Dev',
          stepsBefore: nineSteps,
          removals: [{ indexBefore: 2, modelId: 'openai/paid-gpt4', reason: 'PAID' }],
        }),
        buildPlanCombo({
          router: 'omniroute',
          comboId: 'or-t2d',
          comboName: 'OmniRoute-Dev',
          stepsBefore: omniWeightedModels.map((m) => m.model),
          removals: [{ indexBefore: 2, modelId: 'openai/paid-gpt4o', reason: 'PAID' }],
        }),
      ]);
      writePlanJson(fx.planFilePath, plan);

      const seedBothRoutersClean = (): void => {
        initNineRouterDb(fx.nineDbPath, [
          {
            id: '9r-t2d',
            name: '9Router-Dev',
            modelsJson: preApplyRawModels,
            createdAt: fixedNow,
            updatedAt: fixedNow,
          },
        ]);
        initOmniRouteDb(fx.omniDbPath, [
          {
            id: 'or-t2d',
            name: 'OmniRoute-Dev',
            dataJson: preApplyRawData,
            createdAt: fixedNow,
            updatedAt: fixedNow,
          },
        ]);
      };

      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date(fixedNow));
      try {
        const captured: Array<Parameters<typeof runApplyPlanCommand>[0]> = [];
        const wrapped = vi.fn(runApplyPlanCommand).mockImplementation((opts) => {
          captured.push(opts);
          return runApplyPlanCommand(opts);
        });
        // -------------------------------------------------------------------
        // Subcase T2d-1: Router 1 commits -> Router 2 throws inside BEGIN IMMEDIATE
        // -------------------------------------------------------------------
        seedBothRoutersClean();
        const fence9BeforeT2d1 = tableFenceDetail('9router');

        await expect(
          wrapped({
            filePath: fx.planFilePath,
            expectedPlanHash: plan.planHash,
            apply: true,
            stateDir: fx.stateDir,
            promptLine: makePromptFeeder(['chay']).promptLine,
            beforeRouterWriteHook: (router, dbPath) => {
              if (router === 'omniroute') {
                const mutator = openRawBetterSqliteWrite(dbPath);
                try {
                  const driftedModels = omniWeightedModels.map((m, idx) =>
                    idx === 0 ? { model: 'groq/drifted-after-router1-commit', weight: m.weight } : m
                  );
                  mutator
                    .prepare('UPDATE combos SET data = ? WHERE id = ?')
                    .run(
                      JSON.stringify({
                        name: 'OmniRoute-Dev',
                        strategy: 'round-robin',
                        managed: false,
                        models: driftedModels,
                      }),
                      'or-t2d'
                    );
                } finally {
                  mutator.close();
                }
              }
            },
          })
        ).rejects.toThrow(/COMBO_CONTENT_DRIFT_TOCTOU/);

        const ro9AfterT2d1 = openWalSafeReadOnlySqlite(fx.nineDbPath);
        try {
          const row9 = ro9AfterT2d1
            .prepare('SELECT models FROM combos WHERE id = ?')
            .get('9r-t2d') as { models: string };
          expect(row9.models).toBe(preApplyRawModels);
          expect(
            computeComboContentHash({
              router: '9router',
              name: '9Router-Dev',
              models: row9.models,
            })
          ).toBe(plan.combos[0]!.preComboSha256);
        } finally {
          ro9AfterT2d1.close();
        }

        const diff9T2d1 = diffFenceTables(fence9BeforeT2d1, tableFenceDetail('9router'));
        expect(diff9T2d1.verdict).toBe('PASS');
        expect(diff9T2d1.unexpectedDiff).toBe(0);
        const combosRow9T2d1 = diff9T2d1.rows.find((r) => r.table === 'combos');
        expect(combosRow9T2d1?.status).toBe('SAME');
        expect(combosRow9T2d1?.hashAfter).toBe(combosRow9T2d1?.hashBefore);

        const histT2d1 = readApplyHistory(fx.stateDir);
        expect(histT2d1.valid).toBe(true);
        const r1ReceiptT2d1 = histT2d1.receipts.find(
          (r) => r.target === 'router:9router/9Router-Dev' && r.operation === 'apply-plan'
        );
        expect(r1ReceiptT2d1).toBeDefined();
        expect(r1ReceiptT2d1?.rolledBack).toBe(true);
        expect(r1ReceiptT2d1?.success).toBe(false);
        expect(r1ReceiptT2d1?.readBackVerified).toBe(false);
        expect(fs.existsSync(path.join(fx.syncStateDir, 'last-sync.json'))).toBe(false);
        expect(fs.existsSync(path.join(fx.syncStateDir, 'sync-last.json'))).toBe(false);
        expect(fs.existsSync(path.join(fx.syncStateDir, 'last-applied.json'))).toBe(false);

        // -------------------------------------------------------------------
        // Subcase T2d-2: Router 1 commits -> Router 2 commits -> Router 2 fails post-write verify
        // -------------------------------------------------------------------
        fs.rmSync(fx.stateDir, { recursive: true, force: true });
        fs.mkdirSync(fx.stateDir, { recursive: true });
        seedBothRoutersClean();
        const fence9BeforeT2d2 = tableFenceDetail('9router');
        const fenceOmniBeforeT2d2 = tableFenceDetail('omniroute');

        await expect(
          wrapped({
            filePath: fx.planFilePath,
            expectedPlanHash: plan.planHash,
            apply: true,
            stateDir: fx.stateDir,
            backgroundSampleMs: 0,
            promptLine: makePromptFeeder(['chay']).promptLine,
            afterRouterWriteBeforeVerifyHook: (router, dbPath) => {
              if (router === 'omniroute') {
                const corruptor = openRawBetterSqliteWrite(dbPath);
                try {
                  const row = corruptor
                    .prepare('SELECT data FROM combos WHERE id = ?')
                    .get('or-t2d') as { data: string };
                  const parsed = JSON.parse(row.data) as {
                    name: string;
                    strategy: string;
                    managed: boolean;
                    models: Array<{ model: string; weight: number }>;
                  };
                  parsed.models[0] = {
                    model: 'groq/corrupted-same-len',
                    weight: parsed.models[0]!.weight,
                  };
                  corruptor
                    .prepare('UPDATE combos SET data = ? WHERE id = ?')
                    .run(JSON.stringify(parsed), 'or-t2d');
                } finally {
                  corruptor.close();
                }
              }
            },
          })
        ).rejects.toThrow(/APPLY_PLAN_READ_BACK_FAILED/);

        const ro9AfterT2d2 = openWalSafeReadOnlySqlite(fx.nineDbPath);
        const roOmniAfterT2d2 = openWalSafeReadOnlySqlite(fx.omniDbPath);
        try {
          const post9 = ro9AfterT2d2
            .prepare('SELECT models FROM combos WHERE id = ?')
            .get('9r-t2d') as { models: string };
          const postOmni = roOmniAfterT2d2
            .prepare('SELECT data FROM combos WHERE id = ?')
            .get('or-t2d') as { data: string };

          expect(post9.models).toBe(preApplyRawModels);
          expect(postOmni.data).toBe(preApplyRawData);
          expect(
            computeComboContentHash({
              router: '9router',
              name: '9Router-Dev',
              models: post9.models,
            })
          ).toBe(plan.combos[0]!.preComboSha256);
          expect(
            computeComboContentHash({
              router: 'omniroute',
              name: 'OmniRoute-Dev',
              models: postOmni.data,
            })
          ).toBe(plan.combos[1]!.preComboSha256);
        } finally {
          ro9AfterT2d2.close();
          roOmniAfterT2d2.close();
        }

        const diff9T2d2 = diffFenceTables(fence9BeforeT2d2, tableFenceDetail('9router'));
        const diffOmniT2d2 = diffFenceTables(fenceOmniBeforeT2d2, tableFenceDetail('omniroute'));
        expect(diff9T2d2.verdict).toBe('PASS');
        expect(diff9T2d2.unexpectedDiff).toBe(0);
        expect(diff9T2d2.rows.find((r) => r.table === 'combos')?.status).toBe('SAME');
        expect(diffOmniT2d2.verdict).toBe('PASS');
        expect(diffOmniT2d2.unexpectedDiff).toBe(0);
        expect(diffOmniT2d2.rows.find((r) => r.table === 'combos')?.status).toBe('SAME');

        const histT2d2 = readApplyHistory(fx.stateDir);
        expect(histT2d2.valid).toBe(true);
        const applyPlanReceipts = histT2d2.receipts.filter((r) => r.operation === 'apply-plan');
        expect(applyPlanReceipts).toHaveLength(2);
        expect(applyPlanReceipts.every((r) => r.rolledBack === true && r.success === false)).toBe(
          true
        );
        expect(fs.existsSync(path.join(fx.syncStateDir, 'last-sync.json'))).toBe(false);
        expect(fs.existsSync(path.join(fx.syncStateDir, 'sync-last.json'))).toBe(false);
        expect(fs.existsSync(path.join(fx.syncStateDir, 'last-applied.json'))).toBe(false);
        // RED assertion: T2d-1/T2d-2 must pass backgroundSampleMs: 0 so the 2s pre-write
        // wait does not block rollback. Fails until the fix commit lands.
        expect(captured.some((o) => o.backgroundSampleMs === 0)).toBe(true);
      } finally {
        vi.useRealTimers();
      }
    });

    it('T-SAMPLE-WINDOW-INJECTABLE: backgroundSampleMs: 0 does not wait the 2s pre-write sample window', async () => {
      const fixedNow = '2026-12-06T19:00:00.000Z';
      const nineSteps = ['groq/llama-3.3-70b', 'openrouter/free-alpha', 'openai/paid-gpt4', 'nvidia/nemotron-3-ultra', 'groq/mixtral-8x7b', 'mistral/codestral-free'];
      const omniWeightedModels = [
        { model: 'groq/llama-3.3-70b', weight: 1 },
        { model: 'openrouter/free-beta', weight: 0.9 },
        { model: 'openai/paid-gpt4o', weight: 1 },
        { model: 'nvidia/nemotron-3-super', weight: 1 },
        { model: 'groq/gemma2-9b', weight: 0.75 },
      ];
      const preApplyRawModels = JSON.stringify(nineSteps, null, 2);
      const preApplyRawData = JSON.stringify({ name: 'OmniRoute-Dev', strategy: 'round-robin', managed: false, models: omniWeightedModels }, null, 2);

      const plan = finalizeStaticPlan([
        buildPlanCombo({ router: '9router', comboId: '9r-sample', comboName: '9Router-Dev', stepsBefore: nineSteps, removals: [{ indexBefore: 2, modelId: 'openai/paid-gpt4', reason: 'PAID' }] }),
        buildPlanCombo({ router: 'omniroute', comboId: 'or-sample', comboName: 'OmniRoute-Dev', stepsBefore: omniWeightedModels.map((m) => m.model), removals: [{ indexBefore: 2, modelId: 'openai/paid-gpt4o', reason: 'PAID' }] }),
      ]);
      writePlanJson(fx.planFilePath, plan);

      fs.mkdirSync(fx.stateDir, { recursive: true });
      initNineRouterDb(fx.nineDbPath, [{ id: '9r-sample', name: '9Router-Dev', modelsJson: preApplyRawModels, createdAt: fixedNow, updatedAt: fixedNow }]);
      initOmniRouteDb(fx.omniDbPath, [{ id: 'or-sample', name: 'OmniRoute-Dev', dataJson: preApplyRawData, createdAt: fixedNow, updatedAt: fixedNow }]);

      const start = Date.now();
      const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
      await expect(
        runApplyPlanCommand({
          filePath: fx.planFilePath,
          expectedPlanHash: plan.planHash,
          apply: true,
          stateDir: fx.stateDir,
          backgroundSampleMs: 0,
          promptLine: makePromptFeeder(['chay']).promptLine,
          beforeRouterWriteHook: (router, dbPath) => {
            if (router === 'omniroute') {
              const mutator = openRawBetterSqliteWrite(dbPath);
              try {
                const driftedModels = omniWeightedModels.map((m, idx) => idx === 0 ? { model: 'groq/drifted-after-router1-commit', weight: m.weight } : m);
                mutator.prepare('UPDATE combos SET data = ? WHERE id = ?').run(JSON.stringify({ name: 'OmniRoute-Dev', strategy: 'round-robin', managed: false, models: driftedModels }), 'or-sample');
              } finally {
                mutator.close();
              }
            }
          },
        })
      ).rejects.toThrow(/COMBO_CONTENT_DRIFT_TOCTOU/);
      expect(setTimeoutSpy).not.toHaveBeenCalledWith(expect.anything(), 2000);
      setTimeoutSpy.mockRestore();
    });

    it('T-SAMPLE-WINDOW-DEFAULT: default backgroundSampleMs still waits ~2000ms', async () => {
      const fixedNow = '2026-12-06T19:00:00.000Z';
      const nineSteps = ['groq/llama-3.3-70b', 'openrouter/free-alpha', 'openai/paid-gpt4', 'nvidia/nemotron-3-ultra', 'groq/mixtral-8x7b', 'mistral/codestral-free'];
      const omniWeightedModels = [
        { model: 'groq/llama-3.3-70b', weight: 1 },
        { model: 'openrouter/free-beta', weight: 0.9 },
        { model: 'openai/paid-gpt4o', weight: 1 },
        { model: 'nvidia/nemotron-3-super', weight: 1 },
        { model: 'groq/gemma2-9b', weight: 0.75 },
      ];
      const preApplyRawModels = JSON.stringify(nineSteps, null, 2);
      const preApplyRawData = JSON.stringify({ name: 'OmniRoute-Dev', strategy: 'round-robin', managed: false, models: omniWeightedModels }, null, 2);

      const plan = finalizeStaticPlan([
        buildPlanCombo({ router: '9router', comboId: '9r-default', comboName: '9Router-Dev', stepsBefore: nineSteps, removals: [{ indexBefore: 2, modelId: 'openai/paid-gpt4', reason: 'PAID' }] }),
        buildPlanCombo({ router: 'omniroute', comboId: 'or-default', comboName: 'OmniRoute-Dev', stepsBefore: omniWeightedModels.map((m) => m.model), removals: [{ indexBefore: 2, modelId: 'openai/paid-gpt4o', reason: 'PAID' }] }),
      ]);
      writePlanJson(fx.planFilePath, plan);

      fs.mkdirSync(fx.stateDir, { recursive: true });
      initNineRouterDb(fx.nineDbPath, [{ id: '9r-default', name: '9Router-Dev', modelsJson: preApplyRawModels, createdAt: fixedNow, updatedAt: fixedNow }]);
      initOmniRouteDb(fx.omniDbPath, [{ id: 'or-default', name: 'OmniRoute-Dev', dataJson: preApplyRawData, createdAt: fixedNow, updatedAt: fixedNow }]);

      const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
      await expect(
        runApplyPlanCommand({
          filePath: fx.planFilePath,
          expectedPlanHash: plan.planHash,
          apply: true,
          stateDir: fx.stateDir,
          promptLine: makePromptFeeder(['chay']).promptLine,
          beforeRouterWriteHook: (router, dbPath) => {
            if (router === 'omniroute') {
              const mutator = openRawBetterSqliteWrite(dbPath);
              try {
                const driftedModels = omniWeightedModels.map((m, idx) => idx === 0 ? { model: 'groq/drifted-after-router1-commit', weight: m.weight } : m);
                mutator.prepare('UPDATE combos SET data = ? WHERE id = ?').run(JSON.stringify({ name: 'OmniRoute-Dev', strategy: 'round-robin', managed: false, models: driftedModels }), 'or-default');
              } finally {
                mutator.close();
              }
            }
          },
        })
      ).rejects.toThrow(/COMBO_CONTENT_DRIFT_TOCTOU/);
      expect(setTimeoutSpy).toHaveBeenCalledWith(expect.any(Function), 2000);
      setTimeoutSpy.mockRestore();
    });

    // T-SAMPLE-WINDOW-LARGE: waits the configured window then read-back detects post-write corruption.
    // Note: this only asserts read-back catches a post-write change. Dynamic-noisy-table detection is
    // covered directly by unit tests for `detectDynamicNoisyTables` inside `T-LOWCTX-3` and
    // `T-FENCE-STATIC-HOT-NEVER-HOT-GUARD` in this file — not by T2d. T2d is a rollback test and, with
    // `backgroundSampleMs: 0`, it does not wait at all.
    it('T-SAMPLE-WINDOW-LARGE: waits the configured window then read-back detects post-write corruption', async () => {
      const fixedNow = '2026-12-06T19:00:00.000Z';
      const nineSteps = ['groq/llama-3.3-70b', 'openrouter/free-alpha', 'openai/paid-gpt4', 'nvidia/nemotron-3-ultra', 'groq/mixtral-8x7b', 'mistral/codestral-free'];
      const omniWeightedModels = [
        { model: 'groq/llama-3.3-70b', weight: 1 },
        { model: 'openrouter/free-beta', weight: 0.9 },
        { model: 'openai/paid-gpt4o', weight: 1 },
        { model: 'nvidia/nemotron-3-super', weight: 1 },
        { model: 'groq/gemma2-9b', weight: 0.75 },
      ];
      const preApplyRawModels = JSON.stringify(nineSteps, null, 2);
      const preApplyRawData = JSON.stringify({ name: 'OmniRoute-Dev', strategy: 'round-robin', managed: false, models: omniWeightedModels }, null, 2);

      const plan = finalizeStaticPlan([
        buildPlanCombo({ router: '9router', comboId: '9r-large', comboName: '9Router-Dev', stepsBefore: nineSteps, removals: [{ indexBefore: 2, modelId: 'openai/paid-gpt4', reason: 'PAID' }] }),
        buildPlanCombo({ router: 'omniroute', comboId: 'or-large', comboName: 'OmniRoute-Dev', stepsBefore: omniWeightedModels.map((m) => m.model), removals: [{ indexBefore: 2, modelId: 'openai/paid-gpt4o', reason: 'PAID' }] }),
      ]);
      writePlanJson(fx.planFilePath, plan);

      fs.mkdirSync(fx.stateDir, { recursive: true });
      initNineRouterDb(fx.nineDbPath, [{ id: '9r-large', name: '9Router-Dev', modelsJson: preApplyRawModels, createdAt: fixedNow, updatedAt: fixedNow }]);
      initOmniRouteDb(fx.omniDbPath, [{ id: 'or-large', name: 'OmniRoute-Dev', dataJson: preApplyRawData, createdAt: fixedNow, updatedAt: fixedNow }]);

      await expect(
        runApplyPlanCommand({
          filePath: fx.planFilePath,
          expectedPlanHash: plan.planHash,
          apply: true,
          stateDir: fx.stateDir,
          backgroundSampleMs: 2000,
          promptLine: makePromptFeeder(['chay']).promptLine,
          afterRouterWriteBeforeVerifyHook: (router, dbPath) => {
            if (router === 'omniroute') {
              const corruptor = openRawBetterSqliteWrite(dbPath);
              try {
                const row = corruptor.prepare('SELECT data FROM combos WHERE id = ?').get('or-large') as { data: string };
                const parsed = JSON.parse(row.data) as { name: string; strategy: string; managed: boolean; models: Array<{ model: string; weight: number }> };
                parsed.models[0] = { model: 'groq/corrupted-same-len', weight: parsed.models[0]!.weight };
                corruptor.prepare('UPDATE combos SET data = ? WHERE id = ?').run(JSON.stringify(parsed), 'or-large');
              } finally {
                corruptor.close();
              }
            }
          },
        })
      ).rejects.toThrow(/APPLY_PLAN_READ_BACK_FAILED/);
    });

    it('T-SAMPLE-WINDOW-CUSTOM: backgroundSampleMs: 123 waits exactly the injected value, not skipped nor forced to 2s (kills M3)', async () => {
      const fixedNow = '2026-12-06T19:00:00.000Z';
      const nineSteps = ['groq/llama-3.3-70b', 'openrouter/free-alpha', 'openai/paid-gpt4', 'nvidia/nemotron-3-ultra', 'groq/mixtral-8x7b', 'mistral/codestral-free'];
      const omniWeightedModels = [
        { model: 'groq/llama-3.3-70b', weight: 1 },
        { model: 'openrouter/free-beta', weight: 0.9 },
        { model: 'openai/paid-gpt4o', weight: 1 },
        { model: 'nvidia/nemotron-3-super', weight: 1 },
        { model: 'groq/gemma2-9b', weight: 0.75 },
      ];
      const preApplyRawModels = JSON.stringify(nineSteps, null, 2);
      const preApplyRawData = JSON.stringify({ name: 'OmniRoute-Dev', strategy: 'round-robin', managed: false, models: omniWeightedModels }, null, 2);

      const plan = finalizeStaticPlan([
        buildPlanCombo({ router: '9router', comboId: '9r-custom', comboName: '9Router-Dev', stepsBefore: nineSteps, removals: [{ indexBefore: 2, modelId: 'openai/paid-gpt4', reason: 'PAID' }] }),
        buildPlanCombo({ router: 'omniroute', comboId: 'or-custom', comboName: 'OmniRoute-Dev', stepsBefore: omniWeightedModels.map((m) => m.model), removals: [{ indexBefore: 2, modelId: 'openai/paid-gpt4o', reason: 'PAID' }] }),
      ]);
      writePlanJson(fx.planFilePath, plan);

      fs.mkdirSync(fx.stateDir, { recursive: true });
      initNineRouterDb(fx.nineDbPath, [{ id: '9r-custom', name: '9Router-Dev', modelsJson: preApplyRawModels, createdAt: fixedNow, updatedAt: fixedNow }]);
      initOmniRouteDb(fx.omniDbPath, [{ id: 'or-custom', name: 'OmniRoute-Dev', dataJson: preApplyRawData, createdAt: fixedNow, updatedAt: fixedNow }]);

      const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
      await expect(
        runApplyPlanCommand({
          filePath: fx.planFilePath,
          expectedPlanHash: plan.planHash,
          apply: true,
          stateDir: fx.stateDir,
          backgroundSampleMs: 123,
          promptLine: makePromptFeeder(['chay']).promptLine,
          afterRouterWriteBeforeVerifyHook: (router, dbPath) => {
            if (router === 'omniroute') {
              const corruptor = openRawBetterSqliteWrite(dbPath);
              try {
                const row = corruptor.prepare('SELECT data FROM combos WHERE id = ?').get('or-custom') as { data: string };
                const parsed = JSON.parse(row.data) as { name: string; strategy: string; managed: boolean; models: Array<{ model: string; weight: number }> };
                parsed.models[0] = { model: 'groq/corrupted-same-len', weight: parsed.models[0]!.weight };
                corruptor.prepare('UPDATE combos SET data = ? WHERE id = ?').run(JSON.stringify(parsed), 'or-custom');
              } finally {
                corruptor.close();
              }
            }
          },
        })
      ).rejects.toThrow(/APPLY_PLAN_READ_BACK_FAILED/);
      expect(setTimeoutSpy).toHaveBeenCalledWith(expect.any(Function), 123);
      setTimeoutSpy.mockRestore();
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
        'NON-CHAT': 0,
        'LOW-CTX': 0,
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

  // ---------------------------------------------------------------------------
  // T-NONCHAT-1..3: C94 §3.2 & §3.3 NON-CHAT Modality Evidence & Plan Provenance
  // ---------------------------------------------------------------------------
  describe('T-NONCHAT-1..3: strict NON-CHAT modality evidence, provenance hash-locking, and 781-step R5 gate', () => {
    it('T-NONCHAT-1: validates NON-CHAT modality evidence, provenance hash-locking, and R5 exact integer gate', async () => {
      const detectorEvidence: NonChatEvidence = {
        modality: 'detector',
        source: 'c94-dataai-modality-audit',
        note: 'Synthetic video detector NIM endpoint; non-chat modality',
      };
      const speechEvidence: NonChatEvidence = {
        modality: 'speech',
        source: 'c94-dataai-modality-audit',
        note: 'Audio/voice streaming or TTS endpoint; incompatible with chat completions',
      };
      const translationEvidence: NonChatEvidence = {
        modality: 'translation',
        source: 'c94-dataai-modality-audit',
        note: 'Dedicated single-task machine translation specialist; out-of-scope for chat/agent combos',
      };

      const makeC94Combo = (params: {
        router: '9router' | 'omniroute';
        id: string;
        name: string;
        total: number;
        pu: number;
        paid: number;
        abs: number;
        dup: number;
        eol: number;
        nonChatItems: Array<{ modelId: string; evidence: NonChatEvidence }>;
      }): { stepsBefore: string[]; combo: StaticPlanCombo } => {
        const dropTotal =
          params.pu +
          params.paid +
          params.abs +
          params.dup +
          params.eol +
          params.nonChatItems.length;
        const keepTotal = params.total - dropTotal;
        const steps: string[] = [];
        const removals: TestPlanRemovalItem[] = [];

        for (let i = 0; i < keepTotal; i += 1) {
          if (i < params.dup) {
            steps.push(`groq/dup-c94-${i}`);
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
          const m = `groq/dup-c94-${i}`;
          steps.push(m);
          removals.push({ indexBefore: idx, modelId: m, reason: 'DUP' });
        }
        for (let i = 0; i < params.eol; i += 1, idx += 1) {
          const m = `nvidia/eol-410-c94-${i}`;
          steps.push(m);
          removals.push({
            indexBefore: idx,
            modelId: m,
            reason: 'EOL-410',
            evidence: { httpStatus: 410, eolDate: '2026-11-24' },
          });
        }
        for (const nc of params.nonChatItems) {
          steps.push(nc.modelId);
          removals.push({
            indexBefore: idx,
            modelId: nc.modelId,
            reason: 'NON-CHAT',
            evidence: nc.evidence,
          });
          idx += 1;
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

      const omniNonChat7: Array<{ modelId: string; evidence: NonChatEvidence }> = [
        { modelId: 'gemini/models/gemini-3.8-live', evidence: speechEvidence },
        { modelId: 'gemini/models/gemini-3.8-live-extended-thinking', evidence: speechEvidence },
        { modelId: 'groq/canopylabs/orpheus-arabic-saudi', evidence: speechEvidence },
        { modelId: 'groq/canopylabs/orpheus-v1-english', evidence: speechEvidence },
        { modelId: 'cohere/command-a-translate-08-2025', evidence: translationEvidence },
        { modelId: 'nvidia/nvidia/ai-synthetic-video-detector', evidence: detectorEvidence },
        { modelId: 'nvidia/nvidia/riva-translate-4b-instruct-v2', evidence: translationEvidence },
      ];
      const nineNonChat1: Array<{ modelId: string; evidence: NonChatEvidence }> = [
        { modelId: 'cohere/command-a-translate-08-2025', evidence: translationEvidence },
      ];

      // Exact C94 topology: 962 -> 181 (-781: 525 PU + 126 PAID + 32 ABS + 10 DUP + 72 EOL-410 + 16 NON-CHAT)
      const orDev = makeC94Combo({
        router: 'omniroute',
        id: 'or-dev-781',
        name: 'OmniRoute-Dev',
        total: 251,
        pu: 106,
        paid: 59,
        abs: 8,
        dup: 5,
        eol: 20,
        nonChatItems: omniNonChat7,
      });
      const orAg = makeC94Combo({
        router: 'omniroute',
        id: 'or-ag-781',
        name: 'OmniRoute-Agent',
        total: 251,
        pu: 106,
        paid: 59,
        abs: 8,
        dup: 5,
        eol: 20,
        nonChatItems: omniNonChat7,
      });
      const nrAg = makeC94Combo({
        router: '9router',
        id: '9r-ag-781',
        name: '9Router-Agent',
        total: 230,
        pu: 156,
        paid: 4,
        abs: 8,
        dup: 0,
        eol: 16,
        nonChatItems: nineNonChat1,
      });
      const nrDev = makeC94Combo({
        router: '9router',
        id: '9r-dev-781',
        name: '9Router-Dev',
        total: 230,
        pu: 157,
        paid: 4,
        abs: 8,
        dup: 0,
        eol: 16,
        nonChatItems: nineNonChat1,
      });

      const provenance: StaticPlanProvenance = {
        generatedAt: '2026-12-06T19:15:00.000Z',
        generatorCommand: 'node <C94_GEN>/build-plan.mjs',
        expiryRule: 'invalidate-on-any-preComboSha256-drift',
        baselineRefs: [
          'v2b:79c6f4ac2da6b7cfb6bfaa54993af6b7f8489b4ab090243c00c8bf7bab6f9620',
          'nvidia-eol-410:c93-s5-72-steps',
          'non-chat:c94-dataai-s3.2',
        ],
      };

      const plan781 = finalizeStaticPlan(
        [orDev.combo, orAg.combo, nrAg.combo, nrDev.combo],
        provenance
      );
      const rawPlan781Text = writePlanJson(fx.planFilePath, plan781);

      const validated = validateAndVerifyStaticPlan(rawPlan781Text, plan781.planHash);
      expect(validated.totalBefore).toBe(962);
      expect(validated.totalAfter).toBe(181);
      expect(validated.totalRemovals).toBe(781);
      expect(validated.reasonCounts).toEqual({
        PU: 525,
        PAID: 126,
        ABS: 32,
        DUP: 10,
        'EOL-410': 72,
        'NON-CHAT': 16,
        'LOW-CTX': 0,
      });

      // Tampering NON-CHAT evidence.note without updating expectedPlanHash -> PLAN_HASH_MISMATCH
      const tamperedNote = JSON.parse(rawPlan781Text) as Record<string, unknown>;
      const combosArr = tamperedNote['combos'] as Array<{
        removals: Array<Record<string, unknown>>;
      }>;
      for (const c of combosArr) {
        for (const r of c.removals) {
          if (r['modelId'] === 'nvidia/nvidia/ai-synthetic-video-detector') {
            (r['evidence'] as Record<string, unknown>)['note'] =
              'Tampered note without recomputing planHash';
          }
        }
      }
      expect(() =>
        validateAndVerifyStaticPlan(JSON.stringify(tamperedNote), plan781.planHash)
      ).toThrow(/PLAN_HASH_MISMATCH/);

      // Tampering provenance.generatedAt without updating expectedPlanHash -> PLAN_HASH_MISMATCH
      const tamperedProvenance = JSON.parse(rawPlan781Text) as Record<string, unknown>;
      (tamperedProvenance['provenance'] as Record<string, unknown>)['generatedAt'] =
        '2026-12-06T20:00:00.000Z';
      expect(() =>
        validateAndVerifyStaticPlan(JSON.stringify(tamperedProvenance), plan781.planHash)
      ).toThrow(/PLAN_HASH_MISMATCH/);

      // Seed both DBs with the 962-step topology and verify R5 exact integer gate for "781"
      fs.rmSync(fx.nineDbPath, { force: true });
      fs.rmSync(fx.omniDbPath, { force: true });
      initNineRouterDb(fx.nineDbPath, [
        { id: '9r-ag-781', name: '9Router-Agent', modelsJson: JSON.stringify(nrAg.stepsBefore) },
        { id: '9r-dev-781', name: '9Router-Dev', modelsJson: JSON.stringify(nrDev.stepsBefore) },
      ]);
      initOmniRouteDb(fx.omniDbPath, [
        {
          id: 'or-dev-781',
          name: 'OmniRoute-Dev',
          dataJson: JSON.stringify({ name: 'OmniRoute-Dev', models: orDev.stepsBefore }),
        },
        {
          id: 'or-ag-781',
          name: 'OmniRoute-Agent',
          dataJson: JSON.stringify({ name: 'OmniRoute-Agent', models: orAg.stepsBefore }),
        },
      ]);
      refreshFixtureBaselineHashes(fx);

      // R5 off-by-one rejections: "780" and "782" MUST exit 2 with 0 DB writes and 0 backups
      for (const offByOne of ['780', '782']) {
        process.exitCode = 0;
        const feeder = makePromptFeeder([offByOne, 'chay']);
        await runApplyPlanCommand({
          filePath: fx.planFilePath,
          expectedPlanHash: plan781.planHash,
          apply: true,
          stateDir: fx.stateDir,
          promptLine: feeder.promptLine,
        });
        expect(process.exitCode).toBe(2);
        expect(feeder.promptsSeen).toHaveLength(1);
        assertZeroMutations(fx);
      }

      // Exact "781" + "chay" succeeds (962 -> 181: 46, 46, 45, 44)
      process.exitCode = 0;
      const okFeeder = makePromptFeeder(['781', 'chay']);
      await runApplyPlanCommand({
        filePath: fx.planFilePath,
        expectedPlanHash: plan781.planHash,
        apply: true,
        stateDir: fx.stateDir,
        promptLine: okFeeder.promptLine,
      });
      expect(process.exitCode).toBe(0);
      expect(okFeeder.promptsSeen).toHaveLength(2);

      const ro9 = openWalSafeReadOnlySqlite(fx.nineDbPath);
      const roOr = openWalSafeReadOnlySqlite(fx.omniDbPath);
      try {
        const rOrDv = roOr.prepare('SELECT data FROM combos WHERE id = ?').get('or-dev-781') as {
          data: string;
        };
        const rOrAg = roOr.prepare('SELECT data FROM combos WHERE id = ?').get('or-ag-781') as {
          data: string;
        };
        const r9Ag = ro9.prepare('SELECT models FROM combos WHERE id = ?').get('9r-ag-781') as {
          models: string;
        };
        const r9Dv = ro9.prepare('SELECT models FROM combos WHERE id = ?').get('9r-dev-781') as {
          models: string;
        };

        expect(extractOrderedComboSteps(rOrDv.data)).toEqual(orDev.combo.stepsAfter);
        expect(extractOrderedComboSteps(rOrDv.data)).toHaveLength(46);
        expect(extractOrderedComboSteps(rOrAg.data)).toEqual(orAg.combo.stepsAfter);
        expect(extractOrderedComboSteps(rOrAg.data)).toHaveLength(46);
        expect(extractOrderedComboSteps(r9Ag.models)).toEqual(nrAg.combo.stepsAfter);
        expect(extractOrderedComboSteps(r9Ag.models)).toHaveLength(45);
        expect(extractOrderedComboSteps(r9Dv.models)).toEqual(nrDev.combo.stepsAfter);
        expect(extractOrderedComboSteps(r9Dv.models)).toHaveLength(44);
      } finally {
        ro9.close();
        roOr.close();
      }
    });

    it('T-NONCHAT-2: rejects missing, empty, non-strict, cross-combo conflicting, or misplaced NON-CHAT evidence (NON_CHAT_EVIDENCE_INVALID, kills PRA-M19)', () => {
      const steps = ['groq/a', 'groq/b', 'nvidia/nvidia/ai-synthetic-video-detector'];
      const pre9 = computeComboContentHash({
        router: '9router',
        name: '9Router-Dev',
        models: steps,
      });
      const post9 = computeComboContentHash({
        router: '9router',
        name: '9Router-Dev',
        models: ['groq/a', 'groq/b'],
      });

      const invalidNonChatVariants: Array<Record<string, unknown>> = [
        // (a) missing evidence
        {
          indexBefore: 2,
          modelId: 'nvidia/nvidia/ai-synthetic-video-detector',
          reason: 'NON-CHAT',
        },
        // (b) EOL-410 evidence shape instead of modality evidence
        {
          indexBefore: 2,
          modelId: 'nvidia/nvidia/ai-synthetic-video-detector',
          reason: 'NON-CHAT',
          evidence: { httpStatus: 410, eolDate: '2026-11-15' },
        },
        // (c) invalid modality ('chat' or '')
        {
          indexBefore: 2,
          modelId: 'nvidia/nvidia/ai-synthetic-video-detector',
          reason: 'NON-CHAT',
          evidence: { modality: 'chat', source: 'audit', note: 'invalid modality' },
        },
        {
          indexBefore: 2,
          modelId: 'nvidia/nvidia/ai-synthetic-video-detector',
          reason: 'NON-CHAT',
          evidence: { modality: '', source: 'audit', note: 'empty modality' },
        },
        // (d) empty/whitespace source or note
        {
          indexBefore: 2,
          modelId: 'nvidia/nvidia/ai-synthetic-video-detector',
          reason: 'NON-CHAT',
          evidence: { modality: 'detector', source: '', note: 'valid note' },
        },
        {
          indexBefore: 2,
          modelId: 'nvidia/nvidia/ai-synthetic-video-detector',
          reason: 'NON-CHAT',
          evidence: { modality: 'detector', source: '   ', note: 'valid note' },
        },
        {
          indexBefore: 2,
          modelId: 'nvidia/nvidia/ai-synthetic-video-detector',
          reason: 'NON-CHAT',
          evidence: { modality: 'detector', source: 'audit', note: '' },
        },
        {
          indexBefore: 2,
          modelId: 'nvidia/nvidia/ai-synthetic-video-detector',
          reason: 'NON-CHAT',
          evidence: { modality: 'detector', source: 'audit', note: '   ' },
        },
        // (e) extra key inside evidence or on NON-CHAT item
        {
          indexBefore: 2,
          modelId: 'nvidia/nvidia/ai-synthetic-video-detector',
          reason: 'NON-CHAT',
          evidence: {
            modality: 'detector',
            source: 'audit',
            note: 'valid note',
            unexpectedKey: true,
          },
        },
        {
          indexBefore: 2,
          modelId: 'nvidia/nvidia/ai-synthetic-video-detector',
          reason: 'NON-CHAT',
          evidence: { modality: 'detector', source: 'audit', note: 'valid note' },
          extraField: 'forbidden',
        },
      ];

      for (const badRemoval of invalidNonChatVariants) {
        const body = {
          schemaVersion: 1,
          combos: [
            {
              router: '9router',
              comboId: '9r-nc-bad',
              comboName: '9Router-Dev',
              preComboSha256: pre9,
              postComboSha256: post9,
              stepsBefore: steps,
              stepsAfter: ['groq/a', 'groq/b'],
              removals: [badRemoval],
            },
          ],
        };
        const h = sha256Hex(canonicalJsonStringify(body));
        expect(() =>
          validateAndVerifyStaticPlan(JSON.stringify({ ...body, planHash: h }), h)
        ).toThrow(/NON_CHAT_EVIDENCE_INVALID/);
      }

      // (f) Conflicting modality / source / note for the same modelId across two combos
      const conflictPairs: Array<[NonChatEvidence, NonChatEvidence]> = [
        [
          { modality: 'detector', source: 's1', note: 'n1' },
          { modality: 'video', source: 's1', note: 'n1' },
        ],
        [
          { modality: 'detector', source: 's1', note: 'n1' },
          { modality: 'detector', source: 's2', note: 'n1' },
        ],
        [
          { modality: 'detector', source: 's1', note: 'n1' },
          { modality: 'detector', source: 's1', note: 'n2' },
        ],
      ];

      for (const [ev1, ev2] of conflictPairs) {
        const conflictingPlan = finalizeStaticPlan([
          buildPlanCombo({
            router: '9router',
            comboId: '9r-c1',
            comboName: '9Router-Dev',
            stepsBefore: steps,
            removals: [
              {
                indexBefore: 2,
                modelId: 'nvidia/nvidia/ai-synthetic-video-detector',
                reason: 'NON-CHAT',
                evidence: ev1,
              },
            ],
          }),
          buildPlanCombo({
            router: 'omniroute',
            comboId: 'or-c2',
            comboName: 'OmniRoute-Dev',
            stepsBefore: steps,
            removals: [
              {
                indexBefore: 2,
                modelId: 'nvidia/nvidia/ai-synthetic-video-detector',
                reason: 'NON-CHAT',
                evidence: ev2,
              },
            ],
          }),
        ]);
        expect(() =>
          validateAndVerifyStaticPlan(JSON.stringify(conflictingPlan), conflictingPlan.planHash)
        ).toThrow(/NON_CHAT_EVIDENCE_INVALID/);
      }

      // (g) Same modelId marked EOL-410 in combo 1 and NON-CHAT in combo 2 (and vice versa)
      const crossReasonPlanA = finalizeStaticPlan([
        buildPlanCombo({
          router: '9router',
          comboId: '9r-eol-nc',
          comboName: '9Router-Dev',
          stepsBefore: steps,
          removals: [
            {
              indexBefore: 2,
              modelId: 'nvidia/nvidia/ai-synthetic-video-detector',
              reason: 'EOL-410',
              evidence: { httpStatus: 410, eolDate: '2026-11-24' },
            },
          ],
        }),
        buildPlanCombo({
          router: 'omniroute',
          comboId: 'or-eol-nc',
          comboName: 'OmniRoute-Dev',
          stepsBefore: steps,
          removals: [
            {
              indexBefore: 2,
              modelId: 'nvidia/nvidia/ai-synthetic-video-detector',
              reason: 'NON-CHAT',
              evidence: { modality: 'detector', source: 's1', note: 'n1' },
            },
          ],
        }),
      ]);
      expect(() =>
        validateAndVerifyStaticPlan(JSON.stringify(crossReasonPlanA), crossReasonPlanA.planHash)
      ).toThrow(/NON_CHAT_EVIDENCE_INVALID/);

      const crossReasonPlanB = finalizeStaticPlan([
        buildPlanCombo({
          router: '9router',
          comboId: '9r-nc-eol',
          comboName: '9Router-Dev',
          stepsBefore: steps,
          removals: [
            {
              indexBefore: 2,
              modelId: 'nvidia/nvidia/ai-synthetic-video-detector',
              reason: 'NON-CHAT',
              evidence: { modality: 'detector', source: 's1', note: 'n1' },
            },
          ],
        }),
        buildPlanCombo({
          router: 'omniroute',
          comboId: 'or-nc-eol',
          comboName: 'OmniRoute-Dev',
          stepsBefore: steps,
          removals: [
            {
              indexBefore: 2,
              modelId: 'nvidia/nvidia/ai-synthetic-video-detector',
              reason: 'EOL-410',
              evidence: { httpStatus: 410, eolDate: '2026-11-24' },
            },
          ],
        }),
      ]);
      expect(() =>
        validateAndVerifyStaticPlan(JSON.stringify(crossReasonPlanB), crossReasonPlanB.planHash)
      ).toThrow(/NON_CHAT_EVIDENCE_INVALID/);

      // Attaching NON-CHAT evidence to PU, PAID, ABS, or DUP -> STATIC_PLAN_SCHEMA_INVALID
      for (const nonEvidenceReason of ['PU', 'PAID', 'ABS', 'DUP']) {
        const body = {
          schemaVersion: 1,
          combos: [
            {
              router: '9router',
              comboId: '9r-misplaced',
              comboName: '9Router-Dev',
              preComboSha256: pre9,
              postComboSha256: post9,
              stepsBefore: steps,
              stepsAfter: ['groq/a', 'groq/b'],
              removals: [
                {
                  indexBefore: 2,
                  modelId: 'nvidia/nvidia/ai-synthetic-video-detector',
                  reason: nonEvidenceReason,
                  evidence: { modality: 'detector', source: 's', note: 'n' },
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

      assertZeroMutations(fx);
    });

    it('T-NONCHAT-3: renders NON-CHAT as a separate column/key in preview text and --json alongside provenance without mutating DBs (kills PRA-M19)', async () => {
      const omniSteps = [
        'groq/keep-chat-1',
        'groq/keep-chat-2',
        'openrouter/drop-pu',
        'openai/drop-paid',
        'mistral/drop-abs',
        'groq/keep-chat-1',
        'nvidia/drop-eol-410',
        'nvidia/nvidia/ai-synthetic-video-detector',
        'groq/canopylabs/orpheus-v1-english',
      ];
      initOmniRouteDb(fx.omniDbPath, [
        {
          id: 'or-preview-nc',
          name: 'OmniRoute-Dev',
          dataJson: JSON.stringify({ name: 'OmniRoute-Dev', models: omniSteps }),
        },
      ]);
      refreshFixtureBaselineHashes(fx);

      const provenance: StaticPlanProvenance = {
        generatedAt: '2026-12-06T19:28:00.000Z',
        generatorCommand: 'node c94-handoffs/generate-c94-static-plan.mjs --mode c94-781',
        expiryRule: 'invalidate-on-any-preComboSha256-drift',
        baselineRefs: ['c94-preview-fixture'],
      };

      const plan = finalizeStaticPlan(
        [
          buildPlanCombo({
            router: 'omniroute',
            comboId: 'or-preview-nc',
            comboName: 'OmniRoute-Dev',
            stepsBefore: omniSteps,
            removals: [
              { indexBefore: 2, modelId: 'openrouter/drop-pu', reason: 'PU' },
              { indexBefore: 3, modelId: 'openai/drop-paid', reason: 'PAID' },
              { indexBefore: 4, modelId: 'mistral/drop-abs', reason: 'ABS' },
              { indexBefore: 5, modelId: 'groq/keep-chat-1', reason: 'DUP' },
              {
                indexBefore: 6,
                modelId: 'nvidia/drop-eol-410',
                reason: 'EOL-410',
                evidence: { httpStatus: 410, eolDate: '2026-11-24' },
              },
              {
                indexBefore: 7,
                modelId: 'nvidia/nvidia/ai-synthetic-video-detector',
                reason: 'NON-CHAT',
                evidence: {
                  modality: 'detector',
                  source: 'c94-dataai-modality-audit',
                  note: 'Synthetic video detector NIM endpoint',
                },
              },
              {
                indexBefore: 8,
                modelId: 'groq/canopylabs/orpheus-v1-english',
                reason: 'NON-CHAT',
                evidence: {
                  modality: 'speech',
                  source: 'c94-dataai-modality-audit',
                  note: 'Audio-only TTS endpoint',
                },
              },
            ],
          }),
        ],
        provenance
      );
      writePlanJson(fx.planFilePath, plan);

      const textLines: string[] = [];
      const textSpy = vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => {
        textLines.push(a.map(String).join(' '));
      });
      try {
        await runApplyPlanCommand({
          filePath: fx.planFilePath,
          expectedPlanHash: plan.planHash,
          apply: false,
          stateDir: fx.stateDir,
        });
      } finally {
        textSpy.mockRestore();
      }
      const textOut = textLines.join('\n');
      expect(textOut).toContain('Plan Provenance:');
      expect(textOut).toContain('expiryRule=invalidate-on-any-preComboSha256-drift');
      expect(textOut).toContain('Reason Breakdown (EOL-410, NON-CHAT & LOW-CTX separated):');
      expect(textOut).toContain('PU | PAID | ABS | DUP | EOL-410 | NON-CHAT | LOW-CTX | TOTAL');
      expect(textOut).toContain('1 | 1 | 1 | 1 | 1 | 2 | 0 | 7');
      expect(textOut).toContain(
        'router/comboName | before -> after | removed | shrinkPct (%) | PU | PAID | ABS | DUP | EOL-410 | NON-CHAT | LOW-CTX'
      );

      const jsonLines: string[] = [];
      const jsonSpy = vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => {
        jsonLines.push(a.map(String).join(' '));
      });
      try {
        await runApplyPlanCommand({
          filePath: fx.planFilePath,
          expectedPlanHash: plan.planHash,
          apply: false,
          json: true,
          stateDir: fx.stateDir,
        });
      } finally {
        jsonSpy.mockRestore();
      }
      const parsedJson = JSON.parse(jsonLines.join('\n')) as {
        totalRemovals: number;
        provenance?: StaticPlanProvenance;
        reasonCounts: Record<string, number>;
        combos: Array<{ reasonCounts: Record<string, number> }>;
      };
      expect(parsedJson.totalRemovals).toBe(7);
      expect(parsedJson.provenance).toEqual(provenance);
      expect(parsedJson.reasonCounts).toEqual({
        PU: 1,
        PAID: 1,
        ABS: 1,
        DUP: 1,
        'EOL-410': 1,
        'NON-CHAT': 2,
        'LOW-CTX': 0,
      });
      expect(parsedJson.combos[0]?.reasonCounts).toEqual({
        PU: 1,
        PAID: 1,
        ABS: 1,
        DUP: 1,
        'EOL-410': 1,
        'NON-CHAT': 2,
        'LOW-CTX': 0,
      });

      assertZeroMutations(fx);
    });
  });

  // ---------------------------------------------------------------------------
  // T-LOWCTX-1..3: C95 §3.1 LOW-CTX (<128k) Evidence, 789-Step R5 Gate & 7-Column Preview
  // ---------------------------------------------------------------------------
  describe('T-LOWCTX-1..3: strict LOW-CTX (<128k) contextLength evidence, 789-step R5 gate, and 7-column preview', () => {
    it('T-LOWCTX-1: validates LOW-CTX (<128k) evidence, hash-locking, and 789-step R5 exact integer gate ("788"/"790" exit 2; "789" + "chay" -> 44, 44, 43, 42)', async () => {
      const detectorEvidence: NonChatEvidence = {
        modality: 'detector',
        source: 'c94-dataai-modality-audit',
        note: 'Synthetic video detector NIM endpoint; non-chat modality',
      };
      const speechEvidence: NonChatEvidence = {
        modality: 'speech',
        source: 'c94-dataai-modality-audit',
        note: 'Audio/voice streaming or TTS endpoint; incompatible with chat completions',
      };
      const translationEvidence: NonChatEvidence = {
        modality: 'translation',
        source: 'c94-dataai-modality-audit',
        note: 'Dedicated single-task machine translation specialist; out-of-scope for chat/agent combos',
      };
      const ayaLowCtxEvidence: LowCtxEvidence = {
        contextLength: 16000,
        source: 'c95-dataai-lowctx-audit',
      };
      const allamLowCtxEvidence: LowCtxEvidence = {
        contextLength: 4096,
        source: 'c95-dataai-lowctx-audit',
      };

      const omniNonChat7: Array<{ modelId: string; evidence: NonChatEvidence }> = [
        { modelId: 'gemini/models/gemini-3.8-live', evidence: speechEvidence },
        { modelId: 'gemini/models/gemini-3.8-live-extended-thinking', evidence: speechEvidence },
        { modelId: 'groq/canopylabs/orpheus-arabic-saudi', evidence: speechEvidence },
        { modelId: 'groq/canopylabs/orpheus-v1-english', evidence: speechEvidence },
        { modelId: 'cohere/command-a-translate-08-2025', evidence: translationEvidence },
        { modelId: 'nvidia/nvidia/ai-synthetic-video-detector', evidence: detectorEvidence },
        { modelId: 'nvidia/nvidia/riva-translate-4b-instruct-v2', evidence: translationEvidence },
      ];
      const nineNonChat1: Array<{ modelId: string; evidence: NonChatEvidence }> = [
        { modelId: 'cohere/command-a-translate-08-2025', evidence: translationEvidence },
      ];
      const lowCtxPair: Array<{ modelId: string; evidence: LowCtxEvidence }> = [
        { modelId: 'cohere/c4ai-aya-vision-32b', evidence: ayaLowCtxEvidence },
        { modelId: 'groq/allam-2-7b', evidence: allamLowCtxEvidence },
      ];

      const makeC95Combo = (params: {
        router: '9router' | 'omniroute';
        id: string;
        name: string;
        total: number;
        pu: number;
        paid: number;
        abs: number;
        dup: number;
        eol: number;
        nonChatItems: Array<{ modelId: string; evidence: NonChatEvidence }>;
        lowCtxItems: Array<{ modelId: string; evidence: LowCtxEvidence }>;
      }): { stepsBefore: string[]; combo: StaticPlanCombo } => {
        const dropTotal =
          params.pu +
          params.paid +
          params.abs +
          params.dup +
          params.eol +
          params.nonChatItems.length +
          params.lowCtxItems.length;
        const keepTotal = params.total - dropTotal;
        const steps: string[] = [];
        const removals: TestPlanRemovalItem[] = [];

        for (let i = 0; i < keepTotal; i += 1) {
          if (i < params.dup) {
            steps.push(`groq/dup-c95-${i}`);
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
          const m = `groq/dup-c95-${i}`;
          steps.push(m);
          removals.push({ indexBefore: idx, modelId: m, reason: 'DUP' });
        }
        for (let i = 0; i < params.eol; i += 1, idx += 1) {
          const m = `nvidia/eol-410-c95-${i}`;
          steps.push(m);
          removals.push({
            indexBefore: idx,
            modelId: m,
            reason: 'EOL-410',
            evidence: { httpStatus: 410, eolDate: '2026-11-24' },
          });
        }
        for (const nc of params.nonChatItems) {
          steps.push(nc.modelId);
          removals.push({
            indexBefore: idx,
            modelId: nc.modelId,
            reason: 'NON-CHAT',
            evidence: nc.evidence,
          });
          idx += 1;
        }
        for (const lc of params.lowCtxItems) {
          steps.push(lc.modelId);
          removals.push({
            indexBefore: idx,
            modelId: lc.modelId,
            reason: 'LOW-CTX',
            evidence: lc.evidence,
          });
          idx += 1;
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

      // Exact C95 topology: 962 -> 173 (-789: 525 PU + 126 PAID + 32 ABS + 10 DUP + 72 EOL-410 + 16 NON-CHAT + 8 LOW-CTX)
      const orDev = makeC95Combo({
        router: 'omniroute',
        id: 'or-dev-789',
        name: 'OmniRoute-Dev',
        total: 251,
        pu: 106,
        paid: 59,
        abs: 8,
        dup: 5,
        eol: 20,
        nonChatItems: omniNonChat7,
        lowCtxItems: lowCtxPair,
      });
      const orAg = makeC95Combo({
        router: 'omniroute',
        id: 'or-ag-789',
        name: 'OmniRoute-Agent',
        total: 251,
        pu: 106,
        paid: 59,
        abs: 8,
        dup: 5,
        eol: 20,
        nonChatItems: omniNonChat7,
        lowCtxItems: lowCtxPair,
      });
      const nrAg = makeC95Combo({
        router: '9router',
        id: '9r-ag-789',
        name: '9Router-Agent',
        total: 230,
        pu: 156,
        paid: 4,
        abs: 8,
        dup: 0,
        eol: 16,
        nonChatItems: nineNonChat1,
        lowCtxItems: lowCtxPair,
      });
      const nrDev = makeC95Combo({
        router: '9router',
        id: '9r-dev-789',
        name: '9Router-Dev',
        total: 230,
        pu: 157,
        paid: 4,
        abs: 8,
        dup: 0,
        eol: 16,
        nonChatItems: nineNonChat1,
        lowCtxItems: lowCtxPair,
      });

      const provenance: StaticPlanProvenance = {
        generatedAt: '2026-12-07T00:15:00.000Z',
        generatorCommand: 'node c95-handoffs/generate-c95-static-plan.mjs --mode c95-789',
        expiryRule: 'invalidate-on-any-preComboSha256-drift',
        baselineRefs: [
          'v2b:79c6f4ac2da6b7cfb6bfaa54993af6b7f8489b4ab090243c00c8bf7bab6f9620',
          'nvidia-eol-410:c93-s5-72-steps',
          'non-chat:c94-dataai-s3.2-16-steps',
          'low-ctx:c95-dataai-s3.1-8-steps',
        ],
      };

      const plan789 = finalizeStaticPlan(
        [orDev.combo, orAg.combo, nrAg.combo, nrDev.combo],
        provenance
      );
      const rawPlan789Text = writePlanJson(fx.planFilePath, plan789);

      const validated = validateAndVerifyStaticPlan(rawPlan789Text, plan789.planHash);
      expect(validated.totalBefore).toBe(962);
      expect(validated.totalAfter).toBe(173);
      expect(validated.totalRemovals).toBe(789);
      expect(validated.reasonCounts).toEqual({
        PU: 525,
        PAID: 126,
        ABS: 32,
        DUP: 10,
        'EOL-410': 72,
        'NON-CHAT': 16,
        'LOW-CTX': 8,
      });

      // Tampering LOW-CTX evidence.contextLength (16000 -> 32000) without updating expectedPlanHash -> PLAN_HASH_MISMATCH
      const tamperedCtx = JSON.parse(rawPlan789Text) as Record<string, unknown>;
      for (const c of tamperedCtx['combos'] as Array<{ removals: Array<Record<string, unknown>> }>) {
        for (const r of c.removals) {
          if (r['modelId'] === 'cohere/c4ai-aya-vision-32b') {
            (r['evidence'] as Record<string, unknown>)['contextLength'] = 32000;
          }
        }
      }
      expect(() =>
        validateAndVerifyStaticPlan(JSON.stringify(tamperedCtx), plan789.planHash)
      ).toThrow(/PLAN_HASH_MISMATCH/);

      // Tampering LOW-CTX evidence.source without updating expectedPlanHash -> PLAN_HASH_MISMATCH
      const tamperedSrc = JSON.parse(rawPlan789Text) as Record<string, unknown>;
      for (const c of tamperedSrc['combos'] as Array<{ removals: Array<Record<string, unknown>> }>) {
        for (const r of c.removals) {
          if (r['modelId'] === 'groq/allam-2-7b') {
            (r['evidence'] as Record<string, unknown>)['source'] = 'tampered-lowctx-source';
          }
        }
      }
      expect(() =>
        validateAndVerifyStaticPlan(JSON.stringify(tamperedSrc), plan789.planHash)
      ).toThrow(/PLAN_HASH_MISMATCH/);

      // Seed both DBs with the 962-step topology and verify R5 exact integer gate for "789"
      fs.rmSync(fx.nineDbPath, { force: true });
      fs.rmSync(fx.omniDbPath, { force: true });
      initNineRouterDb(fx.nineDbPath, [
        { id: '9r-ag-789', name: '9Router-Agent', modelsJson: JSON.stringify(nrAg.stepsBefore) },
        { id: '9r-dev-789', name: '9Router-Dev', modelsJson: JSON.stringify(nrDev.stepsBefore) },
      ]);
      initOmniRouteDb(fx.omniDbPath, [
        {
          id: 'or-dev-789',
          name: 'OmniRoute-Dev',
          dataJson: JSON.stringify({ name: 'OmniRoute-Dev', models: orDev.stepsBefore }),
        },
        {
          id: 'or-ag-789',
          name: 'OmniRoute-Agent',
          dataJson: JSON.stringify({ name: 'OmniRoute-Agent', models: orAg.stepsBefore }),
        },
      ]);
      refreshFixtureBaselineHashes(fx);

      // R5 off-by-one rejections: "788" and "790" MUST exit 2 after 1 prompt with 0 DB writes and 0 backups
      for (const offByOne of ['788', '790']) {
        process.exitCode = 0;
        const feeder = makePromptFeeder([offByOne, 'chay']);
        await runApplyPlanCommand({
          filePath: fx.planFilePath,
          expectedPlanHash: plan789.planHash,
          apply: true,
          stateDir: fx.stateDir,
          promptLine: feeder.promptLine,
        });
        expect(process.exitCode).toBe(2);
        expect(feeder.promptsSeen).toHaveLength(1);
        assertZeroMutations(fx);
      }

      // Exact "789" + "chay" succeeds (962 -> 173: 44, 44, 43, 42) with valid HMAC receipts
      process.exitCode = 0;
      const okFeeder = makePromptFeeder(['789', 'chay']);
      await runApplyPlanCommand({
        filePath: fx.planFilePath,
        expectedPlanHash: plan789.planHash,
        apply: true,
        stateDir: fx.stateDir,
        promptLine: okFeeder.promptLine,
      });
      expect(process.exitCode).toBe(0);
      expect(okFeeder.promptsSeen).toHaveLength(2);

      const ro9 = openWalSafeReadOnlySqlite(fx.nineDbPath);
      const roOr = openWalSafeReadOnlySqlite(fx.omniDbPath);
      try {
        const rOrDv = roOr.prepare('SELECT data FROM combos WHERE id = ?').get('or-dev-789') as {
          data: string;
        };
        const rOrAg = roOr.prepare('SELECT data FROM combos WHERE id = ?').get('or-ag-789') as {
          data: string;
        };
        const r9Ag = ro9.prepare('SELECT models FROM combos WHERE id = ?').get('9r-ag-789') as {
          models: string;
        };
        const r9Dv = ro9.prepare('SELECT models FROM combos WHERE id = ?').get('9r-dev-789') as {
          models: string;
        };

        expect(extractOrderedComboSteps(rOrDv.data)).toEqual(orDev.combo.stepsAfter);
        expect(extractOrderedComboSteps(rOrDv.data)).toHaveLength(44);
        expect(extractOrderedComboSteps(rOrAg.data)).toEqual(orAg.combo.stepsAfter);
        expect(extractOrderedComboSteps(rOrAg.data)).toHaveLength(44);
        expect(extractOrderedComboSteps(r9Ag.models)).toEqual(nrAg.combo.stepsAfter);
        expect(extractOrderedComboSteps(r9Ag.models)).toHaveLength(43);
        expect(extractOrderedComboSteps(r9Dv.models)).toEqual(nrDev.combo.stepsAfter);
        expect(extractOrderedComboSteps(r9Dv.models)).toHaveLength(42);
      } finally {
        ro9.close();
        roOr.close();
      }

      const history = readApplyHistory(fx.stateDir);
      expect(history.valid).toBe(true);
      expect(history.receipts.length).toBeGreaterThanOrEqual(4);
    });

    it('T-LOWCTX-2: rejects missing, >=128000, non-positive, non-integer, empty-source, non-strict, cross-combo inconsistent, or cross-reason conflicting LOW-CTX evidence (LOW_CTX_EVIDENCE_INVALID, kills PRA-M20)', () => {
      const steps = ['groq/a', 'groq/b', 'groq/allam-2-7b'];
      const pre9 = computeComboContentHash({
        router: '9router',
        name: '9Router-Dev',
        models: steps,
      });
      const post9 = computeComboContentHash({
        router: '9router',
        name: '9Router-Dev',
        models: ['groq/a', 'groq/b'],
      });

      // Positive boundary checks: contextLength 1 and 127_999 ARE valid (< 128_000)
      for (const validBoundaryCtx of [1, 127_999]) {
        const okPlan = finalizeStaticPlan([
          buildPlanCombo({
            router: '9router',
            comboId: `9r-lc-ok-${validBoundaryCtx}`,
            comboName: '9Router-Dev',
            stepsBefore: steps,
            removals: [
              {
                indexBefore: 2,
                modelId: 'groq/allam-2-7b',
                reason: 'LOW-CTX',
                evidence: { contextLength: validBoundaryCtx, source: 'boundary-audit' },
              },
            ],
          }),
        ]);
        const validatedOk = validateAndVerifyStaticPlan(JSON.stringify(okPlan), okPlan.planHash);
        expect(validatedOk.reasonCounts['LOW-CTX']).toBe(1);
      }

      const invalidLowCtxVariants: Array<Record<string, unknown>> = [
        // (a) missing evidence
        { indexBefore: 2, modelId: 'groq/allam-2-7b', reason: 'LOW-CTX' },
        // (b) boundary contextLength >= 128_000 (128_000 Cohere decimal 128k, 131_072 binary 128KiB, 200_000)
        {
          indexBefore: 2,
          modelId: 'groq/allam-2-7b',
          reason: 'LOW-CTX',
          evidence: { contextLength: 128_000, source: 'audit' },
        },
        {
          indexBefore: 2,
          modelId: 'groq/allam-2-7b',
          reason: 'LOW-CTX',
          evidence: { contextLength: 131_072, source: 'audit' },
        },
        {
          indexBefore: 2,
          modelId: 'groq/allam-2-7b',
          reason: 'LOW-CTX',
          evidence: { contextLength: 200_000, source: 'audit' },
        },
        // (c) non-positive or non-integer contextLength
        {
          indexBefore: 2,
          modelId: 'groq/allam-2-7b',
          reason: 'LOW-CTX',
          evidence: { contextLength: 0, source: 'audit' },
        },
        {
          indexBefore: 2,
          modelId: 'groq/allam-2-7b',
          reason: 'LOW-CTX',
          evidence: { contextLength: -4096, source: 'audit' },
        },
        {
          indexBefore: 2,
          modelId: 'groq/allam-2-7b',
          reason: 'LOW-CTX',
          evidence: { contextLength: 4096.5, source: 'audit' },
        },
        {
          indexBefore: 2,
          modelId: 'groq/allam-2-7b',
          reason: 'LOW-CTX',
          evidence: { contextLength: '4096', source: 'audit' },
        },
        // (d) missing, empty, whitespace-only, or > 300-char source
        {
          indexBefore: 2,
          modelId: 'groq/allam-2-7b',
          reason: 'LOW-CTX',
          evidence: { contextLength: 4096 },
        },
        {
          indexBefore: 2,
          modelId: 'groq/allam-2-7b',
          reason: 'LOW-CTX',
          evidence: { contextLength: 4096, source: '' },
        },
        {
          indexBefore: 2,
          modelId: 'groq/allam-2-7b',
          reason: 'LOW-CTX',
          evidence: { contextLength: 4096, source: '   ' },
        },
        {
          indexBefore: 2,
          modelId: 'groq/allam-2-7b',
          reason: 'LOW-CTX',
          evidence: { contextLength: 4096, source: 'x'.repeat(301) },
        },
        // (e) strictness violations: extra key inside evidence, wrong evidence shape, extra key on item
        {
          indexBefore: 2,
          modelId: 'groq/allam-2-7b',
          reason: 'LOW-CTX',
          evidence: { contextLength: 4096, source: 'audit', note: 'extra' },
        },
        {
          indexBefore: 2,
          modelId: 'groq/allam-2-7b',
          reason: 'LOW-CTX',
          evidence: { modality: 'detector', source: 's', note: 'n' },
        },
        {
          indexBefore: 2,
          modelId: 'groq/allam-2-7b',
          reason: 'LOW-CTX',
          evidence: { httpStatus: 410, eolDate: '2026-11-24' },
        },
        {
          indexBefore: 2,
          modelId: 'groq/allam-2-7b',
          reason: 'LOW-CTX',
          evidence: { contextLength: 4096, source: 'audit' },
          extraField: true,
        },
      ];

      for (const badRemoval of invalidLowCtxVariants) {
        const body = {
          schemaVersion: 1,
          combos: [
            {
              router: '9router',
              comboId: '9r-lc-bad',
              comboName: '9Router-Dev',
              preComboSha256: pre9,
              postComboSha256: post9,
              stepsBefore: steps,
              stepsAfter: ['groq/a', 'groq/b'],
              removals: [badRemoval],
            },
          ],
        };
        const h = sha256Hex(canonicalJsonStringify(body));
        expect(() =>
          validateAndVerifyStaticPlan(JSON.stringify({ ...body, planHash: h }), h)
        ).toThrow(/LOW_CTX_EVIDENCE_INVALID/);
      }

      // (f) Cross-combo inconsistency for the same modelId (contextLength or source mismatch)
      const inconsistentPairs: Array<[LowCtxEvidence, LowCtxEvidence]> = [
        [
          { contextLength: 16000, source: 's1' },
          { contextLength: 8192, source: 's1' },
        ],
        [
          { contextLength: 16000, source: 's1' },
          { contextLength: 16000, source: 's2' },
        ],
      ];

      for (const [ev1, ev2] of inconsistentPairs) {
        const inconsistentPlan = finalizeStaticPlan([
          buildPlanCombo({
            router: '9router',
            comboId: '9r-lc-c1',
            comboName: '9Router-Dev',
            stepsBefore: steps,
            removals: [{ indexBefore: 2, modelId: 'groq/allam-2-7b', reason: 'LOW-CTX', evidence: ev1 }],
          }),
          buildPlanCombo({
            router: 'omniroute',
            comboId: 'or-lc-c2',
            comboName: 'OmniRoute-Dev',
            stepsBefore: steps,
            removals: [{ indexBefore: 2, modelId: 'groq/allam-2-7b', reason: 'LOW-CTX', evidence: ev2 }],
          }),
        ]);
        expect(() =>
          validateAndVerifyStaticPlan(JSON.stringify(inconsistentPlan), inconsistentPlan.planHash)
        ).toThrow(/LOW_CTX_EVIDENCE_INVALID/);
      }

      // (g) 3-way cross-reason conflict on the same modelId in BOTH combo orders (4 pairs)
      const eolItem: TestPlanRemovalItem = {
        indexBefore: 2,
        modelId: 'groq/allam-2-7b',
        reason: 'EOL-410',
        evidence: { httpStatus: 410, eolDate: '2026-11-24' },
      };
      const nonChatItem: TestPlanRemovalItem = {
        indexBefore: 2,
        modelId: 'groq/allam-2-7b',
        reason: 'NON-CHAT',
        evidence: { modality: 'detector', source: 's1', note: 'n1' },
      };
      const lowCtxItem: TestPlanRemovalItem = {
        indexBefore: 2,
        modelId: 'groq/allam-2-7b',
        reason: 'LOW-CTX',
        evidence: { contextLength: 4096, source: 's1' },
      };

      const crossReasonPairs: Array<[TestPlanRemovalItem, TestPlanRemovalItem]> = [
        [eolItem, lowCtxItem],
        [lowCtxItem, eolItem],
        [nonChatItem, lowCtxItem],
        [lowCtxItem, nonChatItem],
      ];

      for (const [item1, item2] of crossReasonPairs) {
        const conflictPlan = finalizeStaticPlan([
          buildPlanCombo({
            router: '9router',
            comboId: '9r-conflict-1',
            comboName: '9Router-Dev',
            stepsBefore: steps,
            removals: [item1],
          }),
          buildPlanCombo({
            router: 'omniroute',
            comboId: 'or-conflict-2',
            comboName: 'OmniRoute-Dev',
            stepsBefore: steps,
            removals: [item2],
          }),
        ]);
        expect(() =>
          validateAndVerifyStaticPlan(JSON.stringify(conflictPlan), conflictPlan.planHash)
        ).toThrow(/LOW_CTX_EVIDENCE_INVALID/);
      }

      // Attaching LOW-CTX evidence to PU, PAID, ABS, or DUP -> STATIC_PLAN_SCHEMA_INVALID
      for (const nonEvidenceReason of ['PU', 'PAID', 'ABS', 'DUP']) {
        const body = {
          schemaVersion: 1,
          combos: [
            {
              router: '9router',
              comboId: '9r-lc-misplaced',
              comboName: '9Router-Dev',
              preComboSha256: pre9,
              postComboSha256: post9,
              stepsBefore: steps,
              stepsAfter: ['groq/a', 'groq/b'],
              removals: [
                {
                  indexBefore: 2,
                  modelId: 'groq/allam-2-7b',
                  reason: nonEvidenceReason,
                  evidence: { contextLength: 4096, source: 'audit' },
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

      assertZeroMutations(fx);
    });

    it('T-LOWCTX-3: renders LOW-CTX as the 7th distinct reason column/key in preview text and --json without mutating DBs (kills PRA-M20)', async () => {
      const omniSteps = [
        'groq/keep-chat-1',
        'groq/keep-chat-2',
        'openrouter/drop-pu',
        'openai/drop-paid',
        'mistral/drop-abs',
        'groq/keep-chat-1',
        'nvidia/drop-eol-410',
        'nvidia/nvidia/ai-synthetic-video-detector',
        'cohere/c4ai-aya-vision-32b',
        'groq/allam-2-7b',
      ];
      initOmniRouteDb(fx.omniDbPath, [
        {
          id: 'or-preview-lc',
          name: 'OmniRoute-Dev',
          dataJson: JSON.stringify({ name: 'OmniRoute-Dev', models: omniSteps }),
        },
      ]);
      refreshFixtureBaselineHashes(fx);

      const provenance: StaticPlanProvenance = {
        generatedAt: '2026-12-07T00:18:00.000Z',
        generatorCommand: 'node c95-handoffs/generate-c95-static-plan.mjs --mode c95-789',
        expiryRule: 'invalidate-on-any-preComboSha256-drift',
        baselineRefs: ['c95-preview-fixture'],
      };

      const plan = finalizeStaticPlan(
        [
          buildPlanCombo({
            router: 'omniroute',
            comboId: 'or-preview-lc',
            comboName: 'OmniRoute-Dev',
            stepsBefore: omniSteps,
            removals: [
              { indexBefore: 2, modelId: 'openrouter/drop-pu', reason: 'PU' },
              { indexBefore: 3, modelId: 'openai/drop-paid', reason: 'PAID' },
              { indexBefore: 4, modelId: 'mistral/drop-abs', reason: 'ABS' },
              { indexBefore: 5, modelId: 'groq/keep-chat-1', reason: 'DUP' },
              {
                indexBefore: 6,
                modelId: 'nvidia/drop-eol-410',
                reason: 'EOL-410',
                evidence: { httpStatus: 410, eolDate: '2026-11-24' },
              },
              {
                indexBefore: 7,
                modelId: 'nvidia/nvidia/ai-synthetic-video-detector',
                reason: 'NON-CHAT',
                evidence: {
                  modality: 'detector',
                  source: 'c94-dataai-modality-audit',
                  note: 'Synthetic video detector NIM endpoint',
                },
              },
              {
                indexBefore: 8,
                modelId: 'cohere/c4ai-aya-vision-32b',
                reason: 'LOW-CTX',
                evidence: {
                  contextLength: 16000,
                  source: 'c95-dataai-lowctx-audit',
                },
              },
              {
                indexBefore: 9,
                modelId: 'groq/allam-2-7b',
                reason: 'LOW-CTX',
                evidence: {
                  contextLength: 4096,
                  source: 'c95-dataai-lowctx-audit',
                },
              },
            ],
          }),
        ],
        provenance
      );
      writePlanJson(fx.planFilePath, plan);

      const textLines: string[] = [];
      const textSpy = vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => {
        textLines.push(a.map(String).join(' '));
      });
      try {
        await runApplyPlanCommand({
          filePath: fx.planFilePath,
          expectedPlanHash: plan.planHash,
          apply: false,
          stateDir: fx.stateDir,
        });
      } finally {
        textSpy.mockRestore();
      }
      const textOut = textLines.join('\n');
      expect(textOut).toContain('Reason Breakdown (EOL-410, NON-CHAT & LOW-CTX separated):');
      expect(textOut).toContain('PU | PAID | ABS | DUP | EOL-410 | NON-CHAT | LOW-CTX | TOTAL');
      expect(textOut).toContain('1 | 1 | 1 | 1 | 1 | 1 | 2 | 8');
      expect(textOut).toContain(
        'router/comboName | before -> after | removed | shrinkPct (%) | PU | PAID | ABS | DUP | EOL-410 | NON-CHAT | LOW-CTX'
      );
      expect(textOut).toContain('| 1 | 1 | 1 | 1 | 1 | 1 | 2');

      const jsonLines: string[] = [];
      const jsonSpy = vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => {
        jsonLines.push(a.map(String).join(' '));
      });
      try {
        await runApplyPlanCommand({
          filePath: fx.planFilePath,
          expectedPlanHash: plan.planHash,
          apply: false,
          json: true,
          stateDir: fx.stateDir,
        });
      } finally {
        jsonSpy.mockRestore();
      }
      const parsedJson = JSON.parse(jsonLines.join('\n')) as {
        totalRemovals: number;
        provenance?: StaticPlanProvenance;
        reasonCounts: Record<string, number>;
        combos: Array<{ reasonCounts: Record<string, number> }>;
      };
      expect(parsedJson.totalRemovals).toBe(8);
      expect(parsedJson.reasonCounts['LOW-CTX']).toBe(2);
      expect(parsedJson.reasonCounts['ABS']).toBe(1);
      expect(parsedJson.reasonCounts).toEqual({
        PU: 1,
        PAID: 1,
        ABS: 1,
        DUP: 1,
        'EOL-410': 1,
        'NON-CHAT': 1,
        'LOW-CTX': 2,
      });
      expect(parsedJson.combos[0]?.reasonCounts['LOW-CTX']).toBe(2);
      expect(parsedJson.combos[0]?.reasonCounts).toEqual({
        PU: 1,
        PAID: 1,
        ABS: 1,
        DUP: 1,
        'EOL-410': 1,
        'NON-CHAT': 1,
        'LOW-CTX': 2,
      });

      assertZeroMutations(fx);
    });
  });

  describe('T-FENCE: hot/noisy table churn vs cold configuration drift and count-drop rollback', () => {
    function seedHotLogTables(nineDbPath: string, omniDbPath: string, initialRows = 6): void {
      const nineDb = openBetterSqlite3(nineDbPath, { allowLiveDbWrite: true });
      try {
        nineDb.exec(`
          CREATE TABLE IF NOT EXISTS proxy_logs (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            created_at TEXT NOT NULL,
            route TEXT NOT NULL,
            latency_ns INTEGER NOT NULL DEFAULT 0
          );
          CREATE TABLE IF NOT EXISTS job_runs (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            started_at TEXT NOT NULL,
            job_name TEXT NOT NULL
          );
          CREATE TABLE IF NOT EXISTS bg_telemetry_logs (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            recorded_at TEXT NOT NULL,
            metric TEXT NOT NULL
          );
        `);
        const insProxy = nineDb.prepare(
          'INSERT INTO proxy_logs (created_at, route, latency_ns) VALUES (?, ?, ?)'
        );
        const insJob = nineDb.prepare(
          'INSERT INTO job_runs (started_at, job_name) VALUES (?, ?)'
        );
        const insBg = nineDb.prepare(
          'INSERT INTO bg_telemetry_logs (recorded_at, metric) VALUES (?, ?)'
        );
        for (let i = 0; i < initialRows; i += 1) {
          const sec = String(i % 60).padStart(2, '0');
          const ts = `2026-12-08T08:00:${sec}.000Z`;
          insProxy.run(ts, `seed-route-${i}`, i + 1);
          insJob.run(ts, `seed-job-${i}`);
          insBg.run(ts, `seed-metric-${i}`);
        }
      } finally {
        nineDb.close();
      }

      const omniDb = openBetterSqlite3(omniDbPath, { allowLiveDbWrite: true });
      try {
        omniDb.exec(`
          CREATE TABLE IF NOT EXISTS call_logs (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            timestamp TEXT NOT NULL,
            model TEXT NOT NULL
          );
        `);
        const insCall = omniDb.prepare(
          'INSERT INTO call_logs (timestamp, model) VALUES (?, ?)'
        );
        for (let i = 0; i < initialRows; i += 1) {
          const sec = String(i % 60).padStart(2, '0');
          insCall.run(`2026-12-08T08:00:${sec}.000Z`, `seed-model-${i}`);
        }
      } finally {
        omniDb.close();
      }
    }

    function makeRecordingFenceOpener(recordedSql: string[]): FenceOpener {
      return (p: string) => {
        const raw = openBetterSqlite3(p, { readOnly: true, busyTimeoutMs: 5000 });
        return {
          prepare: (sql: string) => {
            recordedSql.push(sql);
            const stmt = raw.prepare(sql);
            return {
              all: (...params: unknown[]) =>
                stmt.all(...params) as Record<string, unknown>[],
              get: (...params: unknown[]) =>
                stmt.get(...params) as Record<string, unknown> | undefined,
            };
          },
          close: () => raw.close(),
        };
      };
    }

    function appendBgTelemetryLog(nineDbPath: string, tag: string, busyTimeoutMs = 5000): void {
      const db = openBetterSqlite3(nineDbPath, { allowLiveDbWrite: true, busyTimeoutMs });
      try {
        db.prepare('INSERT INTO bg_telemetry_logs (recorded_at, metric) VALUES (?, ?)').run(
          new Date().toISOString(),
          tag
        );
      } finally {
        db.close();
      }
    }

    function appendNineStaticHotLogs(nineDbPath: string, tag: string, busyTimeoutMs = 5000): void {
      const db = openBetterSqlite3(nineDbPath, { allowLiveDbWrite: true, busyTimeoutMs });
      try {
        const nowIso = new Date().toISOString();
        db.prepare(
          'INSERT INTO proxy_logs (created_at, route, latency_ns) VALUES (?, ?, ?)'
        ).run(nowIso, tag, 15);
        db.prepare('INSERT INTO job_runs (started_at, job_name) VALUES (?, ?)').run(nowIso, tag);
      } finally {
        db.close();
      }
    }

    function appendOmniCallLog(omniDbPath: string, tag: string, busyTimeoutMs = 5000): void {
      const db = openBetterSqlite3(omniDbPath, { allowLiveDbWrite: true, busyTimeoutMs });
      try {
        db.prepare('INSERT INTO call_logs (timestamp, model) VALUES (?, ?)').run(
          new Date().toISOString(),
          tag
        );
      } finally {
        db.close();
      }
    }

    function insertOmniProviderConnection(
      omniDbPath: string,
      connId: string,
      busyTimeoutMs = 5000
    ): void {
      const db = openBetterSqlite3(omniDbPath, { allowLiveDbWrite: true, busyTimeoutMs });
      try {
        db.prepare(
          'INSERT INTO provider_connections (id, provider, name, auth_type, is_active, api_key, provider_specific_data) VALUES (?, ?, ?, ?, ?, ?, ?)'
        ).run(connId, 'openai', `conn-${connId}`, 'apikey', 1, 'ref-placeholder', '{}');
      } finally {
        db.close();
      }
    }

    function countTableRows(dbPath: string, tableName: string): number {
      const ro = openWalSafeReadOnlySqlite(dbPath);
      try {
        const quoted = `"${tableName.replace(/"/g, '""')}"`;
        const row = ro.prepare(`SELECT COUNT(*) AS n FROM ${quoted}`).get() as
          | { n?: number }
          | undefined;
        return Number(row?.n ?? 0);
      } finally {
        ro.close();
      }
    }

    function buildTwoRouterSingleRemovalPlan(): StaticPlanFile {
      return finalizeStaticPlan([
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
    }

    it(
      'T-FENCE-HOT: succeeds without rollback under continuous bg_telemetry_logs churn, write-phase static hot-table inserts, and count-only SQL fencing',
      async () => {
        seedHotLogTables(fx.nineDbPath, fx.omniDbPath, 6);
        refreshFixtureBaselineHashes(fx);

        const plan = buildTwoRouterSingleRemovalPlan();
        writePlanJson(fx.planFilePath, plan);
        setTtyState(true, true);

        let pauseBgChurn = false;
        let tick = 0;
        const bgTimer = setInterval(() => {
          if (pauseBgChurn) return;
          tick += 1;
          try {
            appendBgTelemetryLog(fx.nineDbPath, `bg-window-${tick}`, 250);
          } catch {
            // Transient SQLite lock contention ignored during background churn.
          }
        }, 80);

        try {
          appendBgTelemetryLog(fx.nineDbPath, 'bg-window-0');
          await runApplyPlanCommand({
            filePath: fx.planFilePath,
            expectedPlanHash: plan.planHash,
            apply: true,
            stateDir: fx.stateDir,
            promptLine: makePromptFeeder(['chay']).promptLine,
            beforeRouterWriteHook: (router, dbPath) => {
              if (router === '9router') {
                pauseBgChurn = true;
                appendBgTelemetryLog(dbPath, 'write-before-bg-9r');
                appendNineStaticHotLogs(dbPath, 'write-before-static-9r');
              }
              if (router === 'omniroute') {
                appendOmniCallLog(dbPath, 'write-before-static-or');
              }
            },
            afterRouterWriteBeforeVerifyHook: (router, dbPath) => {
              if (router === '9router') {
                appendBgTelemetryLog(dbPath, 'write-after-bg-9r');
                appendNineStaticHotLogs(dbPath, 'write-after-static-9r');
              }
              if (router === 'omniroute') {
                appendOmniCallLog(dbPath, 'write-after-static-or');
              }
            },
          });
        } finally {
          clearInterval(bgTimer);
        }

        expect(process.exitCode ?? 0).toBe(0);

        const ro9 = openWalSafeReadOnlySqlite(fx.nineDbPath);
        const roOmni = openWalSafeReadOnlySqlite(fx.omniDbPath);
        try {
          const post9 = ro9
            .prepare('SELECT models FROM combos WHERE id = ?')
            .get('9r-dev-id-001') as { models: string };
          const postOmni = roOmni
            .prepare('SELECT data FROM combos WHERE id = ?')
            .get('or-dev-id-001') as { data: string };

          expect(
            computeComboContentHash({
              router: '9router',
              name: '9Router-Dev',
              models: post9.models,
            })
          ).toBe(plan.combos[0]!.postComboSha256);
          expect(
            computeComboContentHash({
              router: 'omniroute',
              name: 'OmniRoute-Dev',
              models: postOmni.data,
            })
          ).toBe(plan.combos[1]!.postComboSha256);
        } finally {
          ro9.close();
          roOmni.close();
        }

        const proxyCount = countTableRows(fx.nineDbPath, 'proxy_logs');
        const jobCount = countTableRows(fx.nineDbPath, 'job_runs');
        const bgCount = countTableRows(fx.nineDbPath, 'bg_telemetry_logs');
        const callCount = countTableRows(fx.omniDbPath, 'call_logs');

        expect(proxyCount).toBeGreaterThan(6);
        expect(jobCount).toBeGreaterThan(6);
        expect(bgCount).toBeGreaterThan(8);
        expect(callCount).toBeGreaterThan(6);

        const recordedNineSql: string[] = [];
        const recordedOmniSql: string[] = [];
        const fpNine = fingerprintDb(
          fx.nineDbPath,
          makeRecordingFenceOpener(recordedNineSql),
          HOT_TABLES
        );
        const fpOmni = fingerprintDb(
          fx.omniDbPath,
          makeRecordingFenceOpener(recordedOmniSql),
          HOT_TABLES
        );
        const allRecordedSql = [...recordedNineSql, ...recordedOmniSql];

        expect(
          allRecordedSql.some((s) => /SELECT\s+\*.*\b(proxy_logs|job_runs|call_logs)\b/i.test(s))
        ).toBe(false);
        expect(recordedNineSql.some((s) => /SELECT\s+COUNT\(\*\).*"proxy_logs"/i.test(s))).toBe(
          true
        );
        expect(recordedNineSql.some((s) => /SELECT\s+COUNT\(\*\).*"job_runs"/i.test(s))).toBe(true);
        expect(recordedOmniSql.some((s) => /SELECT\s+COUNT\(\*\).*"call_logs"/i.test(s))).toBe(
          true
        );
        expect(fpNine.tables.find((t) => t.table === 'proxy_logs')?.count).toBe(proxyCount);
        expect(fpNine.tables.find((t) => t.table === 'job_runs')?.count).toBe(jobCount);
        expect(fpOmni.tables.find((t) => t.table === 'call_logs')?.count).toBe(callCount);

        const snapA = tableFenceDetail('9router', HOT_TABLES);
        const editDb = openBetterSqlite3(fx.nineDbPath, {
          allowLiveDbWrite: true,
          busyTimeoutMs: 5000,
        });
        try {
          editDb
            .prepare(
              "UPDATE proxy_logs SET route = 'in-place-edit' WHERE id = (SELECT MIN(id) FROM proxy_logs)"
            )
            .run();
        } finally {
          editDb.close();
        }
        const snapB = tableFenceDetail('9router', HOT_TABLES);
        expect(snapB.find((t) => t.table === 'proxy_logs')?.count).toBe(
          snapA.find((t) => t.table === 'proxy_logs')?.count
        );
        expect(snapB.find((t) => t.table === 'proxy_logs')?.hash).toBe(
          snapA.find((t) => t.table === 'proxy_logs')?.hash
        );

        const history = readApplyHistory(fx.stateDir);
        const applyReceipts = history.receipts.filter((r) => r.operation === 'apply-plan');
        expect(applyReceipts).toHaveLength(2);
        expect(applyReceipts.every((r) => r.success === true && r.rolledBack === false)).toBe(true);
        expect(fs.existsSync(path.join(fx.syncStateDir, 'sync-last.json'))).toBe(true);
        expect(fs.existsSync(path.join(fx.syncStateDir, 'last-applied.json'))).toBe(true);

        const eqCountHotDiff = diffFenceTables(
          [{ table: 'proxy_logs', count: 6, hash: 'h-before' }],
          [{ table: 'proxy_logs', count: 6, hash: 'h-after' }],
          new Set(['combos']),
          HOT_TABLES
        );
        expect(eqCountHotDiff.verdict).toBe('PASS');
        expect(eqCountHotDiff.unexpectedDiff).toBe(0);
        expect(eqCountHotDiff.rows[0]?.expected).toBe(true);
      },
      60_000
    );

    it(
      'T-FENCE-COLD: fails and rolls back both routers when cold table provider_connections is modified with countAfter >= countBefore',
      async () => {
      seedHotLogTables(fx.nineDbPath, fx.omniDbPath, 6);
      refreshFixtureBaselineHashes(fx);

      const plan = buildTwoRouterSingleRemovalPlan();
      writePlanJson(fx.planFilePath, plan);
      setTtyState(true, true);

      const fenceOmniBefore = tableFenceDetail('omniroute', HOT_TABLES);
      let pauseBgChurn = false;
      let tick = 0;
      const bgTimer = setInterval(() => {
        if (pauseBgChurn) return;
        tick += 1;
        try {
          appendBgTelemetryLog(fx.nineDbPath, `bg-cold-${tick}`, 250);
          appendNineStaticHotLogs(fx.nineDbPath, `bg-cold-${tick}`, 250);
          appendOmniCallLog(fx.omniDbPath, `bg-cold-${tick}`, 250);
          insertOmniProviderConnection(fx.omniDbPath, `bg-cold-conn-${tick}`, 250);
        } catch {
          // Transient SQLite lock contention ignored during background churn.
        }
      }, 80);

      try {
        await expect(
          runApplyPlanCommand({
            filePath: fx.planFilePath,
            expectedPlanHash: plan.planHash,
            apply: true,
            stateDir: fx.stateDir,
            promptLine: makePromptFeeder(['chay']).promptLine,
            beforeRouterWriteHook: (router, dbPath) => {
              if (router === '9router') {
                pauseBgChurn = true;
                appendBgTelemetryLog(dbPath, 'before-cold-bg-9r');
                appendNineStaticHotLogs(dbPath, 'before-cold-9r');
              }
              if (router === 'omniroute') {
                appendOmniCallLog(dbPath, 'before-cold-or');
              }
            },
            afterRouterWriteBeforeVerifyHook: (router, dbPath) => {
              if (router === '9router') {
                appendBgTelemetryLog(dbPath, 'after-cold-bg-9r');
                appendNineStaticHotLogs(dbPath, 'after-cold-9r');
              }
              if (router === 'omniroute') {
                appendOmniCallLog(dbPath, 'after-cold-or');
                insertOmniProviderConnection(dbPath, 'write-phase-cold-conn-drift');
              }
            },
          })
        ).rejects.toThrow(/APPLY_PLAN_READ_BACK_FAILED.*router=omniroute/);
      } finally {
        clearInterval(bgTimer);
      }

      const ro9 = openWalSafeReadOnlySqlite(fx.nineDbPath);
      const roOmni = openWalSafeReadOnlySqlite(fx.omniDbPath);
      try {
        const post9 = ro9
          .prepare('SELECT models FROM combos WHERE id = ?')
          .get('9r-dev-id-001') as { models: string };
        const postOmni = roOmni
          .prepare('SELECT data FROM combos WHERE id = ?')
          .get('or-dev-id-001') as { data: string };

        expect(
          computeComboContentHash({
            router: '9router',
            name: '9Router-Dev',
            models: post9.models,
          })
        ).toBe(plan.combos[0]!.preComboSha256);
        expect(
          computeComboContentHash({
            router: 'omniroute',
            name: 'OmniRoute-Dev',
            models: postOmni.data,
          })
        ).toBe(plan.combos[1]!.preComboSha256);
      } finally {
        ro9.close();
        roOmni.close();
      }

      const omniDiff = diffFenceTables(
        fenceOmniBefore,
        tableFenceDetail('omniroute', HOT_TABLES),
        new Set(['combos']),
        HOT_TABLES
      );
      expect(omniDiff.verdict).toBe('REVIEW');
      expect(omniDiff.unexpectedDiff).toBe(1);
      expect(omniDiff.rows.find((r) => r.table === 'provider_connections')?.expected).toBe(false);

      const history = readApplyHistory(fx.stateDir);
      const applyReceipts = history.receipts.filter((r) => r.operation === 'apply-plan');
      expect(applyReceipts).toHaveLength(2);
      expect(applyReceipts.every((r) => r.rolledBack === true && r.success === false)).toBe(true);
      expect(fs.existsSync(path.join(fx.syncStateDir, 'sync-last.json'))).toBe(false);
      expect(fs.existsSync(path.join(fx.syncStateDir, 'last-applied.json'))).toBe(false);
    }, 60_000);

    it(
      'T-FENCE-RETENTION: succeeds without rollback when hot or noisy log tables are pruned while remaining > 0 rows',
      async () => {
        seedHotLogTables(fx.nineDbPath, fx.omniDbPath, 8);
        for (let i = 0; i < 30; i += 1) {
          appendBgTelemetryLog(fx.nineDbPath, `retention-seed-bg-${i}`);
        }
        refreshFixtureBaselineHashes(fx);

        const plan = buildTwoRouterSingleRemovalPlan();
        writePlanJson(fx.planFilePath, plan);
        setTtyState(true, true);

        let pauseBgChurn = false;
        let tick = 0;
        const bgTimer = setInterval(() => {
          if (pauseBgChurn) return;
          tick += 1;
          try {
            const nineDb = openBetterSqlite3(fx.nineDbPath, {
              allowLiveDbWrite: true,
              busyTimeoutMs: 250,
            });
            try {
              const cntRow = nineDb
                .prepare('SELECT COUNT(*) AS n FROM bg_telemetry_logs')
                .get() as { n?: number } | undefined;
              const currentCount = Number(cntRow?.n ?? 0);
              if (currentCount > 10) {
                nineDb
                  .prepare(
                    'DELETE FROM bg_telemetry_logs WHERE id IN (SELECT id FROM bg_telemetry_logs ORDER BY id ASC LIMIT 2)'
                  )
                  .run();
              }
              nineDb
                .prepare('INSERT INTO bg_telemetry_logs (recorded_at, metric) VALUES (?, ?)')
                .run(new Date().toISOString(), `bg-retention-${tick}`);
            } finally {
              nineDb.close();
            }
            appendOmniCallLog(fx.omniDbPath, `omni-retention-${tick}`, 250);
          } catch {
            // Transient SQLite lock contention ignored during background churn.
          }
        }, 60);

        try {
          await runApplyPlanCommand({
            filePath: fx.planFilePath,
            expectedPlanHash: plan.planHash,
            apply: true,
            stateDir: fx.stateDir,
            promptLine: makePromptFeeder(['chay']).promptLine,
            beforeRouterWriteHook: (router) => {
              if (router === '9router') {
                pauseBgChurn = true;
              }
            },
            afterRouterWriteBeforeVerifyHook: (router, dbPath) => {
              const mutator = openBetterSqlite3(dbPath, {
                allowLiveDbWrite: true,
                busyTimeoutMs: 5000,
              });
              try {
                if (router === '9router') {
                  mutator
                    .prepare(
                      'DELETE FROM bg_telemetry_logs WHERE id NOT IN (SELECT id FROM bg_telemetry_logs ORDER BY id DESC LIMIT 4)'
                    )
                    .run();
                }
                if (router === 'omniroute') {
                  mutator
                    .prepare(
                      'DELETE FROM call_logs WHERE id NOT IN (SELECT id FROM call_logs ORDER BY id DESC LIMIT 3)'
                    )
                    .run();
                }
              } finally {
                mutator.close();
              }
            },
          });
        } finally {
          clearInterval(bgTimer);
        }

        expect(process.exitCode ?? 0).toBe(0);
        expect(countTableRows(fx.nineDbPath, 'bg_telemetry_logs')).toBe(4);
        expect(countTableRows(fx.omniDbPath, 'call_logs')).toBe(3);

        const ro9 = openWalSafeReadOnlySqlite(fx.nineDbPath);
        const roOmni = openWalSafeReadOnlySqlite(fx.omniDbPath);
        try {
          const post9 = ro9
            .prepare('SELECT models FROM combos WHERE id = ?')
            .get('9r-dev-id-001') as { models: string };
          const postOmni = roOmni
            .prepare('SELECT data FROM combos WHERE id = ?')
            .get('or-dev-id-001') as { data: string };

          expect(
            computeComboContentHash({
              router: '9router',
              name: '9Router-Dev',
              models: post9.models,
            })
          ).toBe(plan.combos[0]!.postComboSha256);
          expect(
            computeComboContentHash({
              router: 'omniroute',
              name: 'OmniRoute-Dev',
              models: postOmni.data,
            })
          ).toBe(plan.combos[1]!.postComboSha256);
        } finally {
          ro9.close();
          roOmni.close();
        }

        const history = readApplyHistory(fx.stateDir);
        const applyReceipts = history.receipts.filter((r) => r.operation === 'apply-plan');
        expect(applyReceipts).toHaveLength(2);
        expect(applyReceipts.every((r) => r.success === true && r.rolledBack === false)).toBe(true);
        expect(fs.existsSync(path.join(fx.syncStateDir, 'sync-last.json'))).toBe(true);
        expect(fs.existsSync(path.join(fx.syncStateDir, 'last-applied.json'))).toBe(true);

        const detectedNoisy = detectDynamicNoisyTables(
          [
            { table: 'bg_telemetry_logs', count: 12, hash: 'h-before-bg' },
            { table: 'wiped_logs', count: 5, hash: 'h-before-wiped' },
            { table: 'provider_connections', count: 2, hash: 'h-before-conn' },
          ],
          [
            { table: 'bg_telemetry_logs', count: 4, hash: 'h-after-bg' },
            { table: 'wiped_logs', count: 0, hash: 'h-after-wiped' },
            { table: 'provider_connections', count: 3, hash: 'h-after-conn' },
          ]
        );
        expect(detectedNoisy.has('bg_telemetry_logs')).toBe(true);
        expect(detectedNoisy.has('wiped_logs')).toBe(false);
        expect(detectedNoisy.has('provider_connections')).toBe(false);
      },
      60_000
    );

    it(
      'T-FENCE-COUNT: fails and rolls back both routers only when a hot table drops from > 0 to 0 or disappears, while allowing > 0 retention pruning and 0 -> 0/0 -> >0',
      async () => {
        seedHotLogTables(fx.nineDbPath, fx.omniDbPath, 6);
        refreshFixtureBaselineHashes(fx);

        const plan = buildTwoRouterSingleRemovalPlan();
        writePlanJson(fx.planFilePath, plan);
        setTtyState(true, true);

        const fenceOmniBefore = tableFenceDetail('omniroute', HOT_TABLES);
        let pauseOmniInserts = false;
        let tick = 0;
        const bgTimer = setInterval(() => {
          tick += 1;
          try {
            appendBgTelemetryLog(fx.nineDbPath, `bg-count-${tick}`);
            appendNineStaticHotLogs(fx.nineDbPath, `bg-count-${tick}`);
            if (!pauseOmniInserts) {
              appendOmniCallLog(fx.omniDbPath, `bg-count-${tick}`);
            }
          } catch {
            // Transient SQLite lock contention ignored during background churn.
          }
        }, 40);

        try {
          await expect(
            runApplyPlanCommand({
              filePath: fx.planFilePath,
              expectedPlanHash: plan.planHash,
              apply: true,
              stateDir: fx.stateDir,
              promptLine: makePromptFeeder(['chay']).promptLine,
              beforeRouterWriteHook: (router, dbPath) => {
                if (router === '9router') {
                  appendBgTelemetryLog(dbPath, 'before-count-bg-9r');
                  appendNineStaticHotLogs(dbPath, 'before-count-9r');
                }
              },
              afterRouterWriteBeforeVerifyHook: (router, dbPath) => {
                if (router === '9router') {
                  appendBgTelemetryLog(dbPath, 'after-count-bg-9r');
                  appendNineStaticHotLogs(dbPath, 'after-count-9r');
                }
                if (router === 'omniroute') {
                  pauseOmniInserts = true;
                  const mutator = openBetterSqlite3(dbPath, {
                    allowLiveDbWrite: true,
                    busyTimeoutMs: 5000,
                  });
                  try {
                    mutator.prepare('DELETE FROM call_logs').run();
                  } finally {
                    mutator.close();
                  }
                }
              },
            })
          ).rejects.toThrow(/APPLY_PLAN_READ_BACK_FAILED.*router=omniroute/);
        } finally {
          clearInterval(bgTimer);
        }

        const ro9 = openWalSafeReadOnlySqlite(fx.nineDbPath);
        const roOmni = openWalSafeReadOnlySqlite(fx.omniDbPath);
        try {
          const post9 = ro9
            .prepare('SELECT models FROM combos WHERE id = ?')
            .get('9r-dev-id-001') as { models: string };
          const postOmni = roOmni
            .prepare('SELECT data FROM combos WHERE id = ?')
            .get('or-dev-id-001') as { data: string };

          expect(
            computeComboContentHash({
              router: '9router',
              name: '9Router-Dev',
              models: post9.models,
            })
          ).toBe(plan.combos[0]!.preComboSha256);
          expect(
            computeComboContentHash({
              router: 'omniroute',
              name: 'OmniRoute-Dev',
              models: postOmni.data,
            })
          ).toBe(plan.combos[1]!.preComboSha256);
        } finally {
          ro9.close();
          roOmni.close();
        }

        expect(countTableRows(fx.omniDbPath, 'call_logs')).toBe(0);
        const omniDiff = diffFenceTables(
          fenceOmniBefore,
          tableFenceDetail('omniroute', HOT_TABLES),
          new Set(['combos']),
          HOT_TABLES
        );
        expect(omniDiff.verdict).toBe('REVIEW');
        expect(omniDiff.unexpectedDiff).toBe(1);
        expect(omniDiff.rows.find((r) => r.table === 'call_logs')?.expected).toBe(false);

        const historyAfterWipe = readApplyHistory(fx.stateDir);
        const wipeReceipts = historyAfterWipe.receipts.filter((r) => r.operation === 'apply-plan');
        expect(wipeReceipts).toHaveLength(2);
        expect(wipeReceipts.every((r) => r.rolledBack === true && r.success === false)).toBe(true);
        expect(fs.existsSync(path.join(fx.syncStateDir, 'sync-last.json'))).toBe(false);
        expect(fs.existsSync(path.join(fx.syncStateDir, 'last-applied.json'))).toBe(false);

        // Second end-to-end write failure scenario: hot table dropped mid-write -> rollback both routers.
        seedHotLogTables(fx.nineDbPath, fx.omniDbPath, 4);
        refreshFixtureBaselineHashes(fx);
        process.exitCode = 0;

        await expect(
          runApplyPlanCommand({
            filePath: fx.planFilePath,
            expectedPlanHash: plan.planHash,
            apply: true,
            stateDir: fx.stateDir,
            promptLine: makePromptFeeder(['chay']).promptLine,
            afterRouterWriteBeforeVerifyHook: (router, dbPath) => {
              if (router === 'omniroute') {
                const mutator = openBetterSqlite3(dbPath, {
                  allowLiveDbWrite: true,
                  busyTimeoutMs: 5000,
                });
                try {
                  mutator.exec('DROP TABLE call_logs');
                } finally {
                  mutator.close();
                }
              }
            },
          })
        ).rejects.toThrow(/APPLY_PLAN_READ_BACK_FAILED.*router=omniroute/);

        const ro9AfterDrop = openWalSafeReadOnlySqlite(fx.nineDbPath);
        const roOmniAfterDrop = openWalSafeReadOnlySqlite(fx.omniDbPath);
        try {
          const post9 = ro9AfterDrop
            .prepare('SELECT models FROM combos WHERE id = ?')
            .get('9r-dev-id-001') as { models: string };
          const postOmni = roOmniAfterDrop
            .prepare('SELECT data FROM combos WHERE id = ?')
            .get('or-dev-id-001') as { data: string };

          expect(
            computeComboContentHash({
              router: '9router',
              name: '9Router-Dev',
              models: post9.models,
            })
          ).toBe(plan.combos[0]!.preComboSha256);
          expect(
            computeComboContentHash({
              router: 'omniroute',
              name: 'OmniRoute-Dev',
              models: postOmni.data,
            })
          ).toBe(plan.combos[1]!.preComboSha256);
        } finally {
          ro9AfterDrop.close();
          roOmniAfterDrop.close();
        }

        const expectedCombosOnly = new Set(['combos']);

        const wipedToZero = diffFenceTables(
          [{ table: 'call_logs', count: 6, hash: 'h-before' }],
          [{ table: 'call_logs', count: 0, hash: 'h-zero' }],
          expectedCombosOnly,
          HOT_TABLES
        );
        expect(wipedToZero.verdict).toBe('REVIEW');
        expect(wipedToZero.unexpectedDiff).toBe(1);
        expect(wipedToZero.rows[0]?.expected).toBe(false);

        const droppedNonEmptyHot = diffFenceTables(
          [{ table: 'call_logs', count: 6, hash: 'h-before' }],
          [],
          expectedCombosOnly,
          HOT_TABLES
        );
        expect(droppedNonEmptyHot.verdict).toBe('REVIEW');
        expect(droppedNonEmptyHot.unexpectedDiff).toBe(1);
        expect(droppedNonEmptyHot.rows[0]?.expected).toBe(false);

        const droppedZeroRowHot = diffFenceTables(
          [{ table: 'proxy_logs', count: 0, hash: 'h-empty' }],
          [],
          expectedCombosOnly,
          HOT_TABLES
        );
        expect(droppedZeroRowHot.verdict).toBe('REVIEW');
        expect(droppedZeroRowHot.unexpectedDiff).toBe(1);
        expect(droppedZeroRowHot.rows[0]?.expected).toBe(false);

        const createdMidWrite = diffFenceTables(
          [],
          [{ table: 'proxy_logs', count: 3, hash: 'h-new' }],
          expectedCombosOnly,
          HOT_TABLES
        );
        expect(createdMidWrite.verdict).toBe('REVIEW');
        expect(createdMidWrite.unexpectedDiff).toBe(1);
        expect(createdMidWrite.rows[0]?.expected).toBe(false);

        const prunedStillPositive = diffFenceTables(
          [{ table: 'call_logs', count: 6, hash: 'h-before' }],
          [{ table: 'call_logs', count: 2, hash: 'h-pruned' }],
          expectedCombosOnly,
          HOT_TABLES
        );
        expect(prunedStillPositive.verdict).toBe('PASS');
        expect(prunedStillPositive.unexpectedDiff).toBe(0);
        expect(prunedStillPositive.rows[0]?.expected).toBe(true);

        const emptyStaysEmpty = diffFenceTables(
          [{ table: 'proxy_logs', count: 0, hash: 'h-empty-a' }],
          [{ table: 'proxy_logs', count: 0, hash: 'h-empty-b' }],
          expectedCombosOnly,
          HOT_TABLES
        );
        expect(emptyStaysEmpty.verdict).toBe('PASS');
        expect(emptyStaysEmpty.unexpectedDiff).toBe(0);
        expect(emptyStaysEmpty.rows[0]?.expected).toBe(true);

        const emptyToPositive = diffFenceTables(
          [{ table: 'proxy_logs', count: 0, hash: 'h-empty' }],
          [{ table: 'proxy_logs', count: 3, hash: 'h-inserted' }],
          expectedCombosOnly,
          HOT_TABLES
        );
        expect(emptyToPositive.verdict).toBe('PASS');
        expect(emptyToPositive.unexpectedDiff).toBe(0);
        expect(emptyToPositive.rows[0]?.expected).toBe(true);
      },
      60_000
    );

    it('T-FENCE-SHARED-CORE-UNCHANGED: preserves legacy default behavior of fingerprintDb, tableFenceDetail, diffFenceTables, and tableFenceAtPath when hotTables is omitted', async () => {
      seedHotLogTables(fx.nineDbPath, fx.omniDbPath, 4);

      const nineInit = openBetterSqlite3(fx.nineDbPath, {
        allowLiveDbWrite: true,
        busyTimeoutMs: 5000,
      });
      try {
        nineInit.exec(`
          CREATE TABLE IF NOT EXISTS usageHistory (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            ts TEXT NOT NULL,
            tokens INTEGER NOT NULL
          );
          INSERT INTO usageHistory (ts, tokens) VALUES ('2026-12-08T08:00:00.000Z', 100);
        `);
      } finally {
        nineInit.close();
      }

      const recordedTwoArgSql: string[] = [];
      const fpTwoArg = fingerprintDb(fx.nineDbPath, makeRecordingFenceOpener(recordedTwoArgSql));

      expect(recordedTwoArgSql.some((s) => /SELECT\s+\*\s+FROM\s+"proxy_logs"/i.test(s))).toBe(
        true
      );
      expect(recordedTwoArgSql.some((s) => /SELECT\s+\*\s+FROM\s+"job_runs"/i.test(s))).toBe(true);
      expect(
        recordedTwoArgSql.some((s) => /SELECT\s+COUNT\(\*\).*"proxy_logs"/i.test(s))
      ).toBe(false);
      expect(recordedTwoArgSql.some((s) => /SELECT\s+COUNT\(\*\).*"job_runs"/i.test(s))).toBe(
        false
      );

      const ro9 = openWalSafeReadOnlySqlite(fx.nineDbPath);
      let expectedProxyHash: string;
      try {
        const proxyRows = ro9.prepare('SELECT * FROM "proxy_logs"').all() as Record<
          string,
          unknown
        >[];
        expectedProxyHash = hashRows('proxy_logs', proxyRows).hash;
      } finally {
        ro9.close();
      }
      expect(fpTwoArg.tables.find((t) => t.table === 'proxy_logs')?.hash).toBe(expectedProxyHash);

      const detailBefore = tableFenceDetail('9router');
      const fenceReport = await runFence({
        opener: makeRecordingFenceOpener([]),
        dbPaths: [fx.nineDbPath],
        idleGapMs: 1,
        wait: async () => {
          const mut = openBetterSqlite3(fx.nineDbPath, {
            allowLiveDbWrite: true,
            busyTimeoutMs: 5000,
          });
          try {
            mut
              .prepare(
                "UPDATE proxy_logs SET route = 'shared-core-in-place-update' WHERE id = (SELECT MIN(id) FROM proxy_logs)"
              )
              .run();
          } finally {
            mut.close();
          }
        },
      });
      expect(fenceReport.hotTables).toContain(`${fx.nineDbPath}#proxy_logs`);

      const detailAfter = tableFenceDetail('9router');
      expect(detailAfter.find((t) => t.table === 'proxy_logs')?.count).toBe(
        detailBefore.find((t) => t.table === 'proxy_logs')?.count
      );
      expect(detailAfter.find((t) => t.table === 'proxy_logs')?.hash).not.toBe(
        detailBefore.find((t) => t.table === 'proxy_logs')?.hash
      );

      const twoArgDiff = diffFenceTables(detailBefore, detailAfter);
      expect(twoArgDiff.verdict).toBe('REVIEW');
      expect(twoArgDiff.unexpectedDiff).toBe(1);
      expect(twoArgDiff.rows.find((r) => r.table === 'proxy_logs')?.expected).toBe(false);

      const threeArgDiffNoHot = diffFenceTables(detailBefore, detailAfter, new Set(['combos']));
      expect(threeArgDiffNoHot.verdict).toBe('REVIEW');
      expect(threeArgDiffNoHot.unexpectedDiff).toBe(1);
      expect(threeArgDiffNoHot.rows.find((r) => r.table === 'proxy_logs')?.expected).toBe(false);

      const defaultFenceBefore = tableFenceAtPath(fx.nineDbPath);
      const applyPlanFenceBefore = tableFenceAtPath(fx.nineDbPath, HOT_TABLES);
      // 1-arg tableFenceAtPath keeps the 9 original LEGACY_HOT_TABLES (excluding usageHistory, including proxy_logs & job_runs).
      expect(defaultFenceBefore.tables).toBe(applyPlanFenceBefore.tables + 2);

      const mutUsage = openBetterSqlite3(fx.nineDbPath, {
        allowLiveDbWrite: true,
        busyTimeoutMs: 5000,
      });
      try {
        mutUsage.exec(
          "INSERT INTO usageHistory (ts, tokens) VALUES ('2026-12-08T08:01:00.000Z', 250)"
        );
      } finally {
        mutUsage.close();
      }
      expect(tableFenceAtPath(fx.nineDbPath).digest).toBe(defaultFenceBefore.digest);

      appendNineStaticHotLogs(fx.nineDbPath, 'legacy-fence-detects-proxy-and-job');
      expect(tableFenceAtPath(fx.nineDbPath).digest).not.toBe(defaultFenceBefore.digest);
      expect(tableFenceAtPath(fx.nineDbPath, HOT_TABLES).digest).toBe(applyPlanFenceBefore.digest);
    });

    it('T-FENCE-LEGACY-2ARG-LOCK-FALLBACK: 2-arg fingerprintDb(path, opener) preserves c4cc476c rows = [] fallback on non-no-such-table SELECT * errors', () => {
      seedHotLogTables(fx.nineDbPath, fx.omniDbPath, 3);

      const makeLockedSelectOpener = (lockedTable: string): FenceOpener => {
        return (p: string) => {
          const raw = openBetterSqlite3(p, { readOnly: true, busyTimeoutMs: 5000 });
          return {
            prepare: (sql: string) => {
              const stmt = raw.prepare(sql);
              return {
                all: (...params: unknown[]) => {
                  if (new RegExp(`SELECT\\s+\\*\\s+FROM\\s+"${lockedTable}"`, 'i').test(sql)) {
                    throw new Error('database is locked');
                  }
                  return stmt.all(...params) as Record<string, unknown>[];
                },
                get: (...params: unknown[]) =>
                  stmt.get(...params) as Record<string, unknown> | undefined,
              };
            },
            close: () => raw.close(),
          };
        };
      };

      const fpTwoArg = fingerprintDb(fx.nineDbPath, makeLockedSelectOpener('settings'));
      const settingsEntry = fpTwoArg.tables.find((t) => t.table === 'settings');
      expect(settingsEntry).toEqual({
        table: 'settings',
        count: 0,
        hash: hashRows('settings', []).hash,
      });

      const combosEntry = fpTwoArg.tables.find((t) => t.table === 'combos');
      expect(combosEntry?.count).toBe(1);

      const fpUndefinedThirdArg = fingerprintDb(
        fx.nineDbPath,
        makeLockedSelectOpener('proxy_logs'),
        undefined
      );
      const proxyEntry = fpUndefinedThirdArg.tables.find((t) => t.table === 'proxy_logs');
      expect(proxyEntry).toEqual({
        table: 'proxy_logs',
        count: 0,
        hash: hashRows('proxy_logs', []).hash,
      });
    });

    it('T-FENCE-STRICT-3ARG-LOCK-THROWS: 3-arg fingerprintDb(path, opener, hotTables) rethrows non-no-such-table SELECT * errors while keeping rows = [] on no such table', () => {
      seedHotLogTables(fx.nineDbPath, fx.omniDbPath, 3);

      const makeErrorSelectOpener = (targetTable: string, errorMessage: string): FenceOpener => {
        return (p: string) => {
          const raw = openBetterSqlite3(p, { readOnly: true, busyTimeoutMs: 5000 });
          return {
            prepare: (sql: string) => {
              const stmt = raw.prepare(sql);
              return {
                all: (...params: unknown[]) => {
                  if (new RegExp(`SELECT\\s+\\*\\s+FROM\\s+"${targetTable}"`, 'i').test(sql)) {
                    throw new Error(errorMessage);
                  }
                  return stmt.all(...params) as Record<string, unknown>[];
                },
                get: (...params: unknown[]) =>
                  stmt.get(...params) as Record<string, unknown> | undefined,
              };
            },
            close: () => raw.close(),
          };
        };
      };

      expect(() =>
        fingerprintDb(
          fx.nineDbPath,
          makeErrorSelectOpener('settings', 'database is locked'),
          HOT_TABLES
        )
      ).toThrow(/database is locked/);

      expect(() =>
        fingerprintDb(
          fx.nineDbPath,
          makeErrorSelectOpener('settings', 'database is locked'),
          new Set<string>()
        )
      ).toThrow(/database is locked/);

      const vanishedFp = fingerprintDb(
        fx.nineDbPath,
        makeErrorSelectOpener('settings', 'no such table: settings'),
        HOT_TABLES
      );
      expect(vanishedFp.tables.find((t) => t.table === 'settings')).toEqual({
        table: 'settings',
        count: 0,
        hash: hashRows('settings', []).hash,
      });
    });

    it(
      'T-FENCE-MODEL-CAPABILITIES: succeeds without false rollback when model_capabilities changes row hash with equal row count after the 2s sample window, and still fails/rolls back if wiped from > 0 to 0 rows',
      async () => {
        const seedOmniModelCapabilities = (omniDbPath: string, rowCount = 12): void => {
          const omniDb = openBetterSqlite3(omniDbPath, {
            allowLiveDbWrite: true,
            busyTimeoutMs: 5000,
          });
          try {
            omniDb.exec(`
              DROP TABLE IF EXISTS model_capabilities;
              CREATE TABLE model_capabilities (
                provider TEXT NOT NULL,
                model_id TEXT NOT NULL,
                status TEXT,
                release_date TEXT,
                metadata TEXT,
                updated_at TEXT,
                PRIMARY KEY (provider, model_id)
              );
            `);
            const ins = omniDb.prepare(
              'INSERT INTO model_capabilities (provider, model_id, status, release_date, metadata, updated_at) VALUES (?, ?, ?, ?, ?, ?)'
            );
            for (let i = 0; i < rowCount; i += 1) {
              ins.run(
                'omni-synth',
                `synth-model-${i}`,
                'active',
                '2026-12-01',
                JSON.stringify({ context: 128000, vision: false, index: i }),
                '2026-12-08T08:00:00.000Z'
              );
            }
          } finally {
            omniDb.close();
          }
        };

        seedHotLogTables(fx.nineDbPath, fx.omniDbPath, 6);
        seedOmniModelCapabilities(fx.omniDbPath, 12);
        refreshFixtureBaselineHashes(fx);

        const plan = buildTwoRouterSingleRemovalPlan();
        writePlanJson(fx.planFilePath, plan);
        setTtyState(true, true);

        const rawHashBeforeWrite = (() => {
          const ro = openWalSafeReadOnlySqlite(fx.omniDbPath);
          try {
            const rows = ro
              .prepare('SELECT * FROM "model_capabilities" ORDER BY model_id ASC')
              .all() as Record<string, unknown>[];
            return hashRows('model_capabilities', rows).hash;
          } finally {
            ro.close();
          }
        })();

        // Quiet during the entire 2s PRE_WRITE_BACKGROUND_SAMPLE_MS window;
        // mutates row content hash (keeping 12 -> 12 rows) strictly between write before/after fence snapshots.
        await runApplyPlanCommand({
          filePath: fx.planFilePath,
          expectedPlanHash: plan.planHash,
          apply: true,
          stateDir: fx.stateDir,
          promptLine: makePromptFeeder(['chay']).promptLine,
          afterRouterWriteBeforeVerifyHook: (router, dbPath) => {
            if (router === 'omniroute') {
              const mutator = openBetterSqlite3(dbPath, {
                allowLiveDbWrite: true,
                busyTimeoutMs: 5000,
              });
              try {
                mutator
                  .prepare(
                    `UPDATE model_capabilities
                     SET status = 'refreshed',
                         metadata = '{"context":200000,"vision":true}',
                         updated_at = '2026-12-09T06:30:00.000Z'
                     WHERE model_id IN ('synth-model-0', 'synth-model-1', 'synth-model-2')`
                  )
                  .run();
              } finally {
                mutator.close();
              }
            }
          },
        });

        expect(process.exitCode ?? 0).toBe(0);
        expect(countTableRows(fx.omniDbPath, 'model_capabilities')).toBe(12);

        const rawHashAfterWrite = (() => {
          const ro = openWalSafeReadOnlySqlite(fx.omniDbPath);
          try {
            const rows = ro
              .prepare('SELECT * FROM "model_capabilities" ORDER BY model_id ASC')
              .all() as Record<string, unknown>[];
            return hashRows('model_capabilities', rows).hash;
          } finally {
            ro.close();
          }
        })();
        expect(rawHashAfterWrite).not.toBe(rawHashBeforeWrite);

        const recordedOmniSql: string[] = [];
        const fpOmni = fingerprintDb(
          fx.omniDbPath,
          makeRecordingFenceOpener(recordedOmniSql),
          HOT_TABLES
        );
        expect(
          recordedOmniSql.some((s) => /SELECT\s+\*\s+FROM\s+"model_capabilities"/i.test(s))
        ).toBe(false);
        expect(
          recordedOmniSql.some((s) => /SELECT\s+COUNT\(\*\).*"model_capabilities"/i.test(s))
        ).toBe(true);
        expect(fpOmni.tables.find((t) => t.table === 'model_capabilities')?.count).toBe(12);

        const ro9 = openWalSafeReadOnlySqlite(fx.nineDbPath);
        const roOmni = openWalSafeReadOnlySqlite(fx.omniDbPath);
        try {
          const post9 = ro9
            .prepare('SELECT models FROM combos WHERE id = ?')
            .get('9r-dev-id-001') as { models: string };
          const postOmni = roOmni
            .prepare('SELECT data FROM combos WHERE id = ?')
            .get('or-dev-id-001') as { data: string };

          expect(
            computeComboContentHash({
              router: '9router',
              name: '9Router-Dev',
              models: post9.models,
            })
          ).toBe(plan.combos[0]!.postComboSha256);
          expect(
            computeComboContentHash({
              router: 'omniroute',
              name: 'OmniRoute-Dev',
              models: postOmni.data,
            })
          ).toBe(plan.combos[1]!.postComboSha256);
        } finally {
          ro9.close();
          roOmni.close();
        }

        const history = readApplyHistory(fx.stateDir);
        const applyReceipts = history.receipts.filter((r) => r.operation === 'apply-plan');
        expect(applyReceipts).toHaveLength(2);
        expect(applyReceipts.every((r) => r.success === true && r.rolledBack === false)).toBe(true);

        // Wiping model_capabilities from > 0 (12) down to 0 rows mid-write MUST still fail and roll back both routers!
        initNineRouterDb(fx.nineDbPath, [
          {
            id: '9r-dev-id-001',
            name: '9Router-Dev',
            modelsJson: JSON.stringify(
              [
                'groq/llama-3.3-70b',
                'openrouter/free-alpha',
                'openai/paid-gpt4',
                'nvidia/nemotron-4-340b',
                'groq/mixtral-8x7b',
                'mistral/codestral-free',
              ],
              null,
              2
            ),
          },
        ]);
        initOmniRouteDb(fx.omniDbPath, [
          {
            id: 'or-dev-id-001',
            name: 'OmniRoute-Dev',
            dataJson: JSON.stringify({
              name: 'OmniRoute-Dev',
              strategy: 'round-robin',
              managed: false,
              models: [
                { model: 'groq/llama-3.3-70b', weight: 1 },
                { model: 'openrouter/free-beta', weight: 1 },
                { model: 'openai/paid-gpt4o', weight: 1 },
                { model: 'nvidia/llama-3.1-nemotron-70b', weight: 1 },
                { model: 'groq/gemma2-9b', weight: 1 },
              ],
            }),
          },
        ]);
        seedHotLogTables(fx.nineDbPath, fx.omniDbPath, 6);
        seedOmniModelCapabilities(fx.omniDbPath, 12);
        refreshFixtureBaselineHashes(fx);
        process.exitCode = 0;

        await expect(
          runApplyPlanCommand({
            filePath: fx.planFilePath,
            expectedPlanHash: plan.planHash,
            apply: true,
            stateDir: fx.stateDir,
            promptLine: makePromptFeeder(['chay']).promptLine,
            afterRouterWriteBeforeVerifyHook: (router, dbPath) => {
              if (router === 'omniroute') {
                const mutator = openBetterSqlite3(dbPath, {
                  allowLiveDbWrite: true,
                  busyTimeoutMs: 5000,
                });
                try {
                  mutator.prepare('DELETE FROM model_capabilities').run();
                } finally {
                  mutator.close();
                }
              }
            },
          })
        ).rejects.toThrow(/APPLY_PLAN_READ_BACK_FAILED.*router=omniroute/);

        expect(countTableRows(fx.omniDbPath, 'model_capabilities')).toBe(0);
        const ro9AfterWipe = openWalSafeReadOnlySqlite(fx.nineDbPath);
        const roOmniAfterWipe = openWalSafeReadOnlySqlite(fx.omniDbPath);
        try {
          const post9Wipe = ro9AfterWipe
            .prepare('SELECT models FROM combos WHERE id = ?')
            .get('9r-dev-id-001') as { models: string };
          const postOmniWipe = roOmniAfterWipe
            .prepare('SELECT data FROM combos WHERE id = ?')
            .get('or-dev-id-001') as { data: string };

          expect(
            computeComboContentHash({
              router: '9router',
              name: '9Router-Dev',
              models: post9Wipe.models,
            })
          ).toBe(plan.combos[0]!.preComboSha256);
          expect(
            computeComboContentHash({
              router: 'omniroute',
              name: 'OmniRoute-Dev',
              models: postOmniWipe.data,
            })
          ).toBe(plan.combos[1]!.preComboSha256);
        } finally {
          ro9AfterWipe.close();
          roOmniAfterWipe.close();
        }
      },
      60_000
    );

    it('T-FENCE-STATIC-HOT-NEVER-HOT-GUARD: enforces disjointness between NEVER_HOT_CONFIG_TABLES and KNOWN_HOT_TABLES and never classifies combos as hot', () => {
      const neverHotLower = new Set([...NEVER_HOT_CONFIG_TABLES].map((t) => t.toLowerCase()));
      const overlap = [...KNOWN_HOT_TABLES].filter((t) => neverHotLower.has(t.toLowerCase()));
      expect(overlap).toEqual([]);
      expect(HOT_TABLES).toBe(KNOWN_HOT_TABLES);

      expect(KNOWN_HOT_TABLES.has('combos')).toBe(false);
      expect([...KNOWN_HOT_TABLES].some((t) => t.toLowerCase() === 'combos')).toBe(false);
      expect(NEVER_HOT_CONFIG_TABLES.has('combos')).toBe(true);
      expect(isNeverHotConfigTable('combos')).toBe(true);
      expect(isNeverHotConfigTable('COMBOS')).toBe(true);
      expect(isNeverHotConfigTable('model_capabilities')).toBe(false);

      const detected = detectDynamicNoisyTables(
        [
          { table: 'combos', count: 4, hash: 'h-combos-before' },
          { table: 'COMBOS', count: 4, hash: 'h-combos-upper-before' },
          { table: 'bg_telemetry_logs', count: 6, hash: 'h-bg-before' },
        ],
        [
          { table: 'combos', count: 5, hash: 'h-combos-after' },
          { table: 'COMBOS', count: 5, hash: 'h-combos-upper-after' },
          { table: 'bg_telemetry_logs', count: 7, hash: 'h-bg-after' },
        ]
      );
      expect(detected.has('combos')).toBe(false);
      expect(detected.has('COMBOS')).toBe(false);
      expect(detected.has('bg_telemetry_logs')).toBe(true);

      const forcedCombosHotSet = new Set<string>(['combos', ...HOT_TABLES]);
      const recordedSql: string[] = [];
      const fp = fingerprintDb(
        fx.nineDbPath,
        makeRecordingFenceOpener(recordedSql),
        forcedCombosHotSet
      );
      expect(recordedSql.some((s) => /SELECT\s+COUNT\(\*\).*"combos"/i.test(s))).toBe(false);
      expect(recordedSql.some((s) => /SELECT\s+\*\s+FROM\s+"combos"/i.test(s))).toBe(true);

      const ro9 = openWalSafeReadOnlySqlite(fx.nineDbPath);
      try {
        const comboRows = ro9.prepare('SELECT * FROM "combos"').all() as Record<string, unknown>[];
        expect(fp.tables.find((t) => t.table === 'combos')).toEqual({
          table: 'combos',
          count: comboRows.length,
          hash: hashRows('combos', comboRows).hash,
        });
      } finally {
        ro9.close();
      }

      const unapprovedCombosDiff = diffFenceTables(
        [{ table: 'combos', count: 4, hash: 'h-combos-1' }],
        [{ table: 'combos', count: 4, hash: 'h-combos-2' }],
        new Set<string>(),
        forcedCombosHotSet
      );
      expect(unapprovedCombosDiff.verdict).toBe('REVIEW');
      expect(unapprovedCombosDiff.unexpectedDiff).toBe(1);
      expect(unapprovedCombosDiff.rows[0]?.expected).toBe(false);
    });
  });
});
