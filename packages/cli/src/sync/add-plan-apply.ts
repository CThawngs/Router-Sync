/**
 * packages/cli/src/sync/add-plan-apply.ts
 *
 * Guarded library apply layer for 9Router `add-plan` v1 (C159 PR-A).
 * Not wired to any CLI `--apply` flag or scheduled `tick` path in this PR.
 */

import { sanitizeUntrustedString } from '@routersync/core';
import type {
  AddPlanAvailableModels,
  AddPlanBlocker,
  ValidatedAddPlan,
} from './add-plan.js';
import type {
  backupSqliteDbAtPath,
  WriteAuditContext,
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

export async function applyAddPlanToNineRouterDb(
  _options: ApplyAddPlanOptions
): Promise<ApplyAddPlanResult> {
  throw new Error('RED_STUB_UNIMPLEMENTED');
}
