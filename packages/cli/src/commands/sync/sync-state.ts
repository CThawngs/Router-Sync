/**
 * packages/cli/src/commands/sync/sync-state.ts
 *
 * Persistent state for `routersync sync | undo`: last-sync record, canonical
 * last-applied combo baseline (C75 §4.2), and the pending plan shown to the
 * owner before `--apply`. Lives in the platform state directory:
 *   Windows  : %LOCALAPPDATA%\routersync\
 *   macOS    : $XDG_STATE_HOME/routersync  (or ~/.local/state/routersync)
 *   Linux    : $XDG_STATE_HOME/routersync  (or ~/.local/state/routersync)
 * Override   : ROUTERSYNC_SYNC_STATE_DIR
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import * as readline from 'node:readline';
import { atomicWriteFileSync } from '@routersync/core';
import {
  computeComboContentHash,
  computeRouterCombosDigest,
  extractOrderedComboSteps,
  readLastAppliedBaselineReadOnly,
  resolveSyncStateDirReadOnly,
  type ComboContentInput,
  type ComboRouterKind,
  type ParsedLastAppliedBaseline,
} from '../../sync/combo-content-hash.js';
import type { SyncPlan } from '../../sync/plan.js';
import { readCombosWithMetadata, type RouterName } from '../../sync/write.js';

export interface LastSyncRecord {
  at: string;
  planHash: string;
  routers: Record<string, { backup: string; changed: string[]; dbPath?: string }>;
}

export interface LastAppliedRecord {
  version?: 2 | undefined;
  router: string;
  appliedAt?: string | undefined;
  routersDigest?: string | undefined;
  /** Backward-compatible "<router>/<comboName>" -> JSON.stringify(steps) */
  combos: Record<string, string>;
  /** C75 §4.2: "<router>/<comboName>" -> 64-char lowercase SHA-256 hex */
  comboContentHashes?: Record<string, string> | undefined;
  /** Column updatedAt / updated_at at last authorized apply */
  comboUpdatedAt?: Record<string, string | null> | undefined;
}

/**
 * The plan the owner was shown. `--apply` refuses to write a different plan:
 * the scan runs again before writing, so a live list may have moved between
 * the two runs. Same hash or no write.
 */
export interface PendingPlan {
  at: string;
  planHash: string;
  totalRemovals: number;
  combos: Array<{ router: string; name: string; removals: string[] }>;
  /**
   * C4n/N5: the database each router's plan was computed from.
   *
   * `--apply` refuses when the current database differs, so a plan shown for
   * one database is never applied to another.
   */
  dbPaths?: Record<string, string>;
}

function ensureStateDir(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform
): string {
  const dir = resolveSyncStateDirReadOnly(env, platform);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function stateDirForTest(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform
): string {
  return ensureStateDir(env, platform);
}

export function stateFile(name: string): string {
  return path.join(ensureStateDir(), name);
}

function readOnlyStateFile(name: string): string {
  return path.join(resolveSyncStateDirReadOnly(), name);
}

export function readLastSync(): LastSyncRecord | null {
  try {
    const file = readOnlyStateFile('sync-last.json');
    if (!fs.existsSync(file)) return null;
    return JSON.parse(fs.readFileSync(file, 'utf-8')) as LastSyncRecord;
  } catch {
    return null;
  }
}

export function writeLastSync(record: LastSyncRecord): void {
  fs.writeFileSync(stateFile('sync-last.json'), `${JSON.stringify(record, null, 2)}\n`, 'utf-8');
}

/**
 * Read-only loader for `<SYNC_STATE_DIR>/last-applied.json` (AT-157 safe).
 */
export function readLastAppliedBaseline(
  customSyncStateDir?: string
): ParsedLastAppliedBaseline | null {
  return readLastAppliedBaselineReadOnly(customSyncStateDir ?? resolveSyncStateDirReadOnly());
}

/**
 * Write canonical + backward-compatible `last-applied.json` after an authorized apply.
 */
export function writeLastApplied(fingerprint: LastAppliedRecord): void {
  const comboContentHashes: Record<string, string> = {
    ...(fingerprint.comboContentHashes ?? {}),
  };
  const digestInputs: ComboContentInput[] = [];

  for (const [rawKey, rawSteps] of Object.entries(fingerprint.combos)) {
    const slashIdx = rawKey.indexOf('/');
    const routerCandidate =
      slashIdx > 0 ? rawKey.slice(0, slashIdx).trim().toLowerCase() : fingerprint.router.toLowerCase();
    const comboName = slashIdx > 0 ? rawKey.slice(slashIdx + 1).trim() : rawKey.trim();
    if ((routerCandidate === '9router' || routerCandidate === 'omniroute') && comboName) {
      const normKey = `${routerCandidate}/${comboName}`;
      const steps = extractOrderedComboSteps(rawSteps);
      const hash =
        comboContentHashes[normKey] ??
        computeComboContentHash({
          router: routerCandidate as ComboRouterKind,
          name: comboName,
          models: steps,
        });
      comboContentHashes[normKey] = hash;
      digestInputs.push({
        router: routerCandidate as ComboRouterKind,
        name: comboName,
        models: steps,
      });
    }
  }

  const enriched: LastAppliedRecord = {
    version: 2,
    router: fingerprint.router,
    appliedAt: fingerprint.appliedAt ?? new Date().toISOString(),
    routersDigest: fingerprint.routersDigest ?? computeRouterCombosDigest(digestInputs),
    combos: fingerprint.combos,
    comboContentHashes,
    ...(fingerprint.comboUpdatedAt ? { comboUpdatedAt: fingerprint.comboUpdatedAt } : {}),
  };

  fs.writeFileSync(stateFile('last-applied.json'), `${JSON.stringify(enriched, null, 2)}\n`, 'utf-8');
}

/**
 * Snapshot live combos (steps, canonical SHA-256 contentHashes, and updatedAt/updated_at)
 * into `<SYNC_STATE_DIR>/last-applied.json` after an authorized write (`sync --apply`,
 * `undo --apply`, `rank --apply`), preserving entries of untouched routers.
 */
export function recordLastAppliedFromRouters(
  routers: readonly RouterName[] = ['9router', 'omniroute'],
  dbPaths?: Partial<Record<RouterName, string>>
): LastAppliedRecord {
  const existing = readLastAppliedBaseline();
  const combos: Record<string, string> = {};
  const comboContentHashes: Record<string, string> = {};
  const comboUpdatedAt: Record<string, string | null> = {};

  if (existing) {
    for (const [key, steps] of Object.entries(existing.comboSteps)) {
      const routerPrefix = key.slice(0, key.indexOf('/')) as RouterName;
      if (!routers.includes(routerPrefix)) {
        combos[key] = JSON.stringify(steps);
        if (existing.comboContentHashes[key]) {
          comboContentHashes[key] = existing.comboContentHashes[key]!;
        }
        if (Object.prototype.hasOwnProperty.call(existing.comboUpdatedAt, key)) {
          comboUpdatedAt[key] = existing.comboUpdatedAt[key] ?? null;
        }
      }
    }
  }

  for (const router of routers) {
    try {
      const metaMap = readCombosWithMetadata(router, dbPaths?.[router]);
      for (const [name, detail] of metaMap.entries()) {
        const key = `${router}/${name}`;
        combos[key] = JSON.stringify(detail.models);
        comboContentHashes[key] = computeComboContentHash({
          router,
          name,
          models: detail.rawPayload,
          updatedAt: detail.updatedAt,
        });
        comboUpdatedAt[key] = detail.updatedAt;
      }
    } catch {
      // Skip router whose DB is absent in single-router setups
    }
  }

  const record: LastAppliedRecord = {
    version: 2,
    router: 'all',
    appliedAt: new Date().toISOString(),
    combos,
    comboContentHashes,
    comboUpdatedAt,
  };
  writeLastApplied(record);
  return record;
}

export interface RefreshLastAppliedCombosOptions {
  router: RouterName;
  dbPath?: string | undefined;
  comboNames: readonly string[];
  acceptSnapshot?: (models: string[], hash: string) => boolean;
  syncStateDir?: string | undefined;
}

/**
 * Refresh ONLY the specified combos in an existing `<SYNC_STATE_DIR>/last-applied.json`
 * baseline after a verified `tick --mode auto-safe` write, preserving every other router
 * and untouched combo verbatim. Does nothing if `last-applied.json` does not exist.
 */
export function refreshLastAppliedCombos(options: RefreshLastAppliedCombosOptions): boolean {
  const uniqueNames = [
    ...new Set(options.comboNames.map((n) => n.trim()).filter((n) => n.length > 0)),
  ];
  if (uniqueNames.length === 0) return false;

  const dir = options.syncStateDir ?? resolveSyncStateDirReadOnly();
  const filePath = path.join(dir, 'last-applied.json');
  if (!fs.existsSync(filePath)) return false;

  const existing = readLastAppliedBaselineReadOnly(dir);
  if (!existing) return false;

  let metaMap: ReturnType<typeof readCombosWithMetadata>;
  try {
    metaMap = readCombosWithMetadata(options.router, options.dbPath);
  } catch {
    return false;
  }

  const combos: Record<string, string> = {};
  const comboContentHashes: Record<string, string> = {};
  const comboUpdatedAt: Record<string, string | null> = {};

  for (const [key, steps] of Object.entries(existing.comboSteps)) {
    combos[key] = JSON.stringify(steps);
    if (existing.comboContentHashes[key]) {
      comboContentHashes[key] = existing.comboContentHashes[key]!;
    }
    if (Object.prototype.hasOwnProperty.call(existing.comboUpdatedAt, key)) {
      comboUpdatedAt[key] = existing.comboUpdatedAt[key] ?? null;
    }
  }

  let updated = false;
  for (const comboName of uniqueNames) {
    const detail = metaMap.get(comboName);
    if (!detail) continue;
    const key = `${options.router}/${comboName}`;
    combos[key] = JSON.stringify(detail.models);
    comboContentHashes[key] = computeComboContentHash({
      router: options.router,
      name: comboName,
      models: detail.rawPayload,
      updatedAt: detail.updatedAt,
    });
    if (options.acceptSnapshot && !options.acceptSnapshot(detail.models, comboContentHashes[key]!)) return false;
    comboUpdatedAt[key] = detail.updatedAt;
    updated = true;
  }

  if (!updated) return false;

  const digestInputs: ComboContentInput[] = [];
  for (const [rawKey, rawSteps] of Object.entries(combos)) {
    const slashIdx = rawKey.indexOf('/');
    const routerCandidate =
      slashIdx > 0 ? rawKey.slice(0, slashIdx).trim().toLowerCase() : existing.router.toLowerCase();
    const comboName = slashIdx > 0 ? rawKey.slice(slashIdx + 1).trim() : rawKey.trim();
    if ((routerCandidate === '9router' || routerCandidate === 'omniroute') && comboName) {
      digestInputs.push({
        router: routerCandidate as ComboRouterKind,
        name: comboName,
        models: extractOrderedComboSteps(rawSteps),
      });
    }
  }

  const enriched: LastAppliedRecord = {
    version: 2,
    router: existing.router,
    appliedAt: new Date().toISOString(),
    routersDigest: computeRouterCombosDigest(digestInputs),
    combos,
    comboContentHashes,
    comboUpdatedAt,
  };

  atomicWriteFileSync(filePath, `${JSON.stringify(enriched, null, 2)}\n`);
  return true;
}

export function readPendingPlan(): PendingPlan | null {
  try {
    const file = readOnlyStateFile('sync-plan.json');
    if (!fs.existsSync(file)) return null;
    return JSON.parse(fs.readFileSync(file, 'utf-8')) as PendingPlan;
  } catch {
    return null;
  }
}

export function writePendingPlan(plan: SyncPlan, dbPaths?: Record<string, string>): PendingPlan {
  const pending: PendingPlan = {
    at: new Date().toISOString(),
    planHash: plan.planHash,
    totalRemovals: plan.totalRemovals,
    combos: plan.combos
      .filter((c) => c.removals.length > 0)
      .map((c) => ({ router: c.router, name: c.name, removals: c.removals })),
    ...(dbPaths ? { dbPaths } : {}),
  };
  fs.writeFileSync(stateFile('sync-plan.json'), `${JSON.stringify(pending, null, 2)}\n`, 'utf-8');
  return pending;
}

export function deletePendingPlan(): void {
  fs.rmSync(readOnlyStateFile('sync-plan.json'), { force: true });
}

/**
 * Owner confirmation (C3i I1): chi xac nhan khi stdin la TTY that.
 * Bi tu choi: stdin khong phai TTY (pipe/redirect), va ROUTERSYNC_SYNC_CONFIRM
 * (env tu dien). Invariant I1: khong co duong nao xac nhan ma khong phai
 * nguoi go thang tren terminal.
 */
export function confirmSyncWord(): string {
  return 'chay';
}

/**
 * Fold a typed confirmation word to a comparable form: lower-case, no
 * diacritics (including defensive Vietnamese 'đ' -> 'd'), no surrounding
 * whitespace. Both `"chạy"` and `"chay"` therefore match on an interactive TTY.
 */
export function normalizeConfirmWord(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd');
}

/** True when the typed answer matches the expected confirmation word. */
export function confirmWordMatches(answer: string, expected: string): boolean {
  return normalizeConfirmWord(answer) === normalizeConfirmWord(expected);
}

export async function confirm(word: string, message: string): Promise<boolean> {
  if (message && message.trim().length > 0) {
    process.stderr.write(`${message}\n`);
  }
  // I1 FAIL khi pipe: stdin khong TTY => tu choi, kem ca env.
  if (!process.stdin.isTTY) {
    if (process.env['ROUTERSYNC_SYNC_CONFIRM'] !== undefined) {
      throw new Error('I1: ROUTERSYNC_SYNC_CONFIRM env auto-fill rejected (pipe/non-TTY)');
    }
    throw new Error(`confirmation required ("${word}") but stdin is not a TTY`);
  }
  const promptHint =
    normalizeConfirmWord(word) === 'chay'
      ? `Gõ "chạy" (hoặc "${word}") để xác nhận: `
      : `Gõ "${word}" để xác nhận: `;
  const answer = await ask(promptHint);
  return confirmWordMatches(answer, word);
}

function ask(promptText: string): Promise<string> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => {
    rl.question(promptText, (answer) => {
      rl.close();
      resolve(answer);
    });
  });
}
