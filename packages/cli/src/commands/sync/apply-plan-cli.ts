/**
 * packages/cli/src/commands/sync/apply-plan-cli.ts
 *
 * Interactive single-path CLI handler for `routersync apply-plan` (`PR-A`).
 *
 * Security & Safety Guarantees:
 *  1. Strict `process.stdin.isTTY === true && process.stdout.isTTY === true` gate
 *     before reading files or config when `--apply` is requested (`PRA-M07`).
 *  2. Zero environment-variable bypasses (`CI`, `ROUTERSYNC_CONFIRM`, `ROUTERSYNC_TEST_*`,
 *     `ROUTERSYNC_ALLOW_LIVE_*`, `ROUTERSYNC_LIVE_WRITE_TOKEN` are never consulted — `PRA-M08`).
 *  3. Global WAL-safe `mode=ro` pre-flight across all routers before prompting,
 *     minting tokens, or creating backups (`T2c`, `T3d`).
 *  4. `R5` exact integer gate (`> 60` total removals or `> 25%` per-combo shrink)
 *     enforced before `"chay"` (`exitCode = 2`, `0` writes on mismatch — `T6f`, `T-NONCHAT-1`, `T-LOWCTX-1`, `PRA-M10..M12`, `PRA-M17`).
 *  5. Single write path exclusively via `WriteAuditContext` + path-bound `ApprovalToken`
 *     + `applyStepRemovals` + ordered post-write read-back + automatic backup compensation.
 *  6. All output lines and thrown error messages pass through `sanitizeUntrustedString` (`T5`, `PRA-M13`).
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import * as readline from 'node:readline';
import {
  clearConfiguredRouterDbPaths,
  compensateRouterWriteAfterFailure,
  ConsentValidationError,
  locateRouterDb,
  resolveControlStateDir,
  sanitizeUntrustedString,
} from '@routersync/core';
import { clearInstalledRouterDbPaths, loadConfigFile } from '../../config/loader.js';
import {
  HOT_TABLES,
  applyStepRemovals,
  assertWriteTargetMatchesPlan,
  backupSqliteDbAtPath,
  backupsDirectory,
  cliBuildIdentifier,
  detectDynamicNoisyTables,
  diffFenceTables,
  grantLiveWriteToken,
  mintCliHumanConfirmedToken,
  restoreCombosFromBackup,
  tableFenceAtPath,
  tableFenceDetail,
  verifyOrderedStepsReadBack,
  type ComboChange,
  type RouterName,
  type WriteAuditContext,
} from '../../sync/write.js';
import {
  buildStaticPlanPreviewJson,
  formatStaticPlanPreviewTables,
  requiresBigRemovalIntegerConfirmation,
  StaticPlanValidationError,
  validateAndVerifyStaticPlan,
  verifyStaticPlanAgainstLiveDbs,
} from '../../sync/static-plan.js';
import {
  confirmWordMatches,
  recordLastAppliedFromRouters,
  writeLastSync,
  type LastSyncRecord,
} from './sync-state.js';

export interface ApplyPlanCommandOptions {
  filePath: string;
  expectedPlanHash: string;
  apply?: boolean | undefined;
  configPath?: string | undefined;
  stateDir?: string | undefined;
  json?: boolean | undefined;
  promptLine?: ((prompt: string) => Promise<string>) | undefined;
  beforeRouterWriteHook?: ((router: '9router' | 'omniroute', dbPath: string) => void) | undefined;
  afterRouterWriteBeforeVerifyHook?:
    | ((router: '9router' | 'omniroute', dbPath: string) => void)
    | undefined;
  backgroundSampleMs?: number | undefined;
}

const PRE_WRITE_BACKGROUND_SAMPLE_MS = 2000;

function waitBackgroundSampleWindow(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function logSanitized(line: string): void {
  const safe = line
    .split('\n')
    .map((part) => sanitizeUntrustedString(part, 4096))
    .join('\n');
  console.log(safe);
}

function readLineFromInteractiveTty(promptText: string): Promise<string> {
  if (process.stdin.isTTY !== true || process.stdout.isTTY !== true) {
    throw new Error(
      'Write Execution Blocked: `apply-plan --apply` requires an interactive TTY terminal (stdin.isTTY === true && stdout.isTTY === true).'
    );
  }
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => {
    rl.question(promptText, (answer) => {
      rl.close();
      resolve(answer);
    });
  });
}

async function promptHumanInteractive(
  promptText: string,
  injectedPrompt?: ((prompt: string) => Promise<string>) | undefined
): Promise<string> {
  if (process.stdin.isTTY !== true || process.stdout.isTTY !== true) {
    throw new Error(
      'Write Execution Blocked: `apply-plan --apply` requires an interactive TTY terminal (stdin.isTTY === true && stdout.isTTY === true).'
    );
  }
  const safePrompt = sanitizeUntrustedString(promptText, 500);
  if (injectedPrompt) {
    return injectedPrompt(safePrompt);
  }
  return readLineFromInteractiveTty(`${safePrompt} `);
}

interface CompletedRouterWrite {
  router: RouterName;
  dbPath: string;
  backupPath: string;
  primaryAudit: WriteAuditContext;
  targets: string[];
  receiptIds: string[];
}

async function rollbackCompletedRouters(
  routersToRevert: readonly CompletedRouterWrite[]
): Promise<boolean> {
  let allRestored = true;
  for (const toRevert of routersToRevert) {
    const ok = await compensateRouterWriteAfterFailure({
      primaryAudit: toRevert.primaryAudit,
      targets: toRevert.targets,
      dbPath: toRevert.dbPath,
      receiptIds: toRevert.receiptIds,
      readBackLevel: 'db-real',
      performRollback: async (rbAudit) => {
        const rbOutcome = restoreCombosFromBackup(
          toRevert.router,
          toRevert.backupPath,
          rbAudit
        );
        return rbOutcome.errors.length === 0;
      },
    });
    if (!ok) {
      allRestored = false;
    }
  }
  return allRestored;
}

export async function runApplyPlanCommand(options: ApplyPlanCommandOptions): Promise<void> {
  try {
    // 1. Strict Interactive TTY Gate FIRST on `--apply` (before reading files or config)
    if (options.apply === true) {
      if (process.stdin.isTTY !== true || process.stdout.isTTY !== true) {
        const refusal =
          'Write Execution Blocked: `apply-plan --apply` requires an interactive TTY terminal (process.stdin.isTTY === true && process.stdout.isTTY === true). Non-interactive callers and environment variables cannot bypass human confirmation.';
        if (options.json) {
          console.log(JSON.stringify({ ok: false, error: sanitizeUntrustedString(refusal, 1000) }));
        }
        process.exitCode = 1;
        throw new Error(refusal);
      }
    }

    // 2. Deterministic Router DB Path Resolution
    if (options.configPath && options.configPath.trim().length > 0) {
      loadConfigFile(options.configPath);
    } else if (!process.env['ROUTERSYNC_CONFIG']) {
      clearInstalledRouterDbPaths();
      clearConfiguredRouterDbPaths();
    }

    // 3. Read & cryptographically validate static plan JSON + planHash
    if (typeof options.filePath !== 'string' || options.filePath.trim().length === 0) {
      throw new StaticPlanValidationError('STATIC_PLAN_SCHEMA_INVALID', '--file path is required.');
    }
    const resolvedPlanFile = path.resolve(options.filePath.trim());
    if (!fs.existsSync(resolvedPlanFile)) {
      throw new StaticPlanValidationError(
        'STATIC_PLAN_SCHEMA_INVALID',
        'Static plan JSON file does not exist.'
      );
    }
    const rawJsonText = fs.readFileSync(resolvedPlanFile, 'utf8');
    const validatedPlan = validateAndVerifyStaticPlan(rawJsonText, options.expectedPlanHash);

    // 4. Global WAL-safe mode=ro pre-flight across ALL routers before prompting or backing up
    const preflightDbPaths = verifyStaticPlanAgainstLiveDbs(validatedPlan);

    // 5. Render preview summary (`PU | PAID | ABS | DUP | EOL-410 | NON-CHAT | LOW-CTX`)
    if (!options.apply) {
      if (options.json) {
        const jsonPayload = buildStaticPlanPreviewJson(validatedPlan, 'preview');
        console.log(JSON.stringify(jsonPayload, null, 2));
      } else {
        logSanitized(formatStaticPlanPreviewTables(validatedPlan));
        logSanitized('APPLY-PLAN-PREVIEW (read-only: 0 writes, 0 backups). Pass --apply on an interactive TTY to execute.');
      }
      return;
    }

    logSanitized(formatStaticPlanPreviewTables(validatedPlan));

    if (validatedPlan.totalRemovals === 0) {
      logSanitized('APPLY-PLAN-NOOP totalRemovals=0');
      return;
    }

    // 6. R5 Exact Integer Gate (`> 60` total removals or `> 25%` per-combo shrink)
    if (requiresBigRemovalIntegerConfirmation(validatedPlan)) {
      const expectedIntStr = String(validatedPlan.totalRemovals);
      logSanitized(
        `APPLY-PLAN-BIG-REMOVAL exact integer confirmation required: ${expectedIntStr}`
      );
      const typedCount = await promptHumanInteractive(
        `Type exact removal step count (${expectedIntStr}) to continue:`,
        options.promptLine
      );
      const trimmedCount = typedCount.trim();
      if (!/^\d+$/.test(trimmedCount) || trimmedCount !== expectedIntStr) {
        logSanitized('APPLY-PLAN-REFUSED step=big-removal-count');
        process.exitCode = 2;
        return;
      }
    }

    // 7. Human `"chay"` / `"chạy"` Confirmation
    const typedConfirm = await promptHumanInteractive(
      'Type "chay" to create backups and apply this static plan:',
      options.promptLine
    );
    if (!confirmWordMatches(typedConfirm, 'chay')) {
      logSanitized('APPLY-PLAN-REFUSED step=pre-apply');
      process.exitCode = 2;
      return;
    }

    // 8. Backup -> Fence -> Path-Bound ApprovalToken -> applyStepRemovals -> Ordered Read-Back
    grantLiveWriteToken();
    const controlStateDir = resolveControlStateDir(options.stateDir);
    const affectedRouters = [...new Set(validatedPlan.combos.map((c) => c.router))];
    const syncRecord: LastSyncRecord = {
      at: new Date().toISOString(),
      planHash: validatedPlan.planHash,
      routers: {},
    };
    const completedRouters: CompletedRouterWrite[] = [];
    let crossRouterCompensated = false;

    const routersToWrite = affectedRouters.filter((router) =>
      validatedPlan.combos.some((c) => c.router === router && c.removals.length > 0)
    );
    for (const router of routersToWrite) {
      assertWriteTargetMatchesPlan(router, preflightDbPaths[router]);
    }

    const bgSnapBeforeByRouter = new Map<
      RouterName,
      Array<{ table: string; count: number; hash: string }>
    >();
    for (const router of routersToWrite) {
      bgSnapBeforeByRouter.set(router, tableFenceDetail(router, HOT_TABLES));
    }
    if (routersToWrite.length > 0) {
      await waitBackgroundSampleWindow(options.backgroundSampleMs ?? PRE_WRITE_BACKGROUND_SAMPLE_MS);
    }
    const dynamicNoisyByRouter = new Map<RouterName, Set<string>>();
    for (const router of routersToWrite) {
      const snapBefore = bgSnapBeforeByRouter.get(router) ?? [];
      const snapAfter = tableFenceDetail(router, HOT_TABLES);
      dynamicNoisyByRouter.set(router, detectDynamicNoisyTables(snapBefore, snapAfter));
    }

    try {
      for (const router of affectedRouters) {
        const combosForRouter = validatedPlan.combos.filter(
          (c) => c.router === router && c.removals.length > 0
        );
        if (combosForRouter.length === 0) continue;

        const plannedDbPath = preflightDbPaths[router];
        assertWriteTargetMatchesPlan(router, plannedDbPath);
        const dbPath = path.resolve(locateRouterDb(router));

        const backup = backupSqliteDbAtPath(dbPath, backupsDirectory(), router, {
          stateDir: controlStateDir,
          pruneBackups: false,
        });
        if (backup.integrity !== 'ok' || backup.bytes <= 0) {
          throw new Error(
            `APPLY_PLAN_BACKUP_FAILED: router=${router} integrity=${backup.integrity} bytes=${backup.bytes}`
          );
        }

        const dynamicNoisy = dynamicNoisyByRouter.get(router) ?? new Set<string>();
        const effectiveHotTables = new Set<string>([...HOT_TABLES, ...dynamicNoisy]);
        const fenceBefore = tableFenceAtPath(dbPath, effectiveHotTables);
        const fenceDetailBefore = tableFenceDetail(router, effectiveHotTables);
        const changes: ComboChange[] = combosForRouter.map((c) => ({
          id: c.comboId,
          name: c.comboName,
          remove: c.removals.map((r) => r.modelId),
          removeIndices: c.removals.map((r) => r.indexBefore),
          expectedPreComboSha256: c.preComboSha256,
          expectedPostComboSha256: c.postComboSha256,
          expectedStepsAfter: c.stepsAfter,
        }));
        const targets = changes.map((c) => `router:${router}/${c.name}`);

        const approvalToken = mintCliHumanConfirmedToken({
          stateDir: controlStateDir,
          targetPaths: [dbPath],
          planHash: validatedPlan.planHash,
          targets,
          verifiedOrigin: true,
        });

        const primaryAudit: WriteAuditContext = {
          operation: 'apply-plan',
          planHash: validatedPlan.planHash,
          source: 'routersync-cli',
          build: cliBuildIdentifier(),
          stateDir: controlStateDir,
          approvalToken,
          backupPath: backup.path,
          snapshotOrBackupRef: backup.path,
          fenceBeforeDigest: fenceBefore.digest,
          targets,
        };

        options.beforeRouterWriteHook?.(router, dbPath);

        const outcome = applyStepRemovals(router, changes, primaryAudit);

        options.afterRouterWriteBeforeVerifyHook?.(router, dbPath);

        const fenceDetailAfter = tableFenceDetail(router, effectiveHotTables);
        const fenceDiff = diffFenceTables(
          fenceDetailBefore,
          fenceDetailAfter,
          new Set(['combos']),
          effectiveHotTables
        );
        const orderedOk =
          outcome.errors.length === 0 && verifyOrderedStepsReadBack(router, changes, dbPath);

        const currentCompleted: CompletedRouterWrite = {
          router,
          dbPath,
          backupPath: backup.path,
          primaryAudit,
          targets,
          receiptIds: outcome.receiptIds ?? [],
        };

        if (fenceDiff.verdict !== 'PASS' || fenceDiff.unexpectedDiff !== 0 || !orderedOk) {
          crossRouterCompensated = true;
          const rollbackOk = await rollbackCompletedRouters([
            currentCompleted,
            ...[...completedRouters].reverse(),
          ]);
          throw new Error(
            `APPLY_PLAN_READ_BACK_FAILED: post-write ordered read-back or tableFence check failed on router=${router} (verdict=${fenceDiff.verdict}, orderedOk=${orderedOk}, rollbackOk=${rollbackOk}); automatic rollback executed.`
          );
        }

        completedRouters.push(currentCompleted);
        syncRecord.routers[router] = {
          backup: backup.path,
          changed: outcome.written.map((w) => w.name),
        };
      }
    } catch (routerErr) {
      if (!crossRouterCompensated && completedRouters.length > 0) {
        await rollbackCompletedRouters([...completedRouters].reverse());
      }
      throw routerErr;
    }

    if (completedRouters.length > 0) {
      writeLastSync(syncRecord);
      recordLastAppliedFromRouters(completedRouters.map((r) => r.router));
    }

    if (options.json) {
      const summaryJson = buildStaticPlanPreviewJson(validatedPlan, 'apply');
      console.log(JSON.stringify(summaryJson, null, 2));
    } else {
      logSanitized(
        `APPLY-PLAN-APPLIED planHash=${validatedPlan.planHash} removed=${validatedPlan.totalRemovals}`
      );
    }
  } catch (err) {
    if (process.exitCode === undefined || process.exitCode === 0) {
      process.exitCode = 1;
    }
    if (err instanceof StaticPlanValidationError || err instanceof ConsentValidationError) {
      const cleanMessage = sanitizeUntrustedString(err.message, 2000);
      if (cleanMessage !== err.message) {
        err.message = cleanMessage;
      }
      if (err.stack) {
        err.stack = sanitizeUntrustedString(err.stack, 4000);
      }
      throw err;
    }
    const rawMsg = err instanceof Error ? err.message : String(err);
    const wrapped = new Error(sanitizeUntrustedString(rawMsg, 2000));
    if (wrapped.stack) {
      wrapped.stack = sanitizeUntrustedString(wrapped.stack, 4000);
    }
    throw wrapped;
  }
}
