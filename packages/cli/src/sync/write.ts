/**
 * packages/cli/src/sync/write.ts
 *
 * Narrow writer for `routersync sync` (ROUND 56 §3 rule R4).
 *
 * The generic `applyPlan` path rewrites 9Router's `settings.comboStrategies`
 * and normalises `kind`, which is outside the allowed blast radius. This
 * writer touches exactly one column of exactly one row per changed combo:
 *
 *   - 9Router   `UPDATE combos SET models=?, updatedAt=? WHERE id=? AND name=?`
 *   - OmniRoute `UPDATE combos SET data=?, updated_at=? WHERE id=? AND name=?`
 *
 * Every write is preceded by a schema fingerprint check and by an online
 * SQLite backup of the whole file. Nothing else is touched.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { createHash } from 'node:crypto';
import { NINEROUTER_SCHEMA } from '@routersync/adapter-9router';
import { OMNIROUTE_SCHEMA, OmniRouteAdapter } from '@routersync/adapter-omniroute';
import type { ComboDefinition, Plan, Snapshot, WriteAuditContext } from '@routersync/adapter-sdk';
import { fingerprintDb, type Opener as FenceOpener } from '@routersync/daemon';

export type RouterName = '9router' | 'omniroute';
export type { WriteAuditContext };

import {
  assertFingerprint,
  assertWritePathAllowed,
  consumeLiveWriteToken,
  executeGuardedRouterWriteSync,
  grantLiveWriteToken,
  issueInteractiveApprovalToken,
  issueSandboxTestApprovalToken,
  liveRouterDirs,
  locateRouterDb,
  openBetterSqlite3,
  readApplyHistory,
  revokeLiveWriteToken,
  type SqliteDriver,
} from '@routersync/core';

// The live-write token and the write-path guard live in @routersync/core so the
// adapters can use them without a cli<->adapter cycle; re-exported here because
// existing callers and tests import them from this module.
export {
  assertWritePathAllowed,
  consumeLiveWriteToken,
  grantLiveWriteToken,
  liveRouterDirs,
  revokeLiveWriteToken,
};

/** Build identifier taken from the CLI package manifest (`../../package.json` from both `src/sync/` and `dist/sync/`). */
export function cliBuildIdentifier(
  manifestUrl: string | URL = new URL('../../package.json', import.meta.url)
): string {
  try {
    const parsed = JSON.parse(fs.readFileSync(manifestUrl, 'utf8')) as {
      name?: string;
      version?: string;
    };
    const name =
      typeof parsed.name === 'string' && parsed.name.trim().length > 0
        ? parsed.name.trim()
        : '@routersync/cli';
    const version =
      typeof parsed.version === 'string' && parsed.version.trim().length > 0
        ? parsed.version.trim()
        : '0.0.0';
    return `${name}@${version}`;
  } catch {
    return '@routersync/cli@0.0.0';
  }
}

/**
 * Mints a single-use `ApprovalToken` after human CLI confirmation:
 *  - Real interactive terminal (`stdin.isTTY && stdout.isTTY`): issues an `'interactive-tty'` token.
 *  - Automated test / `os.tmpdir()` rehearsal: issues a sandbox-locked token that hard-refuses
 *    any `stateDir` or `targetPath` outside `os.tmpdir()`.
 */
export function mintCliHumanConfirmedToken(params: {
  stateDir: string;
  targetPaths: readonly string[];
  planHash: string;
  targets: readonly string[];
  verifiedOrigin?: boolean | undefined;
}): string {
  if (process.stdin.isTTY === true && process.stdout.isTTY === true) {
    return issueInteractiveApprovalToken({
      stateDir: params.stateDir,
      planHash: params.planHash,
      targets: params.targets,
    }).token;
  }
  return issueSandboxTestApprovalToken({
    stateDir: params.stateDir,
    targetPaths: params.targetPaths,
    planHash: params.planHash,
    targets: params.targets,
    verifiedOrigin: params.verifiedOrigin,
  }).token;
}

/**
 * Read-back verification: re-read affected combos after write and compare counts
 * with the expected after-state. Returns true only when every expected combo
 * is present with the exact expected model count.
 */
function verifyReadBack(router: RouterName, expectedCounts: Record<string, number>): boolean {
  const actual = readComboModels(router);
  for (const [name, expectedCount] of Object.entries(expectedCounts)) {
    const actualModels = actual.get(name);
    if (!actualModels || actualModels.length !== expectedCount) return false;
  }
  return true;
}

/**
 * C4n/N5: refuse to write when the write target is not the database the plan
 * was shown for.
 */
export function assertWriteTargetMatchesPlan(
  router: RouterName,
  plannedDbPath: string | undefined
): void {
  if (!plannedDbPath) return;
  const writeTarget = path.resolve(locateRouterDb(router));
  const planned = path.resolve(plannedDbPath);
  if (writeTarget === planned) return;
  throw new Error(
    `WRITE-GUARD: router '${router}' would be written at "${writeTarget}" but the shown plan was computed from "${planned}". ` +
    `Refusing to write: the plan and the write must target the same database. ` +
    `Re-run the plan after the database path change, or point routers[].db.path at the database the plan was computed from.`
  );
}

export interface ComboChange {
  id: string;
  name: string;
  /** Exact step strings to drop. Position is never used as an identifier. */
  remove: string[];
}

export interface ComboReorderChange {
  id: string;
  name: string;
  /** Exact proposed sequence of model IDs. */
  orderedModelIds: string[];
}

export interface RouterBackup {
  path: string;
  integrity: string;
  bytes: number;
}

export interface ApplyOutcome {
  written: ComboChange[];
  before: Record<string, number>;
  after: Record<string, number>;
  errors: string[];
}

export interface ReorderOutcome {
  written: ComboReorderChange[];
  before: Record<string, number>;
  after: Record<string, number>;
  errors: string[];
}

function backupsDir(): string {
  const base =
    process.env['LOCALAPPDATA'] ?? path.join(os.homedir(), 'AppData', 'Local');
  return path.join(base, 'routersync', 'backups');
}

function stamp(now: Date = new Date()): string {
  return now.toISOString().replace(/[:.]/g, '-');
}

export const DEFAULT_MAX_BACKUPS_PER_ROUTER = 5;
export const ZERO_BYTE_ORPHAN_MIN_AGE_MS = 60 * 60 * 1000; // 60 minutes
export const WAL_SHM_ORPHAN_MIN_AGE_MS = 24 * 60 * 60 * 1000; // 24 hours

export interface PruneRouterBackupsOptions {
  backupsDir: string;
  routerPrefix: string;
  maxKeepPerRouter?: number | undefined;
  stateDir?: string | undefined;
  newlyCreatedBackup?: RouterBackup | undefined;
  nowMs?: number | undefined;
}

export interface PruneRouterBackupsResult {
  kept: string[];
  pruned: string[];
  pinned: string[];
  prunedSidecars: string[];
  skippedReason?: string | undefined;
}

function normalizePathForPinComparison(filePath: string): string {
  const resolved = path.resolve(filePath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function normalizeBaseForPinComparison(name: string): string {
  return process.platform === 'win32' ? name.toLowerCase() : name;
}

function collectPinnedBackupRefs(explicitStateDir?: string | undefined): {
  fullPaths: Set<string>;
  basenames: Set<string>;
} {
  const fullPaths = new Set<string>();
  const basenames = new Set<string>();
  const resolvedState = path.resolve(
    explicitStateDir ?? process.env['ROUTERSYNC_STATE_DIR'] ?? path.join(os.homedir(), '.routersync')
  );

  const addRef = (rawRef: unknown): void => {
    if (typeof rawRef !== 'string') return;
    const trimmed = rawRef.trim();
    if (!trimmed) return;
    basenames.add(normalizeBaseForPinComparison(path.basename(trimmed)));
    if (path.isAbsolute(trimmed) || trimmed.includes('/') || trimmed.includes('\\')) {
      fullPaths.add(normalizePathForPinComparison(trimmed));
    }
  };

  try {
    const parsed = readApplyHistory(resolvedState);
    for (const r of parsed.receipts) {
      addRef(r.snapshotOrBackupRef);
    }
  } catch {
    // Fall back to raw JSON scan below as well
  }

  // Fail-safe raw JSON inspection so even unverified/legacy receipt entries keep their backups pinned
  try {
    const historyFile = path.join(resolvedState, 'apply-history.json');
    if (fs.existsSync(historyFile)) {
      const rawJson = JSON.parse(fs.readFileSync(historyFile, 'utf8')) as {
        receipts?: Array<{ snapshotOrBackupRef?: unknown }>;
      };
      if (Array.isArray(rawJson?.receipts)) {
        for (const item of rawJson.receipts) {
          addRef(item?.snapshotOrBackupRef);
        }
      }
    }
  } catch {
    // ignore unreadable JSON
  }

  return { fullPaths, basenames };
}

function verifySqliteBackupIntegrityReadOnly(filePath: string): boolean {
  let check: SqliteDriver | undefined;
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size <= 0) return false;
    check = openBetterSqlite3(filePath, { readOnly: true });
    const row = check.prepare('PRAGMA integrity_check').get();
    const integrity =
      row && typeof row === 'object' ? String(Object.values(row)[0]) : String(row);
    return integrity === 'ok';
  } catch {
    return false;
  } finally {
    try {
      check?.close();
    } catch {
      // ignore close error
    }
  }
}

/**
 * Fail-safe per-router SQLite backup retention (`K = 5` verified `PRAGMA integrity_check = ok`
 * backups per router prefix, minimum floor `>= 2`):
 *  - Gate 1 (Verify-Before-Prune): aborts with 0 deletions if `newlyCreatedBackup` is invalid/empty.
 *  - Gate 2 (Receipt Pinning): NEVER deletes any backup referenced by `snapshotOrBackupRef` in `apply-history.json`.
 *  - Gate 3 (Orphan & Zero-Byte Hygiene): removes unpinned `0`-byte `.sqlite` files older than 60m
 *    and orphan `.sqlite-wal` / `.sqlite-shm` sidecars older than 24h without touching other routers' backups.
 */
export function pruneRouterBackupsSafely(
  options: PruneRouterBackupsOptions
): PruneRouterBackupsResult {
  const {
    backupsDir: targetDir,
    routerPrefix,
    newlyCreatedBackup,
    stateDir,
    nowMs = Date.now(),
  } = options;
  const keepLimit = Math.max(2, Math.floor(options.maxKeepPerRouter ?? DEFAULT_MAX_BACKUPS_PER_ROUTER));

  if (newlyCreatedBackup) {
    if (
      newlyCreatedBackup.integrity !== 'ok' ||
      newlyCreatedBackup.bytes <= 0 ||
      !fs.existsSync(newlyCreatedBackup.path)
    ) {
      return {
        kept: [],
        pruned: [],
        pinned: [],
        prunedSidecars: [],
        skippedReason: 'new-backup-unverified',
      };
    }
  }

  if (!fs.existsSync(targetDir)) {
    return { kept: [], pruned: [], pinned: [], prunedSidecars: [] };
  }

  const pinSet = collectPinnedBackupRefs(stateDir);
  const isPinnedFile = (absFile: string): boolean => {
    const normFull = normalizePathForPinComparison(absFile);
    const normBase = normalizeBaseForPinComparison(path.basename(absFile));
    return pinSet.fullPaths.has(normFull) || pinSet.basenames.has(normBase);
  };

  const prefixTag = `${routerPrefix}-`;
  const dirEntries = fs.readdirSync(targetDir, { withFileTypes: true });

  interface CandidateEntry {
    name: string;
    absPath: string;
    size: number;
    mtimeMs: number;
    pinned: boolean;
    isNewestJustCreated: boolean;
  }

  const newAbsNorm = newlyCreatedBackup
    ? normalizePathForPinComparison(newlyCreatedBackup.path)
    : null;

  const candidates: CandidateEntry[] = [];
  for (const d of dirEntries) {
    if (!d.isFile()) continue;
    if (!d.name.startsWith(prefixTag) || !d.name.endsWith('.sqlite')) continue;
    const absPath = path.join(targetDir, d.name);
    let stat: fs.Stats;
    try {
      stat = fs.statSync(absPath);
    } catch {
      continue;
    }
    candidates.push({
      name: d.name,
      absPath,
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      pinned: isPinnedFile(absPath),
      isNewestJustCreated:
        newAbsNorm !== null && normalizePathForPinComparison(absPath) === newAbsNorm,
    });
  }

  // Sort newest-first: newly created backup first, then descending filename timestamp / mtimeMs
  candidates.sort((a, b) => {
    if (a.isNewestJustCreated !== b.isNewestJustCreated) {
      return a.isNewestJustCreated ? -1 : 1;
    }
    const nameCmp = b.name.localeCompare(a.name);
    if (nameCmp !== 0) return nameCmp;
    return b.mtimeMs - a.mtimeMs;
  });

  const kept: string[] = [];
  const pruned: string[] = [];
  const pinned: string[] = [];
  const prunedSidecars: string[] = [];

  const removeBackupAndSidecars = (sqliteAbsPath: string): boolean => {
    try {
      fs.unlinkSync(sqliteAbsPath);
    } catch {
      return false;
    }
    for (const suffix of ['-wal', '-shm']) {
      const sidecar = `${sqliteAbsPath}${suffix}`;
      if (fs.existsSync(sidecar)) {
        try {
          fs.unlinkSync(sidecar);
          prunedSidecars.push(sidecar);
        } catch {
          // ignore
        }
      }
    }
    return true;
  };

  let validKeptCount = 0;
  for (const cand of candidates) {
    if (cand.pinned) {
      pinned.push(cand.absPath);
      kept.push(cand.absPath);
      if (
        cand.size > 0 &&
        (cand.isNewestJustCreated || verifySqliteBackupIntegrityReadOnly(cand.absPath))
      ) {
        validKeptCount += 1;
      }
      continue;
    }

    if (cand.size === 0) {
      if (nowMs - cand.mtimeMs >= ZERO_BYTE_ORPHAN_MIN_AGE_MS) {
        if (removeBackupAndSidecars(cand.absPath)) {
          pruned.push(cand.absPath);
        }
      } else {
        kept.push(cand.absPath);
      }
      continue;
    }

    const isValid =
      cand.isNewestJustCreated || verifySqliteBackupIntegrityReadOnly(cand.absPath);

    if (!isValid) {
      // Corrupted backup never counts toward K=5 valid quota to evict healthy older backups;
      // keep it untouched unless we already have >= 2 healthy backups and it is stale (>60m).
      if (validKeptCount >= 2 && nowMs - cand.mtimeMs >= ZERO_BYTE_ORPHAN_MIN_AGE_MS) {
        if (removeBackupAndSidecars(cand.absPath)) {
          pruned.push(cand.absPath);
        }
      } else {
        kept.push(cand.absPath);
      }
      continue;
    }

    if (validKeptCount < keepLimit) {
      validKeptCount += 1;
      kept.push(cand.absPath);
      continue;
    }

    // Beyond K=5 verified backups and not pinned -> safe to prune
    if (removeBackupAndSidecars(cand.absPath)) {
      pruned.push(cand.absPath);
    } else {
      kept.push(cand.absPath);
    }
  }

  // Gate 3: Clean stale `.sqlite-wal` / `.sqlite-shm` sidecars (> 24h old) for this router prefix
  for (const d of fs.readdirSync(targetDir, { withFileTypes: true })) {
    if (!d.isFile()) continue;
    if (!d.name.startsWith(prefixTag)) continue;
    if (!d.name.endsWith('.sqlite-wal') && !d.name.endsWith('.sqlite-shm')) continue;
    const sidecarPath = path.join(targetDir, d.name);
    const baseSqliteName = d.name.replace(/-(?:wal|shm)$/, '');
    const baseSqlitePath = path.join(targetDir, baseSqliteName);
    if (isPinnedFile(baseSqlitePath)) continue;
    try {
      const st = fs.statSync(sidecarPath);
      if (nowMs - st.mtimeMs >= WAL_SHM_ORPHAN_MIN_AGE_MS) {
        fs.unlinkSync(sidecarPath);
        prunedSidecars.push(sidecarPath);
      }
    } catch {
      // ignore
    }
  }

  return { kept, pruned, pinned, prunedSidecars };
}

export function backupSqliteDbAtPath(
  sourcePath: string,
  targetDir: string,
  prefix: string,
  options?: { stateDir?: string | undefined; maxKeepPerRouter?: number | undefined }
): RouterBackup {
  fs.mkdirSync(targetDir, { recursive: true });
  const baseStem = `${prefix}-${stamp()}`;
  let dest = path.join(targetDir, `${baseStem}.sqlite`);
  let seq = 1;
  while (fs.existsSync(dest)) {
    dest = path.join(targetDir, `${baseStem}-${String(seq).padStart(2, '0')}.sqlite`);
    seq += 1;
  }

  const db = openBetterSqlite3(sourcePath, { readOnly: true, busyTimeoutMs: 5000 });
  try {
    db.backup(dest);
  } finally {
    db.close();
  }

  const check = openBetterSqlite3(dest, { readOnly: true });
  let integrity = 'unknown';
  try {
    const row = check.prepare('PRAGMA integrity_check').get();
    integrity = row && typeof row === 'object' ? String(Object.values(row)[0]) : String(row);
  } finally {
    check.close();
  }

  const backup: RouterBackup = { path: dest, integrity, bytes: fs.statSync(dest).size };
  if (backup.integrity === 'ok' && backup.bytes > 0) {
    pruneRouterBackupsSafely({
      backupsDir: targetDir,
      routerPrefix: prefix,
      maxKeepPerRouter: options?.maxKeepPerRouter,
      stateDir: options?.stateDir,
      newlyCreatedBackup: backup,
    });
  }
  return backup;
}

/** Online SQLite backup + integrity check, outside the router directory. */
export function backupRouterDb(router: RouterName): RouterBackup {
  return backupSqliteDbAtPath(locateRouterDb(router), backupsDir(), router);
}

/**
 * Content fence: digest over every table EXCEPT combos + hot write-heavy
 * tables (excluded so live traffic doesn't mask real changes).
 */
const HOT_TABLES = new Set(['usageHistory','requestDetails','call_logs','usage_history','usageDaily','request_details','provider_quota_state','quota_snapshots','combo_adaptation_state']);
export function tableFenceAtPath(dbPath: string): { digest: string; tables: number } {
  const db = openBetterSqlite3(dbPath, { readOnly: true, busyTimeoutMs: 5000 });
  try {
    const rows = db.prepare(
      "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name"
    ).all() as Array<Record<string, unknown>>;

    const parts: string[] = [];
    for (const row of rows) {
      const name = String(row['name'] ?? '');
      if (name === 'combos' || HOT_TABLES.has(name)) continue;
      const count = db.prepare(`SELECT COUNT(*) AS n FROM "${name.replace(/"/g, '""')}"`).get() as
        | Record<string, unknown>
        | undefined;
      parts.push(`${name}:${String(count?.['n'] ?? '?')}`);
    }
    return {
      digest: createHash('sha256').update(parts.join('|')).digest('hex').slice(0, 16),
      tables: parts.length,
    };
  } finally {
    db.close();
  }
}

export function tableFence(router: RouterName): { digest: string; tables: number } {
  return tableFenceAtPath(locateRouterDb(router));
}

/**
 * G4: per-table fingerprint (row count + sha256 of canonical rows) for one
 * router DB. Volatile connection keys are normalised by the shared daemon
 * fence, so a live testStatus ping does not look like a content change.
 * `combos` is included on purpose: it is the table a sync write touches, and
 * its change must be visible as an expected per-table DIFF.
 */
export function tableFenceDetail(router: RouterName): Array<{ table: string; count: number; hash: string }> {
  const opener = ((p: string) =>
    openBetterSqlite3(p, { readOnly: true, busyTimeoutMs: 5000 })) as unknown as FenceOpener;
  const fp = fingerprintDb(locateRouterDb(router), opener);
  return fp.tables.map((t) => ({ table: t.table, count: t.count, hash: t.hash }));
}

/** G4: one row of the per-table fence diff, ready to print or assert. */
export interface FenceTableDiff {
  table: string;
  status: 'SAME' | 'DIFF';
  expected: boolean;
  countBefore: number | null;
  countAfter: number | null;
  hashBefore: string | null;
  hashAfter: string | null;
}

/**
 * G4: compare two per-table fingerprints. `combos` is the only table a sync
 * apply is allowed to change, so any other DIFF is "unexpected" and makes the
 * verdict REVIEW instead of PASS. Tables missing on one side count as DIFF
 * (a table appearing or disappearing is never expected).
 */
export function diffFenceTables(
  before: readonly { table: string; count: number; hash: string }[],
  after: readonly { table: string; count: number; hash: string }[],
  expectedTables: ReadonlySet<string> = new Set(['combos'])
): { rows: FenceTableDiff[]; unexpectedDiff: number; verdict: 'PASS' | 'REVIEW' } {
  const beforeMap = new Map(before.map((t) => [t.table, t]));
  const afterMap = new Map(after.map((t) => [t.table, t]));
  const names = [...new Set([...beforeMap.keys(), ...afterMap.keys()])].sort();
  const rows: FenceTableDiff[] = [];
  let unexpectedDiff = 0;
  for (const table of names) {
    const b = beforeMap.get(table);
    const a = afterMap.get(table);
    const status = b && a && b.hash === a.hash && b.count === a.count ? 'SAME' : 'DIFF';
    const expected = expectedTables.has(table);
    if (status === 'DIFF' && !expected) unexpectedDiff += 1;
    rows.push({
      table,
      status,
      expected,
      countBefore: b?.count ?? null,
      countAfter: a?.count ?? null,
      hashBefore: b?.hash ?? null,
      hashAfter: a?.hash ?? null,
    });
  }
  return { rows, unexpectedDiff, verdict: unexpectedDiff === 0 ? 'PASS' : 'REVIEW' };
}

function readModels(db: SqliteDriver, router: RouterName): Map<string, string[]> {
  const out = new Map<string, string[]>();
  if (router === '9router') {
    const rows = db.prepare('SELECT name, models FROM combos').all() as Array<
      Record<string, unknown>
    >;
    for (const row of rows) {
      const name = String(row['name'] ?? '');
      try {
        const parsed: unknown = JSON.parse(String(row['models'] ?? '[]'));
        out.set(
          name,
          Array.isArray(parsed) ? parsed.filter((m): m is string => typeof m === 'string') : []
        );
      } catch {
        out.set(name, []);
      }
    }
  } else {
    const rows = db.prepare('SELECT name, data FROM combos').all() as Array<Record<string, unknown>>;
    for (const row of rows) {
      const name = String(row['name'] ?? '');
      try {
        const parsed = JSON.parse(String(row['data'] ?? '{}')) as { models?: unknown };
        const raw = Array.isArray(parsed.models) ? parsed.models : [];
        out.set(
          name,
          raw
            .map((m) => (typeof m === 'string' ? m : (m as { model?: unknown })?.model))
            .filter((m): m is string => typeof m === 'string')
        );
      } catch {
        out.set(name, []);
      }
    }
  }
  return out;
}

/** Current combo step lists, keyed by combo name. Read-only. */
export function readComboModels(router: RouterName): Map<string, string[]> {
  const db = openBetterSqlite3(locateRouterDb(router), { readOnly: true, busyTimeoutMs: 5000 });
  try {
    return readModels(db, router);
  } finally {
    db.close();
  }
}

export interface ComboDetail {
  id: string;
  name: string;
  models: string[];
}

/**
 * Read combos with their IDs and model lists. Read-only.
 * ponytail: simple combo detail projection; upgrade when combo metadata needed.
 */
export function readCombosWithDetails(router: RouterName): Map<string, ComboDetail> {
  const db = openBetterSqlite3(locateRouterDb(router), { readOnly: true, busyTimeoutMs: 5000 });
  try {
    const out = new Map<string, ComboDetail>();
    if (router === '9router') {
      const rows = db.prepare('SELECT id, name, models FROM combos').all() as Array<Record<string, unknown>>;
      for (const row of rows) {
        const id = String(row['id'] ?? '');
        const name = String(row['name'] ?? '');
        try {
          const parsed: unknown = JSON.parse(String(row['models'] ?? '[]'));
          out.set(name, {
            id,
            name,
            models: Array.isArray(parsed) ? parsed.filter((m): m is string => typeof m === 'string') : [],
          });
        } catch {
          out.set(name, { id, name, models: [] });
        }
      }
    } else {
      const rows = db.prepare('SELECT id, name, data FROM combos').all() as Array<Record<string, unknown>>;
      for (const row of rows) {
        const id = String(row['id'] ?? '');
        const name = String(row['name'] ?? '');
        try {
          const parsed = JSON.parse(String(row['data'] ?? '{}')) as { models?: unknown };
          const raw = Array.isArray(parsed.models) ? parsed.models : [];
          out.set(name, {
            id,
            name,
            models: raw
              .map((m) => (typeof m === 'string' ? m : (m as { model?: unknown })?.model))
              .filter((m): m is string => typeof m === 'string'),
          });
        } catch {
          out.set(name, { id, name, models: [] });
        }
      }
    }
    return out;
  } finally {
    db.close();
  }
}

export interface ComboMetadataDetail extends ComboDetail {
  rawPayload: string;
  updatedAt: string | null;
}

/**
 * Read-only combo snapshot including raw JSON column and updatedAt/updated_at
 * for C75 §4.2 last-applied baseline recording. Never modifies router DBs.
 */
export function readCombosWithMetadata(
  router: RouterName,
  customDbPath?: string
): Map<string, ComboMetadataDetail> {
  const dbPath = customDbPath ?? locateRouterDb(router);
  if (!dbPath || !fs.existsSync(dbPath)) {
    return new Map();
  }
  const db = openBetterSqlite3(dbPath, { readOnly: true, busyTimeoutMs: 5000 });
  try {
    const out = new Map<string, ComboMetadataDetail>();
    const cols = db.prepare('PRAGMA table_info(combos)').all() as Array<{ name?: string }>;
    const colNames = new Set(cols.map((c) => String(c.name ?? '')));
    if (router === '9router') {
      const tsCol = colNames.has('updatedAt') ? 'updatedAt' : 'NULL AS updatedAt';
      const rows = db
        .prepare(`SELECT id, name, models, ${tsCol} FROM combos`)
        .all() as Array<Record<string, unknown>>;
      for (const row of rows) {
        const id = String(row['id'] ?? '');
        const name = String(row['name'] ?? '').trim();
        if (!name) continue;
        const rawPayload = String(row['models'] ?? '[]');
        const updatedAt = typeof row['updatedAt'] === 'string' ? row['updatedAt'] : null;
        try {
          const parsed: unknown = JSON.parse(rawPayload);
          out.set(name, {
            id,
            name,
            models: Array.isArray(parsed)
              ? parsed.filter((m): m is string => typeof m === 'string')
              : [],
            rawPayload,
            updatedAt,
          });
        } catch {
          out.set(name, { id, name, models: [], rawPayload, updatedAt });
        }
      }
    } else {
      const tsCol = colNames.has('updated_at') ? 'updated_at' : 'NULL AS updated_at';
      const rows = db
        .prepare(`SELECT id, name, data, ${tsCol} FROM combos`)
        .all() as Array<Record<string, unknown>>;
      for (const row of rows) {
        const id = String(row['id'] ?? '');
        const name = String(row['name'] ?? '').trim();
        if (!name) continue;
        const rawPayload = String(row['data'] ?? '{}');
        const updatedAt = typeof row['updated_at'] === 'string' ? row['updated_at'] : null;
        try {
          const parsed = JSON.parse(rawPayload) as { models?: unknown };
          const raw = Array.isArray(parsed.models) ? parsed.models : [];
          out.set(name, {
            id,
            name,
            models: raw
              .map((m) => (typeof m === 'string' ? m : (m as { model?: unknown })?.model))
              .filter((m): m is string => typeof m === 'string'),
            rawPayload,
            updatedAt,
          });
        } catch {
          out.set(name, { id, name, models: [], rawPayload, updatedAt });
        }
      }
    }
    return out;
  } finally {
    db.close();
  }
}

/**
 * Applies the removals. Each change is matched by id AND name; a mismatch
 * aborts that change with a recorded error instead of falling back to a
 * positional guess.
 */
export function applyStepRemovals(
  router: RouterName,
  changes: ComboChange[],
  audit: WriteAuditContext
): ApplyOutcome {
  const outcome: ApplyOutcome = { written: [], before: {}, after: {}, errors: [] };
  if (changes.length === 0) return outcome;
  const dbPath = locateRouterDb(router);
  const targets = changes.map((c) => `router:${router}/${c.name}`);

  executeGuardedRouterWriteSync({
    fnName: `applyStepRemovals(${router})`,
    dbPath,
    audit,
    targets,
    mutate: (db, now) => {
      assertFingerprint(db, router === '9router' ? NINEROUTER_SCHEMA : OMNIROUTE_SCHEMA);

      db.transaction(() => {
        for (const change of changes) {
          const removeSet = new Set(change.remove);

          if (router === '9router') {
            const row = db
              .prepare('SELECT id, name, models FROM combos WHERE id = ? AND name = ?')
              .get(change.id, change.name) as Record<string, unknown> | undefined;
            if (!row) {
              outcome.errors.push(`no-match id=${change.id} name=${change.name}`);
              continue;
            }
            const models = JSON.parse(String(row['models'] ?? '[]')) as string[];
            const kept = models.filter((m) => !removeSet.has(m));
            outcome.before[change.name] = models.length;
            outcome.after[change.name] = kept.length;
            db.prepare('UPDATE combos SET models = ?, updatedAt = ? WHERE id = ? AND name = ?').run(
              JSON.stringify(kept),
              now,
              change.id,
              change.name
            );
          } else {
            const row = db
              .prepare('SELECT id, name, data FROM combos WHERE id = ? AND name = ?')
              .get(change.id, change.name) as Record<string, unknown> | undefined;
            if (!row) {
              outcome.errors.push(`no-match id=${change.id} name=${change.name}`);
              continue;
            }
            const data = JSON.parse(String(row['data'] ?? '{}')) as Record<string, unknown>;
            const raw = Array.isArray(data['models']) ? data['models'] : [];
            const stepOf = (m: unknown): string | undefined =>
              typeof m === 'string' ? m : (m as { model?: string })?.model;
            const kept = raw.filter((m) => {
              const step = stepOf(m);
              return step === undefined || !removeSet.has(step);
            });
            outcome.before[change.name] = raw.length;
            outcome.after[change.name] = kept.length;
            data['name'] = change.name;
            data['models'] = kept;
            db.prepare('UPDATE combos SET data = ?, updated_at = ? WHERE id = ? AND name = ?').run(
              JSON.stringify(data),
              now,
              change.id,
              change.name
            );
          }
          outcome.written.push(change);
        }
      });
    },
    verifyAfterClose: () => {
      const readBackVerified = outcome.errors.length === 0 && verifyReadBack(router, outcome.after);
      return {
        success: outcome.errors.length === 0,
        readBackVerified,
        readBackLevel: readBackVerified ? 'db-real' : 'db-only',
      };
    },
  });

  return outcome;
}

/**
 * Applies step reordering. Each change is matched by id AND name.
 * ponytail: narrow writer swapping step order in-place without touching combo settings.
 */
export function applyStepReordering(
  router: RouterName,
  changes: ComboReorderChange[],
  audit: WriteAuditContext
): ReorderOutcome {
  const outcome: ReorderOutcome = { written: [], before: {}, after: {}, errors: [] };
  if (changes.length === 0) return outcome;
  const dbPath = locateRouterDb(router);
  const targets = changes.map((c) => `router:${router}/${c.name}`);

  executeGuardedRouterWriteSync({
    fnName: `applyStepReordering(${router})`,
    dbPath,
    audit,
    targets,
    mutate: (db, now) => {
      assertFingerprint(db, router === '9router' ? NINEROUTER_SCHEMA : OMNIROUTE_SCHEMA);

      db.transaction(() => {
        for (const change of changes) {
          if (router === '9router') {
            const row = db
              .prepare('SELECT id, name, models FROM combos WHERE id = ? AND name = ?')
              .get(change.id, change.name) as Record<string, unknown> | undefined;
            if (!row) {
              outcome.errors.push(`no-match id=${change.id} name=${change.name}`);
              continue;
            }
            const current = JSON.parse(String(row['models'] ?? '[]')) as string[];
            outcome.before[change.name] = current.length;
            outcome.after[change.name] = change.orderedModelIds.length;

            db.prepare('UPDATE combos SET models = ?, updatedAt = ? WHERE id = ? AND name = ?').run(
              JSON.stringify(change.orderedModelIds),
              now,
              change.id,
              change.name
            );
          } else {
            const row = db
              .prepare('SELECT id, name, data FROM combos WHERE id = ? AND name = ?')
              .get(change.id, change.name) as Record<string, unknown> | undefined;
            if (!row) {
              outcome.errors.push(`no-match id=${change.id} name=${change.name}`);
              continue;
            }
            const data = JSON.parse(String(row['data'] ?? '{}')) as Record<string, unknown>;
            const raw = Array.isArray(data['models']) ? data['models'] : [];
            const stepOf = (m: unknown): string | undefined =>
              typeof m === 'string' ? m : (m as { model?: string })?.model;

            const objMap = new Map<string, unknown>();
            for (const m of raw) {
              const step = stepOf(m);
              if (step) objMap.set(step, m);
            }

            const reordered = change.orderedModelIds
              .map((id) => objMap.get(id) ?? id)
              .filter((m) => m !== undefined);

            outcome.before[change.name] = raw.length;
            outcome.after[change.name] = reordered.length;
            data['name'] = change.name;
            data['models'] = reordered;

            db.prepare('UPDATE combos SET data = ?, updated_at = ? WHERE id = ? AND name = ?').run(
              JSON.stringify(data),
              now,
              change.id,
              change.name
            );
          }
          outcome.written.push(change);
        }
      });
    },
    verifyAfterClose: () => {
      const readBackVerified = outcome.errors.length === 0 && verifyReadBack(router, outcome.after);
      return {
        success: outcome.errors.length === 0,
        readBackVerified,
        readBackLevel: readBackVerified ? 'db-real' : 'db-only',
      };
    },
  });

  return outcome;
}

/**
 * Row-level restore of the `combos` table from a backup file. Only combo step
 * lists are copied back; nothing else is read from the backup into the router.
 */
export function restoreCombosFromBackup(
  router: RouterName,
  backupPath: string,
  audit: WriteAuditContext
): ApplyOutcome {
  const outcome: ApplyOutcome = { written: [], before: {}, after: {}, errors: [] };
  const dbPath = locateRouterDb(router);

  const backup = openBetterSqlite3(backupPath, { readOnly: true, busyTimeoutMs: 5000 });
  let saved: Map<string, { id: string; models: string[]; data?: string }>;
  try {
    saved = new Map();
    if (router === '9router') {
      const rows = backup.prepare('SELECT id, name, models FROM combos').all() as Array<
        Record<string, unknown>
      >;
      for (const row of rows) {
        const parsed: unknown = JSON.parse(String(row['models'] ?? '[]'));
        saved.set(String(row['name'] ?? ''), {
          id: String(row['id'] ?? ''),
          models: Array.isArray(parsed) ? parsed.filter((m): m is string => typeof m === 'string') : [],
        });
      }
    } else {
      const rows = backup.prepare('SELECT id, name, data FROM combos').all() as Array<
        Record<string, unknown>
      >;
      for (const row of rows) {
        const dataStr = String(row['data'] ?? '{}');
        const parsed = JSON.parse(dataStr) as { models?: unknown };
        const raw = Array.isArray(parsed.models) ? parsed.models : [];
        saved.set(String(row['name'] ?? ''), {
          id: String(row['id'] ?? ''),
          models: raw
            .map((m) => (typeof m === 'string' ? m : (m as { model?: unknown })?.model))
            .filter((m): m is string => typeof m === 'string'),
          data: dataStr,
        });
      }
    }
  } finally {
    backup.close();
  }

  const targets =
    saved.size > 0 ? [...saved.keys()].map((name) => `router:${router}/${name}`) : [`router:${router}`];

  executeGuardedRouterWriteSync({
    fnName: `restoreCombosFromBackup(${router})`,
    dbPath,
    audit: audit ? { ...audit, backupPath: audit.backupPath ?? backupPath } : audit,
    targets,
    mutate: (db, now) => {
      assertFingerprint(db, router === '9router' ? NINEROUTER_SCHEMA : OMNIROUTE_SCHEMA);
      db.transaction(() => {
        for (const [name, entry] of saved) {
          if (router === '9router') {
            const row = db
              .prepare('SELECT id, name, models FROM combos WHERE id = ? AND name = ?')
              .get(entry.id, name) as Record<string, unknown> | undefined;
            if (!row) {
              outcome.errors.push(`no-match name=${name}`);
              continue;
            }
            const current = JSON.parse(String(row['models'] ?? '[]')) as string[];
            outcome.before[name] = current.length;
            outcome.after[name] = entry.models.length;
            db.prepare('UPDATE combos SET models = ?, updatedAt = ? WHERE id = ? AND name = ?').run(
              JSON.stringify(entry.models),
              now,
              entry.id,
              name
            );
          } else {
            const row = db
              .prepare('SELECT id, name, data FROM combos WHERE id = ? AND name = ?')
              .get(entry.id, name) as Record<string, unknown> | undefined;
            if (!row) {
              outcome.errors.push(`no-match name=${name}`);
              continue;
            }
            const currentData = JSON.parse(String(row['data'] ?? '{}')) as { models?: unknown };
            const currentModels = Array.isArray(currentData.models) ? currentData.models : [];
            outcome.before[name] = currentModels.length;
            outcome.after[name] = entry.models.length;
            db.prepare('UPDATE combos SET data = ?, updated_at = ? WHERE id = ? AND name = ?').run(
              entry.data ?? JSON.stringify({ models: entry.models }),
              now,
              entry.id,
              name
            );
          }
          outcome.written.push({ id: entry.id, name, remove: [] });
        }
      });
    },
    verifyAfterClose: () => {
      const readBackVerified = outcome.errors.length === 0 && verifyReadBack(router, outcome.after);
      return {
        success: outcome.errors.length === 0,
        readBackVerified,
        readBackLevel: readBackVerified ? 'db-real' : 'db-only',
      };
    },
  });

  return outcome;
}

export interface UndoStepPreview {
  name: string;
  current: number;
  backup: number;
}

export function previewUndoStepCounts(router: RouterName, backupPath: string): UndoStepPreview[] {
  const result: UndoStepPreview[] = [];
  const backup = openBetterSqlite3(backupPath, { readOnly: true, busyTimeoutMs: 5000 });
  const live = openBetterSqlite3(locateRouterDb(router), { readOnly: true, busyTimeoutMs: 5000 });
  try {
    if (router === '9router') {
      const bRows = backup.prepare('SELECT name, models FROM combos').all() as Array<Record<string, unknown>>;
      const lRows = live.prepare('SELECT name, models FROM combos').all() as Array<Record<string, unknown>>;
      const lMap = new Map<string, number>();
      for (const r of lRows) {
        const parsed = JSON.parse(String(r['models'] ?? '[]'));
        lMap.set(String(r['name'] ?? ''), Array.isArray(parsed) ? parsed.length : 0);
      }
      for (const r of bRows) {
        const name = String(r['name'] ?? '');
        const parsed = JSON.parse(String(r['models'] ?? '[]'));
        const bCount = Array.isArray(parsed) ? parsed.length : 0;
        const lCount = lMap.get(name) ?? 0;
        result.push({ name, current: lCount, backup: bCount });
      }
    } else {
      const bRows = backup.prepare('SELECT name, data FROM combos').all() as Array<Record<string, unknown>>;
      const lRows = live.prepare('SELECT name, data FROM combos').all() as Array<Record<string, unknown>>;
      const lMap = new Map<string, number>();
      for (const r of lRows) {
        const parsed = JSON.parse(String(r['data'] ?? '{}')) as { models?: unknown[] };
        lMap.set(String(r['name'] ?? ''), Array.isArray(parsed.models) ? parsed.models.length : 0);
      }
      for (const r of bRows) {
        const name = String(r['name'] ?? '');
        const parsed = JSON.parse(String(r['data'] ?? '{}')) as { models?: unknown[] };
        const bCount = Array.isArray(parsed.models) ? parsed.models.length : 0;
        const lCount = lMap.get(name) ?? 0;
        result.push({ name, current: lCount, backup: bCount });
      }
    }
  } finally {
    backup.close();
    live.close();
  }
  return result;
}

export interface BackupFile {
  path: string;
  router: string;
  mtime: number;
}

/** Backup files for one router, newest first. */
export function listBackups(router: RouterName): BackupFile[] {
  const dir = backupsDir();
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((f) => f.startsWith(`${router}-`) && f.endsWith('.sqlite'))
    .map((f) => {
      const full = path.join(dir, f);
      return { path: full, router, mtime: fs.statSync(full).mtimeMs };
    })
    .sort((a, b) => b.mtime - a.mtime);
}

export function backupsDirectory(): string {
  return backupsDir();
}

export interface OmniRouteNameBackfillComboSummary {
  id: string;
  name: string;
  stepsBefore: number;
  stepsAfter: number;
  keysBefore: string[];
  keysAfter: string[];
}

export interface OmniRouteNameBackfillOptions {
  dbPath?: string | undefined;
  stateDir?: string | undefined;
  backupsDir?: string | undefined;
  /** Default `false` (strictly read-only `--dry-run`). */
  write?: boolean | undefined;
  /** Set `true` only when rehearsing on an isolated copy inside `os.tmpdir()`. */
  sandboxRehearsal?: boolean | undefined;
  approvalToken?: string | undefined;
}

export interface OmniRouteNameBackfillResult {
  mode: 'dry-run' | 'write';
  dbPath: string;
  planHash: string;
  plan: Plan;
  combos: OmniRouteNameBackfillComboSummary[];
  backupPath?: string | undefined;
  backupIntegrity?: string | undefined;
  fenceBefore?: string | undefined;
  fenceAfter?: string | undefined;
  receiptIds?: string[] | undefined;
  snapshot?: Snapshot | undefined;
}

/**
 * C73 §2.9 Stage 1 OmniRoute `data.name` Backfill Preparation & Execution.
 *
 * - Default (`write !== true`): strictly read-only (`openBetterSqlite3(..., { readOnly: true })`).
 *   Computes deterministic `planHash` and per-combo step/key summary with `0` bytes mutated.
 * - `write === true`: creates online SQLite backup (`PRAGMA integrity_check === 'ok'`),
 *   records `tableFence` before/after, mints or consumes a single-use `ApprovalToken`,
 *   and executes exclusively through the unified gated `OmniRouteAdapter.applyPlan(plan, audit)`.
 */
export async function runOmniRouteNameBackfill(
  options: OmniRouteNameBackfillOptions = {}
): Promise<OmniRouteNameBackfillResult> {
  const dbPath = path.resolve(options.dbPath ?? locateRouterDb('omniroute'));
  const adapter = new OmniRouteAdapter({ dbPath, isolated: true });

  const roDb = openBetterSqlite3(dbPath, { readOnly: true, busyTimeoutMs: 5000 });
  let rawRows: Array<{ id: string; name: string; data: string }> = [];
  try {
    assertFingerprint(roDb, OMNIROUTE_SCHEMA);
    rawRows = roDb
      .prepare('SELECT id, name, data FROM combos ORDER BY sort_order ASC, name ASC')
      .all() as Array<{ id: string; name: string; data: string }>;
  } finally {
    roDb.close();
  }

  const parsedCombos = await adapter.readCombos();
  const comboById = new Map<string, ComboDefinition>();
  for (const c of parsedCombos) {
    if (c.id) comboById.set(c.id, c);
    comboById.set(c.name, c);
  }

  const summaries: OmniRouteNameBackfillComboSummary[] = [];
  const modifications: ComboDefinition[] = [];
  const reasons: Record<string, string> = {};

  for (const row of rawRows) {
    const parsedData = JSON.parse(String(row.data ?? '{}')) as Record<string, unknown>;
    const keysBefore = Object.keys(parsedData).sort();
    const rawModels = Array.isArray(parsedData['models']) ? parsedData['models'] : [];
    const needsBackfill = parsedData['name'] !== row.name;
    if (!needsBackfill) continue;

    const def = comboById.get(row.id) ?? comboById.get(row.name);
    if (!def) {
      throw new Error(`Unable to map OmniRoute combo row id=${row.id} name=${row.name}`);
    }

    const keysAfter = [...new Set([...keysBefore, 'name'])].sort();
    summaries.push({
      id: row.id,
      name: row.name,
      stepsBefore: rawModels.length,
      stepsAfter: def.models.length,
      keysBefore,
      keysAfter,
    });
    modifications.push(def);
    reasons[row.id] = 'backfill missing data.name key without changing steps or strategy';
  }

  const canonicalDigestPayload = summaries.map((s) => ({
    id: s.id,
    name: s.name,
    stepsBefore: s.stepsBefore,
    stepsAfter: s.stepsAfter,
    keysBefore: s.keysBefore,
    keysAfter: s.keysAfter,
  }));
  const planHash = createHash('sha256')
    .update(JSON.stringify({ op: 'omniroute-name-backfill-v1', combos: canonicalDigestPayload }))
    .digest('hex');

  const plan: Plan = {
    id: planHash,
    target: 'omniroute',
    timestamp: '2026-12-04T00:00:00.000Z',
    additions: [],
    modifications,
    deletions: [],
    reasons,
  };

  if (options.write !== true) {
    return {
      mode: 'dry-run',
      dbPath,
      planHash,
      plan,
      combos: summaries,
    };
  }

  const effectiveStateDir = path.resolve(
    options.stateDir ?? process.env['ROUTERSYNC_STATE_DIR'] ?? path.join(os.homedir(), '.routersync')
  );
  const effectiveBackupsDir = path.resolve(options.backupsDir ?? backupsDir());

  const backup = backupSqliteDbAtPath(dbPath, effectiveBackupsDir, 'omniroute', {
    stateDir: effectiveStateDir,
  });
  if (backup.integrity !== 'ok') {
    throw new Error(`Refusing OmniRoute backfill: backup integrity_check returned '${backup.integrity}'.`);
  }

  const fenceBefore = tableFenceAtPath(dbPath).digest;
  const snapshot = await adapter.createSnapshot();
  snapshot.metadata = {
    ...(snapshot.metadata ?? {}),
    touchedComboIds: modifications.map((m) => m.id),
  };
  const targets =
    modifications.length > 0
      ? modifications.map((m) => `router:omniroute/${m.name}`)
      : ['router:omniroute'];

  const approvalToken =
    options.approvalToken ??
    (options.sandboxRehearsal === true
      ? issueSandboxTestApprovalToken({
          stateDir: effectiveStateDir,
          targetPaths: [dbPath],
          planHash,
          targets,
        }).token
      : issueInteractiveApprovalToken({
          stateDir: effectiveStateDir,
          planHash,
          targets,
        }).token);

  const audit: WriteAuditContext = {
    operation: 'omniroute-name-backfill',
    planHash,
    source: 'routersync-cli',
    build: cliBuildIdentifier(),
    stateDir: effectiveStateDir,
    approvalToken,
    backupPath: backup.path,
    snapshotOrBackupRef: backup.path,
    fenceBeforeDigest: fenceBefore,
    targets,
  };

  const applyRes = await adapter.applyPlan(plan, audit);
  if (!applyRes.success) {
    throw new Error(`OmniRoute data.name backfill failed: ${applyRes.error ?? 'unknown error'}`);
  }

  const fenceAfter = tableFenceAtPath(dbPath).digest;
  if (fenceBefore !== fenceAfter) {
    throw new Error(
      `OmniRoute tableFence mismatch after backfill (before=${fenceBefore}, after=${fenceAfter}).`
    );
  }

  return {
    mode: 'write',
    dbPath,
    planHash,
    plan,
    combos: summaries,
    backupPath: backup.path,
    backupIntegrity: backup.integrity,
    fenceBefore,
    fenceAfter,
    receiptIds: applyRes.receiptIds,
    snapshot,
  };
}
