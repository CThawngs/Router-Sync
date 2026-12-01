/**
 * packages/cli/test/rank-combo-overrides.test.ts
 *
 * Wave 2: per-combo ranking overrides + providerPriority.
 * Covers:
 *  - providerPriority criterion ordering (lower index wins; unlisted last)
 *  - demoteProviders strictly at the bottom tail, even when listed first
 *   in providerPriority
 *  - comboOverrides producing distinct orders for 9Router-Dev vs 9Router-Agent
 *   (exact name + prefix glob)
 *  - Backward compatibility with a legacy ranking.yaml
 *  - Invariant I3 (>= 2 steps) and the 10% shrink cap preserved
 */

import { describe, it, expect } from 'vitest';
import { rankComboModels, resolveComboConfig } from '../src/rank/ranker.js';
import { rankingConfigSchema } from '../src/rank/config.js';

const MODELS = [
  'openrouter/meta-llama/llama-3.3-70b:free',
  'gemini/gemini-4-argon:free',
  'oc/glm-5.3-flash-free',
  'nvidia/nvidia/nemotron-4-340b:free',
  'mystery/obscure-model:free',
];

function baseConfig(overrides: Parameters<typeof rankingConfigSchema.parse>[0] = {}) {
  return rankingConfigSchema.parse({
    blacklist: [],
    demoteProviders: ['nvidia'],
    providerPriority: ['openrouter', 'oc', 'ocz', 'groq', 'gemini', 'kira', 'cf'],
    tierRules: {},
    criteria: [
      { id: 'tierHierarchy', name: 'Tier', priority: 1 },
      { id: 'providerPriority', name: 'Provider priority', priority: 2 },
    ],
    modelScores: [],
    interleaving: { enabled: false, applyToTiers: [99], preserveUnratedOrder: true },
    ...overrides,
  });
}

describe('providerPriority criterion ordering', () => {
  it('ranks lower providerPriority index first, unlisted providers after listed ones', () => {
    const config = baseConfig({ providerPriority: ['openrouter', 'gemini'] });
    const res = rankComboModels('dev', '9router', MODELS, config);
    expect(res.droppedCount).toBe(0);
    const ids = res.rankedModels.map((m) => m.id);
    expect(ids[0]).toBe('openrouter/meta-llama/llama-3.3-70b:free');
    expect(ids[1]).toBe('gemini/gemini-4-argon:free');
    // unlisted providers (mystery) sort after listed ones
    expect(ids.indexOf('mystery/obscure-model:free')).toBeGreaterThan(ids.indexOf('gemini/gemini-4-argon:free'));
  });
});

describe('demoteProviders strictly at bottom tail', () => {
  it('keeps demoted providers at the tail even when listed first in providerPriority', () => {
    const config = baseConfig({ providerPriority: ['nvidia', 'openrouter'] });
    const res = rankComboModels('dev', '9router', MODELS, config);
    const ids = res.rankedModels.map((m) => m.id);
    const nvidiaIdx = ids.indexOf('nvidia/nvidia/nemotron-4-340b:free');
    expect(nvidiaIdx).toBe(ids.length - 1);
    // every non-demoted model must rank ahead of the demoted one
    for (const id of ids) {
      if (id.startsWith('nvidia/')) continue;
      expect(ids.indexOf(id)).toBeLessThan(nvidiaIdx);
    }
  });

  it('demotes nvidia even with empty tier rules (all unrated)', () => {
    const config = baseConfig({ tierRules: {} });
    const res = rankComboModels('dev', '9router', MODELS, config);
    const ids = res.rankedModels.map((m) => m.id);
    expect(ids.at(-1)).toBe('nvidia/nvidia/nemotron-4-340b:free');
  });
});

describe('comboOverrides', () => {
  const overrideConfig = baseConfig({
    comboOverrides: {
      '9Router-Dev': { providerPriority: ['openrouter'] },
      '9Router-Agent': { providerPriority: ['oc', 'openrouter', 'gemini'] },
    },
  });

  it('produces distinct top-1 orders for 9Router-Dev vs 9Router-Agent', () => {
    const dev = rankComboModels('9Router-Dev', '9router', MODELS, overrideConfig);
    const agent = rankComboModels('9Router-Agent', '9router', MODELS, overrideConfig);
    expect(dev.rankedModels[0]?.id).toBe('openrouter/meta-llama/llama-3.3-70b:free');
    expect(agent.rankedModels[0]?.id).toBe('oc/glm-5.3-flash-free');
    expect(dev.top15After).not.toEqual(agent.top15After);
  });

  it('matches prefix glob keys (e.g. "9Router-*")', () => {
    const config = baseConfig({
      comboOverrides: {
        '9Router-*': { demoteProviders: ['gemini'] },
      },
    });
    const dev = rankComboModels('9Router-Dev', '9router', MODELS, config);
    const ids = dev.rankedModels.map((m) => m.id);
    expect(ids.at(-1)).toBe('gemini/gemini-4-argon:free');
  });

  it('blacklist merges additively with config blacklist', () => {
    const config = baseConfig({
      blacklist: ['mystery/obscure-model:free'],
      comboOverrides: {
        '9Router-Dev': { blacklist: ['oc/glm-5.3-flash-free'] },
      },
    });
    const dev = rankComboModels('9Router-Dev', '9router', MODELS, config);
    const ids = dev.rankedModels.map((m) => m.id);
    expect(ids).not.toContain('mystery/obscure-model:free');
    expect(ids).not.toContain('oc/glm-5.3-flash-free');
    expect(dev.droppedCount).toBe(2);
  });
});

describe('backward compatibility with legacy ranking.yaml', () => {
  it('config without providerPriority / comboOverrides keys behaves identically to explicit-empty', () => {
    const legacy = rankingConfigSchema.parse({
      blacklist: [],
      demoteProviders: ['nvidia'],
      criteria: [
        { id: 'tierHierarchy', name: 'Tier', priority: 1 },
        { id: 'providerPriority', name: 'Provider priority', priority: 2 },
      ],
      tierRules: {},
      modelScores: [],
      interleaving: { enabled: false, applyToTiers: [99], preserveUnratedOrder: true },
    });
    const modern = rankingConfigSchema.parse({
      ...legacy,
      providerPriority: [],
      comboOverrides: {},
    });
    expect(legacy.providerPriority).toEqual([]);
    expect(legacy.comboOverrides).toEqual({});
    const a = rankComboModels('dev', '9router', MODELS, legacy);
    const b = rankComboModels('dev', '9router', MODELS, modern);
    expect(a.top15After).toEqual(b.top15After);
    expect(a.droppedCount).toBe(b.droppedCount);
    expect(resolveComboConfig('any-combo', legacy)).toBe(legacy);
  });
});

describe('Invariant I3 and shrink cap with overrides', () => {
  it('keeps at least 2 steps and preserves the shrink cap', () => {
    const ten = Array.from({ length: 10 }, (_, i) => `dropme/model-${i}:free`);
    const config = baseConfig({ blacklist: ten.slice(0, 8) });
    const res = rankComboModels('shrink', '9router', ten, config, { maxShrinkRatio: 0.10 });
    expect(res.retainedCount).toBeGreaterThanOrEqual(2);
    expect(res.shrinkCappedCount).toBeGreaterThan(0);
  });

  it('throws Invariant I3 when fewer than 2 steps survive', () => {
    const config = baseConfig({ blacklist: MODELS.slice(0, 4) });
    expect(() => rankComboModels('fragile', '9router', MODELS, config)).toThrow(
      /INVARIANT VIOLATION I3/
    );
  });
});
