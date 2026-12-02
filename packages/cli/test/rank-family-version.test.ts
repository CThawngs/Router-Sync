/**
 * packages/cli/test/rank-family-version.test.ts
 *
 * Tests for intra-family semantic version ordering (familyVersion criterion):
 * - Same family + same sizeClass -> newer version ranks first
 *   (claude-sonnet 5.5 > 4.6, nemotron-3.5-super-vl > nemotron-3-ultra)
 * - Cross-family isolation (never compares version numbers across families)
 * - Small/lightweight variant guard (flash/mini/lite/nano/lightning/<=9B
 *   never auto-beats flagship/standard variants of an older version)
 * - Non-version number immunity (70b, 550b, a55b, 2.4t, 0528, 0731, 2026, fp8, 4o)
 * - Cycle-free slot-preserving ordering and 100% re-rank idempotency
 */

import { describe, it, expect } from 'vitest';
import {
  parseModelFamilyVersion,
  compareSameFamilyVersion,
} from '../src/rank/model-version.js';
import { rankComboModels } from '../src/rank/ranker.js';
import { rankingConfigSchema } from '../src/rank/config.js';

describe('parseModelFamilyVersion', () => {
  it('parses Claude sub-families and handles hyphenated vs dotted minor versions', () => {
    expect(parseModelFamilyVersion('anthropic/claude-sonnet-5.5')).toEqual({
      family: 'claude-sonnet',
      sizeClass: 'standard',
      version: [5, 5, 0],
    });
    expect(parseModelFamilyVersion('ocz/claude-sonnet-4-6')).toEqual({
      family: 'claude-sonnet',
      sizeClass: 'standard',
      version: [4, 6, 0],
    });
    expect(parseModelFamilyVersion('ocz/claude-opus-4-8')).toEqual({
      family: 'claude-opus',
      sizeClass: 'flagship',
      version: [4, 8, 0],
    });
    expect(parseModelFamilyVersion('anthropic/claude-haiku-5.5')).toEqual({
      family: 'claude-haiku',
      sizeClass: 'small',
      version: [5, 5, 0],
    });
  });

  it('parses Nemotron flagship vs small variants while ignoring param counts', () => {
    expect(parseModelFamilyVersion('openrouter/nvidia/nemotron-3.5-super-vl:free')).toEqual({
      family: 'nemotron',
      sizeClass: 'flagship',
      version: [3, 5, 0],
    });
    expect(parseModelFamilyVersion('nvidia/nvidia/nemotron-3.5-super-vl-120b-a12b')).toEqual({
      family: 'nemotron',
      sizeClass: 'flagship',
      version: [3, 5, 0],
    });
    expect(parseModelFamilyVersion('openrouter/nvidia/nemotron-3-ultra-550b-a55b:free')).toEqual({
      family: 'nemotron',
      sizeClass: 'flagship',
      version: [3, 0, 0],
    });
    expect(parseModelFamilyVersion('openrouter/nvidia/nemotron-3.5-lightning:free')).toEqual({
      family: 'nemotron',
      sizeClass: 'small',
      version: [3, 5, 0],
    });
    expect(parseModelFamilyVersion('openrouter/nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free')).toEqual({
      family: 'nemotron',
      sizeClass: 'small',
      version: [3, 0, 0],
    });
  });

  it('ignores parameter sizes, dates, quant tags, and 4o suffix traps', () => {
    expect(parseModelFamilyVersion('hf/deepseek-ai/DeepSeek-V4.1-Flash-1017')).toEqual({
      family: 'deepseek',
      sizeClass: 'small',
      version: [4, 1, 0],
    });
    expect(parseModelFamilyVersion('cf/@cf/deepseek-ai/deepseek-v4-flash-0731')).toEqual({
      family: 'deepseek',
      sizeClass: 'small',
      version: [4, 0, 0],
    });
    expect(parseModelFamilyVersion('hf/Qwen/Qwen3.8-2.4T-A95B')).toEqual({
      family: 'qwen',
      sizeClass: 'standard',
      version: [3, 8, 0],
    });
    expect(parseModelFamilyVersion('openai/gpt-4o')).toEqual({
      family: 'gpt',
      sizeClass: 'standard',
      version: [4, 0, 0],
    });
    expect(parseModelFamilyVersion('cf/@cf/meta/llama-3.2-3b-instruct')?.sizeClass).toBe('small');
    expect(parseModelFamilyVersion('cf/@cf/meta/llama-3.1-70b-instruct-fp8-fast')?.sizeClass).toBe('standard');
    expect(parseModelFamilyVersion('cohere/command-a-plus-05-2026')).toBeNull();
  });
});

describe('compareSameFamilyVersion guardrails', () => {
  it('ranks newer versions higher within the same family and size class', () => {
    expect(compareSameFamilyVersion('anthropic/claude-sonnet-5.5', 'anthropic/claude-sonnet-4.6')).toBeLessThan(0);
    expect(
      compareSameFamilyVersion(
        'openrouter/nvidia/nemotron-3.5-super-vl:free',
        'openrouter/nvidia/nemotron-3-ultra-550b-a55b:free'
      )
    ).toBeLessThan(0);
    expect(compareSameFamilyVersion('oc/deepseek-v4.1-flash-free', 'oc/deepseek-v4-flash-free')).toBeLessThan(0);
    expect(compareSameFamilyVersion('hf/zai-org/GLM-5.3', 'cf/@cf/zai-org/glm-5.2')).toBeLessThan(0);
    expect(compareSameFamilyVersion('ocz/gpt-5.3-codex', 'ocz/gpt-5.1-codex')).toBeLessThan(0);
    expect(compareSameFamilyVersion('openai/gpt-5', 'openai/gpt-4o')).toBeLessThan(0);
    expect(compareSameFamilyVersion('oc/nemotron-3.5-lightning-free', 'oc/nemotron-3-nano-omni-free')).toBeLessThan(0);
  });

  it('never compares across different families', () => {
    expect(compareSameFamilyVersion('oc/glm-5.3-flash-free', 'oc/deepseek-v4.1-flash-free')).toBe(0);
    expect(compareSameFamilyVersion('anthropic/claude-sonnet-5.5', 'openai/gpt-4o')).toBe(0);
    expect(compareSameFamilyVersion('oc/qwen3.8-27b-free', 'oc/llama-3.3-70b-free')).toBe(0);
  });

  it('never lets a newer small/mini/flash/lightning/3B model beat an older flagship/standard model', () => {
    expect(
      compareSameFamilyVersion(
        'openrouter/nvidia/nemotron-3.5-lightning:free',
        'openrouter/nvidia/nemotron-3-ultra-550b-a55b:free'
      )
    ).toBe(0);
    expect(compareSameFamilyVersion('anthropic/claude-haiku-5.5', 'anthropic/claude-sonnet-4.6')).toBe(0);
    expect(compareSameFamilyVersion('oc/deepseek-v4.1-flash-free', 'oc/deepseek-v4-pro-free')).toBe(0);
    expect(compareSameFamilyVersion('gemini/gemini-3.8-flash', 'gemini/gemini-2.5-pro')).toBe(0);
    expect(
      compareSameFamilyVersion(
        'cf/@cf/meta/llama-3.2-3b-instruct',
        'cf/@cf/meta/llama-3.1-70b-instruct-fp8-fast'
      )
    ).toBe(0);
  });
});

describe('rankComboModels with familyVersion criterion', () => {
  const config = rankingConfigSchema.parse({
    version: 1,
    demoteProviders: ['nvidia'],
    providerPriority: ['openrouter', 'oc', 'cf'],
    zeroPaymentProviders: ['cf', 'nvidia'],
    criteria: [
      { id: 'tierHierarchy', name: 'Tier', priority: 1 },
      { id: 'providerPriority', name: 'Provider', priority: 2 },
      { id: 'familyVersion', name: 'Intra-Family Version', priority: 3 },
    ],
    tierRules: {
      tier1: ['nemotron-3-ultra', 'nemotron-3.5-super-vl', 'glm-5.3-flash', 'deepseek-v4.1-flash'],
      tier2: ['llama-3.1-70b', 'llama-3.2-3b', 'llama-3.3-70b'],
    },
    modelScores: [],
    interleaving: { enabled: false, applyToTiers: [99], preserveUnratedOrder: true },
  });

  it('promotes nemotron-3.5-super-vl ahead of nemotron-3-ultra without disturbing cross-family slots', () => {
    const models = [
      'openrouter/nvidia/nemotron-3-ultra-550b-a55b:free',
      'openrouter/nvidia/nemotron-3.5-super-vl:free',
      'oc/nemotron-3-ultra-free',
      'oc/deepseek-v4.1-flash-free',
      'oc/glm-5.3-flash-free',
      'oc/nemotron-3.5-super-vl-free',
      'cf/@cf/meta/llama-3.1-70b-instruct-fp8-fast',
      'cf/@cf/meta/llama-3.2-3b-instruct',
      'cf/@cf/meta/llama-3.3-70b-instruct-fp8-fast',
      'nvidia/nvidia/nemotron-3-ultra-550b-a55b',
      'nvidia/nvidia/nemotron-3.5-super-vl-120b-a12b',
    ];

    const res = rankComboModels('9Router-Agent', '9router', models, config);
    const ids = res.rankedModels.map((m) => m.id);

    expect(ids[0]).toBe('openrouter/nvidia/nemotron-3.5-super-vl:free');
    expect(ids[1]).toBe('openrouter/nvidia/nemotron-3-ultra-550b-a55b:free');

    expect(ids.slice(2, 6)).toEqual([
      'oc/nemotron-3.5-super-vl-free',
      'oc/deepseek-v4.1-flash-free',
      'oc/glm-5.3-flash-free',
      'oc/nemotron-3-ultra-free',
    ]);

    expect(ids.slice(6, 9)).toEqual([
      'cf/@cf/meta/llama-3.3-70b-instruct-fp8-fast',
      'cf/@cf/meta/llama-3.2-3b-instruct',
      'cf/@cf/meta/llama-3.1-70b-instruct-fp8-fast',
    ]);

    expect(ids.slice(-2)).toEqual([
      'nvidia/nvidia/nemotron-3.5-super-vl-120b-a12b',
      'nvidia/nvidia/nemotron-3-ultra-550b-a55b',
    ]);

    const res2 = rankComboModels('9Router-Agent', '9router', ids, config);
    expect(res2.positionChangesCount).toBe(0);
    expect(res2.droppedCount).toBe(0);
    expect(res2.rankedModels.map((m) => m.id)).toEqual(ids);
  });
});
