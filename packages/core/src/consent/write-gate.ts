/**
 * packages/core/src/consent/write-gate.ts
 *
 * C73 §2.1 & C74 §4.1 Single Choke-Point Write Gate & Scoped HMAC ApprovalToken Enforcement.
 *
 * Threat-model note (C74 §4.1): Blocks accidental writes, `ROUTERSYNC_ALLOW_LIVE_*` env
 * inheritance, direct adapter bypasses, token replay, and cross-`planHash`/`target` reuse.
 * Does NOT defend against a deliberate same-OS-user process reading `<stateDir>/consent-signing.key`
 * or allocating a PTY/ConPTY (`isTTY === true`); see `docs/adr/ADR-C73-UNIFIED-WRITE-GATE.md` §3.
 *
 * Invariants:
 *  1. Every router and harness write/rollback MUST carry a complete `WriteAuditContext`
 *     (`operation`, `planHash`, `source`, `build`, `stateDir`, `approvalToken`).
 *  2. Environment flags (`ROUTERSYNC_ALLOW_LIVE_HOME_WRITE=1`,
 *     `ROUTERSYNC_ALLOW_LIVE_ROUTER_WRITE=1`, `ROUTERSYNC_LIVE_WRITE_TOKEN`) NEVER
 *     authorize writes on their own.
 *  3. Only a valid, single-use HMAC-SHA256 `ApprovalToken` bound to `(planHash, targets)`
 *     inside `<stateDir>/approval-tokens.json` unlocks a write.
 *  4. Phase 1 intent receipts (`appendApplyReceipt` with `success: false`, dynamic
 *     `sourceOrigin`) are persisted BEFORE opening SQLite or mutating target files;
 *     Phase 2 (`completeApplyReceipt`) finalizes the exact same receipt after read-back.
 */

import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { WriteAuditContext } from '@routersync/adapter-sdk';
import { atomicWriteFileSync } from '../paths/atomic.js';
import type { OpenSqliteDriver, SqliteDriver } from '../sqlite/driver.js';
import {
  INTERNAL_LIVE_DB_WRITE_CAPABILITY,
  isLiveRouterDb,
  isPathInsideDir,
  isSameDbFile,
  openBetterSqlite3,
  runWithInternalLiveWriteScope,
} from '../sqlite/better-sqlite3.js';
import {
  appendApplyReceipt,
  assertEligibleForAutoSafe,
  completeApplyReceipt,
  readApplyHistory,
} from './apply-history.js';
import {
  type IssuedPersistentApprovalToken,
  issuePersistentApprovalToken,
  verifyAndConsumePersistentApprovalTokenDetailed,
} from './approval-token-store.js';
import { readFreezeState } from './freeze.js';
import { resolveDeepCanonicalPath } from './sandbox-guard.js';
import { readStandingConsent } from './standing-consent.js';
import {
  type ApprovalTokenOrigin,
  ConsentValidationError,
  type RemovedModelReceiptEvidence,
} from './types.js';

const FORBIDDEN_RUNTIME_BASENAMES = new Set(['bots.json', 'routines.json']);

/** Internal symbol restricted to `@routersync/core` emergency post-write auto-rollback. */
export const INTERNAL_AUTO_ROLLBACK_SYMBOL = Symbol('routersync.internal.autoRollback');

function isNonEmptyString(val: unknown): val is string {
  return typeof val === 'string' && val.trim().length > 0;
}

function isTestRuntime(): boolean {
  return (
    process.env['NODE_ENV'] === 'test' ||
    process.env['VITEST'] === '1' ||
    process.env['VITEST'] === 'true' ||
    process.env['ROUTERSYNC_TEST_MODE'] === '1'
  );
}

function getRealHostLiveRouterDbs(): string[] {
  const realHome = os.homedir();
  return [
    path.join(realHome, '.9router', 'db', 'data.sqlite'),
    path.join(realHome, 'AppData', 'Roaming', '9router', 'db', 'data.sqlite'),
    path.join(realHome, '.omniroute', 'storage.sqlite'),
    path.join(realHome, 'AppData', 'Roaming', 'omniroute', 'storage.sqlite'),
  ];
}

export function assertNotForbiddenRuntimeFile(targetPath: string): void {
  const deepTarget = resolveDeepCanonicalPath(targetPath);
  const lexicalBase = path.basename(targetPath).toLowerCase();
  const realBase = path.basename(deepTarget).toLowerCase();
  if (FORBIDDEN_RUNTIME_BASENAMES.has(lexicalBase) || FORBIDDEN_RUNTIME_BASENAMES.has(realBase)) {
    throw new ConsentValidationError(
      'FORBIDDEN_RUNTIME_FILE',
      `FORBIDDEN_RUNTIME_FILE: Refusing to touch OpenMausBot runtime-owned file '${path.basename(targetPath)}'.`
    );
  }
}

export function isStrictlyInsideTmpDir(targetPath: string): boolean {
  if (!isNonEmptyString(targetPath)) return false;
  assertNotForbiddenRuntimeFile(targetPath);
  const deepTarget = resolveDeepCanonicalPath(targetPath);
  const deepTmp = resolveDeepCanonicalPath(os.tmpdir());
  if (!isPathInsideDir(deepTarget, deepTmp)) {
    return false;
  }
  const foldCase = process.platform === 'win32' || process.platform === 'darwin';
  const normDeepTarget = foldCase ? deepTarget.toLowerCase() : deepTarget;
  for (const realLiveDb of getRealHostLiveRouterDbs()) {
    const deepLiveDb = resolveDeepCanonicalPath(realLiveDb);
    const normDeepLiveDb = foldCase ? deepLiveDb.toLowerCase() : deepLiveDb;
    if (normDeepTarget === normDeepLiveDb || isSameDbFile(targetPath, realLiveDb)) {
      return false;
    }
  }
  if (isLiveRouterDb(targetPath)) {
    // Allow when the test explicitly pointed ROUTERSYNC_9ROUTER_DB / ROUTERSYNC_OMNIROUTE_DB
    // at an isolated file inside os.tmpdir() (not a real host router DB).
    for (const realLiveDb of getRealHostLiveRouterDbs()) {
      if (isSameDbFile(targetPath, realLiveDb)) return false;
    }
    const realHome = resolveDeepCanonicalPath(os.homedir());
    const omniDefault = path.join(realHome, '.omniroute');
    const nineDefault = path.join(realHome, '.9router');
    if (isPathInsideDir(deepTarget, omniDefault) || isPathInsideDir(deepTarget, nineDefault)) {
      return false;
    }
  }
  return true;
}

export function assertAllPathsStrictlyInTmpDir(
  stateDir: string,
  targetPaths: readonly string[]
): void {
  if (!isNonEmptyString(stateDir) || !isStrictlyInsideTmpDir(stateDir)) {
    throw new ConsentValidationError(
      'SANDBOX_OUTSIDE_TMPDIR',
      `SANDBOX_OUTSIDE_TMPDIR: Sandbox stateDir must reside strictly inside os.tmpdir(): ${stateDir}`
    );
  }
  if (!Array.isArray(targetPaths) || targetPaths.length === 0) {
    throw new ConsentValidationError(
      'SANDBOX_OUTSIDE_TMPDIR',
      'SANDBOX_OUTSIDE_TMPDIR: Sandbox token issuance requires at least one explicit targetPath.'
    );
  }
  for (const tp of targetPaths) {
    if (!isNonEmptyString(tp) || !isStrictlyInsideTmpDir(tp)) {
      throw new ConsentValidationError(
        'SANDBOX_OUTSIDE_TMPDIR',
        `SANDBOX_OUTSIDE_TMPDIR: Sandbox target path must reside strictly inside os.tmpdir(): ${tp}`
      );
    }
  }
}

function normalizeAndValidateTargets(targets: readonly string[]): string[] {
  if (!Array.isArray(targets) || targets.length === 0) {
    throw new ConsentValidationError(
      'APPROVAL_TOKEN_REQUIRED',
      'APPROVAL_TOKEN_REQUIRED: ApprovalToken issuance requires at least one explicit target.'
    );
  }
  const normalized = [...new Set(targets.map((t) => (typeof t === 'string' ? t.trim() : '')).filter(Boolean))];
  if (normalized.length === 0) {
    throw new ConsentValidationError(
      'APPROVAL_TOKEN_REQUIRED',
      'APPROVAL_TOKEN_REQUIRED: ApprovalToken targets cannot be blank.'
    );
  }
  for (const t of normalized) {
    if (t.includes('*')) {
      throw new ConsentValidationError(
        'WILDCARD_TARGET_FORBIDDEN',
        `WILDCARD_TARGET_FORBIDDEN: Wildcard target '${t}' is forbidden.`
      );
    }
  }
  return normalized;
}

export function requireWriteAuditContext(
  audit: unknown,
  fnName = 'writer'
): WriteAuditContext {
  if (!audit || typeof audit !== 'object') {
    throw new ConsentValidationError(
      'APPROVAL_TOKEN_REQUIRED',
      `WRITE-GUARD: ${fnName} refused - missing WriteAuditContext (operation, planHash, source, build, stateDir, and approvalToken are required).`
    );
  }
  const a = audit as Partial<WriteAuditContext>;
  if (
    !isNonEmptyString(a.operation) ||
    !isNonEmptyString(a.planHash) ||
    !isNonEmptyString(a.source) ||
    !isNonEmptyString(a.build) ||
    !isNonEmptyString(a.stateDir) ||
    !isNonEmptyString(a.approvalToken)
  ) {
    throw new ConsentValidationError(
      'APPROVAL_TOKEN_REQUIRED',
      `WRITE-GUARD: ${fnName} refused - missing WriteAuditContext (operation, planHash, source, build, stateDir, and approvalToken are required).`
    );
  }
  return {
    ...a,
    operation: a.operation.trim(),
    planHash: a.planHash.trim(),
    source: a.source.trim(),
    build: a.build.trim(),
    stateDir: path.resolve(a.stateDir.trim()),
    approvalToken: a.approvalToken.trim(),
  } as WriteAuditContext;
}

/**
 * Production human-in-the-loop token issuer.
 * Strictly requires an interactive human terminal (`process.stdin.isTTY && process.stdout.isTTY`).
 */
export function issueInteractiveApprovalToken(options: {
  stateDir: string;
  planHash: string;
  targets: readonly string[];
  targetPaths?: readonly string[] | undefined;
  ttlMs?: number | undefined;
}): IssuedPersistentApprovalToken {
  if (process.stdin.isTTY !== true || process.stdout.isTTY !== true) {
    throw new ConsentValidationError(
      'APPROVAL_TOKEN_REQUIRED',
      'APPROVAL_TOKEN_REQUIRED: Production ApprovalToken can only be issued on an interactive terminal (process.stdin.isTTY === true && process.stdout.isTTY === true).'
    );
  }
  if (!isNonEmptyString(options.stateDir) || !isNonEmptyString(options.planHash)) {
    throw new ConsentValidationError(
      'APPROVAL_TOKEN_REQUIRED',
      'APPROVAL_TOKEN_REQUIRED: stateDir and planHash are required to issue ApprovalToken.'
    );
  }
  const stateDir = path.resolve(options.stateDir.trim());
  const freeze = readFreezeState(stateDir);
  if (freeze.frozen) {
    throw new ConsentValidationError(
      'WRITE_FROZEN',
      `WRITE_FROZEN: Cannot issue ApprovalToken while freeze is active (${freeze.reason ?? 'frozen'}).`
    );
  }
  const targets = normalizeAndValidateTargets(options.targets);
  return issuePersistentApprovalToken(
    stateDir,
    options.planHash.trim(),
    options.ttlMs ?? 300_000,
    targets,
    Date.now(),
    {
      issuedVia: 'interactive-tty',
      sandboxOnly: false,
      allowedTargetPaths: options.targetPaths,
    }
  );
}

/**
 * Automated test / `os.tmpdir()` rehearsal token issuer.
 * Refuses hard if `stateDir` OR any `targetPath` resolves outside `os.tmpdir()`.
 */
export function issueSandboxTestApprovalToken(options: {
  stateDir: string;
  targetPaths: readonly string[];
  planHash: string;
  targets: readonly string[];
  ttlMs?: number | undefined;
  verifiedOrigin?: boolean | undefined;
}): IssuedPersistentApprovalToken {
  assertAllPathsStrictlyInTmpDir(options.stateDir, options.targetPaths);
  if (!isNonEmptyString(options.planHash)) {
    throw new ConsentValidationError(
      'APPROVAL_TOKEN_REQUIRED',
      'APPROVAL_TOKEN_REQUIRED: planHash is required to issue sandbox ApprovalToken.'
    );
  }
  const stateDir = path.resolve(options.stateDir.trim());
  const freeze = readFreezeState(stateDir);
  if (freeze.frozen) {
    throw new ConsentValidationError(
      'WRITE_FROZEN',
      `WRITE_FROZEN: Cannot issue sandbox ApprovalToken while freeze is active (${freeze.reason ?? 'frozen'}).`
    );
  }
  const targets = normalizeAndValidateTargets(options.targets);
  return issuePersistentApprovalToken(
    stateDir,
    options.planHash.trim(),
    options.ttlMs ?? 300_000,
    targets,
    Date.now(),
    {
      issuedVia: options.verifiedOrigin === true ? 'interactive-tty' : 'sandbox-test',
      sandboxOnly: true,
      allowedTargetPaths: options.targetPaths,
    }
  );
}

/**
 * Issues a single-use execution token backed by HMAC-authenticated `standing-consent.json`
 * (`level === 'auto-safe'`) + C45 §3.2 verified `propose` receipt eligibility.
 */
export function issueStandingConsentApprovalToken(options: {
  stateDir: string;
  targetPaths: readonly string[];
  planHash: string;
  targets: readonly string[];
  ttlMs?: number | undefined;
}): IssuedPersistentApprovalToken {
  if (!isNonEmptyString(options.stateDir) || !isNonEmptyString(options.planHash)) {
    throw new ConsentValidationError(
      'APPROVAL_TOKEN_REQUIRED',
      'APPROVAL_TOKEN_REQUIRED: stateDir and planHash are required.'
    );
  }
  const stateDir = path.resolve(options.stateDir.trim());
  const freeze = readFreezeState(stateDir);
  if (freeze.frozen) {
    throw new ConsentValidationError(
      'WRITE_FROZEN',
      `WRITE_FROZEN: Write blocked because emergency freeze is active (${freeze.reason ?? 'frozen'}).`
    );
  }
  const targets = normalizeAndValidateTargets(options.targets);
  for (const tp of options.targetPaths) {
    assertNotForbiddenRuntimeFile(tp);
  }
  const consent = readStandingConsent(stateDir);
  if (!consent.present || !consent.valid) {
    throw new ConsentValidationError(
      consent.errorCode ?? 'CONSENT_REQUIRED',
      `CONSENT_REQUIRED: Valid standing-consent.json is required for auto-safe execution.`
    );
  }
  const activeAutoSafe = new Set(
    consent.activeTargets.filter((t) => t.level === 'auto-safe').map((t) => t.target)
  );
  for (const t of targets) {
    if (!activeAutoSafe.has(t)) {
      throw new ConsentValidationError(
        'UNAUTHORIZED_TARGET',
        `UNAUTHORIZED_TARGET: Target '${t}' does not hold active auto-safe standing consent.`
      );
    }
    assertEligibleForAutoSafe(stateDir, t);
  }
  const allInTmp =
    isStrictlyInsideTmpDir(stateDir) &&
    options.targetPaths.length > 0 &&
    options.targetPaths.every((tp) => isStrictlyInsideTmpDir(tp));
  if (!allInTmp && isTestRuntime()) {
    assertAllPathsStrictlyInTmpDir(stateDir, options.targetPaths);
  }
  return issuePersistentApprovalToken(
    stateDir,
    options.planHash.trim(),
    options.ttlMs ?? 60_000,
    targets,
    Date.now(),
    {
      issuedVia: 'standing-consent',
      sandboxOnly: allInTmp,
      allowedTargetPaths: options.targetPaths,
    }
  );
}

/**
 * Issues a single-use execution token backed by a cryptographically verified
 * legacy scrypt/HMAC `apply-grant.json` (`maintain` workflow).
 */
export function issueGrantBackedApprovalToken(options: {
  stateDir: string;
  targetPaths: readonly string[];
  planHash: string;
  targets: readonly string[];
  grantVerified: boolean;
  ttlMs?: number | undefined;
}): IssuedPersistentApprovalToken {
  if (options.grantVerified !== true) {
    throw new ConsentValidationError(
      'APPROVAL_TOKEN_REQUIRED',
      'APPROVAL_TOKEN_REQUIRED: Valid cryptographic apply-grant verification is required.'
    );
  }
  const stateDir = path.resolve(options.stateDir.trim());
  const freeze = readFreezeState(stateDir);
  if (freeze.frozen) {
    throw new ConsentValidationError(
      'WRITE_FROZEN',
      `WRITE_FROZEN: Write blocked because emergency freeze is active (${freeze.reason ?? 'frozen'}).`
    );
  }
  const targets = normalizeAndValidateTargets(options.targets);
  for (const tp of options.targetPaths) {
    assertNotForbiddenRuntimeFile(tp);
  }
  const allInTmp =
    isStrictlyInsideTmpDir(stateDir) &&
    options.targetPaths.length > 0 &&
    options.targetPaths.every((tp) => isStrictlyInsideTmpDir(tp));
  if (!allInTmp && isTestRuntime()) {
    assertAllPathsStrictlyInTmpDir(stateDir, options.targetPaths);
  }
  return issuePersistentApprovalToken(
    stateDir,
    options.planHash.trim(),
    options.ttlMs ?? 60_000,
    targets,
    Date.now(),
    {
      issuedVia: 'legacy-grant',
      sandboxOnly: allInTmp,
      allowedTargetPaths: options.targetPaths,
    }
  );
}

/**
 * Exchanges an already-issued single-use daemon `ApprovalToken` (verified & consumed
 * atomically against `planHash` and `targets`) for scoped per-target execution token(s)
 * when a single MCP `apply_plan` batch spans multiple targets.
 */
export function consumeAndMintScopedBatchTokens(options: {
  stateDir: string;
  daemonToken: string;
  planHash: string;
  targets: readonly string[];
  targetPaths: readonly string[];
}): { valid: true; perTargetTokens: Map<string, string> } | { valid: false; reason: string } {
  const stateDir = path.resolve(options.stateDir.trim());
  const normalizedTargets = normalizeAndValidateTargets(options.targets);
  const consumed = verifyAndConsumePersistentApprovalTokenDetailed(
    stateDir,
    options.daemonToken.trim(),
    options.planHash.trim(),
    normalizedTargets,
    Date.now(),
    options.targetPaths
  );
  if (!consumed.valid) {
    return { valid: false, reason: consumed.reason ?? 'invalid_signature' };
  }
  const allInTmp =
    isStrictlyInsideTmpDir(stateDir) &&
    options.targetPaths.length > 0 &&
    options.targetPaths.every((tp) => isStrictlyInsideTmpDir(tp));
  if (consumed.sandboxOnly && !allInTmp) {
    throw new ConsentValidationError(
      'SANDBOX_OUTSIDE_TMPDIR',
      'SANDBOX_OUTSIDE_TMPDIR: Sandbox-only approval token cannot authorize paths outside os.tmpdir().'
    );
  }
  const origin: ApprovalTokenOrigin = consumed.issuedVia ?? 'daemon-approval';
  const perTargetTokens = new Map<string, string>();
  for (const t of normalizedTargets) {
    const sub = issuePersistentApprovalToken(
      stateDir,
      options.planHash.trim(),
      60_000,
      [t],
      Date.now(),
      {
        issuedVia: origin,
        sandboxOnly: consumed.sandboxOnly ?? allInTmp,
        allowedTargetPaths: options.targetPaths,
      }
    );
    perTargetTokens.set(t, sub.token);
  }
  return { valid: true, perTargetTokens };
}

/**
 * Internal-only helper for `applyPlanSafe` / multi-target batch rollback after the
 * primary write's `ApprovalToken` was already verified and consumed in the same call.
 */
export function mintInternalEmergencyRollbackAudit(
  capabilitySymbol: symbol,
  primaryAudit: WriteAuditContext,
  targets: readonly string[],
  targetPaths: readonly string[]
): WriteAuditContext {
  if (capabilitySymbol !== INTERNAL_AUTO_ROLLBACK_SYMBOL) {
    throw new ConsentValidationError(
      'APPROVAL_TOKEN_REQUIRED',
      'APPROVAL_TOKEN_REQUIRED: Unauthorized internal rollback capability.'
    );
  }
  const ctx = requireWriteAuditContext(primaryAudit, 'emergencyRollback');
  const normalizedTargets = normalizeAndValidateTargets(targets);
  const allInTmp =
    isStrictlyInsideTmpDir(ctx.stateDir) &&
    targetPaths.length > 0 &&
    targetPaths.every((tp) => isStrictlyInsideTmpDir(tp));
  const tok = issuePersistentApprovalToken(
    ctx.stateDir,
    ctx.planHash,
    60_000,
    normalizedTargets,
    Date.now(),
    {
      issuedVia: 'interactive-tty',
      sandboxOnly: allInTmp,
      allowedTargetPaths: targetPaths,
    }
  );
  return {
    ...ctx,
    operation: `${ctx.operation}:auto-rollback`,
    approvalToken: tok.token,
    targets: normalizedTargets,
  };
}

interface VerifiedGateSession {
  ctx: WriteAuditContext;
  appliedAt: string;
  sourceOrigin: 'verified' | 'unverified';
  authorizedVia:
    | 'standing-consent'
    | 'approval-token'
    | 'interactive-tty'
    | 'legacy-grant'
    | 'non-interactive';
  appliedAtLevel: 'propose' | 'auto-safe';
  sandboxOnly: boolean;
}

function verifyAndEnterGate(params: {
  fnName: string;
  audit: unknown;
  targets: readonly string[];
  targetPaths: readonly string[];
}): VerifiedGateSession {
  const ctx = requireWriteAuditContext(params.audit, params.fnName);
  const normalizedTargets = normalizeAndValidateTargets(params.targets);

  assertNotForbiddenRuntimeFile(ctx.stateDir);
  for (const tp of params.targetPaths) {
    if (!isNonEmptyString(tp)) {
      throw new ConsentValidationError(
        'SANDBOX_OUTSIDE_TMPDIR',
        `SANDBOX_OUTSIDE_TMPDIR: Target write path for ${params.fnName} is empty.`
      );
    }
    assertNotForbiddenRuntimeFile(tp);
  }

  const freeze = readFreezeState(ctx.stateDir);
  if (freeze.frozen) {
    throw new ConsentValidationError(
      'WRITE_FROZEN',
      `WRITE_FROZEN: Write rejected in ${params.fnName} because emergency freeze is active (${freeze.reason ?? 'frozen'}).`
    );
  }

  // Verify apply-history.json integrity BEFORE consuming token or touching target files!
  const history = readApplyHistory(ctx.stateDir);
  if (history.present && !history.valid) {
    throw new ConsentValidationError(
      history.errorCode ?? 'CONSENT_HMAC_INVALID',
      `${history.errorCode ?? 'CONSENT_HMAC_INVALID'}: Apply history ledger (<stateDir>/apply-history.json) failed integrity check before ${params.fnName}.`
    );
  }

  // Enforce single-use HMAC ApprovalToken bound to (planHash, targets, targetPaths)
  const tokRes = verifyAndConsumePersistentApprovalTokenDetailed(
    ctx.stateDir,
    ctx.approvalToken,
    ctx.planHash,
    normalizedTargets,
    Date.now(),
    params.targetPaths
  );
  if (!tokRes.valid) {
    throw new ConsentValidationError(
      'APPROVAL_TOKEN_REQUIRED',
      `APPROVAL_TOKEN_REQUIRED: ${params.fnName} rejected invalid or consumed ApprovalToken (${tokRes.reason ?? 'invalid_signature'}).`
    );
  }

  // Enforce strict os.tmpdir() boundary when token is sandboxOnly, operation is sandbox-rehearsal, or in test mode on live router DBs
  if (tokRes.sandboxOnly || ctx.operation === 'sandbox-rehearsal') {
    assertAllPathsStrictlyInTmpDir(ctx.stateDir, params.targetPaths);
  } else if (isTestRuntime()) {
    for (const tp of params.targetPaths) {
      for (const realLiveDb of getRealHostLiveRouterDbs()) {
        if (isSameDbFile(tp, realLiveDb)) {
          throw new ConsentValidationError(
            'SANDBOX_OUTSIDE_TMPDIR',
            `WRITE-GUARD: test runtime refused write to real host router database: ${tp}`
          );
        }
      }
    }
  }

  const issuedVia: ApprovalTokenOrigin = tokRes.issuedVia ?? 'daemon-approval';
  const sourceOrigin: 'verified' | 'unverified' =
    issuedVia === 'sandbox-test' ? 'unverified' : 'verified';
  const authorizedVia =
    ctx.authorizedVia ??
    (issuedVia === 'standing-consent'
      ? 'standing-consent'
      : issuedVia === 'daemon-approval'
        ? 'approval-token'
        : issuedVia === 'legacy-grant'
          ? 'legacy-grant'
          : issuedVia === 'interactive-tty'
            ? 'interactive-tty'
            : 'non-interactive');
  const appliedAtLevel =
    ctx.appliedAtLevel ?? (authorizedVia === 'standing-consent' ? 'auto-safe' : 'propose');

  return {
    ctx,
    appliedAt: isNonEmptyString(ctx.appliedAt) ? ctx.appliedAt.trim() : new Date().toISOString(),
    sourceOrigin,
    authorizedVia,
    appliedAtLevel,
    sandboxOnly: Boolean(tokRes.sandboxOnly),
  };
}

export interface RouterWriteCompletionInfo {
  success: boolean;
  readBackVerified: boolean;
  readBackLevel: string;
  rolledBack?: boolean | undefined;
  postDigest?: string | undefined;
  snapshotOrBackupRef?: string | undefined;
  removedModels?: RemovedModelReceiptEvidence[] | undefined;
}

/**
 * Single choke-point for all Router SQLite mutations (`applyPlan`, `applyStepRemovals`,
 * `applyStepReordering`, `restoreCombosFromBackup`, and `rollback`).
 */
export async function executeGuardedRouterWrite<T>(params: {
  fnName: string;
  dbPath: string;
  openDriver?: OpenSqliteDriver | undefined;
  audit: unknown;
  targets: readonly string[];
  recordReceipts?: boolean | undefined;
  mutate: (db: SqliteDriver, appliedAt: string) => T;
  verifyAfterClose?: ((mutationResult: T, appliedAt: string) => Promise<RouterWriteCompletionInfo> | RouterWriteCompletionInfo) | undefined;
}): Promise<{ mutationResult: T; receiptIds: string[]; appliedAt: string }> {
  const normalizedTargets = normalizeAndValidateTargets(params.targets);
  const session = verifyAndEnterGate({
    fnName: params.fnName,
    audit: params.audit,
    targets: normalizedTargets,
    targetPaths: [params.dbPath],
  });

  const shouldRecordReceipts = params.recordReceipts !== false;
  const preDigest = session.ctx.fenceBeforeDigest ?? session.ctx.preDigest;
  const snapshotRef = session.ctx.snapshotOrBackupRef ?? session.ctx.backupPath ?? '';

  // Phase 1: Persist intent receipts BEFORE opening SQLite!
  const receiptIds: string[] = shouldRecordReceipts
    ? normalizedTargets.map(
        (target) =>
          appendApplyReceipt(
            session.ctx.stateDir,
            {
              target,
              planHash: session.ctx.planHash,
              appliedAt: session.appliedAt,
              appliedAtLevel: session.appliedAtLevel,
              authorizedVia: session.authorizedVia,
              success: false,
              readBackVerified: false,
              readBackLevel: 'db-only',
              rolledBack: false,
              snapshotOrBackupRef: snapshotRef,
              build: session.ctx.build,
              operation: session.ctx.operation,
              source: session.ctx.source,
              sourceOrigin: session.sourceOrigin,
              ...(preDigest ? { preDigest } : {}),
            },
            { allowSyntheticFixture: session.ctx.allowSyntheticFixture }
          ).receiptId
      )
    : [];

  const opener = params.openDriver ?? openBetterSqlite3;
  let mutationResult: T;
  try {
    mutationResult = runWithInternalLiveWriteScope(() => {
      const db = opener(params.dbPath, {
        busyTimeoutMs: 5000,
        _liveWriteCapability: INTERNAL_LIVE_DB_WRITE_CAPABILITY,
      } as never);
      try {
        return params.mutate(db, session.appliedAt);
      } finally {
        db.close();
      }
    });
  } catch (err) {
    for (const rId of receiptIds) {
      try {
        completeApplyReceipt(session.ctx.stateDir, rId, {
          success: false,
          readBackVerified: false,
          readBackLevel: 'db-only',
        });
      } catch {
        // preserve original write failure
      }
    }
    throw err;
  }

  // Phase 2: Complete receipts after post-write read-back
  if (receiptIds.length > 0) {
    const completion: RouterWriteCompletionInfo = params.verifyAfterClose
      ? await params.verifyAfterClose(mutationResult, session.appliedAt)
      : {
          success: true,
          readBackVerified: true,
          readBackLevel: 'db-real',
        };
    const rawRemoved = (completion.removedModels ??
      (session.ctx.removedModels as RemovedModelReceiptEvidence[] | undefined));
    for (const rId of receiptIds) {
      completeApplyReceipt(
        session.ctx.stateDir,
        rId,
        {
          success: completion.success,
          readBackVerified: completion.readBackVerified,
          readBackLevel: completion.readBackLevel,
          ...(completion.rolledBack !== undefined ? { rolledBack: completion.rolledBack } : {}),
          ...(completion.postDigest !== undefined ? { postDigest: completion.postDigest } : {}),
          ...(completion.snapshotOrBackupRef !== undefined
            ? { snapshotOrBackupRef: completion.snapshotOrBackupRef }
            : {}),
          ...(rawRemoved !== undefined
            ? { removedModels: completion.success && !completion.rolledBack ? rawRemoved : [] }
            : {}),
        },
        { allowSyntheticFixture: session.ctx.allowSyntheticFixture }
      );
    }
  }

  return { mutationResult, receiptIds, appliedAt: session.appliedAt };
}

/**
 * Synchronous variant of `executeGuardedRouterWrite` for synchronous CLI narrow writers
 * (`applyStepRemovals`, `applyStepReordering`, `restoreCombosFromBackup`).
 * Enforces the identical pre-flight gate, single-use `ApprovalToken` consumption,
 * internal `Symbol` DB capability, and Phase 1 / Phase 2 HMAC receipt lifecycle.
 */
export function executeGuardedRouterWriteSync<T>(params: {
  fnName: string;
  dbPath: string;
  openDriver?: OpenSqliteDriver | undefined;
  audit: unknown;
  targets: readonly string[];
  recordReceipts?: boolean | undefined;
  mutate: (db: SqliteDriver, appliedAt: string) => T;
  verifyAfterClose?: ((mutationResult: T, appliedAt: string) => RouterWriteCompletionInfo) | undefined;
}): { mutationResult: T; receiptIds: string[]; appliedAt: string } {
  const normalizedTargets = normalizeAndValidateTargets(params.targets);
  const session = verifyAndEnterGate({
    fnName: params.fnName,
    audit: params.audit,
    targets: normalizedTargets,
    targetPaths: [params.dbPath],
  });

  const shouldRecordReceipts = params.recordReceipts !== false;
  const preDigest = session.ctx.fenceBeforeDigest ?? session.ctx.preDigest;
  const snapshotRef = session.ctx.snapshotOrBackupRef ?? session.ctx.backupPath ?? '';

  const receiptIds: string[] = shouldRecordReceipts
    ? normalizedTargets.map(
        (target) =>
          appendApplyReceipt(
            session.ctx.stateDir,
            {
              target,
              planHash: session.ctx.planHash,
              appliedAt: session.appliedAt,
              appliedAtLevel: session.appliedAtLevel,
              authorizedVia: session.authorizedVia,
              success: false,
              readBackVerified: false,
              readBackLevel: 'db-only',
              rolledBack: false,
              snapshotOrBackupRef: snapshotRef,
              build: session.ctx.build,
              operation: session.ctx.operation,
              source: session.ctx.source,
              sourceOrigin: session.sourceOrigin,
              ...(preDigest ? { preDigest } : {}),
            },
            { allowSyntheticFixture: session.ctx.allowSyntheticFixture }
          ).receiptId
      )
    : [];

  const opener = params.openDriver ?? openBetterSqlite3;
  let mutationResult: T;
  try {
    mutationResult = runWithInternalLiveWriteScope(() => {
      const db = opener(params.dbPath, {
        busyTimeoutMs: 5000,
        _liveWriteCapability: INTERNAL_LIVE_DB_WRITE_CAPABILITY,
      } as never);
      try {
        return params.mutate(db, session.appliedAt);
      } finally {
        db.close();
      }
    });
  } catch (err) {
    for (const rId of receiptIds) {
      try {
        completeApplyReceipt(session.ctx.stateDir, rId, {
          success: false,
          readBackVerified: false,
          readBackLevel: 'db-only',
        });
      } catch {
        // preserve original write failure
      }
    }
    throw err;
  }

  if (receiptIds.length > 0) {
    const completion: RouterWriteCompletionInfo = params.verifyAfterClose
      ? params.verifyAfterClose(mutationResult, session.appliedAt)
      : {
          success: true,
          readBackVerified: true,
          readBackLevel: 'db-real',
        };
    const rawRemoved = (completion.removedModels ??
      (session.ctx.removedModels as RemovedModelReceiptEvidence[] | undefined));
    for (const rId of receiptIds) {
      completeApplyReceipt(
        session.ctx.stateDir,
        rId,
        {
          success: completion.success,
          readBackVerified: completion.readBackVerified,
          readBackLevel: completion.readBackLevel,
          ...(completion.rolledBack !== undefined ? { rolledBack: completion.rolledBack } : {}),
          ...(completion.postDigest !== undefined ? { postDigest: completion.postDigest } : {}),
          ...(completion.snapshotOrBackupRef !== undefined
            ? { snapshotOrBackupRef: completion.snapshotOrBackupRef }
            : {}),
          ...(rawRemoved !== undefined
            ? { removedModels: completion.success && !completion.rolledBack ? rawRemoved : [] }
            : {}),
        },
        { allowSyntheticFixture: session.ctx.allowSyntheticFixture }
      );
    }
  }

  return { mutationResult, receiptIds, appliedAt: session.appliedAt };
}

function sha256HexBuffer(buf: Buffer | string): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

/**
 * Single choke-point for all Harness configuration file writes (`HarnessWriteAdapter.apply`
 * and MCP `applyHarnessPlanActionsSafe`).
 */
export async function executeGuardedHarnessWrite<TMeta>(params: {
  fnName: string;
  harnessId: string;
  configPath: string;
  backupPath?: string | undefined;
  audit: unknown;
  alwaysWriteBackup?: boolean | undefined;
  prepareMutation: (
    preBytes: Buffer,
    preSha256: string
  ) => Promise<{
    changed: boolean;
    nextText: string;
    planHash?: string | undefined;
    meta: TMeta;
  }> | {
    changed: boolean;
    nextText: string;
    planHash?: string | undefined;
    meta: TMeta;
  };
  verifyAfterWrite: (postBytes: Buffer, postText: string, meta: TMeta) => Promise<void> | void;
}): Promise<{
  receiptId: string;
  configPath: string;
  backupPath: string;
  preSha256: string;
  postSha256: string;
  changed: boolean;
  meta: TMeta;
}> {
  const resolvedConfigPath = path.resolve(params.configPath);
  const resolvedBackupPath = path.resolve(params.backupPath ?? `${resolvedConfigPath}.routersync.bak`);
  const targetScope = `harness:${params.harnessId}`;

  const session = verifyAndEnterGate({
    fnName: params.fnName,
    audit: params.audit,
    targets: [targetScope],
    targetPaths: [resolvedConfigPath, resolvedBackupPath],
  });

  if (!fs.existsSync(resolvedConfigPath)) {
    throw new Error(`[${params.harnessId}] Config file does not exist: ${resolvedConfigPath}`);
  }

  const preBytes = fs.readFileSync(resolvedConfigPath);
  const preSha256 = sha256HexBuffer(preBytes);

  // Run pure AST pre-flight & plan computation BEFORE opening receipt or mutating disk
  const prepared = await params.prepareMutation(preBytes, preSha256);
  const effectivePlanHash = session.ctx.planHash;

  // Phase 1: Persist intent receipt BEFORE creating .bak or modifying configPath!
  const intentReceipt = appendApplyReceipt(
    session.ctx.stateDir,
    {
      target: targetScope,
      planHash: effectivePlanHash,
      appliedAt: session.appliedAt,
      appliedAtLevel: session.appliedAtLevel,
      authorizedVia: session.authorizedVia,
      success: false,
      readBackVerified: false,
      readBackLevel: 'file-byte-verified',
      rolledBack: false,
      snapshotOrBackupRef: session.ctx.snapshotOrBackupRef ?? resolvedBackupPath,
      build: session.ctx.build,
      operation: session.ctx.operation,
      source: session.ctx.source,
      sourceOrigin: session.sourceOrigin,
      preDigest: preSha256,
    },
    { allowSyntheticFixture: session.ctx.allowSyntheticFixture }
  );

  try {
    if (prepared.changed || !fs.existsSync(resolvedBackupPath) || params.alwaysWriteBackup) {
      atomicWriteFileSync(resolvedBackupPath, preBytes);
    }
    if (prepared.changed) {
      atomicWriteFileSync(resolvedConfigPath, prepared.nextText);
    }

    const postBytes = fs.readFileSync(resolvedConfigPath);
    const postText = postBytes.toString('utf8');
    await params.verifyAfterWrite(postBytes, postText, prepared.meta);

    const postSha256 = sha256HexBuffer(postBytes);
    const rawRemoved = session.ctx.removedModels as RemovedModelReceiptEvidence[] | undefined;

    // Phase 2: Complete receipt on verified read-back
    completeApplyReceipt(
      session.ctx.stateDir,
      intentReceipt.receiptId,
      {
        success: true,
        readBackVerified: true,
        readBackLevel: 'file-byte-verified',
        rolledBack: false,
        postDigest: postSha256,
        ...(rawRemoved !== undefined ? { removedModels: rawRemoved } : {}),
      },
      { allowSyntheticFixture: session.ctx.allowSyntheticFixture }
    );

    return {
      receiptId: intentReceipt.receiptId,
      configPath: resolvedConfigPath,
      backupPath: resolvedBackupPath,
      preSha256,
      postSha256,
      changed: prepared.changed,
      meta: prepared.meta,
    };
  } catch (verifyErr) {
    // Automatic byte-exact rollback from preBytes
    let restoredSha = preSha256;
    let rolledBack = false;
    try {
      atomicWriteFileSync(resolvedConfigPath, preBytes);
      restoredSha = sha256HexBuffer(fs.readFileSync(resolvedConfigPath));
      rolledBack = true;
    } catch {
      rolledBack = false;
    }

    try {
      completeApplyReceipt(
        session.ctx.stateDir,
        intentReceipt.receiptId,
        {
          success: false,
          readBackVerified: false,
          readBackLevel: 'file-byte-verified',
          rolledBack,
          postDigest: restoredSha,
          removedModels: [],
        },
        { allowSyntheticFixture: session.ctx.allowSyntheticFixture }
      );
    } catch {
      // preserve original verification error
    }

    throw verifyErr;
  }
}

/**
 * Single choke-point for Harness backup restoration (`HarnessWriteAdapter.rollback`
 * and MCP multi-target batch rollback).
 */
export async function executeGuardedHarnessRollback(params: {
  fnName: string;
  harnessId: string;
  configPath: string;
  backupPath?: string | undefined;
  expectedPreSha256?: string | undefined;
  audit: unknown;
}): Promise<{
  configPath: string;
  backupPath: string;
  restored: boolean;
  byteIdenticalToPreApply: boolean;
  postSha256: string;
}> {
  const resolvedConfigPath = path.resolve(params.configPath);
  const resolvedBackupPath = path.resolve(params.backupPath ?? `${resolvedConfigPath}.routersync.bak`);
  const targetScope = `harness:${params.harnessId}`;

  verifyAndEnterGate({
    fnName: params.fnName,
    audit: params.audit,
    targets: [targetScope],
    targetPaths: [resolvedConfigPath, resolvedBackupPath],
  });

  if (!fs.existsSync(resolvedBackupPath)) {
    throw new Error(`[${params.harnessId}] Backup file not found for rollback: ${resolvedBackupPath}`);
  }

  const backupBytes = fs.readFileSync(resolvedBackupPath);
  const backupSha = sha256HexBuffer(backupBytes);
  const expectedSha = params.expectedPreSha256 ?? backupSha;
  if (backupSha.toLowerCase() !== expectedSha.toLowerCase()) {
    const currentSha = fs.existsSync(resolvedConfigPath)
      ? sha256HexBuffer(fs.readFileSync(resolvedConfigPath))
      : '';
    return {
      configPath: resolvedConfigPath,
      backupPath: resolvedBackupPath,
      restored: false,
      byteIdenticalToPreApply: false,
      postSha256: currentSha,
    };
  }

  atomicWriteFileSync(resolvedConfigPath, backupBytes);
  const postSha256 = sha256HexBuffer(fs.readFileSync(resolvedConfigPath));

  return {
    configPath: resolvedConfigPath,
    backupPath: resolvedBackupPath,
    restored: true,
    byteIdenticalToPreApply: postSha256.toLowerCase() === expectedSha.toLowerCase(),
    postSha256,
  };
}

/**
 * Compensating router rollback for post-write invariant (e.g. I4) or multi-target batch failure
 * within the same execution session, updating the target's existing receipt in place.
 */
export async function compensateRouterWriteAfterFailure(params: {
  primaryAudit: WriteAuditContext;
  targets: readonly string[];
  dbPath: string;
  receiptIds: readonly string[];
  readBackLevel?: string | undefined;
  allowSyntheticFixture?: boolean | undefined;
  performRollback: (rbAudit: WriteAuditContext) => Promise<boolean>;
}): Promise<boolean> {
  const rbAudit = mintInternalEmergencyRollbackAudit(
    INTERNAL_AUTO_ROLLBACK_SYMBOL,
    params.primaryAudit,
    params.targets,
    [params.dbPath]
  );
  const rolledBack = await params.performRollback(rbAudit).catch(() => false);
  for (const rId of params.receiptIds) {
    try {
      completeApplyReceipt(
        params.primaryAudit.stateDir,
        rId,
        {
          success: false,
          readBackVerified: false,
          readBackLevel: params.readBackLevel ?? 'db-only',
          rolledBack,
          removedModels: [],
        },
        { allowSyntheticFixture: params.allowSyntheticFixture }
      );
    } catch {
      // preserve compensation outcome
    }
  }
  return rolledBack;
}

/**
 * Compensating harness rollback for multi-target batch failure within the same execution session,
 * updating the target's existing receipt in place.
 */
export async function compensateHarnessWriteAfterFailure(params: {
  primaryAudit: WriteAuditContext;
  harnessId: string;
  configPath: string;
  backupPath?: string | undefined;
  receiptId?: string | undefined;
  allowSyntheticFixture?: boolean | undefined;
}): Promise<boolean> {
  const resolvedCfg = path.resolve(params.configPath);
  const resolvedBak = path.resolve(params.backupPath ?? `${resolvedCfg}.routersync.bak`);
  const rbAudit = mintInternalEmergencyRollbackAudit(
    INTERNAL_AUTO_ROLLBACK_SYMBOL,
    params.primaryAudit,
    [`harness:${params.harnessId}`],
    [resolvedCfg, resolvedBak]
  );
  const res = await executeGuardedHarnessRollback({
    fnName: 'compensateHarnessWriteAfterFailure',
    harnessId: params.harnessId,
    configPath: resolvedCfg,
    backupPath: resolvedBak,
    audit: rbAudit,
  }).catch(() => null);
  const rolledBack = Boolean(res?.restored);
  if (params.receiptId) {
    try {
      completeApplyReceipt(
        params.primaryAudit.stateDir,
        params.receiptId,
        {
          success: false,
          readBackVerified: false,
          readBackLevel: 'file-byte-verified',
          rolledBack,
          ...(res?.postSha256 ? { postDigest: res.postSha256 } : {}),
          removedModels: [],
        },
        { allowSyntheticFixture: params.allowSyntheticFixture }
      );
    } catch {
      // preserve compensation outcome
    }
  }
  return rolledBack;
}
