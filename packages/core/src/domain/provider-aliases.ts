/**
 * packages/core/src/domain/provider-aliases.ts
 *
 * Single source of truth for public provider alias normalization across
 * @routersync/core and @routersync/cli (C75 §4.1).
 *
 * Strictly public providers only (zero private gateway names).
 */

export const PUBLIC_PROVIDER_CANONICAL_MAP: Readonly<Record<string, string>> = Object.freeze({
  // Hugging Face public prefixes & inference/hub variants
  huggingface: 'huggingface',
  hf: 'huggingface',
  'hugging-face': 'huggingface',
  'hf-inference': 'huggingface',
  'huggingface-inference': 'huggingface',
  'hf-hub': 'huggingface',
  'huggingface-hub': 'huggingface',

  // Google / Gemini
  gemini: 'gemini',
  google: 'gemini',

  // OpenAI
  openai: 'openai',
  oai: 'openai',

  // Anthropic
  anthropic: 'anthropic',
  claude: 'anthropic',

  // OpenRouter
  openrouter: 'openrouter',
  or: 'openrouter',

  // OpenCode Zen & OpenCode Go
  opencode: 'opencode',
  oc: 'opencode',
  ocz: 'opencode',
  'opencode-zen': 'opencode',
  'opencode-go': 'opencode-go',
  ocg: 'opencode-go',

  // NVIDIA
  nvidia: 'nvidia',
  nv: 'nvidia',

  // Cloudflare Workers AI
  'cloudflare-ai': 'cloudflare-ai',
  cf: 'cloudflare-ai',

  // Together AI
  together: 'together',
  togetherai: 'together',
  'together-ai': 'together',

  // Fireworks AI
  fireworks: 'fireworks',
  'fireworks-ai': 'fireworks',
  fireworksai: 'fireworks',

  // xAI
  xai: 'xai',
  grok: 'xai',

  // Qwen / Alibaba DashScope
  qwen: 'qwen',
  alibaba: 'qwen',
  dashscope: 'qwen',

  // Moonshot / Kimi
  moonshot: 'moonshot',
  kimi: 'moonshot',

  // Zhipu / GLM
  zhipu: 'zhipu',
  glm: 'zhipu',
});

const EQUIVALENT_GROUP_BY_CANONICAL: Readonly<Record<string, readonly string[]>> = Object.freeze({
  huggingface: Object.freeze([
    'huggingface',
    'hf',
    'hugging-face',
    'hugging_face',
    'hf-inference',
    'huggingface-inference',
    'hf-hub',
    'huggingface-hub',
  ]),
  gemini: Object.freeze(['gemini', 'google']),
  openai: Object.freeze(['openai', 'oai']),
  anthropic: Object.freeze(['anthropic', 'claude']),
  openrouter: Object.freeze(['openrouter', 'or']),
  opencode: Object.freeze(['opencode', 'oc', 'ocz', 'opencode-zen']),
  'opencode-go': Object.freeze(['opencode-go', 'ocg']),
  nvidia: Object.freeze(['nvidia', 'nv']),
  'cloudflare-ai': Object.freeze(['cloudflare-ai', 'cf']),
  together: Object.freeze(['together', 'togetherai', 'together-ai']),
  fireworks: Object.freeze(['fireworks', 'fireworks-ai', 'fireworksai']),
  xai: Object.freeze(['xai', 'grok']),
  qwen: Object.freeze(['qwen', 'alibaba', 'dashscope']),
  moonshot: Object.freeze(['moonshot', 'kimi']),
  zhipu: Object.freeze(['zhipu', 'glm']),
});

/**
 * Normalize morphological form of a provider token:
 * trim, lowercase, convert whitespace/underscores to '-', and collapse repeated '-'.
 */
export function normalizeProviderToken(raw: string): string {
  if (typeof raw !== 'string') return '';
  return raw
    .trim()
    .toLowerCase()
    .replace(/[\s_]+/g, '-')
    .replace(/-+/g, '-');
}

/**
 * Resolve any public provider alias variant to its canonical provider ID
 * (e.g. 'hf' | 'hugging-face' | 'Hugging_Face' | 'HuggingFace' -> 'huggingface').
 */
export function canonicalProviderId(raw: string): string {
  const norm = normalizeProviderToken(raw);
  if (!norm) return '';
  return PUBLIC_PROVIDER_CANONICAL_MAP[norm] ?? norm;
}

/**
 * Return deterministic equivalent lookup keys in priority order:
 * exact trimmed input -> lowercased input -> normalized token -> canonical group aliases.
 */
export function equivalentProviderKeys(raw: string): readonly string[] {
  if (typeof raw !== 'string') return [];
  const trimmed = raw.trim();
  if (!trimmed) return [];

  const lower = trimmed.toLowerCase();
  const norm = normalizeProviderToken(trimmed);
  const canon = canonicalProviderId(trimmed);

  const out: string[] = [];
  const pushUnique = (candidate: string): void => {
    if (candidate && !out.includes(candidate)) {
      out.push(candidate);
    }
  };

  pushUnique(trimmed);
  pushUnique(lower);
  pushUnique(norm);
  pushUnique(canon);

  const group = EQUIVALENT_GROUP_BY_CANONICAL[canon];
  if (group) {
    for (const alias of group) {
      pushUnique(alias);
    }
  }

  return out;
}

function isReadonlyMap<T>(
  source: Readonly<Record<string, T>> | ReadonlyMap<string, T>
): source is ReadonlyMap<string, T> {
  return source instanceof Map || (typeof (source as ReadonlyMap<string, T>).get === 'function' && typeof (source as ReadonlyMap<string, T>).entries === 'function');
}

/**
 * Safe bidirectional lookup across a Record or Map using equivalentProviderKeys(rawProvider),
 * with a case/underscore-insensitive fallback scan when a custom-cased key is present.
 */
export function lookupByProviderAlias<T>(
  source: Readonly<Record<string, T>> | ReadonlyMap<string, T> | undefined,
  rawProvider: string
): T | undefined {
  if (!source || typeof rawProvider !== 'string' || rawProvider.trim().length === 0) {
    return undefined;
  }

  const candidates = equivalentProviderKeys(rawProvider);
  if (isReadonlyMap(source)) {
    for (const key of candidates) {
      const val = source.get(key);
      if (val !== undefined) return val;
    }
    const targetNormSet = new Set(candidates.map((c) => normalizeProviderToken(c)));
    for (const [k, val] of source.entries()) {
      if (val !== undefined && targetNormSet.has(normalizeProviderToken(k))) {
        return val;
      }
    }
    return undefined;
  }

  for (const key of candidates) {
    if (Object.prototype.hasOwnProperty.call(source, key)) {
      const val = source[key];
      if (val !== undefined) return val;
    }
  }

  const targetNormSet = new Set(candidates.map((c) => normalizeProviderToken(c)));
  for (const [k, val] of Object.entries(source)) {
    if (val !== undefined && targetNormSet.has(normalizeProviderToken(k))) {
      return val;
    }
  }
  return undefined;
}
