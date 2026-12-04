/**
 * packages/core/src/consent/index.ts
 *
 * Public barrel for C45-WP4 Controlled Automation primitives
 * (Phục vụ: S3, S4, S9).
 */

export * from './types.js';
export * from './signing.js';
export * from './freeze.js';
export * from './apply-history.js';
export * from './standing-consent.js';
export * from './approval-token-store.js';
export * from './sandbox-guard.js';
export {
  assertAllPathsStrictlyInTmpDir,
  assertNotForbiddenRuntimeFile,
  compensateHarnessWriteAfterFailure,
  compensateRouterWriteAfterFailure,
  consumeAndMintScopedBatchTokens,
  executeGuardedHarnessRollback,
  executeGuardedHarnessWrite,
  executeGuardedRouterWrite,
  executeGuardedRouterWriteSync,
  isStrictlyInsideTmpDir,
  issueGrantBackedApprovalToken,
  issueInteractiveApprovalToken,
  issueSandboxTestApprovalToken,
  issueStandingConsentApprovalToken,
  requireWriteAuditContext,
  type RouterWriteCompletionInfo,
} from './write-gate.js';
