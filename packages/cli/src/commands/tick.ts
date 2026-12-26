/**
 * packages/cli/src/commands/tick.ts
 *
 * Implements `routersync tick` (Round C4a F1 + C45-WP3 Real-time Research Loop):
 *  - Single-instance file lock (`<stateDir>/tick.lock`)
 *  - Reads provider keys from connected router DB/config in RAM only (never written to disk)
 *  - Zero-token GET /models scan with ETag/hash + exponential backoff (2m -> 6h, factor 2)
 *  - Consumes <stateDir>/research-evidence.json (official vs secondary source tiers)
 *  - Multi-target comparison across router combos + keyed AI coding harnesses (WP1+WP2)
 *  - Emits <plansDir>/tick-plan.json and 4-trigger <stateDir>/research-queue.json
 *  - Enforces 10% per-cycle removal shrink cap (`TARGET_REMOVAL_MAX_SHRINK_RATIO = 0.10`)
 *    and `UNVERIFIABLE != ABSENT` invariant
 *  - Records `detectionLatencyMs` across tick-plan.json, status.json, and tick.log
 *  - Prints final accounting line: `TICK requests=<n> paid-requests=0 tokens=0 llm-calls=0`
 */

import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { readRouterCombos } from '@routersync/daemon';
import {
  activateFreeze,
  appendApplyReceipt,
  compensateRouterWriteAfterFailure,
  issueStandingConsentApprovalToken,
  readApplyHistory,
  selectLatestApplyHistoryReceipts,
  COMPLETED_DETECTION_RETENTION_MS,
  MAX_DETECTION_RECORDS,
  deriveRemovalSettlementMs,
  parseRemovalEvidenceTimestamp,
  appendTickCostEntry,
  assertAllowedOutboundUrl,
  createAccountingFetch,
  LOCK_HANDOFF_NONCE_ENV,
  LOCK_HANDOFF_PARENT_PID_ENV,
  isValidHandoffNonce,
  releaseTickLock,
  tryAcquireTickLock,
  applyPlanSafe,
  assertControlledWriteSandbox,
  assertEligibleForAutoSafe,
  atomicWriteFileSync,
  canonicalProviderId,
  canonicalizeResearchProvider,
  computeCanonicalTickPlanHash,
  equivalentProviderKeys,
  lookupByProviderAlias,
  planCombos,
  readFreezeState,
  readStandingConsent,
  sanitizeUntrustedString,
  saveSnapshot,
  validateInvariants,
  type ModelInfo,
  getProviderAliases,
  isPathInsideDir,
  loadHarnessMatrix,
  loadResearchEvidence,
  researchEvidenceIdentity,
  researchEvidenceLineageIdentity,
  loadResearchQueue,
  getNineRouterAvailableModelIds,
  locateRouterDb,
  openBetterSqlite3,
  probeNineRouterDbCompatibility,
  readRouterModelState,
  resolveSingleConfiguredDbPath,
  saveResearchEvidence,
  saveResearchQueue,
  sendActionableWebhook,
  verifyProviderSourceDomain,
  type ActionableWebhookAlert,
  type RemovedModelReceiptEvidence,
  type ResearchEvidenceRecord,
  type ResearchQueueFile,
  type ResearchQueueItem,
  type ResearchQueueReason,
  type RouterModelState,
  type WebhookDeliveryResult,
} from '@routersync/core';
import type { ComboDefinition, HarnessProviderCatalog, Plan, WriteAuditContext } from '@routersync/adapter-sdk';
import { computeAddPlanHashFromBody } from '../sync/add-plan.js';
import { cliBuildIdentifier } from '../sync/write.js';
import { OpenRouterCatalogSource } from '@routersync/sources';
import { insertionIndex, defaultBackupsDir, modelsDevCandidates, runAutoSafeAddPass, runAvailableInsertPass, runComboOnlyInsertPass } from '../sync/add-plan-generator.js';
import { inspectSqliteBackupUsage, resolveBackupsDirForState } from '../sync/sqlite-backup.js';
import {
  detectDirectWriteDrift,
  resolveSyncStateDirReadOnly,
  type ComboRouterKind,
  type DirectWriteDriftReport,
} from '../sync/combo-content-hash.js';
import { loadConfigFile } from '../config/loader.js';
import { createAdapterForRouter } from '../adapters.js';
import {
  HARNESS_WRITE_ADAPTERS,
  inspectTierAHarnessForTick,
  isEligibleFreeHarnessModelAddition,
  resolveEffectiveHarnessHomeDir,
} from '../apps/write-adapter.js';
import { buildViews } from './sync/sync-plan.js';
import { refreshLastAppliedCombos } from './sync/sync-state.js';
import { canonicalPrefix, fetchModelList, withProviderTargetRouter, type ProviderTarget } from '../sync/providers.js';
import { loadRouterDisabledModels, resolveModelTier } from '../sync/model-tier.js';

export { loadRouterDisabledModels, resolveModelTier };
import {
  buildNormalizedModelIdSet,
  catalogContainsModelId,
  stripModelsNamespace,
} from '../sync/step-exists.js';
import { isPublicRegistryMissing } from '../registry/bundled.js';
import {
  computeDetectionLatencyMs,
  enforceTargetShrinkCap,
  evaluateAbsentStable,
  isUnverifiableScanState,
  summarizeDetectionLatencies,
  type DetectionLatencySummary,
  type ModelVerificationRecord,
} from '../verify/index.js';
import { runL2Scan, PROVIDER_ALIASES } from '../verify/l2-scanner.js';
import { runL3Scan } from '../verify/l3-scanner.js';
import { loadRankingConfig } from '../rank/config.js';
import { isBlacklisted } from '../rank/filters.js';
import { isLowResource, applyLowResourcePriority } from '../low-resource.js';
import { providerHasSingleModelGet } from '../verify/gateways.js';
import { AGENT_APP_ADAPTERS } from '../apps/inspect.js';

export const MAX_TICK_LOG_BYTES = 5 * 1024 * 1024; // 5 MiB per active tick.log
export const MAX_TICK_LOG_ARCHIVES = 5; // tick.log.1 .. tick.log.5 (~25 MiB archive cap, >80h coverage)

export function rotateTickLogIfNeeded(
  tickLogPath: string,
  maxBytes: number = MAX_TICK_LOG_BYTES,
  maxArchives: number = MAX_TICK_LOG_ARCHIVES
): boolean {
  try {
    if (!fs.existsSync(tickLogPath)) return false;
    const stat = fs.statSync(tickLogPath);
    if (stat.size < maxBytes) return false;
    const archiveCap = Math.max(1, Math.floor(maxArchives));

    const moveArchive = (src: string, dst: string): void => {
      try {
        if (fs.existsSync(dst)) fs.unlinkSync(dst);
        fs.renameSync(src, dst);
      } catch {
        fs.copyFileSync(src, dst);
        try {
          fs.unlinkSync(src);
        } catch {
          fs.truncateSync(src, 0);
        }
      }
    };

    const oldestArchive = `${tickLogPath}.${archiveCap}`;
    if (fs.existsSync(oldestArchive)) {
      try {
        fs.unlinkSync(oldestArchive);
      } catch {
        // best-effort before shifting
      }
    }

    for (let idx = archiveCap - 1; idx >= 1; idx -= 1) {
      const older = `${tickLogPath}.${idx}`;
      const next = `${tickLogPath}.${idx + 1}`;
      if (fs.existsSync(older)) {
        moveArchive(older, next);
      }
    }

    const rotatedPath = `${tickLogPath}.1`;
    try {
      if (fs.existsSync(rotatedPath)) fs.unlinkSync(rotatedPath);
      fs.renameSync(tickLogPath, rotatedPath);
    } catch {
      fs.copyFileSync(tickLogPath, rotatedPath);
      fs.truncateSync(tickLogPath, 0);
    }
    return true;
  } catch {
    return false;
  }
}

export type AutonomyMode = 'observe' | 'propose' | 'auto-safe';
export type EffectiveTickMode = AutonomyMode | 'FROZEN';

export function resolveAutonomyMode(
  value: string | undefined,
  opts?: { allowAutoSafe?: boolean | undefined }
): AutonomyMode {
  if (value === undefined || value === null || value === '') return 'propose';
  const normalized = String(value).trim().toLowerCase();
  if (normalized === 'observe') return 'observe';
  if (normalized === 'propose') return 'propose';
  if (normalized === 'auto-safe') {
    if (opts?.allowAutoSafe) return 'auto-safe';
    throw new Error(
      `Unknown --mode "${value}": "auto-safe" was removed in A8. Use "observe" (log only) or "propose" (also writes proposals into inbox.json).`
    );
  }
  throw new Error(
    `Unknown --mode "${value}". Valid modes: "observe" (log only) or "propose" (also writes proposals into inbox.json).`
  );
}

export function validateGraceCycles(value: unknown): number {
  if (value === undefined || value === null) return 2;
  const num = typeof value === 'number' ? value : Number(value);
  if (!Number.isInteger(num) || num < 1) {
    throw new Error(`Invalid --grace-cycles "${value}": must be an integer >= 1`);
  }
  return num;
}

export function validateMaxShrinkRatio(value: unknown): number {
  if (value === undefined || value === null) return 0.3;
  const num = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(num) || num <= 0 || num > 1) {
    throw new Error(`Invalid --max-shrink-ratio "${value}": must be a finite number in (0, 1]`);
  }
  return num;
}

export type ProviderHealthLabel =
  | 'OK'
  | 'UNCHANGED'
  | 'BACKOFF'
  | 'SKIPPED'
  | 'QUOTA'
  | 'TRANSIENT'
  | 'AUTH_ERROR'
  | 'SHRINK-GUARD-BLOCKED';

interface DetectionLifecycle {
  removedAt?: string | undefined;
  recoveredAt?: string | undefined;
  withdrawnAt?: string | undefined;
  supersededAt?: string | undefined;
  abandonedAt?: string | undefined;
}
export interface ModelPendingRecord extends DetectionLifecycle {
  episodeId: string;
  provider: string;
  modelId: string;
  fullStep: string;
  status: 'model_pending';
  scanStartedAt: string;
  modelPendingAt: string;
  detectionMs: number;
  targetsAffected: string[];
}

export interface OfficialNoticeDetectionRecord extends DetectionLifecycle {
  recordKey: string;
  provider: string;
  modelId: string;
  fullStep: string;
  evidenceId: string;
  previousEvidenceIds?: string[] | undefined;
  previousRecordKeys?: string[] | undefined;
  sourcePublishedAt: string | null;
  sourceUrl?: string | null | undefined;
  sourceRecordId?: string | null | undefined;
  sourceLineageId?: string | null | undefined;
  sourceShutdownDate?: string | null | undefined;
  sourceDomainVerified?: boolean | undefined;
  firstQualifyingScanStartedAt: string;
  episodeStartedAt?: string | undefined;
  firstPlanCreatedAt: string | null;
  publicationToPlanMs: number | null;
  detectionMs: number | null;
  synthetic: boolean;
  targetsAffected: string[];
}

export interface ProviderCatalogEntry {
  prefix: string;
  router: string;
  contentHash?: string | undefined;
  serverEtag?: string | null | undefined;
  etag?: string | null | undefined;
  hash: string;
  ids: string[];
  absenceCounts: Record<string, number>;
  firstAbsentAt?: Record<string, string> | undefined;
  firstSeenAt?: Record<string, string> | undefined;
  pendingEpisodes?: Record<string, string> | undefined;
  qualifyingScanTimestamps?: string[] | undefined;
  activeTargets?: string[] | undefined;
  consecutiveFailures: number;
  backoffUntilMs: number;
  lastStatus: number;
  lastLabel: ProviderHealthLabel;
  skipReason?: string | undefined;
  updatedAt: string;
}

export interface TickCatalogState {
  version: 1;
  updatedAt: string;
  providers: Record<string, ProviderCatalogEntry>;
  absenceDetections?: ModelPendingRecord[] | undefined;
  officialNoticeDetections?: OfficialNoticeDetectionRecord[] | undefined;
  routerTargetAliases?: Record<string, string[]> | undefined;
  detectionHistoryError?: 'DETECTION_HISTORY_CAP_EXCEEDED' | undefined;
}

/**
 * K4.8 + C45-WP3 (§4.3 UNVERIFIABLE != ABSENT):
 * Decide whether a model is confirmed present in the L1 catalog.
 * Unscanned, skipped, 401/403, or 5xx providers NEVER fabricate absenceCount > 0.
 * Models in grace-period absence (`absenceCounts[modelId] > 0`) report `l1Exists: false`
 * with their recorded `absenceCount`.
 */
function lookupModelRecordValue<T>(
  record: Readonly<Record<string, T>> | undefined,
  modelId: string
): T | undefined {
  if (!record) return undefined;
  if (record[modelId] !== undefined) return record[modelId];
  const bare = stripModelsNamespace(modelId);
  if (record[bare] !== undefined) return record[bare];
  const prefixed = `models/${bare}`;
  if (record[prefixed] !== undefined) return record[prefixed];
  return undefined;
}

function hasStepWithModelsNamespace(
  collection: ReadonlySet<string> | ReadonlyMap<string, unknown>,
  prefix: string,
  modelId: string
): boolean {
  const bare = stripModelsNamespace(modelId);
  return (
    collection.has(`${prefix}/${modelId}`) ||
    collection.has(`${prefix}/${bare}`) ||
    collection.has(`${prefix}/models/${bare}`)
  );
}

function deleteModelRecordMatching<T>(
  record: Record<string, T> | undefined,
  modelId: string,
  predicate?: (value: T) => boolean
): boolean {
  if (!record) return false;
  const bare = stripModelsNamespace(modelId);
  let deleted = false;
  for (const key of Object.keys(record)) {
    if (key === modelId || stripModelsNamespace(key) === bare) {
      if (!predicate || predicate(record[key]!)) {
        delete record[key];
        deleted = true;
      }
    }
  }
  return deleted;
}

function splitStepNormalized(
  fullStep: string
): { prefix: string; modelId: string; bareModelId: string } | null {
  const slash = fullStep.indexOf('/');
  if (slash <= 0 || slash >= fullStep.length - 1) return null;
  const prefix = fullStep.slice(0, slash);
  const modelId = fullStep.slice(slash + 1);
  return { prefix, modelId, bareModelId: stripModelsNamespace(modelId) };
}

function sameNormalizedFullStep(stepA: string, stepB: string): boolean {
  if (stepA === stepB) return true;
  const parsedA = splitStepNormalized(stepA);
  const parsedB = splitStepNormalized(stepB);
  if (!parsedA || !parsedB) return false;
  return parsedA.prefix === parsedB.prefix && parsedA.bareModelId === parsedB.bareModelId;
}

function hasLiveCatalogMember(
  providerEntry: Pick<ProviderCatalogEntry, 'ids' | 'absenceCounts'> | undefined,
  modelId: string
): boolean {
  if (!providerEntry || !Array.isArray(providerEntry.ids)) return false;
  const bare = stripModelsNamespace(modelId);
  for (const rawId of providerEntry.ids) {
    if (
      (rawId === modelId || stripModelsNamespace(rawId) === bare) &&
      (providerEntry.absenceCounts?.[rawId] ?? 0) === 0
    ) {
      return true;
    }
  }
  return false;
}

function getTargetsForStepNormalized(
  targetsByStep: ReadonlyMap<string, Set<string>>,
  prefix: string,
  modelId: string
): Set<string> | undefined {
  const bare = stripModelsNamespace(modelId);
  const merged = new Set<string>();
  for (const key of [`${prefix}/${modelId}`, `${prefix}/${bare}`, `${prefix}/models/${bare}`]) {
    for (const tgt of targetsByStep.get(key) ?? []) {
      merged.add(tgt);
    }
  }
  return merged.size > 0 ? merged : undefined;
}

export function resolveCatalogPresence(
  providerEntry: ProviderCatalogEntry | undefined,
  modelId: string
): { l1Exists: boolean; absenceCount: number; scanFailed: boolean } {
  if (!providerEntry) {
    return { l1Exists: false, absenceCount: 0, scanFailed: true };
  }
  if (providerEntry.lastStatus === 429) {
    const l1Exists = hasLiveCatalogMember(providerEntry, modelId);
    const recordedAbsence = l1Exists
      ? 0
      : (lookupModelRecordValue(providerEntry.absenceCounts, modelId) ?? 0);
    return {
      l1Exists,
      absenceCount: recordedAbsence,
      scanFailed: !l1Exists && providerEntry.ids.length === 0,
    };
  }
  const scanFailed =
    providerEntry.lastStatus === 0 ||
    Boolean(
      providerEntry.skipReason &&
        providerEntry.skipReason !== 'MIN_INTERVAL_SKIPPED' &&
        providerEntry.skipReason !== '304_NOT_MODIFIED'
    ) ||
    providerEntry.lastLabel === 'SHRINK-GUARD-BLOCKED' ||
    (providerEntry.lastStatus >= 400 && providerEntry.lastStatus !== 429);
  if (scanFailed) {
    return { l1Exists: false, absenceCount: 0, scanFailed: true };
  }
  const l1Exists = hasLiveCatalogMember(providerEntry, modelId);
  const recordedAbsence = l1Exists
    ? 0
    : (lookupModelRecordValue(providerEntry.absenceCounts, modelId) ?? 0);
  return {
    l1Exists,
    absenceCount: recordedAbsence > 0 ? recordedAbsence : l1Exists ? 0 : 1,
    scanFailed: false,
  };
}

export interface TickInboxItem {
  id: string;
  title: string;
  type: 'proposal' | 'warning' | 'info';
  timestamp: string;
  body: string;
  provider?: string | undefined;
  modelId?: string | undefined;
  modelIds?: string[] | undefined;
  action?: 'REMOVE_MODEL' | 'ENABLE_MODEL' | 'ADD_MODEL' | undefined;
  targetTier?: 'A' | 'B' | 'C' | 'UNKNOWN' | undefined;
  label?: string | undefined;
  status?: 'pending' | 'acknowledged' | 'snoozed' | undefined;
  snoozeUntil?: string | undefined;
  proposed_by: { kind: 'system'; source: 'tick' };
}

export interface HarnessProviderTickTarget {
  providerId: string;
  models: string[];
  keyPresent?: boolean | undefined;
  unverifiable?: boolean | undefined;
  unverifiableReason?: string | undefined;
  proxyDelegated?: boolean | undefined;
}

export interface HarnessTickTarget {
  harnessId: string;
  configPath: string;
  defaultModels?: string[] | undefined;
  providers: HarnessProviderTickTarget[];
}

export type BlockedRemovalReason =
  | 'SECONDARY_SOURCE_ONLY'
  | 'SHRINK_CAP_EXCEEDED'
  | 'UNVERIFIABLE_NOT_ABSENT'
  | 'DEFAULT_SLOT_PROTECTED';

export interface TickActionLatencyFields {
  sourcePublishedAt: string | null;
  sourceFirstChangedAt: string | null;
  planCreatedAt: string;
  detectionLatencyMs: number | null;
  detectionKind?: 'absence-settled' | 'official-notice' | 'addition' | undefined;
  episodeId?: string | null | undefined;
  evidenceId?: string | undefined;
  firstQualifyingScanStartedAt?: string | undefined;
  firstPlanCreatedAt?: string | null | undefined;
  publicationToPlanMs?: number | null | undefined;
  /** Canonical source URL of the research-ledger record backing this action. */
  sourceUrl?: string | null | undefined;
  /** Current research-ledger record id (`recordId` changes on resubmission). */
  sourceRecordId?: string | null | undefined;
  /** Stable lineage id derived from canonical provider + model + normalized URL. */
  sourceLineageId?: string | null | undefined;
  sourceShutdownDate?: string | null | undefined;
  sourceDomainVerified?: boolean | undefined;
  sourceSyntheticNotice?: boolean | undefined;
}

export interface TickRouterPlanAction extends TickActionLatencyFields {
  targetType: 'router';
  router: string;
  comboName: string;
  provider: string;
  modelId: string;
  fullStep: string;
  action: 'ADD_MODEL' | 'ENABLE_MODEL' | 'REMOVE_MODEL' | 'DEPRECATION_WARNING';
  reason: string;
  replacementModelId?: string | null | undefined;
}

export interface TickHarnessPlanAction extends TickActionLatencyFields {
  targetType: 'harness';
  harnessId: string;
  configPath: string;
  providerId: string;
  modelId: string;
  action: 'ADD_MODEL' | 'REMOVE_MODEL' | 'DEPRECATION_WARNING';
  reason: string;
  replacementModelId?: string | null | undefined;
}

export interface BlockedRemovalRecord {
  targetType: 'router' | 'harness';
  targetId: string;
  provider: string;
  modelId: string;
  blockedReason: BlockedRemovalReason;
  detail: string;
}

export interface TickPlanFile {
  version: 1;
  mode: EffectiveTickMode;
  planCreatedAt: string;
  planHash: string;
  accounting: {
    requests: number;
    paidRequests: 0;
    tokens: 0;
    llmCalls: 0;
  };
  routerActions: TickRouterPlanAction[];
  harnessActions: TickHarnessPlanAction[];
  blockedRemovals: BlockedRemovalRecord[];
  detectionLatency: DetectionLatencySummary;
  directWriteDrift?: DirectWriteDriftReport | undefined;
}

export interface TickCommandOptions {
  configPath?: string | undefined;
  mode?: AutonomyMode | string | undefined;
  graceCycles?: number | string | undefined;
  maxShrinkRatio?: number | string | undefined;
  minScanIntervalMs?: number | undefined;
  webhookUrl?: string | undefined;
  webhookTimeoutMs?: number | undefined;
  toast?: boolean | undefined;
  json?: boolean | undefined;
  stateDir?: string | undefined;
  plansDir?: string | undefined;
  backupsDir?: string | undefined;
  backupWarnMaxFiles?: number | undefined;
  backupWarnMaxBytes?: number | undefined;
  homeDir?: string | undefined;
  harnessTargets?: HarnessTickTarget[] | undefined;
  nowMs?: number | undefined;
  clock?: (() => number) | undefined;
  /** Programmatic rehearsal only. Requires an injected clock and transport. */
  allowSyntheticNoticeFixture?: boolean | undefined;
  fetchFn?: typeof globalThis.fetch | undefined;
  disabledModels?: Set<string> | undefined;
  routerState?: RouterModelState | undefined;
  routerStates?: Record<string, RouterModelState> | Map<string, RouterModelState> | undefined;
  env?: NodeJS.ProcessEnv | undefined;
}

export interface TickFieldProviderTelemetry {
  providerId: string;
  router: string;
  scanned: boolean;
  ok: boolean;
  status: number;
  label: ProviderHealthLabel;
  errorCode: string | null;
  latencyMs: number | null;
  unverifiable: boolean;
  scannedModels: string[] | null;
  routerModels: string[] | null;
}

export interface TickFieldResources {
  rssBytes: number;
  heapUsedBytes: number;
  cpuUserMs: number;
  cpuSystemMs: number;
}

export interface TickFieldTelemetry {
  startedAt: string;
  endedAt: string;
  durationMs: number;
  resources: TickFieldResources;
  providers: TickFieldProviderTelemetry[];
  combos: Array<{ router: string; name: string; models: string[] }>;
  blockedRemovals: BlockedRemovalRecord[];
  /** C52-R1: true when no public registry is reachable; never merged into provider-error codes. */
  registryMissing?: boolean | undefined;
}

export interface TickRunSummary {
  timestamp: string;
  startedAt?: string | undefined;
  endedAt?: string | undefined;
  durationMs?: number | undefined;
  resources?: TickFieldResources | undefined;
  detectionHistoryError?: 'DETECTION_HISTORY_CAP_EXCEEDED' | undefined;
  mode: AutonomyMode;
  effectiveMode: EffectiveTickMode;
  requests: number;
  paidRequests: 0;
  tokens: 0;
  llmCalls: 0;
  changedProviders: number;
  unchangedProviders: number;
  backoffSkipped: number;
  inboxAdded: number;
  researchQueueCount?: number;
  detectionLatency?: DetectionLatencySummary;
  providers: Array<{
    prefix: string;
    label: ProviderHealthLabel;
    status: number;
    models: number;
    changed: boolean;
    skipReason?: string | undefined;
    added: string[];
    graceAbsent: string[];
    deadConfirmed: string[];
    backoffSec: number;
  }>;
  shrinkBlockReasons?: Record<string, string[]>;
  absentNotInCombo?: Record<string, string[]>;
  webhookDelivery?: WebhookDeliveryResult | undefined;
  directWriteDrift?: DirectWriteDriftReport | undefined;
}

const BACKOFF_MIN_MS = 2 * 60 * 1000;       // 2m
const BACKOFF_MAX_MS = 6 * 60 * 60 * 1000;  // 6h
const BACKOFF_FACTOR = 2;

export function resolveTickStateDir(customDir?: string): string {
  return customDir ?? process.env['ROUTERSYNC_STATE_DIR'] ?? path.join(os.homedir(), '.routersync');
}

export function computeBackoffMs(consecutiveFailures: number): number {
  if (consecutiveFailures <= 0) return 0;
  const raw = BACKOFF_MIN_MS * Math.pow(BACKOFF_FACTOR, consecutiveFailures - 1);
  return Math.min(BACKOFF_MAX_MS, Math.floor(raw));
}

export function classifyFailureLabel(status: number, error?: string): ProviderHealthLabel {
  if (status === 429) return 'QUOTA';
  if (status === 401 || status === 403) return 'AUTH_ERROR';
  if (status === 408 || status >= 500 || status === 0 || (error && error.startsWith('network-'))) {
    return 'TRANSIENT';
  }
  return 'TRANSIENT';
}

function hashIds(ids: readonly string[]): string {
  const sorted = [...ids].sort();
  return createHash('sha256').update(JSON.stringify(sorted)).digest('hex').slice(0, 16);
}

function normalizeModelKey(modelId: string): string {
  return modelId.toLowerCase().replace(/[^a-z0-9]/g, '');
}

function selectNewestEvidence(records: ResearchEvidenceRecord[]): ResearchEvidenceRecord | undefined {
  if (records.length === 0) return undefined;
  return [...records].sort((a, b) => Date.parse(b.submittedAt) - Date.parse(a.submittedAt))[0];
}

export function isOfficialUrlForProvider(provider: string, rawUrl: string | undefined): boolean {
  if (!rawUrl) return false;
  try {
    return verifyProviderSourceDomain(provider, rawUrl).isOfficial;
  } catch {
    return false;
  }
}

export function isVerifiedOfficialLifecycleEvidence(
  evidence: ResearchEvidenceRecord,
  atMs: number,
  allowSyntheticFixture = false
): boolean {
  if (evidence.sourceTier !== 'official' || !evidence.domainVerified ||
      !isOfficialUrlForProvider(evidence.provider, evidence.url) ||
      (!allowSyntheticFixture && evidence.synthetic === true)) return false;
  const submittedMs = parseRemovalEvidenceTimestamp(evidence.submittedAt);
  if (submittedMs === null || submittedMs > atMs) return false;
  if (evidence.verdict !== 'deprecated') return true;
  const publishedMs = parseRemovalEvidenceTimestamp(evidence.publishedAt);
  const shutdownMs = parseRemovalEvidenceTimestamp(evidence.shutdownDate);
  if (evidence.publishedAt != null && (publishedMs === null || publishedMs > submittedMs)) return false;
  if (evidence.shutdownDate != null && shutdownMs === null) return false;
  return publishedMs !== null || shutdownMs !== null;
}

async function discoverLocalHarnessTargets(
  stateDir: string,
  options: TickCommandOptions
): Promise<HarnessTickTarget[]> {
  if (options.harnessTargets !== undefined) {
    return options.harnessTargets;
  }

  const envSource = options.env ?? process.env;
  const tmpRoot = os.tmpdir();
  const stateInTmp = isPathInsideDir(stateDir, tmpRoot);
  const effectiveHomeDir =
    options.homeDir ??
    envSource['ROUTERSYNC_HOME'] ??
    (stateInTmp ? path.join(stateDir, '__isolated_home__') : os.homedir());

  if (!fs.existsSync(effectiveHomeDir)) {
    return [];
  }

  let tierOneIds = new Set<string>();
  try {
    const matrix = loadHarnessMatrix();
    for (const h of matrix.harnesses) {
      if (h.tier === 'A') {
        tierOneIds.add(h.id);
      }
    }
  } catch {
    tierOneIds = new Set(['hermes', 'opencode', 'dsh', 'openmausbot']);
  }

  const discovered: HarnessTickTarget[] = [];
  const seenHarnessIds = new Set<string>();
  for (const harnessId of tierOneIds) {
    try {
      const tierA = inspectTierAHarnessForTick(harnessId, effectiveHomeDir);
      if (tierA) {
        const directProviders: HarnessProviderTickTarget[] = [];
        for (const prov of tierA.providers) {
          if (prov.proxyDelegated) continue;
          if (prov.models.length === 0 && !prov.keyPresent) continue;
          directProviders.push({
            providerId: prov.providerId,
            models: prov.models,
            keyPresent: prov.keyPresent,
            unverifiable: !prov.keyPresent,
            unverifiableReason: !prov.keyPresent ? 'UNVERIFIABLE' : undefined,
          });
        }
        seenHarnessIds.add(harnessId);
        if (directProviders.length > 0) {
          discovered.push({
            harnessId: tierA.harnessId,
            configPath: tierA.configPath,
            defaultModels: tierA.defaultModels,
            providers: directProviders,
          });
        }
        continue;
      }
    } catch {
      // Fall back to read-only AGENT_APP_ADAPTERS below if needed
    }
  }
  for (const adapter of AGENT_APP_ADAPTERS) {
    if (!tierOneIds.has(adapter.app) || seenHarnessIds.has(adapter.app)) continue;
    try {
      const inspection = await adapter.inspect({ homeDir: effectiveHomeDir });
      const directProviders: HarnessProviderTickTarget[] = [];
      for (const prov of inspection.providers) {
        if (prov.kind === 'router') {
          continue; // WP2 PROXY_DELEGATED rule: skip local router proxy entries
        }
        const provModels = inspection.models
          .filter((m) => m.provider === prov.id)
          .map((m) => m.id);
        if (provModels.length === 0) continue;
        directProviders.push({
          providerId: prov.id,
          models: provModels,
          keyPresent: prov.keyPresent,
          unverifiable: prov.kind === 'unknown' && !prov.keyPresent,
          unverifiableReason: prov.kind === 'unknown' && !prov.keyPresent ? 'UNVERIFIABLE' : undefined,
        });
      }
      if (directProviders.length > 0) {
        discovered.push({
          harnessId: inspection.app,
          configPath: inspection.configPath,
          defaultModels: inspection.activeModel !== 'UNKNOWN' ? [inspection.activeModel] : [],
          providers: directProviders,
        });
      }
    } catch {
      // Uninstalled or unreadable harness config: safely ignore in Tier 0 tick
    }
  }

  return discovered;
}

export function loadCatalogState(filePath: string): TickCatalogState {
  if (!fs.existsSync(filePath)) {
    return { version: 1, updatedAt: new Date(0).toISOString(), providers: {} };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as Partial<TickCatalogState>;
    if (parsed && typeof parsed === 'object' && parsed.providers && typeof parsed.providers === 'object') {
      return {
        version: 1,
        updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : new Date(0).toISOString(),
        providers: parsed.providers as Record<string, ProviderCatalogEntry>,
        detectionHistoryError: parsed.detectionHistoryError === 'DETECTION_HISTORY_CAP_EXCEEDED'
          ? parsed.detectionHistoryError : undefined,
        ...(Array.isArray(parsed.absenceDetections)
          ? { absenceDetections: parsed.absenceDetections as ModelPendingRecord[] }
          : {}),
        ...(Array.isArray(parsed.officialNoticeDetections)
          ? { officialNoticeDetections: parsed.officialNoticeDetections as OfficialNoticeDetectionRecord[] }
          : {}),
        ...(parsed.routerTargetAliases &&
        typeof parsed.routerTargetAliases === 'object' &&
        !Array.isArray(parsed.routerTargetAliases)
          ? { routerTargetAliases: parsed.routerTargetAliases as Record<string, string[]> }
          : {}),
      };
    }
  } catch {
    // Corrupted state file: start clean
  }
  return { version: 1, updatedAt: new Date(0).toISOString(), providers: {} };
}

export function loadInboxItems(filePath: string): TickInboxItem[] {
  if (!fs.existsSync(filePath)) return [];
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as unknown;
    if (Array.isArray(parsed)) return parsed as TickInboxItem[];
    if (parsed && typeof parsed === 'object' && Array.isArray((parsed as { items?: unknown[] }).items)) {
      return (parsed as { items: TickInboxItem[] }).items;
    }
  } catch {
    // ignore
  }
  return [];
}

export function collectUsedComboSteps(): Set<string> {
  const used = new Set<string>();
  for (const r of ['9router', 'omniroute'] as const) {
    try {
      const res = readRouterCombos(r);
      if (res.ok && Array.isArray(res.data)) {
        for (const c of res.data) {
          for (const m of c.models) used.add(m);
        }
      }
    } catch {
      // ignore unreadable router DB
    }
  }
  return used;
}

export function loadAllRouterCombos(): Array<{ name: string; router: string; models: string[] }> {
  const list: Array<{ name: string; router: string; models: string[] }> = [];
  for (const r of ['9router', 'omniroute'] as const) {
    try {
      const res = readRouterCombos(r);
      if (res.ok && Array.isArray(res.data)) {
        for (const c of res.data) {
          list.push({ name: c.name, router: r, models: c.models });
        }
      }
    } catch {
      // ignore
    }
  }
  return list;
}


export async function runTickCommand(options: TickCommandOptions = {}): Promise<TickRunSummary> {
  applyLowResourcePriority();
  const requestedMode = resolveAutonomyMode(options.mode, { allowAutoSafe: true });
  const graceCycles = validateGraceCycles(options.graceCycles);
  const maxShrinkRatio = validateMaxShrinkRatio(options.maxShrinkRatio);

  const sDir = resolveTickStateDir(options.stateDir);
  const freezeState = readFreezeState(sDir);
  let effectiveMode: EffectiveTickMode = freezeState.frozen ? 'FROZEN' : requestedMode;
  if (!fs.existsSync(sDir)) fs.mkdirSync(sDir, { recursive: true });

  const tickHrStart = process.hrtime.bigint();
  const tickCpuStart = process.cpuUsage();
  const hasInjectedClock = typeof options.clock === 'function';
  const readClock = options.clock ?? (() => Date.now());
  const nowMs = hasInjectedClock ? readClock() : (options.nowMs ?? Date.now());
  const readPhaseClock = options.nowMs !== undefined && !hasInjectedClock ? () => nowMs : readClock;
  const envSource = options.env ?? process.env;
  const rawHandoffParentPid = envSource[LOCK_HANDOFF_PARENT_PID_ENV];
  const parsedHandoffParentPid =
    typeof rawHandoffParentPid === 'string' && /^[1-9]\d*$/.test(rawHandoffParentPid.trim())
      ? Number(rawHandoffParentPid.trim())
      : undefined;
  const handoffParentPid =
    parsedHandoffParentPid !== undefined && Number.isSafeInteger(parsedHandoffParentPid)
      ? parsedHandoffParentPid
      : undefined;
  const rawHandoffNonce = envSource[LOCK_HANDOFF_NONCE_ENV];
  const handoffNonce =
    typeof rawHandoffNonce === 'string' && isValidHandoffNonce(rawHandoffNonce.trim())
      ? rawHandoffNonce.trim()
      : undefined;
  const lock = tryAcquireTickLock(
    sDir,
    process.pid,
    nowMs,
    undefined,
    handoffParentPid !== undefined && handoffNonce !== undefined
      ? {
          parentPid: handoffParentPid,
          nonce: handoffNonce,
          childPpid: process.ppid,
        }
      : undefined
  );
  if (!lock.acquired) {
    throw new Error(`Another tick instance (pid ${lock.holderPid}) already holds ${lock.lockPath}`);
  }

  try {
    const nowIso = new Date(nowMs).toISOString();
    const resolvedPlansDir = options.plansDir ?? path.join(sDir, 'plans');

    const { config, filePath: loadedConfigFilePath } = loadConfigFile(options.configPath);

    const catalogPath = path.join(sDir, 'tick-catalog.json');
    const statusPath = path.join(sDir, 'status.json');
    const tickLogPath = path.join(sDir, 'tick.log');
    const inboxPath = path.join(sDir, 'inbox.json');
    const tickPlanPath = path.join(resolvedPlansDir, 'tick-plan.json');

    const catalogState = loadCatalogState(catalogPath);
    const usedSteps = collectUsedComboSteps();
    const allCombos = loadAllRouterCombos();
    const harnessTargets = await discoverLocalHarnessTargets(sDir, options);
    const disabledModels = options.disabledModels ?? loadRouterDisabledModels(options.env);
    const evidenceRecords = loadResearchEvidence(sDir);

    const targetsByStep = new Map<string, Set<string>>();
    const targetsByPrefix = new Map<string, Set<string>>();
    const configuredTargetModelsByPrefix = new Map<string, Set<string>>();
    const routerTargetAliases: Record<string, string[]> = {
      ...(catalogState.routerTargetAliases ?? {}),
    };
    for (const c of allCombos) {
      const scopes = new Set<string>([`router:${c.router}/${c.name}`]);
      for (const rCfg of config.routers) {
        if (rCfg.adapter === c.router || rCfg.id === c.router) {
          scopes.add(`router:${rCfg.id}/${c.name}`);
          scopes.add(`router:${rCfg.adapter}/${c.name}`);
        }
      }
      if (scopes.size > 1) {
        const sortedScopes = [...scopes].sort();
        for (const sc of sortedScopes) {
          routerTargetAliases[sc] = sortedScopes;
        }
      }
      for (const m of c.models) {
        const set = targetsByStep.get(m) ?? new Set<string>();
        for (const sc of scopes) set.add(sc);
        targetsByStep.set(m, set);
        const slashIdx = m.indexOf('/');
        if (slashIdx > 0 && slashIdx < m.length - 1) {
          const p = m.slice(0, slashIdx);
          const mId = m.slice(slashIdx + 1);
          const pSet = targetsByPrefix.get(p) ?? new Set<string>();
          for (const sc of scopes) pSet.add(sc);
          targetsByPrefix.set(p, pSet);
          const mSet = configuredTargetModelsByPrefix.get(p) ?? new Set<string>();
          mSet.add(mId);
          configuredTargetModelsByPrefix.set(p, mSet);
        }
      }
    }
    if (Object.keys(routerTargetAliases).length > 0) {
      catalogState.routerTargetAliases = routerTargetAliases;
    }
    const expandTargetAliasGroup = (tgt: string): ReadonlySet<string> => {
      const set = new Set<string>([tgt]);
      for (const alias of routerTargetAliases[tgt] ?? []) {
        set.add(alias);
      }
      const m = /^router:([^/]+)\/(.+)$/.exec(tgt);
      if (m) {
        const [, rId, comboName] = m;
        for (const rCfg of config.routers) {
          if (rCfg.id === rId || rCfg.adapter === rId) {
            set.add(`router:${rCfg.id}/${comboName}`);
            set.add(`router:${rCfg.adapter}/${comboName}`);
          }
        }
      }
      return set;
    };
    for (const ht of harnessTargets) {
      for (const hp of ht.providers) {
        if (hp.proxyDelegated) continue;
        const ref = `harness:${ht.harnessId}`;
        const pSet = targetsByPrefix.get(hp.providerId) ?? new Set<string>();
        pSet.add(ref);
        targetsByPrefix.set(hp.providerId, pSet);
        const explicitUnverifiable =
          Boolean(hp.unverifiable) || isUnverifiableScanState(hp.unverifiableReason);
        for (const m of hp.models) {
          const step = `${hp.providerId}/${m}`;
          const set = targetsByStep.get(step) ?? new Set<string>();
          set.add(ref);
          targetsByStep.set(step, set);
          if (!explicitUnverifiable) {
            const mSet = configuredTargetModelsByPrefix.get(hp.providerId) ?? new Set<string>();
            mSet.add(m);
            configuredTargetModelsByPrefix.set(hp.providerId, mSet);
          }
        }
      }
    }

    const allowSyntheticNoticeFixture =
      options.allowSyntheticNoticeFixture === true &&
      options.clock !== undefined &&
      options.fetchFn !== undefined && isPathInsideDir(sDir, os.tmpdir());
    const isSyntheticNotice = (evidence: ResearchEvidenceRecord): boolean =>
      evidence.synthetic === true;
    const isUsableOfficialEvidence = (evidence: ResearchEvidenceRecord, atMs: number): boolean =>
      isVerifiedOfficialLifecycleEvidence(evidence, atMs, allowSyntheticNoticeFixture);
    function hasActiveVerifiedOfficialDeprecation(
      prefix: string,
      modelId: string,
      atMs: number
    ): boolean {
      const canon = canonicalizeResearchProvider(prefix);
      const fullStep = `${prefix}/${modelId}`;
      const official = selectNewestEvidence(
        evidenceRecords.filter(
          (ev) =>
            (ev.id === fullStep || (ev.provider === canon && ev.modelId === modelId)) &&
            isUsableOfficialEvidence(ev, atMs)
        )
      );
      if (!official || official.verdict !== 'deprecated') return false;
      const shutdownMs = official.shutdownDate ? Date.parse(official.shutdownDate) : null;
      return shutdownMs === null || (Number.isFinite(shutdownMs) && shutdownMs <= atMs);
    }

    const absenceDetections: ModelPendingRecord[] = [...(catalogState.absenceDetections ?? [])];
    const officialNoticeDetections: OfficialNoticeDetectionRecord[] = [
      ...(catalogState.officialNoticeDetections ?? []),
    ];
    const newAbsenceDetectionsThisTick: ModelPendingRecord[] = [];
    const qualifyingScanStarts = new Map<string, number>();
    const newOfficialDetectionSamples: number[] = [];

    const routerStateByRouter = new Map<string, RouterModelState>();
    function getRouterStateFor(routerName: string): RouterModelState | undefined {
      if (options.routerStates instanceof Map) {
        if (options.routerStates.has(routerName)) return options.routerStates.get(routerName);
      } else if (options.routerStates && typeof options.routerStates === 'object') {
        const candidate = (options.routerStates as Record<string, RouterModelState>)[routerName];
        if (candidate) return candidate;
      }
      if (options.routerState) return options.routerState;

      const norm = routerName.toLowerCase();
      if (!routerStateByRouter.has(norm)) {
        try {
          const routerComboModels = new Set<string>();
          for (const c of allCombos) {
            if (c.router.toLowerCase() === norm) {
              for (const m of c.models) routerComboModels.add(m);
            }
          }
          routerStateByRouter.set(
            norm,
            readRouterModelState(norm, { comboModels: routerComboModels, env: options.env })
          );
        } catch {
          // ignore read failure
        }
      }
      return routerStateByRouter.get(norm);
    }

    const directRouterStateByAdapter = new Map<string, RouterModelState>();
    function readDirectRouterModelsFor(
      routerName: string,
      prefix: string,
      providerId?: string
    ): string[] | null {
      const matchedCfg = config.routers.find(
        (r) =>
          r.id.toLowerCase() === routerName.toLowerCase() ||
          r.adapter.toLowerCase() === routerName.toLowerCase()
      );
      const adapterNorm = (matchedCfg?.adapter ?? routerName).toLowerCase();
      if (!directRouterStateByAdapter.has(adapterNorm)) {
        try {
          directRouterStateByAdapter.set(
            adapterNorm,
            readRouterModelState(adapterNorm, {
              availabilitySource: 'direct',
              excludeComboModelsFromAvailability: true,
              env: options.env,
            })
          );
        } catch {
          return null;
        }
      }
      const dState = directRouterStateByAdapter.get(adapterNorm);
      if (!dState) return null;
      const candidateAliases = new Set(
        [
          ...getProviderAliases(prefix),
          ...getProviderAliases(canonicalPrefix(prefix)),
          ...(providerId ? getProviderAliases(providerId) : []),
        ].map((a) => a.toLowerCase())
      );
      const lowerAvailabilityProviders = new Set(
        [...dState.availabilityProviders].map((p) => p.toLowerCase())
      );
      const hasEvidence = [...candidateAliases].some((a) => lowerAvailabilityProviders.has(a));
      if (!hasEvidence) return null;
      const found = new Set<string>();
      for (const full of dState.availableModels) {
        const slash = full.indexOf('/');
        if (slash <= 0) continue;
        const p = full.slice(0, slash).toLowerCase();
        const m = full.slice(slash + 1);
        if (candidateAliases.has(p) && m.length > 0) {
          found.add(m);
        }
      }
      return [...found].sort();
    }

    const fieldProviderTelemetry: TickFieldProviderTelemetry[] = [];
    const tickCfgDirEarly = loadedConfigFilePath ? path.dirname(path.resolve(loadedConfigFilePath)) : undefined;
    const nineCfgEarly = config.routers.find((r) => r.adapter === '9router');
    let nineCompat: ReturnType<typeof probeNineRouterDbCompatibility> | undefined;
    if (nineCfgEarly) {
      try {
        const rawEarlyDb = nineCfgEarly.db?.path?.trim();
        nineCompat = probeNineRouterDbCompatibility(
          rawEarlyDb ? resolveSingleConfiguredDbPath(rawEarlyDb, tickCfgDirEarly) : locateRouterDb('9router'),
          'write'
        );
      } catch {
        nineCompat = probeNineRouterDbCompatibility(undefined, 'write');
      }
    }
    let views: Awaited<ReturnType<typeof buildViews>>;
    try {
      views = await buildViews(config, 'all');
    } catch (err) {
      if (!nineCompat || nineCompat.compatible) throw err;
      const otherRouters = config.routers.filter((r) => r.adapter !== '9router');
      views = otherRouters.length > 0 ? await buildViews({ ...config, routers: otherRouters }, 'all') : [];
    }
    const targets: Array<ProviderTarget & { router: string }> = [];
    const seen = new Set<string>();
    for (const view of views) {
      for (const t of view.targets) {
        if (seen.has(t.prefix)) continue;
        seen.add(t.prefix);
        targets.push(withProviderTargetRouter(t, view.name));
      }
    }

    const routerDeclaredHosts = targets
      .map((t) => {
        if (!t.baseUrl) return '';
        try {
          return new URL(t.baseUrl).hostname;
        } catch {
          return '';
        }
      })
      .filter(Boolean);
    const baseFetch = options.fetchFn ?? globalThis.fetch;
    const strictAccounting = createAccountingFetch(baseFetch);
    const l1AccountingFetch = ((input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      try {
        const rawUrl =
          typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        const { host } = assertAllowedOutboundUrl(rawUrl, {
          extraAllowedHosts: routerDeclaredHosts,
          allowInsecureExtraHosts: true,
        });
        strictAccounting.recordHostRequest(host);
      } catch (err) {
        return Promise.reject(err);
      }
      return baseFetch(input, init);
    }) as typeof globalThis.fetch;

    let requests = 0;
    let changedProviders = 0;
    let unchangedProviders = 0;
    let backoffSkipped = 0;
    const providerSummaries: TickRunSummary['providers'] = [];
    const newInboxCandidates: TickInboxItem[] = [];
    if (effectiveMode === 'auto-safe' && nineCompat && !nineCompat.compatible) {
      effectiveMode = 'propose';
      const isSchema = nineCompat.reason === 'schema-mismatch' || nineCompat.reason === 'db-unreadable';
      const reasonCode = isSchema ? 'NINE_ROUTER_SCHEMA_MISMATCH' : 'NINE_ROUTER_VERSION_UNVERIFIED';
      const safeVer = sanitizeUntrustedString(nineCompat.appVersion ?? '<missing>', 40);
      const detail = isSchema
        ? `appVersion=${safeVer} missingTables=[${nineCompat.missingTables.join(',')}] missingColumns=[${nineCompat.missingColumns.join(',')}]`
        : `appVersion=${safeVer}`;
      const warnBody = `9Router compatibility check failed (${reasonCode}: ${detail}). Tick downgraded to propose-only mode; no router database writes were performed.`;
      console.warn(`[routersync tick] WARNING: ${warnBody}`);
      newInboxCandidates.push({
        id: `auto-safe-not-run-${reasonCode}`,
        title: `[AUTO-SAFE-NOT-RUN] ${reasonCode}`,
        type: 'warning',
        timestamp: nowIso,
        body: warnBody,
        provider: '9router',
        label: 'AUTO-SAFE-NOT-RUN',
        proposed_by: { kind: 'system', source: 'tick' },
      });
    }
    const tickConfigDir = loadedConfigFilePath
      ? path.dirname(path.resolve(loadedConfigFilePath))
      : undefined;
    const tickDbPaths: Partial<Record<ComboRouterKind, string>> = {};
    for (const rCfg of config.routers) {
      if (rCfg.adapter === '9router' || rCfg.adapter === 'omniroute') {
        try {
          const rawDbPath = rCfg.db?.path?.trim();
          tickDbPaths[rCfg.adapter] = rawDbPath
            ? resolveSingleConfiguredDbPath(rawDbPath, tickConfigDir)
            : locateRouterDb(rCfg.adapter);
        } catch {
          // Degrade gracefully when locateRouterDb fails
        }
      }
    }
    const tickSyncStateDir = options.env ? resolveSyncStateDirReadOnly(options.env) : undefined;
    const directWriteDrift = detectDirectWriteDrift({
      syncStateDir: tickSyncStateDir,
      controlStateDir: sDir,
      dbPaths: tickDbPaths,
    });
    const priorApplyHistory = readApplyHistory(sDir);
    const recovered: string[] = [];
    if (directWriteDrift.drifted && priorApplyHistory.valid) {
      const latest = selectLatestApplyHistoryReceipts(priorApplyHistory.receipts);
      directWriteDrift.findings = directWriteDrift.findings.filter(item => {
        const { router, comboName } = item;
        const target = `router:${router}/${comboName}`;
        // Pick the latest receipt BEFORE checking its state. Never revive a superseded intent.
        const receipt = latest.find(entry => entry.receipt.target === target)?.receipt;
        if (!receipt || receipt.success || receipt.readBackVerified || receipt.rolledBack ||
            receipt.sourceOrigin !== 'verified' || receipt.operation !== 'tick-auto-safe' ||
            receipt.source !== 'routersync-tick' || receipt.appliedAtLevel !== 'auto-safe' ||
            receipt.authorizedVia !== 'standing-consent') return true;
        try {
          const refreshed = refreshLastAppliedCombos({
            router, dbPath: tickDbPaths[router], comboNames: [comboName], syncStateDir: tickSyncStateDir,
            // Validate the same snapshot used for the baseline, including the original drift hash.
            acceptSnapshot: (models, hash) => hash === item.actualHash &&
              computeAddPlanHashFromBody({ combo: comboName, models }) === receipt.planHash,
          });
          if (!refreshed) return true;
        } catch {
          return true; // A failed baseline refresh must not silence a drift warning.
        }
        recovered.push(target);
        return false;
      });
      directWriteDrift.drifted = directWriteDrift.findings.length > 0;
    }
    for (const item of directWriteDrift.findings) {
      newInboxCandidates.push({
        id: `direct-write-detected-${item.router}-${item.comboName}-${item.actualHash.slice(0, 12)}`,
        title: `[DIRECT_WRITE_DETECTED] Combo ${item.router}/${item.comboName} bị thay đổi ngoài luồng`,
        type: 'warning',
        timestamp: nowIso,
        body: `Phát hiện băm nội dung lệch với last-applied.json (expected=${item.expectedHash.slice(0, 12)}, actual=${item.actualHash.slice(0, 12)}, updatedAtUnchanged=${item.updatedAtUnchanged}, orderDiffCount=${item.orderDiffCount}). Hệ thống giữ nguyên DB, chờ chủ dự án kiểm tra.`,
        provider: item.router,
        label: 'DIRECT_WRITE_DETECTED',
        proposed_by: { kind: 'system', source: 'tick' },
      });
    }
    const loadedDetectionCount = absenceDetections.length + officialNoticeDetections.length;
    let detectionHistoryCapExceeded = loadedDetectionCount > MAX_DETECTION_RECORDS ||
      (loadedDetectionCount >= MAX_DETECTION_RECORDS &&
        catalogState.detectionHistoryError === 'DETECTION_HISTORY_CAP_EXCEEDED');
    let slotBlockedThisTick = false;
    const completedAt = (episode: DetectionLifecycle): string | undefined =>
      episode.removedAt ?? episode.recoveredAt ?? episode.withdrawnAt ?? episode.supersededAt ?? episode.abandonedAt;
    let completionChanged = false;
    // RS-FIELD-04: Self-heal pre-upgrade split-brain catalog state where a model is live in
    // entry.ids (own raw key absenceCounts === 0) while a namespace-mismatched stale key exists
    // in absenceCounts / firstAbsentAt / pendingEpisodes, without touching real grace-absent ids.
    for (const [provKey, entry] of Object.entries(catalogState.providers)) {
      if (
        entry.lastLabel === 'SKIPPED' &&
        entry.skipReason !== 'MIN_INTERVAL_SKIPPED' &&
        entry.skipReason !== '304_NOT_MODIFIED'
      ) {
        continue;
      }
      const liveBareIds = new Set<string>();
      for (const rawId of entry.ids ?? []) {
        if ((entry.absenceCounts?.[rawId] ?? 0) === 0) {
          liveBareIds.add(stripModelsNamespace(rawId));
        }
      }
      if (liveBareIds.size === 0) continue;
      for (const key of Object.keys(entry.absenceCounts ?? {})) {
        if (liveBareIds.has(stripModelsNamespace(key))) {
          delete entry.absenceCounts[key];
          completionChanged = true;
        }
      }
      if (entry.firstAbsentAt) {
        for (const key of Object.keys(entry.firstAbsentAt)) {
          if (liveBareIds.has(stripModelsNamespace(key))) {
            delete entry.firstAbsentAt[key];
            completionChanged = true;
          }
        }
      }
      if (entry.pendingEpisodes) {
        for (const key of Object.keys(entry.pendingEpisodes)) {
          if (liveBareIds.has(stripModelsNamespace(key))) {
            delete entry.pendingEpisodes[key];
            completionChanged = true;
          }
        }
      }
      for (const ep of absenceDetections) {
        if (
          (ep.provider === provKey || ep.provider === entry.prefix) &&
          liveBareIds.has(stripModelsNamespace(ep.modelId)) &&
          completedAt(ep) === undefined
        ) {
          ep.recoveredAt = nowIso;
          completionChanged = true;
        }
      }
    }
    const episodeMatchesOfficialProof = (
      record: OfficialNoticeDetectionRecord,
      evId: string | undefined,
      epKey: string | undefined
    ): boolean => {
      if (!evId) return false;
      const validEvIds = [record.evidenceId, ...(record.previousEvidenceIds ?? [])];
      const validKeys = [record.recordKey, ...(record.previousRecordKeys ?? [])];
      return validEvIds.includes(evId) && (epKey === undefined || validKeys.includes(epKey));
    };
    const receiptMatchesEpisodeRemoval = (
      cand: ReturnType<typeof readApplyHistory>['receipts'][number],
      episode: ModelPendingRecord | OfficialNoticeDetectionRecord
    ): boolean =>
      (cand.removedModels ?? []).some((rm) => {
        if (
          rm.provider !== episode.provider ||
          stripModelsNamespace(rm.modelId) !== stripModelsNamespace(episode.modelId)
        ) {
          return false;
        }
        if ('recordKey' in episode) {
          return episodeMatchesOfficialProof(episode, rm.detectionEvidenceId, rm.detectionEpisodeId);
        }
        return rm.detectionEpisodeId === episode.episodeId;
      });
    const getEpisodeListedTargets = (
      episode: ModelPendingRecord | OfficialNoticeDetectionRecord
    ): Set<string> | undefined => {
      const parsed = splitStepNormalized(episode.fullStep);
      return parsed
        ? getTargetsForStepNormalized(targetsByStep, parsed.prefix, parsed.modelId)
        : getTargetsForStepNormalized(targetsByStep, episode.provider, episode.modelId);
    };
    const isTargetGroupVerifiedAbsentLive = (
      aliasSet: ReadonlySet<string>,
      episode: ModelPendingRecord | OfficialNoticeDetectionRecord
    ): boolean => {
      const listedTargets = getEpisodeListedTargets(episode);
      for (const a of aliasSet) {
        if (listedTargets?.has(a)) return false;
      }
      const sample = [...aliasSet][0];
      if (!sample) return false;
      if (sample.startsWith('router:')) {
        return allCombos.some((combo) => {
          const configured = config.routers.find(
            (router) => router.id === combo.router || router.adapter === combo.router
          );
          const comboAliases = [combo.router, configured?.id, configured?.adapter]
            .filter((r): r is string => Boolean(r))
            .map((r) => `router:${r}/${combo.name}`);
          return (
            comboAliases.some((ref) => aliasSet.has(ref)) &&
            !combo.models.some((m) => sameNormalizedFullStep(m, episode.fullStep))
          );
        });
      }
      if (sample.startsWith('harness:')) {
        const hId = sample.slice('harness:'.length);
        const ht = harnessTargets.find((target) => target.harnessId === hId);
        if (!ht || !fs.existsSync(ht.configPath)) return false;
        const hasUnverifiableOrProxy = ht.providers.some(
          (p) =>
            p.providerId === episode.provider &&
            (Boolean(p.unverifiable) ||
              isUnverifiableScanState(p.unverifiableReason) ||
              Boolean(p.proxyDelegated))
        );
        if (hasUnverifiableOrProxy) return false;
        const provModels = ht.providers.find((p) => p.providerId === episode.provider)?.models ?? [];
        const epBareModelId = stripModelsNamespace(episode.modelId);
        return !provModels.some(
          (m) => stripModelsNamespace(m) === epBareModelId || sameNormalizedFullStep(m, episode.fullStep)
        );
      }
      return false;
    };
    const isEpisodeFullySettledAcrossTargets = (
      history: ReturnType<typeof readApplyHistory>,
      episode: ModelPendingRecord | OfficialNoticeDetectionRecord,
      optionsForSettle: { checkLiveContradiction: boolean; allowLiveVerifiedFallback: boolean }
    ): boolean => {
      if (!history.present || !history.valid || episode.targetsAffected.length === 0) return false;
      const seenGroups = new Set<string>();
      for (const tgt of episode.targetsAffected) {
        const aliasSet = expandTargetAliasGroup(tgt);
        const groupKey = [...aliasSet].sort().join('\0');
        if (seenGroups.has(groupKey)) continue;
        seenGroups.add(groupKey);

        let latestRolledBackIdx = -1;
        let latestActiveIdx = -1;
        history.receipts.forEach((cand, idx) => {
          if (!cand.success || !cand.readBackVerified || !aliasSet.has(cand.target)) return;
          if (!receiptMatchesEpisodeRemoval(cand, episode)) return;
          if (cand.rolledBack) latestRolledBackIdx = idx;
          else latestActiveIdx = idx;
        });

        if (latestRolledBackIdx > latestActiveIdx) {
          return false;
        }
        if (latestActiveIdx >= 0 && latestActiveIdx > latestRolledBackIdx) {
          if (optionsForSettle.checkLiveContradiction) {
            const listedTargets = getEpisodeListedTargets(episode);
            for (const a of aliasSet) {
              if (listedTargets?.has(a)) return false;
            }
          }
          continue;
        }
        if (!optionsForSettle.allowLiveVerifiedFallback || !isTargetGroupVerifiedAbsentLive(aliasSet, episode)) {
          return false;
        }
      }
      return true;
    };
    const markRemovalCompleted = (
      models: ReadonlyArray<RemovedModelReceiptEvidence>,
      removedAt: string,
      historySnapshot?: ReturnType<typeof readApplyHistory>,
      checkLiveContradiction = false
    ): void => {
      const effectiveHistory = historySnapshot ?? readApplyHistory(sDir);
      if (!effectiveHistory.present || !effectiveHistory.valid) return;
      for (const model of models) {
        const episode = model.detectionEvidenceId
          ? officialNoticeDetections.find(
              (record) =>
                record.provider === model.provider &&
                stripModelsNamespace(record.modelId) === stripModelsNamespace(model.modelId) &&
                episodeMatchesOfficialProof(record, model.detectionEvidenceId, model.detectionEpisodeId)
            )
          : absenceDetections.find((record) => record.episodeId === model.detectionEpisodeId);
        if (!episode || episode.removedAt !== undefined) continue;
        const canComplete = isEpisodeFullySettledAcrossTargets(effectiveHistory, episode, {
          checkLiveContradiction,
          allowLiveVerifiedFallback: true,
        });
        if (canComplete) {
          episode.removedAt = removedAt;
          const provEntry = catalogState.providers[model.provider];
          const epId = 'episodeId' in episode ? episode.episodeId : model.detectionEpisodeId;
          deleteModelRecordMatching(
            provEntry?.pendingEpisodes,
            model.modelId,
            epId !== undefined ? (val) => val === epId : undefined
          );
          completionChanged = true;
        }
      }
    };
    // A signed receipt can survive an interrupted catalog write, while rolled-back or incomplete
    // multi-target receipts keep their affected episodes open until every target is settled.
    if (priorApplyHistory.present && priorApplyHistory.valid) {
      for (const receipt of priorApplyHistory.receipts) {
        if (receipt.success && receipt.readBackVerified && !receipt.rolledBack && receipt.removedModels?.length) {
          markRemovalCompleted(receipt.removedModels, receipt.appliedAt, priorApplyHistory, true);
        }
      }
    }
    // Older propose receipts lack per-model proof. Reconcile terminal state only when apply-history
    // is present & valid and every affected target can be fail-closed verified to no longer list the model.
    if (priorApplyHistory.present && priorApplyHistory.valid) {
      for (const receipt of priorApplyHistory.receipts) {
        if (!receipt.success || !receipt.readBackVerified || receipt.rolledBack ||
            receipt.appliedAtLevel !== 'propose' || receipt.removedModels?.length) continue;
        const appliedAt = parseRemovalEvidenceTimestamp(receipt.appliedAt);
        if (appliedAt === null || appliedAt > nowMs) continue;
        for (const episode of [...absenceDetections, ...officialNoticeDetections]) {
          if (completedAt(episode)) continue;
          const coversReceiptTarget = episode.targetsAffected.some((tgt) =>
            expandTargetAliasGroup(tgt).has(receipt.target)
          );
          if (!coversReceiptTarget) continue;
          const anchor = parseRemovalEvidenceTimestamp(
            'scanStartedAt' in episode ? episode.scanStartedAt : episode.firstQualifyingScanStartedAt
          );
          if (anchor === null || appliedAt <= anchor) continue;
          if (
            isEpisodeFullySettledAcrossTargets(priorApplyHistory, episode, {
              checkLiveContradiction: true,
              allowLiveVerifiedFallback: true,
            })
          ) {
            episode.removedAt = nowIso;
            if ('episodeId' in episode) {
              const provEntry = catalogState.providers[episode.provider];
              deleteModelRecordMatching(
                provEntry?.pendingEpisodes,
                episode.modelId,
                (val) => val === episode.episodeId
              );
            }
            completionChanged = true;
          }
        }
      }
    }
    const pruneDetectionHistory = (): void => {
      const oldestAllowed = nowMs - COMPLETED_DETECTION_RETENTION_MS;
      for (const episodes of [absenceDetections, officialNoticeDetections]) {
        for (let index = episodes.length - 1; index >= 0; index--) {
          const terminalMs = parseRemovalEvidenceTimestamp(completedAt(episodes[index]!));
          if (terminalMs !== null && terminalMs < oldestAllowed) episodes.splice(index, 1);
        }
      }
    };
    pruneDetectionHistory();
    if (absenceDetections.length + officialNoticeDetections.length < MAX_DETECTION_RECORDS) {
      detectionHistoryCapExceeded = false;
    }
    const reserveDetectionSlot = (): boolean => {
      pruneDetectionHistory();
      if (absenceDetections.length + officialNoticeDetections.length < MAX_DETECTION_RECORDS) {
        if (!slotBlockedThisTick) detectionHistoryCapExceeded = false;
        return true;
      }
      slotBlockedThisTick = true;
      detectionHistoryCapExceeded = true;
      return false;
    };
    const addedByPrefix = new Map<string, Set<string>>();
    const shrinkBlockReasons = new Map<string, string[]>();
    const absentNotInCombo = new Map<string, string[]>();

    let proposalPolicy: ReturnType<typeof loadRankingConfig>['config'] | undefined;
    function proposalPosition(combo: { name: string; router: string; models: string[] }, step: string, provider: string): number {
      if (!proposalPolicy) return combo.models.length + 1;
      const index = insertionIndex(combo.name, combo.router, combo.models, step, provider, proposalPolicy, { rankingInbox: newInboxCandidates });
      return (index < 0 ? combo.models.length : index) + 1;
    }
    let blacklistPatterns: string[] = [];
    let blacklistEmptyLogged = false;
    try {
      const { config: rankCfg } = loadRankingConfig(undefined, { quiet: true });
      proposalPolicy = rankCfg;
      blacklistPatterns = rankCfg.blacklist ?? [];
    } catch {
      blacklistPatterns = [];
    }

    for (const t of targets) {
      const prev = catalogState.providers[t.prefix];
      const activeTargetsForPrefix = [
        ...(targetsByPrefix.get(t.prefix) ?? new Set([`router:${t.router}`])),
      ].sort();

      if (t.skipReason || !t.baseUrl) {
        // C45-WP3 §4.3: Skipped/unverifiable provider NEVER increments absenceCounts
        catalogState.providers[t.prefix] = {
          prefix: t.prefix,
          router: t.router,
          contentHash: prev?.contentHash ?? prev?.hash ?? '',
          serverEtag: prev?.serverEtag ?? null,
          hash: prev?.hash ?? '',
          ids: prev?.ids ?? [],
          absenceCounts: prev?.absenceCounts ?? {},
          firstAbsentAt: prev?.firstAbsentAt,
          firstSeenAt: prev?.firstSeenAt,
          pendingEpisodes: prev?.pendingEpisodes,
          qualifyingScanTimestamps: prev?.qualifyingScanTimestamps,
          activeTargets: activeTargetsForPrefix,
          consecutiveFailures: prev?.consecutiveFailures ?? 0,
          backoffUntilMs: prev?.backoffUntilMs ?? 0,
          lastStatus: 0,
          lastLabel: 'SKIPPED',
          skipReason: t.skipReason ?? (t.baseUrl ? undefined : 'missing-base-url'),
          updatedAt: prev?.updatedAt ?? nowIso,
        };
        const skippedReason = t.skipReason ?? (t.baseUrl ? undefined : 'missing-base-url');
        fieldProviderTelemetry.push({
          providerId: t.prefix,
          router: t.router,
          scanned: false,
          ok: false,
          status: 0,
          label: 'SKIPPED',
          errorCode: skippedReason ?? 'SKIPPED',
          latencyMs: null,
          unverifiable: true,
          scannedModels: null,
          routerModels: readDirectRouterModelsFor(t.router, t.prefix, t.id),
        });
        providerSummaries.push({
          prefix: t.prefix,
          label: 'SKIPPED',
          skipReason: skippedReason,
          status: 0,
          models: prev?.ids.length ?? 0,
          changed: false,
          added: [],
          graceAbsent: [],
          deadConfirmed: [],
          backoffSec: 0,
        });
        continue;
      }

      if (prev && prev.backoffUntilMs > nowMs) {
        backoffSkipped++;
        const remSec = Math.ceil((prev.backoffUntilMs - nowMs) / 1000);
        fieldProviderTelemetry.push({
          providerId: t.prefix,
          router: t.router,
          scanned: false,
          ok: false,
          status: prev.lastStatus,
          label: 'BACKOFF',
          errorCode: prev.lastStatus >= 400 ? String(prev.lastStatus) : null,
          latencyMs: null,
          unverifiable: true,
          scannedModels: null,
          routerModels: readDirectRouterModelsFor(t.router, t.prefix, t.id),
        });
        providerSummaries.push({
          prefix: t.prefix,
          label: 'BACKOFF',
          status: prev.lastStatus,
          models: prev.ids.length,
          changed: false,
          skipReason: `BACKOFF_${remSec}s`,
          added: [],
          graceAbsent: [],
          deadConfirmed: [],
          backoffSec: remSec,
        });
        continue;
      }

      const minScanIntervalMs = options.minScanIntervalMs ?? 15 * 60 * 1000;
      const prevUpdatedMs = prev?.updatedAt ? Date.parse(prev.updatedAt) : 0;
      if (
        prev &&
        (prev.contentHash || prev.hash) &&
        prev.lastStatus === 200 &&
        Number.isFinite(prevUpdatedMs) &&
        nowMs - prevUpdatedMs >= 0 &&
        nowMs - prevUpdatedMs < minScanIntervalMs
      ) {
        unchangedProviders++;
        fieldProviderTelemetry.push({
          providerId: t.prefix,
          router: t.router,
          scanned: false,
          ok: true,
          status: prev.lastStatus,
          label: 'UNCHANGED',
          errorCode: null,
          latencyMs: null,
          unverifiable: false,
          scannedModels: null,
          routerModels: readDirectRouterModelsFor(t.router, t.prefix, t.id),
        });
        providerSummaries.push({
          prefix: t.prefix,
          label: 'UNCHANGED',
          status: prev.lastStatus,
          models: prev.ids.length,
          changed: false,
          skipReason: 'MIN_INTERVAL_SKIPPED',
          added: [],
          graceAbsent: [],
          deadConfirmed: [],
          backoffSec: 0,
        });
        continue;
      }

      requests += 1;
      const tickTimeoutMs = isLowResource() ? 8_000 : 12_000;
      const scanStartedAtMs = readPhaseClock();
      const scanStartedAtIso = new Date(scanStartedAtMs).toISOString();
      const fetchHrStart = process.hrtime.bigint();
      const outcome = await fetchModelList(t, {
        fetchFn: l1AccountingFetch,
        timeoutMs: tickTimeoutMs,
        retryDelaysMs: [],
        serverEtag: prev?.serverEtag ?? null,
      });
      const fetchWallMs = Math.max(
        0,
        Math.round(Number(process.hrtime.bigint() - fetchHrStart) / 1_000_000)
      );
      const scanEndedAtMs = readPhaseClock();
      const scanLatencyMs = hasInjectedClock
        ? Math.max(0, scanEndedAtMs - scanStartedAtMs)
        : fetchWallMs;

      if (!outcome.ok || outcome.incomplete || outcome.truncated) {
        const isRedirectBlocked = Boolean(
          outcome.skipReason === 'redirect-blocked' ||
            (typeof outcome.error === 'string' && outcome.error.startsWith('redirect-blocked'))
        );
        const isIncomplete =
          !isRedirectBlocked &&
          Boolean(
            outcome.incomplete ||
              outcome.truncated ||
              outcome.skipReason === 'incomplete-pagination' ||
              outcome.error === 'incomplete-pagination'
          );
        const failLabel: ProviderHealthLabel =
          isIncomplete || isRedirectBlocked
            ? 'TRANSIENT'
            : classifyFailureLabel(outcome.status, outcome.error);
        const skipReason = isRedirectBlocked
          ? 'redirect-blocked'
          : isIncomplete
            ? 'incomplete-pagination'
            : failLabel;
        const failures = (prev?.consecutiveFailures ?? 0) + 1;
        const backoffMs = computeBackoffMs(failures);
        const backoffSec = Math.round(backoffMs / 1000);

        if (failLabel === 'AUTH_ERROR') {
          newInboxCandidates.push({
            id: `auth-error-${t.prefix}-${outcome.status}`,
            title: `[AUTH_ERROR] Provider ${t.prefix} trả về HTTP ${outcome.status}`,
            type: 'warning',
            timestamp: nowIso,
            body: `Provider ${t.prefix} xác thực thất bại (HTTP ${outcome.status}). Cần kiểm tra API key trong router.`,
            provider: t.prefix,
            label: 'AUTH_ERROR',
            proposed_by: { kind: 'system', source: 'tick' },
          });
        }

        catalogState.providers[t.prefix] = {
          prefix: t.prefix,
          router: t.router,
          contentHash: prev?.contentHash ?? prev?.hash ?? '',
          serverEtag: prev?.serverEtag ?? null,
          hash: prev?.hash ?? '',
          ids: prev?.ids ?? [],
          absenceCounts: prev?.absenceCounts ?? {},
          firstAbsentAt: prev?.firstAbsentAt,
          firstSeenAt: prev?.firstSeenAt,
          pendingEpisodes: prev?.pendingEpisodes,
          qualifyingScanTimestamps: prev?.qualifyingScanTimestamps,
          activeTargets: activeTargetsForPrefix,
          consecutiveFailures: failures,
          backoffUntilMs: nowMs + backoffMs,
          lastStatus: outcome.status,
          lastLabel: failLabel,
          skipReason,
          updatedAt: scanStartedAtIso,
        };
        fieldProviderTelemetry.push({
          providerId: t.prefix,
          router: t.router,
          scanned: true,
          ok: false,
          status: outcome.status,
          label: failLabel,
          errorCode: outcome.status > 0 ? String(outcome.status) : (outcome.error ?? skipReason),
          latencyMs: scanLatencyMs,
          unverifiable: true,
          scannedModels: null,
          routerModels: readDirectRouterModelsFor(t.router, t.prefix, t.id),
        });
        providerSummaries.push({
          prefix: t.prefix,
          label: failLabel,
          status: outcome.status,
          models: prev?.ids.length ?? 0,
          changed: false,
          skipReason,
          added: [],
          graceAbsent: [],
          deadConfirmed: [],
          backoffSec,
        });
        continue;
      }

      const nextQualifyingScans = [
        ...(prev?.qualifyingScanTimestamps ?? []),
        scanStartedAtIso,
      ].slice(-50);

      if (outcome.status === 304) {
        qualifyingScanStarts.set(t.prefix, scanStartedAtMs);
        unchangedProviders++;
        catalogState.providers[t.prefix] = {
          ...prev!,
          skipReason: undefined,
          qualifyingScanTimestamps: nextQualifyingScans,
          activeTargets: activeTargetsForPrefix,
          consecutiveFailures: 0,
          backoffUntilMs: 0,
          lastStatus: 304,
          lastLabel: 'UNCHANGED',
          updatedAt: scanStartedAtIso,
        };
        fieldProviderTelemetry.push({
          providerId: t.prefix,
          router: t.router,
          scanned: true,
          ok: true,
          status: 304,
          label: 'UNCHANGED',
          errorCode: null,
          latencyMs: scanLatencyMs,
          unverifiable: false,
          scannedModels: (prev!.ids ?? []).filter(
            (id) => (prev!.absenceCounts?.[id] ?? 0) === 0
          ),
          routerModels: readDirectRouterModelsFor(t.router, t.prefix, t.id),
        });
        providerSummaries.push({
          prefix: t.prefix,
          label: 'UNCHANGED',
          status: 304,
          models: prev!.ids.length,
          changed: false,
          skipReason: '304_NOT_MODIFIED',
          added: [],
          graceAbsent: [],
          deadConfirmed: [],
          backoffSec: 0,
        });
        continue;
      }

      const fetchedIds = [...new Set(outcome.models)].sort();
      const nextHash = hashIds(fetchedIds);
      const nextFirstSeenAt: Record<string, string> = { ...(prev?.firstSeenAt ?? {}) };
      for (const id of fetchedIds) {
        if (!nextFirstSeenAt[id]) {
          nextFirstSeenAt[id] = scanStartedAtIso;
        }
      }

      const configuredIdsForPrefix =
        effectiveMode !== 'observe'
          ? [...(configuredTargetModelsByPrefix.get(t.prefix) ?? [])]
          : [];
      const fetchedSetForShortcut = buildNormalizedModelIdSet(fetchedIds);
      const hasMissingConfiguredTarget = configuredIdsForPrefix.some(
        (id) => !catalogContainsModelId(fetchedSetForShortcut, id)
      );

      if (
        prev &&
        (prev.contentHash ?? prev.hash) === nextHash &&
        Object.keys(prev.absenceCounts ?? {}).length === 0 &&
        !hasMissingConfiguredTarget
      ) {
        qualifyingScanStarts.set(t.prefix, scanStartedAtMs);
        unchangedProviders++;
        catalogState.providers[t.prefix] = {
          ...prev,
          skipReason: undefined,
          contentHash: nextHash,
          serverEtag: outcome.serverEtag ?? prev.serverEtag ?? null,
          hash: nextHash,
          firstSeenAt: nextFirstSeenAt,
          qualifyingScanTimestamps: nextQualifyingScans,
          activeTargets: activeTargetsForPrefix,
          consecutiveFailures: 0,
          backoffUntilMs: 0,
          lastStatus: outcome.status,
          lastLabel: 'UNCHANGED',
          updatedAt: scanStartedAtIso,
        };
        fieldProviderTelemetry.push({
          providerId: t.prefix,
          router: t.router,
          scanned: true,
          ok: true,
          status: outcome.status,
          label: 'UNCHANGED',
          errorCode: null,
          latencyMs: scanLatencyMs,
          unverifiable: false,
          scannedModels: fetchedIds,
          routerModels: readDirectRouterModelsFor(t.router, t.prefix, t.id),
        });
        providerSummaries.push({
          prefix: t.prefix,
          label: 'UNCHANGED',
          status: outcome.status,
          models: prev.ids.length,
          changed: false,
          added: [],
          graceAbsent: [],
          deadConfirmed: [],
          backoffSec: 0,
        });
        continue;
      }

      const prevIds = prev?.ids ?? [];
      if (prevIds.length >= 5) {
        const dropRatio = (prevIds.length - fetchedIds.length) / prevIds.length;
        if (dropRatio > maxShrinkRatio) {
          const warnId = `shrink-${t.prefix}-${nextHash}`;
          newInboxCandidates.push({
            id: warnId,
            title: `${t.prefix}: SHRINK-GUARD-BLOCKED (${prevIds.length} -> ${fetchedIds.length})`,
            type: 'warning',
            timestamp: nowIso,
            body: `Provider ${t.prefix} model list shrank by ${(dropRatio * 100).toFixed(1)}% (> ${(maxShrinkRatio * 100).toFixed(0)}%). Catalog preserved.`,
            provider: t.prefix,
            label: 'SHRINK-GUARD-BLOCKED',
            proposed_by: { kind: 'system', source: 'tick' },
          });
          catalogState.providers[t.prefix] = {
            prefix: t.prefix,
            router: t.router,
            contentHash: prev?.contentHash ?? prev?.hash ?? nextHash,
            serverEtag: prev?.serverEtag ?? null,
            hash: prev?.hash ?? nextHash,
            ids: prevIds,
            absenceCounts: prev?.absenceCounts ?? {},
            firstAbsentAt: prev?.firstAbsentAt,
            firstSeenAt: prev?.firstSeenAt,
            pendingEpisodes: prev?.pendingEpisodes,
            qualifyingScanTimestamps: prev?.qualifyingScanTimestamps,
            activeTargets: activeTargetsForPrefix,
            consecutiveFailures: 0,
            backoffUntilMs: 0,
            lastStatus: outcome.status,
            lastLabel: 'SHRINK-GUARD-BLOCKED',
            updatedAt: scanStartedAtIso,
          };
          fieldProviderTelemetry.push({
            providerId: t.prefix,
            router: t.router,
            scanned: true,
            ok: false,
            status: outcome.status,
            label: 'SHRINK-GUARD-BLOCKED',
            errorCode: 'SHRINK-GUARD-BLOCKED',
            latencyMs: scanLatencyMs,
            unverifiable: true,
            scannedModels: null,
            routerModels: readDirectRouterModelsFor(t.router, t.prefix, t.id),
          });
          providerSummaries.push({
            prefix: t.prefix,
            label: 'SHRINK-GUARD-BLOCKED',
            status: outcome.status,
            models: prevIds.length,
            changed: false,
            added: [],
            graceAbsent: [],
            deadConfirmed: [],
            backoffSec: 0,
          });
          continue;
        }
      }

      qualifyingScanStarts.set(t.prefix, scanStartedAtMs);
      const prevSet = buildNormalizedModelIdSet(prevIds);
      const nextSet = buildNormalizedModelIdSet(fetchedIds);
      const added =
        prevIds.length > 0
          ? fetchedIds.filter((id) => !catalogContainsModelId(prevSet, id))
          : [];
      addedByPrefix.set(t.prefix, new Set(added));
      const nextAbsence: Record<string, number> = {};
      const nextFirstAbsentAt: Record<string, string> = { ...(prev?.firstAbsentAt ?? {}) };
      const nextPendingEpisodes: Record<string, string> = {};
      for (const [pendModelId, pendEpId] of Object.entries(prev?.pendingEpisodes ?? {})) {
        const openEp = absenceDetections.find(
          (ep) =>
            ep.provider === t.prefix &&
            stripModelsNamespace(ep.modelId) === stripModelsNamespace(pendModelId) &&
            ep.episodeId === pendEpId &&
            completedAt(ep) === undefined
        );
        if (openEp) {
          nextPendingEpisodes[pendModelId] = pendEpId;
        }
      }
      const graceAbsent: string[] = [];
      const deadConfirmed: string[] = [];
      const newlyPendingIds: string[] = [];

      const candidatesToCheck = new Set<string>();
      const seenCandidateBareIds = new Set<string>();
      for (const candidateId of [
        ...prevIds,
        ...Object.keys(prev?.absenceCounts ?? {}),
        ...configuredIdsForPrefix,
      ]) {
        const bareCandidate = stripModelsNamespace(candidateId);
        if (seenCandidateBareIds.has(bareCandidate)) continue;
        seenCandidateBareIds.add(bareCandidate);
        candidatesToCheck.add(candidateId);
      }

      for (const id of candidatesToCheck) {
        const bareId = stripModelsNamespace(id);
        if (catalogContainsModelId(nextSet, id)) {
          delete nextFirstAbsentAt[id];
          delete nextFirstAbsentAt[bareId];
          delete nextFirstAbsentAt[`models/${bareId}`];
          const activeEpisode = absenceDetections.find(
            (episode) =>
              episode.provider === t.prefix &&
              stripModelsNamespace(episode.modelId) === bareId &&
              completedAt(episode) === undefined
          );
          if (activeEpisode) activeEpisode.recoveredAt = scanStartedAtIso;
          delete nextPendingEpisodes[id];
          delete nextPendingEpisodes[bareId];
          delete nextPendingEpisodes[`models/${bareId}`];
          continue;
        }
        const isReferencedInTargets =
          hasStepWithModelsNamespace(usedSteps, t.prefix, id) ||
          hasStepWithModelsNamespace(targetsByStep, t.prefix, id);
        const firstAbsentIso = lookupModelRecordValue(nextFirstAbsentAt, id);
        const absentDurationMs = firstAbsentIso ? scanStartedAtMs - Date.parse(firstAbsentIso) : 0;
        if (absentDurationMs > 7 * 24 * 3600 * 1000 && !isReferencedInTargets) {
          const episode = absenceDetections.find(
            (record) =>
              record.provider === t.prefix &&
              stripModelsNamespace(record.modelId) === bareId &&
              completedAt(record) === undefined
          );
          if (episode) episode.abandonedAt = scanStartedAtIso;
          delete nextFirstAbsentAt[id];
          delete nextFirstAbsentAt[bareId];
          delete nextFirstAbsentAt[`models/${bareId}`];
          delete nextAbsence[id];
          delete nextFirstSeenAt[id];
          delete nextPendingEpisodes[id];
          delete nextPendingEpisodes[bareId];
          delete nextPendingEpisodes[`models/${bareId}`];
          continue;
        }

        if (!firstAbsentIso) {
          nextFirstAbsentAt[id] = scanStartedAtIso;
        } else if (!nextFirstAbsentAt[id]) {
          nextFirstAbsentAt[id] = firstAbsentIso;
        }
        const count = (lookupModelRecordValue(prev?.absenceCounts, id) ?? 0) + 1;
        nextAbsence[id] = count;
        if (count < graceCycles) {
          graceAbsent.push(id);
        } else {
          deadConfirmed.push(id);
        }

        if (
          effectiveMode !== 'observe' &&
          !lookupModelRecordValue(nextPendingEpisodes, id) &&
          isReferencedInTargets &&
          !hasActiveVerifiedOfficialDeprecation(t.prefix, id, scanStartedAtMs)
        ) {
          newlyPendingIds.push(id);
        }
      }

      if (newlyPendingIds.length > 0) {
        const rawCommitMs = readPhaseClock();
        // Fixed or injected clocks can deliberately place both events at the same instant.
        const simulatesClock = hasInjectedClock || options.nowMs !== undefined;
        const modelPendingAtMs =
          simulatesClock && rawCommitMs === scanStartedAtMs ? scanStartedAtMs + 1 : rawCommitMs;
        const modelPendingAtIso = new Date(modelPendingAtMs).toISOString();
        const epDetectionMs = modelPendingAtMs - scanStartedAtMs;
        for (const id of newlyPendingIds) {
          const fullStep = `${t.prefix}/${id}`;
          const episodeId = `ep-${JSON.stringify([t.prefix, id, scanStartedAtMs])}`;
          const barePendingId = stripModelsNamespace(id);
          const existingEpisode = absenceDetections.find(
            (episode) =>
              episode.provider === t.prefix &&
              stripModelsNamespace(episode.modelId) === barePendingId &&
              completedAt(episode) === undefined
          );
          if (existingEpisode) {
            nextPendingEpisodes[id] = existingEpisode.episodeId;
            continue;
          }
          if (!reserveDetectionSlot()) continue;
          nextPendingEpisodes[id] = episodeId;
          const affected = [
            ...(getTargetsForStepNormalized(targetsByStep, t.prefix, id) ??
              targetsByPrefix.get(t.prefix) ??
              new Set<string>()),
          ].sort();
          const pendingRec: ModelPendingRecord = {
            episodeId,
            provider: t.prefix,
            modelId: id,
            fullStep,
            status: 'model_pending',
            scanStartedAt: scanStartedAtIso,
            modelPendingAt: modelPendingAtIso,
            detectionMs: epDetectionMs,
            targetsAffected: affected,
          };
          absenceDetections.push(pendingRec);
          newAbsenceDetectionsThisTick.push(pendingRec);
        }
      }

      const effectiveIds = [...new Set([...fetchedIds, ...graceAbsent])].sort();
      const didChange =
        !prev ||
        (prev.contentHash ?? prev.hash) !== nextHash ||
        deadConfirmed.length > 0 ||
        added.length > 0;
      if (didChange) changedProviders++;
      else unchangedProviders++;

      catalogState.providers[t.prefix] = {
        prefix: t.prefix,
        router: t.router,
        contentHash: nextHash,
        serverEtag: outcome.serverEtag ?? null,
        hash: nextHash,
        ids: effectiveIds,
        absenceCounts: nextAbsence,
        firstAbsentAt: nextFirstAbsentAt,
        firstSeenAt: nextFirstSeenAt,
        pendingEpisodes: nextPendingEpisodes,
        qualifyingScanTimestamps: nextQualifyingScans,
        activeTargets: activeTargetsForPrefix,
        consecutiveFailures: 0,
        backoffUntilMs: 0,
        lastStatus: outcome.status,
        lastLabel: didChange ? 'OK' : 'UNCHANGED',
        updatedAt: scanStartedAtIso,
      };

      const candidateModels = prevIds.length === 0 ? fetchedIds : added;
      if (candidateModels.length > 0) {
        if (blacklistPatterns.length === 0 && !blacklistEmptyLogged) {
          console.log('BLACKLIST=none');
          blacklistEmptyLogged = true;
        }

        const allowedCandidates = candidateModels.filter(
          (candidateId) =>
            !isBlacklisted(candidateId, blacklistPatterns) &&
            !isBlacklisted(`${t.prefix}/${candidateId}`, blacklistPatterns)
        );

        const rState = getRouterStateFor(t.router);
        const tierCModels = allowedCandidates.filter(
          (id) => resolveModelTier(t.prefix, id, usedSteps, disabledModels, rState) === 'C'
        );
        const tierBModels = allowedCandidates.filter(
          (id) => resolveModelTier(t.prefix, id, usedSteps, disabledModels, rState) === 'B'
        );

        if (tierCModels.length > 0) {
          newInboxCandidates.push({
            id: `new-candidate-${t.prefix}-${nextHash}`,
            title: `${t.prefix}: ${tierCModels.length} NEW-CANDIDATE model(s)`,
            type: 'proposal',
            timestamp: nowIso,
            body: `Discovered new model(s) on ${t.prefix}: ${tierCModels.slice(0, 10).join(', ')}${tierCModels.length > 10 ? ` (+${tierCModels.length - 10} more)` : ''}`,
            provider: t.prefix,
            modelIds: tierCModels,
            action: 'ADD_MODEL',
            targetTier: 'A',
            label: 'NEW-CANDIDATE',
            proposed_by: { kind: 'system', source: 'tick' },
          });
        }

        if (tierBModels.length > 0) {
          newInboxCandidates.push({
            id: `enable-candidate-${t.prefix}-${nextHash}`,
            title: `${t.prefix}: ${tierBModels.length} ENABLE-CANDIDATE model(s) (Tier B)`,
            type: 'proposal',
            timestamp: nowIso,
            body: `Discovered model(s) on ${t.prefix} currently disabled in router: ${tierBModels.slice(0, 10).join(', ')}${tierBModels.length > 10 ? ` (+${tierBModels.length - 10} more)` : ''}`,
            provider: t.prefix,
            modelIds: tierBModels,
            action: 'ENABLE_MODEL',
            targetTier: 'A',
            label: 'ENABLE-CANDIDATE',
            proposed_by: { kind: 'system', source: 'tick' },
          });
        }

        for (const addedId of prevIds.length > 0 ? allowedCandidates : []) {
          const tier = resolveModelTier(t.prefix, addedId, usedSteps, disabledModels, rState);
          if (tier === 'A' || tier === 'UNKNOWN') continue;

          const fullStep = `${t.prefix}/${addedId}`;
          const isTierB = tier === 'B';
          const action = isTierB ? 'ENABLE_MODEL' : 'ADD_MODEL';
          const label = isTierB ? 'ENABLE-CANDIDATE' : 'NEW-CANDIDATE';
          const idPrefix = isTierB ? 'enable-candidate-combo' : 'new-candidate-combo';

          for (const combo of allCombos) {
            const usesPrefix = combo.models.some((m) => m.startsWith(`${t.prefix}/`));
            if (usesPrefix && !combo.models.includes(fullStep)) {
              newInboxCandidates.push({
                id: `${idPrefix}-${combo.name}-${t.prefix}-${addedId}`,
                title: `[${label}] ${isTierB ? 'Kích hoạt' : 'Thêm'} ${fullStep} vào combo ${combo.name}`,
                type: 'proposal',
                timestamp: nowIso,
                body: `Model ${fullStep} (${isTierB ? 'Tier B' : 'Tier C'}) từ L1 scan; đề xuất ${action} cho combo ${combo.name} ở vị trí ${proposalPosition(combo, fullStep, t.prefix)}.`,
                provider: t.prefix,
                modelId: addedId,
                action,
                targetTier: 'A',
                label,
                proposed_by: { kind: 'system', source: 'tick' },
              });
            }
          }
        }
      }

      for (const deadId of deadConfirmed) {
        const fullStep = `${t.prefix}/${deadId}`;
        const rState = getRouterStateFor(t.router);
        const deadTier = resolveModelTier(t.prefix, deadId, usedSteps, disabledModels, rState);
        if (deadTier === 'C' || deadTier === 'UNKNOWN') {
          const notInCombo = absentNotInCombo.get(t.prefix) ?? [];
          notInCombo.push(fullStep);
          absentNotInCombo.set(t.prefix, notInCombo);
          continue;
        }

        const count =
          lookupModelRecordValue(nextAbsence, deadId) ??
          ((lookupModelRecordValue(prev?.absenceCounts, deadId) ?? 0) + 1);
        const deadFirstAbsentIso = lookupModelRecordValue(nextFirstAbsentAt, deadId);
        const firstAbsentMs = deadFirstAbsentIso ? Date.parse(deadFirstAbsentIso) : nowMs;
        const deadConfirmedNormSet = buildNormalizedModelIdSet(deadConfirmed);

        const matchingCombos = allCombos.filter((c) =>
          c.models.some((m) => {
            const slash = m.indexOf('/');
            if (slash <= 0 || slash >= m.length - 1) return false;
            return (
              m.slice(0, slash) === t.prefix &&
              stripModelsNamespace(m.slice(slash + 1)) === stripModelsNamespace(deadId)
            );
          })
        );
        let comboStepCount = 1;
        let dropCount = 1;
        if (matchingCombos.length > 0) {
          const targetCombo = matchingCombos[0]!;
          comboStepCount = targetCombo.models.length;
          dropCount = targetCombo.models.filter((m) => {
            const slash = m.indexOf('/');
            if (slash <= 0 || slash >= m.length - 1) return false;
            const p = m.slice(0, slash);
            const id = m.slice(slash + 1);
            return p === t.prefix && catalogContainsModelId(deadConfirmedNormSet, id);
          }).length;
        }

        const isUnsupportedGateway = !providerHasSingleModelGet(t.prefix);
        if (isUnsupportedGateway) {
          const asCheck = evaluateAbsentStable({
            id: deadId,
            prefix: t.prefix,
            absenceCount: count,
            firstAbsentAtMs: firstAbsentMs,
            nowMs,
            lastLabel: 'ABSENT',
            l2ExternalExists: false,
            providerCoveredByExternal: false,
            comboStepCount,
            dropCount,
          });

          if (asCheck.isAbsentStable) {
            newInboxCandidates.push({
              id: `absent-stable-${t.prefix}-${deadId}`,
              title: `${fullStep}: ABSENT-STABLE (gateway không hỗ trợ GET đơn lẻ; vắng >= 3 chu kỳ & >= 24h)`,
              type: 'proposal',
              timestamp: nowIso,
              body: `Model ${fullStep} vắng mặt ${count} lần quét trải dài >= 24h, không tồn tại ở nguồn ngoài, đạt hạn mức co rút (${dropCount}/${comboStepCount}). Đề xuất gỡ bỏ an toàn.`,
              provider: t.prefix,
              modelId: deadId,
              action: 'REMOVE_MODEL',
              targetTier: 'B',
              label: 'ABSENT-STABLE',
              proposed_by: { kind: 'system', source: 'tick' },
            });
            continue;
          }
          if (asCheck.reasons.length > 0) {
            const existing = shrinkBlockReasons.get(t.prefix) ?? [];
            existing.push(`${deadId}: ${asCheck.reasons.join('; ')}`);
            shrinkBlockReasons.set(t.prefix, existing);
          }
        }

        if (hasStepWithModelsNamespace(usedSteps, t.prefix, deadId)) {
          newInboxCandidates.push({
            id: `absent-unconfirmed-${t.prefix}-${deadId}`,
            title: `${fullStep}: ABSENT-UNCONFIRMED (vắng >= ${graceCycles} chu kỳ, chưa có GET đơn lẻ)`,
            type: 'proposal',
            timestamp: nowIso,
            body: `Model ${fullStep} vắng mặt trong ${count} chu kỳ quét L1; cần xác minh thêm trước khi gỡ.`,
            provider: t.prefix,
            modelId: deadId,
            action: 'REMOVE_MODEL',
            targetTier: 'B',
            label: 'ABSENT-UNCONFIRMED',
            proposed_by: { kind: 'system', source: 'tick' },
          });
        } else {
          const notInCombo = absentNotInCombo.get(t.prefix) ?? [];
          notInCombo.push(fullStep);
          absentNotInCombo.set(t.prefix, notInCombo);
        }
      }

      fieldProviderTelemetry.push({
        providerId: t.prefix,
        router: t.router,
        scanned: true,
        ok: true,
        status: outcome.status,
        label: didChange ? 'OK' : 'UNCHANGED',
        errorCode: null,
        latencyMs: scanLatencyMs,
        unverifiable: false,
        scannedModels: fetchedIds,
        routerModels: readDirectRouterModelsFor(t.router, t.prefix, t.id),
      });
      providerSummaries.push({
        prefix: t.prefix,
        label: didChange ? 'OK' : 'UNCHANGED',
        status: outcome.status,
        models: effectiveIds.length,
        changed: didChange,
        added,
        graceAbsent,
        deadConfirmed,
        backoffSec: 0,
      });
    }

    catalogState.updatedAt = nowIso;
    catalogState.absenceDetections = absenceDetections;
    catalogState.officialNoticeDetections = [...officialNoticeDetections];
    atomicWriteFileSync(catalogPath, JSON.stringify(catalogState, null, 2));

    // A3: Run L2 (1h TTL) and L3 (24h TTL) scans and aggregate requests into unified accounting
    const l2Res = await runL2Scan({ stateDir: sDir, nowMs, fetchFn: strictAccounting.fetchFn });
    const l3Res = await runL3Scan({ stateDir: sDir, nowMs, fetchFn: strictAccounting.fetchFn });
    let totalRequests = requests + l2Res.requests + l3Res.requests;

    const resolveTickOpenCodeMdProv = (prefix: string): 'opencode' | 'opencode-go' | null => {
      const canon = canonicalProviderId(prefix);
      if (canon === 'opencode') return 'opencode';
      if (canon === 'opencode-go') return 'opencode-go';
      return null;
    };
    const hasOpenCodeMdCatalog = (mdProv: 'opencode' | 'opencode-go'): boolean => {
      if (Array.isArray(l2Res.state.modelsDevProviders)) {
        return l2Res.state.modelsDevProviders.includes(mdProv);
      }
      const pref = `${mdProv}/`;
      return Object.keys(l2Res.state.models).some((k) => k.toLowerCase().startsWith(pref));
    };
    const lookupTickL2Entry = (prefix: string, modelId: string) => {
      const aliasProv = PROVIDER_ALIASES[prefix.toLowerCase()];
      const candidates = [
        `${prefix}/${modelId}`,
        ...(aliasProv ? [`${aliasProv}/${modelId}`] : []),
        ...equivalentProviderKeys(prefix).map((eq) => `${eq}/${modelId}`),
      ];
      for (const ck of candidates) {
        const found = l2Res.state.models[ck];
        if (found) return found;
      }
      const bare = l2Res.state.models[modelId];
      if (
        bare &&
        (!bare.provider ||
          canonicalProviderId(bare.provider) === canonicalProviderId(prefix) ||
          (canonicalProviderId(prefix) === 'openrouter' && modelId.includes('/')) ||
          bare.source === 'openrouter' ||
          bare.source === 'both')
      ) {
        return bare;
      }
      return undefined;
    };

    // C45-WP3 §3.1: Join research-evidence.json with L1/L2/L3 verification
    const matchedEvidenceRecordIds = new Set<string>();

    const verifyRecordsByStep = new Map<string, ModelVerificationRecord>();
    try {
      const { runVerifyPhase } = await import('../verify/verifier.js');
      const targetSteps = new Set<string>();
      for (const c of allCombos) {
        for (const m of c.models) targetSteps.add(m);
      }
      for (const ht of harnessTargets) {
        for (const hp of ht.providers) {
          for (const m of hp.models) {
            targetSteps.add(`${hp.providerId}/${m}`);
          }
        }
      }
      for (const [prefix, addedSet] of addedByPrefix.entries()) {
        for (const addedId of addedSet) {
          targetSteps.add(`${prefix}/${addedId}`);
        }
      }

      const realModels: Array<{
        id: string;
        prefix: string;
        l1Exists?: boolean | undefined;
        l1Status?: number | undefined;
        absenceCount?: number | undefined;
        firstAbsentAtMs?: number | undefined;
        lastSeenAt?: string | undefined;
        isAdded?: boolean | undefined;
        isUnscanned?: boolean | undefined;
        unscannedReason?: string | undefined;
      }> = [];

      for (const step of targetSteps) {
        const slashIdx = step.indexOf('/');
        const prefix = slashIdx !== -1 ? step.slice(0, slashIdx) : 'unknown';
        const id = slashIdx !== -1 ? step.slice(slashIdx + 1) : step;
        const provEntry =
          lookupByProviderAlias(catalogState.providers, prefix) ??
          catalogState.providers[canonicalPrefix(prefix)];
        const isSkippedScan =
          !provEntry ||
          (Boolean(provEntry.skipReason) &&
            provEntry.skipReason !== 'MIN_INTERVAL_SKIPPED' &&
            provEntry.skipReason !== '304_NOT_MODIFIED' &&
            provEntry.lastStatus === 0);
        const unscannedReason = isSkippedScan
          ? (provEntry?.skipReason ?? (!provEntry ? 'chưa-quét' : undefined))
          : undefined;
        const presence = resolveCatalogPresence(provEntry, id);
        const l1Exists = presence.l1Exists;
        const l1Status = provEntry ? provEntry.lastStatus : 0;
        const absenceCount = presence.absenceCount;
        const firstAbsentAt = lookupModelRecordValue(provEntry?.firstAbsentAt, id);
        const firstAbsentAtMs = firstAbsentAt ? Date.parse(firstAbsentAt) : undefined;
        const addedSetForPrefix = lookupByProviderAlias(addedByPrefix, prefix);
        const isAdded = addedSetForPrefix ? catalogContainsModelId(addedSetForPrefix, id) : false;

        realModels.push({
          id,
          prefix,
          l1Exists,
          l1Status,
          absenceCount,
          firstAbsentAtMs,
          lastSeenAt: provEntry?.updatedAt,
          isAdded,
          isUnscanned: isSkippedScan,
          unscannedReason,
        });
      }

      const verifySummary = await runVerifyPhase({
        stateDir: sDir,
        nowMs,
        models: realModels,
        combos: allCombos,
        evidenceRecords,
        fetchFn: strictAccounting.fetchFn,
        silent: true,
      });
      totalRequests += verifySummary.accounting?.requests ?? 0;

      for (const rec of verifySummary.records) {
        verifyRecordsByStep.set(rec.fullStep, rec);
      }

      const alertLabels = new Set(['NGHI-NGỪNG', 'SẮP-NGỪNG', 'ĐÃ-XÁC-NHẬN-NGỪNG', 'CHƯA-XÁC-MINH']);
      for (const rec of verifySummary.records) {
        if (!usedSteps.has(rec.fullStep)) continue;
        const isActionable =
          rec.label === 'ĐÃ-XÁC-NHẬN-NGỪNG' ||
          rec.label === 'SẮP-NGỪNG' ||
          ((rec.label === 'NGHI-NGỪNG' || rec.label === 'CHƯA-XÁC-MINH') &&
            !rec.unscannedReason &&
            (rec.l1.absenceCount ?? 0) >= 2);

        if (alertLabels.has(rec.label) && isActionable) {
          newInboxCandidates.push({
            id: `${rec.prefix}/${rec.id}/${rec.label}`,
            title: `[${rec.label}] ${rec.prefix}/${rec.id}`,
            type: 'warning',
            timestamp: nowIso,
            body: `Model ${rec.prefix}/${rec.id} được gắn nhãn ${rec.label}. Cần chú ý khi định tuyến.`,
            provider: rec.prefix,
            label: rec.label,
            proposed_by: { kind: 'system', source: 'tick' },
          });
        }
      }
    } catch {
      // Non-fatal verify phase error
    }

    // Helper: lookup matching submitted evidence records for (prefix, modelId)
    function findEvidenceForModel(prefix: string, modelId: string): {
      official?: ResearchEvidenceRecord | undefined;
      secondary?: ResearchEvidenceRecord | undefined;
      all: ResearchEvidenceRecord[];
    } {
      const canon = canonicalizeResearchProvider(prefix);
      const fullStep = `${prefix}/${modelId}`;
      const matched = evidenceRecords.filter(
        (ev) => ev.id === fullStep || (ev.provider === canon && ev.modelId === modelId)
      );
      for (const ev of matched) {
        matchedEvidenceRecordIds.add(ev.recordId);
      }
      return {
        official: selectNewestEvidence(
          matched.filter((ev) => isUsableOfficialEvidence(ev, qualifyingScanStarts.get(prefix) ?? nowMs))
        ),
        secondary: selectNewestEvidence(matched.filter((ev) => ev.sourceTier === 'secondary')),
        all: matched,
      };
    }

    const latchOfficialScan = (
      provider: string,
      modelId: string,
      evidenceId: string,
      publishedAt: string | null,
      synthetic: boolean,
      effectiveAtMs: number,
      legacyRecordId?: string,
      provenance?: {
        sourceUrl?: string | null | undefined;
        sourceRecordId?: string | null | undefined;
        sourceLineageId?: string | null | undefined;
        sourceShutdownDate?: string | null | undefined;
        sourceDomainVerified?: boolean | undefined;
      } | undefined
    ): OfficialNoticeDetectionRecord | undefined => {
      const fullStep = `${provider}/${modelId}`;
      const scanStartedAtMs = qualifyingScanStarts.get(provider);
      const scoped = officialNoticeDetections.filter((notice) =>
        notice.fullStep === fullStep && notice.synthetic === synthetic
      );
      const current = scoped.find((notice) => !notice.withdrawnAt && !notice.supersededAt &&
        (notice.evidenceId === evidenceId || (legacyRecordId !== undefined && notice.evidenceId === legacyRecordId)));
      if (scanStartedAtMs === undefined) return current;
      if (scanStartedAtMs < effectiveAtMs) return undefined;

      const active = scoped.filter((notice) => completedAt(notice) === undefined);
      const earliestAnchor = Math.min(...active.map((notice) => Date.parse(notice.firstQualifyingScanStartedAt)));
      const canonicalProvider = canonicalizeResearchProvider(provider);
      const gapCandidates = evidenceRecords.filter((evidence) =>
        evidence.provider === canonicalProvider && evidence.modelId === modelId &&
        !isSyntheticNotice(evidence) && isUsableOfficialEvidence(evidence, scanStartedAtMs) &&
        (evidence.verdict === 'active' || evidence.verdict === 'upcoming_deprecation' ||
          (evidence.verdict === 'deprecated' &&
            (parseRemovalEvidenceTimestamp(evidence.shutdownDate) ?? 0) > Date.parse(evidence.submittedAt)))
      );
      const latestGap = selectNewestEvidence(gapCandidates);
      const gapAt = latestGap ? Date.parse(latestGap.submittedAt) : Number.NEGATIVE_INFINITY;
      if (active.length > 0 && gapAt <= earliestAnchor) {
        // Continuous actionable chain (no verified non-actionable gap after earliestAnchor):
        // keep anchor and any existing firstPlanCreatedAt/detectionMs latch intact, updating provenance in place.
        const primary = active.reduce((best, cand) =>
          Date.parse(cand.firstQualifyingScanStartedAt) <= Date.parse(best.firstQualifyingScanStartedAt)
            ? cand
            : best
        );
        const prevEvidenceId = primary.evidenceId;
        const prevRecordKey = primary.recordKey;
        const anchorMs = Math.min(earliestAnchor, scanStartedAtMs);
        primary.firstQualifyingScanStartedAt = new Date(anchorMs).toISOString();
        primary.evidenceId = evidenceId;
        primary.sourcePublishedAt = publishedAt;
        primary.sourceUrl = provenance?.sourceUrl ?? primary.sourceUrl ?? null;
        primary.sourceRecordId = provenance?.sourceRecordId ?? primary.sourceRecordId ?? null;
        primary.sourceLineageId = provenance?.sourceLineageId ?? primary.sourceLineageId ?? null;
        primary.sourceShutdownDate =
          provenance?.sourceShutdownDate ?? primary.sourceShutdownDate ?? null;
        primary.sourceDomainVerified =
          provenance?.sourceDomainVerified ?? primary.sourceDomainVerified ?? false;
        const keyAnchor = primary.episodeStartedAt ?? primary.firstQualifyingScanStartedAt;
        const nextRecordKey = JSON.stringify([fullStep, evidenceId, keyAnchor]);
        primary.recordKey = nextRecordKey;
        if (prevEvidenceId && prevEvidenceId !== evidenceId) {
          const prevEvList = [...(primary.previousEvidenceIds ?? [])];
          if (!prevEvList.includes(prevEvidenceId)) prevEvList.push(prevEvidenceId);
          const filteredEv = prevEvList.filter((id) => id !== evidenceId);
          if (filteredEv.length > 0) primary.previousEvidenceIds = filteredEv;
          else delete primary.previousEvidenceIds;
        } else if (primary.previousEvidenceIds) {
          const filteredEv = primary.previousEvidenceIds.filter((id) => id !== evidenceId);
          if (filteredEv.length > 0) primary.previousEvidenceIds = filteredEv;
          else delete primary.previousEvidenceIds;
        }
        if (prevRecordKey && prevRecordKey !== nextRecordKey) {
          const prevKeyList = [...(primary.previousRecordKeys ?? [])];
          if (!prevKeyList.includes(prevRecordKey)) prevKeyList.push(prevRecordKey);
          const filteredKeys = prevKeyList.filter((k) => k !== nextRecordKey);
          if (filteredKeys.length > 0) primary.previousRecordKeys = filteredKeys;
          else delete primary.previousRecordKeys;
        } else if (primary.previousRecordKeys) {
          const filteredKeys = primary.previousRecordKeys.filter((k) => k !== nextRecordKey);
          if (filteredKeys.length > 0) primary.previousRecordKeys = filteredKeys;
          else delete primary.previousRecordKeys;
        }
        if (primary.firstPlanCreatedAt !== null) {
          const planMs = Date.parse(primary.firstPlanCreatedAt);
          primary.detectionMs = planMs - anchorMs;
          const pubMs = parseRemovalEvidenceTimestamp(publishedAt);
          primary.publicationToPlanMs = pubMs === null ? null : planMs - pubMs;
        }
        for (const tgt of targetsByStep.get(fullStep) ?? []) {
          if (!primary.targetsAffected.includes(tgt)) {
            primary.targetsAffected.push(tgt);
          }
        }
        primary.targetsAffected.sort();
        return primary;
      }
      if (!reserveDetectionSlot()) return undefined;
      const anchor = earliestAnchor < gapAt ? scanStartedAtMs : Math.min(earliestAnchor, scanStartedAtMs);
      const firstQualifyingScanStartedAt = new Date(anchor).toISOString();
      const startedIso = new Date(scanStartedAtMs).toISOString();
      for (const notice of active) {
        if (gapAt > Date.parse(notice.firstQualifyingScanStartedAt)) {
          const gapIso = new Date(gapAt).toISOString();
          if (latestGap?.verdict === 'active') {
            notice.withdrawnAt = gapIso;
          } else {
            notice.supersededAt = gapIso;
          }
        } else {
          notice.supersededAt = startedIso;
        }
      }
      const notice: OfficialNoticeDetectionRecord = {
        recordKey: JSON.stringify([fullStep, evidenceId, startedIso]),
        episodeStartedAt: startedIso,
        evidenceId, fullStep, provider, modelId, synthetic,
        sourcePublishedAt: publishedAt,
        sourceUrl: provenance?.sourceUrl ?? null,
        sourceRecordId: provenance?.sourceRecordId ?? null,
        sourceLineageId: provenance?.sourceLineageId ?? null,
        sourceShutdownDate: provenance?.sourceShutdownDate ?? null,
        sourceDomainVerified: provenance?.sourceDomainVerified ?? false,
        firstQualifyingScanStartedAt,
        firstPlanCreatedAt: null,
        publicationToPlanMs: null,
        detectionMs: null,
        targetsAffected: Array.from(targetsByStep.get(fullStep) ?? []).sort(),
      };
      officialNoticeDetections.push(notice);
      return notice;
    };
    const recordOfficialPlan = (
      notice: OfficialNoticeDetectionRecord | undefined,
      planAt: string,
      target: string
    ): Partial<TickActionLatencyFields> => {
      if (!notice) return { publicationToPlanMs: null };
      if (!notice.targetsAffected.includes(target)) notice.targetsAffected.push(target);
      if (notice.firstPlanCreatedAt === null) {
        notice.firstPlanCreatedAt = planAt;
        const planMs = Date.parse(planAt);
        notice.detectionMs = planMs - Date.parse(notice.firstQualifyingScanStartedAt);
        const publishedMs = parseRemovalEvidenceTimestamp(notice.sourcePublishedAt);
        notice.publicationToPlanMs = publishedMs === null ? null : planMs - publishedMs;
        newOfficialDetectionSamples.push(notice.detectionMs);
      }
      return {
        evidenceId: notice.evidenceId,
        firstQualifyingScanStartedAt: notice.firstQualifyingScanStartedAt,
        firstPlanCreatedAt: notice.firstPlanCreatedAt,
        publicationToPlanMs: notice.publicationToPlanMs,
        sourceUrl: notice.sourceUrl ?? null,
        sourceRecordId: notice.sourceRecordId ?? null,
        sourceLineageId: notice.sourceLineageId ?? null,
        sourceShutdownDate: notice.sourceShutdownDate ?? null,
        sourceDomainVerified: notice.sourceDomainVerified ?? false,
        sourceSyntheticNotice: notice.synthetic,
      };
    };
    // Helper: evaluate WP3 Part 4 removal eligibility for one (prefix, modelId)
    function checkRemovalEligibility(
      prefix: string,
      modelId: string,
      opts: { explicitUnverifiable?: boolean | undefined } = {}
    ): {
      eligible: boolean;
      blockedReason?: BlockedRemovalReason | undefined;
      reason: string;
      sourcePublishedAt: string | null;
      sourceFirstChangedAt: string | null;
      replacementModelId: string | null;
      officialNotice?: OfficialNoticeDetectionRecord | undefined;
    } {
      const provEntry =
        lookupByProviderAlias(catalogState.providers, prefix) ??
        catalogState.providers[canonicalPrefix(prefix)];
      const ev = findEvidenceForModel(prefix, modelId);
      const fullStep = `${prefix}/${modelId}`;
      const verifyRec = verifyRecordsByStep.get(fullStep);

      const providerScanUnverifiable =
        Boolean(opts.explicitUnverifiable) ||
        !provEntry ||
        provEntry.lastStatus === 0 ||
        (provEntry.lastStatus >= 400 && provEntry.lastStatus !== 404) ||
        isUnverifiableScanState(provEntry.lastLabel) ||
        Boolean(
          provEntry.skipReason &&
            provEntry.skipReason !== 'MIN_INTERVAL_SKIPPED' &&
            provEntry.skipReason !== '304_NOT_MODIFIED'
        );

      // §4.3 Hard UNVERIFIABLE != ABSENT guard (with safe L2 `models.dev` status="deprecated"
      // bridge for OpenCode aliases `oc`/`ocz`/`opencode` whose L1 scan is SKIPPED)
      const ocMdProv = resolveTickOpenCodeMdProv(prefix);
      if (
        !opts.explicitUnverifiable &&
        ocMdProv !== null &&
        hasOpenCodeMdCatalog(ocMdProv) &&
        ev.official?.verdict !== 'active'
      ) {
        const ocL2 = l2Res.state.models[`${ocMdProv}/${modelId}`];
        if (ocL2?.status === 'deprecated') {
          let targetProvEntry = provEntry;
          if (!targetProvEntry) {
            targetProvEntry = {
              prefix,
              router: 'l2-opencode',
              hash: '',
              ids: [],
              absenceCounts: {},
              firstAbsentAt: {},
              consecutiveFailures: 0,
              backoffUntilMs: 0,
              lastStatus: 0,
              lastLabel: 'SKIPPED',
              skipReason: 'L2_MODELS_DEV_ONLY',
              updatedAt: nowIso,
            };
            catalogState.providers[prefix] = targetProvEntry;
          }
          if (!targetProvEntry.firstAbsentAt) {
            targetProvEntry.firstAbsentAt = {};
          }
          let recordedFirstAbsentAt = lookupModelRecordValue(targetProvEntry.firstAbsentAt, modelId);
          if (!recordedFirstAbsentAt) {
            recordedFirstAbsentAt = nowIso;
            targetProvEntry.firstAbsentAt[modelId] = recordedFirstAbsentAt;
          }
          return {
            eligible: true,
            reason: 'L2_MODELS_DEV_DEPRECATED (https://models.dev/api.json)',
            sourcePublishedAt: null,
            sourceFirstChangedAt: recordedFirstAbsentAt,
            replacementModelId: null,
          };
        } else if (ocL2 && ocL2.status !== 'deprecated' && provEntry?.firstAbsentAt) {
          const targetNorm = stripModelsNamespace(modelId);
          for (const key of Object.keys(provEntry.firstAbsentAt)) {
            if (key === modelId || stripModelsNamespace(key) === targetNorm) {
              delete provEntry.firstAbsentAt[key];
            }
          }
        }
      }

      if (providerScanUnverifiable) {
        return {
          eligible: false,
          blockedReason: ev.secondary?.verdict === 'deprecated' ? 'UNVERIFIABLE_NOT_ABSENT' : undefined,
          reason: 'UNVERIFIABLE_NOT_ABSENT',
          sourcePublishedAt: null,
          sourceFirstChangedAt: null,
          replacementModelId: null,
        };
      }

      const firstAbsentAt = lookupModelRecordValue(provEntry?.firstAbsentAt, modelId) ?? null;

      const officialEvidenceAt = lookupByProviderAlias(qualifyingScanStarts, prefix) ?? nowMs;
      // Path 1a: Verified official deprecation evidence in research-evidence.json
      if (ev.official && ev.official.verdict === 'deprecated') {
        const shutdownMs = ev.official.shutdownDate ? Date.parse(ev.official.shutdownDate) : null;
        if (shutdownMs === null || (Number.isFinite(shutdownMs) && shutdownMs <= officialEvidenceAt)) {
          return {
            eligible: true,
            reason: `OFFICIAL_DEPRECATION (${ev.official.url})`,
            sourcePublishedAt: ev.official.publishedAt ?? null,
            officialNotice: latchOfficialScan(prefix, modelId, researchEvidenceIdentity(ev.official),
              ev.official.publishedAt, isSyntheticNotice(ev.official),
              Math.max(shutdownMs ?? 0, Date.parse(ev.official.submittedAt)), ev.official.recordId,
              {
                sourceUrl: ev.official.url,
                sourceRecordId: ev.official.recordId,
                sourceLineageId: researchEvidenceLineageIdentity(ev.official),
                sourceShutdownDate: ev.official.shutdownDate ?? null,
                sourceDomainVerified: Boolean(ev.official.sourceTier === 'official' && ev.official.domainVerified),
              }),
            sourceFirstChangedAt: firstAbsentAt,
            replacementModelId: ev.official.replacementModelId ?? null,
          };
        }
      }

      // Path 1b: Official vendor L3 deprecation + absenceCount >= 2
      if (
        (!ev.official || !['active', 'deprecated', 'upcoming_deprecation'].includes(ev.official.verdict)) &&
        verifyRec &&
        verifyRec.label === 'ĐÃ-XÁC-NHẬN-NGỪNG' &&
        (verifyRec.l1.absenceCount ?? 0) >= 2 &&
        isOfficialUrlForProvider(prefix, verifyRec.l3.url)
      ) {
        const effectiveL3Date = verifyRec.l3.shutdownDate ?? verifyRec.l3.noticeDate;
        const shutdownMs = parseRemovalEvidenceTimestamp(effectiveL3Date);
        if (shutdownMs !== null && shutdownMs <= officialEvidenceAt) {
          return {
            eligible: true,
            reason: `OFFICIAL_L3_DEPRECATION (${verifyRec.l3.url ?? 'l3'})`,
            sourcePublishedAt: null,
            officialNotice: latchOfficialScan(prefix, modelId,
              JSON.stringify([verifyRec.l3.url, effectiveL3Date]), null, false, shutdownMs,
              undefined,
              {
                sourceUrl: verifyRec.l3.url ?? null,
                // Vendor L3 notices are not research-ledger records: the record id stays
                // empty so `pilot-report` treats this as missing proof, not as a pass.
                sourceRecordId: null,
                sourceLineageId: verifyRec.l3.url
                  ? researchEvidenceLineageIdentity({
                      provider: canonicalizeResearchProvider(prefix),
                      modelId,
                      url: verifyRec.l3.url,
                    })
                  : null,
                sourceShutdownDate: effectiveL3Date ?? null,
                sourceDomainVerified: isOfficialUrlForProvider(prefix, verifyRec.l3.url),
              }),
            sourceFirstChangedAt: firstAbsentAt,
            replacementModelId: null,
          };
        }
      }

      // Path 2: Multi-cycle ABSENT-STABLE (absenceCount >= 3, >= 24h, not in L2)
      const presence = resolveCatalogPresence(provEntry, modelId);
      if (!presence.l1Exists && presence.absenceCount >= 3 && firstAbsentAt) {
        const firstAbsentMs = Date.parse(firstAbsentAt);
        const l2Exists = Boolean(verifyRec?.l2.exists);
        const providerCovered = Boolean(
          verifyRec?.flags.includes('CÒN-Ở-NGUỒN-NGOÀI') || l2Exists
        );
        const baseAsCheck = evaluateAbsentStable({
          id: modelId,
          prefix,
          absenceCount: presence.absenceCount,
          firstAbsentAtMs: Number.isFinite(firstAbsentMs) ? firstAbsentMs : nowMs,
          nowMs,
          lastLabel: provEntry.lastLabel,
          l2ExternalExists: l2Exists,
          providerCoveredByExternal: providerCovered,
          comboStepCount: 10, // per-target shrink cap checked uniformly below
          dropCount: 1,
        });
        if (baseAsCheck.isAbsentStable) {
          return {
            eligible: true,
            reason: `ABSENT_STABLE (absenceCount=${presence.absenceCount})`,
            sourcePublishedAt: null,
            sourceFirstChangedAt: firstAbsentAt,
            replacementModelId: null,
          };
        }
      }

      // Explicit Prohibition (§4.1): secondary-only deprecation NEVER removes
      if (ev.secondary && ev.secondary.verdict === 'deprecated') {
        return {
          eligible: false,
          blockedReason: 'SECONDARY_SOURCE_ONLY',
          reason: `Secondary source (${ev.secondary.url}) cannot authorize model removal without official domain confirmation.`,
          sourcePublishedAt: ev.secondary.publishedAt ?? null,
          sourceFirstChangedAt: firstAbsentAt,
          replacementModelId: ev.secondary.replacementModelId ?? null,
        };
      }

      return {
        eligible: false,
        reason: 'NOT_DEPRECATED_OR_ABSENT_STABLE',
        sourcePublishedAt: null,
        sourceFirstChangedAt: null,
        replacementModelId: null,
      };
    }

    // C45-WP3 §3.2 & §4.2: Multi-Target Plan Generation (Routers + Keyed Harnesses)
    const routerActions: TickRouterPlanAction[] = [];
    const harnessActions: TickHarnessPlanAction[] = [];
    const blockedRemovals: BlockedRemovalRecord[] = [];

    // 1) Evaluate Router Combos
    for (const combo of allCombos) {
      const targetId = `${combo.router}/${combo.name}`;
      const eligibleInCombo: Array<{
        prefix: string;
        modelId: string;
        fullStep: string;
        reason: string;
        sourcePublishedAt: string | null;
        sourceFirstChangedAt: string | null;
        replacementModelId: string | null;
        officialNotice?: OfficialNoticeDetectionRecord | undefined;
      }> = [];

      for (const fullStep of combo.models) {
        const slashIdx = fullStep.indexOf('/');
        if (slashIdx <= 0 || slashIdx >= fullStep.length - 1) continue;
        const prefix = fullStep.slice(0, slashIdx);
        const modelId = fullStep.slice(slashIdx + 1);

        const check = checkRemovalEligibility(prefix, modelId);
        if (check.eligible) {
          eligibleInCombo.push({
            prefix,
            modelId,
            fullStep,
            reason: check.reason,
            sourcePublishedAt: check.sourcePublishedAt,
            sourceFirstChangedAt: check.sourceFirstChangedAt,
            replacementModelId: check.replacementModelId,
            officialNotice: check.officialNotice,
          });
        } else if (check.blockedReason) {
          blockedRemovals.push({
            targetType: 'router',
            targetId,
            provider: prefix,
            modelId,
            blockedReason: check.blockedReason,
            detail: check.reason,
          });
        }
      }

      if (eligibleInCombo.length > 0) {
        const capCheck = enforceTargetShrinkCap(
          'router',
          combo.models.length,
          eligibleInCombo.length
        );
        if (!capCheck.allowed) {
          for (const rem of eligibleInCombo) {
            blockedRemovals.push({
              targetType: 'router',
              targetId,
              provider: rem.prefix,
              modelId: rem.modelId,
              blockedReason: 'SHRINK_CAP_EXCEEDED',
              detail: capCheck.reason ?? 'Router combo shrink > 10%',
            });
            const existingReasons = shrinkBlockReasons.get(rem.prefix) ?? [];
            existingReasons.push(`${rem.modelId}: Hạn mức co rút (${capCheck.reason ?? '> 10%'})`);
            shrinkBlockReasons.set(rem.prefix, existingReasons);
          }
          newInboxCandidates.push({
            id: `shrink-guard-router-${combo.router}-${combo.name}`,
            title: `[SHRINK-GUARD] Router combo ${combo.name} vượt hạn mức gỡ 10% (${eligibleInCombo.length}/${combo.models.length})`,
            type: 'warning',
            timestamp: nowIso,
            body: `Đã chặn tự động gỡ ${eligibleInCombo.length}/${combo.models.length} model trong combo ${combo.name} (${capCheck.reason}). Cần chủ sở hữu duyệt thủ công.`,
            provider: eligibleInCombo[0]!.prefix,
            label: 'SHRINK-GUARD',
            proposed_by: { kind: 'system', source: 'tick' },
          });
        } else {
          const planActionNowMs = readPhaseClock();
          const planActionNowIso = new Date(planActionNowMs).toISOString();
          for (const rem of eligibleInCombo) {
            const isOfficialRemoval = rem.reason.startsWith('OFFICIAL_');
            const epId = !isOfficialRemoval
              ? (lookupModelRecordValue(
                  catalogState.providers[rem.prefix]?.pendingEpisodes,
                  rem.modelId
                ) ??
                `ep-${rem.prefix}-${rem.modelId}-${rem.sourceFirstChangedAt ?? planActionNowIso}`)
              : null;
            const noticeFields = isOfficialRemoval
              ? recordOfficialPlan(rem.officialNotice, planActionNowIso, `router:${combo.router}/${combo.name}`)
              : {};
            const latencyMs = rem.officialNotice?.detectionMs ?? null;
            routerActions.push({
              targetType: 'router',
              router: combo.router,
              comboName: combo.name,
              provider: rem.prefix,
              modelId: rem.modelId,
              fullStep: rem.fullStep,
              action: 'REMOVE_MODEL',
              reason: rem.reason,
              replacementModelId: rem.replacementModelId,
              sourcePublishedAt: rem.sourcePublishedAt,
              sourceFirstChangedAt: rem.sourceFirstChangedAt,
              planCreatedAt: planActionNowIso,
              detectionLatencyMs: latencyMs,
              ...noticeFields,
              detectionKind: isOfficialRemoval ? 'official-notice' : 'absence-settled',
              episodeId: rem.officialNotice?.recordKey ?? epId,
            });

            const alreadyProposed = newInboxCandidates.some(
              (item) =>
                item.action === 'REMOVE_MODEL' &&
                item.provider === rem.prefix &&
                item.modelId !== undefined &&
                stripModelsNamespace(item.modelId) === stripModelsNamespace(rem.modelId)
            );
            if (!alreadyProposed) {
              newInboxCandidates.push({
                id: `official-deprecated-${combo.name}-${rem.prefix}-${rem.modelId}`,
                title: `[ĐÃ-XÁC-NHẬN-NGỪNG] Đề xuất gỡ ${rem.fullStep} khỏi combo ${combo.name}`,
                type: 'proposal',
                timestamp: nowIso,
                body: `Model ${rem.fullStep} đủ điều kiện gỡ an toàn (${rem.reason}; co rút 1/${combo.models.length} <= 10%).`,
                provider: rem.prefix,
                modelId: rem.modelId,
                action: 'REMOVE_MODEL',
                targetTier: 'B',
                label: 'ĐÃ-XÁC-NHẬN-NGỪNG',
                proposed_by: { kind: 'system', source: 'tick' },
              });
            }
          }
        }
      }

      // Router ADD_MODEL plan actions for newly discovered non-blacklisted models
      const prefixesInCombo = new Set(
        combo.models
          .map((m) => (m.includes('/') ? m.slice(0, m.indexOf('/')) : ''))
          .filter(Boolean)
      );
      for (const prefix of prefixesInCombo) {
        const l1AddedSet = lookupByProviderAlias(addedByPrefix, prefix);
        const ocMdProv = resolveTickOpenCodeMdProv(prefix);
        const l2OpenCodeFreeIds: string[] = [];
        if (ocMdProv !== null && hasOpenCodeMdCatalog(ocMdProv)) {
          const scopedPref = `${ocMdProv}/`;
          for (const [k, entry] of Object.entries(l2Res.state.models)) {
            if (!k.toLowerCase().startsWith(scopedPref)) continue;
            if (entry.status === 'deprecated') continue;
            if (entry.price !== 0 || entry.isZeroPriceHidden) continue;
            l2OpenCodeFreeIds.push(entry.id);
          }
        }
        const mergedAdded = new Set<string>([
          ...(l1AddedSet ?? []),
          ...l2OpenCodeFreeIds,
        ]);
        if (mergedAdded.size === 0) continue;
        const provEntry =
          lookupByProviderAlias(catalogState.providers, prefix) ??
          catalogState.providers[canonicalPrefix(prefix)];
        const rState = getRouterStateFor(combo.router);

        for (const addedId of mergedAdded) {
          if (addedId.startsWith('~') || addedId.includes('/~')) continue;
          const fullStep = `${prefix}/${addedId}`;
          if (combo.models.includes(fullStep)) continue;
          if (
            isBlacklisted(addedId, blacklistPatterns) ||
            isBlacklisted(fullStep, blacklistPatterns)
          ) {
            continue;
          }
          const verifyRec = verifyRecordsByStep.get(fullStep);
          if (
            verifyRec?.label === 'SẮP-NGỪNG' ||
            verifyRec?.label === 'ĐÃ-XÁC-NHẬN-NGỪNG' ||
            verifyRec?.label === 'QUOTA'
          ) {
            continue;
          }
          const isFromL2OpenCode = l2OpenCodeFreeIds.includes(addedId) && !l1AddedSet?.has(addedId);
          const tier = resolveModelTier(prefix, addedId, usedSteps, disabledModels, rState);
          if (isFromL2OpenCode) {
            if (usedSteps.has(fullStep)) continue;
            if (rState?.classify(prefix, addedId).inconsistent) continue;
          } else {
            if (tier === 'A' || tier === 'UNKNOWN') continue;
          }

          const ev = findEvidenceForModel(prefix, addedId);
          const sourcePublishedAt = ev.official?.publishedAt ?? null;
          const sourceFirstChangedAt = provEntry?.firstSeenAt?.[addedId] ?? nowIso;
          const actionKind = tier === 'B' ? 'ENABLE_MODEL' : 'ADD_MODEL';

          routerActions.push({
            targetType: 'router',
            router: combo.router,
            comboName: combo.name,
            provider: prefix,
            modelId: addedId,
            fullStep,
            action: actionKind,
            reason: isFromL2OpenCode
              ? `Discovered $0 free model in L2 models.dev (${tier === 'B' ? 'Tier B disabled' : 'Tier C new'})`
              : `Discovered in L1 scan (${tier === 'B' ? 'Tier B disabled' : 'Tier C new'})`,
            sourcePublishedAt,
            sourceFirstChangedAt,
            planCreatedAt: nowIso,
            detectionLatencyMs: computeDetectionLatencyMs({
              planCreatedAt: nowIso,
              sourcePublishedAt,
              sourceFirstChangedAt,
            }),
          });
          if (isFromL2OpenCode) {
            const label = tier === 'B' ? 'ENABLE-CANDIDATE' : 'NEW-CANDIDATE';
            const idPrefix = tier === 'B' ? 'enable-candidate-combo' : 'new-candidate-combo';
            const candInboxId = `${idPrefix}-${combo.name}-${prefix}-${addedId}`;
            if (!newInboxCandidates.some((item) => item.id === candInboxId)) {
              newInboxCandidates.push({
                id: candInboxId,
                title: `[${label}] ${tier === 'B' ? 'Kích hoạt' : 'Thêm'} ${fullStep} vào combo ${combo.name}`,
                type: 'proposal',
                timestamp: nowIso,
                body: `Model $0 miễn phí ${fullStep} từ L2 models.dev; đề xuất ${actionKind} cho combo ${combo.name} ở vị trí ${proposalPosition(combo, fullStep, prefix)}.`,
                provider: prefix,
                modelId: addedId,
                action: actionKind,
                targetTier: 'A',
                label,
                proposed_by: { kind: 'system', source: 'tick' },
              });
            }
          }
        }
      }
    }

    // 2) Evaluate Keyed Harness Provider Model Lists
    for (const ht of harnessTargets) {
      const defaultSlots = new Set(ht.defaultModels ?? []);
      for (const hp of ht.providers) {
        if (hp.proxyDelegated) continue;

        const targetId = `${ht.harnessId}/${hp.providerId}`;
        const explicitUnverifiable =
          Boolean(hp.unverifiable) || isUnverifiableScanState(hp.unverifiableReason);

        const eligibleInHarness: Array<{
          modelId: string;
          reason: string;
          sourcePublishedAt: string | null;
          sourceFirstChangedAt: string | null;
          replacementModelId: string | null;
          officialNotice?: OfficialNoticeDetectionRecord | undefined;
        }> = [];

        for (const modelId of hp.models) {
          const check = checkRemovalEligibility(hp.providerId, modelId, {
            explicitUnverifiable,
          });
          if (!check.eligible) {
            if (check.blockedReason) {
              blockedRemovals.push({
                targetType: 'harness',
                targetId,
                provider: hp.providerId,
                modelId,
                blockedReason: check.blockedReason,
                detail: check.reason,
              });
            }
            continue;
          }

          const fullStep = `${hp.providerId}/${modelId}`;
          const canonHp = canonicalizeResearchProvider(hp.providerId);
          const hpCatalogEntry =
            lookupByProviderAlias(catalogState.providers, hp.providerId) ??
            catalogState.providers[canonicalPrefix(hp.providerId)];
          const liveIdsForHp = new Set(
            (hpCatalogEntry?.ids ?? []).filter((m) => resolveCatalogPresence(hpCatalogEntry, m).l1Exists)
          );
          const rawRep = check.replacementModelId?.trim();
          const normRep = rawRep
            ? rawRep.startsWith(`${hp.providerId}/`)
              ? rawRep.slice(hp.providerId.length + 1)
              : rawRep.startsWith(`${canonHp}/`) && !liveIdsForHp.has(rawRep)
                ? rawRep.slice(canonHp.length + 1)
                : rawRep
            : undefined;
          const hasLiveReplacement = Boolean(normRep && normRep !== modelId && liveIdsForHp.has(normRep));
          if (
            (defaultSlots.has(modelId) ||
              defaultSlots.has(fullStep) ||
              defaultSlots.has(`${canonHp}/${modelId}`)) &&
            !hasLiveReplacement
          ) {
            blockedRemovals.push({
              targetType: 'harness',
              targetId,
              provider: hp.providerId,
              modelId,
              blockedReason: 'DEFAULT_SLOT_PROTECTED',
              detail: `Model ${fullStep} is an active default slot without a verified replacement.`,
            });
            continue;
          }

          eligibleInHarness.push({
            modelId,
            reason: check.reason,
            sourcePublishedAt: check.sourcePublishedAt,
            sourceFirstChangedAt: check.sourceFirstChangedAt,
            replacementModelId: check.replacementModelId,
            officialNotice: check.officialNotice,
          });
        }

        if (eligibleInHarness.length > 0) {
          const capCheck = enforceTargetShrinkCap(
            'harness',
            hp.models.length,
            eligibleInHarness.length
          );
          if (!capCheck.allowed) {
            for (const rem of eligibleInHarness) {
              blockedRemovals.push({
                targetType: 'harness',
                targetId,
                provider: hp.providerId,
                modelId: rem.modelId,
                blockedReason: 'SHRINK_CAP_EXCEEDED',
                detail: capCheck.reason ?? 'Harness provider shrink > 10%',
              });
            }
            newInboxCandidates.push({
              id: `shrink-guard-harness-${ht.harnessId}-${hp.providerId}`,
              title: `[SHRINK-GUARD] Harness ${ht.harnessId}/${hp.providerId} vượt hạn mức gỡ 10% (${eligibleInHarness.length}/${hp.models.length})`,
              type: 'warning',
              timestamp: nowIso,
              body: `Đã chặn tự động gỡ ${eligibleInHarness.length}/${hp.models.length} model trong ${ht.harnessId} (${hp.providerId}): ${capCheck.reason}. Cần chủ sở hữu duyệt thủ công.`,
              provider: hp.providerId,
              label: 'SHRINK-GUARD',
              proposed_by: { kind: 'system', source: 'tick' },
            });
          } else {
            const planActionNowMs = readPhaseClock();
            const planActionNowIso = new Date(planActionNowMs).toISOString();
            for (const rem of eligibleInHarness) {
              const isOfficialRemoval = rem.reason.startsWith('OFFICIAL_');
              const fullStep = `${hp.providerId}/${rem.modelId}`;
              const epId = !isOfficialRemoval
                ? (lookupModelRecordValue(
                    lookupByProviderAlias(catalogState.providers, hp.providerId)?.pendingEpisodes,
                    rem.modelId
                  ) ??
                  `ep-${hp.providerId}-${rem.modelId}-${rem.sourceFirstChangedAt ?? planActionNowIso}`)
                : null;
              const noticeFields = isOfficialRemoval
                ? recordOfficialPlan(rem.officialNotice, planActionNowIso, `harness:${ht.harnessId}`)
                : {};
              const latencyMs = rem.officialNotice?.detectionMs ?? null;
              harnessActions.push({
                targetType: 'harness',
                harnessId: ht.harnessId,
                configPath: ht.configPath,
                providerId: hp.providerId,
                modelId: rem.modelId,
                action: 'REMOVE_MODEL',
                reason: rem.reason,
                replacementModelId: rem.replacementModelId,
                sourcePublishedAt: rem.sourcePublishedAt,
                sourceFirstChangedAt: rem.sourceFirstChangedAt,
                planCreatedAt: planActionNowIso,
                detectionLatencyMs: latencyMs,
                ...noticeFields,
                detectionKind: isOfficialRemoval ? 'official-notice' : 'absence-settled',
                episodeId: rem.officialNotice?.recordKey ?? epId,
              });
              newInboxCandidates.push({
                id: `harness-remove-${ht.harnessId}-${hp.providerId}-${rem.modelId}`,
                title: `[HARNESS-REMOVE] Đề xuất gỡ ${hp.providerId}/${rem.modelId} khỏi ${ht.harnessId}`,
                type: 'proposal',
                timestamp: nowIso,
                body: `Model ${hp.providerId}/${rem.modelId} đã xác nhận ngừng phục vụ (${rem.reason}). Đề xuất gỡ khỏi ${ht.harnessId}.`,
                provider: hp.providerId,
                modelId: rem.modelId,
                action: 'REMOVE_MODEL',
                targetTier: 'B',
                label: 'ĐÃ-XÁC-NHẬN-NGỪNG',
                proposed_by: { kind: 'system', source: 'tick' },
              });
            }
          }
        }

        // Harness ADD_MODEL actions for newly discovered non-blacklisted models
        if (!explicitUnverifiable) {
          const addedSet = lookupByProviderAlias(addedByPrefix, hp.providerId);
          const provEntry =
            lookupByProviderAlias(catalogState.providers, hp.providerId) ??
            catalogState.providers[canonicalPrefix(hp.providerId)];
          if (addedSet && addedSet.size > 0) {
            for (const addedId of addedSet) {
              const fullStep = `${hp.providerId}/${addedId}`;
              if (hp.models.includes(addedId)) continue;
              if (
                isBlacklisted(addedId, blacklistPatterns) ||
                isBlacklisted(fullStep, blacklistPatterns)
              ) {
                continue;
              }
              const verifyRec = verifyRecordsByStep.get(fullStep);
              if (
                verifyRec?.label === 'SẮP-NGỪNG' ||
                verifyRec?.label === 'ĐÃ-XÁC-NHẬN-NGỪNG' ||
                verifyRec?.label === 'QUOTA'
              ) {
                continue;
              }
              const l2ForHarness = lookupTickL2Entry(hp.providerId, addedId);
              const l2PricingMap = l2ForHarness
                ? {
                    [addedId]: {
                      price: l2ForHarness.price,
                      prompt: l2ForHarness.inputPrice ?? undefined,
                      completion: l2ForHarness.outputPrice ?? undefined,
                      isZeroPriceHidden: l2ForHarness.isZeroPriceHidden,
                    },
                  }
                : undefined;
              if (
                !isEligibleFreeHarnessModelAddition({
                  providerId: hp.providerId,
                  model: addedId,
                  providerCatalog: {
                    liveModels: [addedId],
                    deprecatedModels: [],
                    ...(l2PricingMap ? { modelPricing: l2PricingMap } : {}),
                  },
                })
              ) {
                continue;
              }
              const ev = findEvidenceForModel(hp.providerId, addedId);
              const sourcePublishedAt = ev.official?.publishedAt ?? null;
              const sourceFirstChangedAt = provEntry?.firstSeenAt?.[addedId] ?? nowIso;
              harnessActions.push({
                targetType: 'harness',
                harnessId: ht.harnessId,
                configPath: ht.configPath,
                providerId: hp.providerId,
                modelId: addedId,
                action: 'ADD_MODEL',
                reason: 'Discovered in L1 scan',
                sourcePublishedAt,
                sourceFirstChangedAt,
                planCreatedAt: nowIso,
                detectionLatencyMs: computeDetectionLatencyMs({
                  planCreatedAt: nowIso,
                  sourcePublishedAt,
                  sourceFirstChangedAt,
                }),
              });
            }
          }
        }
      }
    }

    // Stamp consumedAt on newly consumed evidence records
    if (matchedEvidenceRecordIds.size > 0) {
      let didStampEvidence = false;
      const stamped = evidenceRecords.map((rec) => {
        if (rec.consumedAt === null && matchedEvidenceRecordIds.has(rec.recordId)) {
          didStampEvidence = true;
          return { ...rec, consumedAt: nowIso };
        }
        return rec;
      });
      if (didStampEvidence) {
        saveResearchEvidence(sDir, stamped);
      }
    }

    // C45-WP3 §3.3: Build deterministic 4-trigger <stateDir>/research-queue.json
    const prevQueueFile = loadResearchQueue(sDir);
    const prevFirstQueuedById = new Map<string, string>();
    if (prevQueueFile) {
      for (const item of prevQueueFile.items) {
        prevFirstQueuedById.set(item.queueId, item.firstQueuedAt);
      }
    }

    for (const notice of officialNoticeDetections) {
      if (completedAt(notice)) continue;
      const current = findEvidenceForModel(notice.provider, notice.modelId).official;
      if (current && !isSyntheticNotice(current) &&
          (current.verdict === 'active' || current.verdict === 'upcoming_deprecation' ||
            (current.verdict === 'deprecated' &&
              (parseRemovalEvidenceTimestamp(current.shutdownDate) ?? 0) > nowMs)) &&
          Date.parse(current.submittedAt) > Date.parse(notice.firstQualifyingScanStartedAt)) {
        const planAt = parseRemovalEvidenceTimestamp(notice.firstPlanCreatedAt);
        if (planAt !== null && Date.parse(current.submittedAt) < planAt) continue;
        if (current.verdict === 'active') notice.withdrawnAt = current.submittedAt;
        else notice.supersededAt = current.submittedAt;
      }
    }
    catalogState.officialNoticeDetections = officialNoticeDetections;
    catalogState.detectionHistoryError = detectionHistoryCapExceeded ? 'DETECTION_HISTORY_CAP_EXCEEDED' : undefined;
    atomicWriteFileSync(catalogPath, JSON.stringify(catalogState, null, 2));
    if (detectionHistoryCapExceeded) {
      newInboxCandidates.push({
        id: 'detection-history-cap-exceeded',
        title: '[AUTO-SAFE-BLOCKED] DETECTION_HISTORY_CAP_EXCEEDED',
        type: 'warning',
        timestamp: nowIso,
        body: 'Detection history is full. Existing evidence was preserved and auto-safe writes were blocked.',
        label: 'INVARIANT-BLOCKED',
        proposed_by: { kind: 'system', source: 'tick' },
      });
    }

    const nextQueueMap = new Map<string, ResearchQueueItem>();
    function upsertQueueItem(params: {
      queueId: string;
      id: string;
      prefix: string;
      modelId: string | null;
      label: string;
      reason: ResearchQueueReason;
      extraMissing?: string[];
      targets: string[];
      verifiedAt: string | null;
    }): void {
      const existing = nextQueueMap.get(params.queueId);
      if (existing) {
        if (!existing.reasons.includes(params.reason)) {
          existing.reasons.push(params.reason);
        }
        for (const m of [params.reason, ...(params.extraMissing ?? [])]) {
          if (!existing.missing.includes(m)) existing.missing.push(m);
        }
        for (const t of params.targets) {
          if (!existing.targetsAffected.includes(t)) existing.targetsAffected.push(t);
        }
        return;
      }
      const missing = [...new Set([params.reason, ...(params.extraMissing ?? [])])];
      nextQueueMap.set(params.queueId, {
        queueId: params.queueId,
        id: params.id,
        prefix: params.prefix,
        modelId: params.modelId,
        label: params.label,
        reasons: [params.reason],
        missing,
        targetsAffected: [...new Set(params.targets)].sort(),
        firstQueuedAt: prevFirstQueuedById.get(params.queueId) ?? nowIso,
        updatedAt: nowIso,
        verifiedAt: params.verifiedAt,
      });
    }

    // Trigger 1: NO_MODEL_LIST_API (active keyed provider with missing-param / unknown-prefix / no list URL)
    for (const t of targets) {
      const hasNoListApi =
        t.skipReason === 'missing-param' ||
        t.skipReason === 'unknown-prefix' ||
        (!t.baseUrl &&
          t.keySource !== 'none' &&
          t.skipReason !== 'no-key' &&
          t.skipReason !== 'oauth-router-managed' &&
          t.skipReason !== 'key-encrypted');
      if (!hasNoListApi) continue;

      const canon = canonicalizeResearchProvider(t.prefix);
      const resolvedByOfficial = evidenceRecords.some(
        (ev) =>
          ev.provider === canon &&
          ev.sourceTier === 'official' &&
          ev.domainVerified &&
          ev.verdict !== 'inconclusive'
      );
      if (resolvedByOfficial) continue;

      const queueId = `${t.prefix}/*`;
      upsertQueueItem({
        queueId,
        id: queueId,
        prefix: t.prefix,
        modelId: null,
        label: 'CHƯA-QUÉT',
        reason: 'NO_MODEL_LIST_API',
        targets: [...(targetsByPrefix.get(t.prefix) ?? new Set([`router:${t.router}`]))],
        verifiedAt: null,
      });
    }

    // Precompute normalized L1 & L2 keys per provider for CROSS_SOURCE_ID_CONFLICT
    const l2NormKeysByProvider = new Map<string, Map<string, string>>();
    for (const l2Key of Object.keys(l2Res.state.models)) {
      const slash = l2Key.indexOf('/');
      if (slash <= 0) continue;
      const p = l2Key.slice(0, slash).toLowerCase();
      const m = l2Key.slice(slash + 1);
      const bucket = l2NormKeysByProvider.get(p) ?? new Map<string, string>();
      bucket.set(normalizeModelKey(m), m);
      l2NormKeysByProvider.set(p, bucket);
    }

    // Triggers 2, 3, 4 on verified model records (strictly excluding 429/5xx/401/unscanned transport failures)
    for (const [fullStep, rec] of verifyRecordsByStep.entries()) {
      const provEntry =
        lookupByProviderAlias(catalogState.providers, rec.prefix) ??
        catalogState.providers[canonicalPrefix(rec.prefix)];
      const isTransportOrUnscanned =
        Boolean(rec.unscannedReason) ||
        rec.label === 'CHƯA-QUÉT' ||
        rec.label === 'QUOTA' ||
        rec.label === 'QUOTA-NO-LIST' ||
        !provEntry ||
        provEntry.lastStatus === 0 ||
        (provEntry.lastStatus >= 400 && provEntry.lastStatus !== 404);
      if (isTransportOrUnscanned) continue;

      const ev = findEvidenceForModel(rec.prefix, rec.id);
      const isActiveTargetModel = targetsByStep.has(fullStep);
      const isAddedCandidate = lookupByProviderAlias(addedByPrefix, rec.prefix)?.has(rec.id) ?? false;
      const affectedTargets = [
        ...(targetsByStep.get(fullStep) ?? targetsByPrefix.get(rec.prefix) ?? new Set<string>()),
      ];

      // Trigger 2: AMBIGUOUS_DEPRECATION
      if (isActiveTargetModel) {
        const hasOfficialLifecycleVerdict = Boolean(
          ev.official &&
            (ev.official.verdict === 'deprecated' ||
              ev.official.verdict === 'upcoming_deprecation' ||
              ev.official.verdict === 'active')
        );
        const l3LifecycleNotice =
          rec.l3.hasNotice &&
          (rec.l3.noticeType === 'upcoming_deprecation' || rec.l3.noticeType === 'deprecated');
        const l3AlreadyConfirmedOfficial =
          rec.label === 'ĐÃ-XÁC-NHẬN-NGỪNG' &&
          Boolean(rec.l3.noticeDate) &&
          isOfficialUrlForProvider(rec.prefix, rec.l3.url);
        const secondaryLifecycleClaim = Boolean(
          ev.secondary &&
            (ev.secondary.verdict === 'deprecated' ||
              ev.secondary.verdict === 'upcoming_deprecation')
        );

        if (
          !hasOfficialLifecycleVerdict &&
          ((l3LifecycleNotice && (!rec.l3.noticeDate || !l3AlreadyConfirmedOfficial)) ||
            secondaryLifecycleClaim)
        ) {
          upsertQueueItem({
            queueId: fullStep,
            id: fullStep,
            prefix: rec.prefix,
            modelId: rec.id,
            label: rec.label,
            reason: 'AMBIGUOUS_DEPRECATION',
            extraMissing: rec.l3.hasNotice ? ['L3_NOTICE'] : [],
            targets: affectedTargets,
            verifiedAt: rec.verifiedAt,
          });
        }
      }

      // Trigger 3: UNKNOWN_PRICING_TIER (newly added candidates with hidden-zero, single-source-zero, or missing price)
      if (isAddedCandidate && rec.l1.exists) {
        const hasOfficialPricing = Boolean(
          ev.official &&
            (ev.official.verdict === 'pricing_confirmed' || ev.official.verdict === 'deprecated')
        );
        const unknownPricing =
          rec.l2.price === null ||
          rec.l2.isZeroPriceHidden ||
          (rec.l2.price === 0 && rec.l2.source !== 'both');
        if (!hasOfficialPricing && unknownPricing) {
          upsertQueueItem({
            queueId: fullStep,
            id: fullStep,
            prefix: rec.prefix,
            modelId: rec.id,
            label: rec.label,
            reason: 'UNKNOWN_PRICING_TIER',
            targets: affectedTargets,
            verifiedAt: rec.verifiedAt,
          });
        }
      }

      // Trigger 4: CROSS_SOURCE_ID_CONFLICT
      if (isActiveTargetModel) {
        const hasOfficialResolution = Boolean(
          ev.official &&
            (ev.official.verdict === 'id_resolved' ||
              ev.official.verdict === 'active' ||
              ev.official.verdict === 'deprecated' ||
              ev.official.verdict === 'upcoming_deprecation')
        );
        if (!hasOfficialResolution) {
          const absentL1PresentL2 = !rec.l1.exists && rec.l2.exists;
          const pastL3NoticeMs = rec.l3.noticeDate ? Date.parse(rec.l3.noticeDate) : Number.NaN;
          const presentL1PastDeprecatedL3 =
            rec.l1.exists &&
            rec.l3.hasNotice &&
            rec.l3.noticeType === 'deprecated' &&
            Number.isFinite(pastL3NoticeMs) &&
            pastL3NoticeMs <= nowMs;

          const aliasPrefix = PROVIDER_ALIASES[rec.prefix.toLowerCase()] ?? rec.prefix.toLowerCase();
          let l2Bucket =
            l2NormKeysByProvider.get(rec.prefix.toLowerCase()) ??
            l2NormKeysByProvider.get(aliasPrefix);
          if (!l2Bucket) {
            for (const eq of equivalentProviderKeys(rec.prefix)) {
              const candidate = l2NormKeysByProvider.get(eq.toLowerCase());
              if (candidate) {
                l2Bucket = candidate;
                break;
              }
            }
          }
          const matchedCanonId = l2Bucket?.get(normalizeModelKey(rec.id));
          const divergentIdConflict = Boolean(matchedCanonId && matchedCanonId !== rec.id);

          if (absentL1PresentL2 || presentL1PastDeprecatedL3 || divergentIdConflict) {
            upsertQueueItem({
              queueId: fullStep,
              id: fullStep,
              prefix: rec.prefix,
              modelId: rec.id,
              label: rec.label,
              reason: 'CROSS_SOURCE_ID_CONFLICT',
              extraMissing: !rec.l1.exists ? ['L1_ABSENT'] : [],
              targets: affectedTargets,
              verifiedAt: rec.verifiedAt,
            });
          }
        }
      }
    }

    const nextQueueItems = [...nextQueueMap.values()].sort((a, b) => a.id.localeCompare(b.id));
    const nextQueueFile: ResearchQueueFile = {
      version: 1,
      updatedAt: nowIso,
      items: nextQueueItems,
    };
    saveResearchQueue(sDir, nextQueueFile);
    const researchQueueCount = nextQueueItems.length;

    // Persist deterministic <plansDir>/tick-plan.json
    const detectionLatency = summarizeDetectionLatencies([
      ...newAbsenceDetectionsThisTick.map((d) => d.detectionMs),
      ...newOfficialDetectionSamples,
      ...routerActions.filter((a) => a.detectionKind !== 'official-notice').map((a) => a.detectionLatencyMs),
      ...harnessActions.filter((a) => a.detectionKind !== 'official-notice').map((a) => a.detectionLatencyMs),
    ]);
    const planCreatedAtFinalIso = new Date(
      readPhaseClock()
    ).toISOString();
    const planHash =
      computeCanonicalTickPlanHash({
        routerActions,
        harnessActions,
      }) ?? createHash('sha256').update('[]').digest('hex').slice(0, 16);
    const tickPlan: TickPlanFile = {
      version: 1,
      mode: effectiveMode,
      planCreatedAt: planCreatedAtFinalIso,
      planHash,
      accounting: {
        requests: totalRequests,
        paidRequests: 0,
        tokens: 0,
        llmCalls: 0,
      },
      routerActions,
      harnessActions,
      blockedRemovals,
      detectionLatency,
      ...(directWriteDrift.baselinePresent ? { directWriteDrift } : {}),
    };
    atomicWriteFileSync(tickPlanPath, JSON.stringify(tickPlan, null, 2));
    // Immutable per-plan artifact: `pilot-report` joins receipts -> plan -> action
    // through this file because `tick-plan.json` is overwritten on every tick.
    const planArchiveDir = path.join(path.dirname(tickPlanPath), 'archive');
    fs.mkdirSync(planArchiveDir, { recursive: true });
    atomicWriteFileSync(
      path.join(planArchiveDir, `${planHash}.json`),
      JSON.stringify(tickPlan, null, 2)
    );

    const autoSafeWebhookAlerts: ActionableWebhookAlert[] = [];
    const removalEvidence = (
      action: TickRouterPlanAction | TickHarnessPlanAction,
      appliedIso: string
    ): RemovedModelReceiptEvidence => {
      const provider = action.targetType === 'router' ? action.provider : action.providerId;
      const modelId = action.modelId;
      const reason = action.reason;
      // Use the same provider catalog persisted for this tick, before a later scan
      // can overwrite the evidence used for this removal.
      const entry =
        lookupByProviderAlias(catalogState.providers, provider) ??
        catalogState.providers[canonicalPrefix(provider)];
      const entryPresence = resolveCatalogPresence(entry, modelId);
      const inProviderCatalog =
        entry &&
        [200, 304].includes(entry.lastStatus) &&
        !entryPresence.scanFailed &&
        !isUnverifiableScanState(entry.lastLabel) &&
        Array.isArray(entry.ids)
          ? entryPresence.l1Exists
          : null;
      const removalPath = reason.startsWith('OFFICIAL_') ? 'official-notice' : 'absence-only';
      const qualifyingScanCount = lookupModelRecordValue(entry?.absenceCounts, modelId) ?? 0;

      if (removalPath === 'official-notice') {
        // Proof comes from the plan action that was hashed into `planHash`.
        // Re-querying the research ledger here could bind a receipt to a newer
        // record than the plan it was executed from.
        const officialPublishedAt = action.sourcePublishedAt ?? null;
        const officialShutdownDate = action.sourceShutdownDate ?? null;
        const syntheticNotice = action.sourceSyntheticNotice === true;
        const officialDomainVerified = action.sourceDomainVerified === true;
        const firstObservedAbsentAt =
          lookupModelRecordValue(entry?.firstAbsentAt, modelId) ?? officialPublishedAt ?? appliedIso;
        const removalSettleMs =
          firstObservedAbsentAt && Number.isFinite(Date.parse(firstObservedAbsentAt))
            ? Date.parse(appliedIso) - Date.parse(firstObservedAbsentAt)
            : null;
        return {
          provider,
          modelId,
          inProviderCatalog,
          removalPath,
          firstObservedAbsentAt,
          removedAt: appliedIso,
          removalSettleMs,
          qualifyingScanCount,
          officialDomainVerified,
          officialPublishedAt,
          officialShutdownDate,
          syntheticNotice,
          ...(action.evidenceId ? { detectionEvidenceId: action.evidenceId } : {}),
          ...(action.episodeId ? { detectionEpisodeId: action.episodeId } : {}),
          ...(action.sourceUrl ? { sourceUrl: action.sourceUrl } : {}),
          ...(action.sourceRecordId ? { sourceRecordId: action.sourceRecordId } : {}),
          ...(action.sourceLineageId ? { sourceLineageId: action.sourceLineageId } : {}),
        };
      }

      const firstObservedAbsentAt = lookupModelRecordValue(entry?.firstAbsentAt, modelId) ?? null;
      const removalSettleMs =
        firstObservedAbsentAt && Number.isFinite(Date.parse(firstObservedAbsentAt))
          ? Date.parse(appliedIso) - Date.parse(firstObservedAbsentAt)
          : null;
      return {
        provider,
        modelId,
        inProviderCatalog,
        removalPath,
        firstObservedAbsentAt,
        removedAt: appliedIso,
        removalSettleMs,
        qualifyingScanCount,
        ...(action.evidenceId ? { detectionEvidenceId: action.evidenceId } : {}),
        ...(action.episodeId ? { detectionEpisodeId: action.episodeId } : {}),
      };
    };

    // C173: transparency. When active auto-safe consent exists but a gate silently skips additions,
    // emit ONE deduplicated inbox warning per reason (id has no planHash, so ticks never multiply it).
    const AUTO_SAFE_NOT_RUN_BODIES: Record<
      'SANDBOX_OUTSIDE_TMPDIR' | 'MISSING_RANKING_POLICY' | 'DETECTION_HISTORY_CAP_EXCEEDED' | 'SQLITE_BACKUP_FAILED',
      string
    > = {
      SANDBOX_OUTSIDE_TMPDIR:
        'Auto-safe additions were skipped: the router database is outside the sandbox and live router writes are not enabled. Gate defaults are unchanged.',
      MISSING_RANKING_POLICY:
        'Auto-safe additions were skipped: no ranking policy file (ranking.yaml) is configured. Gate defaults are unchanged; nothing was created.',
      DETECTION_HISTORY_CAP_EXCEEDED:
        'The whole auto-safe block was skipped: the detection history exceeds its cap. Gate defaults are unchanged.',
      SQLITE_BACKUP_FAILED:
        'Auto-safe Branch-2 additions were skipped before writing: pre-write SQLite online backup or PRAGMA quick_check failed. Router database is unchanged.',
    };
    const scrubBackupReason = (raw = 'backup check failed'): string => {
      let text = sanitizeUntrustedString(raw, 180);
      const home = os.homedir();
      for (const v of new Set([home, home.replace(/\\/g, '/'), home.replace(/\//g, '\\')])) {
        if (v) text = text.split(v).join('<HOME>');
      }
      return text
        .replace(/<HOME>(?:[\\/][^\s"'<>|)]*)?/g, '<HOME>')
        .replace(/[A-Za-z]:[\\/][^\s"'<>|)]*/g, '<PATH>')
        .replace(/(?<![A-Za-z0-9_])\/(?:Users|home|root|var|tmp|private|etc|opt)\/[^\s"'<>|)]*/g, '<PATH>');
    };
    const pushAutoSafeNotRun = (reasonCode: keyof typeof AUTO_SAFE_NOT_RUN_BODIES, detail?: string): void => {
      newInboxCandidates.push({
        id: `auto-safe-not-run-${reasonCode}`,
        title: `[AUTO-SAFE-NOT-RUN] ${reasonCode}`,
        type: 'warning',
        timestamp: nowIso,
        body: detail ? `${AUTO_SAFE_NOT_RUN_BODIES[reasonCode]} (${detail})` : AUTO_SAFE_NOT_RUN_BODIES[reasonCode],
        label: 'AUTO-SAFE-NOT-RUN',
        proposed_by: { kind: 'system', source: 'tick' },
      });
    };
    const isSandboxGateError = (err: unknown): boolean =>
      typeof err === 'object' && err !== null && (err as { code?: unknown }).code === 'SANDBOX_OUTSIDE_TMPDIR';
    if (effectiveMode === 'auto-safe' && detectionHistoryCapExceeded) {
      const capConsent = readStandingConsent(sDir, nowMs);
      if (capConsent.valid && capConsent.activeTargets.length > 0) pushAutoSafeNotRun('DETECTION_HISTORY_CAP_EXCEEDED');
    }

    // C45-WP4 §3.1: Controlled auto-safe execution phase (strictly gated per target)
    if (effectiveMode === 'auto-safe' && !detectionHistoryCapExceeded) {
      const consent = readStandingConsent(sDir, nowMs);
      if (consent.valid && consent.activeTargets.length > 0) {
        let autoSafeCircuitTripped = false;
        const sanitizeRollbackDetail = (rawDetail: unknown): string => {
          const base = sanitizeUntrustedString(
            rawDetail instanceof Error
              ? rawDetail.message
              : typeof rawDetail === 'string' && rawDetail.trim().length > 0
                ? rawDetail
                : 'post-write verification failed',
            240
          );
          return base
            .replace(/[A-Za-z]:\\Users\\[^\\\s"']+/gi, '<redacted-path>')
            .replace(/\/(?:Users|home)\/[^/\s"']+/g, '<redacted-path>');
        };
        const recordAutoSafeRollbackAndTripFreeze = (
          targetScope: string,
          idSuffix: string,
          rawDetail: unknown,
          rolledBack: boolean
        ): void => {
          const cleanDetail = sanitizeRollbackDetail(rawDetail);
          const action = rolledBack ? 'Rolled back' : 'Rollback unconfirmed for';
          const title = `[AUTO-ROLLBACK] ${action} ${targetScope} (planHash=${planHash})`;
          newInboxCandidates.push({
            id: `auto-rollback-${idSuffix}-${planHash}`,
            title,
            type: 'warning',
            timestamp: nowIso,
            body: `Auto-safe update on ${targetScope} tripped emergency freeze (${cleanDetail}).`,
            label: 'AUTO-ROLLBACK',
            proposed_by: { kind: 'system', source: 'tick' },
          });
          autoSafeWebhookAlerts.push({
            kind: 'auto_rollback',
            providerOrRouter: targetScope,
            code: 'AUTO_ROLLBACK',
            message: `${title}: ${cleanDetail}`,
          });
          activateFreeze(sDir, 'auto-rollback-circuit-breaker', nowMs);
          autoSafeCircuitTripped = true;
        };

        const autoSafeTargets = new Set(
          consent.activeTargets
            .filter((entry) => entry.level === 'auto-safe')
            .map((entry) => entry.target)
        );
        const isActionInAutoSafeTargets = (
          action: TickRouterPlanAction | TickHarnessPlanAction
        ): boolean => {
          if (action.targetType === 'router') {
            const routerCfg = config.routers.find(
              (r) => r.id === action.router || r.adapter === action.router
            );
            if (!routerCfg) return false;
            return (
              autoSafeTargets.has(`router:${routerCfg.id}/${action.comboName}`) ||
              autoSafeTargets.has(`router:${routerCfg.adapter}/${action.comboName}`)
            );
          }
          return autoSafeTargets.has(`harness:${action.harnessId}`);
        };
        const pendingRemovals = [...routerActions, ...harnessActions].filter(
          (action) => action.action === 'REMOVE_MODEL' && isActionInAutoSafeTargets(action)
        );
        const removalProofs = new Map<
          TickRouterPlanAction | TickHarnessPlanAction,
          RemovedModelReceiptEvidence
        >();
        const skippedRemovalActions = new Set<TickRouterPlanAction | TickHarnessPlanAction>();
        const hasPendingRemovals = pendingRemovals.length > 0 && autoSafeTargets.size > 0;
        // Reuse the validated write-boundary timestamp when signing the receipt.
        const writeStartedAt = new Date(hasPendingRemovals ? readPhaseClock() : nowMs);
        const writeStartedMs = writeStartedAt.getTime();
        const writeStartedIso = Number.isFinite(writeStartedMs) ? writeStartedAt.toISOString() : nowIso;
        if (hasPendingRemovals) {
          if (!Number.isFinite(writeStartedMs) ||
              writeStartedMs < Math.max(nowMs, Date.parse(planCreatedAtFinalIso))) {
            autoSafeCircuitTripped = true;
            newInboxCandidates.push({
              id: `auto-safe-removal-evidence-invalid-${planHash}`,
              title: '[AUTO-SAFE-BLOCKED] REMOVAL_EVIDENCE_INVALID',
              type: 'warning',
              timestamp: nowIso,
              body: 'Removal settlement evidence or the pre-write clock failed validation. No target changed.',
              label: 'INVARIANT-BLOCKED',
              proposed_by: { kind: 'system', source: 'tick' },
            });
          } else {
            const skippedWarningKeys = new Set<string>();
            for (const action of pendingRemovals) {
              const proof = removalEvidence(action, writeStartedIso);
              const scanCount = proof.qualifyingScanCount;
              const settlementMs = deriveRemovalSettlementMs(proof, writeStartedIso, {
                allowSyntheticFixture: allowSyntheticNoticeFixture,
              });
              const isL2DeprecatedUnsettled =
                action.reason.startsWith('L2_MODELS_DEV_DEPRECATED') &&
                (settlementMs === null || settlementMs < 24 * 3600 * 1000);
              if (
                settlementMs === null ||
                isL2DeprecatedUnsettled ||
                scanCount === undefined ||
                !Number.isSafeInteger(scanCount) ||
                scanCount < 0
              ) {
                skippedRemovalActions.add(action);
                const modelKey =
                  action.targetType === 'router'
                    ? action.fullStep
                    : `${action.providerId}/${action.modelId}`;
                if (!skippedWarningKeys.has(modelKey)) {
                  skippedWarningKeys.add(modelKey);
                  newInboxCandidates.push({
                    id: `auto-safe-skipped-removal-evidence-invalid-${modelKey}`,
                    title: `[AUTO-SAFE-SKIPPED] REMOVAL_EVIDENCE_INVALID ${modelKey}`,
                    type: 'warning',
                    timestamp: nowIso,
                    body: `Skipped auto-safe removal of ${modelKey} because its removal settlement evidence failed validation; other valid actions continue.`,
                    label: 'INVARIANT-BLOCKED',
                    proposed_by: { kind: 'system', source: 'tick' },
                  });
                }
                continue;
              }
              removalProofs.set(action, proof);
            }
          }
        }
        const configDir = tickConfigDir;

        // 1. Router combo auto-safe execution
        const MAX_AUTO_SAFE_ADDS_PER_COMBO_PER_TICK = 3;
        const autoSafeAddedCountByCombo = new Map<string, number>();
        const skippedPriceUnprovenSteps = new Set<string>();
        const hasPositiveFreePriceProof = (prov: string, modId: string): boolean => {
          const ev = findEvidenceForModel(prov, modId);
          if (
            ev.official?.verdict === 'pricing_confirmed' &&
            ev.official.pricingTier !== 'paid' &&
            ev.official.pricingTier !== 'unknown'
          ) {
            return true;
          }
          const l2 = lookupTickL2Entry(prov, modId);
          return Boolean(l2 && l2.price === 0 && !l2.isZeroPriceHidden && l2.source === 'both');
        };
        const groupedRouterActions = new Map<
          string,
          { routerKey: string; comboName: string; actions: TickRouterPlanAction[] }
        >();
        for (const action of routerActions) {
          const gKey = `${action.router}::${action.comboName}`;
          const existing = groupedRouterActions.get(gKey);
          if (existing) {
            existing.actions.push(action);
          } else {
            groupedRouterActions.set(gKey, {
              routerKey: action.router,
              comboName: action.comboName,
              actions: [action],
            });
          }
        }

        for (const group of groupedRouterActions.values()) {
          if (autoSafeCircuitTripped) break;
          const routerCfg = config.routers.find(
            (r) => r.id === group.routerKey || r.adapter === group.routerKey
          );
          if (!routerCfg) continue;

          const primaryScope = `router:${routerCfg.id}/${group.comboName}`;
          const adapterScope = `router:${routerCfg.adapter}/${group.comboName}`;
          const matchedScope = autoSafeTargets.has(primaryScope)
            ? primaryScope
            : autoSafeTargets.has(adapterScope)
              ? adapterScope
              : null;
          if (!matchedScope) continue;

          // Defense-in-depth C45 §3.2 runtime gate (kills M1)
          try {
            assertEligibleForAutoSafe(sDir, matchedScope);
          } catch {
            continue;
          }

          const rawDbPath = routerCfg.db?.path?.trim();
          const dbPath =
            rawDbPath && (routerCfg.adapter === '9router' || routerCfg.adapter === 'omniroute')
              ? resolveSingleConfiguredDbPath(rawDbPath, configDir)
              : locateRouterDb(routerCfg.adapter === 'omniroute' ? 'omniroute' : '9router');
          assertControlledWriteSandbox(dbPath, 'router-db');

          const adapter = createAdapterForRouter(routerCfg, sDir);
          const liveCombos = await adapter.readCombos();
          const liveCombo = liveCombos.find(
            (c) => c.name === group.comboName || c.id === group.comboName
          );
          if (!liveCombo) continue;

          const removeSteps = new Set(
            group.actions
              .filter((a) => a.action === 'REMOVE_MODEL' && !skippedRemovalActions.has(a))
              .map((a) => a.fullStep)
          );
          const existingStepSet = new Set(liveCombo.models);
          const addSteps: string[] = [];
          for (const a of group.actions) {
            if (a.action !== 'ADD_MODEL' && a.action !== 'ENABLE_MODEL') continue;
            if (a.modelId.startsWith('~') || a.modelId.includes('/~') || a.fullStep.includes('/~')) continue;
            if (existingStepSet.has(a.fullStep)) continue;
            if (!hasPositiveFreePriceProof(a.provider, a.modelId)) {
              const safeStep = sanitizeUntrustedString(a.fullStep, 200);
              if (!skippedPriceUnprovenSteps.has(safeStep)) {
                skippedPriceUnprovenSteps.add(safeStep);
                newInboxCandidates.push({
                  id: `auto-safe-skipped-price-unproven-${safeStep}`,
                  title: `[AUTO-SAFE-SKIPPED] PRICE_UNPROVEN ${safeStep}`,
                  type: 'warning',
                  timestamp: nowIso,
                  provider: a.provider,
                  modelId: a.modelId,
                  label: 'AUTO-SAFE-SKIPPED',
                  body: `Skipped auto-safe addition of ${safeStep} (PRICE_UNPROVEN: positive free-price proof required; other valid actions continue).`,
                  proposed_by: { kind: 'system', source: 'tick' },
                });
              }
              continue;
            }
            addSteps.push(a.fullStep);
          }

          const comboAddKey = `${routerCfg.adapter}/${group.comboName}`;
          const remainingAddBudget = Math.max(
            0,
            MAX_AUTO_SAFE_ADDS_PER_COMBO_PER_TICK - (autoSafeAddedCountByCombo.get(comboAddKey) ?? 0)
          );
          const nextModels = liveCombo.models.filter((m) => !removeSteps.has(m));
          let newlyAddedCount = 0;
          for (const step of addSteps) {
            if (newlyAddedCount >= remainingAddBudget) break;
            if (!nextModels.includes(step)) {
              nextModels.push(step);
              newlyAddedCount += 1;
            }
          }

          if (
            nextModels.length === liveCombo.models.length &&
            nextModels.every((m, idx) => m === liveCombo.models[idx])
          ) {
            continue;
          }

          const managedSpec = config.combos.find(
            (c) => c.name === group.comboName && c.routers.includes(routerCfg.id)
          );
          let dbKindFree = false;
          try {
            const roDb = openBetterSqlite3(dbPath, { readOnly: true, busyTimeoutMs: 2000 });
            try {
              const row = roDb
                .prepare('SELECT kind FROM combos WHERE name = ? OR id = ?')
                .get(group.comboName, group.comboName) as { kind?: string | null } | undefined;
              dbKindFree = row?.kind === 'free';
            } finally {
              roDb.close();
            }
          } catch {
            // ignore
          }
          const freeOnly = Boolean(
            managedSpec?.constraints?.freeOnly ||
              (liveCombo as { freeOnly?: boolean }).freeOnly ||
              dbKindFree
          );

          const modifiedCombo: ComboDefinition = {
            ...liveCombo,
            models: nextModels,
            managed: Boolean(managedSpec) || Boolean(liveCombo.managed),
            freeOnly,
          };
          const postCombos = liveCombos.map((c) =>
            c.id === liveCombo.id || c.name === liveCombo.name ? modifiedCombo : c
          );

          const allReferencedSteps = new Set<string>();
          for (const c of postCombos) {
            for (const m of c.models) allReferencedSteps.add(m);
          }

          const newlyAddedStepSet = new Set(nextModels.filter((m) => !existingStepSet.has(m)));
          const catalog: ModelInfo[] = [...allReferencedSteps].map((step) => {
            const slash = step.indexOf('/');
            const prov = slash > 0 ? step.slice(0, slash) : 'unknown';
            const modId = slash > 0 ? step.slice(slash + 1) : step;
            const l2Entry = lookupTickL2Entry(prov, modId);
            const ev = findEvidenceForModel(prov, modId);

            let pricing: ModelInfo['pricing'] = undefined;
            if (
              ev.official?.verdict === 'pricing_confirmed' &&
              ev.official.pricingTier !== 'paid' &&
              ev.official.pricingTier !== 'unknown'
            ) {
              pricing = { promptCostPerToken: 0, completionCostPerToken: 0 };
            } else if (l2Entry && l2Entry.price !== null && l2Entry.price !== undefined) {
              if (l2Entry.price > 0) {
                pricing = {
                  promptCostPerToken: l2Entry.price / 1_000_000,
                  completionCostPerToken: l2Entry.price / 1_000_000,
                };
              } else if (!l2Entry.isZeroPriceHidden && l2Entry.source === 'both') {
                pricing = { promptCostPerToken: 0, completionCostPerToken: 0 };
              }
            } else if (!newlyAddedStepSet.has(step) && !freeOnly) {
              pricing = { promptCostPerToken: 0, completionCostPerToken: 0 };
            }

            return {
              id: step,
              name: modId,
              provider: prov,
              contextLength: 128000,
              status: 'active',
              capabilities: { functionCalling: true, streaming: true, vision: false },
              ...(pricing ? { pricing } : {}),
            };
          });

          const singlePlan: Plan = {
            id: `tick-auto-safe-${planHash}-${group.comboName}`,
            target: routerCfg.id,
            timestamp: nowIso,
            additions: [],
            modifications: [modifiedCombo],
            deletions: [],
            reasons: { [liveCombo.id]: `tick-auto-safe:${planHash}` },
          };

          const adoptedSet = new Set<string>();
          for (const a of config.adopt ?? []) {
            if (a.router === routerCfg.id || a.router === routerCfg.adapter) {
              adoptedSet.add(a.name);
            }
          }

          // Mandatory I1..I8 pre-flight invariant check (kills M6)
          const inv = validateInvariants({
            combos: postCombos,
            catalog,
            plan: singlePlan,
            adoptedCombos: Array.from(adoptedSet),
            writeSequence: ['providers', 'models', 'combos', 'defaultSlots'],
          });
          if (!inv.valid) {
            newInboxCandidates.push({
              id: `auto-safe-blocked-inv-${group.comboName}-${planHash}`,
              title: `[AUTO-SAFE-BLOCKED] Invariant violation on ${matchedScope}`,
              type: 'warning',
              timestamp: nowIso,
              body: inv.violations.map((v) => `${v.code}: ${v.message}`).join('; '),
              label: 'INVARIANT-BLOCKED',
              proposed_by: { kind: 'system', source: 'tick' },
            });
            continue;
          }

          const removedModels = group.actions
            .filter(
              (action) =>
                action.action === 'REMOVE_MODEL' &&
                !skippedRemovalActions.has(action) &&
                liveCombo.models.includes(action.fullStep) &&
                !nextModels.includes(action.fullStep)
            )
            .map((action) => removalProofs.get(action)!);
          const snapshot = await adapter.createSnapshot();
          snapshot.metadata = {
            ...(snapshot.metadata ?? {}),
            touchedComboIds: [
              ...singlePlan.additions.map((a) => a.id),
              ...singlePlan.modifications.map((m) => m.id),
              ...singlePlan.deletions,
            ],
          };
          saveSnapshot(snapshot, sDir);
          const routerTok = issueStandingConsentApprovalToken({
            stateDir: sDir,
            targetPaths: [dbPath],
            planHash,
            targets: [matchedScope],
          });
          const routerAudit: WriteAuditContext = {
            operation: 'tick-auto-safe',
            planHash,
            source: 'routersync-tick',
            build: cliBuildIdentifier(),
            stateDir: sDir,
            approvalToken: routerTok.token,
            routerTargetId: routerCfg.id,
            targets: [matchedScope],
            appliedAt: writeStartedIso,
            appliedAtLevel: 'auto-safe',
            authorizedVia: 'standing-consent',
            snapshotOrBackupRef: snapshot.id,
            removedModels,
            allowSyntheticFixture: allowSyntheticNoticeFixture,
          };
          const applyRes = await applyPlanSafe(adapter, singlePlan, {
            dryRun: false,
            audit: routerAudit,
          });

          // I4 post-apply idempotency check
          let i4Verified = Boolean(applyRes.success && applyRes.readBackVerified);
          let rolledBack = applyRes.rollbackExecuted === true;
          if (i4Verified) {
            try {
              const afterCombos = await adapter.readCombos();
              const rePlan = planCombos(
                afterCombos.filter((c) => c.name === group.comboName || c.id === group.comboName),
                catalog,
                [
                  {
                    comboId: liveCombo.id,
                    name: group.comboName,
                    strategy: liveCombo.strategy ?? 'priority',
                    minSteps: 2,
                    freeOnly,
                    requiredCapabilities: [],
                    excludedModels: [],
                    pinnedModels: nextModels,
                    maxSteps: Math.max(5, nextModels.length),
                  },
                ],
                {
                  target: routerCfg.id,
                  adopt: Array.from(adoptedSet).map((name) => ({ name, mode: 'full' })),
                }
              );
              if (
                rePlan.additions.length > 0 ||
                rePlan.modifications.length > 0 ||
                rePlan.deletions.length > 0
              ) {
                i4Verified = false;
              }
            } catch {
              i4Verified = false;
            }
            if (!i4Verified) {
              rolledBack = await compensateRouterWriteAfterFailure({
                primaryAudit: routerAudit,
                targets: [matchedScope],
                dbPath,
                receiptIds: applyRes.receiptIds ?? [],
                readBackLevel: applyRes.readBackLevel ?? 'db-only',
                allowSyntheticFixture: allowSyntheticNoticeFixture,
                performRollback: (rbAudit) => adapter.rollback(snapshot, rbAudit),
              });
            }
          }

          const finalSuccess = Boolean(applyRes.success && i4Verified);
          if (finalSuccess && !rolledBack) markRemovalCompleted(removedModels, writeStartedIso);

          if (finalSuccess) {
            if (newlyAddedCount > 0) {
              autoSafeAddedCountByCombo.set(
                comboAddKey,
                (autoSafeAddedCountByCombo.get(comboAddKey) ?? 0) + newlyAddedCount
              );
            }
            if (routerCfg.adapter === '9router' || routerCfg.adapter === 'omniroute') {
              refreshLastAppliedCombos({
                router: routerCfg.adapter,
                dbPath,
                comboNames: [group.comboName],
                syncStateDir: tickSyncStateDir,
              });
            }
            newInboxCandidates.push({
              id: `auto-safe-applied-${group.comboName}-${planHash}`,
              title: `[AUTO-SAFE-APPLIED] Updated ${matchedScope} (planHash=${planHash})`,
              type: 'info',
              timestamp: nowIso,
              body: `Applied ${group.actions.length} verified action(s) to ${matchedScope}.`,
              label: 'AUTO-SAFE-APPLIED',
              proposed_by: { kind: 'system', source: 'tick' },
            });
            autoSafeWebhookAlerts.push({
              kind: 'auto_safe_applied',
              providerOrRouter: matchedScope,
              code: 'AUTO_SAFE_APPLIED',
              message: `[AUTO-SAFE-APPLIED] Updated ${matchedScope} (planHash=${planHash})`,
            });
          } else {
            recordAutoSafeRollbackAndTripFreeze(
              matchedScope,
              `router-${group.comboName}`,
              applyRes.error ?? 'router post-write read-back or I4 idempotency check failed',
              rolledBack
            );
            break;
          }
        }

        // 1b. Free-model additions (9Router 0.6.2 + OmniRoute): deterministic, 0 LLM calls, same consent/freeze/circuit gates
        const nineCfg = config.routers.find((r) => r.adapter === '9router');
        const omniCfg = config.routers.find((r) => r.adapter === 'omniroute');
        const eligibleAddCombos = (adapterName: '9router' | 'omniroute'): string[] =>
          [...autoSafeTargets]
            .filter((t) => t.startsWith(`router:${adapterName}/`))
            .map((t) => t.slice(`router:${adapterName}/`.length))
            .filter((c) => {
              try {
                assertEligibleForAutoSafe(sDir, `router:${adapterName}/${c}`);
                return true;
              } catch {
                return false;
              }
            });
        const addCombos = eligibleAddCombos('9router');
        const omniAddCombos = eligibleAddCombos('omniroute');
        const addRank = loadRankingConfig(undefined, { quiet: true });
        const resolveAddDb = (rCfg: NonNullable<typeof nineCfg>): string => {
          const rawDb = rCfg.db?.path?.trim();
          return rawDb ? resolveSingleConfiguredDbPath(rawDb, configDir) : locateRouterDb(rCfg.adapter === 'omniroute' ? 'omniroute' : '9router');
        };
        let orRows: Awaited<ReturnType<OpenRouterCatalogSource['fetchCatalog']>> | undefined;
        const wantsAdds = (nineCfg && addCombos.length > 0) || (omniCfg && omniAddCombos.length > 0);
        const wantsRankedAdds =
          (nineCfg && addCombos.length > 0) || (omniCfg && omniCfg.allowAutoSafeAdditions === true && omniAddCombos.length > 0);
        if (!autoSafeCircuitTripped && wantsRankedAdds && addRank.isDefault) pushAutoSafeNotRun('MISSING_RANKING_POLICY');
        if (!autoSafeCircuitTripped && wantsAdds && !addRank.isDefault) {
          try {
            orRows = await new OpenRouterCatalogSource({ fetchFn: strictAccounting.fetchFn }).fetchCatalog();
          } catch {
            orRows = undefined; // Fail closed: no catalog, no OpenRouter-based additions.
          }
        }
        const addSnapshots = orRows
          ? [{ sourceUrl: 'https://openrouter.ai/api/v1/models', retrievedAt: nowIso, models: orRows }]
          : [];
        // Shared guarded write for one ranked combo insertion (9Router Branch 2 and OmniRoute).
        const applyComboInsert = async (
          rCfg: NonNullable<typeof nineCfg>,
          adapter: ReturnType<typeof createAdapterForRouter>,
          dbPath: string,
          comboName: string,
          models: string[],
          insHash: string
        ): Promise<{ ok: boolean; error?: string; rolledBack?: boolean }> => {
          const insTarget = `router:${rCfg.adapter}/${comboName}`;
          const liveCombo = (await adapter.readCombos()).find((c) => c.name === comboName);
          if (!liveCombo) return { ok: false, error: 'combo-missing' };
          const insPlan: Plan = {
            id: `tick-auto-safe-add-${insHash}`,
            target: rCfg.id,
            timestamp: nowIso,
            additions: [],
            modifications: [{ ...liveCombo, models }],
            deletions: [],
            reasons: { [liveCombo.id]: `tick-auto-safe-add:${insHash}` },
          };
          const insSnapshot = await adapter.createSnapshot();
          saveSnapshot(insSnapshot, sDir);
          const insAudit: WriteAuditContext = {
            operation: 'tick-auto-safe',
            planHash: insHash,
            source: 'routersync-tick',
            build: cliBuildIdentifier(),
            stateDir: sDir,
            approvalToken: issueStandingConsentApprovalToken({
              stateDir: sDir,
              targetPaths: [dbPath],
              planHash: insHash,
              targets: [insTarget],
            }).token,
            routerTargetId: rCfg.id,
            targets: [insTarget],
            appliedAt: nowIso,
            appliedAtLevel: 'auto-safe',
            authorizedVia: 'standing-consent',
            snapshotOrBackupRef: insSnapshot.id,
          };
          const res = await applyPlanSafe(adapter, insPlan, { dryRun: false, audit: insAudit });
          if (res.success && res.readBackVerified) return { ok: true };
          const insRolledBack = await compensateRouterWriteAfterFailure({
            primaryAudit: insAudit,
            targets: [insTarget],
            dbPath,
            receiptIds: res.receiptIds ?? [],
            readBackLevel: res.readBackLevel ?? 'db-only',
            performRollback: (rbAudit) => adapter.rollback(insSnapshot, rbAudit),
          });
          return { ok: false, error: res.error ?? 'read-back failed', rolledBack: insRolledBack === true };
        };
        const pushAddedInbox = (idPrefix: string, planHash: string | undefined, count: number, scope: string): void => {
          newInboxCandidates.push({
            id: `${idPrefix}-${planHash ?? 'none'}`,
            title: `[AUTO-SAFE-APPLIED] Added ${count} free model(s) to ${scope} (planHash=${planHash ?? 'n/a'})`,
            type: 'info',
            timestamp: nowIso,
            body: 'Free ($0/$0), >=128k-context, text-output chat models were inserted by rank. combos.kind preserved; backup/snapshot and read-back verified.',
            label: 'AUTO-SAFE-APPLIED',
            proposed_by: { kind: 'system', source: 'tick' },
          });
        };

        if (!autoSafeCircuitTripped && nineCfg && addCombos.length > 0 && !addRank.isDefault) {
          try {
            const nineDb = resolveAddDb(nineCfg);
            assertControlledWriteSandbox(nineDb, 'router-db');
            const nineAddCompat = probeNineRouterDbCompatibility(nineDb, 'write');
            const nineVersion = nineAddCompat.appVersion ?? '';
            const nineAdapter = createAdapterForRouter(nineCfg, sDir);
            const backupsDir = defaultBackupsDir(sDir);
            const issueAddToken = (addPlanHash: string, addTargets: string[]): string =>
              issueStandingConsentApprovalToken({ stateDir: sDir, targetPaths: [nineDb], planHash: addPlanHash, targets: addTargets }).token;

            // Branch 1: providers other than OpenRouter whose model is NOT yet in 9Router's Available list
            // (kv.customModels + combo insert). Candidates come from the models.dev (L2) catalog evidence.
            const stepPrefixes = new Map<string, string>();
            for (const c of await nineAdapter.readCombos()) {
              if (!addCombos.includes(c.name)) continue;
              for (const step of c.models) {
                const prefix = step.split('/')[0]?.trim();
                if (prefix && canonicalProviderId(prefix) !== 'openrouter' && !stepPrefixes.has(canonicalProviderId(prefix))) {
                  stepPrefixes.set(canonicalProviderId(prefix), prefix);
                }
              }
            }
            const buildRemainingAddCapMap = (adapterName: '9router' | 'omniroute', combos: readonly string[]): Map<string, number> => {
              const m = new Map<string, number>();
              for (const comboName of combos) {
                const used = autoSafeAddedCountByCombo.get(`${adapterName}/${comboName}`) ?? 0;
                m.set(comboName, Math.max(0, MAX_AUTO_SAFE_ADDS_PER_COMBO_PER_TICK - used));
              }
              return m;
            };
            const hasRemainingAddBudget = (capMap: ReadonlyMap<string, number>): boolean => {
              for (const rem of capMap.values()) {
                if (rem > 0) return true;
              }
              return false;
            };
            const recordAppliedAdds = (adapterName: '9router' | 'omniroute', addedByCombo?: Record<string, number>): void => {
              if (!addedByCombo) return;
              for (const [comboName, count] of Object.entries(addedByCombo)) {
                if (count > 0) {
                  const key = `${adapterName}/${comboName}`;
                  autoSafeAddedCountByCombo.set(key, (autoSafeAddedCountByCombo.get(key) ?? 0) + count);
                }
              }
            };

            let branch1Failed = false;
            for (const [canon, prefix] of [...stepPrefixes].sort((x, y) => (x[0] < y[0] ? -1 : 1))) {
              const branch1CapMap = buildRemainingAddCapMap('9router', addCombos);
              if (!hasRemainingAddBudget(branch1CapMap)) break;
              const mdModels = modelsDevCandidates(canon, Object.values(l2Res.state.models));
              if (mdModels.length === 0) continue;
              const res1 = await runAutoSafeAddPass({
                dbPath: nineDb,
                stateDir: sDir,
                backupsDir,
                rankingConfig: addRank.config, rankingInbox: newInboxCandidates,
                combos: addCombos,
                maxAddsByCombo: branch1CapMap,
                provider: prefix,
                snapshots: [{ sourceUrl: 'https://models.dev/api.json', retrievedAt: nowIso, models: mdModels }],
                availableModels: { runtimeVersion: nineVersion, byProvider: new Map([[canon, getNineRouterAvailableModelIds(prefix)]]) },
                issueToken: issueAddToken,
              });
              if (res1.status === 'applied') {
                recordAppliedAdds('9router', res1.addedByCombo);
                refreshLastAppliedCombos({
                  router: '9router',
                  dbPath: nineDb,
                  comboNames: Object.entries(res1.addedByCombo ?? {})
                    .filter(([, count]) => count > 0)
                    .map(([name]) => name),
                  syncStateDir: tickSyncStateDir,
                });
                pushAddedInbox('auto-safe-added', res1.planHash, res1.insertedModels?.length ?? 0, `router:9router (${prefix})`);
              } else if (res1.status === 'failed') {
                recordAutoSafeRollbackAndTripFreeze('router:9router/add-plan', 'router-add-plan', res1.error, res1.rolledBack === true);
                branch1Failed = true;
                break;
              }
            }

            // Branch 2 (0.6.x: Available == live OpenRouter catalog): enabled free models missing from the combo.
            if (orRows && !branch1Failed && !autoSafeCircuitTripped && nineAddCompat.supportsOpenRouterLiveCatalog) {
              const branch2CapMap = buildRemainingAddCapMap('9router', addCombos);
              if (hasRemainingAddBudget(branch2CapMap)) {
                const addAvailable = {
                  runtimeVersion: nineVersion,
                  byProvider: new Map([[canonicalProviderId('openrouter'), new Set(orRows.map((m) => m.id))]]),
                };
                const insRes = await runAvailableInsertPass({
                  dbPath: nineDb,
                  stateDir: sDir,
                  backupsDir: resolveBackupsDirForState(sDir, options.backupsDir),
                  rankingConfig: addRank.config, rankingInbox: newInboxCandidates,
                  combos: addCombos,
                  maxAddsByCombo: branch2CapMap,
                  snapshots: addSnapshots,
                  availableModels: addAvailable,
                  applyCombo: (comboName, models, insHash) => applyComboInsert(nineCfg, nineAdapter, nineDb, comboName, models, insHash),
                });
                if (insRes.status === 'applied') {
                  recordAppliedAdds('9router', insRes.addedByCombo);
                  refreshLastAppliedCombos({
                    router: '9router',
                    dbPath: nineDb,
                    comboNames: Object.entries(insRes.addedByCombo ?? {})
                      .filter(([, count]) => count > 0)
                      .map(([name]) => name),
                    syncStateDir: tickSyncStateDir,
                  });
                  pushAddedInbox('auto-safe-inserted', insRes.planHash, insRes.insertedModels?.length ?? 0, 'router:9router (openrouter)');
                } else if (insRes.status === 'blocked') {
                  pushAutoSafeNotRun('SQLITE_BACKUP_FAILED', scrubBackupReason(insRes.error));
                } else if (insRes.status === 'failed') {
                  recordAutoSafeRollbackAndTripFreeze('router:9router/add-available', 'router-add-available', insRes.error, insRes.rolledBack === true);
                }
              }
            }
          } catch (err) {
            // Fail closed: a catalog/DB read problem skips additions; removals above are unaffected.
            if (isSandboxGateError(err)) pushAutoSafeNotRun('SANDBOX_OUTSIDE_TMPDIR');
          }
        }

        // OmniRoute: same $0/$0, >=128k, text-output, chat-only, <=3/combo gates; only combos already routing via OpenRouter.
        if (!autoSafeCircuitTripped && omniCfg && omniCfg.allowAutoSafeAdditions === true && omniAddCombos.length > 0 && !addRank.isDefault && orRows) {
          try {
            const omniDb = resolveAddDb(omniCfg);
            assertControlledWriteSandbox(omniDb, 'router-db');
            const omniAdapter = createAdapterForRouter(omniCfg, sDir);
            const omniCombos = new Map<string, string[]>();
            for (const c of await omniAdapter.readCombos()) {
              if (omniAddCombos.includes(c.name) && c.models.some((s) => /^openrouter\//i.test(s))) omniCombos.set(c.name, [...c.models]);
            }
            const omniCapMap = new Map<string, number>();
            for (const comboName of omniCombos.keys()) {
              const used = autoSafeAddedCountByCombo.get(`omniroute/${comboName}`) ?? 0;
              omniCapMap.set(comboName, Math.max(0, MAX_AUTO_SAFE_ADDS_PER_COMBO_PER_TICK - used));
            }
            const omniHasBudget = [...omniCapMap.values()].some((rem) => rem > 0);
            if (omniCombos.size > 0 && omniHasBudget) {
              const omniDisabledBareIds = new Set<string>();
              for (const m of getRouterStateFor('omniroute')?.disabledModels ?? []) {
                if (m.startsWith('openrouter/')) omniDisabledBareIds.add(m.slice('openrouter/'.length));
              }
              const omniRes = await runComboOnlyInsertPass({
                provider: 'openrouter',
                router: 'omniroute',
                combos: omniCombos,
                maxAddsByCombo: omniCapMap,
                snapshots: addSnapshots,
                rankingConfig: addRank.config, rankingInbox: newInboxCandidates,
                disabled: omniDisabledBareIds,
                applyCombo: (comboName, models, insHash) => applyComboInsert(omniCfg, omniAdapter, omniDb, comboName, models, insHash),
              });
              if (omniRes.status === 'applied') {
                if (omniRes.addedByCombo) {
                  for (const [comboName, count] of Object.entries(omniRes.addedByCombo)) {
                    if (count > 0) {
                      const key = `omniroute/${comboName}`;
                      autoSafeAddedCountByCombo.set(key, (autoSafeAddedCountByCombo.get(key) ?? 0) + count);
                    }
                  }
                }
                refreshLastAppliedCombos({
                  router: 'omniroute',
                  dbPath: omniDb,
                  comboNames: Object.entries(omniRes.addedByCombo ?? {})
                    .filter(([, count]) => count > 0)
                    .map(([name]) => name),
                  syncStateDir: tickSyncStateDir,
                });
                pushAddedInbox('auto-safe-omni-inserted', omniRes.planHash, omniRes.insertedModels?.length ?? 0, 'router:omniroute');
              } else if (omniRes.status === 'failed') {
                recordAutoSafeRollbackAndTripFreeze('router:omniroute/add-available', 'router-omni-add', omniRes.error, omniRes.rolledBack === true);
              }
            }
          } catch (err) {
            // Fail closed.
            if (isSandboxGateError(err)) pushAutoSafeNotRun('SANDBOX_OUTSIDE_TMPDIR');
          }
        }

        // 2. Harness config auto-safe execution
        const groupedHarnessActions = new Map<string, TickHarnessPlanAction[]>();
        for (const hAct of harnessActions) {
          const list = groupedHarnessActions.get(hAct.harnessId) ?? [];
          list.push(hAct);
          groupedHarnessActions.set(hAct.harnessId, list);
        }

        for (const [harnessId, hActions] of groupedHarnessActions.entries()) {
          if (autoSafeCircuitTripped) break;
          const targetScope = `harness:${harnessId}`;
          if (!autoSafeTargets.has(targetScope)) continue;
          try {
            assertEligibleForAutoSafe(sDir, targetScope);
          } catch {
            continue;
          }
          const writeAdapter = HARNESS_WRITE_ADAPTERS.find((w) => w.app === harnessId && w.directionAMode === 'write-adapter');
          const cfgFile = hActions[0]?.configPath;
          if (!writeAdapter || !cfgFile) continue;

          if (hActions.every((a) => skippedRemovalActions.has(a))) continue;
          assertControlledWriteSandbox(cfgFile, 'harness-config');
          const ht = harnessTargets.find((x) => x.harnessId === harnessId);
          const harnessCatalog: Record<string, HarnessProviderCatalog> = {};
          for (const hp of ht?.providers ?? []) {
            const rems = hActions
              .filter(
                (a) =>
                  a.providerId === hp.providerId &&
                  a.action === 'REMOVE_MODEL' &&
                  !skippedRemovalActions.has(a)
              )
              .map((a) => a.modelId);
            const adds = hActions
              .filter((a) => a.providerId === hp.providerId && a.action === 'ADD_MODEL')
              .map((a) => a.modelId);
            const modelPricing: NonNullable<HarnessProviderCatalog['modelPricing']> = {};
            for (const addedId of adds) {
              const l2 = lookupTickL2Entry(hp.providerId, addedId);
              if (l2) {
                modelPricing[addedId] = {
                  price: l2.price,
                  prompt: l2.inputPrice ?? undefined,
                  completion: l2.outputPrice ?? undefined,
                  isZeroPriceHidden: l2.isZeroPriceHidden,
                };
              }
            }
            harnessCatalog[hp.providerId] = {
              liveModels: [...hp.models.filter((m) => !rems.includes(m)), ...adds],
              deprecatedModels: rems,
              ...(Object.keys(modelPricing).length > 0 ? { modelPricing } : {}),
            };
          }

          let rolledBack = false;
          const preHarnessHistory = readApplyHistory(sDir);
          const preHarnessReceiptCount = preHarnessHistory.valid
            ? preHarnessHistory.receipts.length
            : 0;
          try {
            const explicitTickHome =
              options.homeDir ?? (options.env ?? process.env)['ROUTERSYNC_HOME'];
            const homeDir = resolveEffectiveHarnessHomeDir(cfgFile, explicitTickHome);
            const harnessPlan = await writeAdapter.plan({ configPath: cfgFile, homeDir, catalog: harnessCatalog });
            const removedModels = harnessPlan.removals.map((removal) => {
              const action = hActions.find((candidate) =>
                candidate.action === 'REMOVE_MODEL' &&
                !skippedRemovalActions.has(candidate) &&
                candidate.providerId === removal.provider && candidate.modelId === removal.model
              );
              const proof = action ? removalProofs.get(action) : undefined;
              if (!proof) throw new Error('REMOVAL_EVIDENCE_INVALID: Harness plan removal has no validated evidence.');
              return proof;
            });
            const hTok = issueStandingConsentApprovalToken({
              stateDir: sDir,
              targetPaths: [cfgFile, `${cfgFile}.routersync.bak`],
              planHash,
              targets: [targetScope],
            });
            const hRes = await writeAdapter.apply(
              {
                configPath: cfgFile,
                homeDir,
                catalog: harnessCatalog,
                expectedPlanHash: harnessPlan.planHash,
              },
              {
                operation: 'tick-auto-safe',
                planHash,
                source: 'routersync-tick',
                build: cliBuildIdentifier(),
                stateDir: sDir,
                approvalToken: hTok.token,
                targets: [targetScope],
                appliedAt: writeStartedIso,
                appliedAtLevel: 'auto-safe',
                authorizedVia: 'standing-consent',
                snapshotOrBackupRef: `${cfgFile}.routersync.bak`,
                removedModels,
                allowSyntheticFixture: allowSyntheticNoticeFixture,
              }
            );
            rolledBack = hRes.rolledBack;
            if (hRes.applied && hRes.readBackVerified && !rolledBack) markRemovalCompleted(removedModels, writeStartedIso);
            if (hRes.applied && !hRes.rolledBack) {
              newInboxCandidates.push({
                id: `auto-safe-applied-harness-${harnessId}-${planHash}`,
                title: `[AUTO-SAFE-APPLIED] Updated ${targetScope} (planHash=${planHash})`,
                type: 'info',
                timestamp: nowIso,
                body: `Applied ${hActions.length} verified model list change(s) to ${targetScope}.`,
                label: 'AUTO-SAFE-APPLIED',
                proposed_by: { kind: 'system', source: 'tick' },
              });
              autoSafeWebhookAlerts.push({
                kind: 'auto_safe_applied',
                providerOrRouter: targetScope,
                code: 'AUTO_SAFE_APPLIED',
                message: `[AUTO-SAFE-APPLIED] Updated ${targetScope} (planHash=${planHash})`,
              });
            } else if (hRes.rolledBack || !hRes.readBackVerified) {
              recordAutoSafeRollbackAndTripFreeze(
                targetScope,
                `harness-${harnessId}`,
                'harness post-write byte/semantic verification failed',
                rolledBack
              );
              break;
            }
          } catch (err) {
            const afterErrHistory = readApplyHistory(sDir);
            const afterErrCount = afterErrHistory.valid ? afterErrHistory.receipts.length : 0;
            if (afterErrCount > preHarnessReceiptCount) {
              rolledBack = Boolean(afterErrHistory.receipts.at(-1)?.rolledBack);
            } else {
              appendApplyReceipt(sDir, {
                target: targetScope,
                planHash,
                appliedAt: writeStartedIso,
                appliedAtLevel: 'auto-safe',
                authorizedVia: 'standing-consent',
                success: false,
                readBackVerified: false,
                readBackLevel: 'file-byte-verified',
                rolledBack,
                snapshotOrBackupRef: `${cfgFile}.routersync.bak`,
                build: cliBuildIdentifier(),
                operation: 'tick-harness-auto-safe-failure',
                source: 'routersync-cli',
                sourceOrigin: 'verified',
              });
            }
            recordAutoSafeRollbackAndTripFreeze(targetScope, `harness-${harnessId}`, err, rolledBack);
            break;
          }
        }
      }
    }

    if (completionChanged) atomicWriteFileSync(catalogPath, JSON.stringify(catalogState, null, 2));
    if (effectiveMode === 'propose' || effectiveMode === 'auto-safe') {
      const backupUsage = inspectSqliteBackupUsage({
        backupsDir: resolveBackupsDirForState(sDir, options.backupsDir),
        maxFiles: options.backupWarnMaxFiles,
        maxBytes: options.backupWarnMaxBytes,
      });
      if (backupUsage.exceeded) {
        newInboxCandidates.push({
          id: 'backup-usage-warning',
          title: `[BACKUP-USAGE-WARNING] ${backupUsage.reasonCodes.join(',')}`,
          type: 'warning',
          timestamp: nowIso,
          body: backupUsage.warningMessage,
          label: 'BACKUP-USAGE-WARNING',
          proposed_by: { kind: 'system', source: 'tick' },
        });
      }
    }
    let inboxAdded = 0;
    const newlyAddedInboxItems: TickInboxItem[] = [];
    if (effectiveMode === 'propose' || effectiveMode === 'auto-safe' || detectionHistoryCapExceeded) {
      const existingInbox = loadInboxItems(inboxPath);
      const existingIds = new Set(existingInbox.map((i) => i.id));
      for (const item of newInboxCandidates) {
        if (!existingIds.has(item.id)) {
          existingInbox.unshift(item);
          existingIds.add(item.id);
          newlyAddedInboxItems.push(item);
          inboxAdded++;
        }
      }
      if (inboxAdded > 0 || !fs.existsSync(inboxPath) || existingInbox.length > 200) {
        const nowMsTick = nowMs;
        const isActive = (item: TickInboxItem) => {
          const st = item.status;
          if (st === 'acknowledged') return false;
          if (st === 'snoozed') {
            const snoozeMs = item.snoozeUntil ? Date.parse(item.snoozeUntil) : Number.NaN;
            return !Number.isFinite(snoozeMs) || snoozeMs > nowMsTick;
          }
          return true;
        };
        const activeItems = existingInbox.filter(isActive);
        const handledItems = existingInbox.filter((item) => !isActive(item));
        const itemsToWrite = [...activeItems];
        const remaining = 200 - itemsToWrite.length;
        if (remaining > 0) {
          itemsToWrite.push(...handledItems.slice(0, remaining));
        }
        atomicWriteFileSync(
          inboxPath,
          JSON.stringify({ updatedAt: nowIso, items: itemsToWrite }, null, 2)
        );
      }
    }

    const envSource = options.env ?? process.env;
    const envWebhookUrl = envSource['ROUTERSYNC_WEBHOOK_URL'];
    const configWebhookUrl =
      config.webhook && config.webhook.enabled !== false ? config.webhook.url : undefined;
    const resolvedWebhookUrl =
      options.webhookUrl !== undefined && options.webhookUrl.trim() !== ''
        ? options.webhookUrl
        : envWebhookUrl !== undefined && envWebhookUrl.trim() !== ''
          ? envWebhookUrl
          : configWebhookUrl;
    const resolvedWebhookTimeoutMs = options.webhookTimeoutMs ?? config.webhook?.timeoutMs;
    const changedProviderNames = providerSummaries
      .filter((p) => p.changed)
      .map((p) => p.prefix);
    const webhookAlerts: ActionableWebhookAlert[] = [
      ...autoSafeWebhookAlerts,
      ...newlyAddedInboxItems
        .filter((item) => item.label !== 'AUTO-SAFE-APPLIED' && item.label !== 'AUTO-ROLLBACK')
        .map((item) => ({
          kind: 'inbox_item' as const,
          providerOrRouter: item.provider ?? 'unknown',
          code: item.label ?? item.action ?? item.type,
          message: `${item.title}: ${item.body}`,
        })),
    ];

    const webhookDelivery = await sendActionableWebhook({
      url: resolvedWebhookUrl,
      source: 'cli.tick',
      timestamp: nowIso,
      inboxAdded,
      changedProviders: changedProviderNames,
      alerts: webhookAlerts,
      timeoutMs: resolvedWebhookTimeoutMs,
      fetchImpl: options.fetchFn,
    });

    const tickWallDurationMs = Math.max(
      0,
      Math.round(Number(process.hrtime.bigint() - tickHrStart) / 1_000_000)
    );
    const tickClockEndMs = readPhaseClock();
    const tickDurationMs = hasInjectedClock
      ? Math.max(0, tickClockEndMs - nowMs)
      : tickWallDurationMs;
    const tickEndedAtIso = new Date(nowMs + tickDurationMs).toISOString();
    const memUsage = process.memoryUsage();
    const cpuDelta = process.cpuUsage(tickCpuStart);
    const tickResources: TickFieldResources = {
      rssBytes: memUsage.rss,
      heapUsedBytes: memUsage.heapUsed,
      cpuUserMs: Math.round((cpuDelta.user / 1000) * 100) / 100,
      cpuSystemMs: Math.round((cpuDelta.system / 1000) * 100) / 100,
    };
    const fieldTelemetry: TickFieldTelemetry = {
      startedAt: nowIso,
      endedAt: tickEndedAtIso,
      durationMs: tickDurationMs,
      resources: tickResources,
      providers: fieldProviderTelemetry,
      combos: allCombos.map((c) => ({ router: c.router, name: c.name, models: [...c.models] })),
      blockedRemovals,
      registryMissing: isPublicRegistryMissing(),
    };

    const summary: TickRunSummary = {
      timestamp: nowIso,
      startedAt: nowIso,
      endedAt: tickEndedAtIso,
      durationMs: tickDurationMs,
      resources: tickResources,
      detectionHistoryError: catalogState.detectionHistoryError,
      mode: requestedMode,
      effectiveMode,
      requests: totalRequests,
      paidRequests: 0,
      tokens: 0,
      llmCalls: 0,
      changedProviders,
      unchangedProviders,
      backoffSkipped,
      inboxAdded,
      researchQueueCount,
      detectionLatency,
      providers: providerSummaries,
      shrinkBlockReasons: Object.fromEntries(shrinkBlockReasons),
      absentNotInCombo: Object.fromEntries(absentNotInCombo),
      webhookDelivery,
      ...(directWriteDrift.baselinePresent ? { directWriteDrift } : {}),
    };

    const netSnap = strictAccounting.snapshot();
    appendTickCostEntry(sDir, {
      timestamp: nowIso,
      nowMs,
      mode: requestedMode,
      totalHttpRequests: netSnap.totalHttpRequests,
      domainRequests: netSnap.domainRequests,
    });

    atomicWriteFileSync(statusPath, JSON.stringify(summary, null, 2));

    const latencyLogToken =
      detectionLatency.maxMs !== null ? String(detectionLatency.maxMs) : 'na';
    const directDriftLogPart =
      directWriteDrift.findings.length > 0
        ? ` direct_write_drift=${JSON.stringify(
            directWriteDrift.findings.map((f) => `${f.code}:${f.router}/${f.comboName}`)
          )}`
        : '';
    const logLine = `${nowIso} mode=${effectiveMode} requests=${totalRequests} changed=${changedProviders} unchanged=${unchangedProviders} backoff=${backoffSkipped} inbox_added=${inboxAdded} paid-requests=0 tokens=0 llm-calls=0 shrink_blocks=${JSON.stringify(Object.fromEntries(shrinkBlockReasons))} research_queue=${researchQueueCount} detection_latency_ms=${latencyLogToken}${directDriftLogPart} field_telemetry=${JSON.stringify(fieldTelemetry)}\n`;
    rotateTickLogIfNeeded(tickLogPath);
    const recoveryLog = recovered.map(target => `[APPLY-INTERRUPTED-RECOVERED] ${nowIso} ${JSON.stringify(target)}\n`).join('');
    fs.appendFileSync(tickLogPath, recoveryLog + logLine, 'utf8');

    if (options.json) {
      console.log(JSON.stringify(summary, null, 2));
    } else {
      const scannedCount = providerSummaries.filter(
        (p) => p.label !== 'SKIPPED' && p.label !== 'BACKOFF'
      ).length;
      const skippedCount = providerSummaries.filter((p) => p.label === 'SKIPPED').length;
      console.log(
        `TICK-SUMMARY mode=${effectiveMode} scanned=${scannedCount} skipped=${skippedCount} changed=${changedProviders} unchanged=${unchangedProviders} backoff=${backoffSkipped} inbox_added=${inboxAdded}`
      );
      for (const p of providerSummaries) {
        if (p.label === 'SKIPPED') {
          console.log(
            `  PROVIDER prefix=${p.prefix} label=${p.label} status=0 models=${p.models} changed=no reason=${p.skipReason ?? 'SKIPPED'}`
          );
          continue;
        }
        const reasonPart = p.skipReason ? ` reason=${p.skipReason}` : '';
        const backoffPart = p.backoffSec > 0 ? ` backoff=${p.backoffSec}s` : '';
        console.log(
          `  PROVIDER prefix=${p.prefix} label=${p.label} status=${p.status} models=${p.models} changed=${p.changed ? 'yes' : 'no'}${reasonPart} added=${p.added.length} grace=${p.graceAbsent.length} dead=${p.deadConfirmed.length}${backoffPart}`
        );
      }
      console.log(
        `TICK requests=${totalRequests} paid-requests=0 tokens=0 llm-calls=0`
      );
      if (options.toast && inboxAdded > 0) {
        console.log(
          `[routersync toast] ${inboxAdded} new proposal(s) added to inbox (mode=${effectiveMode}).`
        );
      }
    }

    return summary;
  } finally {
    releaseTickLock(sDir, process.pid);
  }
}
