import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ConsentValidationError,
  appendApplyReceipt,
  canonicalJsonStringify,
  computeHmacSha256Hex,
  markApplyReceiptRolledBack,
  readApplyHistory,
  readConsentSigningKeyIfPresent,
  selectFailedApplyHistoryTargets,
  selectLatestApplyHistoryReceipts,
} from '../src/index.js';

const tempDirs: string[] = [];

function makeTmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeSignedHistory(stateDir: string, receipts: unknown[]): void {
  const historyPath = path.join(stateDir, 'apply-history.json');
  const signingKey = readConsentSigningKeyIfPresent(stateDir);
  if (!signingKey) throw new Error('Expected apply-history signing key.');

  const updatedAt = new Date().toISOString();
  const canonicalPayload = canonicalJsonStringify({ version: 1, updatedAt, receipts });
  const hmacSha256 = computeHmacSha256Hex(signingKey, canonicalPayload);
  fs.writeFileSync(
    historyPath,
    `${JSON.stringify({ version: 1, updatedAt, receipts, hmacSha256 }, null, 2)}\n`,
    'utf8'
  );
}

function appendBasicReceipt(stateDir: string, receiptId = 'receipt-id-0001'): void {
  appendApplyReceipt(stateDir, {
      build: 'test@1.0.0',
      operation: 'test-fixture',
      source: 'vitest',
      sourceOrigin: 'verified',
    receiptId,
    target: 'router:nine/rs-pilot',
    planHash: 'plan-hash-0001',
    appliedAt: '2026-11-29T01:00:00.000Z',
    appliedAtLevel: 'propose',
    authorizedVia: 'interactive-tty',
    success: true,
    readBackVerified: true,
    readBackLevel: 'db-only',
    rolledBack: false,
    snapshotOrBackupRef: 'snapshot-0001',
  });
}

function appendOrderedReceipt(
  stateDir: string,
  receiptId: string,
  target: string,
  appliedAt: string,
  rolledBack = false
): void {
  appendApplyReceipt(stateDir, {
      build: 'test@1.0.0',
      operation: 'test-fixture',
      source: 'vitest',
      sourceOrigin: 'verified',
    receiptId,
    target,
    planHash: `plan-hash-${receiptId}`,
    appliedAt,
    appliedAtLevel: 'propose',
    authorizedVia: 'interactive-tty',
    success: true,
    readBackVerified: true,
    readBackLevel: 'db-only',
    rolledBack,
    snapshotOrBackupRef: `snapshot-${receiptId}`,
  });
}

function appendRemovalReceipt(
  stateDir: string,
  receiptId: string,
  target: string,
  appliedAt: string,
  firstObservedAbsentAt: string
): void {
  const removalSettleMs = Date.parse(appliedAt) - Date.parse(firstObservedAbsentAt);
  appendApplyReceipt(stateDir, {
      build: 'test@1.0.0',
      operation: 'test-fixture',
      source: 'vitest',
      sourceOrigin: 'verified',
    receiptId,
    target,
    planHash: `plan-hash-${receiptId}`,
    appliedAt,
    appliedAtLevel: 'auto-safe',
    authorizedVia: 'standing-consent',
    success: true,
    readBackVerified: true,
    readBackLevel: 'db-only',
    rolledBack: false,
    snapshotOrBackupRef: `snapshot-${receiptId}`,
    removedModels: [
      {
        provider: 'openai',
        modelId: 'gpt-4o-legacy',
        inProviderCatalog: false,
        removalPath: 'absence-only',
        firstObservedAbsentAt,
        removedAt: appliedAt,
        removalSettleMs,
        qualifyingScanCount: 3,
        detectionEvidenceId: `evidence-${receiptId}`,
        detectionEpisodeId: `episode-${receiptId}`,
      },
    ],
  });
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
  }
});

interface FailureReceiptOptions {
  success?: boolean;
  readBackVerified?: boolean;
  appliedAtLevel?: 'propose' | 'auto-safe';
  removal?: boolean;
}

/**
 * Appends one receipt with configurable failure semantics. A removal receipt
 * carries settlement evidence, so it belongs to the removal lineage that can
 * supersede an earlier failure.
 */
function appendFailureReceipt(
  stateDir: string,
  receiptId: string,
  target: string,
  appliedAt: string,
  options: FailureReceiptOptions = {}
): void {
  const removal = options.removal === true;
  const firstObservedAbsentAt = '2026-11-25T10:00:00.000Z';
  appendApplyReceipt(stateDir, {
      build: 'test@1.0.0',
      operation: 'test-fixture',
      source: 'vitest',
      sourceOrigin: 'verified',
    receiptId,
    target,
    planHash: `plan-hash-${receiptId}`,
    appliedAt,
    appliedAtLevel: options.appliedAtLevel ?? (removal ? 'auto-safe' : 'propose'),
    authorizedVia: 'standing-consent',
    success: options.success ?? true,
    readBackVerified: options.readBackVerified ?? true,
    readBackLevel: 'db-only',
    rolledBack: false,
    snapshotOrBackupRef: `snapshot-${receiptId}`,
    ...(removal
      ? {
          removedModels: [
            {
              provider: 'openai',
              modelId: 'gpt-4o-legacy',
              inProviderCatalog: false,
              removalPath: 'absence-only' as const,
              firstObservedAbsentAt,
              removedAt: appliedAt,
              removalSettleMs: Date.parse(appliedAt) - Date.parse(firstObservedAbsentAt),
              qualifyingScanCount: 3,
              detectionEvidenceId: `evidence-${receiptId}`,
              detectionEpisodeId: `episode-${receiptId}`,
            },
          ],
        }
      : {}),
  });
}

describe('C48 apply-history ledger integrity', () => {
  it('rejects a ledger that contains duplicate receipt IDs even when its HMAC is valid', () => {
    const stateDir = makeTmpDir('rs-c48-duplicate-receipt-');
    appendBasicReceipt(stateDir, 'duplicate-receipt-id');
    const history = JSON.parse(
      fs.readFileSync(path.join(stateDir, 'apply-history.json'), 'utf8')
    ) as { receipts: unknown[] };
    writeSignedHistory(stateDir, [history.receipts[0], history.receipts[0]]);

    const result = readApplyHistory(stateDir);

    expect(result.present).toBe(true);
    expect(result.valid).toBe(false);
    expect(result.errorCode).toBe('CONSENT_SCHEMA_INVALID');
    expect(result.receipts).toEqual([]);
  });

  it('rejects a signed receipt whose appliedAt timestamp cannot be parsed', () => {
    const stateDir = makeTmpDir('rs-c48-invalid-applied-at-');
    appendBasicReceipt(stateDir);
    const history = JSON.parse(
      fs.readFileSync(path.join(stateDir, 'apply-history.json'), 'utf8')
    ) as { receipts: Array<Record<string, unknown>> };
    history.receipts[0]!['appliedAt'] = 'not-a-timestamp';
    writeSignedHistory(stateDir, history.receipts);

    const result = readApplyHistory(stateDir);

    expect(result.present).toBe(true);
    expect(result.valid).toBe(false);
    expect(result.errorCode).toBe('CONSENT_SCHEMA_INVALID');
    expect(result.receipts).toEqual([]);
  });

  it('fails closed when appending to an invalid ledger and preserves the original bytes', () => {
    const stateDir = makeTmpDir('rs-c48-invalid-ledger-append-');
    appendBasicReceipt(stateDir);
    const historyPath = path.join(stateDir, 'apply-history.json');
    const history = JSON.parse(fs.readFileSync(historyPath, 'utf8')) as {
      receipts: Array<Record<string, unknown>>;
    };
    history.receipts[0]!['appliedAt'] = 'not-a-timestamp';
    writeSignedHistory(stateDir, history.receipts);
    const before = fs.readFileSync(historyPath, 'utf8');

    expect(() => appendBasicReceipt(stateDir, 'receipt-id-0002')).toThrowError(
      ConsentValidationError
    );
    expect(fs.readFileSync(historyPath, 'utf8')).toBe(before);
    expect(readApplyHistory(stateDir).valid).toBe(false);
  });

  it('rejects an unparseable appliedAt before creating or replacing a ledger', () => {
    const stateDir = makeTmpDir('rs-c48-invalid-append-timestamp-');

    expect(() =>
      appendApplyReceipt(stateDir, {
      build: 'test@1.0.0',
      operation: 'test-fixture',
      source: 'vitest',
      sourceOrigin: 'verified',
        target: 'router:nine/rs-pilot',
        planHash: 'plan-hash-0001',
        appliedAt: 'not-a-timestamp',
        appliedAtLevel: 'propose',
        authorizedVia: 'interactive-tty',
        success: true,
        readBackVerified: true,
        readBackLevel: 'db-only',
        rolledBack: false,
        snapshotOrBackupRef: 'snapshot-0001',
      })
    ).toThrowError(ConsentValidationError);
    expect(fs.existsSync(path.join(stateDir, 'apply-history.json'))).toBe(false);
  });

  it('selects the latest receipt by appliedAt before ledger index', () => {
    const stateDir = makeTmpDir('rs-c48-latest-receipt-timestamp-');
    appendOrderedReceipt(
      stateDir,
      'receipt-newer-time',
      'router:nine/rs-pilot',
      '2026-11-29T02:00:00.000Z'
    );
    appendOrderedReceipt(
      stateDir,
      'receipt-older-time',
      'router:nine/rs-pilot',
      '2026-11-29T01:00:00.000Z'
    );

    const history = readApplyHistory(stateDir);
    const latest = selectLatestApplyHistoryReceipts(history.receipts);

    expect(latest).toHaveLength(1);
    expect(latest[0]?.receipt.receiptId).toBe('receipt-newer-time');
    expect(latest[0]?.ledgerIndex).toBe(0);
    expect(latest[0]?.appliedAtMs).toBe(Date.parse('2026-11-29T02:00:00.000Z'));
  });

  it('uses ledger index to break equal appliedAt timestamps', () => {
    const stateDir = makeTmpDir('rs-c48-latest-receipt-index-');
    appendOrderedReceipt(
      stateDir,
      'receipt-first-equal-time',
      'router:nine/rs-pilot',
      '2026-11-29T01:00:00.000Z'
    );
    appendOrderedReceipt(
      stateDir,
      'receipt-second-equal-time',
      'router:nine/rs-pilot',
      '2026-11-29T01:00:00.000Z'
    );

    const history = readApplyHistory(stateDir);
    const latest = selectLatestApplyHistoryReceipts(history.receipts);

    expect(latest).toHaveLength(1);
    expect(latest[0]?.receipt.receiptId).toBe('receipt-second-equal-time');
    expect(latest[0]?.ledgerIndex).toBe(1);
  });

  it('rolls back the pivot receipt and every receipt recorded after it in the ledger', () => {
    const stateDir = makeTmpDir('rs-c48-rollback-pivot-order-');
    appendOrderedReceipt(
      stateDir,
      'receipt-newer-time',
      'router:nine/rs-pilot',
      '2026-11-29T03:00:00.000Z'
    );
    appendOrderedReceipt(
      stateDir,
      'receipt-pivot',
      'router:nine/rs-pilot',
      '2026-11-29T02:00:00.000Z'
    );
    appendOrderedReceipt(
      stateDir,
      'receipt-older-time',
      'router:nine/rs-pilot',
      '2026-11-29T01:00:00.000Z'
    );

    const updatedCount = markApplyReceiptRolledBack(stateDir, {
      target: 'router:nine/rs-pilot',
      snapshotOrBackupRef: 'snapshot-receipt-pivot',
    });

    const receipts = readApplyHistory(stateDir).receipts;
    expect(updatedCount).toBe(2);
    expect(receipts.find((receipt) => receipt.receiptId === 'receipt-newer-time')?.rolledBack).toBe(false);
    expect(receipts.find((receipt) => receipt.receiptId === 'receipt-pivot')?.rolledBack).toBe(true);
    expect(receipts.find((receipt) => receipt.receiptId === 'receipt-older-time')?.rolledBack).toBe(true);
  });

  it('rolls back a later-appended receipt even when its appliedAt predates the pivot', () => {
    const stateDir = makeTmpDir('rs-c48-rollback-skewed-clock-');
    appendOrderedReceipt(
      stateDir,
      'receipt-pivot',
      'router:nine/rs-pilot',
      '2026-11-29T02:00:00.000Z'
    );
    appendOrderedReceipt(
      stateDir,
      'receipt-appended-later',
      'router:nine/rs-pilot',
      '2026-11-25T09:20:00.000Z'
    );

    const updatedCount = markApplyReceiptRolledBack(stateDir, {
      target: 'router:nine/rs-pilot',
      snapshotOrBackupRef: 'snapshot-receipt-pivot',
    });

    const receipts = readApplyHistory(stateDir).receipts;
    expect(updatedCount).toBe(2);
    expect(receipts.find((receipt) => receipt.receiptId === 'receipt-pivot')?.rolledBack).toBe(true);
    expect(receipts.find((receipt) => receipt.receiptId === 'receipt-appended-later')?.rolledBack).toBe(true);
  });

  it('keeps a receipt recorded before the pivot outside the rollback window', () => {
    const stateDir = makeTmpDir('rs-c48-removal-rollback-lineage-');
    appendOrderedReceipt(
      stateDir,
      'receipt-day0-promotion',
      'router:nine/rs-pilot',
      '2026-11-29T02:00:00.000Z'
    );
    appendRemovalReceipt(
      stateDir,
      'receipt-removal-pivot',
      'router:nine/rs-pilot',
      '2026-11-26T10:00:00.000Z',
      '2026-11-25T10:00:00.000Z'
    );
    appendRemovalReceipt(
      stateDir,
      'receipt-removal-later',
      'router:nine/rs-pilot',
      '2026-11-27T10:00:00.000Z',
      '2026-11-25T10:00:00.000Z'
    );

    const updatedCount = markApplyReceiptRolledBack(stateDir, {
      target: 'router:nine/rs-pilot',
      snapshotOrBackupRef: 'snapshot-receipt-removal-pivot',
    });

    const receipts = readApplyHistory(stateDir).receipts;
    expect(updatedCount).toBe(2);
    expect(
      receipts.find((receipt) => receipt.receiptId === 'receipt-day0-promotion')?.rolledBack
    ).toBe(false);
    expect(
      receipts.find((receipt) => receipt.receiptId === 'receipt-removal-pivot')?.rolledBack
    ).toBe(true);
    expect(
      receipts.find((receipt) => receipt.receiptId === 'receipt-removal-later')?.rolledBack
    ).toBe(true);
  });

  it('selects one latest receipt per logical target without pre-filtering rollback state', () => {
    const stateDir = makeTmpDir('rs-c48-latest-receipt-targets-');
    appendOrderedReceipt(
      stateDir,
      'receipt-router-old',
      'router:nine/rs-pilot',
      '2026-11-29T01:00:00.000Z'
    );
    appendOrderedReceipt(
      stateDir,
      'receipt-harness-new',
      'harness:rs-pilot',
      '2026-11-29T02:00:00.000Z'
    );
    appendOrderedReceipt(
      stateDir,
      'receipt-router-new-rolled-back',
      'router:nine/rs-pilot',
      '2026-11-29T03:00:00.000Z',
      true
    );

    const history = readApplyHistory(stateDir);
    const latest = selectLatestApplyHistoryReceipts(history.receipts);

    expect(latest.map((entry) => entry.receipt.receiptId)).toEqual([
      'receipt-router-new-rolled-back',
      'receipt-harness-new',
    ]);
  });

  it('reports only the latest unsuperseded failure per logical target', () => {
    const stateDir = makeTmpDir('rs-c48-failed-target-latest-');
    appendFailureReceipt(
      stateDir,
      'receipt-failure-early',
      'router:nine/rs-pilot',
      '2026-11-27T10:00:00.000Z',
      { success: false, removal: true }
    );
    appendFailureReceipt(
      stateDir,
      'receipt-failure-late',
      'router:nine/rs-pilot',
      '2026-11-28T10:00:00.000Z',
      { readBackVerified: false, removal: true }
    );

    const receipts = readApplyHistory(stateDir).receipts;
    const failures = selectFailedApplyHistoryTargets(receipts);

    expect(failures).toHaveLength(1);
    expect(failures[0]?.logicalTarget).toBe('router:nine/rs-pilot');
    expect(failures[0]?.receipt.receiptId).toBe('receipt-failure-late');
    expect(failures[0]?.appliedAtMs).toBe(Date.parse('2026-11-28T10:00:00.000Z'));
  });

  it('clears a failure when a later removal receipt succeeds', () => {
    const stateDir = makeTmpDir('rs-c48-failed-target-superseded-');
    appendFailureReceipt(
      stateDir,
      'receipt-failure-early',
      'router:nine/rs-pilot',
      '2026-11-27T10:00:00.000Z',
      { success: false, removal: true }
    );
    appendFailureReceipt(
      stateDir,
      'receipt-success-later',
      'router:nine/rs-pilot',
      '2026-11-28T10:00:00.000Z',
      { removal: true }
    );

    const receipts = readApplyHistory(stateDir).receipts;

    expect(selectFailedApplyHistoryTargets(receipts)).toEqual([]);
  });

  it('uses the ledger index to supersede a failure with the same appliedAt', () => {
    const stateDir = makeTmpDir('rs-c48-failed-target-equal-time-');
    appendFailureReceipt(
      stateDir,
      'receipt-failure-equal-time',
      'router:nine/rs-pilot',
      '2026-11-27T10:00:00.000Z',
      { success: false, removal: true }
    );
    appendFailureReceipt(
      stateDir,
      'receipt-success-equal-time',
      'router:nine/rs-pilot',
      '2026-11-27T10:00:00.000Z',
      { removal: true }
    );

    const receipts = readApplyHistory(stateDir).receipts;

    expect(selectFailedApplyHistoryTargets(receipts)).toEqual([]);
  });

  it('does not let a later proposal-only receipt clear a removal failure', () => {
    const stateDir = makeTmpDir('rs-c48-failed-target-proposal-');
    appendFailureReceipt(
      stateDir,
      'receipt-failure-removal',
      'router:nine/rs-pilot',
      '2026-11-27T10:00:00.000Z',
      { success: false, removal: true }
    );
    appendFailureReceipt(
      stateDir,
      'receipt-proposal-later',
      'router:nine/rs-pilot',
      '2026-11-29T10:00:00.000Z',
      { appliedAtLevel: 'propose' }
    );

    const receipts = readApplyHistory(stateDir).receipts;
    const failures = selectFailedApplyHistoryTargets(receipts);

    expect(failures).toHaveLength(1);
    expect(failures[0]?.receipt.receiptId).toBe('receipt-failure-removal');
  });

  it('does not let a proposal-only receipt that was rolled back clear a removal failure', () => {
    const stateDir = makeTmpDir('rs-c48-failed-target-proposal-rolled-back-');
    appendFailureReceipt(
      stateDir,
      'receipt-failure-removal',
      'router:nine/rs-pilot',
      '2026-11-27T10:00:00.000Z',
      { success: false, removal: true }
    );
    appendFailureReceipt(
      stateDir,
      'receipt-proposal-later',
      'router:nine/rs-pilot',
      '2026-11-29T10:00:00.000Z',
      { appliedAtLevel: 'propose' }
    );

    markApplyReceiptRolledBack(stateDir, {
      target: 'router:nine/rs-pilot',
      snapshotOrBackupRef: 'snapshot-receipt-proposal-later',
    });

    const receipts = readApplyHistory(stateDir).receipts;
    expect(
      receipts.find((receipt) => receipt.receiptId === 'receipt-proposal-later')?.rolledBack
    ).toBe(true);

    const failures = selectFailedApplyHistoryTargets(receipts);
    expect(failures).toHaveLength(1);
    expect(failures[0]?.receipt.receiptId).toBe('receipt-failure-removal');
  });

  it('treats an unverified rollback as a failure', () => {
    const stateDir = makeTmpDir('rs-c48-failed-target-rollback-');
    appendFailureReceipt(
      stateDir,
      'receipt-rollback-unverified',
      'router:nine/rs-pilot',
      '2026-11-27T10:00:00.000Z',
      { removal: true }
    );

    markApplyReceiptRolledBack(stateDir, {
      target: 'router:nine/rs-pilot',
      snapshotOrBackupRef: 'snapshot-receipt-rollback-unverified',
      verifyRollback: () => ({ beforeDigest: 'a'.repeat(64), afterDigest: 'b'.repeat(64) }),
    });

    const receipts = readApplyHistory(stateDir).receipts;
    const failures = selectFailedApplyHistoryTargets(receipts);

    expect(failures).toHaveLength(1);
    expect(failures[0]?.receipt.receiptId).toBe('receipt-rollback-unverified');
  });

  it('keeps aliased router targets on the same logical target', () => {
    const stateDir = makeTmpDir('rs-c48-failed-target-alias-');
    appendFailureReceipt(
      stateDir,
      'receipt-failure-alias',
      'router:nine/rs-pilot',
      '2026-11-27T10:00:00.000Z',
      { success: false, removal: true }
    );
    appendFailureReceipt(
      stateDir,
      'receipt-success-alias',
      'router:9router/rs-pilot',
      '2026-11-28T10:00:00.000Z',
      { removal: true }
    );

    const receipts = readApplyHistory(stateDir).receipts;
    const logicalTargetFor = (receipt: { target: string }): string =>
      receipt.target.replace('router:9router/', 'router:nine/');

    expect(selectFailedApplyHistoryTargets(receipts)).toHaveLength(1);
    expect(selectFailedApplyHistoryTargets(receipts, logicalTargetFor)).toEqual([]);
  });
});
