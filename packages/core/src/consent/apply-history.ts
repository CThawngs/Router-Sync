/**
 * packages/core/src/consent/apply-history.ts
 *
 * HMAC-protected Apply History Receipt ledger (`<stateDir>/apply-history.json`)
 * and C45 §3.2 hard promotion gate (`assertEligibleForAutoSafe`).
 *
 * Read-only invariant: `readApplyHistory` NEVER creates files, directories, or keys.
 */

import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { atomicWriteFileSync } from '../paths/atomic.js';
import { isPathInsideDir } from '../sqlite/better-sqlite3.js';
import { resolveDeepCanonicalPath } from './sandbox-guard.js';
import {
  canonicalJsonStringify,
  computeHmacSha256Hex,
  ensureConsentSigningKey,
  readConsentSigningKeyIfPresent,
  verifyHmacSha256Hex,
} from './signing.js';
import {
  type ApplyHistoryFile,
  type ApplyHistoryReceipt,
  ConsentValidationError,
  type ReadApplyHistoryResult,
  type RemovedModelReceiptEvidence,
  resolveControlStateDir,
} from './types.js';

export const APPLY_HISTORY_FILENAME = 'apply-history.json';
export const MAX_APPLY_HISTORY_RECEIPTS = 500;

export interface OrderedApplyHistoryReceipt {
  receipt: ApplyHistoryReceipt;
  ledgerIndex: number;
  appliedAtMs: number;
}

/** Compare receipts by the deterministic apply-history ordering tuple. */
export function compareOrderedApplyHistoryReceipts(
  left: OrderedApplyHistoryReceipt,
  right: OrderedApplyHistoryReceipt
): number {
  if (left.appliedAtMs !== right.appliedAtMs) {
    return left.appliedAtMs - right.appliedAtMs;
  }
  return left.ledgerIndex - right.ledgerIndex;
}

/**
 * Select the latest receipt for each logical target using
 * `(appliedAtMs, ledgerIndex)`. Rollback state is intentionally not filtered
 * here: callers must select the latest receipt before deciding what its
 * rollback state means.
 */
export function selectLatestApplyHistoryReceipts(
  receipts: readonly ApplyHistoryReceipt[],
  logicalTargetFor: (receipt: ApplyHistoryReceipt) => string = (receipt) => receipt.target
): OrderedApplyHistoryReceipt[] {
  const latestByTarget = new Map<string, OrderedApplyHistoryReceipt>();

  for (const [ledgerIndex, receipt] of receipts.entries()) {
    const appliedAtMs = parseRemovalEvidenceTimestamp(receipt.appliedAt);
    if (appliedAtMs === null) {
      throw new ConsentValidationError(
        'CONSENT_SCHEMA_INVALID',
        'Apply receipt appliedAt must be a valid ISO-8601 timestamp.'
      );
    }

    const logicalTarget = logicalTargetFor(receipt);
    const candidate = { receipt, ledgerIndex, appliedAtMs };
    const current = latestByTarget.get(logicalTarget);
    if (!current || compareOrderedApplyHistoryReceipts(candidate, current) > 0) {
      latestByTarget.set(logicalTarget, candidate);
    }
  }

  return [...latestByTarget.values()].sort((left, right) =>
    compareOrderedApplyHistoryReceipts(right, left)
  );
}

/** A receipt is failed when the apply itself failed or its rollback was not verified. */
export function applyHistoryReceiptIndicatesFailure(receipt: ApplyHistoryReceipt): boolean {
  return !receipt.success || !receipt.readBackVerified || receipt.rollbackVerified === false;
}

/**
 * A proposal-only receipt never touched the target state: it is a `propose`
 * apply that removed nothing.
 */
export function applyHistoryReceiptIsProposalOnly(receipt: ApplyHistoryReceipt): boolean {
  return receipt.appliedAtLevel === 'propose' && (receipt.removedModels?.length ?? 0) === 0;
}

/**
 * A receipt belongs to the removal lineage when it changed (or attempted to
 * change) the target state: an `auto-safe` apply, a receipt that removed
 * models, or a receipt that was rolled back.
 *
 * A proposal-only receipt never touches the target, so it can neither mask a
 * removal failure nor supersede one — not even after a rollback marked it
 * `rolledBack`.
 */
export function applyHistoryReceiptIsRemovalLineage(receipt: ApplyHistoryReceipt): boolean {
  if (applyHistoryReceiptIsProposalOnly(receipt)) return false;
  return (
    receipt.appliedAtLevel === 'auto-safe' ||
    (receipt.removedModels?.length ?? 0) > 0 ||
    receipt.rolledBack
  );
}

export interface ApplyHistoryTargetFailure {
  logicalTarget: string;
  receipt: ApplyHistoryReceipt;
  ledgerIndex: number;
  appliedAtMs: number;
}

/**
 * Select the logical targets that still carry an unsuperseded failure.
 *
 * A failed receipt is superseded only by a LATER receipt in the removal
 * lineage that succeeded; a later proposal-only receipt never clears the
 * failure because it changed nothing. Each logical target is counted at most
 * once so one broken target cannot inflate the failure count.
 */
export function selectFailedApplyHistoryTargets(
  receipts: readonly ApplyHistoryReceipt[],
  logicalTargetFor: (receipt: ApplyHistoryReceipt) => string = (receipt) => receipt.target
): ApplyHistoryTargetFailure[] {
  const ordered = receipts.map((receipt, ledgerIndex) => {
    const appliedAtMs = parseRemovalEvidenceTimestamp(receipt.appliedAt);
    if (appliedAtMs === null) {
      throw new ConsentValidationError(
        'CONSENT_SCHEMA_INVALID',
        'Apply receipt appliedAt must be a valid ISO-8601 timestamp.'
      );
    }
    return { receipt, ledgerIndex, appliedAtMs };
  });

  const failuresByTarget = new Map<string, OrderedApplyHistoryReceipt[]>();
  for (const entry of ordered) {
    if (!applyHistoryReceiptIndicatesFailure(entry.receipt)) continue;
    const logicalTarget = logicalTargetFor(entry.receipt);
    const existing = failuresByTarget.get(logicalTarget);
    if (existing) existing.push(entry);
    else failuresByTarget.set(logicalTarget, [entry]);
  }

  const failedTargets: ApplyHistoryTargetFailure[] = [];
  for (const [logicalTarget, failures] of failuresByTarget) {
    const superseding = ordered.filter(
      (entry) =>
        logicalTargetFor(entry.receipt) === logicalTarget &&
        applyHistoryReceiptIsRemovalLineage(entry.receipt) &&
        !applyHistoryReceiptIndicatesFailure(entry.receipt)
    );
    const unsuperseded = failures.filter(
      (failure) =>
        !superseding.some(
          (candidate) =>
            candidate.appliedAtMs > failure.appliedAtMs ||
            (candidate.appliedAtMs === failure.appliedAtMs && candidate.ledgerIndex > failure.ledgerIndex)
        )
    );
    if (unsuperseded.length === 0) continue;
    // Report the latest unsuperseded failure for the target.
    const latest = unsuperseded.reduce((best, candidate) =>
      candidate.appliedAtMs > best.appliedAtMs ||
      (candidate.appliedAtMs === best.appliedAtMs && candidate.ledgerIndex > best.ledgerIndex)
        ? candidate
        : best
    );
    failedTargets.push({ logicalTarget, receipt: latest.receipt, ledgerIndex: latest.ledgerIndex, appliedAtMs: latest.appliedAtMs });
  }

  return failedTargets.sort((left, right) =>
    compareOrderedApplyHistoryReceipts(right, left)
  );
}

function isValidRemovedModelEvidence(item: unknown): item is RemovedModelReceiptEvidence {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return false;
  const m = item as Record<string, unknown>;
  return (
    typeof m['provider'] === 'string' &&
    typeof m['modelId'] === 'string' &&
    (m['inProviderCatalog'] === null || typeof m['inProviderCatalog'] === 'boolean') &&
    (m['removalPath'] === undefined ||
      m['removalPath'] === 'absence-only' ||
      m['removalPath'] === 'official-notice') &&
    (m['firstObservedAbsentAt'] === undefined ||
      m['firstObservedAbsentAt'] === null ||
      typeof m['firstObservedAbsentAt'] === 'string') &&
    (m['removedAt'] === undefined || typeof m['removedAt'] === 'string') &&
    (m['removalSettleMs'] === undefined ||
      m['removalSettleMs'] === null ||
      (typeof m['removalSettleMs'] === 'number' && Number.isFinite(m['removalSettleMs']))) &&
    (m['qualifyingScanCount'] === undefined ||
      (typeof m['qualifyingScanCount'] === 'number' &&
        Number.isSafeInteger(m['qualifyingScanCount']) &&
        m['qualifyingScanCount'] >= 0)) &&
    (m['officialDomainVerified'] === undefined ||
      typeof m['officialDomainVerified'] === 'boolean') &&
    (m['officialPublishedAt'] === undefined ||
      m['officialPublishedAt'] === null ||
      typeof m['officialPublishedAt'] === 'string') &&
    (m['officialShutdownDate'] === undefined ||
      m['officialShutdownDate'] === null ||
      typeof m['officialShutdownDate'] === 'string') &&
    (m['syntheticNotice'] === undefined || typeof m['syntheticNotice'] === 'boolean') &&
    (m['detectionEvidenceId'] === undefined || (typeof m['detectionEvidenceId'] === 'string' && m['detectionEvidenceId'].length > 0)) &&
    (m['detectionEpisodeId'] === undefined || (typeof m['detectionEpisodeId'] === 'string' && m['detectionEpisodeId'].length > 0)) &&
    (m['sourceUrl'] === undefined || (typeof m['sourceUrl'] === 'string' && m['sourceUrl'].length > 0)) &&
    (m['sourceRecordId'] === undefined || (typeof m['sourceRecordId'] === 'string' && m['sourceRecordId'].length > 0)) &&
    (m['sourceLineageId'] === undefined || (typeof m['sourceLineageId'] === 'string' && m['sourceLineageId'].length > 0))
  );
}

export function parseRemovalEvidenceTimestamp(value: unknown): number | null {
  if (
    typeof value !== 'string' ||
    !/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2}))?$/.test(value)
  ) return null;

  const calendarDate = Date.parse(value.slice(0, 10));
  const time = Date.parse(value);
  return Number.isFinite(time) &&
    Number.isFinite(calendarDate) &&
    new Date(calendarDate).toISOString().slice(0, 10) === value.slice(0, 10)
    ? time
    : null;
}

/** Validate C48 receipt chronology and return the timestamp-derived duration. */
export function deriveRemovalSettlementMs(
  evidence: RemovedModelReceiptEvidence,
  appliedAt: string,
  options: { allowSyntheticFixture?: boolean } = {}
): number | null {
  const firstObservedMs = parseRemovalEvidenceTimestamp(evidence.firstObservedAbsentAt);
  const removedMs = parseRemovalEvidenceTimestamp(evidence.removedAt);
  const appliedMs = parseRemovalEvidenceTimestamp(appliedAt);
  if (
    firstObservedMs === null ||
    removedMs === null ||
    removedMs !== appliedMs ||
    removedMs < firstObservedMs ||
    evidence.removalSettleMs !== removedMs - firstObservedMs
  ) return null;

  if (evidence.removalPath === 'official-notice') {
    const publishedMs = parseRemovalEvidenceTimestamp(evidence.officialPublishedAt);
    const shutdownMs = parseRemovalEvidenceTimestamp(evidence.officialShutdownDate);
    if (
      evidence.officialDomainVerified !== true ||
      (evidence.syntheticNotice !== false &&
        !(options.allowSyntheticFixture === true && evidence.syntheticNotice === true)) ||
      (evidence.officialPublishedAt != null && (publishedMs === null || publishedMs > removedMs)) ||
      (evidence.officialShutdownDate != null && (shutdownMs === null || shutdownMs > removedMs)) ||
      (publishedMs === null && shutdownMs === null)
    ) return null;
  }
  return removedMs - firstObservedMs;
}

function isValidReceiptShape(item: unknown): item is ApplyHistoryReceipt {
  if (!item || typeof item !== 'object') return false;
  const r = item as Record<string, unknown>;
  return (
    typeof r['receiptId'] === 'string' &&
    r['receiptId'].length >= 8 &&
    typeof r['target'] === 'string' &&
    r['target'].length >= 3 &&
    typeof r['planHash'] === 'string' &&
    typeof r['appliedAt'] === 'string' &&
    parseRemovalEvidenceTimestamp(r['appliedAt']) !== null &&
    (r['appliedAtLevel'] === 'propose' || r['appliedAtLevel'] === 'auto-safe') &&
    (r['authorizedVia'] === 'standing-consent' ||
      r['authorizedVia'] === 'approval-token' ||
      r['authorizedVia'] === 'interactive-tty' ||
      r['authorizedVia'] === 'legacy-grant' ||
      r['authorizedVia'] === 'non-interactive') &&
    typeof r['success'] === 'boolean' &&
    typeof r['readBackVerified'] === 'boolean' &&
    typeof r['readBackLevel'] === 'string' &&
    typeof r['rolledBack'] === 'boolean' &&
    typeof r['snapshotOrBackupRef'] === 'string' &&
    (r['removedModels'] === undefined ||
      (Array.isArray(r['removedModels']) && r['removedModels'].every(isValidRemovedModelEvidence))) &&
    (r['rollbackVerified'] === undefined ||
      (typeof r['rollbackVerified'] === 'boolean' &&
        typeof r['rollbackBeforeDigest'] === 'string' &&
        typeof r['rollbackAfterDigest'] === 'string' &&
        /^[0-9a-f]{64}$/i.test(r['rollbackBeforeDigest']) &&
        /^[0-9a-f]{64}$/i.test(r['rollbackAfterDigest']) &&
        r['rollbackVerified'] === (r['rollbackBeforeDigest'] === r['rollbackAfterDigest'])))
    &&
    // Provenance fields are optional (legacy writers such as maintain/mcp-server omit them),
    // but must be well-formed whenever present.
    (r['build'] === undefined || (typeof r['build'] === 'string' && r['build'].length > 0)) &&
    (r['operation'] === undefined ||
      (typeof r['operation'] === 'string' && r['operation'].length > 0)) &&
    (r['source'] === undefined || (typeof r['source'] === 'string' && r['source'].length > 0)) &&
    (r['sourceOrigin'] === undefined ||
      r['sourceOrigin'] === 'verified' ||
      r['sourceOrigin'] === 'unverified')
  );
}

/**
 * Strictly read-only load of `<stateDir>/apply-history.json`.
 * Never creates files, directories, or signing keys.
 */
export function readApplyHistory(explicitStateDir?: string | undefined): ReadApplyHistoryResult {
  const stateDir = resolveControlStateDir(explicitStateDir);
  const historyPath = path.join(stateDir, APPLY_HISTORY_FILENAME);
  if (!fs.existsSync(historyPath)) {
    return {
      present: false,
      valid: true,
      receipts: [],
    };
  }

  const signingKey = readConsentSigningKeyIfPresent(stateDir);
  if (!signingKey) {
    return {
      present: true,
      valid: false,
      errorCode: 'CONSENT_HMAC_INVALID',
      receipts: [],
    };
  }

  try {
    const raw = fs.readFileSync(historyPath, 'utf8');
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      parsed['version'] !== 1 ||
      typeof parsed['updatedAt'] !== 'string' ||
      !Array.isArray(parsed['receipts']) ||
      typeof parsed['hmacSha256'] !== 'string'
    ) {
      return {
        present: true,
        valid: false,
        errorCode: 'CONSENT_SCHEMA_INVALID',
        receipts: [],
      };
    }

    const receiptsRaw = parsed['receipts'] as unknown[];
    if (!receiptsRaw.every(isValidReceiptShape)) {
      return {
        present: true,
        valid: false,
        errorCode: 'CONSENT_SCHEMA_INVALID',
        receipts: [],
      };
    }

    const receiptIds = new Set<string>();
    for (const receipt of receiptsRaw) {
      const receiptId = (receipt as ApplyHistoryReceipt).receiptId;
      if (receiptIds.has(receiptId)) {
        return {
          present: true,
          valid: false,
          errorCode: 'CONSENT_SCHEMA_INVALID',
          receipts: [],
        };
      }
      receiptIds.add(receiptId);
    }

    const canonicalPayload = canonicalJsonStringify({
      version: 1,
      updatedAt: parsed['updatedAt'],
      receipts: receiptsRaw,
    });

    if (!verifyHmacSha256Hex(signingKey, canonicalPayload, parsed['hmacSha256'])) {
      return {
        present: true,
        valid: false,
        errorCode: 'CONSENT_HMAC_INVALID',
        receipts: [],
      };
    }

    return {
      present: true,
      valid: true,
      updatedAt: parsed['updatedAt'],
      receipts: receiptsRaw as ApplyHistoryReceipt[],
    };
  } catch {
    return {
      present: true,
      valid: false,
      errorCode: 'CONSENT_SCHEMA_INVALID',
      receipts: [],
    };
  }
}

export type AppendApplyReceiptInput = Omit<ApplyHistoryReceipt, 'receiptId'> & {
  receiptId?: string | undefined;
};

/**
 * Appends a signed `ApplyHistoryReceipt` to `<stateDir>/apply-history.json`
 * (capped to newest 500 receipts).
 */
export function appendApplyReceipt(
  explicitStateDir: string | undefined,
  input: AppendApplyReceiptInput,
  options: {
    allowSyntheticFixture?: boolean | undefined;
    allowLegacyOmitProvenance?: boolean | undefined;
  } = {}
): ApplyHistoryReceipt {
  const stateDir = resolveControlStateDir(explicitStateDir);
  const inTmpDir = isPathInsideDir(
    resolveDeepCanonicalPath(stateDir),
    resolveDeepCanonicalPath(os.tmpdir())
  );
  const allowSyntheticFixture = options.allowSyntheticFixture === true && inTmpDir;
  const allowLegacyOmitProvenance = options.allowLegacyOmitProvenance === true && inTmpDir;

  if (!allowLegacyOmitProvenance) {
    if (
      typeof input.build !== 'string' ||
      input.build.trim().length === 0 ||
      typeof input.operation !== 'string' ||
      input.operation.trim().length === 0 ||
      typeof input.source !== 'string' ||
      input.source.trim().length === 0 ||
      (input.sourceOrigin !== 'verified' && input.sourceOrigin !== 'unverified')
    ) {
      throw new ConsentValidationError(
        'CONSENT_SCHEMA_INVALID',
        'New apply receipt requires non-empty provenance fields (build, operation, source) and valid sourceOrigin (verified | unverified).'
      );
    }
  } else {
    if (
      (input.build !== undefined && (typeof input.build !== 'string' || input.build.length === 0)) ||
      (input.operation !== undefined &&
        (typeof input.operation !== 'string' || input.operation.length === 0)) ||
      (input.source !== undefined && (typeof input.source !== 'string' || input.source.length === 0)) ||
      (input.sourceOrigin !== undefined &&
        input.sourceOrigin !== 'verified' &&
        input.sourceOrigin !== 'unverified')
    ) {
      throw new ConsentValidationError(
        'CONSENT_SCHEMA_INVALID',
        'Apply receipt provenance fields must be well-formed when provided.'
      );
    }
  }
  if (parseRemovalEvidenceTimestamp(input.appliedAt) === null) {
    throw new ConsentValidationError(
      'CONSENT_SCHEMA_INVALID',
      'Apply receipt appliedAt must be a valid ISO-8601 timestamp.'
    );
  }
  for (const evidence of input.removedModels ?? []) {
    if (
      !isValidRemovedModelEvidence(evidence) ||
      (evidence.removalPath !== undefined &&
        (deriveRemovalSettlementMs(evidence, input.appliedAt, { allowSyntheticFixture }) === null ||
          evidence.qualifyingScanCount === undefined))
    ) {
      throw new ConsentValidationError(
        'CONSENT_SCHEMA_INVALID',
        'Removal settlement evidence has invalid timestamps, duration, or scan count.'
      );
    }
  }
  const existing = readApplyHistory(stateDir);
  if (existing.present && !existing.valid) {
    throw new ConsentValidationError(
      existing.errorCode ?? 'CONSENT_HMAC_INVALID',
      `Apply history ledger (<stateDir>/apply-history.json) failed integrity verification (${existing.errorCode ?? 'CONSENT_HMAC_INVALID'}).`
    );
  }
  const signingKey = ensureConsentSigningKey(stateDir);
  const baseReceipts = existing.receipts;

  const receipt: ApplyHistoryReceipt = {
    receiptId:
      typeof input.receiptId === 'string' && input.receiptId.trim().length >= 8
        ? input.receiptId.trim()
        : crypto.randomBytes(16).toString('hex'),
    target: input.target.trim(),
    planHash: input.planHash,
    appliedAt: input.appliedAt,
    appliedAtLevel: input.appliedAtLevel,
    authorizedVia: input.authorizedVia,
    success: input.success,
    readBackVerified: input.readBackVerified,
    readBackLevel: input.readBackLevel,
    rolledBack: input.rolledBack,
    snapshotOrBackupRef: input.snapshotOrBackupRef,
    ...(input.build !== undefined ? { build: input.build } : {}),
    ...(input.operation !== undefined ? { operation: input.operation } : {}),
    ...(input.source !== undefined ? { source: input.source } : {}),
    ...(input.sourceOrigin !== undefined ? { sourceOrigin: input.sourceOrigin } : {}),
    ...(input.preDigest !== undefined ? { preDigest: input.preDigest } : {}),
    ...(input.postDigest !== undefined ? { postDigest: input.postDigest } : {}),
    ...(input.removedModels !== undefined ? { removedModels: input.removedModels } : {}),
  };

  const receipts = [...baseReceipts, receipt].slice(-MAX_APPLY_HISTORY_RECEIPTS);
  const updatedAt = new Date().toISOString();
  const canonicalPayload = canonicalJsonStringify({
    version: 1,
    updatedAt,
    receipts,
  });
  const hmacSha256 = computeHmacSha256Hex(signingKey, canonicalPayload);

  const filePayload: ApplyHistoryFile = {
    version: 1,
    updatedAt,
    receipts,
    hmacSha256,
  };
  const historyPath = path.join(stateDir, APPLY_HISTORY_FILENAME);
  atomicWriteFileSync(historyPath, `${JSON.stringify(filePayload, null, 2)}\n`, { mode: 0o600 });
  return receipt;
}

/**
 * Marks matching non-rolled-back receipt(s) in `<stateDir>/apply-history.json` as
 * `rolledBack: true` and re-signs the file with HMAC-SHA256.
 *
 * When rolling back to an earlier snapshot/backup ref, also invalidates every
 * receipt recorded from that ref onward in the append-only ledger (and
 * receipts at or after `appliedAtOrAfter` when rolling back to a manual pre-pilot
 * snapshot that has no direct apply receipt).
 *
 * Read-safe when `apply-history.json` does not exist (returns `0` without creating files).
 * Fails closed with `ConsentValidationError` if `apply-history.json` is tampered/corrupt.
 */
export function markApplyReceiptRolledBack(
  explicitStateDir: string | undefined,
  criteria: {
    target?: string | undefined;
    targetPrefix?: string | undefined;
    snapshotOrBackupRef?: string | undefined;
    appliedAtOrAfter?: string | undefined;
    verifyRollback?: ((receipt: ApplyHistoryReceipt) =>
      { beforeDigest: string; afterDigest: string } | undefined) | undefined;
  }
): number {
  const stateDir = resolveControlStateDir(explicitStateDir);
  const existing = readApplyHistory(stateDir);
  if (!existing.present) {
    return 0;
  }
  if (!existing.valid) {
    throw new ConsentValidationError(
      existing.errorCode ?? 'CONSENT_HMAC_INVALID',
      `Apply history ledger (<stateDir>/apply-history.json) failed integrity verification (${existing.errorCode ?? 'CONSENT_HMAC_INVALID'}).`
    );
  }

  const normalizedTarget = criteria.target?.trim();
  const normalizedPrefix = criteria.targetPrefix?.trim();
  const normalizedRef = criteria.snapshotOrBackupRef?.trim();
  const rawCutoff = criteria.appliedAtOrAfter?.trim();
  const cutoffMs = rawCutoff ? Date.parse(rawCutoff) : Number.NaN;
  const hasCutoff = Number.isFinite(cutoffMs);
  const foldCase = process.platform === 'win32' || process.platform === 'darwin';
  const normPathOrRef = (v: string): string => {
    const resolved = v.includes('/') || v.includes('\\') ? path.resolve(v) : v;
    return foldCase ? resolved.toLowerCase() : resolved;
  };

  const matchesScope = (r: ApplyHistoryReceipt): boolean =>
    (normalizedTarget ? r.target === normalizedTarget : true) &&
    (normalizedPrefix ? r.target.startsWith(normalizedPrefix) : true);

  const markRestored = (receipt: ApplyHistoryReceipt): ApplyHistoryReceipt => {
    const verification = criteria.verifyRollback?.(receipt);
    if (!verification) return { ...receipt, rolledBack: true };
    const { beforeDigest, afterDigest } = verification;
    return {
      ...receipt,
      rolledBack: true,
      rollbackVerified: beforeDigest === afterDigest,
      rollbackBeforeDigest: beforeDigest,
      rollbackAfterDigest: afterDigest,
    };
  };

  const normRef = normalizedRef ? normPathOrRef(normalizedRef) : undefined;
  const orderedReceipts = existing.receipts.map((receipt, ledgerIndex) => {
    const appliedAtMs = parseRemovalEvidenceTimestamp(receipt.appliedAt);
    if (appliedAtMs === null) {
      throw new ConsentValidationError(
        'CONSENT_SCHEMA_INVALID',
        'Apply receipt appliedAt must be a valid ISO-8601 timestamp.'
      );
    }
    return { receipt, ledgerIndex, appliedAtMs };
  });
  const scopedExactReceipts = normRef
    ? orderedReceipts.filter(
        (entry) =>
          matchesScope(entry.receipt) &&
          normPathOrRef(entry.receipt.snapshotOrBackupRef) === normRef
      )
    : [];
  const anyExactReceipts = normRef
    ? orderedReceipts.filter(
        (entry) => normPathOrRef(entry.receipt.snapshotOrBackupRef) === normRef
      )
    : [];
  /**
   * The ledger is append-only and HMAC-signed, so its order is the authoritative
   * sequence of operations. `appliedAt` is self-reported and may be synthetic
   * (isolated fixtures) or skewed, therefore the rollback window follows the
   * ledger order instead of the receipt timestamp.
   *
   * The pivot is the FIRST receipt that used the snapshot/backup ref: restoring
   * that ref invalidates every apply recorded from that point onward.
   */
  const pivot = scopedExactReceipts[0] ?? anyExactReceipts[0];

  let updatedCount = 0;
  let finalReceipts = existing.receipts;

  if (normRef) {
    if (pivot) {
      finalReceipts = orderedReceipts.map((orderedReceipt) => {
        const receipt = orderedReceipt.receipt;
        if (receipt.rolledBack || !matchesScope(receipt)) return receipt;
        const atOrAfterPivot = orderedReceipt.ledgerIndex >= pivot.ledgerIndex;
        const afterCutoff =
          hasCutoff && orderedReceipt.appliedAtMs > cutoffMs;
        if (atOrAfterPivot || afterCutoff) {
          updatedCount += 1;
          return markRestored(receipt);
        }
        return receipt;
      });
    } else if (hasCutoff) {
      finalReceipts = existing.receipts.map((receipt) => {
        if (receipt.rolledBack || !matchesScope(receipt)) return receipt;
        const appliedMs = Date.parse(receipt.appliedAt);
        if (Number.isFinite(appliedMs) && appliedMs >= cutoffMs) {
          updatedCount += 1;
          return markRestored(receipt);
        }
        return receipt;
      });
    }
  } else {
    finalReceipts = existing.receipts.map((r) => {
      if (r.rolledBack || !matchesScope(r)) return r;
      const appliedMs = Date.parse(r.appliedAt);
      if (!hasCutoff || (Number.isFinite(appliedMs) && appliedMs >= cutoffMs)) {
        updatedCount += 1;
        return markRestored(r);
      }
      return r;
    });
  }

  // Fallback for harness rollback when backup path was overridden (e.g. pre-pilot backup):
  // if target matched active receipts even though backup ref differed, mark target receipts rolled back.
  if (updatedCount === 0 && normalizedTarget && normRef && !hasCutoff) {
    finalReceipts = existing.receipts.map((r) => {
      if (!r.rolledBack && r.target === normalizedTarget) {
        updatedCount += 1;
        return markRestored(r);
      }
      return r;
    });
  }

  if (updatedCount === 0) {
    return 0;
  }

  const signingKey = ensureConsentSigningKey(stateDir);
  const updatedAt = new Date().toISOString();
  const canonicalPayload = canonicalJsonStringify({
    version: 1,
    updatedAt,
    receipts: finalReceipts,
  });
  const hmacSha256 = computeHmacSha256Hex(signingKey, canonicalPayload);
  const filePayload: ApplyHistoryFile = {
    version: 1,
    updatedAt,
    receipts: finalReceipts,
    hmacSha256,
  };
  const historyPath = path.join(stateDir, APPLY_HISTORY_FILENAME);
  atomicWriteFileSync(historyPath, `${JSON.stringify(filePayload, null, 2)}\n`, { mode: 0o600 });
  return updatedCount;
}

/**
 * Strictly read-only search for the newest verified, non-rolled-back `propose` receipt
 * for `target` inside an HMAC-valid `apply-history.json`.
 */
export function findVerifiedProposeReceipt(
  explicitStateDir: string | undefined,
  target: string
): ApplyHistoryReceipt | null {
  const normalizedTarget = target.trim();
  const hist = readApplyHistory(explicitStateDir);
  if (!hist.valid) {
    return null;
  }
  for (let i = hist.receipts.length - 1; i >= 0; i--) {
    const r = hist.receipts[i]!;
    if (
      r.target === normalizedTarget &&
      r.appliedAtLevel === 'propose' &&
      r.authorizedVia !== 'standing-consent' &&
      r.success === true &&
      r.readBackVerified === true &&
      r.rolledBack === false
    ) {
      return r;
    }
  }
  return null;
}

/**
 * C45 §3.2 Hard Promotion Gate:
 * Asserts `target` has at least 1 verified, non-rolled-back `propose` receipt
 * in an HMAC-valid `<stateDir>/apply-history.json`.
 */
export function assertEligibleForAutoSafe(
  explicitStateDir: string | undefined,
  target: string
): ApplyHistoryReceipt {
  const receipt = findVerifiedProposeReceipt(explicitStateDir, target);
  if (!receipt) {
    throw new ConsentValidationError(
      'AUTO_SAFE_PROMOTION_DENIED',
      `Target '${target}' cannot enter 'auto-safe': requires at least 1 successful, read-back verified, non-rolled-back 'propose' apply receipt in HMAC-valid apply-history.json (C45 §3.2).`
    );
  }
  return receipt;
}

/**
 * Hoàn tất một biên nhận ý định ghi đã được append trước đó: cập nhật
 * `success`, `readBackVerified`, `readBackLevel`, `postDigest`,
 * `snapshotOrBackupRef` rồi re-sign ledger. Dùng sau khi DB đã ghi xong.
 * Ném lỗi nếu ledger không tồn tại, không hợp lệ, hoặc không tìm thấy receiptId.
 */
export function completeApplyReceipt(
  explicitStateDir: string | undefined,
  receiptId: string,
  updates: Partial<
    Pick<
      ApplyHistoryReceipt,
      'success' | 'readBackVerified' | 'readBackLevel' | 'postDigest' | 'preDigest' | 'rolledBack' | 'removedModels'
    >
  > & { snapshotOrBackupRef?: string | undefined },
  options: { allowSyntheticFixture?: boolean | undefined } = {}
): ApplyHistoryReceipt {
  const stateDir = resolveControlStateDir(explicitStateDir);
  const allowSyntheticFixture =
    options.allowSyntheticFixture === true &&
    isPathInsideDir(resolveDeepCanonicalPath(stateDir), resolveDeepCanonicalPath(os.tmpdir()));
  const existing = readApplyHistory(stateDir);
  if (!existing.present) {
    throw new ConsentValidationError(
      'CONSENT_SCHEMA_INVALID',
      `Apply history ledger not present; cannot complete receipt ${receiptId}`
    );
  }
  if (!existing.valid) {
    throw new ConsentValidationError(
      existing.errorCode ?? 'CONSENT_HMAC_INVALID',
      `Apply history ledger failed integrity verification; cannot complete receipt ${receiptId}`
    );
  }
  const idx = existing.receipts.findIndex((r) => r.receiptId === receiptId);
  if (idx === -1) {
    throw new ConsentValidationError(
      'CONSENT_SCHEMA_INVALID',
      `Apply receipt ${receiptId} not found in ledger`
    );
  }
  const receipt = existing.receipts[idx]!;
  if (updates.removedModels !== undefined) {
    for (const evidence of updates.removedModels) {
      if (
        !isValidRemovedModelEvidence(evidence) ||
        (evidence.removalPath !== undefined &&
          (deriveRemovalSettlementMs(evidence, receipt.appliedAt, { allowSyntheticFixture }) === null ||
            evidence.qualifyingScanCount === undefined))
      ) {
        throw new ConsentValidationError(
          'CONSENT_SCHEMA_INVALID',
          'Removal settlement evidence has invalid timestamps, duration, or scan count.'
        );
      }
    }
  }
  const updated: ApplyHistoryReceipt = {
    ...receipt,
    ...(updates.success !== undefined ? { success: updates.success } : {}),
    ...(updates.readBackVerified !== undefined ? { readBackVerified: updates.readBackVerified } : {}),
    ...(updates.readBackLevel !== undefined ? { readBackLevel: updates.readBackLevel } : {}),
    ...(updates.rolledBack !== undefined ? { rolledBack: updates.rolledBack } : {}),
    ...(updates.preDigest !== undefined ? { preDigest: updates.preDigest } : {}),
    ...(updates.postDigest !== undefined ? { postDigest: updates.postDigest } : {}),
    ...(updates.removedModels !== undefined ? { removedModels: updates.removedModels } : {}),
    snapshotOrBackupRef:
      updates.snapshotOrBackupRef ?? receipt.snapshotOrBackupRef,
  };
  const receipts = [...existing.receipts];
  receipts[idx] = updated;
  const updatedAt = new Date().toISOString();
  const signingKey = ensureConsentSigningKey(stateDir);
  const canonicalPayload = canonicalJsonStringify({
    version: 1,
    updatedAt,
    receipts,
  });
  const hmacSha256 = computeHmacSha256Hex(signingKey, canonicalPayload);
  const filePayload: ApplyHistoryFile = {
    version: 1,
    updatedAt,
    receipts,
    hmacSha256,
  };
  const historyPath = path.join(stateDir, APPLY_HISTORY_FILENAME);
  atomicWriteFileSync(
    historyPath,
    `${JSON.stringify(filePayload, null, 2)}\n`,
    { mode: 0o600 }
  );
  return updated;
}
