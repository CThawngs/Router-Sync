/**
 * packages/cli/src/rank/ranker.ts
 *
 * Core ranking engine pipeline:
 * Filter (blacklist, non-chat, price) -> Score & Lexicographic Sort (Policy §8.4) -> Interleave Tail (D1).
 * Enforces Invariant I3 (minimum 2 steps required for any proposed combo).
 */

import type {
  RankingConfig,
  ModelRankItem,
  ComboRankResult,
  ComboRankingOverride,
} from './types.js';
import {
  extractProvider,
  isBlacklisted,
  isNonChat,
  classifyPrice,
  loadModelCatalog,
} from './filters.js';
import {
  assignTier,
  computeModelScores,
  compareModelsLexicographic,
} from './comparator.js';
import { applyRankingInterleave } from './interleave.js';
import { applyIntraFamilyVersionOrder } from './model-version.js';

/**
 * Match a combo override key against a combo name: exact match, or simple
 * prefix glob (`name*` matches `name-suffix`).
 */
function matchOverrideKey(key: string, comboName: string): boolean {
  if (key === comboName) return true;
  if (key.endsWith('*')) return comboName.startsWith(key.slice(0, -1));
  return false;
}

/**
 * Resolve the effective ranking config for one combo. Without a matching
 * override the input config is returned untouched (100% backward compatible
 * with legacy ranking.yaml). With an override:
 * - `tierRules` / `providerPriority` / `demoteProviders` / `criteria` /
 *   `modelScores` / `interleaving` override the config values.
 * - `blacklist` merges additively with the config blacklist.
 * - `addModels` are merged into the combo's raw model list before gating.
 */
export function resolveComboConfig(comboName: string, config: RankingConfig): RankingConfig {
  const overrides = config.comboOverrides ?? {};
  let override: ComboRankingOverride | undefined;
  for (const [key, cand] of Object.entries(overrides)) {
    if (matchOverrideKey(key, comboName)) {
      override = cand;
      break;
    }
  }
  if (!override) return config;

  return {
    ...config,
    tierRules: override.tierRules ?? config.tierRules,
    providerPriority: override.providerPriority ?? config.providerPriority,
    demoteProviders: override.demoteProviders ?? config.demoteProviders,
    criteria: override.criteria ?? config.criteria,
    modelScores: override.modelScores ?? config.modelScores,
    interleaving: override.interleaving
      ? {
          enabled: override.interleaving.enabled ?? config.interleaving.enabled,
          applyToTiers: override.interleaving.applyToTiers ?? config.interleaving.applyToTiers,
          preserveUnratedOrder:
            override.interleaving.preserveUnratedOrder ?? config.interleaving.preserveUnratedOrder,
        }
      : config.interleaving,
    blacklist: [...(config.blacklist ?? []), ...(override.blacklist ?? [])],
  };
}

export function extractModelId(rawItem: unknown): string {
  if (typeof rawItem === 'string') {
    return rawItem.trim();
  }
  if (rawItem && typeof rawItem === 'object') {
    const obj = rawItem as Record<string, unknown>;
    if (typeof obj['model'] === 'string' && obj['model'].trim().length > 0) {
      return obj['model'].trim();
    }
    if (typeof obj['id'] === 'string' && obj['id'].trim().length > 0) {
      return obj['id'].trim();
    }
  }
  return String(rawItem ?? '').trim();
}

export function isComboExcluded(comboName: string, excludeList: string[]): boolean {
  const lower = comboName.toLowerCase().trim();
  for (const ex of excludeList) {
    if (lower === ex.toLowerCase().trim() || lower.includes(ex.toLowerCase().trim())) {
      return true;
    }
  }
  return false;
}

export interface RankComboOptions {
  allowOperatorDisabled?: boolean | undefined;
  allowProviderInactive?: boolean | undefined;
  maxShrinkRatio?: number | undefined;
}

export function rankComboModels(
  comboName: string,
  routerId: string,
  rawModels: unknown[],
  config: RankingConfig,
  options: RankComboOptions = {}
): ComboRankResult {
  const originalCount = rawModels.length;
  const retained: ModelRankItem[] = [];
  const dropped: ModelRankItem[] = [];
  const pendingOperatorDisabled: string[] = [];
  const pendingProviderInactive: string[] = [];

  // Combo-specific effective config (backward compatible when no override matches).
  const comboConfig = resolveComboConfig(comboName, config);
  const catalog = loadModelCatalog();
  const top15Before: string[] = rawModels.slice(0, 15).map(extractModelId);

  // Measure initial coverage
  const coverageBefore: Record<string, number> = {};
  for (const raw of rawModels) {
    const id = extractModelId(raw);
    const { provider } = extractProvider(id);
    coverageBefore[provider] = (coverageBefore[provider] ?? 0) + 1;
  }

  // 1. Filtering & Classification
  for (let idx = 0; idx < rawModels.length; idx++) {
    const raw = rawModels[idx];
    const id = extractModelId(raw);
    const { provider } = extractProvider(id);
    const catalogMeta = catalog[id];

    const priceStatus = classifyPrice(id, provider, comboConfig.zeroPaymentProviders, catalogMeta);

    const item: ModelRankItem = {
      id,
      raw,
      provider,
      tier: 99,
      scores: {},
      totalScore: 0,
      originalIndex: idx,
      priceStatus,
      isDropped: false,
    };

    if (comboConfig.operatorDisabled && isBlacklisted(id, comboConfig.operatorDisabled)) {
      item.evidenceLabel = 'OPERATOR-DISABLED';
      if (options.allowOperatorDisabled) {
        item.isDropped = true;
        item.dropReason = 'operator-disabled';
        dropped.push(item);
        continue;
      }
      pendingOperatorDisabled.push(id);
    }

    if (comboConfig.providerInactive && isBlacklisted(id, comboConfig.providerInactive)) {
      item.evidenceLabel = 'PROVIDER-INACTIVE';
      if (options.allowProviderInactive) {
        item.isDropped = true;
        item.dropReason = 'provider-inactive';
        dropped.push(item);
        continue;
      }
      pendingProviderInactive.push(id);
    }

    if (isBlacklisted(id, comboConfig.blacklist)) {
      item.isDropped = true;
      item.dropReason = 'blacklist';
      item.evidenceLabel = 'DEAD';
      dropped.push(item);
      continue;
    }

    if (isNonChat(id, comboConfig.nonChatPatterns)) {
      item.isDropped = true;
      item.dropReason = 'non-chat';
      item.evidenceLabel = 'NON-CHAT';
      dropped.push(item);
      continue;
    }

    // Only drop if confirmed paid (> 0) on non-zero-payment provider
    if (priceStatus === 'PAID') {
      item.isDropped = true;
      item.dropReason = 'paid';
      item.evidenceLabel = 'PAID';
      dropped.push(item);
      continue;
    }

    // 2. Dynamic Tier Assignment & Grounded Scoring
    item.tier = assignTier(id, comboConfig.tierRules);
    const { scores, stability, contextWindow } = computeModelScores(
      id,
      item.tier,
      comboConfig,
      catalogMeta
    );
    item.scores = scores;
    item.stability = stability;
    item.contextWindow = contextWindow;

    retained.push(item);
  }

  let shrinkCappedCount = 0;
  if (options.maxShrinkRatio !== undefined && options.maxShrinkRatio >= 0 && originalCount > 0) {
    const maxDropped = Math.min(
      Math.max(0, Math.floor(originalCount * options.maxShrinkRatio)),
      Math.max(0, originalCount - 2)
    );
    if (dropped.length > maxDropped) {
      const overflow = dropped.splice(maxDropped);
      shrinkCappedCount = overflow.length;
      for (const item of overflow) {
        item.isDropped = false;
        item.tier = assignTier(item.id, comboConfig.tierRules);
        const catalogMeta = catalog[item.id];
        const { scores, stability, contextWindow } = computeModelScores(
          item.id,
          item.tier,
          comboConfig,
          catalogMeta
        );
        item.scores = scores;
        item.stability = stability;
        item.contextWindow = contextWindow;
        retained.push(item);
      }
    }
  }

  // Wave 2: `addModels` — curated free models missing from this combo are
  // merged AFTER gating existing steps and applying the shrink cap, passing
  // through the exact same safety gates (operatorDisabled, providerInactive,
  // blacklist, non-chat, price). Rejected candidates are skipped cleanly so
  // they can never sneak in via shrink-cap overflow or break re-rank
  // idempotency (moved=0, dropped=0). Existing `rawModels` is never mutated.
  const matchedOverride = Object.entries(config.comboOverrides ?? {}).find(([key]) =>
    matchOverrideKey(key, comboName)
  )?.[1];
  const addModels: string[] = matchedOverride?.addModels ?? [];
  if (addModels.length > 0) {
    const seenIds = new Set<string>();
    for (const raw of rawModels) seenIds.add(extractModelId(raw));
    for (const candidate of addModels) {
      const id = candidate.trim();
      if (!id || seenIds.has(id)) continue;
      seenIds.add(id);

      const { provider } = extractProvider(id);
      const catalogMeta = catalog[id];
      const priceStatus = classifyPrice(id, provider, comboConfig.zeroPaymentProviders, catalogMeta);

      if (comboConfig.operatorDisabled && isBlacklisted(id, comboConfig.operatorDisabled) && options.allowOperatorDisabled) continue;
      if (comboConfig.providerInactive && isBlacklisted(id, comboConfig.providerInactive) && options.allowProviderInactive) continue;
      if (isBlacklisted(id, comboConfig.blacklist)) continue;
      if (isNonChat(id, comboConfig.nonChatPatterns)) continue;
      if (priceStatus !== 'FREE') continue;

      const tier = assignTier(id, comboConfig.tierRules);
      const { scores, stability, contextWindow } = computeModelScores(id, tier, comboConfig, catalogMeta);
      retained.push({
        id,
        raw: id,
        provider,
        tier,
        scores,
        totalScore: 0,
        originalIndex: -1,
        priceStatus,
        isDropped: false,
        stability,
        contextWindow,
      });
    }
  }

    // Invariant I3 verification: minimum 2 steps required
  if (retained.length < 2) {
    throw new Error(
      `[INVARIANT VIOLATION I3] Combo '${comboName}' (${routerId}) chỉ còn ${retained.length} bước sau khi lọc (< 2 bước tối thiểu). Dừng xử lý để bảo vệ tính sẵn sàng của combo.`
    );
  }

  // 3. Strict Lexicographic Priority-Order Sort (Policy §8.4)
  // To preserve strict weak-ordering transitivity in Array.prototype.sort,
  // familyVersion (a partial order restricted to same family + sizeClass)
  // runs as a deterministic, slot-preserving pass immediately after sorting
  // by total-order criteria, grouped by all strictly higher-priority criteria.
  const sortedCriteria = [...comboConfig.criteria].sort((x, y) => x.priority - y.priority);
  const familyCrit = sortedCriteria.find((c) => c.id === 'familyVersion');
  const totalOrderCriteria = familyCrit
    ? sortedCriteria.filter((c) => c.id !== 'familyVersion')
    : sortedCriteria;

  retained.sort((a, b) => compareModelsLexicographic(
    a,
    b,
    totalOrderCriteria,
    comboConfig.demoteProviders,
    comboConfig.providerPriority,
  ));

  const rankedAfterVersion = familyCrit
    ? applyIntraFamilyVersionOrder(retained, (item) => {
        const parts: string[] = [];
        if (comboConfig.demoteProviders.length > 0) {
          parts.push(comboConfig.demoteProviders.includes(item.provider) ? 'D' : 'N');
        }
        for (const crit of sortedCriteria) {
          if (crit.priority >= familyCrit.priority) break;
          if (crit.id === 'providerPriority') {
            const idx = comboConfig.providerPriority.indexOf(item.provider);
            parts.push(idx === -1 ? 'P:inf' : `P:${idx}`);
          } else {
            const v = item.scores[crit.id];
            parts.push(v === undefined ? `${crit.id}:u` : `${crit.id}:${v}`);
          }
        }
        return parts.join('|');
      })
    : retained;

  // 4. Provider Interleaving (D1) on Tail (Tier 6 and UNRATED).
  // Demoted providers are partitioned out BEFORE interleaving so they can
  // never be pulled into the head or round-robined back into the tail — they
  // stay at the strict bottom tail regardless of tier or providerPriority.
  let finalRanked: ModelRankItem[];
  if (comboConfig.interleaving.enabled) {
    const demoteSet = new Set(comboConfig.demoteProviders.map((p) => p.toLowerCase()));
    const nonDemoted = rankedAfterVersion.filter((m) => !demoteSet.has(m.provider));
    const demoted = rankedAfterVersion.filter((m) => demoteSet.has(m.provider));
    const interleavedNonDemoted = applyRankingInterleave(
      nonDemoted,
      comboConfig.interleaving.applyToTiers,
      comboConfig.interleaving.preserveUnratedOrder
    );
    finalRanked = [...interleavedNonDemoted, ...demoted];
  } else {
    finalRanked = rankedAfterVersion;
  }

  const top15After: string[] = finalRanked.slice(0, 15).map((m) => m.id);

  // Measure after coverage
  const coverageAfter: Record<string, number> = {};
  for (const m of finalRanked) {
    const p = m.provider || 'unknown';
    coverageAfter[p] = (coverageAfter[p] ?? 0) + 1;
  }

  // Position changes in retained set
  let positionChangesCount = 0;
  for (let i = 0; i < finalRanked.length; i++) {
    if (finalRanked[i]!.originalIndex !== i) {
      positionChangesCount++;
    }
  }

  // Lost providers check (any provider present before that has 0 after)
  const lostProviders: string[] = [];
  for (const prov of Object.keys(coverageBefore)) {
    if ((coverageAfter[prov] ?? 0) === 0) {
      lostProviders.push(prov);
    }
  }

  // Provider additions and removals
  const providerAdditions: Record<string, number> = {};
  const providerRemovals: Record<string, number> = {};
  for (const item of dropped) {
    providerRemovals[item.provider] = (providerRemovals[item.provider] ?? 0) + 1;
  }

  return {
    comboName,
    routerId,
    originalCount,
    retainedCount: finalRanked.length,
    droppedCount: dropped.length,
    rankedModels: finalRanked,
    droppedModels: dropped,
    top15Before,
    top15After,
    positionChangesCount,
    providerAdditions,
    providerRemovals,
    coverageBefore,
    coverageAfter,
    lostProviders,
    pendingOperatorDisabled,
    pendingProviderInactive,
    shrinkCappedCount,
  };
}
