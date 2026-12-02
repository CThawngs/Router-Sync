/**
 * packages/cli/src/rank/model-version.ts
 *
 * Intra-family semantic version parser and slot-preserving ordering helper.
 *
 * Domain rule: within the SAME model family and compatible size class
 * (e.g. claude-sonnet 5.5 > 4.6, nemotron-3.5-super-vl > nemotron-3-ultra),
 * a higher version number indicates a newer and stronger generation.
 *
 * Explicit guardrails:
 * 1. Never compare version numbers across different model families.
 * 2. Never let a lightweight/small variant (mini, flash, lite, nano, lightning,
 *    haiku, small, tiny, micro, instant, <=9B params) outrank a standard or
 *    flagship variant (pro, ultra, super, max, opus, large, plus) by version.
 * 3. Never confuse non-version numbers (parameter counts like 70b/550b/a55b/2.4t,
 *    dates like 0528/0731/2026/08-2025, context/quant tags like 8k/fp8/nvfp4,
 *    or variant letter suffixes like 4o) with semantic versions.
 */

import type { ModelRankItem } from './types.js';

export type ModelSizeClass = 'flagship' | 'standard' | 'small';

export interface ParsedModelVersion {
  family: string;
  sizeClass: ModelSizeClass;
  version: readonly [number, number, number];
}

const SMALL_VARIANT_TOKENS = new Set([
  'mini',
  'flash',
  'lite',
  'nano',
  'tiny',
  'micro',
  'small',
  'lightning',
  'haiku',
  'instant',
  'xs',
]);

const FLAGSHIP_VARIANT_TOKENS = new Set([
  'ultra',
  'super',
  'pro',
  'max',
  'opus',
  'large',
  'heavy',
  'plus',
  'argon',
  'astra',
  'sol',
]);

interface FamilyRule {
  family: string;
  pattern: RegExp;
  forcedSizeClass?: ModelSizeClass;
}

const FAMILY_RULES: readonly FamilyRule[] = [
  // Claude sub-families (supports claude-sonnet-5.5, claude-sonnet-4-6, claude-4.6-sonnet)
  { family: 'claude-opus', pattern: /\bclaude[-_]?opus(?:[-_](?:v)?(\d+(?:[.-]\d+){0,2}))?\b|\bclaude[-_](?:v)?(\d+(?:[.-]\d+){0,2})[-_]opus\b/i, forcedSizeClass: 'flagship' },
  { family: 'claude-sonnet', pattern: /\bclaude[-_]?sonnet(?:[-_](?:v)?(\d+(?:[.-]\d+){0,2}))?\b|\bclaude[-_](?:v)?(\d+(?:[.-]\d+){0,2})[-_]sonnet\b/i, forcedSizeClass: 'standard' },
  { family: 'claude-haiku', pattern: /\bclaude[-_]?haiku(?:[-_](?:v)?(\d+(?:[.-]\d+){0,2}))?\b|\bclaude[-_](?:v)?(\d+(?:[.-]\d+){0,2})[-_]haiku\b/i, forcedSizeClass: 'small' },

  // GPT sub-families (gpt-5.3-codex vs gpt-5.1-codex; gpt-5.2 vs gpt-4o)
  { family: 'gpt-codex', pattern: /\bgpt[-_]?(\d+(?:\.\d+){0,2})[a-z]?[-_][a-z0-9_-]*codex\b|\bgpt[-_]?(\d+(?:\.\d+){0,2})[-_]codex\b/i },
  { family: 'gpt-oss', pattern: /\bgpt[-_]?oss(?:[-_]?v?(\d+(?:\.\d+){0,2}))?\b/i },
  { family: 'gpt', pattern: /\bgpt[-_]?(\d+(?:\.\d+){0,2})(?:o\b|(?=$|[-_]))/i },

  // NVIDIA Nemotron (nemotron-3.5-super-vl, nemotron-3-ultra-550b-a55b, nemotron-4-340b, nemotron-nano-3)
  { family: 'nemotron', pattern: /\bnemotron[-_](?:nano[-_])?(?:v)?(\d+(?:\.\d+){0,2})\b/i },

  // DeepSeek (deepseek-v4.1-flash, deepseek-v4-pro, deepseek-v3.2, deepseek-r1)
  { family: 'deepseek-r', pattern: /\bdeepseek[-_]?r(\d+(?:\.\d+){0,2})\b/i },
  { family: 'deepseek', pattern: /\bdeepseek[-_]?v(\d+(?:\.\d+){0,2})\b/i },

  // Qwen (qwen3.8-27b, qwen3.6-plus, qwen2.5-coder-32b, qwen-3-coder)
  { family: 'qwen-coder', pattern: /\bqwen[-_]?(\d+(?:\.\d+){0,2})[-_][a-z0-9._-]*coder\b/i },
  { family: 'qwen', pattern: /\bqwen[-_]?(\d+(?:\.\d+){0,2})\b/i },

  // Google Gemini & Gemma
  { family: 'gemini', pattern: /\bgemini[-_]?(\d+(?:\.\d+){0,2})\b/i },
  { family: 'codegemma', pattern: /\bcodegemma[-_]?(\d+(?:\.\d+){0,2})\b/i },
  { family: 'gemma', pattern: /\bgemma[-_]?(\d+(?:\.\d+){0,2})\b/i },

  // Zhipu GLM
  { family: 'glm', pattern: /\bglm[-_]?(\d+(?:\.\d+){0,2})\b/i },

  // Meta Llama
  { family: 'llama', pattern: /\bllama[-_]?(\d+(?:\.\d+){0,2})\b/i },

  // MiniMax (minimax-m3.1-flash, minimax-m3, minimax-m2.5)
  { family: 'minimax', pattern: /\bminimax[-_]?m(\d+(?:\.\d+){0,2})\b/i },

  // Moonshot Kimi (kimi-k3, kimi-k2.7-code, kimi-k2.6)
  { family: 'kimi', pattern: /\bkimi[-_]?k(\d+(?:\.\d+){0,2})\b/i },

  // xAI Grok
  { family: 'grok', pattern: /\bgrok[-_]?(\d+(?:\.\d+){0,2})\b/i },

  // Mistral
  { family: 'mistral', pattern: /\bmistral(?:[-_](?:large|small|medium|nemo))?[-_]?(\d+(?:\.\d+){0,2})\b/i },

  // Xiaomi MiMo
  { family: 'mimo', pattern: /\bmimo[-_]?v(\d+(?:\.\d+){0,2})\b/i },

  // InclusionAI Ling
  { family: 'ling', pattern: /\bling[-_]?(\d+(?:\.\d+){0,2})\b/i },

  // Tencent Hunyuan / Hy
  { family: 'hy', pattern: /\bhy[-_]?(\d+(?:\.\d+){0,2})\b/i },

  // Baidu ERNIE
  { family: 'ernie', pattern: /\bernie[-_]?(\d+(?:\.\d+){0,2})\b/i },

  // StepFun Step
  { family: 'step', pattern: /\bstep[-_]?(\d+(?:\.\d+){0,2})\b/i },

  // Additional families present in live catalogs
  { family: 'muse-spark', pattern: /\bmuse[-_]spark[-_]?(\d+(?:\.\d+){0,2})\b/i },
  { family: 'flint', pattern: /\bflint[-_]?v(\d+(?:\.\d+){0,2})\b/i },
  { family: 'jev', pattern: /\bjev[-_]?(\d+(?:\.\d+){0,2})\b/i },
  { family: 'longcat', pattern: /\blongcat[-_]?(\d+(?:\.\d+){0,2})\b/i },
  { family: 'laguna', pattern: /\blaguna[-_](?:xs[-_.])?(\d+(?:\.\d+){0,2})\b/i },
  { family: 'lfm', pattern: /\blfm[-_]?(\d+(?:\.\d+){0,2})\b/i },
];

function normalizeModelSlug(modelId: string): string {
  const lower = modelId.trim().toLowerCase();
  const lastSlash = lower.lastIndexOf('/');
  let slug = lastSlash >= 0 ? lower.slice(lastSlash + 1) : lower;

  // Strip :free, :beta, :extended, -free suffixes
  slug = slug.replace(/:[a-z0-9._-]+$/i, '');
  slug = slug.replace(/-free$/i, '');

  // Strip explicit dates: YYYYMMDD, MM-YYYY, YYYY-MM, YYYY, and 4-digit MMDD release tags (-0528, -0731, -1017)
  slug = slug.replace(/(?:^|[-_])(?:19|20)\d{2}(?:[-_]?\d{2}(?:[-_]?\d{2})?)?(?=$|[-_])/g, '');
  slug = slug.replace(/(?:^|[-_])(?:0[1-9]|1[0-2])[-_](?:19|20)\d{2}(?=$|[-_])/g, '');
  slug = slug.replace(/(?:^|[-_])(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])(?:free)?(?=$|[-_])/g, '');

  // Strip MoE expert / quantization / context tokens: a55b, 16e, fp8, nvfp4, bf16, int4, q4, 8k, 128k
  slug = slug.replace(/(?:^|[-_])(?:a\d+(?:\.\d+)?[bm]|\d+e|nvfp\d+|fp\d+|bf\d+|int\d+|q\d+(?:_[a-z0-9]+)?|\d+k|awq|gptq)(?=$|[-_])/g, '');

  return slug;
}

function extractParamBillions(slug: string): number | null {
  const match = slug.match(/(?:^|[-_])(\d+(?:\.\d+)?)([bmt])(?=$|[-_])/i);
  if (!match) return null;
  const num = parseFloat(match[1]!);
  if (!Number.isFinite(num)) return null;
  const unit = match[2]!.toLowerCase();
  if (unit === 't') return num * 1000;
  if (unit === 'm') return num / 1000;
  return num;
}

function classifySizeClass(slug: string, forced?: ModelSizeClass): ModelSizeClass {
  if (forced) return forced;

  const tokens = slug.split(/[-_]+/).filter(Boolean);
  let hasSmall = false;
  let hasFlagship = false;

  for (const tok of tokens) {
    if (SMALL_VARIANT_TOKENS.has(tok)) hasSmall = true;
    if (FLAGSHIP_VARIANT_TOKENS.has(tok)) hasFlagship = true;
  }

  if (hasSmall) return 'small';
  if (hasFlagship) return 'flagship';

  // Small-parameter guard: <= 9B dense models (e.g. llama-3.2-3b, llama-3.1-8b)
  // are classified as small so llama-3.2-3b never outranks llama-3.1-70b.
  const paramsB = extractParamBillions(slug);
  if (paramsB !== null && paramsB <= 9) {
    return 'small';
  }

  return 'standard';
}

function parseVersionTuple(raw: string): readonly [number, number, number] | null {
  const parts = raw
    .split(/[.-]/)
    .map((p) => parseInt(p, 10))
    .filter((n) => Number.isFinite(n) && n >= 0);

  if (parts.length === 0) return null;
  if (parts[0]! >= 50) return null;

  return [parts[0] ?? 0, parts[1] ?? 0, parts[2] ?? 0];
}

/**
 * Parse a model ID into { family, sizeClass, version } for intra-family
 * version comparison. Returns null when no reliable family/version exists.
 */
export function parseModelFamilyVersion(modelId: string): ParsedModelVersion | null {
  const slug = normalizeModelSlug(modelId);
  if (!slug) return null;

  const slugWithoutParams = slug.replace(/(?:^|[-_])\d+(?:\.\d+)?[bmt](?=$|[-_])/g, '');

  for (const rule of FAMILY_RULES) {
    const match = slugWithoutParams.match(rule.pattern);
    if (!match) continue;
    const rawVer = match[1] ?? match[2];
    if (!rawVer) return null;
    const version = parseVersionTuple(rawVer);
    if (!version) return null;

    return {
      family: rule.family,
      sizeClass: classifySizeClass(slug, rule.forcedSizeClass),
      version,
    };
  }

  return null;
}

/**
 * Compare two models by intra-family semantic version.
 * Returns < 0 if idA is newer, > 0 if idB is newer, 0 otherwise.
 */
export function compareSameFamilyVersion(idA: string, idB: string): number {
  const a = parseModelFamilyVersion(idA);
  const b = parseModelFamilyVersion(idB);
  if (!a || !b) return 0;
  if (a.family !== b.family) return 0;
  if (a.sizeClass !== b.sizeClass) return 0;

  for (let i = 0; i < 3; i++) {
    if (a.version[i]! !== b.version[i]!) {
      return b.version[i]! - a.version[i]!;
    }
  }
  return 0;
}

/**
 * Slot-preserving intra-family version ordering pass.
 *
 * Within each equivalence group defined by groupKeyFn, finds models sharing
 * the same (family, sizeClass) and places them back into their exact occupied
 * slots sorted by semantic version descending (preserving existing order on
 * version ties). Guaranteed cycle-free and 100% idempotent.
 */
export function applyIntraFamilyVersionOrder(
  items: readonly ModelRankItem[],
  groupKeyFn: (item: ModelRankItem) => string
): ModelRankItem[] {
  const result = [...items];
  const buckets = new Map<string, number[]>();

  for (let i = 0; i < result.length; i++) {
    const item = result[i]!;
    const parsed = parseModelFamilyVersion(item.id);
    if (!parsed) continue;
    const key = `${groupKeyFn(item)}::${parsed.family}::${parsed.sizeClass}`;
    let indices = buckets.get(key);
    if (!indices) {
      indices = [];
      buckets.set(key, indices);
    }
    indices.push(i);
  }

  for (const indices of buckets.values()) {
    if (indices.length < 2) continue;

    const entries = indices.map((slotIdx, order) => ({
      item: result[slotIdx]!,
      version: parseModelFamilyVersion(result[slotIdx]!.id)!.version,
      order,
    }));

    entries.sort((x, y) => {
      for (let k = 0; k < 3; k++) {
        if (x.version[k]! !== y.version[k]!) {
          return y.version[k]! - x.version[k]!;
        }
      }
      return x.order - y.order;
    });

    for (let j = 0; j < indices.length; j++) {
      result[indices[j]!] = entries[j]!.item;
    }
  }

  return result;
}
