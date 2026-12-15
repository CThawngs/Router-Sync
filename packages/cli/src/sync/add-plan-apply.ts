/**
 * Guarded library-only apply layer for 9Router `add-plan` v1 (C159 PR-A).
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
    opts?: { blockers?: readonly AddPlanBlocker[] | undefined; rolledBack?: boolean | undefined }
  ) {
    super(`${code}: ${sanitizeUntrustedString(message, 2000)}`);
    this.name = 'AddPlanApplyError';
    this.code = code;
    this.blockers = opts?.blockers ?? [];
    this.rolledBack = opts?.rolledBack ?? false;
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
  updatedCombos: Array<{ combo: string; modelsBefore: string[]; modelsAfter: string[] }>;
  nonTargetTablesHashBefore: string;
  nonTargetTablesHashAfter: string;
  readBackVerified: true;
  appliedAtLevel: 'propose' | 'auto-safe';
  receiptIds: string[];
}

interface PreComboSnap {
  id: string;
  kind: string | null;
  rawModels: string;
  createdAt: string;
  updatedAt: string;
  preHash: string;
}

interface DbSnap {
  kv: Map<string, string>;
  combos: Map<string, PreComboSnap>;
  nonTargetHash: string;
  nonTargetByTable: Map<string, string>;
}

function isSupportedVersion(v: string | undefined): v is AddPlanApplySupportedVersion {
  return (
    typeof v === 'string' &&
    ADD_PLAN_APPLY_SUPPORTED_NINE_ROUTER_VERSIONS.includes(v as AddPlanApplySupportedVersion)
  );
}

const qi = (id: string): string => `"${id.replace(/"/g, '""')}"`;
const sha256 = (s: string): string => createHash('sha256').update(s, 'utf8').digest('hex');

function captureSnap(dbPath: string): DbSnap {
  const db = openAddPlanReadOnlyDb(dbPath);
  try {
    db.exec('BEGIN DEFERRED');
    try {
      const tbls = (
        db
          .prepare(
            "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name ASC"
          )
          .all() as Array<{ name?: unknown }>
      )
        .map((r) => String(r.name ?? ''))
        .filter(Boolean);

      const kv = new Map<string, string>();
      for (const r of db
        .prepare('SELECT scope, key, value FROM kv ORDER BY scope ASC, key ASC')
        .all() as Array<Record<string, unknown>>) {
        kv.set(`${String(r['scope'] ?? '')}\u0000${String(r['key'] ?? '')}`, String(r['value'] ?? ''));
      }

      const combos = new Map<string, PreComboSnap>();
      for (const r of db
        .prepare('SELECT id, name, kind, models, createdAt, updatedAt FROM combos ORDER BY name ASC')
        .all() as Array<Record<string, unknown>>) {
        const name = String(r['name'] ?? '').trim();
        if (!name) continue;
        const rawModels = String(r['models'] ?? '[]');
        combos.set(name, {
          id: String(r['id'] ?? ''),
          kind: r['kind'] == null ? null : String(r['kind']),
          rawModels,
          createdAt: String(r['createdAt'] ?? ''),
          updatedAt: String(r['updatedAt'] ?? ''),
          preHash: computeComboContentHash({ router: '9router', name, models: rawModels }),
        });
      }

      const nonTargetByTable = new Map<string, string>();
      const parts: string[] = [];
      for (const t of tbls) {
        if (t === 'kv' || t === 'combos') continue;
        const rows = db
          .prepare(`SELECT * FROM ${qi(t)}`)
          .all()
          .map((row) => canonicalJsonStringify(row))
          .sort();
        const h = sha256(rows.join('\n'));
        nonTargetByTable.set(t, h);
        parts.push(`${t}:${rows.length}:${h}`);
      }
      db.exec('COMMIT');
      return { kv, combos, nonTargetHash: sha256(parts.join('|')), nonTargetByTable };
    } catch (e) {
      try {
        db.exec('ROLLBACK');
      } catch {}
      throw e;
    }
  } finally {
    db.close();
  }
}

function snapEquals(a: DbSnap, b: DbSnap): boolean {
  if (a.nonTargetHash !== b.nonTargetHash || a.kv.size !== b.kv.size || a.combos.size !== b.combos.size) {
    return false;
  }
  for (const [k, v] of a.kv) if (b.kv.get(k) !== v) return false;
  for (const [k, v] of a.combos) {
    const c = b.combos.get(k);
    if (
      !c ||
      c.id !== v.id ||
      c.kind !== v.kind ||
      c.rawModels !== v.rawModels ||
      c.createdAt !== v.createdAt ||
      c.updatedAt !== v.updatedAt
    ) {
      return false;
    }
  }
  return true;
}

function verifyAfterWrite(
  dbPath: string,
  pre: DbSnap,
  newKv: ReadonlyMap<string, string>,
  expectedCombos: ReadonlyMap<string, readonly string[]>
): { ok: boolean; reason?: string; nonTargetHash: string; postDigest?: string | undefined } {
  try {
    const post = captureSnap(dbPath);
    if (post.nonTargetHash !== pre.nonTargetHash || post.nonTargetByTable.size !== pre.nonTargetByTable.size) {
      return { ok: false, reason: 'non-target table hash mismatch', nonTargetHash: post.nonTargetHash };
    }
    for (const [t, h] of pre.nonTargetByTable) {
      if (post.nonTargetByTable.get(t) !== h) {
        return { ok: false, reason: `table "${t}" mutated`, nonTargetHash: post.nonTargetHash };
      }
    }

    const expectedKv = new Map(pre.kv);
    for (const [k, v] of newKv) {
      const ck = `customModels\u0000${k}`;
      if (!expectedKv.has(ck)) expectedKv.set(ck, v);
    }
    if (post.kv.size !== expectedKv.size) {
      return { ok: false, reason: 'kv count mismatch', nonTargetHash: post.nonTargetHash };
    }
    for (const [k, v] of expectedKv) {
      if (post.kv.get(k) !== v) {
        return { ok: false, reason: 'kv content mismatch', nonTargetHash: post.nonTargetHash };
      }
    }

    if (post.combos.size !== pre.combos.size) {
      return { ok: false, reason: 'combos count mismatch', nonTargetHash: post.nonTargetHash };
    }
    const digestInputs: ComboContentInput[] = [];
    for (const [name, preC] of pre.combos) {
      const cur = post.combos.get(name);
      if (!cur || cur.id !== preC.id || cur.kind !== preC.kind || cur.createdAt !== preC.createdAt) {
        return { ok: false, reason: `combo "${name}" metadata mismatch`, nonTargetHash: post.nonTargetHash };
      }
      const expModels = expectedCombos.get(name);
      if (expModels !== undefined) {
        const parsed = JSON.parse(cur.rawModels) as unknown;
        if (
          !Array.isArray(parsed) ||
          parsed.length !== expModels.length ||
          !parsed.every((m, idx) => typeof m === 'string' && m === expModels[idx])
        ) {
          return { ok: false, reason: `combo "${name}" step order mismatch`, nonTargetHash: post.nonTargetHash };
        }
      } else if (cur.rawModels !== preC.rawModels || cur.updatedAt !== preC.updatedAt) {
        return { ok: false, reason: `untouched combo "${name}" mutated`, nonTargetHash: post.nonTargetHash };
      }
      digestInputs.push({ router: '9router', name, models: cur.rawModels });
    }

    return {
      ok: true,
      nonTargetHash: post.nonTargetHash,
      postDigest: digestInputs.length > 0 ? computeRouterCombosDigest(digestInputs) : undefined,
    };
  } catch (e) {
    return { ok: false, reason: e instanceof Error ? e.message : String(e), nonTargetHash: '' };
  }
}

function restoreFromBackup(
  dbPath: string,
  backupPath: string,
  rbAudit: WriteAuditContext,
  targets: readonly string[],
  pre: DbSnap
): boolean {
  const check = openBetterSqlite3(backupPath, { readOnly: true, busyTimeoutMs: 5000 });
  let backupTables: string[] = [];
  let hasSeq = false;
  try {
    const row = check.prepare('PRAGMA integrity_check').get();
    const ok = (row && typeof row === 'object' ? String(Object.values(row)[0]) : String(row)) === 'ok';
    if (!ok) return false;
    backupTables = (
      check
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name ASC")
        .all() as Array<{ name?: unknown }>
    )
      .map((r) => String(r.name ?? ''))
      .filter(Boolean);
    hasSeq = Boolean(
      check.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='sqlite_sequence'").get()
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
              .prepare("SELECT name FROM main.sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")
              .all() as Array<{ name?: unknown }>
          )
            .map((r) => String(r.name ?? ''))
            .filter(Boolean);
          for (const t of mainTables) liveDb.exec(`DELETE FROM main.${qi(t)}`);
          for (const t of backupTables) {
            liveDb.exec(`INSERT INTO main.${qi(t)} SELECT * FROM backup_db.${qi(t)}`);
          }
          if (
            liveDb
              .prepare("SELECT name FROM main.sqlite_master WHERE type='table' AND name='sqlite_sequence'")
              .get()
          ) {
            liveDb.exec('DELETE FROM main.sqlite_sequence');
            if (hasSeq) liveDb.exec('INSERT INTO main.sqlite_sequence SELECT * FROM backup_db.sqlite_sequence');
          }
        });
      } finally {
        liveDb.exec('DETACH DATABASE backup_db');
      }
    },
  });
  return snapEquals(captureSnap(dbPath), pre);
}

export async function applyAddPlanToNineRouterDb(
  options: ApplyAddPlanOptions
): Promise<ApplyAddPlanResult> {
  const verifiedPlan = validateAndVerifyAddPlan(
    typeof options.plan === 'string' ? options.plan : JSON.stringify(options.plan ?? null),
    options.expectedPlanHash
  );

  if (typeof options.dbPath !== 'string' || !options.dbPath.trim()) {
    throw new AddPlanApplyError('live-db-unreadable', 'dbPath must be a non-empty path.');
  }
  if (typeof options.backupsDir !== 'string' || !options.backupsDir.trim()) {
    throw new AddPlanApplyError('add-plan-backup-failed', 'backupsDir must be a non-empty path.');
  }

  const resolvedDbPath = path.resolve(options.dbPath.trim());
  const resolvedBackupsDir = path.resolve(options.backupsDir.trim());
  if (!fs.existsSync(resolvedDbPath)) {
    throw new AddPlanApplyError('live-db-unreadable', 'Target 9Router database does not exist.');
  }

  let initialVersion: string | undefined;
  let roDb: SqliteDriver | undefined;
  try {
    roDb = openAddPlanReadOnlyDb(resolvedDbPath);
    initialVersion = readAddPlanLiveStateInSnapshot(roDb).state.appVersion;
  } catch {
    throw new AddPlanApplyError('live-db-unreadable', 'Cannot read target 9Router database.');
  } finally {
    roDb?.close();
  }

  if (!isSupportedVersion(initialVersion)) {
    throw new AddPlanApplyError(
      'apply-runtime-version-unsupported',
      `9Router runtime "${initialVersion ?? '<unreadable>'}" is not supported for add-plan apply.`
    );
  }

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

  const blockers: AddPlanBlocker[] = [
    ...preview.blockers,
    ...preview.providerActivations.flatMap((a) => a.blockers),
    ...preview.comboInsertions.flatMap((c) => c.blockers),
  ];
  if (preview.status !== 'ready' || blockers.length > 0) {
    throw new AddPlanApplyError(
      'add-plan-preview-blocked',
      `Add-plan preview blocked (${blockers.map((b) => b.code).join(', ') || 'rejected'}).`,
      { blockers }
    );
  }
  if (!verifiedPlan.providerActivations.length && !verifiedPlan.comboInsertions.length) {
    throw new AddPlanApplyError('add-plan-empty', 'Add-plan has no activations or insertions.');
  }

  const targets =
    verifiedPlan.comboInsertions.length > 0
      ? [...new Set(verifiedPlan.comboInsertions.map((c) => `router:9router/${c.combo.trim()}`))]
      : ['router:9router/customModels'];
  const stateDir = resolveControlStateDir(options.audit?.stateDir ?? options.stateDir);

  if (options.audit !== undefined) {
    const checked = requireWriteAuditContext(options.audit, 'applyAddPlanToNineRouterDb');
    if (checked.planHash.toLowerCase() !== verifiedPlan.planHash) {
      throw new AddPlanValidationError('add-plan-hash-mismatch', 'Audit planHash mismatch.');
    }
  } else if (options.approvalToken === undefined) {
    if (options.sandboxRehearsal === true) {
      assertAllPathsStrictlyInTmpDir(stateDir, [resolvedDbPath]);
    } else if (process.stdin.isTTY !== true || process.stdout.isTTY !== true) {
      throw new ConsentValidationError(
        'APPROVAL_TOKEN_REQUIRED',
        'APPROVAL_TOKEN_REQUIRED: interactive TTY ApprovalToken or WriteAuditContext required.'
      );
    }
  }

  const preSnap = captureSnap(resolvedDbPath);
  const newKv = new Map<string, string>();
  for (const act of verifiedPlan.providerActivations) {
    newKv.set(
      `${act.provider}|${act.model}|${act.type}`,
      JSON.stringify({ providerAlias: act.provider, id: act.model, type: act.type, name: act.model })
    );
  }
  const grouped = new Map<string, AddPlanComboInsertion[]>();
  for (const ins of verifiedPlan.comboInsertions) {
    const arr = grouped.get(ins.combo) ?? [];
    arr.push(ins);
    grouped.set(ins.combo, arr);
  }
  const expectedCombos = new Map<string, readonly string[]>();
  for (const cp of preview.comboInsertions) {
    if (!expectedCombos.has(cp.combo)) expectedCombos.set(cp.combo, [...cp.resultingModels]);
  }

  let backup: RouterBackup;
  try {
    backup = (options.backupFn ?? backupSqliteDbAtPath)(resolvedDbPath, resolvedBackupsDir, '9router', {
      stateDir,
      pruneBackups: false,
    });
  } catch (e) {
    throw new AddPlanApplyError('add-plan-backup-failed', e instanceof Error ? e.message : String(e));
  }
  if (!backup || backup.integrity !== 'ok' || backup.bytes <= 0 || !fs.existsSync(backup.path)) {
    throw new AddPlanApplyError('add-plan-backup-failed', 'SQLite backup failed integrity check.');
  }

  const primaryAudit: WriteAuditContext =
    options.audit !== undefined
      ? {
          ...options.audit,
          backupPath: options.audit.backupPath ?? backup.path,
          snapshotOrBackupRef: options.audit.snapshotOrBackupRef ?? backup.path,
          preDigest: options.audit.preDigest ?? preSnap.nonTargetHash,
          targets,
        }
      : {
          operation: 'add-plan',
          planHash: verifiedPlan.planHash,
          source: 'routersync-cli',
          build: cliBuildIdentifier(),
          stateDir,
          approvalToken:
            options.approvalToken ??
            (options.sandboxRehearsal === true
              ? issueSandboxTestApprovalToken({
                  stateDir,
                  targetPaths: [resolvedDbPath],
                  planHash: verifiedPlan.planHash,
                  targets,
                }).token
              : issueInteractiveApprovalToken({
                  stateDir,
                  targetPaths: [resolvedDbPath],
                  planHash: verifiedPlan.planHash,
                  targets,
                }).token),
          appliedAtLevel: 'propose',
          backupPath: backup.path,
          snapshotOrBackupRef: backup.path,
          preDigest: preSnap.nonTargetHash,
          targets,
        };

  options.beforeTxHook?.(resolvedDbPath);
  let postCheck: ReturnType<typeof verifyAfterWrite> | undefined;

  const writeRes = executeGuardedRouterWriteSync({
    fnName: 'applyAddPlanToNineRouterDb(9router)',
    dbPath: resolvedDbPath,
    audit: primaryAudit,
    targets,
    mutate: (db, appliedAt) =>
      db.transaction(() => {
        const vr = db.prepare("SELECT value FROM _meta WHERE key = 'appVersion'").get() as
          | { value?: unknown }
          | undefined;
        const txVer = typeof vr?.value === 'string' ? vr.value.trim() : undefined;
        if (!isSupportedVersion(txVer)) {
          throw new AddPlanApplyError('apply-runtime-version-unsupported', 'Unsupported runtime in tx.');
        }

        const insertedCustomModelKeys: string[] = [];
        for (const [customKey, payload] of newKv) {
          if (!db.prepare("SELECT 1 FROM kv WHERE scope = 'customModels' AND key = ?").get(customKey)) {
            db.prepare("INSERT INTO kv (scope, key, value) VALUES ('customModels', ?, ?)").run(
              customKey,
              payload
            );
            insertedCustomModelKeys.push(customKey);
          }
        }

        const updatedCombos: Array<{ combo: string; modelsBefore: string[]; modelsAfter: string[] }> = [];
        for (const [comboName, insertions] of grouped) {
          const preC = preSnap.combos.get(comboName);
          const row = db
            .prepare('SELECT id, models FROM combos WHERE name = ?')
            .get(comboName) as Record<string, unknown> | undefined;
          if (!preC || !row || String(row['id'] ?? '') !== preC.id) {
            throw new AddPlanApplyError('COMBO_CONTENT_DRIFT_TOCTOU', `Combo "${comboName}" missing.`);
          }
          const rawModels = String(row['models'] ?? '[]');
          const inTxHash = computeComboContentHash({ router: '9router', name: comboName, models: rawModels });
          if (inTxHash !== preC.preHash) {
            throw new AddPlanApplyError('COMBO_CONTENT_DRIFT_TOCTOU', `Combo "${comboName}" drifted.`);
          }
          const modelsBefore = (JSON.parse(rawModels) as string[]).map((m) => m.trim()).filter(Boolean);
          const modelsAfter = [...modelsBefore];
          for (const ins of [...insertions].sort((a, b) => a.position - b.position)) {
            if (ins.position < 0 || ins.position > modelsAfter.length) {
              throw new AddPlanApplyError('COMBO_CONTENT_DRIFT_TOCTOU', 'Position out of bounds.');
            }
            modelsAfter.splice(ins.position, 0, ins.model);
          }
          db.prepare('UPDATE combos SET models = ?, updatedAt = ? WHERE id = ? AND name = ?').run(
            JSON.stringify(modelsAfter),
            appliedAt,
            preC.id,
            comboName
          );
          updatedCombos.push({ combo: comboName, modelsBefore, modelsAfter });
        }
        return { insertedCustomModelKeys, updatedCombos };
      }),
    verifyAfterClose: () => {
      options.afterWriteBeforeVerifyHook?.(resolvedDbPath);
      postCheck = verifyAfterWrite(resolvedDbPath, preSnap, newKv, expectedCombos);
      return {
        success: postCheck.ok,
        readBackVerified: postCheck.ok,
        readBackLevel: postCheck.ok ? 'db-real' : 'db-only',
        ...(postCheck.postDigest ? { postDigest: postCheck.postDigest } : {}),
      };
    },
  });

  if (!postCheck?.ok) {
    const rolledBack = await compensateRouterWriteAfterFailure({
      primaryAudit,
      targets,
      dbPath: resolvedDbPath,
      receiptIds: writeRes.receiptIds,
      readBackLevel: 'db-real',
      performRollback: async (rbAudit) =>
        restoreFromBackup(resolvedDbPath, backup.path, rbAudit, targets, preSnap),
    });
    throw new AddPlanApplyError(
      'add-plan-readback-failed',
      `Post-write read-back failed (${postCheck?.reason ?? 'mismatch'}).`,
      { rolledBack }
    );
  }

  const firstReceipt = readApplyHistory(stateDir).receipts.find((r) =>
    writeRes.receiptIds.includes(r.receiptId)
  );
  return {
    status: 'applied',
    router: '9router',
    runtimeVersion: initialVersion,
    planHash: verifiedPlan.planHash,
    backupPath: backup.path,
    backupIntegrity: 'ok',
    insertedCustomModelKeys: writeRes.mutationResult.insertedCustomModelKeys,
    updatedCombos: writeRes.mutationResult.updatedCombos,
    nonTargetTablesHashBefore: preSnap.nonTargetHash,
    nonTargetTablesHashAfter: postCheck.nonTargetHash,
    readBackVerified: true,
    appliedAtLevel: firstReceipt?.appliedAtLevel ?? primaryAudit.appliedAtLevel ?? 'propose',
    receiptIds: writeRes.receiptIds,
  };
}
