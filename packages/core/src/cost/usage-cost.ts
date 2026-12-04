/**
 * packages/core/src/cost/usage-cost.ts
 *
 * C74 §4.2: Read-only usageHistory token-cost calculator, free-variant precedence,
 * wildcard family pricing, and `PRICE_UNVERIFIED` classification for subscription
 * OAuth and private OpenAI-compatible gateways.
 *
 * Evaluation order (strictly enforced):
 *  1. Explicit free variants (`:free`, `-free`, `/free`, `cline-free/`,
 *     `openrouter/free`, or catalog `promptPerMillion === 0 && completionPerMillion === 0`)
 *     -> ALWAYS `$0` (`FREE_VARIANT`), evaluated BEFORE any family wildcard rule.
 *  2. Explicit positive catalog pricing override (`options.catalogPricing`).
 *  3. Subscription OAuth providers (`antigravity`, `claude-oauth`, `codex-oauth`, ...)
 *     and private/custom OpenAI-compatible or UUID gateways without verified public
 *     per-token pricing -> `PRICE_UNVERIFIED` (`costUsd: 0`, diagnostic estimate
 *     isolated in `unverifiedEstimateUsd`).
 *  4. Verified public pay-per-token providers -> exact static table then family
 *     wildcards (`minimax-*`, `deepseek-v*`, `qwen*`, `glm-5*`, `gemini-4-*`, ...).
 */

export interface ModelTokenUsage {
  promptTokens?: number | undefined;
  completionTokens?: number | undefined;
  cachedTokens?: number | undefined;
  cacheCreationInputTokens?: number | undefined;
  reasoningTokens?: number | undefined;
}

export interface ModelPricingRates {
  inputPerMillion: number;
  outputPerMillion: number;
  cachedInputPerMillion?: number | undefined;
  cacheCreationPerMillion?: number | undefined;
  reasoningPerMillion?: number | undefined;
}

export type PricingVerificationStatus =
  | 'FREE_VARIANT'
  | 'VERIFIED_PAID'
  | 'PRICE_UNVERIFIED'
  | 'UNKNOWN_MODEL';

export interface UsageHistoryRowInput {
  provider: string;
  model: string;
  promptTokens?: number | undefined;
  completionTokens?: number | undefined;
  cachedTokens?: number | undefined;
  cacheCreationInputTokens?: number | undefined;
  reasoningTokens?: number | undefined;
  recordedCostUsd?: number | undefined;
}

export interface CatalogZeroOrCustomPrice {
  promptPerMillion: number;
  completionPerMillion: number;
  cachedInputPerMillion?: number | undefined;
  cacheCreationPerMillion?: number | undefined;
  reasoningPerMillion?: number | undefined;
}

export interface UsageCostLookupOptions {
  catalogPricing?: Record<string, CatalogZeroOrCustomPrice> | undefined;
  verifiedPaidProviders?: ReadonlySet<string> | undefined;
  unverifiedProviders?: ReadonlySet<string> | undefined;
}

export interface NormalizedUsageHistoryCostRow {
  provider: string;
  model: string;
  normalizedLeafModel: string;
  status: PricingVerificationStatus;
  matchedRule: string | null;
  costUsd: number;
  unverifiedEstimateUsd: number;
  recordedCostUsd: number;
}

export interface UsageHistoryCostSummary {
  totalRows: number;
  verifiedCostUsd: number;
  unverifiedEstimateUsd: number;
  recordedCostUsd: number;
  countsByStatus: Record<PricingVerificationStatus, number>;
  rows: NormalizedUsageHistoryCostRow[];
}

export const ZERO_PRICING_RATES: Readonly<ModelPricingRates> = Object.freeze({
  inputPerMillion: 0,
  outputPerMillion: 0,
  cachedInputPerMillion: 0,
  cacheCreationPerMillion: 0,
  reasoningPerMillion: 0,
});

const UUID_PROVIDER_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Providers with publicly documented pay-per-token API rate cards.
 * Subscription OAuth bridges (`antigravity`, `github-copilot`, ...) and private
 * OpenAI-compatible proxy gateways are intentionally excluded so their usage is
 * labeled `PRICE_UNVERIFIED` unless explicitly overridden.
 */
export const DEFAULT_VERIFIED_PAID_PROVIDERS: ReadonlySet<string> = new Set([
  'openai',
  'anthropic',
  'google',
  'gemini',
  'openrouter',
  'opencode',
  'opencode-zen',
  'oc',
  'ocz',
  'deepseek',
  'minimax',
  'qwen',
  'mistral',
  'cohere',
  'groq',
  'together',
  'together-ai',
  'fireworks',
  'fireworks-ai',
  'xai',
  'cerebras',
  'sambanova',
  'huggingface',
  'hf',
  'cloudflare-ai',
  'cf',
]);

export const DEFAULT_UNVERIFIED_SUBSCRIPTION_OR_PROXY_PROVIDERS: ReadonlySet<string> = new Set([
  'antigravity',
  'claude-oauth',
  'codex-oauth',
  'gemini-cli',
  'github-copilot',
  'gh',
  'kilocode',
  'kc',
  'nvidia',
  'nv',
]);

export const STATIC_MODEL_PRICING: Readonly<Record<string, ModelPricingRates>> = Object.freeze({
  'gpt-4.1': { inputPerMillion: 2.0, cachedInputPerMillion: 0.5, outputPerMillion: 8.0 },
  'gpt-4.1-mini': { inputPerMillion: 0.4, cachedInputPerMillion: 0.1, outputPerMillion: 1.6 },
  'gpt-4o': { inputPerMillion: 2.5, cachedInputPerMillion: 1.25, outputPerMillion: 10.0 },
  'gpt-4o-mini': { inputPerMillion: 0.15, cachedInputPerMillion: 0.075, outputPerMillion: 0.6 },
  'claude-sonnet-4-6': {
    inputPerMillion: 3.0,
    cachedInputPerMillion: 0.3,
    outputPerMillion: 15.0,
    reasoningPerMillion: 15.0,
    cacheCreationPerMillion: 3.75,
  },
  'claude-sonnet-5-5-medium': {
    inputPerMillion: 2.0,
    cachedInputPerMillion: 0.2,
    outputPerMillion: 10.0,
    reasoningPerMillion: 10.0,
  },
  'gemini-3.8-flash-high': {
    inputPerMillion: 1.5,
    cachedInputPerMillion: 0.15,
    outputPerMillion: 7.5,
    reasoningPerMillion: 11.25,
    cacheCreationPerMillion: 1.875,
  },
  'minimax-m3': { inputPerMillion: 0.3, cachedInputPerMillion: 0.15, outputPerMillion: 1.2 },
  'deepseek-v4-pro': { inputPerMillion: 0.435, outputPerMillion: 0.87 },
});

export interface WildcardPricingRule {
  pattern: string;
  regex: RegExp;
  rates: ModelPricingRates;
}

export const WILDCARD_MODEL_PRICING: readonly WildcardPricingRule[] = [
  {
    pattern: 'minimax-*',
    regex: /^minimax-.*/i,
    rates: {
      inputPerMillion: 0.5,
      cachedInputPerMillion: 0.25,
      outputPerMillion: 2.0,
      reasoningPerMillion: 3.0,
    },
  },
  {
    pattern: 'deepseek-v*',
    regex: /^deepseek-v.*/i,
    rates: {
      inputPerMillion: 0.14,
      cachedInputPerMillion: 0.0028,
      outputPerMillion: 0.28,
      reasoningPerMillion: 0.28,
    },
  },
  {
    pattern: 'qwen*',
    regex: /^qwen.*/i,
    rates: {
      inputPerMillion: 0.5,
      cachedInputPerMillion: 0.25,
      outputPerMillion: 2.0,
      reasoningPerMillion: 3.0,
    },
  },
  {
    pattern: 'glm-5*',
    regex: /^glm-5.*/i,
    rates: {
      inputPerMillion: 1.0,
      cachedInputPerMillion: 0.5,
      outputPerMillion: 4.0,
      reasoningPerMillion: 6.0,
    },
  },
  {
    pattern: 'glm-*',
    regex: /^glm-.*/i,
    rates: {
      inputPerMillion: 1.0,
      cachedInputPerMillion: 0.5,
      outputPerMillion: 4.0,
      reasoningPerMillion: 6.0,
    },
  },
  {
    pattern: 'gemini-4-*',
    regex: /^gemini-4-.*/i,
    rates: {
      inputPerMillion: 2.0,
      cachedInputPerMillion: 0.1,
      outputPerMillion: 10.0,
      reasoningPerMillion: 10.0,
    },
  },
];

export function calculateCostFromTokens(
  tokens: ModelTokenUsage,
  rates: ModelPricingRates | null
): number {
  if (!rates) return 0;
  const prompt = Math.max(0, tokens.promptTokens ?? 0);
  const cachedRead = Math.max(0, tokens.cachedTokens ?? 0);
  const cacheCreate = Math.max(0, tokens.cacheCreationInputTokens ?? 0);
  const completion = Math.max(0, tokens.completionTokens ?? 0);
  const reasoning = Math.max(0, tokens.reasoningTokens ?? 0);

  const uncachedPrompt = Math.max(0, prompt - cachedRead - cacheCreate);
  const cachedRate = rates.cachedInputPerMillion ?? rates.inputPerMillion;
  const cacheCreateRate = rates.cacheCreationPerMillion ?? rates.inputPerMillion;
  const reasoningRate = rates.reasoningPerMillion ?? rates.outputPerMillion;

  const rawUsd =
    (uncachedPrompt * rates.inputPerMillion) / 1_000_000 +
    (cachedRead * cachedRate) / 1_000_000 +
    (completion * rates.outputPerMillion) / 1_000_000 +
    (reasoning * reasoningRate) / 1_000_000 +
    (cacheCreate * cacheCreateRate) / 1_000_000;

  return Math.round(rawUsd * 1e8) / 1e8;
}

function lookupCatalogPrice(
  provider: string,
  model: string,
  catalogPricing: Record<string, CatalogZeroOrCustomPrice> | undefined
): CatalogZeroOrCustomPrice | undefined {
  if (!catalogPricing) return undefined;
  const pLower = provider.trim().toLowerCase();
  const mTrim = model.trim();
  const mLower = mTrim.toLowerCase();
  const leafLower = (mTrim.split('/').pop() ?? mTrim).toLowerCase();

  for (const candidate of [`${pLower}/${mLower}`, mTrim, mLower, leafLower]) {
    if (Object.prototype.hasOwnProperty.call(catalogPricing, candidate)) {
      return catalogPricing[candidate];
    }
  }
  for (const [k, val] of Object.entries(catalogPricing)) {
    if (k.toLowerCase() === mLower || k.toLowerCase() === `${pLower}/${mLower}`) {
      return val;
    }
  }
  return undefined;
}

/**
 * Checks free model variants BEFORE any static or wildcard family rule can fire.
 */
export function isExplicitFreeModelVariant(
  provider: string,
  model: string,
  options?: UsageCostLookupOptions
): { isFree: boolean; rule: string | null } {
  const pLower = provider.trim().toLowerCase();
  const mLower = model.trim().toLowerCase();
  const fullLower = `${pLower}/${mLower}`;

  if (mLower === 'free' || mLower === 'openrouter/free' || fullLower === 'openrouter/openrouter/free') {
    return { isFree: true, rule: 'openrouter/free' };
  }
  if (pLower === 'cline-free' || mLower.startsWith('cline-free/') || fullLower.includes('/cline-free/')) {
    return { isFree: true, rule: 'cline-free/' };
  }
  if (mLower.endsWith(':free')) {
    return { isFree: true, rule: ':free' };
  }
  if (mLower.endsWith('-free') || mLower.includes('-free:')) {
    return { isFree: true, rule: '-free' };
  }
  if (mLower.endsWith('/free')) {
    return { isFree: true, rule: '/free' };
  }
  if (pLower === 'antigravity' && (mLower === 'gemini-4-hydrogen' || mLower.endsWith('/gemini-4-hydrogen'))) {
    return { isFree: true, rule: 'antigravity:gemini-4-hydrogen' };
  }

  const catalogHit = lookupCatalogPrice(provider, model, options?.catalogPricing);
  if (catalogHit && catalogHit.promptPerMillion === 0 && catalogHit.completionPerMillion === 0) {
    return { isFree: true, rule: 'catalog:zero-price' };
  }

  return { isFree: false, rule: null };
}

export function isUnverifiedPricingProvider(
  provider: string,
  options?: UsageCostLookupOptions
): boolean {
  const pLower = provider.trim().toLowerCase();
  if (!pLower) return true;
  if (options?.unverifiedProviders?.has(pLower)) {
    return true;
  }
  if (options?.verifiedPaidProviders?.has(pLower)) {
    return false;
  }
  if (
    UUID_PROVIDER_RE.test(pLower) ||
    pLower.startsWith('openai-compat') ||
    pLower.startsWith('custom-') ||
    pLower.startsWith('local') ||
    DEFAULT_UNVERIFIED_SUBSCRIPTION_OR_PROXY_PROVIDERS.has(pLower)
  ) {
    return true;
  }
  return !DEFAULT_VERIFIED_PAID_PROVIDERS.has(pLower);
}

function matchFamilyRates(model: string): { rates: ModelPricingRates | null; matchedRule: string | null } {
  const trimmed = model.trim();
  const segments = trimmed.split('/').filter(Boolean);
  const leaf = (segments.at(-1) ?? trimmed).toLowerCase();

  const exact = STATIC_MODEL_PRICING[leaf];
  if (exact) {
    return { rates: exact, matchedRule: `static:${leaf}` };
  }
  for (const rule of WILDCARD_MODEL_PRICING) {
    if (rule.regex.test(leaf)) {
      return { rates: rule.rates, matchedRule: `wildcard:${rule.pattern}` };
    }
  }
  return { rates: null, matchedRule: null };
}

export function resolveUsagePricing(
  provider: string,
  model: string,
  options?: UsageCostLookupOptions
): {
  rates: ModelPricingRates | null;
  diagnosticRates: ModelPricingRates | null;
  status: PricingVerificationStatus;
  matchedRule: string | null;
} {
  // 1. Free variant check MUST run BEFORE any static or wildcard family rule!
  const freeCheck = isExplicitFreeModelVariant(provider, model, options);
  if (freeCheck.isFree) {
    return {
      rates: ZERO_PRICING_RATES,
      diagnosticRates: ZERO_PRICING_RATES,
      status: 'FREE_VARIANT',
      matchedRule: freeCheck.rule,
    };
  }

  // 2. Explicit positive catalog override
  const catalogHit = lookupCatalogPrice(provider, model, options?.catalogPricing);
  if (catalogHit && (catalogHit.promptPerMillion > 0 || catalogHit.completionPerMillion > 0)) {
    const customRates: ModelPricingRates = {
      inputPerMillion: catalogHit.promptPerMillion,
      outputPerMillion: catalogHit.completionPerMillion,
      ...(catalogHit.cachedInputPerMillion !== undefined
        ? { cachedInputPerMillion: catalogHit.cachedInputPerMillion }
        : {}),
      ...(catalogHit.cacheCreationPerMillion !== undefined
        ? { cacheCreationPerMillion: catalogHit.cacheCreationPerMillion }
        : {}),
      ...(catalogHit.reasoningPerMillion !== undefined
        ? { reasoningPerMillion: catalogHit.reasoningPerMillion }
        : {}),
    };
    if (isUnverifiedPricingProvider(provider, options)) {
      return {
        rates: null,
        diagnosticRates: customRates,
        status: 'PRICE_UNVERIFIED',
        matchedRule: 'catalog:unverified-provider',
      };
    }
    return {
      rates: customRates,
      diagnosticRates: customRates,
      status: 'VERIFIED_PAID',
      matchedRule: 'catalog:custom',
    };
  }

  const family = matchFamilyRates(model);

  // 3. Subscription OAuth / Private OpenAI-Compatible / Unlisted Provider -> PRICE_UNVERIFIED
  if (isUnverifiedPricingProvider(provider, options)) {
    return {
      rates: null,
      diagnosticRates: family.rates,
      status: 'PRICE_UNVERIFIED',
      matchedRule: family.matchedRule ? `unverified:${family.matchedRule}` : 'unverified:provider',
    };
  }

  // 4. Verified public pay-per-token provider
  if (family.rates) {
    return {
      rates: family.rates,
      diagnosticRates: family.rates,
      status: 'VERIFIED_PAID',
      matchedRule: family.matchedRule,
    };
  }

  return {
    rates: null,
    diagnosticRates: null,
    status: 'UNKNOWN_MODEL',
    matchedRule: null,
  };
}

export function normalizeUsageHistoryRow(
  row: UsageHistoryRowInput,
  options?: UsageCostLookupOptions
): NormalizedUsageHistoryCostRow {
  const provider = row.provider.trim();
  const model = row.model.trim();
  const normalizedLeafModel = (model.split('/').filter(Boolean).at(-1) ?? model).trim();
  const resolved = resolveUsagePricing(provider, model, options);

  const verifiedUsd =
    resolved.status === 'VERIFIED_PAID' ? calculateCostFromTokens(row, resolved.rates) : 0;
  const unverifiedEstimateUsd =
    resolved.status === 'PRICE_UNVERIFIED'
      ? calculateCostFromTokens(row, resolved.diagnosticRates)
      : 0;

  return {
    provider,
    model,
    normalizedLeafModel,
    status: resolved.status,
    matchedRule: resolved.matchedRule,
    costUsd: verifiedUsd,
    unverifiedEstimateUsd,
    recordedCostUsd: row.recordedCostUsd ?? 0,
  };
}

export function summarizeUsageHistoryCost(
  rows: readonly UsageHistoryRowInput[],
  options?: UsageCostLookupOptions
): UsageHistoryCostSummary {
  const normalized = rows.map((r) => normalizeUsageHistoryRow(r, options));
  const countsByStatus: Record<PricingVerificationStatus, number> = {
    FREE_VARIANT: 0,
    VERIFIED_PAID: 0,
    PRICE_UNVERIFIED: 0,
    UNKNOWN_MODEL: 0,
  };
  let verifiedCostUsd = 0;
  let unverifiedEstimateUsd = 0;
  let recordedCostUsd = 0;
  for (const r of normalized) {
    countsByStatus[r.status] += 1;
    verifiedCostUsd += r.costUsd;
    unverifiedEstimateUsd += r.unverifiedEstimateUsd;
    recordedCostUsd += r.recordedCostUsd;
  }
  return {
    totalRows: normalized.length,
    verifiedCostUsd: Math.round(verifiedCostUsd * 1e6) / 1e6,
    unverifiedEstimateUsd: Math.round(unverifiedEstimateUsd * 1e6) / 1e6,
    recordedCostUsd: Math.round(recordedCostUsd * 1e6) / 1e6,
    countsByStatus,
    rows: normalized,
  };
}
