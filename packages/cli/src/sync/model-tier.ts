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
 * `resolveModelTier` was moved here verbatim from `commands/tick.ts` (C60 / RS-FIELD-06)
 * so that `maintain` can reuse it without changing tick behaviour.
 */

import * as fs from 'node:fs';
import { getProviderAliases, locateRouterDb, openBetterSqlite3, type RouterModelState } from '@routersync/core';

export type ModelTier = 'A' | 'B' | 'C' | 'UNKNOWN';

/** Router DBs store some ids with a `models/` prefix; compare on the bare id. */
const MODELS_PREFIX = 'models/';

const EMPTY_USED_STEPS: ReadonlySet<string> = new Set<string>();

/**
 * Read the router's `disabledModels` set (read-only).
 * Returns fully-qualified `provider/model` entries, both raw and `models/`-normalised.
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
 */
export function classifyMaintainAdd(
  modelId: string,
  disabledModels: ReadonlySet<string>
): MaintainAddTier {
  const slashIdx = modelId.indexOf('/');
  if (slashIdx <= 0 || slashIdx === modelId.length - 1) {
    // Cannot determine the provider -> unknown tier, operator must configure it.
    return 'NEEDS_CONFIGURE';
  }

  const provider = modelId.slice(0, slashIdx);
  const rawModel = modelId.slice(slashIdx + 1);
  if (rawModel.length === 0) return 'NEEDS_CONFIGURE';

  // resolveModelTier normalises the `models/` prefix and provider aliases.
  const tier = resolveModelTier(provider, rawModel, EMPTY_USED_STEPS as Set<string>, disabledModels as Set<string>);
  if (tier === 'B') return 'NEEDS_ENABLE';
  if (tier === 'UNKNOWN') return 'NEEDS_CONFIGURE';
  return 'ADD';
}

/**
 * Fail-closed apply guard: return the plan additions whose model is currently
 * disabled in the router. A non-empty result means apply must refuse.
 */
export function findDisabledPlanAdds(
  adds: ReadonlyArray<{ combo: string; model: string }>,
  disabledModels: ReadonlySet<string>
): Array<{ combo: string; model: string }> {
  return adds.filter((add) => classifyMaintainAdd(add.model, disabledModels) === 'NEEDS_ENABLE');
}
