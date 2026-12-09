/**
 * packages/cli/src/sync/static-plan.ts
 *
 * Strict `schemaVersion: 1` static combo-removal plan validator, `planHash`
 * double-verifier (including optional `provenance` hash-lock), WAL-safe
 * `mode=ro` live SQLite pre-flight verifier, `R5` exact integer gate predicate,
 * and `EOL-410`, `NON-CHAT` & `LOW-CTX` separated summary formatters (`ADR-PR-A-APPLY-PLAN`).
 *
 * Guarantees:
 *  - Zero network calls, zero HTTP probes, zero pricing inference.
 *  - Opens live SQLite strictly via `openBetterSqlite3(dbPath, { readOnly: true, busyTimeoutMs: 5000 })`
 *    (`SQLITE_OPEN_READONLY` / `mode=ro` without `immutable=1`) and explicitly
 *    forbids `immutable=1` URIs so active `-wal` frames are always visible.
 *  - Queries ONLY the `combos` table (never `providerConnections` / `provider_connections`).
 */

import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import { z } from 'zod';
import {
  canonicalJsonStringify,
  locateRouterDb,
  openBetterSqlite3,
  sanitizeUntrustedString,
  type SqliteDriver,
} from '@routersync/core';
import { computeComboContentHash, extractOrderedComboSteps } from './combo-content-hash.js';
import { BIG_REMOVAL_COUNT, MIN_STEPS } from './plan.js';

export const STATIC_PLAN_REASONS = [
  'PU',
  'PAID',
  'ABS',
  'DUP',
  'EOL-410',
  'NON-CHAT',
  'LOW-CTX',
] as const;
export type StaticPlanReason = (typeof STATIC_PLAN_REASONS)[number];

export type StaticPlanErrorCode =
  | 'INVALID_PLAN_HASH'
  | 'PLAN_HASH_MISMATCH'
  | 'STATIC_PLAN_SCHEMA_INVALID'
  | 'EOL_410_EVIDENCE_INVALID'
  | 'NON_CHAT_EVIDENCE_INVALID'
  | 'LOW_CTX_EVIDENCE_INVALID'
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
    const cleanMsg = sanitizeUntrustedString(message, 2000);
    super(`${code}: ${cleanMsg}`);
    this.name = 'StaticPlanValidationError';
    this.code = code;
  }
}

const HEX_64_RE = /^[0-9a-f]{64}$/i;
const TEST_COMBO_RE = /^test-\d+$/i;
const ISO_DATE_ONLY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const ISO_DATETIME_RE =
  /^(\d{4})-(\d{2})-(\d{2})T([01]\d|2[0-3]):([0-5]\d):([0-5]\d)(?:\.\d{1,6})?(?:Z|[+-]([01]\d|2[0-3]):[0-5]\d)$/;

export function isValidIsoCalendarDateOrTimestamp(raw: string): boolean {
  const trimmed = raw.trim();
  const m = ISO_DATE_ONLY_RE.exec(trimmed) ?? ISO_DATETIME_RE.exec(trimmed);
  if (!m) return false;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const probe = new Date(Date.UTC(year, month - 1, day));
  if (
    probe.getUTCFullYear() !== year ||
    probe.getUTCMonth() !== month - 1 ||
    probe.getUTCDate() !== day
  ) {
    return false;
  }
  const ts = Date.parse(trimmed.length === 10 ? `${trimmed}T00:00:00Z` : trimmed);
  return !Number.isNaN(ts);
}

export const Eol410EvidenceSchema = z
  .object({
    httpStatus: z.literal(410),
    eolDate: z
      .string()
      .trim()
      .min(10)
      .refine(isValidIsoCalendarDateOrTimestamp, {
        message: 'eolDate must be a valid ISO-8601 calendar date (YYYY-MM-DD) or timestamp',
      }),
  })
  .strict();

export const NON_CHAT_MODALITIES = [
  'embedding',
  'rerank',
  'safety',
  'detector',
  'speech',
  'translation',
  'image',
  'video',
  'other-non-chat',
] as const;
export type NonChatModality = (typeof NON_CHAT_MODALITIES)[number];

export const NonChatEvidenceSchema = z
  .object({
    modality: z.enum(NON_CHAT_MODALITIES),
    source: z.string().trim().min(1).max(300),
    note: z.string().trim().min(1).max(500),
  })
  .strict();

export const LowCtxEvidenceSchema = z
  .object({
    contextLength: z.number().int().positive().max(127_999),
    source: z.string().trim().min(1).max(300),
  })
  .strict();

export const NonEolRemovalItemSchema = z
  .object({
    indexBefore: z.number().int().nonnegative(),
    modelId: z.string().trim().min(1),
    reason: z.enum(['PU', 'PAID', 'ABS', 'DUP']),
  })
  .strict();

export const Eol410RemovalItemSchema = z
  .object({
    indexBefore: z.number().int().nonnegative(),
    modelId: z.string().trim().min(1),
    reason: z.literal('EOL-410'),
    evidence: Eol410EvidenceSchema,
  })
  .strict();

export const NonChatRemovalItemSchema = z
  .object({
    indexBefore: z.number().int().nonnegative(),
    modelId: z.string().trim().min(1),
    reason: z.literal('NON-CHAT'),
    evidence: NonChatEvidenceSchema,
  })
  .strict();

export const LowCtxRemovalItemSchema = z
  .object({
    indexBefore: z.number().int().nonnegative(),
    modelId: z.string().trim().min(1),
    reason: z.literal('LOW-CTX'),
    evidence: LowCtxEvidenceSchema,
  })
  .strict();

export const StaticPlanRemovalItemSchema = z.discriminatedUnion('reason', [
  NonEolRemovalItemSchema,
  Eol410RemovalItemSchema,
  NonChatRemovalItemSchema,
  LowCtxRemovalItemSchema,
]);

export const StaticPlanComboSchema = z
  .object({
    router: z.enum(['9router', 'omniroute']),
    comboId: z.string().trim().min(1),
    comboName: z.string().trim().min(1),
    preComboSha256: z.string().regex(HEX_64_RE),
    postComboSha256: z.string().regex(HEX_64_RE),
    stepsBefore: z.array(z.string().trim().min(1)).min(2),
    stepsAfter: z.array(z.string().trim().min(1)),
    removals: z.array(StaticPlanRemovalItemSchema),
  })
  .strict();

export const StaticPlanProvenanceSchema = z
  .object({
    generatedAt: z
      .string()
      .trim()
      .min(10)
      .refine(isValidIsoCalendarDateOrTimestamp, {
        message: 'provenance.generatedAt must be a valid ISO-8601 calendar date or timestamp',
      }),
    generatorCommand: z.string().trim().min(1).max(500),
    expiryRule: z.literal('invalidate-on-any-preComboSha256-drift'),
    baselineRefs: z.array(z.string().trim().min(1).max(300)).max(20).optional(),
  })
  .strict();

export const StaticPlanFileSchema = z
  .object({
    schemaVersion: z.literal(1),
    planHash: z.string().regex(HEX_64_RE),
    provenance: StaticPlanProvenanceSchema.optional(),
    combos: z.array(StaticPlanComboSchema).min(1),
  })
  .strict();

export type Eol410Evidence = z.infer<typeof Eol410EvidenceSchema>;
export type NonChatEvidence = z.infer<typeof NonChatEvidenceSchema>;
export type LowCtxEvidence = z.infer<typeof LowCtxEvidenceSchema>;
export type StaticPlanProvenance = z.infer<typeof StaticPlanProvenanceSchema>;
export type StaticPlanRemovalItem = z.infer<typeof StaticPlanRemovalItemSchema>;
export type StaticPlanCombo = z.infer<typeof StaticPlanComboSchema>;
export type StaticPlanFile = z.infer<typeof StaticPlanFileSchema>;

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
  provenance?: StaticPlanProvenance | undefined;
  totalBefore: number;
  totalAfter: number;
  totalRemovals: number;
  requiresIntegerConfirmation: boolean;
  reasonCounts: Record<StaticPlanReason, number>;
  combos: ComboBreakdownSummary[];
}

function emptyReasonCounts(): Record<StaticPlanReason, number> {
  return {
    PU: 0,
    PAID: 0,
    ABS: 0,
    DUP: 0,
    'EOL-410': 0,
    'NON-CHAT': 0,
    'LOW-CTX': 0,
  };
}

export function computeStaticPlanHashFromBody(rawWithoutPlanHash: unknown): string {
  const canonicalPayload = canonicalJsonStringify(rawWithoutPlanHash);
  return createHash('sha256').update(canonicalPayload, 'utf8').digest('hex').toLowerCase();
}

function preInspectRawReasonEvidence(rawObj: Record<string, unknown>): void {
  const rawCombos = rawObj['combos'];
  if (!Array.isArray(rawCombos)) return;

  for (let cIdx = 0; cIdx < rawCombos.length; cIdx += 1) {
    const combo = rawCombos[cIdx];
    if (!combo || typeof combo !== 'object' || Array.isArray(combo)) continue;
    const removals = (combo as Record<string, unknown>)['removals'];
    if (!Array.isArray(removals)) continue;

    for (let rIdx = 0; rIdx < removals.length; rIdx += 1) {
      const item = removals[rIdx];
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const rec = item as Record<string, unknown>;
      if (rec['reason'] === 'EOL-410') {
        const evRes = Eol410RemovalItemSchema.safeParse(rec);
        if (!evRes.success) {
          throw new StaticPlanValidationError(
            'EOL_410_EVIDENCE_INVALID',
            `combos[${cIdx}].removals[${rIdx}] with reason "EOL-410" requires strict evidence { httpStatus: 410, eolDate: "<valid ISO-8601>" } (${evRes.error.issues.map((i) => i.message).join('; ')})`
          );
        }
      } else if (rec['reason'] === 'NON-CHAT') {
        const ncRes = NonChatRemovalItemSchema.safeParse(rec);
        if (!ncRes.success) {
          throw new StaticPlanValidationError(
            'NON_CHAT_EVIDENCE_INVALID',
            `combos[${cIdx}].removals[${rIdx}] with reason "NON-CHAT" requires strict evidence { modality, source, note } (${ncRes.error.issues.map((i) => i.message).join('; ')})`
          );
        }
      } else if (rec['reason'] === 'LOW-CTX') {
        const lcRes = LowCtxRemovalItemSchema.safeParse(rec);
        if (!lcRes.success) {
          throw new StaticPlanValidationError(
            'LOW_CTX_EVIDENCE_INVALID',
            `combos[${cIdx}].removals[${rIdx}] with reason "LOW-CTX" requires strict evidence { contextLength: 1..127999, source } (${lcRes.error.issues.map((i) => i.message).join('; ')})`
          );
        }
      }
    }
  }
}

export function validateAndVerifyStaticPlan(
  rawJsonText: string,
  expectedPlanHash: string
): ValidatedStaticPlan {
  if (typeof expectedPlanHash !== 'string' || !HEX_64_RE.test(expectedPlanHash.trim())) {
    throw new StaticPlanValidationError(
      'INVALID_PLAN_HASH',
      '--expected-plan-hash must be an exact 64-character hexadecimal SHA-256 digest.'
    );
  }
  const normalizedExpectedHash = expectedPlanHash.trim().toLowerCase();

  let rawParsed: unknown;
  try {
    rawParsed = JSON.parse(rawJsonText);
  } catch (err) {
    throw new StaticPlanValidationError(
      'STATIC_PLAN_SCHEMA_INVALID',
      `Malformed JSON in static plan file: ${err instanceof Error ? err.message : String(err)}`
    );
  }

  if (!rawParsed || typeof rawParsed !== 'object' || Array.isArray(rawParsed)) {
    throw new StaticPlanValidationError(
      'STATIC_PLAN_SCHEMA_INVALID',
      'Static plan root must be a JSON object.'
    );
  }

  const rawObj = rawParsed as Record<string, unknown>;
  preInspectRawReasonEvidence(rawObj);

  const parsedResult = StaticPlanFileSchema.safeParse(rawObj);
  if (!parsedResult.success) {
    throw new StaticPlanValidationError(
      'STATIC_PLAN_SCHEMA_INVALID',
      parsedResult.error.issues.map((i) => `${i.path.join('.') || '<root>'}: ${i.message}`).join('; ')
    );
  }
  const parsed = parsedResult.data;

  // Cross-combo per-ID EOL-410, NON-CHAT & LOW-CTX consistency check (C93 §2.2, C94 §3.2 & C95 §3.1)
  const eolEvidenceByModelId = new Map<string, { httpStatus: 410; eolDate: string }>();
  const nonChatEvidenceByModelId = new Map<
    string,
    { modality: NonChatModality; source: string; note: string }
  >();
  const lowCtxEvidenceByModelId = new Map<string, { contextLength: number; source: string }>();
  for (const combo of parsed.combos) {
    for (const item of combo.removals) {
      if (item.reason === 'EOL-410') {
        if (lowCtxEvidenceByModelId.has(item.modelId)) {
          throw new StaticPlanValidationError(
            'LOW_CTX_EVIDENCE_INVALID',
            `Conflicting LOW-CTX and EOL-410 reasons across combos for model "${item.modelId}".`
          );
        }
        if (nonChatEvidenceByModelId.has(item.modelId)) {
          throw new StaticPlanValidationError(
            'NON_CHAT_EVIDENCE_INVALID',
            `Conflicting EOL-410 and NON-CHAT reasons across combos for model "${item.modelId}".`
          );
        }
        const normalizedDate = item.evidence.eolDate.trim();
        const prev = eolEvidenceByModelId.get(item.modelId);
        if (prev && (prev.httpStatus !== item.evidence.httpStatus || prev.eolDate !== normalizedDate)) {
          throw new StaticPlanValidationError(
            'EOL_410_EVIDENCE_INVALID',
            `Inconsistent EOL-410 eolDate across combos for model "${item.modelId}" ("${prev.eolDate}" vs "${normalizedDate}").`
          );
        }
        eolEvidenceByModelId.set(item.modelId, {
          httpStatus: 410,
          eolDate: normalizedDate,
        });
      } else if (item.reason === 'NON-CHAT') {
        if (lowCtxEvidenceByModelId.has(item.modelId)) {
          throw new StaticPlanValidationError(
            'LOW_CTX_EVIDENCE_INVALID',
            `Conflicting LOW-CTX and NON-CHAT reasons across combos for model "${item.modelId}".`
          );
        }
        if (eolEvidenceByModelId.has(item.modelId)) {
          throw new StaticPlanValidationError(
            'NON_CHAT_EVIDENCE_INVALID',
            `Conflicting EOL-410 and NON-CHAT reasons across combos for model "${item.modelId}".`
          );
        }
        const normalizedEv = {
          modality: item.evidence.modality,
          source: item.evidence.source.trim(),
          note: item.evidence.note.trim(),
        };
        const prevNc = nonChatEvidenceByModelId.get(item.modelId);
        if (
          prevNc &&
          (prevNc.modality !== normalizedEv.modality ||
            prevNc.source !== normalizedEv.source ||
            prevNc.note !== normalizedEv.note)
        ) {
          throw new StaticPlanValidationError(
            'NON_CHAT_EVIDENCE_INVALID',
            `Inconsistent NON-CHAT evidence across combos for model "${item.modelId}".`
          );
        }
        nonChatEvidenceByModelId.set(item.modelId, normalizedEv);
      } else if (item.reason === 'LOW-CTX') {
        if (eolEvidenceByModelId.has(item.modelId) || nonChatEvidenceByModelId.has(item.modelId)) {
          throw new StaticPlanValidationError(
            'LOW_CTX_EVIDENCE_INVALID',
            `Conflicting LOW-CTX and EOL-410/NON-CHAT reasons across combos for model "${item.modelId}".`
          );
        }
        const normalizedLc = {
          contextLength: item.evidence.contextLength,
          source: item.evidence.source.trim(),
        };
        const prevLc = lowCtxEvidenceByModelId.get(item.modelId);
        if (
          prevLc &&
          (prevLc.contextLength !== normalizedLc.contextLength ||
            prevLc.source !== normalizedLc.source)
        ) {
          throw new StaticPlanValidationError(
            'LOW_CTX_EVIDENCE_INVALID',
            `Inconsistent LOW-CTX evidence across combos for model "${item.modelId}" (contextLength ${prevLc.contextLength} vs ${normalizedLc.contextLength}, source "${prevLc.source}" vs "${normalizedLc.source}").`
          );
        }
        lowCtxEvidenceByModelId.set(item.modelId, normalizedLc);
      }
    }
  }

  // Recompute planHash directly from raw parsed JSON body (before any Zod transform)
  const rawWithoutPlanHash: Record<string, unknown> = { ...rawObj };
  delete rawWithoutPlanHash['planHash'];
  const recomputedHash = computeStaticPlanHashFromBody(rawWithoutPlanHash);

  if (
    parsed.planHash.toLowerCase() !== recomputedHash ||
    normalizedExpectedHash !== recomputedHash
  ) {
    throw new StaticPlanValidationError(
      'PLAN_HASH_MISMATCH',
      `planHash mismatch (recomputed=${recomputedHash}, file=${parsed.planHash.toLowerCase()}, expected=${normalizedExpectedHash}).`
    );
  }

  const seenComboIds = new Set<string>();
  const seenComboNames = new Set<string>();
  const globalReasonCounts = emptyReasonCounts();
  const comboSummaries: ComboBreakdownSummary[] = [];
  let totalBefore = 0;
  let totalAfter = 0;
  let totalRemovals = 0;

  for (const combo of parsed.combos) {
    if (TEST_COMBO_RE.test(combo.comboName)) {
      throw new StaticPlanValidationError(
        'EXCLUDED_TEST_COMBO',
        `Excluded test combo "${combo.router}/${combo.comboName}" is forbidden in apply-plan.`
      );
    }

    const idKey = `${combo.router}:${combo.comboId}`;
    const nameKey = `${combo.router}:${combo.comboName}`;
    if (seenComboIds.has(idKey) || seenComboNames.has(nameKey)) {
      throw new StaticPlanValidationError(
        'STATIC_PLAN_SCHEMA_INVALID',
        `Duplicate combo entry in static plan for "${combo.router}/${combo.comboName}".`
      );
    }
    seenComboIds.add(idKey);
    seenComboNames.add(nameKey);

    if (combo.stepsAfter.length < MIN_STEPS) {
      throw new StaticPlanValidationError(
        'MIN_STEPS_VIOLATION',
        `Combo "${combo.router}/${combo.comboName}" would shrink to ${combo.stepsAfter.length} step(s), violating MIN_STEPS=${MIN_STEPS}.`
      );
    }

    const comboReasons = emptyReasonCounts();
    const removedIdxSet = new Set<number>();
    let prevIndex = -1;
    for (const item of combo.removals) {
      if (item.indexBefore <= prevIndex) {
        throw new StaticPlanValidationError(
          'STATIC_PLAN_SCHEMA_INVALID',
          `Combo "${combo.router}/${combo.comboName}" removals must have strictly ascending indexBefore (saw ${item.indexBefore} after ${prevIndex}).`
        );
      }
      if (item.indexBefore < 0 || item.indexBefore >= combo.stepsBefore.length) {
        throw new StaticPlanValidationError(
          'MISSING_TARGET_STEP',
          `Combo "${combo.router}/${combo.comboName}" removal indexBefore=${item.indexBefore} out of range (stepsBefore.length=${combo.stepsBefore.length}).`
        );
      }
      if (combo.stepsBefore[item.indexBefore] !== item.modelId) {
        throw new StaticPlanValidationError(
          'STEP_MISMATCH_AT_INDEX',
          `Combo "${combo.router}/${combo.comboName}" stepsBefore[${item.indexBefore}]="${combo.stepsBefore[item.indexBefore]}" does not match removal modelId="${item.modelId}".`
        );
      }
      prevIndex = item.indexBefore;
      removedIdxSet.add(item.indexBefore);
      comboReasons[item.reason] += 1;
      globalReasonCounts[item.reason] += 1;
    }

    const projectedAfter = combo.stepsBefore.filter((_, idx) => !removedIdxSet.has(idx));
    if (
      projectedAfter.length !== combo.stepsAfter.length ||
      projectedAfter.some((step, idx) => step !== combo.stepsAfter[idx])
    ) {
      throw new StaticPlanValidationError(
        'STATIC_PLAN_SCHEMA_INVALID',
        `Combo "${combo.router}/${combo.comboName}" stepsAfter does not equal positional projection of stepsBefore minus removals.`
      );
    }

    const computedPreHash = computeComboContentHash({
      router: combo.router,
      name: combo.comboName,
      models: combo.stepsBefore,
    });
    if (computedPreHash !== combo.preComboSha256.toLowerCase()) {
      throw new StaticPlanValidationError(
        'STATIC_PLAN_SCHEMA_INVALID',
        `Combo "${combo.router}/${combo.comboName}" preComboSha256 mismatch (expected=${combo.preComboSha256.toLowerCase()}, computed=${computedPreHash}).`
      );
    }

    const computedPostHash = computeComboContentHash({
      router: combo.router,
      name: combo.comboName,
      models: combo.stepsAfter,
    });
    if (computedPostHash !== combo.postComboSha256.toLowerCase()) {
      throw new StaticPlanValidationError(
        'STATIC_PLAN_SCHEMA_INVALID',
        `Combo "${combo.router}/${combo.comboName}" postComboSha256 mismatch (expected=${combo.postComboSha256.toLowerCase()}, computed=${computedPostHash}).`
      );
    }

    const shrinkPct =
      combo.stepsBefore.length > 0
        ? Math.round((combo.removals.length / combo.stepsBefore.length) * 10_000) / 100
        : 0;

    totalBefore += combo.stepsBefore.length;
    totalAfter += combo.stepsAfter.length;
    totalRemovals += combo.removals.length;

    comboSummaries.push({
      router: combo.router,
      comboId: sanitizeUntrustedString(combo.comboId, 200),
      comboName: sanitizeUntrustedString(combo.comboName, 200),
      stepsBeforeCount: combo.stepsBefore.length,
      stepsAfterCount: combo.stepsAfter.length,
      removedCount: combo.removals.length,
      shrinkPct,
      reasonCounts: comboReasons,
    });
  }

  return {
    ...parsed,
    planHash: recomputedHash,
    totalBefore,
    totalAfter,
    totalRemovals,
    reasonCounts: globalReasonCounts,
    comboSummaries,
  };
}

/**
 * Opens a live SQLite database in WAL-safe `mode=ro` (`SQLITE_OPEN_READONLY`
 * without `immutable=1`, `PRAGMA busy_timeout = 5000`, `PRAGMA query_only = ON`).
 * Rejects any URI carrying `immutable=1` (`C93 §2.1`).
 */
export function openWalSafeReadOnlySqlite(dbPath: string): SqliteDriver {
  const trimmed = typeof dbPath === 'string' ? dbPath.trim() : '';
  if (/^file:/i.test(trimmed) || /[?&]immutable\s*=\s*1\b/i.test(trimmed)) {
    throw new StaticPlanValidationError(
      'IMMUTABLE_URI_FORBIDDEN',
      'Static-plan WAL reads forbid SQLite URI immutable=1; pass a plain filesystem path opened with mode=ro (SQLITE_OPEN_READONLY).'
    );
  }
  return openBetterSqlite3(trimmed, { readOnly: true, busyTimeoutMs: 5000 });
}

/**
 * Global pre-flight across ALL routers referenced in `plan.combos` before any
 * human prompt, token issuance, backup, or write (`T2c`, `T3a/b`, `T3d-1`).
 * Queries ONLY the `combos` table.
 */
export function verifyStaticPlanAgainstLiveDbs(
  plan: ValidatedStaticPlan,
  explicitDbPaths?: Partial<Record<'9router' | 'omniroute', string>> | undefined
): Record<'9router' | 'omniroute', string> {
  const routersInPlan = [...new Set(plan.combos.map((c) => c.router))];
  const resolvedPaths = {} as Record<'9router' | 'omniroute', string>;

  for (const router of routersInPlan) {
    const dbPath = explicitDbPaths?.[router] ?? locateRouterDb(router);
    if (!dbPath || !fs.existsSync(dbPath)) {
      throw new StaticPlanValidationError(
        'COMBO_ID_MISMATCH',
        `Live SQLite database for router "${router}" not found.`
      );
    }
    resolvedPaths[router] = dbPath;
  }

  for (const router of routersInPlan) {
    const dbPath = resolvedPaths[router]!;
    const db = openWalSafeReadOnlySqlite(dbPath);
    try {
      const targetCombos = plan.combos.filter((c) => c.router === router);
      for (const combo of targetCombos) {
        const sql =
          router === '9router'
            ? 'SELECT id, name, models AS rawPayload FROM combos WHERE name = ?'
            : 'SELECT id, name, data AS rawPayload FROM combos WHERE name = ?';
        const row = db.prepare(sql).get(combo.comboName) as Record<string, unknown> | undefined;
        if (!row || String(row['id'] ?? '') !== combo.comboId) {
          throw new StaticPlanValidationError(
            'COMBO_ID_MISMATCH',
            `router=${router} combo=${combo.comboName} expectedId=${combo.comboId} actualId=${row ? String(row['id'] ?? '') : '<missing>'}`
          );
        }

        const rawColumn = String(row['rawPayload'] ?? (router === '9router' ? '[]' : '{}'));
        const liveSteps = extractOrderedComboSteps(rawColumn);

        for (const rem of combo.removals) {
          if (rem.indexBefore >= liveSteps.length) {
            throw new StaticPlanValidationError(
              'MISSING_TARGET_STEP',
              `router=${router} combo=${combo.comboName} indexBefore=${rem.indexBefore} missing (liveLength=${liveSteps.length}) model=${rem.modelId}`
            );
          }
          if (liveSteps[rem.indexBefore] !== rem.modelId) {
            throw new StaticPlanValidationError(
              'STEP_MISMATCH_AT_INDEX',
              `router=${router} combo=${combo.comboName} indexBefore=${rem.indexBefore} expected=${rem.modelId} actual=${liveSteps[rem.indexBefore]}`
            );
          }
        }

        const liveHash = computeComboContentHash({
          router,
          name: combo.comboName,
          models: rawColumn,
        });
        if (liveHash !== combo.preComboSha256.toLowerCase()) {
          throw new StaticPlanValidationError(
            'COMBO_CONTENT_DRIFT',
            `router=${router} combo=${combo.comboName} expected=${combo.preComboSha256.toLowerCase()} actual=${liveHash}`
          );
        }
      }
    } finally {
      db.close();
    }
  }

  return resolvedPaths;
}

/**
 * R5 integer confirmation predicate (`C93 §2.4`):
 * True iff `totalRemovals > 60` OR any combo removes strictly more than 25% of
 * its steps (`removals.length * 4 > stepsBefore.length`).
 */
export function requiresBigRemovalIntegerConfirmation(plan: ValidatedStaticPlan): boolean {
  if (plan.totalRemovals > BIG_REMOVAL_COUNT) {
    return true;
  }
  return plan.combos.some(
    (c) => c.removals.length > 0 && c.removals.length * 4 > c.stepsBefore.length
  );
}

export function formatStaticPlanPreviewTables(plan: ValidatedStaticPlan): string {
  const rc = plan.reasonCounts;
  const lines: string[] = [
    `APPLY-PLAN-SUMMARY planHash=${plan.planHash} combos=${plan.combos.length} steps=${plan.totalBefore}->${plan.totalAfter} totalRemovals=${plan.totalRemovals}`,
  ];
  if (plan.provenance) {
    lines.push(
      `Plan Provenance: generatedAt=${plan.provenance.generatedAt} expiryRule=${plan.provenance.expiryRule} generatorCommand=${plan.provenance.generatorCommand}`
    );
  }
  lines.push(
    'Reason Breakdown (EOL-410, NON-CHAT & LOW-CTX separated):',
    '  PU | PAID | ABS | DUP | EOL-410 | NON-CHAT | LOW-CTX | TOTAL',
    `  ${rc.PU} | ${rc.PAID} | ${rc.ABS} | ${rc.DUP} | ${rc['EOL-410']} | ${rc['NON-CHAT']} | ${rc['LOW-CTX']} | ${plan.totalRemovals}`,
    'Per-Combo Breakdown:',
    '  router/comboName | before -> after | removed | shrinkPct (%) | PU | PAID | ABS | DUP | EOL-410 | NON-CHAT | LOW-CTX'
  );

  for (const cs of plan.comboSummaries) {
    const crc = cs.reasonCounts;
    lines.push(
      `  ${cs.router}/${cs.comboName} | ${cs.stepsBeforeCount} -> ${cs.stepsAfterCount} | -${cs.removedCount} | ${cs.shrinkPct.toFixed(2)}% | ${crc.PU} | ${crc.PAID} | ${crc.ABS} | ${crc.DUP} | ${crc['EOL-410']} | ${crc['NON-CHAT']} | ${crc['LOW-CTX']}`
    );
  }

  return lines.map((l) => sanitizeUntrustedString(l, 4096)).join('\n');
}

export function buildStaticPlanPreviewJson(
  plan: ValidatedStaticPlan,
  mode: 'preview' | 'apply' = 'preview'
): StaticPlanPreviewJson {
  return {
    mode,
    planHash: sanitizeUntrustedString(plan.planHash, 128),
    ...(plan.provenance
      ? {
          provenance: {
            generatedAt: sanitizeUntrustedString(plan.provenance.generatedAt, 128),
            generatorCommand: sanitizeUntrustedString(plan.provenance.generatorCommand, 500),
            expiryRule: plan.provenance.expiryRule,
            ...(plan.provenance.baselineRefs
              ? {
                  baselineRefs: plan.provenance.baselineRefs.map((r) =>
                    sanitizeUntrustedString(r, 300)
                  ),
                }
              : {}),
          },
        }
      : {}),
    totalBefore: plan.totalBefore,
    totalAfter: plan.totalAfter,
    totalRemovals: plan.totalRemovals,
    requiresIntegerConfirmation: requiresBigRemovalIntegerConfirmation(plan),
    reasonCounts: {
      PU: plan.reasonCounts.PU,
      PAID: plan.reasonCounts.PAID,
      ABS: plan.reasonCounts.ABS,
      DUP: plan.reasonCounts.DUP,
      'EOL-410': plan.reasonCounts['EOL-410'],
      'NON-CHAT': plan.reasonCounts['NON-CHAT'],
      'LOW-CTX': plan.reasonCounts['LOW-CTX'],
    },
    combos: plan.comboSummaries.map((c) => ({
      router: c.router,
      comboId: sanitizeUntrustedString(c.comboId, 200),
      comboName: sanitizeUntrustedString(c.comboName, 200),
      stepsBeforeCount: c.stepsBeforeCount,
      stepsAfterCount: c.stepsAfterCount,
      removedCount: c.removedCount,
      shrinkPct: c.shrinkPct,
      reasonCounts: {
        PU: c.reasonCounts.PU,
        PAID: c.reasonCounts.PAID,
        ABS: c.reasonCounts.ABS,
        DUP: c.reasonCounts.DUP,
        'EOL-410': c.reasonCounts['EOL-410'],
        'NON-CHAT': c.reasonCounts['NON-CHAT'],
        'LOW-CTX': c.reasonCounts['LOW-CTX'],
      },
    })),
  };
}
