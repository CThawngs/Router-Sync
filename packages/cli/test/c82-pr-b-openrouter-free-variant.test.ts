/**
 * packages/cli/test/c82-pr-b-openrouter-free-variant.test.ts
 *
 * C82 §3.3 (PR-B): Keep OpenRouter `:free` variant distinct from the paid base
 * model in `normalize.ts` and `computeSyncPlan` (rule C59).
 */

import { describe, expect, it } from 'vitest';
import {
  catalogKey,
  comparisonKey,
  liveKey,
  normalizeModelName,
  parseComboStep,
  stepExistsIn,
} from '../src/sync/normalize.js';
import { computeSyncPlan } from '../src/sync/plan.js';

describe('C82 PR-B: OpenRouter :free variant stays distinct in normalize and sync plan', () => {
  describe('Dimension 1: X:free absent on live catalog while paid X is present', () => {
    it('removes openrouter/X:free instead of false-matching onto live paid X', () => {
      const liveModels = [
        'z-ai/glm-5.2',
        'qwen/qwen3-coder:free',
        'google/gemma-3-27b-it:free',
      ];
      const plan = computeSyncPlan({
        providers: [
          {
            router: '9router',
            id: 'openrouter',
            prefix: 'openrouter',
            label: 'OpenRouter',
            scan1: liveModels,
            scan2: liveModels,
            catalogCount: liveModels.length,
          },
        ],
        combos: [
          {
            router: '9router',
            id: 'combo-free-1',
            name: 'free-tier-combo',
            steps: [
              'openrouter/z-ai/glm-5.2:free',
              'openrouter/qwen/qwen3-coder:free',
              'openrouter/google/gemma-3-27b-it:free',
            ],
            excluded: false,
          },
        ],
      });

      expect(plan.providers[0]?.outcome).toBe('SCAN-OK');
      expect(plan.totalRemovals).toBe(1);
      expect(plan.combos[0]?.removals).toEqual(['openrouter/z-ai/glm-5.2:free']);
      expect(plan.combos[0]?.after).toBe(2);
    });

    it('removes only openrouter/X:free while keeping openrouter/X when both are in combo and only paid X is live', () => {
      const liveModels = ['z-ai/glm-5.2', 'qwen/qwen3-coder:free'];
      const plan = computeSyncPlan({
        providers: [
          {
            router: 'omniroute',
            id: 'openrouter',
            prefix: 'openrouter',
            label: 'OpenRouter',
            scan1: liveModels,
            scan2: liveModels,
            catalogCount: liveModels.length,
          },
        ],
        combos: [
          {
            router: 'omniroute',
            id: 'combo-mixed-1',
            name: 'mixed-combo',
            steps: [
              'openrouter/z-ai/glm-5.2:free',
              'openrouter/z-ai/glm-5.2',
              'openrouter/qwen/qwen3-coder:free',
            ],
            excluded: false,
          },
        ],
      });

      expect(plan.providers[0]?.outcome).toBe('SCAN-OK');
      expect(plan.totalRemovals).toBe(1);
      expect(plan.combos[0]?.removals).toEqual(['openrouter/z-ai/glm-5.2:free']);
      expect(plan.combos[0]?.after).toBe(2);
    });
  });

  describe('Dimension 2: X:free present on live catalog while paid X is absent', () => {
    it('keeps openrouter/X:free when X:free is live and paid X is absent', () => {
      const liveModels = [
        'z-ai/glm-5.2:free',
        'qwen/qwen3-coder:free',
        'google/gemma-3-27b-it:free',
      ];
      const plan = computeSyncPlan({
        providers: [
          {
            router: '9router',
            id: 'openrouter',
            prefix: 'openrouter',
            label: 'OpenRouter',
            scan1: liveModels,
            scan2: liveModels,
            catalogCount: liveModels.length,
          },
        ],
        combos: [
          {
            router: '9router',
            id: 'combo-free-2',
            name: 'free-tier-combo',
            steps: [
              'openrouter/z-ai/glm-5.2:free',
              'openrouter/qwen/qwen3-coder:free',
              'openrouter/google/gemma-3-27b-it:free',
            ],
            excluded: false,
          },
        ],
      });

      expect(plan.providers[0]?.outcome).toBe('SCAN-OK');
      expect(plan.totalRemovals).toBe(0);
      expect(plan.combos[0]?.removals).toEqual([]);
      expect(plan.combos[0]?.after).toBe(3);
    });

    it('keeps openrouter/X:free and removes absent paid openrouter/X when only X:free is live', () => {
      const liveModels = ['z-ai/glm-5.2:free', 'qwen/qwen3-coder:free'];
      const plan = computeSyncPlan({
        providers: [
          {
            router: '9router',
            id: 'openrouter',
            prefix: 'openrouter',
            label: 'OpenRouter',
            scan1: liveModels,
            scan2: liveModels,
            catalogCount: liveModels.length,
          },
        ],
        combos: [
          {
            router: '9router',
            id: 'combo-mixed-2',
            name: 'mixed-combo-reverse',
            steps: [
              'openrouter/z-ai/glm-5.2:free',
              'openrouter/z-ai/glm-5.2',
              'openrouter/qwen/qwen3-coder:free',
            ],
            excluded: false,
          },
        ],
      });

      expect(plan.providers[0]?.outcome).toBe('SCAN-OK');
      expect(plan.totalRemovals).toBe(1);
      expect(plan.combos[0]?.removals).toEqual(['openrouter/z-ai/glm-5.2']);
      expect(plan.combos[0]?.after).toBe(2);
    });
  });

  describe('Dimension 3: Direct unit tests on normalizeModelName and parseComboStep for :free', () => {
    it('preserves :free in normalizeModelName and comparison keys', () => {
      expect(normalizeModelName('z-ai/glm-5.2:free')).toBe('z-ai/glm-5.2:free');
      expect(normalizeModelName('Z-AI/GLM-5.2:FREE')).toBe('z-ai/glm-5.2:free');
      expect(normalizeModelName('z-ai/glm-5.2')).toBe('z-ai/glm-5.2');
      expect(normalizeModelName(':free')).toBe(':free');

      const freeStep = parseComboStep('openrouter/z-ai/glm-5.2:free');
      const paidStep = parseComboStep('openrouter/z-ai/glm-5.2');
      expect(freeStep.key).toBe('openrouter/z-ai/glm-5.2:free');
      expect(paidStep.key).toBe('openrouter/z-ai/glm-5.2');
      expect(freeStep.key).not.toBe(paidStep.key);

      expect(comparisonKey('openrouter', 'z-ai/glm-5.2:free')).toBe('openrouter/z-ai/glm-5.2:free');
      expect(catalogKey('openrouter', 'z-ai/glm-5.2:free')).toBe('openrouter:z-ai/glm-5.2:free');
    });

    it('keeps bidirectional stepExistsIn separation between X and X:free', () => {
      const paidOnlyLive = new Set([liveKey('openrouter', 'z-ai/glm-5.2')]);
      expect(stepExistsIn(parseComboStep('openrouter/z-ai/glm-5.2:free'), paidOnlyLive)).toBe(false);
      expect(stepExistsIn(parseComboStep('openrouter/z-ai/glm-5.2'), paidOnlyLive)).toBe(true);

      const freeOnlyLive = new Set([liveKey('openrouter', 'z-ai/glm-5.2:free')]);
      expect(stepExistsIn(parseComboStep('openrouter/z-ai/glm-5.2:free'), freeOnlyLive)).toBe(true);
      expect(stepExistsIn(parseComboStep('openrouter/z-ai/glm-5.2'), freeOnlyLive)).toBe(false);
    });

    it('continues stripping non-identity routing modifiers and provider namespaces', () => {
      expect(normalizeModelName('z-ai/glm-5.2:nitro')).toBe('z-ai/glm-5.2');
      expect(normalizeModelName('z-ai/glm-5.2:thinking')).toBe('z-ai/glm-5.2');
      expect(normalizeModelName('z-ai/glm-5.2:online')).toBe('z-ai/glm-5.2');
      expect(normalizeModelName('z-ai/glm-5.2:extended')).toBe('z-ai/glm-5.2');
      expect(normalizeModelName('z-ai/glm-5.2:beta')).toBe('z-ai/glm-5.2');
      expect(normalizeModelName(':nitro')).toBe(':nitro');
      expect(normalizeModelName('models/gemini-2.5-pro')).toBe('gemini-2.5-pro');
      expect(normalizeModelName('@cf/zai-org/glm-5.2')).toBe('zai-org/glm-5.2');
    });
  });
});
