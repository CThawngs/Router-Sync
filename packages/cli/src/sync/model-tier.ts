/**
 * packages/cli/src/sync/model-tier.ts
 *
 * Shared model-tier resolution for RouterSync.
 *
 * Tier semantics (single source of truth, shared by `tick` and `maintain`):
 *  - Tier B: the model is listed in the router's `disabledModels` set -> it must be
 *    ENABLED in the router before it may be used anywhere (proposal action ENABLE_MODEL).
 *  - Tier A: the model is already used by a combo / step.
 *  - Tier C: the model is enabled in the router but not used yet (proposal action ADD_MODEL).
 *  - UNKNOWN: the router state is internally inconsistent; callers must fail closed.
 *
 * Two disabled-model readers live here on purpose:
 *
 *  - `loadRouterDisabledModels` keeps the historic narrow behaviour that `tick`
 *    already relies on (9Router `kv` rows only, `getProviderAliases` expansion).
 *    It is intentionally unchanged: tick's tier decisions must not move as part
 *    of the maintain fix (C60 / RS-FIELD-06).
 *  - `loadRouterModelState` is the authoritative reader used by `maintain`.
 *    It goes through the core reader (`readRouterModelState`), so provider
 *    aliases are expanded in both directions, OmniRoute's own disabled state is
 *    included, and an unreadable database is a refusal - never an empty
 *    "nothing is disabled" set.
 */

import * as fs from 'node:fs';
import {
  getEquivalentProviderPrefixes,
  getProviderAliases,
  locateRouterDb,
  openBetterSqlite3,
  readRouterModelState,
  NINE_ROUTER_PROVIDER_ALIASES,
  type RouterModelState,
  type SqliteDriver,
} from '@routersync/core';

export type ModelTier = 'A' | 'B' | 'C' | 'UNKNOWN';

/** Router DBs store some ids with a `models/` prefix; compare on the bare id. */
const MODELS_PREFIX = 'models/';

const EMPTY_USED_STEPS: ReadonlySet<string> = new Set<string>();

export type RouterKind = '9router' | 'omniroute';

/**
 * Tables that carry the "this model is disabled" evidence. If the table is not
 * there, the evidence is missing - which is not the same as "nothing is
 * disabled", so the reader refuses instead of returning an empty set.
 */
const DISABLED_EVIDENCE_TABLES: Record<RouterKind, readonly string[]> = {
  '9router': ['kv'],
  'omniroute': ['key_value'],
};

/**
 * Read the router's `disabledModels` set (read-only).
 * Returns fully-qualified `provider/model` entries, both raw and `models/`-normalised.
 *
 * Historic reader kept for `tick`; it only knows the 9Router `kv` table and
 * expands providers with `getProviderAliases` (google/gemini) only.
 */
export function loadRouterDisabledModels(env?: NodeJS.ProcessEnv): Set<string> {
  const disabled = new Set<string>();
  for (const r of ['9router'] as const) {
    try {
      const dbPath = locateRouterDb(r, env);
      if (dbPath && fs.existsSync(dbPath)) {
        const db = openBetterSqlite3(dbPath, { readOnly: true, busyTimeoutMs: 2000 });
        try {
          if (r === '9router') {
            const rows = db.prepare("SELECT key, value FROM kv WHERE scope = 'disabledModels'").all() as Array<{ key: string; value: string }>;
            for (const row of rows) {
              try {
                const arr = JSON.parse(row.value || '[]');
                if (Array.isArray(arr)) {
                  for (const m of arr) {
                    if (typeof m === 'string') {
                      const normId = m.startsWith(MODELS_PREFIX) ? m.slice(MODELS_PREFIX.length) : m;
                      for (const alias of getProviderAliases(row.key)) {
                        disabled.add(`${alias}/${m}`);
                        disabled.add(`${alias}/${normId}`);
                      }
                    }
                  }
                }
              } catch {}
            }
          }
        } finally {
          db.close();
        }
      }
    } catch {
      // ignore unreadable router DB
    }
  }
  return disabled;
}

export interface RouterModelStateLoadResult {
  /** True only when the router state was read completely and unambiguously. */
  ok: boolean;
  /** Lowercase reason code; set when `ok` is false. */
  reason?: string;
  /** Alias-expanded disabled model ids (`provider/model`). */
  disabledModels: Set<string>;
  /** Authoritative router state; only set when `ok` is true. */
  routerState?: RouterModelState;
}

/**
 * Read the authoritative router model state (read-only) for the maintain path.
 *
 * The reader is the core one (`readRouterModelState`), so:
 *  - 9Router `kv` disabled rows are expanded with the full provider-alias
 *    registry in both directions (`ds` <-> `deepseek`, `kc` <-> `kilocode`,
 *    `oc` <-> `opencode`, ...);
 *  - OmniRoute's own disabled state (hidden / tombstoned custom models and the
 *    radar model-state table) is included;
 *  - the router's own `classify()` verdict stays available, so an internally
 *    inconsistent model is reported as UNKNOWN instead of silently allowed.
 *
 * Fail closed: an unresolved, missing, unreadable or incomplete database is a
 * refusal. It is never reported as "the router has nothing disabled".
 *
 * @param params.router Router adapter id (`9router` or `omniroute`).
 * @param params.dbPath Database path; callers pass the same path the write
 *        adapter resolves so the read and the write always hit one database.
 */
export function loadRouterModelState(params: {
  router: string;
  dbPath?: string | undefined;
  env?: NodeJS.ProcessEnv | undefined;
}): RouterModelStateLoadResult {
  const router = params.router.trim().toLowerCase();
  if (router !== '9router' && router !== 'omniroute') {
    return { ok: false, reason: 'unsupported-router', disabledModels: new Set<string>() };
  }

  const dbPath = params.dbPath?.trim() ? params.dbPath : locateRouterDb(router, params.env);
  if (!dbPath) {
    return { ok: false, reason: 'router-db-unresolved', disabledModels: new Set<string>() };
  }
  if (!fs.existsSync(dbPath)) {
    return { ok: false, reason: 'router-db-missing', disabledModels: new Set<string>() };
  }

  let db: SqliteDriver;
  try {
    db = openBetterSqlite3(dbPath, { readOnly: true, busyTimeoutMs: 2000 });
  } catch {
    return { ok: false, reason: 'router-db-unreadable', disabledModels: new Set<string>() };
  }

  try {
    const missingTables = findMissingEvidenceTables(db, router);
    if (missingTables.length > 0) {
      return {
        ok: false,
        reason: `router-db-missing-table:${missingTables.join(',')}`,
        disabledModels: new Set<string>(),
      };
    }

    const evidenceError = readDisabledEvidenceError(db, router);
    if (evidenceError) {
      return { ok: false, reason: evidenceError, disabledModels: new Set<string>() };
    }

    const routerState = readRouterModelState(router, {
      dbPath,
      db,
      env: params.env,
      availabilitySource: 'direct',
    });

    const diagnostics = routerState.diagnostics;
    if (!diagnostics.dbResolved || !diagnostics.dbOpened) {
      return { ok: false, reason: 'router-db-unreadable', disabledModels: new Set<string>() };
    }
    if (diagnostics.missingTables.length > 0) {
      return {
        ok: false,
        reason: `router-db-missing-table:${diagnostics.missingTables.join(',')}`,
        disabledModels: new Set<string>(),
      };
    }
    if (diagnostics.parseErrors > 0) {
      return { ok: false, reason: 'router-db-parse-errors', disabledModels: new Set<string>() };
    }

    return {
      ok: true,
      disabledModels: new Set(routerState.disabledModels),
      routerState,
    };
  } finally {
    db.close();
  }
}

/** Tables that must exist for the disabled-model evidence to be readable. */
function findMissingEvidenceTables(db: SqliteDriver, router: RouterKind): string[] {
  const missing: string[] = [];
  for (const table of DISABLED_EVIDENCE_TABLES[router]) {
    const row = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?")
      .get(table);
    if (!row) missing.push(table);
  }
  return missing;
}

/**
 * The core reader skips malformed disabled-model rows silently. A row we cannot
 * parse is missing evidence, so the caller must refuse instead of treating the
 * model as enabled.
 */
function readDisabledEvidenceError(db: SqliteDriver, router: RouterKind): string | undefined {
  const rows =
    router === '9router'
      ? (db
          .prepare("SELECT key, value FROM kv WHERE scope = 'disabledModels'")
          .all() as Array<{ key: string; value: string }>)
      : (db
          .prepare("SELECT key, value FROM key_value WHERE namespace = 'customModels'")
          .all() as Array<{ key: string; value: string }>);

  for (const row of rows) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(row.value || '[]');
    } catch {
      return 'router-db-parse-errors';
    }
    if (!Array.isArray(parsed)) return 'router-db-parse-errors';
  }
  return undefined;
}

export function resolveModelTier(
  prefix: string,
  modelId: string,
  usedSteps: Set<string>,
  disabledModels: Set<string>,
  routerState?: RouterModelState
): ModelTier {
  const cleanProv = prefix.trim().toLowerCase();
  const normId = modelId.startsWith(MODELS_PREFIX) ? modelId.slice(MODELS_PREFIX.length) : modelId;
  const aliases = getProviderAliases(cleanProv);

  for (const a of aliases) {
    if (disabledModels.has(`${a}/${modelId}`) || disabledModels.has(`${a}/${normId}`)) {
      return 'B';
    }
  }
  if (routerState) {
    const classification = routerState.classify(prefix, modelId);
    if (classification.inconsistent) {
      return 'UNKNOWN';
    }
    return classification.tier;
  }
  for (const a of aliases) {
    if (usedSteps.has(`${a}/${modelId}`) || usedSteps.has(`${a}/${normId}`)) {
      return 'A';
    }
  }
  return 'C';
}

export type MaintainAddTier = 'ADD' | 'NEEDS_ENABLE' | 'NEEDS_CONFIGURE';

/**
 * Classify a candidate combo addition (full `provider/model` step id) for the
 * maintain planner. Mirrors tick.ts: Tier B never becomes a plain add.
 *
 * With a router state the decision uses the router's own evidence:
 *  - the model is listed as disabled -> NEEDS_ENABLE;
 *  - the router reports UNKNOWN or an inconsistent state for that model ->
 *    NEEDS_CONFIGURE (the caller has to fail closed).
 */
export function classifyMaintainAdd(
  modelId: string,
  disabledModels: ReadonlySet<string>,
  routerState?: RouterModelState
): MaintainAddTier {
  const slashIdx = modelId.indexOf('/');
  if (slashIdx <= 0 || slashIdx === modelId.length - 1) {
    // Cannot determine the provider -> unknown tier, operator must configure it.
    return 'NEEDS_CONFIGURE';
  }

  const provider = modelId.slice(0, slashIdx);
  const rawModel = modelId.slice(slashIdx + 1);
  if (rawModel.length === 0) return 'NEEDS_CONFIGURE';

  const router: RouterKind = routerState?.router === 'omniroute' ? 'omniroute' : '9router';
  if (isDisabledModel(disabledModels, provider, rawModel, router)) {
    return 'NEEDS_ENABLE';
  }

  if (routerState) {
    const classification = routerState.classify(provider, rawModel);
    if (classification.tier === 'UNKNOWN' || classification.inconsistent) {
      return 'NEEDS_CONFIGURE';
    }
  }

  return 'ADD';
}

/**
 * Is the model listed as disabled? The lookup expands the provider id the same
 * way the reader that built the set expanded it, so a model disabled under the
 * router's UI alias stays visible under the provider id used by the tracker.
 */
function isDisabledModel(
  disabledModels: ReadonlySet<string>,
  provider: string,
  modelId: string,
  router: RouterKind
): boolean {
  const normId = modelId.startsWith(MODELS_PREFIX) ? modelId.slice(MODELS_PREFIX.length) : modelId;
  const prefixes =
    router === '9router'
      ? getEquivalentProviderPrefixes(provider, NINE_ROUTER_PROVIDER_ALIASES)
      : getProviderAliases(provider);

  for (const prefix of prefixes) {
    if (disabledModels.has(`${prefix}/${modelId}`) || disabledModels.has(`${prefix}/${normId}`)) {
      return true;
    }
  }
  return false;
}

export type BlockedPlanAddReason =
  | 'model-disabled-needs-enable'
  | 'model-tier-unknown-needs-configure';

export interface BlockedPlanAdd {
  combo: string;
  model: string;
  reason: BlockedPlanAddReason;
}

/**
 * Fail-closed apply guard: return the plan additions that may not be applied,
 * either because the router disabled the model or because the router state for
 * that model is indeterminate. A non-empty result means apply must refuse.
 */
export function findBlockedPlanAdds(
  adds: ReadonlyArray<{ combo: string; model: string }>,
  disabledModels: ReadonlySet<string>,
  routerState?: RouterModelState
): BlockedPlanAdd[] {
  const blocked: BlockedPlanAdd[] = [];
  for (const add of adds) {
    const tier = classifyMaintainAdd(add.model, disabledModels, routerState);
    if (tier === 'NEEDS_ENABLE') {
      blocked.push({ combo: add.combo, model: add.model, reason: 'model-disabled-needs-enable' });
    } else if (tier === 'NEEDS_CONFIGURE') {
      blocked.push({
        combo: add.combo,
        model: add.model,
        reason: 'model-tier-unknown-needs-configure',
      });
    }
  }
  return blocked;
}
