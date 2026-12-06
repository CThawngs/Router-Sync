/**
 * packages/cli/src/sync/static-plan.ts
 *
 * Compile-only Red-First stubs for PR-A (`routersync apply-plan`).
 */

import type { SqliteDriver } from '@routersync/core';

export const STATIC_PLAN_REASONS = ['PU', 'PAID', 'ABS', 'DUP', 'EOL-410'] as const;
export type StaticPlanReason = (typeof STATIC_PLAN_REASONS)[number];

export type StaticPlanErrorCode =
  | 'INVALID_PLAN_HASH'
  | 'PLAN_HASH_MISMATCH'
  | 'STATIC_PLAN_SCHEMA_INVALID'
  | 'EOL_410_EVIDENCE_INVALID'
  | 'MIN_STEPS_VIOLATION'
  | 'EXCLUDED_TEST_COMBO'
  | 'IMMUTABLE_URI_FORBIDDEN'
  | 'MISSING_TARGET_STEP'
  | 'STEP_MISMATCH_AT_INDEX'
  | 'COMBO_ID_MISMATCH'
  | 'COMBO_CONTENT_DRIFT'
  | 'COMBO_CONTENT_DRIFT_TOCTOU';

export class StaticPlanValidationError extends Error {
  readonly code: StaticPlanErrorCode;
  constructor(code: StaticPlanErrorCode, message: string) {
    super(`${code}: ${message}`);
    this.name = 'StaticPlanValidationError';
    this.code = code;
  }
}

export interface Eol410Evidence {
  httpStatus: 410;
  eolDate: string;
}

export type StaticPlanRemovalItem =
  | {
      indexBefore: number;
      modelId: string;
      reason: 'PU' | 'PAID' | 'ABS' | 'DUP';
    }
  | {
      indexBefore: number;
      modelId: string;
      reason: 'EOL-410';
      evidence: Eol410Evidence;
    };

export interface StaticPlanCombo {
  router: '9router' | 'omniroute';
  comboId: string;
  comboName: string;
  preComboSha256: string;
  postComboSha256: string;
  stepsBefore: string[];
  stepsAfter: string[];
  removals: StaticPlanRemovalItem[];
}

export interface StaticPlanFile {
  schemaVersion: 1;
  planHash: string;
  combos: StaticPlanCombo[];
}

export interface ComboBreakdownSummary {
  router: '9router' | 'omniroute';
  comboId: string;
  comboName: string;
  stepsBeforeCount: number;
  stepsAfterCount: number;
  removedCount: number;
  shrinkPct: number;
  reasonCounts: Record<StaticPlanReason, number>;
}

export interface ValidatedStaticPlan extends StaticPlanFile {
  totalBefore: number;
  totalAfter: number;
  totalRemovals: number;
  reasonCounts: Record<StaticPlanReason, number>;
  comboSummaries: ComboBreakdownSummary[];
}

export interface StaticPlanPreviewJson {
  mode: 'preview' | 'apply';
  planHash: string;
  totalBefore: number;
  totalAfter: number;
  totalRemovals: number;
  requiresIntegerConfirmation: boolean;
  reasonCounts: Record<StaticPlanReason, number>;
  combos: ComboBreakdownSummary[];
}

export function isValidIsoCalendarDateOrTimestamp(_raw: string): boolean {
  throw new Error('NOT_IMPLEMENTED_RED_FIRST');
}

export function computeStaticPlanHashFromBody(_rawWithoutPlanHash: unknown): string {
  throw new Error('NOT_IMPLEMENTED_RED_FIRST');
}

export function validateAndVerifyStaticPlan(
  _rawJsonText: string,
  _expectedPlanHash: string
): ValidatedStaticPlan {
  throw new Error('NOT_IMPLEMENTED_RED_FIRST');
}

export function openWalSafeReadOnlySqlite(_dbPath: string): SqliteDriver {
  throw new Error('NOT_IMPLEMENTED_RED_FIRST');
}

export function verifyStaticPlanAgainstLiveDbs(
  _plan: ValidatedStaticPlan,
  _explicitDbPaths?: Partial<Record<'9router' | 'omniroute', string>> | undefined
): Record<'9router' | 'omniroute', string> {
  throw new Error('NOT_IMPLEMENTED_RED_FIRST');
}

export function requiresBigRemovalIntegerConfirmation(_plan: ValidatedStaticPlan): boolean {
  throw new Error('NOT_IMPLEMENTED_RED_FIRST');
}

export function formatStaticPlanPreviewTables(_plan: ValidatedStaticPlan): string {
  throw new Error('NOT_IMPLEMENTED_RED_FIRST');
}

export function buildStaticPlanPreviewJson(
  _plan: ValidatedStaticPlan,
  _mode?: 'preview' | 'apply'
): StaticPlanPreviewJson {
  throw new Error('NOT_IMPLEMENTED_RED_FIRST');
}
