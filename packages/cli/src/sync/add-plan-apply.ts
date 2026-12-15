/**
 * packages/cli/src/sync/add-plan-apply.ts
 *
 * Guarded library apply layer for 9Router `add-plan` v1 (C159 PR-A).
 *
 * Safety invariants:
 *  1. Reuses `validateAndVerifyAddPlan` and `previewAddPlanAgainstLiveDb` /
 *     `previewAddPlanAgainstLiveDbWithRuntimeCatalog` fail-closed.
 *  2. Enforces a dedicated `ADD_PLAN_APPLY_SUPPORTED_NINE_ROUTER_VERSIONS`
 *     table separate from preview's version table (`['0.6.2']` only).
 *  3. Creates an integrity-verified SQLite backup (`backupSqliteDbAtPath`)
 *     before opening any write handle or appending intent receipts.
 *  4. Executes all `kv` (`customModels`) insertions and `combos` positional
 *     insertions inside a single `BEGIN IMMEDIATE` transaction with in-tx
 *     `COMBO_CONTENT_DRIFT_TOCTOU` re-verification, exclusively via
 *     `executeGuardedRouterWriteSync`.
 *  5. Performs full post-close read-back verification (`kv` rows, `combos`
 *     step ordering, and non-target table SHA-256 hashes); on any mismatch,
 *     restores the entire database from the pre-write backup and marks the
 *     HMAC apply-history receipt `rolledBack: true`.
 *  6. Library-only in PR-A: not wired to `tick` or `routersync add-plan --apply`.
 */

import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  assertAllPathsStrictlyInTmpDir,
  canonicalJsonStringify,
  compensateRouterWriteAfterFailure,
  ConsentValidationError,
  executeGuardedRouterWriteSync,
  issueInteractiveApprovalToken,
  issueSandboxTestApprovalToken,
  openBetterSqlite3,
  readApplyHistory,
  requireWriteAuditContext,
  resolveControlStateDir,
  sanitizeUntrustedString,
  type SqliteDriver,
} from '@routersync/core';
import {
  AddPlanValidationError,
  openAddPlanReadOnlyDb,
  previewAddPlanAgainstLiveDb,
  previewAddPlanAgainstLiveDbWithRuntimeCatalog,
  readAddPlanLiveStateInSnapshot,
  validateAndVerifyAddPlan,
  type AddPlanAvailableModels,
  type AddPlanBlocker,
  type AddPlanComboInsertion,
  type ValidatedAddPlan,
} from './add-plan.js';
import {
  computeComboContentHash,
  computeRouterCombosDigest,
  type ComboContentInput,
} from './combo-content-hash.js';
import {
  backupSqliteDbAtPath,
  cliBuildIdentifier,
  type RouterBackup,
  type WriteAuditContext,
} from './write.js';

/**
 * Runtime versions whose 9Router `add-plan` write, backup, read-back, and
 * rollback behavior has been verified against a real `sqlite_master` schema.
 *
 * Kept strictly separate from `ADD_PLAN_PREVIEW_VERIFIED_NINE_ROUTER_VERSIONS`.
 */
export const ADD_PLAN_APPLY_SUPPORTED_NINE_ROUTER_VERSIONS = ['0.6.2'] as const;

export type AddPlanApplySupportedVersion =
  (typeof ADD_PLAN_APPLY_SUPPORTED_NINE_ROUTER_VERSIONS)[number];

export type AddPlanApplyErrorCode =
  | 'live-db-unreadable'
  | 'apply-runtime-version-unsupported'
  | 'add-plan-preview-blocked'
  | 'add-plan-empty'
  | 'add-plan-backup-failed'
  | 'COMBO_CONTENT_DRIFT_TOCTOU'
  | 'add-plan-readback-failed';

export class AddPlanApplyError extends Error {
  readonly code: AddPlanApplyErrorCode;
  readonly blockers: readonly AddPlanBlocker[];
  readonly rolledBack: boolean;

  constructor(
    code: AddPlanApplyErrorCode,
    message: string,
    options?: {
      blockers?: readonly AddPlanBlocker[] | undefined;
      rolledBack?: boolean | undefined;
    }
  ) {
    const safeMessage = sanitizeUntrustedString(message, 2000);
    super(`${code}: ${safeMessage}`);
    this.name = 'AddPlanApplyError';
    this.code = code;
    this.blockers = options?.blockers ?? [];
    this.rolledBack = options?.rolledBack ?? false;
  }
}

export interface ApplyAddPlanOptions {
  dbPath: string;
  plan: ValidatedAddPlan | string;
  expectedPlanHash: string;
  backupsDir: string;
  stateDir?: string | undefined;
  availableModels?: AddPlanAvailableModels | undefined;
  buildAvailableModels?:
    | ((runtimeVersion: string | undefined) => Promise<AddPlanAvailableModels>)
    | undefined;
  audit?: WriteAuditContext | undefined;
  approvalToken?: string | undefined;
  sandboxRehearsal?: boolean | undefined;
  backupFn?: typeof backupSqliteDbAtPath | undefined;
  beforeTxHook?: ((dbPath: string) => void) | undefined;
  afterWriteBeforeVerifyHook?: ((dbPath: string) => void) | undefined;
}

export interface ApplyAddPlanResult {
  status: 'applied';
  router: '9router';
  runtimeVersion: AddPlanApplySupportedVersion;
  planHash: string;
  backupPath: string;
  backupIntegrity: 'ok';
  insertedCustomModelKeys: string[];
  updatedCombos: Array<{
    combo: string;
    modelsBefore: string[];
    modelsAfter: string[];
  }>;
  nonTargetTablesHashBefore: string;
  nonTargetTablesHashAfter: string;
  readBackVerified: true;
  appliedAtLevel: 'propose' | 'auto-safe';
  receiptIds: string[];
}

interface PreComboSnapshot {
  id: string;
  name: string;
  kind: string | null;
  rawModels: string;
  models: string[];
  createdAt: string;
  updatedAt: string;
  preComboSha256: string;
}

interface NonTargetTablesDigest {
  byTable: Map<string, string>;
  combinedHash: string;
}

interface PreApplyDbSnapshot {
  kvByCompositeKey: Map<string, string>;
  combosByName: Map<string, PreComboSnapshot>;
  nonTargetTables: NonTargetTablesDigest;
}

function isSupportedApplyVersion(
  version: string | undefined
): version is AddPlanApplySupportedVersion {
  return (
    typeof version === 'string' &&
    ADD_PLAN_APPLY_SUPPORTED_NINE_ROUTER_VERSIONS.includes(
      version as AddPlanApplySupportedVersion
    )
  );
}

function quoteIdent(identifier: string): string {
  return `"${identifier.replace(/"/g, '""')}"`;
}

function kvCompositeKey(scope: string, key: string): string {
  return `${scope}\u0000${key}`;
}

function computeNonTargetTablesDigest(db: SqliteDriver): NonTargetTablesDigest {
  const tableRows = db
    .prepare(
      "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name ASC"
    )
    .all() as Array<{ name?: unknown }>;

  const byTable = new Map<string, string>();
  const combinedParts: string[] = [];

  for (const row of tableRows) {
    const tableName = typeof row.name === 'string' ? row.name : '';
    if (!tableName || tableName === 'kv' || tableName === 'combos') continue;
    const rows = db.prepare(`SELECT * FROM ${quoteIdent(tableName)}`).all();
    const sortedCanonicalRows = rows.map((r) => canonicalJsonStringify(r)).sort();
    const tableHash = createHash('sha256')
      .update(sortedCanonicalRows.join('\n'), 'utf8')
      .digest('hex');
    byTable.set(tableName, tableHash);
    combinedParts.push(`${tableName}:${sortedCanonicalRows.length}:${tableHash}`);
  }

  const combinedHash = createHash('sha256')
    .update(combinedParts.join('|'), 'utf8')
    .digest('hex');

  return { byTable, combinedHash };
}

function capturePreApplySnapshot(dbPath: string): PreApplyDbSnapshot {
  const db = openAddPlanReadOnlyDb(dbPath);
  try {
    db.exec('BEGIN DEFERRED');
    try {
      db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all();

      const kvByCompositeKey = new Map<string, string>();
      const kvRows = db
        .prepare('SELECT scope, key, value FROM kv ORDER BY scope ASC, key ASC')
        .all() as Array<{ scope?: unknown; key?: unknown; value?: unknown }>;
      for (const r of kvRows) {
        const scope = String(r.scope ?? '');
        const key = String(r.key ?? '');
        const value = String(r.value ?? '');
        kvByCompositeKey.set(kvCompositeKey(scope, key), value);
      }

      const combosByName = new Map<string, PreComboSnapshot>();
      const comboRows = db
        .prepare(
          'SELECT id, name, kind, models, createdAt, updatedAt FROM combos ORDER BY name ASC'
        )
        .all() as Array<Record<string, unknown>>;
      for (const r of comboRows) {
        const id = String(r['id'] ?? '');
        const name = String(r['name'] ?? '').trim();
        if (!name) continue;
        const kind = r['kind'] === null || r['kind'] === undefined ? null : String(r['kind']);
        const rawModels = String(r['models'] ?? '[]');
        const parsed = JSON.parse(rawModels) as string[];
        const models = parsed.map((m) => m.trim()).filter(Boolean);
        const createdAt = String(r['createdAt'] ?? '');
        const updatedAt = String(r['updatedAt'] ?? '');
        const preComboSha256 = computeComboContentHash({
          router: '9router',
          name,
          models: rawModels,
        });
        combosByName.set(name, {
          id,
          name,
          kind,
          rawModels,
          models,
          createdAt,
          updatedAt,
          preComboSha256,
        });
      }

      const nonTargetTables = computeNonTargetTablesDigest(db);
      db.exec('COMMIT');
      return { kvByCompositeKey, combosByName, nonTargetTables };
    } catch (err) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // read-only transaction already closed
      }
      throw err;
    }
  } finally {
    db.close();
  }
}

function stringArraysEqual(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) {
    if (left[i] !== right[i]) return false;
  }
  return true;
}

interface PostWriteVerifyResult {
  ok: boolean;
  reason?: string | undefined;
  nonTargetTablesHashAfter: string;
  postCombosDigest?: string | undefined;
}

function verifyPostWriteState(
  dbPath: string,
  plan: ValidatedAddPlan,
  preSnapshot: PreApplyDbSnapshot,
  expectedNewKvPayloads: ReadonlyMap<string, string>,
  expectedComboModelsAfter: ReadonlyMap<string, readonly string[]>
): PostWriteVerifyResult {
  let db: SqliteDriver | undefined;
  try {
    db = openAddPlanReadOnlyDb(dbPath);
    db.exec('BEGIN DEFERRED');
    db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all();

    // 1. Verify non-target tables hash equals pre-write snapshot table-by-table
    const nonTargetAfter = computeNonTargetTablesDigest(db);
    if (
      nonTargetAfter.combinedHash !== preSnapshot.nonTargetTables.combinedHash ||
      nonTargetAfter.byTable.size !== preSnapshot.nonTargetTables.byTable.size
    ) {
      db.exec('COMMIT');
      return {
        ok: false,
        reason: 'non-target table hash mismatch after write',
        nonTargetTablesHashAfter: nonTargetAfter.combinedHash,
      };
    }
    for (const [tbl, hashBefore] of preSnapshot.nonTargetTables.byTable.entries()) {
      if (nonTargetAfter.byTable.get(tbl) !== hashBefore) {
        db.exec('COMMIT');
        return {
          ok: false,
          reason: `non-target table "${tbl}" changed unexpectedly`,
          nonTargetTablesHashAfter: nonTargetAfter.combinedHash,
        };
      }
    }

    // 2. Verify kv rows: every planned customModels entry exists & matches expected JSON,
    //    and every pre-existing kv row remains untouched with no extra rows added.
    const kvRows = db
      .prepare('SELECT scope, key, value FROM kv ORDER BY scope ASC, key ASC')
      .all() as Array<{ scope?: unknown; key?: unknown; value?: unknown }>;
    const expectedFullKv = new Map<string, string>(preSnapshot.kvByCompositeKey);
    for (const [customKey, expectedJson] of expectedNewKvPayloads.entries()) {
      const comp = kvCompositeKey('customModels', customKey);
      if (!expectedFullKv.has(comp)) {
        expectedFullKv.set(comp, expectedJson);
      }
    }

    if (kvRows.length !== expectedFullKv.size) {
      db.exec('COMMIT');
      return {
        ok: false,
        reason: `kv row count mismatch (expected=${expectedFullKv.size}, actual=${kvRows.length})`,
        nonTargetTablesHashAfter: nonTargetAfter.combinedHash,
      };
    }
    for (const row of kvRows) {
      const scope = String(row.scope ?? '');
      const key = String(row.key ?? '');
      const actualValue = String(row.value ?? '');
      const expectedValue = expectedFullKv.get(kvCompositeKey(scope, key));
      if (expectedValue === undefined || actualValue !== expectedValue) {
        db.exec('COMMIT');
        return {
          ok: false,
          reason: `kv row mismatch for scope="${scope}" key="${key}"`,
          nonTargetTablesHashAfter: nonTargetAfter.combinedHash,
        };
      }
    }

    // Also double-check every planned activation explicitly
    for (const activation of plan.providerActivations) {
      const customKey = `${activation.provider}|${activation.model}|${activation.type}`;
      const actualJson = expectedFullKv.get(kvCompositeKey('customModels', customKey));
      const rowMatch = kvRows.find(
        (r) => String(r.scope ?? '') === 'customModels' && String(r.key ?? '') === customKey
      );
      if (!rowMatch || !actualJson) {
        db.exec('COMMIT');
        return {
          ok: false,
          reason: `missing planned customModels row "${customKey}"`,
          nonTargetTablesHashAfter: nonTargetAfter.combinedHash,
        };
      }
    }

    // 3. Verify combos rows: touched combos match exact planned order & metadata,
    //    and untouched combos remain byte-for-byte identical.
    const comboRows = db
      .prepare(
        'SELECT id, name, kind, models, createdAt, updatedAt FROM combos ORDER BY name ASC'
      )
      .all() as Array<Record<string, unknown>>;
    if (comboRows.length !== preSnapshot.combosByName.size) {
      db.exec('COMMIT');
      return {
        ok: false,
        reason: `combos row count mismatch (expected=${preSnapshot.combosByName.size}, actual=${comboRows.length})`,
        nonTargetTablesHashAfter: nonTargetAfter.combinedHash,
      };
    }

    const digestInputs: ComboContentInput[] = [];
    for (const row of comboRows) {
      const name = String(row['name'] ?? '').trim();
      const preCombo = preSnapshot.combosByName.get(name);
      if (!preCombo) {
        db.exec('COMMIT');
        return {
          ok: false,
          reason: `unexpected combo row "${name}"`,
          nonTargetTablesHashAfter: nonTargetAfter.combinedHash,
        };
      }
      const id = String(row['id'] ?? '');
      const kind = row['kind'] === null || row['kind'] === undefined ? null : String(row['kind']);
      const rawModels = String(row['models'] ?? '');
      const createdAt = String(row['createdAt'] ?? '');
      const updatedAt = String(row['updatedAt'] ?? '');
      if (id !== preCombo.id || kind !== preCombo.kind || createdAt !== preCombo.createdAt) {
        db.exec('COMMIT');
        return {
          ok: false,
          reason: `combo metadata mutated unexpectedly on "${name}"`,
          nonTargetTablesHashAfter: nonTargetAfter.combinedHash,
        };
      }

      const expectedAfter = expectedComboModelsAfter.get(name);
      if (expectedAfter !== undefined) {
        let parsedActual: unknown;
        try {
          parsedActual = JSON.parse(rawModels);
        } catch {
          db.exec('COMMIT');
          return {
            ok: false,
            reason: `invalid JSON in updated combo "${name}"`,
            nonTargetTablesHashAfter: nonTargetAfter.combinedHash,
          };
        }
        if (
          !Array.isArray(parsedActual) ||
          !parsedActual.every((item): item is string => typeof item === 'string') ||
          !stringArraysEqual(parsedActual, expectedAfter)
        ) {
          db.exec('COMMIT');
          return {
            ok: false,
            reason: `ordered models mismatch after write on combo "${name}"`,
            nonTargetTablesHashAfter: nonTargetAfter.combinedHash,
          };
        }
      } else if (rawModels !== preCombo.rawModels || updatedAt !== preCombo.updatedAt) {
        db.exec('COMMIT');
        return {
          ok: false,
          reason: `untouched combo "${name}" changed unexpectedly`,
          nonTargetTablesHashAfter: nonTargetAfter.combinedHash,
        };
      }

      digestInputs.push({ router: '9router', name, models: rawModels });
    }

    db.exec('COMMIT');
    const postCombosDigest =
      digestInputs.length > 0 ? computeRouterCombosDigest(digestInputs) : undefined;

    return {
      ok: true,
      nonTargetTablesHashAfter: nonTargetAfter.combinedHash,
      postCombosDigest,
    };
  } catch (err) {
    try {
      db?.exec('ROLLBACK');
    } catch {
      // ignore rollback failure on read-only db
    }
    return {
      ok: false,
      reason: err instanceof Error ? err.message : String(err),
      nonTargetTablesHashAfter: '',
    };
  } finally {
    db?.close();
  }
}

function verifyRestoredToPreSnapshot(
  dbPath: string,
  preSnapshot: PreApplyDbSnapshot
): boolean {
  try {
    const restored = capturePreApplySnapshot(dbPath);
    if (restored.nonTargetTables.combinedHash !== preSnapshot.nonTargetTables.combinedHash) {
      return false;
    }
    if (restored.kvByCompositeKey.size !== preSnapshot.kvByCompositeKey.size) {
      return false;
    }
    for (const [k, v] of preSnapshot.kvByCompositeKey.entries()) {
      if (restored.kvByCompositeKey.get(k) !== v) return false;
    }
    if (restored.combosByName.size !== preSnapshot.combosByName.size) {
      return false;
    }
    for (const [name, pre] of preSnapshot.combosByName.entries()) {
      const cur = restored.combosByName.get(name);
      if (
        !cur ||
        cur.id !== pre.id ||
        cur.kind !== pre.kind ||
        cur.rawModels !== pre.rawModels ||
        cur.createdAt !== pre.createdAt ||
        cur.updatedAt !== pre.updatedAt
      ) {
        return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

function restoreFullNineRouterDbFromBackup(
  dbPath: string,
  backupPath: string,
  rbAudit: WriteAuditContext,
  targets: readonly string[],
  preSnapshot: PreApplyDbSnapshot
): boolean {
  const check = openBetterSqlite3(backupPath, { readOnly: true, busyTimeoutMs: 5000 });
  let backupTables: string[] = [];
  let hasBackupSeq = false;
  try {
    const row = check.prepare('PRAGMA integrity_check').get();
    const integrity =
      row && typeof row === 'object' ? String(Object.values(row)[0]) : String(row);
    if (integrity !== 'ok') return false;
    backupTables = (
      check
        .prepare(
          "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name ASC"
        )
        .all() as Array<{ name?: unknown }>
    )
      .map((r) => String(r.name ?? ''))
      .filter(Boolean);
    hasBackupSeq = Boolean(
      check
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='sqlite_sequence'")
        .get()
    );
  } finally {
    check.close();
  }

  executeGuardedRouterWriteSync({
    fnName: 'restoreAddPlanNineRouterBackup(9router)',
    dbPath,
    audit: { ...rbAudit, backupPath },
    targets,
    recordReceipts: false,
    mutate: (liveDb) => {
      liveDb.prepare('ATTACH DATABASE ? AS backup_db').run(backupPath);
      try {
        liveDb.transaction(() => {
          const mainTables = (
            liveDb
              .prepare(
                "SELECT name FROM main.sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name ASC"
              )
              .all() as Array<{ name?: unknown }>
          )
            .map((r) => String(r.name ?? ''))
            .filter(Boolean);

          for (const tbl of mainTables) {
            liveDb.exec(`DELETE FROM main.${quoteIdent(tbl)}`);
          }
          for (const tbl of backupTables) {
            liveDb.exec(
              `INSERT INTO main.${quoteIdent(tbl)} SELECT * FROM backup_db.${quoteIdent(tbl)}`
            );
          }

          const hasMainSeq = Boolean(
            liveDb
              .prepare(
                "SELECT name FROM main.sqlite_master WHERE type='table' AND name='sqlite_sequence'"
              )
              .get()
          );
          if (hasMainSeq) {
            liveDb.exec('DELETE FROM main.sqlite_sequence');
            if (hasBackupSeq) {
              liveDb.exec('INSERT INTO main.sqlite_sequence SELECT * FROM backup_db.sqlite_sequence');
            }
          }
        });
      } finally {
        liveDb.exec('DETACH DATABASE backup_db');
      }
    },
  });

  return verifyRestoredToPreSnapshot(dbPath, preSnapshot);
}

/**
 * Validate, preview, back up, atomically apply, read-back verify, and record
 * an HMAC apply-history receipt for a 9Router `add-plan` v1.
 */
export async function applyAddPlanToNineRouterDb(
  options: ApplyAddPlanOptions
): Promise<ApplyAddPlanResult> {
  // 1. Strict schema, router === '9router', and SHA-256 planHash double-lock
  const rawPlanText =
    typeof options.plan === 'string'
      ? options.plan
      : JSON.stringify(options.plan ?? null);
  const verifiedPlan = validateAndVerifyAddPlan(rawPlanText, options.expectedPlanHash);

  if (typeof options.dbPath !== 'string' || options.dbPath.trim().length === 0) {
    throw new AddPlanApplyError('live-db-unreadable', 'dbPath must be a non-empty path.');
  }
  if (typeof options.backupsDir !== 'string' || options.backupsDir.trim().length === 0) {
    throw new AddPlanApplyError(
      'add-plan-backup-failed',
      'backupsDir must be a non-empty directory path.'
    );
  }

  const resolvedDbPath = path.resolve(options.dbPath.trim());
  const resolvedBackupsDir = path.resolve(options.backupsDir.trim());
  if (!fs.existsSync(resolvedDbPath)) {
    throw new AddPlanApplyError(
      'live-db-unreadable',
      'The target 9Router SQLite database file does not exist.'
    );
  }

  // 2. Read-only live version check against the dedicated apply-supported version table
  let initialAppVersion: string | undefined;
  let roDb: SqliteDriver | undefined;
  try {
    roDb = openAddPlanReadOnlyDb(resolvedDbPath);
    const snap = readAddPlanLiveStateInSnapshot(roDb);
    initialAppVersion = snap.state.appVersion;
  } catch {
    throw new AddPlanApplyError(
      'live-db-unreadable',
      'The 9Router database could not be opened or read.'
    );
  } finally {
    roDb?.close();
  }

  if (!isSupportedApplyVersion(initialAppVersion)) {
    throw new AddPlanApplyError(
      'apply-runtime-version-unsupported',
      `9Router runtime version "${initialAppVersion ?? '<unreadable>'}" is not in ADD_PLAN_APPLY_SUPPORTED_NINE_ROUTER_VERSIONS (${ADD_PLAN_APPLY_SUPPORTED_NINE_ROUTER_VERSIONS.join(', ')}).`
    );
  }

  // 3. Reuse preview-only validator & fail closed on any blocker
  const preview =
    options.availableModels === undefined && options.buildAvailableModels !== undefined
      ? await previewAddPlanAgainstLiveDbWithRuntimeCatalog(verifiedPlan, {
          dbPath: resolvedDbPath,
          buildAvailableModels: options.buildAvailableModels,
        })
      : previewAddPlanAgainstLiveDb(verifiedPlan, {
          dbPath: resolvedDbPath,
          availableModels: options.availableModels,
        });

  const allBlockers: AddPlanBlocker[] = [
    ...preview.blockers,
    ...preview.providerActivations.flatMap((entry) => entry.blockers),
    ...preview.comboInsertions.flatMap((entry) => entry.blockers),
  ];
  if (preview.status !== 'ready' || allBlockers.length > 0) {
    throw new AddPlanApplyError(
      'add-plan-preview-blocked',
      `Add-plan preview blocked apply (${allBlockers.map((b) => b.code).join(', ') || 'rejected'}).`,
      { blockers: allBlockers }
    );
  }

  if (
    verifiedPlan.providerActivations.length === 0 &&
    verifiedPlan.comboInsertions.length === 0
  ) {
    throw new AddPlanApplyError(
      'add-plan-empty',
      'Add-plan contains zero provider activations and zero combo insertions.'
    );
  }

  // 4. Write-gate authorization pre-check BEFORE creating any backup file on disk
  const targets =
    verifiedPlan.comboInsertions.length > 0
      ? [
          ...new Set(
            verifiedPlan.comboInsertions.map(
              (insertion) => `router:9router/${insertion.combo.trim()}`
            )
          ),
        ]
      : ['router:9router/customModels'];
  const effectiveStateDir = resolveControlStateDir(options.audit?.stateDir ?? options.stateDir);

  if (options.audit !== undefined) {
    const checkedAudit = requireWriteAuditContext(
      options.audit,
      'applyAddPlanToNineRouterDb'
    );
    if (checkedAudit.planHash.toLowerCase() !== verifiedPlan.planHash) {
      throw new AddPlanValidationError(
        'add-plan-hash-mismatch',
        'WriteAuditContext planHash does not match verified add-plan hash.'
      );
    }
  } else if (options.approvalToken === undefined) {
    if (options.sandboxRehearsal === true) {
      assertAllPathsStrictlyInTmpDir(effectiveStateDir, [resolvedDbPath]);
    } else if (process.stdin.isTTY !== true || process.stdout.isTTY !== true) {
      throw new ConsentValidationError(
        'APPROVAL_TOKEN_REQUIRED',
        'APPROVAL_TOKEN_REQUIRED: applyAddPlanToNineRouterDb requires an interactive TTY ApprovalToken or explicit WriteAuditContext.'
      );
    }
  }

  // 5. Capture read-only pre-apply snapshot (kv, combos hashes, non-target table hashes)
  const preSnapshot = capturePreApplySnapshot(resolvedDbPath);

  const expectedNewKvPayloads = new Map<string, string>();
  for (const activation of verifiedPlan.providerActivations) {
    const customKey = `${activation.provider}|${activation.model}|${activation.type}`;
    expectedNewKvPayloads.set(
      customKey,
      JSON.stringify({
        providerAlias: activation.provider,
        id: activation.model,
        type: activation.type,
        name: activation.model,
      })
    );
  }

  const groupedInsertions = new Map<string, AddPlanComboInsertion[]>();
  for (const insertion of verifiedPlan.comboInsertions) {
    const list = groupedInsertions.get(insertion.combo) ?? [];
    list.push(insertion);
    groupedInsertions.set(insertion.combo, list);
  }

  const expectedComboModelsAfter = new Map<string, readonly string[]>();
  for (const comboPreview of preview.comboInsertions) {
    if (!expectedComboModelsAfter.has(comboPreview.combo)) {
      expectedComboModelsAfter.set(comboPreview.combo, [...comboPreview.resultingModels]);
    }
  }

  // 6. Integrity-checked SQLite backup BEFORE opening write handle or appending receipts
  const runBackup = options.backupFn ?? backupSqliteDbAtPath;
  let backup: RouterBackup;
  try {
    backup = runBackup(resolvedDbPath, resolvedBackupsDir, '9router', {
      stateDir: effectiveStateDir,
      pruneBackups: false,
    });
  } catch (err) {
    throw new AddPlanApplyError(
      'add-plan-backup-failed',
      `Failed to create 9Router SQLite backup before apply: ${err instanceof Error ? err.message : String(err)}`
    );
  }

  if (
    !backup ||
    backup.integrity !== 'ok' ||
    typeof backup.bytes !== 'number' ||
    backup.bytes <= 0 ||
    typeof backup.path !== 'string' ||
    !fs.existsSync(backup.path)
  ) {
    throw new AddPlanApplyError(
      'add-plan-backup-failed',
      `9Router SQLite backup failed integrity verification (integrity=${String(backup?.integrity ?? 'missing')}, bytes=${String(backup?.bytes ?? 0)}).`
    );
  }

  // 7. Build WriteAuditContext (default appliedAtLevel = 'propose' for human-confirmed / pre-auto-safe eligibility)
  const primaryAudit: WriteAuditContext =
    options.audit !== undefined
      ? {
          ...options.audit,
          backupPath: options.audit.backupPath ?? backup.path,
          snapshotOrBackupRef: options.audit.snapshotOrBackupRef ?? backup.path,
          preDigest: options.audit.preDigest ?? preSnapshot.nonTargetTables.combinedHash,
          targets,
        }
      : {
          operation: 'add-plan',
          planHash: verifiedPlan.planHash,
          source: 'routersync-cli',
          build: cliBuildIdentifier(),
          stateDir: effectiveStateDir,
          approvalToken:
            options.approvalToken ??
            (options.sandboxRehearsal === true
              ? issueSandboxTestApprovalToken({
                  stateDir: effectiveStateDir,
                  targetPaths: [resolvedDbPath],
                  planHash: verifiedPlan.planHash,
                  targets,
                }).token
              : issueInteractiveApprovalToken({
                  stateDir: effectiveStateDir,
                  targetPaths: [resolvedDbPath],
                  planHash: verifiedPlan.planHash,
                  targets,
                }).token),
          appliedAtLevel: 'propose',
          backupPath: backup.path,
          snapshotOrBackupRef: backup.path,
          preDigest: preSnapshot.nonTargetTables.combinedHash,
          targets,
        };

  options.beforeTxHook?.(resolvedDbPath);

  let postVerifyOutcome: PostWriteVerifyResult | undefined;

  // 8. Single atomic transaction (kv customModels + combos positional insertions + in-tx TOCTOU check)
  const writeRes = executeGuardedRouterWriteSync({
    fnName: 'applyAddPlanToNineRouterDb(9router)',
    dbPath: resolvedDbPath,
    audit: primaryAudit,
    targets,
    mutate: (db, appliedAt) =>
      db.transaction(() => {
        const verRow = db
          .prepare("SELECT value FROM _meta WHERE key = 'appVersion'")
          .get() as { value?: unknown } | undefined;
        const inTxVersion = typeof verRow?.value === 'string' ? verRow.value.trim() : undefined;
        if (!isSupportedApplyVersion(inTxVersion)) {
          throw new AddPlanApplyError(
            'apply-runtime-version-unsupported',
            `9Router runtime version "${inTxVersion ?? '<unreadable>'}" is unsupported inside write transaction.`
          );
        }

        const insertedCustomModelKeys: string[] = [];
        for (const activation of verifiedPlan.providerActivations) {
          const customKey = `${activation.provider}|${activation.model}|${activation.type}`;
          const existingRow = db
            .prepare("SELECT value FROM kv WHERE scope = 'customModels' AND key = ?")
            .get(customKey) as { value?: unknown } | undefined;
          if (!existingRow) {
            const payload = expectedNewKvPayloads.get(customKey)!;
            db.prepare("INSERT INTO kv (scope, key, value) VALUES ('customModels', ?, ?)").run(
              customKey,
              payload
            );
            insertedCustomModelKeys.push(customKey);
          }
        }

        const updatedCombos: Array<{
          combo: string;
          modelsBefore: string[];
          modelsAfter: string[];
        }> = [];

        for (const [comboName, insertions] of groupedInsertions.entries()) {
          const expectedPre = preSnapshot.combosByName.get(comboName);
          const liveRow = db
            .prepare('SELECT id, name, models FROM combos WHERE name = ?')
            .get(comboName) as Record<string, unknown> | undefined;

          if (!expectedPre || !liveRow || String(liveRow['id'] ?? '') !== expectedPre.id) {
            throw new AddPlanApplyError(
              'COMBO_CONTENT_DRIFT_TOCTOU',
              `Combo "${comboName}" disappeared or changed id before write transaction.`
            );
          }

          const rawModels = String(liveRow['models'] ?? '[]');
          const inTxComboHash = computeComboContentHash({
            router: '9router',
            name: comboName,
            models: rawModels,
          });
          if (inTxComboHash !== expectedPre.preComboSha256) {
            throw new AddPlanApplyError(
              'COMBO_CONTENT_DRIFT_TOCTOU',
              `COMBO_CONTENT_DRIFT_TOCTOU: router=9router combo=${comboName} expected=${expectedPre.preComboSha256} actual=${inTxComboHash}`
            );
          }

          const parsedCurrent = JSON.parse(rawModels) as string[];
          const modelsBefore = parsedCurrent.map((m) => m.trim()).filter(Boolean);
          const nextModels = [...modelsBefore];
          const sortedInsertions = [...insertions].sort(
            (left, right) => left.position - right.position
          );
          for (const ins of sortedInsertions) {
            if (ins.position < 0 || ins.position > nextModels.length) {
              throw new AddPlanApplyError(
                'COMBO_CONTENT_DRIFT_TOCTOU',
                `Insertion position ${ins.position} out of bounds for combo "${comboName}".`
              );
            }
            nextModels.splice(ins.position, 0, ins.model);
          }

          db.prepare('UPDATE combos SET models = ?, updatedAt = ? WHERE id = ? AND name = ?').run(
            JSON.stringify(nextModels),
            appliedAt,
            expectedPre.id,
            comboName
          );

          updatedCombos.push({
            combo: comboName,
            modelsBefore,
            modelsAfter: nextModels,
          });
        }

        return { insertedCustomModelKeys, updatedCombos };
      }),
    verifyAfterClose: () => {
      options.afterWriteBeforeVerifyHook?.(resolvedDbPath);
      postVerifyOutcome = verifyPostWriteState(
        resolvedDbPath,
        verifiedPlan,
        preSnapshot,
        expectedNewKvPayloads,
        expectedComboModelsAfter
      );
      return {
        success: postVerifyOutcome.ok,
        readBackVerified: postVerifyOutcome.ok,
        readBackLevel: postVerifyOutcome.ok ? 'db-real' : 'db-only',
        ...(postVerifyOutcome.postCombosDigest
          ? { postDigest: postVerifyOutcome.postCombosDigest }
          : {}),
      };
    },
  });

  // 9. Automatic full restoration from backup if post-write read-back failed
  if (!postVerifyOutcome?.ok) {
    const rollbackOk = await compensateRouterWriteAfterFailure({
      primaryAudit,
      targets,
      dbPath: resolvedDbPath,
      receiptIds: writeRes.receiptIds,
      readBackLevel: 'db-real',
      performRollback: async (rbAudit) =>
        restoreFullNineRouterDbFromBackup(
          resolvedDbPath,
          backup.path,
          rbAudit,
          targets,
          preSnapshot
        ),
    });

    throw new AddPlanApplyError(
      'add-plan-readback-failed',
      `Post-write read-back verification failed (${postVerifyOutcome?.reason ?? 'unknown mismatch'}); restoredFromBackup=${String(rollbackOk)}.`,
      { rolledBack: rollbackOk }
    );
  }

  const history = readApplyHistory(effectiveStateDir);
  const firstReceipt = history.receipts.find((r) => writeRes.receiptIds.includes(r.receiptId));
  const recordedLevel: 'propose' | 'auto-safe' =
    firstReceipt?.appliedAtLevel ?? primaryAudit.appliedAtLevel ?? 'propose';

  return {
    status: 'applied',
    router: '9router',
    runtimeVersion: initialAppVersion,
    planHash: verifiedPlan.planHash,
    backupPath: backup.path,
    backupIntegrity: 'ok',
    insertedCustomModelKeys: writeRes.mutationResult.insertedCustomModelKeys,
    updatedCombos: writeRes.mutationResult.updatedCombos,
    nonTargetTablesHashBefore: preSnapshot.nonTargetTables.combinedHash,
    nonTargetTablesHashAfter: postVerifyOutcome.nonTargetTablesHashAfter,
    readBackVerified: true,
    appliedAtLevel: recordedLevel,
    receiptIds: writeRes.receiptIds,
  };
}
