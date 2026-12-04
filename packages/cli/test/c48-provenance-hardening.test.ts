/**
 * packages/cli/test/c48-provenance-hardening.test.ts
 *
 * C48/S9 fail-closed provenance, settlement, mode, and receipt-accounting
 * regression tests. These tests exercise the real pilot-report aggregator and
 * keep synthetic evidence confined to an isolated fixture under os.tmpdir().
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  appendApplyReceipt,
  computeCanonicalTickPlanHash,
  isPathInsideDir,
  markApplyReceiptRolledBack,
  researchEvidenceLineageIdentity,
  resolveDeepCanonicalPath,
  upsertStandingConsentTarget,
  type ApplyHistoryReceipt,
  type ResearchEvidenceRecord,
} from '@routersync/core';
import { runPilotReportCommand } from '../src/commands/pilot-report.js';
import {
  verifyRemovalProvenance,
  type PilotProvenanceInput,
  type PilotRemovalProvenanceEntry,
} from '../src/commands/pilot-report-provenance.js';

const NOW_MS = Date.parse('2026-11-25T10:00:00.000Z');
const TARGET = 'router:omniroute/rs-pilot';
const PROVIDER = 'openai';
const MODEL_ID = 'gpt-4o-legacy';
const FULL_STEP = `${PROVIDER}/${MODEL_ID}`;
const ABSENCE_START_MS = NOW_MS - 2 * 24 * 60 * 60 * 1000;
const ABSENCE_START = new Date(ABSENCE_START_MS).toISOString();
const ABSENCE_END = new Date(ABSENCE_START_MS + 420).toISOString();
const EPISODE_ID = `ep-${PROVIDER}-${MODEL_ID}-${ABSENCE_START_MS}`;
const APPLIED_AT = new Date(NOW_MS).toISOString();
const SETTLE_MS = NOW_MS - ABSENCE_START_MS;

const tempDirs: string[] = [];

function makeStateDir(): string {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rs-c48-provenance-'));
  tempDirs.push(stateDir);
  return stateDir;
}

function writeJson(filePath: string, value: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(value, null, 2), 'utf8');
}

function makeAbsenceAction(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    targetType: 'router',
    router: 'omniroute',
    comboName: 'rs-pilot',
    provider: PROVIDER,
    modelId: MODEL_ID,
    fullStep: FULL_STEP,
    action: 'REMOVE_MODEL',
    reason: 'ABSENT_STABLE: verified absence for 24h with 3 qualifying scans',
    detectionKind: 'absence-settled',
    sourcePublishedAt: null,
    sourceFirstChangedAt: null,
    planCreatedAt: APPLIED_AT,
    detectionLatencyMs: 420,
    episodeId: EPISODE_ID,
    ...overrides,
  };
}

function archivePlan(
  stateDir: string,
  planHash: string,
  action: Record<string, unknown>
): void {
  writeJson(path.join(stateDir, 'plans', 'archive', `${planHash}.json`), {
    version: 1,
    mode: 'auto-safe',
    planCreatedAt: APPLIED_AT,
    planHash,
    accounting: { requests: 0, paidRequests: 0, tokens: 0, llmCalls: 0 },
    routerActions: [action],
    harnessActions: [],
    blockedRemovals: [],
    detectionLatency: {
      measuredCount: 1,
      minMs: 420,
      maxMs: 420,
      p50Ms: 420,
    },
  });
}

function appendRolledBackRemoval(
  stateDir: string,
  planHash: string,
  options: {
    appliedAt?: string;
    snapshotRef?: string;
    episodeId?: string;
    success?: boolean;
    readBackVerified?: boolean;
    rollbackVerified?: boolean;
  } = {}
): ApplyHistoryReceipt {
  const appliedAt = options.appliedAt ?? APPLIED_AT;
  const receipt = appendApplyReceipt(stateDir, {
      build: 'test@1.0.0',
      operation: 'test-fixture',
      source: 'vitest',
      sourceOrigin: 'verified',
    target: TARGET,
    appliedAtLevel: 'propose',
    authorizedVia: 'interactive-tty',
    planHash,
    appliedAt,
    preDigest: '1'.repeat(64),
    postDigest: '2'.repeat(64),
    snapshotOrBackupRef: options.snapshotRef ?? `snap-${planHash}`,
    success: options.success ?? true,
    readBackVerified: options.readBackVerified ?? true,
    readBackLevel: 'full',
    rolledBack: false,
    removedModels: [{
      provider: PROVIDER,
      modelId: MODEL_ID,
      inProviderCatalog: false,
      removalPath: 'absence-only',
      firstObservedAbsentAt: ABSENCE_START,
      removedAt: appliedAt,
      removalSettleMs: Date.parse(appliedAt) - ABSENCE_START_MS,
      qualifyingScanCount: 3,
      detectionEpisodeId: options.episodeId ?? EPISODE_ID,
    }],
  });

  markApplyReceiptRolledBack(stateDir, {
    target: TARGET,
    snapshotOrBackupRef: receipt.snapshotOrBackupRef,
    verifyRollback: () => options.rollbackVerified === false
      ? { beforeDigest: receipt.preDigest!, afterDigest: receipt.postDigest! }
      : { beforeDigest: receipt.preDigest!, afterDigest: receipt.preDigest! },
  });
  return receipt;
}

function seedAbsenceState(options: {
  archive?: boolean;
  receiptOptions?: Parameters<typeof appendRolledBackRemoval>[2];
} = {}): { stateDir: string; planHash: string } {
  const stateDir = makeStateDir();
  upsertStandingConsentTarget(stateDir, { target: TARGET, level: 'propose', nowMs: NOW_MS });

  const action = makeAbsenceAction();
  const planHash = computeCanonicalTickPlanHash({
    routerActions: [action as never],
    harnessActions: [],
  })!;
  if (options.archive !== false) archivePlan(stateDir, planHash, action);
  appendRolledBackRemoval(stateDir, planHash, options.receiptOptions);

  writeJson(path.join(stateDir, 'tick-catalog.json'), {
    version: 1,
    updatedAt: APPLIED_AT,
    providers: {},
    absenceDetections: [{
      episodeId: EPISODE_ID,
      provider: PROVIDER,
      modelId: MODEL_ID,
      fullStep: FULL_STEP,
      status: 'model_pending',
      scanStartedAt: ABSENCE_START,
      modelPendingAt: ABSENCE_END,
      detectionMs: 420,
      targetsAffected: [TARGET],
    }],
    officialNoticeDetections: [],
  });

  return { stateDir, planHash };
}

afterEach(() => {
  process.exitCode = 0;
  while (tempDirs.length > 0) {
    const stateDir = tempDirs.pop();
    if (stateDir && fs.existsSync(stateDir)) {
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  }
});

const OFFICIAL_SOURCE_URL = 'https://platform.openai.com/docs/deprecations';

/**
 * Build a complete, self-consistent official-notice provenance chain.
 *
 * Every link (receipt -> archived plan -> action -> detection -> research
 * ledger) is valid by default, so a regression test can break exactly one
 * link and assert the single diagnostic it must produce.
 */
function buildOfficialProvenanceInput(overrides: {
  action?: Record<string, unknown>;
  receipt?: Partial<PilotRemovalProvenanceEntry>;
  researchRecord?: Partial<ResearchEvidenceRecord>;
  detection?: Record<string, unknown>;
} = {}): PilotProvenanceInput {
  const sourcePublishedAt = new Date(NOW_MS - 10_000).toISOString();
  const planCreatedAt = new Date(NOW_MS - 5_000).toISOString();
  const evidenceId = 'official-evidence-1';
  const episodeId = JSON.stringify([FULL_STEP, evidenceId, sourcePublishedAt]);
  const lineageId = researchEvidenceLineageIdentity({
    provider: PROVIDER,
    modelId: MODEL_ID,
    url: OFFICIAL_SOURCE_URL,
  });

  const action: Record<string, unknown> = {
    targetType: 'router',
    router: 'omniroute',
    comboName: 'rs-pilot',
    provider: PROVIDER,
    modelId: MODEL_ID,
    fullStep: FULL_STEP,
    action: 'REMOVE_MODEL',
    reason: 'OFFICIAL_DEPRECATION: provider notice',
    detectionKind: 'official-notice',
    sourcePublishedAt,
    sourceFirstChangedAt: sourcePublishedAt,
    planCreatedAt,
    firstPlanCreatedAt: planCreatedAt,
    detectionLatencyMs: 5_000,
    episodeId,
    evidenceId,
    sourceUrl: OFFICIAL_SOURCE_URL,
    sourceRecordId: 'official-record',
    sourceLineageId: lineageId,
    sourceShutdownDate: null,
    sourceDomainVerified: true,
    sourceSyntheticNotice: false,
    ...overrides.action,
  };

  const planHash = computeCanonicalTickPlanHash({
    routerActions: [action as never],
    harnessActions: [],
  })!;

  const entry: PilotRemovalProvenanceEntry = {
    receiptId: 'receipt-1',
    target: TARGET,
    provider: PROVIDER,
    modelId: MODEL_ID,
    removalPath: 'official-notice',
    appliedAt: APPLIED_AT,
    detectionEvidenceId: evidenceId,
    detectionEpisodeId: episodeId,
    sourceUrl: OFFICIAL_SOURCE_URL,
    sourceRecordId: 'official-record',
    sourceLineageId: lineageId,
    syntheticNotice: false,
    planHash,
    ...overrides.receipt,
  };

  const researchRecord: ResearchEvidenceRecord = {
    recordId: 'official-record',
    lineageId,
    id: 'official-proof',
    provider: PROVIDER,
    modelId: MODEL_ID,
    verdict: 'deprecated',
    conclusion: 'Official deprecation notice.',
    url: OFFICIAL_SOURCE_URL,
    sourceTier: 'official',
    domainVerified: true,
    matchedOfficialDomain: 'platform.openai.com',
    snippet: 'Official deprecation notice.',
    quote: 'Official deprecation notice.',
    publishedAt: sourcePublishedAt,
    shutdownDate: null,
    replacementModelId: null,
    pricingTier: null,
    accessedAt: new Date(NOW_MS - 20_000).toISOString(),
    submittedAt: new Date(NOW_MS - 19_000).toISOString(),
    submittedVia: 'cli',
    untrusted: true,
    consumedAt: null,
    ...overrides.researchRecord,
  };

  const detection: Record<string, unknown> = {
    recordKey: episodeId,
    provider: PROVIDER,
    modelId: MODEL_ID,
    fullStep: FULL_STEP,
    evidenceId,
    sourcePublishedAt,
    sourceUrl: OFFICIAL_SOURCE_URL,
    sourceRecordId: 'official-record',
    sourceLineageId: lineageId,
    sourceShutdownDate: null,
    sourceDomainVerified: true,
    firstQualifyingScanStartedAt: sourcePublishedAt,
    episodeStartedAt: sourcePublishedAt,
    firstPlanCreatedAt: planCreatedAt,
    publicationToPlanMs: 5_000,
    detectionMs: 5_000,
    synthetic: false,
    targetsAffected: [TARGET],
    ...overrides.detection,
  };

  return {
    entries: [entry],
    archivedPlans: new Map([[planHash, {
      planHash,
      planCreatedAt,
      routerActions: [action],
      harnessActions: [],
    }]]),
    researchRecords: [researchRecord],
    absenceEpisodes: [],
    officialDetections: [detection],
  };
}

describe('C48/S9 provenance and settlement hardening', () => {
  it('fails closed as INCOMPLETE when a removal receipt has no archived plan artifact', async () => {
    const { stateDir } = seedAbsenceState({ archive: false });

    const report = await runPilotReportCommand({
      stateDir,
      mode: 'live',
      falseRemovals: 0,
      unplannedInterventions: 0,
      silent: true,
    });

    expect(report.mode).toBe('live');
    expect(report.status).toBe('INCOMPLETE');
    expect(report.blockingReasons.join('\n')).toMatch(/archived plan/i);
  });

  it('accepts a complete absence receipt -> plan -> action -> episode chain', async () => {
    const { stateDir } = seedAbsenceState();

    const report = await runPilotReportCommand({
      stateDir,
      mode: 'live',
      falseRemovals: 0,
      unplannedInterventions: 0,
      silent: true,
    });

    expect(report.status, `REASONS: ${report.blockingReasons.join(' | ')}`).toBe('PASS');
    expect(report.criteria.detectionLatencyMs.maxMs).toBe(420);
    expect(report.removalSettle.removalSettleMs).toBe(SETTLE_MS);
  });

  it('keeps a removal receipt without settlement evidence INCOMPLETE with a machine-readable reason', async () => {
    const stateDir = makeStateDir();
    upsertStandingConsentTarget(stateDir, { target: TARGET, level: 'propose', nowMs: NOW_MS });
    const action = makeAbsenceAction();
    const planHash = computeCanonicalTickPlanHash({
      routerActions: [action as never],
      harnessActions: [],
    })!;
    archivePlan(stateDir, planHash, action);

    // The MCP `apply_plan` surface signs receipts without `removedModels`, so
    // such a removal carries no C48 settlement evidence at all.
    appendApplyReceipt(stateDir, {
      build: 'test@1.0.0',
      operation: 'test-fixture',
      source: 'vitest',
      sourceOrigin: 'verified',
      target: TARGET,
      appliedAtLevel: 'auto-safe',
      authorizedVia: 'approval-token',
      planHash,
      appliedAt: APPLIED_AT,
      preDigest: '3'.repeat(64),
      postDigest: '4'.repeat(64),
      snapshotOrBackupRef: `snap-${planHash}`,
      success: true,
      readBackVerified: true,
      readBackLevel: 'full',
      rolledBack: false,
    });

    const report = await runPilotReportCommand({
      stateDir,
      mode: 'live',
      falseRemovals: 0,
      unplannedInterventions: 0,
      silent: true,
    });

    expect(report.status).toBe('INCOMPLETE');
    expect(report.blockingReasons.join('\n')).toMatch(/S9_RECEIPT_SETTLEMENT_EVIDENCE_MISSING/);
  });

  it('reports only the latest receipt failure per logical target while counting rollback evidence per receipt', async () => {
    const stateDir = makeStateDir();
    upsertStandingConsentTarget(stateDir, { target: TARGET, level: 'propose', nowMs: NOW_MS });
    const action = makeAbsenceAction();
    const planHash = computeCanonicalTickPlanHash({
      routerActions: [action as never],
      harnessActions: [],
    })!;
    archivePlan(stateDir, planHash, action);

    appendRolledBackRemoval(stateDir, planHash, {
      appliedAt: new Date(NOW_MS - 1000).toISOString(),
      snapshotRef: 'older-failed-receipt',
      success: false,
      readBackVerified: false,
      rollbackVerified: false,
    });
    appendRolledBackRemoval(stateDir, planHash, {
      appliedAt: APPLIED_AT,
      snapshotRef: 'latest-successful-receipt',
    });

    writeJson(path.join(stateDir, 'tick-catalog.json'), {
      version: 1,
      updatedAt: APPLIED_AT,
      providers: {},
      absenceDetections: [{
        episodeId: EPISODE_ID,
        provider: PROVIDER,
        modelId: MODEL_ID,
        fullStep: FULL_STEP,
        status: 'model_pending',
        scanStartedAt: ABSENCE_START,
        modelPendingAt: ABSENCE_END,
        detectionMs: 420,
        targetsAffected: [TARGET],
      }],
      officialNoticeDetections: [],
    });

    const report = await runPilotReportCommand({
      stateDir,
      mode: 'live',
      falseRemovals: 0,
      unplannedInterventions: 0,
      silent: true,
    });

    expect(report.criteria.rollbackByteExactMatch.failedReceiptsCount).toBe(0);
    expect(report.criteria.rollbackByteExactMatch.rolledBackReceiptsCount).toBe(2);
    expect(report.criteria.rollbackByteExactMatch.verifiedReceiptsCount).toBe(1);
  });

  it('rejects isolated-fixture mode outside os.tmpdir()', async () => {
    // The checkout may itself live inside os.tmpdir() (scratch clones, temp
    // workspaces). Point os.tmpdir() at a fresh isolated directory so the
    // "outside" path below is guaranteed to be outside it on every platform.
    const canonicalRepo = resolveDeepCanonicalPath(process.cwd());
    const canonicalTmp = resolveDeepCanonicalPath(os.tmpdir());
    const repoInsideTmp = isPathInsideDir(canonicalRepo, canonicalTmp);
    if (repoInsideTmp) {
      const isolatedTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rs-c48-provenance-tmp-'));
      tempDirs.push(isolatedTmp);
      vi.stubEnv('TMPDIR', isolatedTmp);
      vi.stubEnv('TEMP', isolatedTmp);
      vi.stubEnv('TMP', isolatedTmp);
    }
    try {
      const outsideTmp = path.join(process.cwd(), 'c48-provenance-outside-tmp');
      await expect(runPilotReportCommand({
        stateDir: outsideTmp,
        mode: 'isolated-fixture',
        silent: true,
      })).rejects.toThrow(/os\.tmpdir\(\)/i);
    } finally {
      if (repoInsideTmp) vi.unstubAllEnvs();
    }
  });

  it('keeps official research lookup lineage-first when the ledger record id changed on resubmission', async () => {
    const stateDir = makeStateDir();
    upsertStandingConsentTarget(stateDir, { target: TARGET, level: 'propose', nowMs: NOW_MS });

    const sourceUrl = 'https://platform.openai.com/docs/deprecations';
    const lineageId = researchEvidenceLineageIdentity({
      provider: PROVIDER,
      modelId: MODEL_ID,
      url: sourceUrl,
    } as never);
    writeJson(path.join(stateDir, 'research-evidence.json'), [{
      recordId: 'new-record-after-resubmit',
      lineageId,
      id: 'official-proof',
      provider: PROVIDER,
      modelId: MODEL_ID,
      verdict: 'deprecated',
      conclusion: 'Official deprecation notice.',
      url: sourceUrl,
      sourceTier: 'official',
      domainVerified: true,
      matchedOfficialDomain: 'platform.openai.com',
      snippet: 'Official deprecation notice.',
      quote: 'Official deprecation notice.',
      publishedAt: new Date(NOW_MS - 10_000).toISOString(),
      shutdownDate: null,
      replacementModelId: null,
      pricingTier: null,
      accessedAt: new Date(NOW_MS - 20_000).toISOString(),
      submittedAt: new Date(NOW_MS - 19_000).toISOString(),
      submittedVia: 'cli',
      untrusted: true,
      consumedAt: null,
    }]);

    const evidenceId = 'official-evidence-1';
    const sourcePublishedAt = new Date(NOW_MS - 10_000).toISOString();
    const firstPlanCreatedAt = new Date(NOW_MS - 5_000).toISOString();
    // The qualifying scan starts when the official notice is published, so the
    // plan lands 5s later and the episode key is anchored on that instant.
    const episodeId = JSON.stringify([FULL_STEP, evidenceId, sourcePublishedAt]);
    const action = {
      targetType: 'router',
      router: 'omniroute',
      comboName: 'rs-pilot',
      provider: PROVIDER,
      modelId: MODEL_ID,
      fullStep: FULL_STEP,
      action: 'REMOVE_MODEL',
      reason: 'OFFICIAL_DEPRECATION: provider notice',
      detectionKind: 'official-notice',
      sourcePublishedAt,
      sourceFirstChangedAt: sourcePublishedAt,
      planCreatedAt: firstPlanCreatedAt,
      firstPlanCreatedAt,
      detectionLatencyMs: 5_000,
      episodeId,
      evidenceId,
      sourceUrl,
      sourceRecordId: 'old-record-before-resubmit',
      sourceLineageId: lineageId,
      sourceShutdownDate: null,
      sourceDomainVerified: true,
      sourceSyntheticNotice: false,
    };
    const planHash = computeCanonicalTickPlanHash({
      routerActions: [action as never],
      harnessActions: [],
    })!;
    archivePlan(stateDir, planHash, action);

    const receipt = appendApplyReceipt(stateDir, {
      build: 'test@1.0.0',
      operation: 'test-fixture',
      source: 'vitest',
      sourceOrigin: 'verified',
      target: TARGET,
      appliedAtLevel: 'propose',
      authorizedVia: 'interactive-tty',
      planHash,
      appliedAt: APPLIED_AT,
      preDigest: '1'.repeat(64),
      postDigest: '2'.repeat(64),
      snapshotOrBackupRef: 'official-snapshot',
      success: true,
      readBackVerified: true,
      readBackLevel: 'full',
      rolledBack: false,
      removedModels: [{
        provider: PROVIDER,
        modelId: MODEL_ID,
        inProviderCatalog: false,
        removalPath: 'official-notice',
        firstObservedAbsentAt: sourcePublishedAt,
        removedAt: APPLIED_AT,
        removalSettleMs: NOW_MS - (NOW_MS - 10_000),
        qualifyingScanCount: 3,
        officialDomainVerified: true,
        officialPublishedAt: sourcePublishedAt,
        officialShutdownDate: null,
        syntheticNotice: false,
        detectionEvidenceId: evidenceId,
        detectionEpisodeId: episodeId,
        sourceUrl,
        sourceRecordId: 'old-record-before-resubmit',
        sourceLineageId: lineageId,
      }],
    });
    markApplyReceiptRolledBack(stateDir, {
      target: TARGET,
      snapshotOrBackupRef: receipt.snapshotOrBackupRef,
      verifyRollback: () => ({ beforeDigest: receipt.preDigest!, afterDigest: receipt.preDigest! }),
    });

    writeJson(path.join(stateDir, 'tick-catalog.json'), {
      version: 1,
      updatedAt: APPLIED_AT,
      providers: {},
      absenceDetections: [],
      officialNoticeDetections: [{
        recordKey: episodeId,
        provider: PROVIDER,
        modelId: MODEL_ID,
        fullStep: FULL_STEP,
        evidenceId,
        sourcePublishedAt,
        sourceUrl,
        sourceRecordId: 'old-record-before-resubmit',
        sourceLineageId: lineageId,
        sourceShutdownDate: null,
        sourceDomainVerified: true,
        firstQualifyingScanStartedAt: sourcePublishedAt,
        episodeStartedAt: sourcePublishedAt,
        firstPlanCreatedAt,
        publicationToPlanMs: 5_000,
        detectionMs: 5_000,
        synthetic: false,
        targetsAffected: [TARGET],
      }],
    });

    const report = await runPilotReportCommand({
      stateDir,
      mode: 'live',
      falseRemovals: 0,
      unplannedInterventions: 0,
      silent: true,
    });

    expect(report.status, `REASONS: ${report.blockingReasons.join(' | ')}`).toBe('PASS');
    expect(report.blockingReasons.join('\n')).not.toMatch(/research-ledger lineage mismatch/i);
  });

  it('accepts a successor official notice published after the latched first plan', async () => {
    // The follow-up notice updates the episode provenance in place but keeps the
    // latched `firstPlanCreatedAt`. Chronology is therefore evaluated against
    // the plan that produced the action, not against the latched first plan.
    const stateDir = makeStateDir();
    upsertStandingConsentTarget(stateDir, { target: TARGET, level: 'propose', nowMs: NOW_MS });

    const sourceUrl = 'https://platform.openai.com/docs/deprecations';
    const lineageId = researchEvidenceLineageIdentity({
      provider: PROVIDER,
      modelId: MODEL_ID,
      url: sourceUrl,
    } as never);
    writeJson(path.join(stateDir, 'research-evidence.json'), [{
      recordId: 'successor-record',
      lineageId,
      id: 'official-proof',
      provider: PROVIDER,
      modelId: MODEL_ID,
      verdict: 'deprecated',
      conclusion: 'Official deprecation notice.',
      url: sourceUrl,
      sourceTier: 'official',
      domainVerified: true,
      matchedOfficialDomain: 'platform.openai.com',
      snippet: 'Official deprecation notice.',
      quote: 'Official deprecation notice.',
      publishedAt: new Date(NOW_MS - 30_000).toISOString(),
      shutdownDate: null,
      replacementModelId: null,
      pricingTier: null,
      accessedAt: new Date(NOW_MS - 40_000).toISOString(),
      submittedAt: new Date(NOW_MS - 39_000).toISOString(),
      submittedVia: 'cli',
      untrusted: true,
      consumedAt: null,
    }]);

    // The episode anchor stays fixed while the follow-up notice replaces the
    // evidence in place: `recordKey` is always
    // `[fullStep, evidenceId, episodeStartedAt]`, and `firstPlanCreatedAt`
    // stays latched on the first plan of the chain.
    const episodeStartedAt = new Date(NOW_MS - 90_000).toISOString();
    const firstPlanCreatedAt = new Date(NOW_MS - 60_000).toISOString();
    const successorPublishedAt = new Date(NOW_MS - 30_000).toISOString();
    const successorPlanCreatedAt = new Date(NOW_MS - 20_000).toISOString();
    const firstEvidenceId = 'official-evidence-1';
    const successorEvidenceId = 'official-evidence-2';
    const firstEpisodeId = JSON.stringify([FULL_STEP, firstEvidenceId, episodeStartedAt]);
    const successorEpisodeId = JSON.stringify([FULL_STEP, successorEvidenceId, episodeStartedAt]);

    const action = {
      targetType: 'router',
      router: 'omniroute',
      comboName: 'rs-pilot',
      provider: PROVIDER,
      modelId: MODEL_ID,
      fullStep: FULL_STEP,
      action: 'REMOVE_MODEL',
      reason: 'OFFICIAL_DEPRECATION: provider notice',
      detectionKind: 'official-notice',
      sourcePublishedAt: successorPublishedAt,
      sourceFirstChangedAt: successorPublishedAt,
      planCreatedAt: successorPlanCreatedAt,
      firstPlanCreatedAt,
      detectionLatencyMs: 30_000,
      episodeId: successorEpisodeId,
      evidenceId: successorEvidenceId,
      sourceUrl,
      sourceRecordId: 'successor-record',
      sourceLineageId: lineageId,
      sourceShutdownDate: null,
      sourceDomainVerified: true,
      sourceSyntheticNotice: false,
    };
    const planHash = computeCanonicalTickPlanHash({
      routerActions: [action as never],
      harnessActions: [],
    })!;
    archivePlan(stateDir, planHash, action);

    const receipt = appendApplyReceipt(stateDir, {
      build: 'test@1.0.0',
      operation: 'test-fixture',
      source: 'vitest',
      sourceOrigin: 'verified',
      target: TARGET,
      appliedAtLevel: 'propose',
      authorizedVia: 'interactive-tty',
      planHash,
      appliedAt: APPLIED_AT,
      preDigest: '1'.repeat(64),
      postDigest: '2'.repeat(64),
      snapshotOrBackupRef: 'successor-snapshot',
      success: true,
      readBackVerified: true,
      readBackLevel: 'full',
      rolledBack: false,
      removedModels: [{
        provider: PROVIDER,
        modelId: MODEL_ID,
        inProviderCatalog: false,
        removalPath: 'official-notice',
        firstObservedAbsentAt: successorPublishedAt,
        removedAt: APPLIED_AT,
        removalSettleMs: NOW_MS - (NOW_MS - 30_000),
        qualifyingScanCount: 3,
        officialDomainVerified: true,
        officialPublishedAt: successorPublishedAt,
        officialShutdownDate: null,
        syntheticNotice: false,
        detectionEvidenceId: successorEvidenceId,
        detectionEpisodeId: successorEpisodeId,
        sourceUrl,
        sourceRecordId: 'successor-record',
        sourceLineageId: lineageId,
      }],
    });
    markApplyReceiptRolledBack(stateDir, {
      target: TARGET,
      snapshotOrBackupRef: receipt.snapshotOrBackupRef,
      verifyRollback: () => ({ beforeDigest: receipt.preDigest!, afterDigest: receipt.preDigest! }),
    });

    writeJson(path.join(stateDir, 'tick-catalog.json'), {
      version: 1,
      updatedAt: APPLIED_AT,
      providers: {},
      absenceDetections: [],
      officialNoticeDetections: [{
        recordKey: successorEpisodeId,
        provider: PROVIDER,
        modelId: MODEL_ID,
        fullStep: FULL_STEP,
        evidenceId: successorEvidenceId,
        previousEvidenceIds: [firstEvidenceId],
        previousRecordKeys: [firstEpisodeId],
        sourcePublishedAt: successorPublishedAt,
        sourceUrl,
        sourceRecordId: 'successor-record',
        sourceLineageId: lineageId,
        sourceShutdownDate: null,
        sourceDomainVerified: true,
        firstQualifyingScanStartedAt: episodeStartedAt,
        episodeStartedAt,
        firstPlanCreatedAt,
        publicationToPlanMs: Date.parse(firstPlanCreatedAt) - Date.parse(successorPublishedAt),
        detectionMs: 30_000,
        synthetic: false,
        targetsAffected: [TARGET],
      }],
    });

    const report = await runPilotReportCommand({
      stateDir,
      mode: 'live',
      falseRemovals: 0,
      unplannedInterventions: 0,
      silent: true,
    });

    expect(report.status, `REASONS: ${report.blockingReasons.join(' | ')}`).toBe('PASS');
    expect(report.blockingReasons.join('\n')).not.toMatch(/publication is after/i);
  });

  it('separates missing proof (INCOMPLETE) from contradictory proof (FAIL)', async () => {
    const missing = seedAbsenceState();
    fs.rmSync(path.join(missing.stateDir, 'plans', 'archive', `${missing.planHash}.json`));
    const missingReport = await runPilotReportCommand({
      stateDir: missing.stateDir,
      mode: 'live',
      falseRemovals: 0,
      unplannedInterventions: 0,
      silent: true,
    });
    expect(missingReport.status).toBe('INCOMPLETE');
    expect(missingReport.blockingReasons.join('\n')).toContain('S9_REMOVAL_PROVENANCE_INCOMPLETE');
    expect(missingReport.blockingReasons.join('\n')).not.toContain('S9_REMOVAL_PROVENANCE_FAILED');

    // A tampered archived plan still matches by action shape but no longer
    // reproduces the canonical hash, so the proof is contradictory, not absent.
    const tampered = seedAbsenceState();
    const archivePath = path.join(tampered.stateDir, 'plans', 'archive', `${tampered.planHash}.json`);
    const artifact = JSON.parse(fs.readFileSync(archivePath, 'utf8'));
    artifact.routerActions[0].firstPlanCreatedAt = new Date(NOW_MS + 60_000).toISOString();
    writeJson(archivePath, artifact);
    const tamperedReport = await runPilotReportCommand({
      stateDir: tampered.stateDir,
      mode: 'live',
      falseRemovals: 0,
      unplannedInterventions: 0,
      silent: true,
    });
    expect(tamperedReport.status).toBe('FAIL');
    expect(tamperedReport.blockingReasons.join('\n')).toContain('S9_REMOVAL_PROVENANCE_FAILED');
    expect(tamperedReport.blockingReasons.join('\n')).toMatch(/integrity mismatch/i);
  });

  it('rejects synthetic official provenance in live mode and only warns in isolated-fixture mode', async () => {
    const sourceUrl = 'https://platform.openai.com/docs/deprecations';
    const lineageId = researchEvidenceLineageIdentity({
      provider: PROVIDER,
      modelId: MODEL_ID,
      url: sourceUrl,
    } as never);

    const seedSyntheticState = (): string => {
      const stateDir = makeStateDir();
      upsertStandingConsentTarget(stateDir, { target: TARGET, level: 'propose', nowMs: NOW_MS });
      writeJson(path.join(stateDir, 'research-evidence.json'), [{
        recordId: 'synthetic-record',
        lineageId,
        id: 'official-proof',
        provider: PROVIDER,
        modelId: MODEL_ID,
        verdict: 'deprecated',
        conclusion: 'Synthetic official deprecation notice.',
        url: sourceUrl,
        sourceTier: 'official',
        domainVerified: true,
        matchedOfficialDomain: 'platform.openai.com',
        snippet: 'Synthetic official deprecation notice.',
        quote: 'Synthetic official deprecation notice.',
        publishedAt: new Date(NOW_MS - 10_000).toISOString(),
        shutdownDate: null,
        replacementModelId: null,
        pricingTier: null,
        accessedAt: new Date(NOW_MS - 20_000).toISOString(),
        submittedAt: new Date(NOW_MS - 19_000).toISOString(),
        submittedVia: 'cli',
        untrusted: true,
        consumedAt: null,
        synthetic: true,
      }]);

      const sourcePublishedAt = new Date(NOW_MS - 10_000).toISOString();
      const firstPlanCreatedAt = new Date(NOW_MS - 5_000).toISOString();
      const evidenceId = 'official-evidence-synthetic';
      const episodeId = JSON.stringify([FULL_STEP, evidenceId, sourcePublishedAt]);
      const action = {
        targetType: 'router',
        router: 'omniroute',
        comboName: 'rs-pilot',
        provider: PROVIDER,
        modelId: MODEL_ID,
        fullStep: FULL_STEP,
        action: 'REMOVE_MODEL',
        reason: 'OFFICIAL_DEPRECATION: provider notice',
        detectionKind: 'official-notice',
        sourcePublishedAt,
        sourceFirstChangedAt: sourcePublishedAt,
        planCreatedAt: firstPlanCreatedAt,
        firstPlanCreatedAt,
        detectionLatencyMs: 5_000,
        episodeId,
        evidenceId,
        sourceUrl,
        sourceRecordId: 'synthetic-record',
        sourceLineageId: lineageId,
        sourceShutdownDate: null,
        sourceDomainVerified: true,
        sourceSyntheticNotice: true,
      };
      const planHash = computeCanonicalTickPlanHash({
        routerActions: [action as never],
        harnessActions: [],
      })!;
      archivePlan(stateDir, planHash, action);

      const receipt = appendApplyReceipt(stateDir, {
      build: 'test@1.0.0',
      operation: 'test-fixture',
      source: 'vitest',
      sourceOrigin: 'verified',
        target: TARGET,
        appliedAtLevel: 'propose',
        authorizedVia: 'interactive-tty',
        planHash,
        appliedAt: APPLIED_AT,
        preDigest: '1'.repeat(64),
        postDigest: '2'.repeat(64),
        snapshotOrBackupRef: 'synthetic-snapshot',
        success: true,
        readBackVerified: true,
        readBackLevel: 'full',
        rolledBack: false,
        removedModels: [{
          provider: PROVIDER,
          modelId: MODEL_ID,
          inProviderCatalog: false,
          removalPath: 'official-notice',
          firstObservedAbsentAt: sourcePublishedAt,
          removedAt: APPLIED_AT,
          removalSettleMs: NOW_MS - (NOW_MS - 10_000),
          qualifyingScanCount: 3,
          officialDomainVerified: true,
          officialPublishedAt: sourcePublishedAt,
          officialShutdownDate: null,
          syntheticNotice: true,
          detectionEvidenceId: evidenceId,
          detectionEpisodeId: episodeId,
          sourceUrl,
          sourceRecordId: 'synthetic-record',
          sourceLineageId: lineageId,
        }],
      }, { allowSyntheticFixture: true });
      markApplyReceiptRolledBack(stateDir, {
        target: TARGET,
        snapshotOrBackupRef: receipt.snapshotOrBackupRef,
        verifyRollback: () => ({ beforeDigest: receipt.preDigest!, afterDigest: receipt.preDigest! }),
      });

      writeJson(path.join(stateDir, 'tick-catalog.json'), {
        version: 1,
        updatedAt: APPLIED_AT,
        providers: {},
        absenceDetections: [],
        officialNoticeDetections: [{
          recordKey: episodeId,
          provider: PROVIDER,
          modelId: MODEL_ID,
          fullStep: FULL_STEP,
          evidenceId,
          sourcePublishedAt,
          sourceUrl,
          sourceRecordId: 'synthetic-record',
          sourceLineageId: lineageId,
          sourceShutdownDate: null,
          sourceDomainVerified: true,
          firstQualifyingScanStartedAt: sourcePublishedAt,
          episodeStartedAt: sourcePublishedAt,
          firstPlanCreatedAt,
          publicationToPlanMs: 5_000,
          detectionMs: 5_000,
          synthetic: true,
          targetsAffected: [TARGET],
        }],
      });
      return stateDir;
    };

    const liveStateDir = seedSyntheticState();
    const liveReport = await runPilotReportCommand({
      stateDir: liveStateDir,
      mode: 'live',
      falseRemovals: 0,
      unplannedInterventions: 0,
      silent: true,
    });
    expect(liveReport.status).toBe('FAIL');
    expect(liveReport.blockingReasons.join('\n')).toMatch(/SYNTHETIC/i);

    const fixtureStateDir = seedSyntheticState();
    const fixtureReport = await runPilotReportCommand({
      stateDir: fixtureStateDir,
      mode: 'isolated-fixture',
      falseRemovals: 0,
      unplannedInterventions: 0,
      silent: true,
    });
    expect(fixtureReport.status).not.toBe('FAIL');
    expect(fixtureReport.warnings.join('\n')).toMatch(/SYNTHETIC/i);
  });

  it('dedupes removals by logical target + provider + model + evidence lineage and keeps rolled-back evidence', async () => {
    const stateDir = makeStateDir();
    upsertStandingConsentTarget(stateDir, { target: TARGET, level: 'propose', nowMs: NOW_MS });
    const action = makeAbsenceAction();
    const planHash = computeCanonicalTickPlanHash({
      routerActions: [action as never],
      harnessActions: [],
    })!;
    archivePlan(stateDir, planHash, action);

    // Two receipts describe the same logical removal: same target, provider,
    // model and evidence lineage. The later receipt wins the dedupe, but the
    // rolled-back receipt still counts as rollback evidence.
    appendRolledBackRemoval(stateDir, planHash, {
      appliedAt: new Date(NOW_MS - 1000).toISOString(),
      snapshotRef: 'rolled-back-evidence',
    });
    appendRolledBackRemoval(stateDir, planHash, {
      appliedAt: APPLIED_AT,
      snapshotRef: 'latest-duplicate',
    });

    writeJson(path.join(stateDir, 'tick-catalog.json'), {
      version: 1,
      updatedAt: APPLIED_AT,
      providers: {},
      absenceDetections: [{
        episodeId: EPISODE_ID,
        provider: PROVIDER,
        modelId: MODEL_ID,
        fullStep: FULL_STEP,
        status: 'model_pending',
        scanStartedAt: ABSENCE_START,
        modelPendingAt: ABSENCE_END,
        detectionMs: 420,
        targetsAffected: [TARGET],
      }],
      officialNoticeDetections: [],
    });

    const report = await runPilotReportCommand({
      stateDir,
      mode: 'live',
      falseRemovals: 0,
      unplannedInterventions: 0,
      silent: true,
    });

    expect(report.removalSettle.removedModelCount).toBe(1);
    expect(report.criteria.rollbackByteExactMatch.rolledBackReceiptsCount).toBe(2);
    expect(report.criteria.rollbackByteExactMatch.verifiedReceiptsCount).toBe(2);
    expect(report.criteria.rollbackByteExactMatch.failedReceiptsCount).toBe(0);
  });

  it('reports a plan whose source publication is after the plan creation as a conflict', () => {
    // The action claims the official notice was published 10s before the plan,
    // but the plan itself was created 20s before that, so the chain is
    // contradictory (FAIL), not merely incomplete.
    const result = verifyRemovalProvenance(buildOfficialProvenanceInput({
      action: { planCreatedAt: new Date(NOW_MS - 20_000).toISOString() },
    }));

    expect(result.missingProofs).toEqual([]);
    expect(result.conflicts).toHaveLength(1);
    expect(result.conflicts[0]).toContain('source publication is after the plan');
  });

  it('reports a research-ledger record whose stored lineage id is not reproducible as a conflict', () => {
    const result = verifyRemovalProvenance(buildOfficialProvenanceInput({
      researchRecord: { lineageId: 'not-the-derived-lineage' },
    }));

    expect(result.missingProofs).toEqual([]);
    expect(result.conflicts).toHaveLength(1);
    expect(result.conflicts[0]).toContain('research-ledger lineage is not reproducible');
  });

  it('reports a receipt without a research-ledger lineage id as missing proof', () => {
    const result = verifyRemovalProvenance(buildOfficialProvenanceInput({
      receipt: { sourceLineageId: undefined },
    }));

    expect(result.conflicts).toEqual([]);
    expect(result.missingProofs).toContain(
      'receipt receipt-1: official removal for router:omniroute/rs-pilot/openai/gpt-4o-legacy has no research-ledger lineage id.'
    );
  });
});
