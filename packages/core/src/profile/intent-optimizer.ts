import { sanitizeUntrustedString } from '../domain/sanitize.js';
import type { ModelInfo } from '../domain/schema.js';

export type IntentTaskFocus = 'coding' | 'agent' | 'reasoning' | 'fast' | 'general';
export type IntentSizeClass = 'flagship' | 'standard' | 'small';
type U<T> = T | undefined;
export interface IntentOptimizationRequest {
  query?: U<string>; comboName?: U<string>;
  routerKind?: U<'9router' | 'omniroute' | 'litellm'>;
  freeOnly?: U<boolean>; minContextTokens?: U<number>; maxModels?: U<number>;
  allowedProviders?: U<readonly string[]>; blockedProviders?: U<readonly string[]>;
  requiredModalities?: U<readonly string[]>; taskFocus?: U<IntentTaskFocus>;
}

const AL: Record<string, string> = {
  claude: 'anthropic', google: 'gemini', gpt: 'openai',
  nemotron: 'nvidia', llama: 'meta', grok: 'xai',
};
const PV = /anthropic|claude|gemini|google|openai|gpt|openrouter|groq|deepseek|mistral|nvidia|nemotron|qwen|meta|llama|xai|grok/gi;
const SM = /\b(?:mini|flash|lite|nano|tiny|small|lightning|haiku|instant)\b/;
const FG = /\b(?:ultra|super|pro|max|opus|large|heavy|plus)\b/;
const NC = /\b(?:embed|tts|whisper|moderation|rerank|dall-e|flux|imagen|toolcall)/i;
const cp = (p: string): string => AL[p.trim().toLowerCase()] ?? p.trim().toLowerCase();

export function parseIntentQuery(r: IntentOptimizationRequest = {}) {
  const q = (r.query ?? '').trim(), blk = new Set((r.blockedProviders ?? []).map(cp));
  const neg = new RegExp(`\\b(?:no|without|exclude|block|not)\\s+(${PV.source})\\b`, 'gi');
  const pos = q.replace(neg, (_m, p: string) => (blk.add(cp(p)), ' '));
  const raw = r.allowedProviders?.length
    ? r.allowedProviders.map(cp)
    : [...pos.matchAll(PV)].map((m) => cp(m[0]));
  const ctx = Math.max(0, ...[...q.matchAll(/\b(\d+(?:\.\d+)?)\s*([km])\b/gi)].map(
    ([, d, u]) => (u!.toLowerCase() === 'm' ? Math.round(+d! * 1e6) : +d! >= 8 ? Math.round(+d! * 1e3) : 0)
  ));
  const mods = new Set((r.requiredModalities ?? []).map((x) => x.trim().toLowerCase()));
  if (/\b(?:vision|image|multimodal)\b/i.test(q)) mods.add('image');
  if (/\b(?:audio|voice)\b/i.test(q)) mods.add('audio');
  const taskFocus: IntentTaskFocus = r.taskFocus ?? (
    /\b(?:cod(?:ing|er?|ex)|debug|refactor|python|typescript|dev)/i.test(q) ? 'coding'
      : /\b(?:agent|tool|mcp|workflow)/i.test(q) ? 'agent'
      : /\b(?:reason|math|logic|think|deep)/i.test(q) ? 'reasoning'
      : /\b(?:fast|quick|speed|instant)/i.test(q) ? 'fast' : 'general'
  );
  return {
    freeOnly: r.freeOnly ?? (/\b(?:free|zero-cost|mi[eễ]n\s*ph[ií])\b|\$0\b/i.test(q)),
    allowedProviders: [...new Set(raw.filter((p) => p && !blk.has(p)))],
    blockedProviders: [...blk].filter(Boolean),
    minContextTokens: r.minContextTokens ?? ctx,
    requiredModalities: [...mods].filter(Boolean),
    taskFocus,
  };
}
export type ParsedIntentConstraints = ReturnType<typeof parseIntentQuery>;

function meta(id: string): [IntentSizeClass, string | null, readonly [number, number, number] | null] {
  const s = id.toLowerCase().split('/').pop()!.replace(/:[\w.-]+$|-free$/g, '')
    .replace(/[-_](?:20\d[\d_-]*|a\d+(?:\.\d+)?[bm]|(?:nv)?fp\d+|\d+k)(?=$|[-_])/g, '');
  const pm = s.match(/(?:^|[-_])(\d+(?:\.\d+)?)([bmt])(?=$|[-_])/);
  const pb = pm ? +pm[1]! * (pm[2] === 't' ? 1e3 : pm[2] === 'm' ? 1e-3 : 1) : null;
  const sc: IntentSizeClass = SM.test(s) || (pb !== null && pb <= 9) ? 'small' : FG.test(s) ? 'flagship' : 'standard';
  const m = s.replace(/(?:^|[-_])\d+(?:\.\d+)?[bmt](?=$|[-_])/g, '').match(
    /\b(claude[-_](?:opus|sonnet|haiku)|gpt|qwen|gemini|gemma|deepseek|nemotron|llama|glm|kimi|minimax|grok|mistral|flint|lfm|muse)(?:-[a-z]+)?[-_]?([rv](?=\d)|[vkm])?(\d+(?:[.-]\d+){0,2})(?:[-_][\w.-]*(codex|coder))?\b/
  );
  if (!m) return [sc, null, null];
  const n = m[3]!.split(/[.-]/).map(Number);
  const fam = `${m[1]!.replace('_', '-')}${m[4] ? `-${m[4]}` : m[2] === 'r' || m[2] === 'v' ? `-${m[2]}` : ''}`;
  return [sc, fam, n[0]! < 50 ? [n[0] ?? 0, n[1] ?? 0, n[2] ?? 0] : null];
}

export function optimizeComboForIntent(list: readonly ModelInfo[], req: IntentOptimizationRequest = {}) {
  const cs = parseIntentQuery(req), { freeOnly, allowedProviders: alw, blockedProviders: blk, minContextTokens: minC, requiredModalities: rMod, taskFocus: f } = cs;
  const cn = sanitizeUntrustedString((req.comboName ?? 'default-combo').trim(), 120) || 'default-combo', jn = JSON.stringify(cn), seen = new Set<string>();
  const out = list.flatMap((m) => {
    if (!m.id || seen.has(m.id) || m.status === 'dead' || m.status === 'quarantined' || NC.test(m.id)) return [];
    seen.add(m.id);
    const p = cp(m.provider), vp = m.id.includes('/') ? cp(m.id.split('/')[0]!) : p, c = m.capabilities, ctx = m.contextLength ?? 0;
    if (blk.includes(p) || blk.includes(vp) || (alw.length && !alw.includes(p) && !alw.includes(vp))) return [];
    if ((freeOnly && !(m.pricing?.promptCostPerToken === 0 && m.pricing?.completionCostPerToken === 0)) || (minC > 0 && ctx < minC)) return [];
    const mm = (m.modalities ?? []).map((x) => x.toLowerCase());
    if (!rMod.every((rm) => rm === 'text' ? !mm.length || mm.includes('text') : rm === 'image' || rm === 'vision' ? mm.includes('image') || mm.includes('vision') || c?.vision === true : mm.includes(rm))) return [];
    const [sizeClass, family, version] = meta(m.id), id = m.id.toLowerCase(), fc = c?.functionCalling ? 15 : 0, rs = c?.reasoning ? 15 : 0, big = ctx >= 128_000 ? 15 : 0;
    const score = f === 'coding' ? (/\b(?:cod(?:er?|ex)|claude|deepseek)\b/.test(id) ? 40 : 0) + fc + rs
      : f === 'agent' ? fc * 2 + rs + big
      : f === 'reasoning' ? (rs || /\b(?:r1|qwq|reason|think|o[134]|opus|pro|ultra)\b/.test(id) ? 45 : 0) + big
      : f === 'fast' ? (c?.streaming ? 30 : 0) + (SM.test(id) || p === 'groq' ? 20 : 0)
      : fc + rs + (c?.vision ? 10 : 0) + (c?.streaming ? 10 : 0);
    return [{ id: m.id, provider: m.provider, sizeClass, family, version, score, ctx }];
  });
  const sr = { flagship: 3, standard: 2, small: 1 }, pr = (p: string): number => (!alw.length ? 0 : (alw.indexOf(cp(p)) + 1) || 99);
  out.sort((a, b) => sr[b.sizeClass] - sr[a.sizeClass] || pr(a.provider) - pr(b.provider) || b.score - a.score || b.ctx - a.ctx || a.id.localeCompare(b.id));
  const bks = new Map<string, number[]>();
  out.forEach((c, i) => { if (c.family && c.version) bks.set(`${c.family}:${c.sizeClass}`, [...(bks.get(`${c.family}:${c.sizeClass}`) ?? []), i]); });
  for (const sl of bks.values()) if (sl.length > 1) {
    const s = sl.map((i, o) => ({ c: out[i]!, o })).sort((x, y) => y.c.version![0] - x.c.version![0] || y.c.version![1] - x.c.version![1] || y.c.version![2] - x.c.version![2] || x.o - y.o);
    sl.forEach((slot, j) => { out[slot] = s[j]!.c; });
  }
  const rc = out.slice(0, Math.max(2, Math.min(50, Math.trunc(req.maxModels ?? 12)))).map(({ ctx: _c, ...r }) => r), rec = rc.map((c) => c.id);
  const rk = req.routerKind ?? '9router', wl = f === 'fast' || f === 'general' ? 'general-chat' : f, st = rk === 'omniroute' ? 'priority' : rk === 'litellm' ? 'fallbacks' : 'fallback';
  return {
    comboName: cn, constraints: cs, recommendedModels: rec, rankedCandidates: rc, invariantI3Satisfied: rec.length >= 2,
    overrides: {
      profileYamlSnippet: `general:\n  workload: ${wl}\n  costPreference: ${freeOnly ? 'free-only' : 'performance-first'}\n  preferredProviders: [${alw.join(', ')}]\n  excludedProviders: [${blk.join(', ')}]\ncombos:\n  - targetCombo: ${jn}\n    strategy: ${st}\n    minSteps: 2\n    freeOnly: ${freeOnly}`,
      rankingYamlSnippet: ['comboOverrides:', `  ${jn}:`, ...(alw.length ? [`    providerPriority: [${alw.join(', ')}]`] : []), ...(rec.length ? ['    tierRules:', '      tier1:', ...rec.slice(0, 5).map((id) => `        - ${JSON.stringify(id)}`)] : [])].join('\n'),
    },
    readOnly: true as const, directDbWrites: 0 as const, llmCalls: 0 as const,
  };
}
export type IntentOptimizationResult = ReturnType<typeof optimizeComboForIntent>;
export type RankedIntentCandidate = IntentOptimizationResult['rankedCandidates'][number];
