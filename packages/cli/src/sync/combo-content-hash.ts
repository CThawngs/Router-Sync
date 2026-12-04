/**
 * packages/cli/src/sync/combo-content-hash.ts
 *
 * C75 §4.2 — Canonical Combo Content Hashing & Read-Only Direct-Write Drift Detection
 * (`ADR-C75-DIRECT-WRITE-CONTENT-HASH`).
 *
 * Guarantees:
 *  1. Pure, clock-independent SHA-256 content hash over `canonicalJsonStringify`:
 *     - Parses raw JSON string columns (`models` / `data`) before extracting steps
 *       so JSON whitespace formatting differences never cause false positives.
 *     - Strips `updatedAt`, `updated_at`, `createdAt`, and `created_at` recursively.
 *     - Strictly preserves step execution order (never sorts `models`).
 *  2. Strictly read-only `detectDirectWriteDrift`:
 *     - Zero `mkdir`, zero file creation, `openBetterSqlite3(..., { readOnly: true })`
 *       only when DB file already exists on disk (preserves AT-157).
 */

import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  canonicalJsonStringify,
  locateRouterDb,
  openBetterSqlite3,
  readApplyHistory,
} from '@routersync/core';

export type ComboRouterKind = '9router' | 'omniroute';

export interface ComboContentInput {
  router: ComboRouterKind;
  name: string;
  /** Ordered routing steps array, or raw JSON string/object from models/data column */
  models: readonly unknown[] | Record<string, unknown> | string;
  updatedAt?: unknown;
  updated_at?: unknown;
  createdAt?: unknown;
  created_at?: unknown;
}

export interface DirectWriteDriftItem {
  code: 'DIRECT_WRITE_DETECTED';
  router: ComboRouterKind;
  comboName: string;
  expectedHash: string;
  actualHash: string;
  updatedAtUnchanged: boolean;
  orderDiffCount: number;
}

export interface DirectWriteDriftReport {
  baselinePresent: boolean;
  drifted: boolean;
  findings: DirectWriteDriftItem[];
}

export interface ParsedLastAppliedBaseline {
  router: string;
  appliedAt?: string | undefined;
  routersDigest: string;
  comboSteps: Record<string, string[]>;
  comboContentHashes: Record<string, string>;
  comboUpdatedAt: Record<string, string | null | undefined>;
}

const TIMESTAMP_KEYS = new Set(['updatedAt', 'updated_at', 'createdAt', 'created_at']);
const HEX_64_RE = /^[0-9a-f]{64}$/i;

/**
 * Recursively strip timestamp fields (`updatedAt`, `updated_at`, `createdAt`, `created_at`)
 * at every object level while preserving array element order.
 */
export function stripTimestampFields(value: unknown): unknown {
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => stripTimestampFields(item));
  }
  const rec = value as Record<string, unknown>;
  const cleaned: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(rec)) {
    if (TIMESTAMP_KEYS.has(k)) continue;
    cleaned[k] = stripTimestampFields(v);
  }
  return cleaned;
}

/**
 * Parse raw `models` (9Router) or `data` (OmniRoute) JSON/array/object and extract
 * ordered routing step identifiers without sorting.
 */
export function extractOrderedComboSteps(
  rawModels: readonly unknown[] | Record<string, unknown> | string
): string[] {
  let parsed: unknown = rawModels;
  if (typeof rawModels === 'string') {
    const trimmed = rawModels.trim();
    if (!trimmed) return [];
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return [trimmed];
    }
  }

  const stripped = stripTimestampFields(parsed);
  let rawList: readonly unknown[] = [];
  if (Array.isArray(stripped)) {
    rawList = stripped;
  } else if (stripped && typeof stripped === 'object') {
    const rec = stripped as Record<string, unknown>;
    if (Array.isArray(rec['models'])) {
      rawList = rec['models'];
    }
  }

  const steps: string[] = [];
  for (const item of rawList) {
    if (typeof item === 'string') {
      const s = item.trim();
      if (s.length > 0) steps.push(s);
    } else if (item && typeof item === 'object') {
      const rec = item as Record<string, unknown>;
      const model = typeof rec['model'] === 'string' ? rec['model'].trim() : '';
      const provider =
        typeof rec['providerId'] === 'string'
          ? rec['providerId'].trim()
          : typeof rec['provider'] === 'string'
            ? rec['provider'].trim()
            : '';
      if (model.length > 0) {
        if (provider.length > 0 && !model.includes('/')) {
          steps.push(`${provider}/${model}`);
        } else {
          steps.push(model);
        }
      } else {
        steps.push(canonicalJsonStringify(rec));
      }
    }
  }
  return steps;
}

/**
 * Compute deterministic 64-char lowercase SHA-256 hex digest of a combo's ordered steps.
 */
export function computeComboContentHash(combo: ComboContentInput): string {
  const strippedCombo = stripTimestampFields(combo) as ComboContentInput;
  const normalizedSteps = extractOrderedComboSteps(strippedCombo.models);
  const canonicalPayload = canonicalJsonStringify({
    models: normalizedSteps,
    name: String(strippedCombo.name ?? '').trim(),
    router: strippedCombo.router,
  });
  return createHash('sha256').update(canonicalPayload, 'utf8').digest('hex').toLowerCase();
}

/**
 * Compute aggregate 64-char lowercase SHA-256 hex digest across all router combos,
 * sorted by `<router>/<comboName>` so SQLite row return order does not affect the digest.
 */
export function computeRouterCombosDigest(combos: readonly ComboContentInput[]): string {
  const entries = combos
    .map((c) => {
      const trimmedName = String(c.name ?? '').trim();
      return {
        key: `${c.router}/${trimmedName}`,
        contentHash: computeComboContentHash(c),
      };
    })
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));

  return createHash('sha256')
    .update(canonicalJsonStringify(entries), 'utf8')
    .digest('hex')
    .toLowerCase();
}

export function countPositionalStepDiffs(
  expectedSteps: readonly string[],
  actualSteps: readonly string[]
): number {
  const maxLen = Math.max(expectedSteps.length, actualSteps.length);
  let diffCount = 0;
  for (let i = 0; i < maxLen; i += 1) {
    if (expectedSteps[i] !== actualSteps[i]) {
      diffCount += 1;
    }
  }
  return diffCount;
}

/**
 * Pure path resolver for `<SYNC_STATE_DIR>` — strictly zero `mkdirSync` (AT-157 safe).
 */
export function resolveSyncStateDirReadOnly(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform
): string {
  const override = env['ROUTERSYNC_SYNC_STATE_DIR'];
  if (override && override.trim().length > 0) {
    return path.resolve(override.trim());
  }
  let base: string;
  if (platform === 'win32') {
    base = env['LOCALAPPDATA'] ?? path.join(env['USERPROFILE'] ?? os.homedir(), 'AppData', 'Local');
  } else {
    base = env['XDG_STATE_HOME'] ?? path.join(env['HOME'] ?? os.homedir(), '.local', 'state');
  }
  return path.join(base, 'routersync');
}

/**
 * Read-only baseline loader supporting both v2 (`comboContentHashes` present) and
 * legacy `last-applied.json` files (`combos` map only) without modifying disk files.
 */
export function readLastAppliedBaselineReadOnly(
  syncStateDir: string = resolveSyncStateDirReadOnly()
): ParsedLastAppliedBaseline | null {
  const filePath = path.join(syncStateDir, 'last-applied.json');
  try {
    if (!fs.existsSync(filePath)) return null;
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8')) as Record<string, unknown>;
    if (!raw || typeof raw !== 'object' || !raw['combos'] || typeof raw['combos'] !== 'object') {
      return null;
    }

    const routerScope = typeof raw['router'] === 'string' ? raw['router'].trim() : 'all';
    const rawCombos = raw['combos'] as Record<string, unknown>;
    const rawHashes =
      raw['comboContentHashes'] && typeof raw['comboContentHashes'] === 'object'
        ? (raw['comboContentHashes'] as Record<string, unknown>)
        : undefined;
    const rawUpdatedAt =
      raw['comboUpdatedAt'] && typeof raw['comboUpdatedAt'] === 'object'
        ? (raw['comboUpdatedAt'] as Record<string, unknown>)
        : undefined;

    const comboSteps: Record<string, string[]> = {};
    const comboContentHashes: Record<string, string> = {};
    const comboUpdatedAt: Record<string, string | null | undefined> = {};
    const digestInputs: ComboContentInput[] = [];

    for (const [rawKey, rawVal] of Object.entries(rawCombos)) {
      if (typeof rawVal !== 'string' && !Array.isArray(rawVal)) continue;
      let router: ComboRouterKind | null = null;
      let comboName = '';
      const slashIdx = rawKey.indexOf('/');
      if (slashIdx > 0) {
        const prefix = rawKey.slice(0, slashIdx).trim().toLowerCase();
        if (prefix === '9router' || prefix === 'omniroute') {
          router = prefix;
          comboName = rawKey.slice(slashIdx + 1).trim();
        }
      } else if (routerScope === '9router' || routerScope === 'omniroute') {
        router = routerScope;
        comboName = rawKey.trim();
      }
      if (!router || !comboName) continue;

      const normKey = `${router}/${comboName}`;
      const steps = extractOrderedComboSteps(rawVal as string | readonly unknown[]);
      comboSteps[normKey] = steps;

      const storedHashCandidate = rawHashes?.[normKey] ?? rawHashes?.[rawKey];
      const expectedHash =
        typeof storedHashCandidate === 'string' && HEX_64_RE.test(storedHashCandidate.trim())
          ? storedHashCandidate.trim().toLowerCase()
          : computeComboContentHash({ router, name: comboName, models: steps });
      comboContentHashes[normKey] = expectedHash;

      if (rawUpdatedAt) {
        const hasNorm = Object.prototype.hasOwnProperty.call(rawUpdatedAt, normKey);
        const hasRaw = Object.prototype.hasOwnProperty.call(rawUpdatedAt, rawKey);
        if (hasNorm || hasRaw) {
          const tsVal = hasNorm ? rawUpdatedAt[normKey] : rawUpdatedAt[rawKey];
          comboUpdatedAt[normKey] = typeof tsVal === 'string' ? tsVal : null;
        }
      }

      digestInputs.push({ router, name: comboName, models: steps });
    }

    const storedDigest = raw['routersDigest'];
    const routersDigest =
      typeof storedDigest === 'string' && HEX_64_RE.test(storedDigest.trim())
        ? storedDigest.trim().toLowerCase()
        : computeRouterCombosDigest(digestInputs);

    return {
      router: routerScope,
      appliedAt: typeof raw['appliedAt'] === 'string' ? raw['appliedAt'] : undefined,
      routersDigest,
      comboSteps,
      comboContentHashes,
      comboUpdatedAt,
    };
  } catch {
    return null;
  }
}

interface LiveComboRowSnapshot {
  name: string;
  rawPayload: string;
  steps: string[];
  updatedAt: string | null;
  createdAt: string | null;
}

function readRouterComboSnapshotsReadOnly(
  router: ComboRouterKind,
  explicitDbPath?: string
): Map<string, LiveComboRowSnapshot> | null {
  let dbPath = explicitDbPath;
  if (!dbPath) {
    try {
      dbPath = locateRouterDb(router);
    } catch {
      return null;
    }
  }
  if (!dbPath || !fs.existsSync(dbPath)) {
    return null;
  }

  let db;
  try {
    db = openBetterSqlite3(dbPath, { readOnly: true, busyTimeoutMs: 5000 });
  } catch {
    return null;
  }

  try {
    const out = new Map<string, LiveComboRowSnapshot>();
    const tableCheck = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='combos'")
      .get();
    if (!tableCheck) return out;

    const cols = db.prepare('PRAGMA table_info(combos)').all() as Array<{ name?: string }>;
    const colNames = new Set(cols.map((c) => String(c.name ?? '')));

    if (router === '9router') {
      const selectCols = [
        'id',
        'name',
        'models',
        colNames.has('updatedAt') ? 'updatedAt' : 'NULL AS updatedAt',
        colNames.has('createdAt') ? 'createdAt' : 'NULL AS createdAt',
      ].join(', ');
      const rows = db.prepare(`SELECT ${selectCols} FROM combos`).all() as Array<
        Record<string, unknown>
      >;
      for (const row of rows) {
        const name = String(row['name'] ?? '').trim();
        if (!name) continue;
        const rawPayload = typeof row['models'] === 'string' ? row['models'] : '[]';
        out.set(name, {
          name,
          rawPayload,
          steps: extractOrderedComboSteps(rawPayload),
          updatedAt: typeof row['updatedAt'] === 'string' ? row['updatedAt'] : null,
          createdAt: typeof row['createdAt'] === 'string' ? row['createdAt'] : null,
        });
      }
    } else {
      const selectCols = [
        'id',
        'name',
        'data',
        colNames.has('updated_at') ? 'updated_at' : 'NULL AS updated_at',
        colNames.has('created_at') ? 'created_at' : 'NULL AS created_at',
      ].join(', ');
      const rows = db.prepare(`SELECT ${selectCols} FROM combos`).all() as Array<
        Record<string, unknown>
      >;
      for (const row of rows) {
        const name = String(row['name'] ?? '').trim();
        if (!name) continue;
        const rawPayload = typeof row['data'] === 'string' ? row['data'] : '{}';
        out.set(name, {
          name,
          rawPayload,
          steps: extractOrderedComboSteps(rawPayload),
          updatedAt: typeof row['updated_at'] === 'string' ? row['updated_at'] : null,
          createdAt: typeof row['created_at'] === 'string' ? row['created_at'] : null,
        });
      }
    }
    return out;
  } catch {
    return null;
  } finally {
    db.close();
  }
}

function readSyncLastTimestampReadOnly(syncStateDir: string): number | null {
  const filePath = path.join(syncStateDir, 'sync-last.json');
  try {
    if (!fs.existsSync(filePath)) return null;
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8')) as { at?: unknown };
    if (typeof raw?.at === 'string') {
      const ms = Date.parse(raw.at);
      return Number.isFinite(ms) ? ms : null;
    }
  } catch {
    // ignore
  }
  return null;
}

export interface DetectDirectWriteDriftOptions {
  syncStateDir?: string | undefined;
  controlStateDir?: string | undefined;
  dbPaths?: Partial<Record<ComboRouterKind, string>> | undefined;
  routers?: readonly ComboRouterKind[] | undefined;
}

/**
 * Strictly read-only comparison of live router `combos` rows against `last-applied.json`.
 * Never creates directories or files (AT-157 compliant).
 */
export function detectDirectWriteDrift(
  options: DetectDirectWriteDriftOptions = {}
): DirectWriteDriftReport {
  const sDir = options.syncStateDir ?? resolveSyncStateDirReadOnly();
  const baseline = readLastAppliedBaselineReadOnly(sDir);
  if (!baseline) {
    return { baselinePresent: false, drifted: false, findings: [] };
  }

  const targetRouters: readonly ComboRouterKind[] = options.routers ?? ['9router', 'omniroute'];
  const liveByRouter = new Map<ComboRouterKind, Map<string, LiveComboRowSnapshot>>();
  for (const router of targetRouters) {
    const snap = readRouterComboSnapshotsReadOnly(router, options.dbPaths?.[router]);
    if (snap) {
      liveByRouter.set(router, snap);
    }
  }

  const syncLastMs = readSyncLastTimestampReadOnly(sDir);
  const baselineAppliedMs = baseline.appliedAt ? Date.parse(baseline.appliedAt) : Number.NaN;
  let applyReceipts: Array<{ target: string; appliedAt: string; success: boolean }> = [];
  if (options.controlStateDir && fs.existsSync(options.controlStateDir)) {
    try {
      const hist = readApplyHistory(options.controlStateDir);
      if (hist.valid) {
        applyReceipts = hist.receipts;
      }
    } catch {
      applyReceipts = [];
    }
  }

  const findings: DirectWriteDriftItem[] = [];
  const sortedKeys = Object.keys(baseline.comboContentHashes).sort();

  for (const normKey of sortedKeys) {
    const slashIdx = normKey.indexOf('/');
    if (slashIdx <= 0) continue;
    const router = normKey.slice(0, slashIdx) as ComboRouterKind;
    const comboName = normKey.slice(slashIdx + 1);
    if (!targetRouters.includes(router)) continue;

    const routerMap = liveByRouter.get(router);
    if (!routerMap) continue;

    const liveCombo = routerMap.get(comboName);
    if (!liveCombo) continue;

    const expectedHash = baseline.comboContentHashes[normKey]!;
    const expectedSteps = baseline.comboSteps[normKey] ?? [];
    const actualHash = computeComboContentHash({
      router,
      name: comboName,
      models: liveCombo.rawPayload,
      updatedAt: liveCombo.updatedAt,
      createdAt: liveCombo.createdAt,
    });

    if (actualHash === expectedHash) {
      continue;
    }

    let updatedAtUnchanged = false;
    if (Object.prototype.hasOwnProperty.call(baseline.comboUpdatedAt, normKey)) {
      updatedAtUnchanged = (baseline.comboUpdatedAt[normKey] ?? null) === liveCombo.updatedAt;
    } else {
      const matchingReceipt = [...applyReceipts]
        .reverse()
        .find((r) => r.success && r.target === `router:${router}/${comboName}`);
      const receiptMs = matchingReceipt ? Date.parse(matchingReceipt.appliedAt) : Number.NaN;
      const refCandidates = [syncLastMs, baselineAppliedMs, receiptMs].filter(
        (v): v is number => typeof v === 'number' && Number.isFinite(v)
      );
      const actualUpdatedMs = liveCombo.updatedAt ? Date.parse(liveCombo.updatedAt) : Number.NaN;
      if (refCandidates.length > 0 && Number.isFinite(actualUpdatedMs)) {
        updatedAtUnchanged = actualUpdatedMs <= Math.max(...refCandidates);
      } else if (liveCombo.updatedAt === null) {
        updatedAtUnchanged = true;
      } else if (liveCombo.createdAt !== null) {
        updatedAtUnchanged = liveCombo.updatedAt === liveCombo.createdAt;
      }
    }

    findings.push({
      code: 'DIRECT_WRITE_DETECTED',
      router,
      comboName,
      expectedHash,
      actualHash,
      updatedAtUnchanged,
      orderDiffCount: countPositionalStepDiffs(expectedSteps, liveCombo.steps),
    });
  }

  return {
    baselinePresent: true,
    drifted: findings.length > 0,
    findings,
  };
}
