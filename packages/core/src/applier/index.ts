/**
 * packages/core/src/applier/index.ts
 * 
 * Safe Write Protocol implementation for applying combo plans to routers.
 * Protocol: Dry-run -> Snapshot -> Write -> Read-back Verification -> Automatic Rollback.
 */

import { normalizeReadBackLevel } from '@routersync/adapter-sdk';
import type { RouterAdapter, ApplyResult, Plan, Snapshot, WriteAuditContext } from '@routersync/adapter-sdk';
import { completeApplyReceipt } from '../consent/apply-history.js';
import {
  INTERNAL_AUTO_ROLLBACK_SYMBOL,
  mintInternalEmergencyRollbackAudit,
  requireWriteAuditContext,
} from '../consent/write-gate.js';

export interface ApplySafeOptions {
  dryRun?: boolean;
  approvalToken?: string;
  expectedToken?: string;
  audit?: WriteAuditContext | undefined;
}

export interface MultiRouterTarget {
  adapter: RouterAdapter;
  plan: Plan;
  audit?: WriteAuditContext | undefined;
}

export interface MultiRouterApplyResult {
  mode: 'dry-run' | 'live-write';
  status: 'SUCCESS' | 'PARTIAL' | 'FAILED';
  results: ApplyResult[];
  timestamp: string;
}

/**
 * Applies plans to multiple independent routers in parallel with Promise.allSettled (AT-4).
 * A failure on one router never cancels or rolls back the other router.
 */
export async function applyMultiRouterSafe(
  targets: MultiRouterTarget[],
  options: ApplySafeOptions = { dryRun: true }
): Promise<MultiRouterApplyResult> {
  const timestamp = new Date().toISOString();
  const dryRun = options.dryRun ?? true;

  const settled = await Promise.allSettled(
    targets.map((t) =>
      executeSingleApply(t.adapter, t.plan, {
        ...options,
        ...(t.audit ? { audit: t.audit } : {}),
      })
    )
  );

  const results: ApplyResult[] = settled.map((s, idx) => {
    if (s.status === 'fulfilled') {
      return s.value;
    }
    const target = targets[idx]?.adapter.name ?? 'unknown';
    const planId = targets[idx]?.plan.id ?? '';
    return {
      success: false,
      target,
      appliedAt: timestamp,
      planId,
      readBackVerified: false,
      staleDetected: false,
      error: s.reason instanceof Error ? s.reason.message : String(s.reason),
    };
  });

  const successCount = results.filter((r) => r.success).length;
  let status: MultiRouterApplyResult['status'] = 'SUCCESS';
  if (results.length > 0) {
    if (successCount === 0) {
      status = 'FAILED';
    } else if (successCount < results.length) {
      status = 'PARTIAL';
    }
  }

  return {
    mode: dryRun ? 'dry-run' : 'live-write',
    status,
    results,
    timestamp,
  };
}

/**
 * Executes a Plan against a router adapter (or array of targets) following the Safe Write Protocol.
 */
export async function applyPlanSafe(
  adapter: RouterAdapter,
  plan: Plan,
  options?: ApplySafeOptions
): Promise<ApplyResult>;
export async function applyPlanSafe(
  targets: MultiRouterTarget[],
  options?: ApplySafeOptions
): Promise<MultiRouterApplyResult>;
export async function applyPlanSafe(
  adapterOrTargets: RouterAdapter | MultiRouterTarget[],
  planOrOptions?: Plan | ApplySafeOptions,
  options?: ApplySafeOptions
): Promise<ApplyResult | MultiRouterApplyResult> {
  if (Array.isArray(adapterOrTargets)) {
    return applyMultiRouterSafe(adapterOrTargets, planOrOptions as ApplySafeOptions);
  }
  return executeSingleApply(adapterOrTargets, planOrOptions as Plan, options);
}

async function executeSingleApply(
  adapter: RouterAdapter,
  plan: Plan,
  options: ApplySafeOptions = { dryRun: true }
): Promise<ApplyResult> {
  const appliedAt = new Date().toISOString();
  const dryRun = options.dryRun ?? true;

  // 1. Dry-run by default
  if (dryRun) {
    return {
      success: true,
      target: adapter.name,
      appliedAt,
      planId: plan.id,
      readBackVerified: true,
      staleDetected: false,
      canonicalReadBackLevel: 'db-only',
    };
  }

  // Enforce human approval token check if expected
  if (options.expectedToken) {
    if (!options.approvalToken || options.approvalToken !== options.expectedToken) {
      return {
        success: false,
        target: adapter.name,
        appliedAt,
        planId: plan.id,
        readBackVerified: false,
        staleDetected: false,
        error: 'Missing or invalid human approval token (Rule §28.1 / R11)',
      };
    }
  }

  // 2. Check for empty plan (No-op)
  if (plan.additions.length === 0 && plan.modifications.length === 0 && plan.deletions.length === 0) {
    return {
      success: true,
      target: adapter.name,
      appliedAt,
      planId: plan.id,
      readBackVerified: true,
      staleDetected: false,
    };
  }

  // 3. Validate WriteAuditContext BEFORE snapshot/write so missing audit fails closed immediately
  const verifiedAudit = requireWriteAuditContext(options.audit, 'applyPlanSafe');

  // 4. Pre-apply Snapshot
  const snapshot = await adapter.createSnapshot();
  const touchedComboIds = [
    ...plan.additions.map((a) => a.id),
    ...plan.modifications.map((m) => m.id),
    ...plan.deletions,
  ];
  snapshot.metadata = {
    ...snapshot.metadata,
    touchedComboIds,
  };

  const routerKey =
    verifiedAudit.routerTargetId ??
    (plan.target && plan.target !== 'default' ? plan.target : adapter.name);
  const emergencyTargets =
    verifiedAudit.targets && verifiedAudit.targets.length > 0
      ? verifiedAudit.targets
      : [`router:${routerKey}`];
  const emergencyPaths = snapshot.backupFilePath ? [snapshot.backupFilePath] : [];

  const runEmergencyRollback = async (receiptIds: readonly string[] | undefined): Promise<boolean> => {
    let rbOk = false;
    try {
      if (emergencyPaths.length > 0) {
        const rbAudit = mintInternalEmergencyRollbackAudit(
          INTERNAL_AUTO_ROLLBACK_SYMBOL,
          verifiedAudit,
          emergencyTargets,
          emergencyPaths
        );
        rbOk = await adapter.rollback(snapshot, rbAudit);
      } else {
        const rbAudit = mintInternalEmergencyRollbackAudit(
          INTERNAL_AUTO_ROLLBACK_SYMBOL,
          verifiedAudit,
          emergencyTargets,
          [verifiedAudit.stateDir]
        );
        rbOk = await adapter.rollback(snapshot, rbAudit);
      }
    } catch {
      rbOk = false;
    }
    if (receiptIds && receiptIds.length > 0) {
      for (const rId of receiptIds) {
        try {
          completeApplyReceipt(verifiedAudit.stateDir, rId, {
            success: false,
            readBackVerified: false,
            rolledBack: rbOk,
            removedModels: [],
          });
        } catch {
          // ignore ledger update error during emergency rollback
        }
      }
    }
    return rbOk;
  };

  // 5. Execute Write (unconditional rollback on ANY write failure — C45-WP4 M5)
  const writeResult = await adapter.applyPlan(plan, verifiedAudit);
  if (!writeResult.success) {
    const rollbackExecuted = await runEmergencyRollback(writeResult.receiptIds);
    return {
      success: false,
      target: adapter.name,
      appliedAt,
      planId: plan.id,
      readBackVerified: writeResult.readBackVerified ?? false,
      staleDetected: writeResult.staleDetected ?? false,
      rollbackExecuted,
      readBackLevel: writeResult.readBackLevel,
      canonicalReadBackLevel:
        writeResult.canonicalReadBackLevel ?? normalizeReadBackLevel(writeResult.readBackLevel),
      degradedReason: writeResult.degradedReason,
      error: writeResult.error ?? 'Adapter write failed',
      receiptIds: writeResult.receiptIds,
    };
  }

  // 5. Read-back verification
  const readBackCombos = await adapter.readCombos();
  const readBackMap = new Map(readBackCombos.map((c) => [c.id, c]));

  let verified = true;
  let mismatchReason = '';

  // Verify additions
  for (const added of plan.additions) {
    const found = readBackMap.get(added.id);
    if (!found) {
      verified = false;
      mismatchReason = `Added combo '${added.id}' not found in read-back`;
      break;
    }
    const modelsMatch =
      found.models.length === added.models.length &&
      found.models.every((m, idx) => m === added.models[idx]);
    if (!modelsMatch) {
      verified = false;
      mismatchReason = `Added combo '${added.id}' models mismatch in read-back`;
      break;
    }
  }

  // Verify modifications
  if (verified) {
    for (const mod of plan.modifications) {
      const found = readBackMap.get(mod.id);
      if (!found) {
        verified = false;
        mismatchReason = `Modified combo '${mod.id}' not found in read-back`;
        break;
      }
      const modelsMatch =
        found.models.length === mod.models.length &&
        found.models.every((m, idx) => m === mod.models[idx]);
      if (!modelsMatch) {
        verified = false;
        mismatchReason = `Modified combo '${mod.id}' models mismatch in read-back`;
        break;
      }
    }
  }

  // Verify deletions
  if (verified) {
    for (const delId of plan.deletions) {
      if (readBackMap.has(delId)) {
        verified = false;
        mismatchReason = `Deleted combo '${delId}' still exists in read-back`;
        break;
      }
    }
  }

  // 6. Handle verification failure (STALE detection & automatic rollback)
  if (!verified) {
    const rollbackSuccess = await runEmergencyRollback(writeResult.receiptIds);
    return {
      success: false,
      target: adapter.name,
      appliedAt,
      planId: plan.id,
      readBackVerified: false,
      staleDetected: true,
      rollbackExecuted: rollbackSuccess,
      error: `Read-back verification failed (STALE cache detected): ${mismatchReason}`,
      receiptIds: writeResult.receiptIds,
    };
  }

  return {
    success: true,
    target: adapter.name,
    appliedAt,
    planId: plan.id,
    readBackVerified: true,
    staleDetected: false,
    readBackLevel: writeResult.readBackLevel,
    canonicalReadBackLevel:
      writeResult.canonicalReadBackLevel ?? normalizeReadBackLevel(writeResult.readBackLevel),
    degradedReason: writeResult.degradedReason,
    receiptIds: writeResult.receiptIds,
  };
}

/**
 * Centralized router snapshot rollback helper so callers outside @routersync/core
 * delegate rollback through the core applier boundary.
 */
export async function rollbackRouterSnapshot(
  adapter: RouterAdapter,
  snapshot: Snapshot,
  audit: WriteAuditContext
): Promise<boolean> {
  try {
    return await adapter.rollback(snapshot, audit);
  } catch {
    return false;
  }
}

/**
 * Test-only read-back fault wrapper used strictly when VITEST === 'true'.
 */
export function withEmptyReadBackAdapter(adapter: RouterAdapter): RouterAdapter {
  return {
    name: adapter.name,
    tier: adapter.tier,
    checkHealth: () => adapter.checkHealth(),
    readCombos: async () => [],
    readCatalog: () => adapter.readCatalog(),
    createSnapshot: () => adapter.createSnapshot(),
    applyPlan: (p, a) => adapter.applyPlan(p, a),
    rollback: (s, a) => adapter.rollback(s, a),
  };
}
