/**
 * packages/cli/test/c82-pr-b-openrouter-free-variant.test.ts
 *
 * C82 §3.3 / C83 §2 / C86 (PR #113): Keep OpenRouter `:free` variant distinct from
 * the paid base model uniformly across `normalize.ts`, `confirm.ts`, and `discover.ts`
 * (rule C59).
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
import {
  buildModelProbeUrl,
  confirmAbsent,
  nearestLive,
  normalizeKey,
} from '../src/sync/confirm.js';
import {
  canonicalAliasKey,
  canonicalKey,
  dedupeAliasIds,
  groupDiscoverCandidates,
  normalizeId,
} from '../src/commands/discover.js';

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

  describe('Dimension 4: confirm.ts keeps :free distinct from paid base model in both directions', () => {
    it('normalizeKey preserves :free while still stripping -free and normalizing dots', () => {
      expect(normalizeKey('z-ai/glm-5.2:free')).toBe('z-ai/glm-5-2:free');
      expect(normalizeKey('z-ai/glm-5.2')).toBe('z-ai/glm-5-2');
      expect(normalizeKey('z-ai/glm-5.2:free')).not.toBe(normalizeKey('z-ai/glm-5.2'));
      expect(normalizeKey('A.B-free')).toBe('a-b');
    });

    it('nearestLive ranks exact X:free closer to X:free than paid X, and paid X closer to paid X than X:free', () => {
      // Direction 1: suspect is X:free, paid X comes first in live list
      expect(
        nearestLive('z-ai/glm-5.2:free', ['z-ai/glm-5.2', 'z-ai/glm-5.2:free'], 1)
      ).toEqual(['z-ai/glm-5.2:free']);

      // Direction 2: suspect is paid X, X:free comes first in live list
      expect(
        nearestLive('z-ai/glm-5.2', ['z-ai/glm-5.2:free', 'z-ai/glm-5.2'], 1)
      ).toEqual(['z-ai/glm-5.2']);
    });

    it('confirmAbsent probes X:free and X distinctly without false PROBE-INVALID across directions', async () => {
      const target = {
        id: 'openrouter',
        label: 'OpenRouter',
        prefix: 'openrouter',
        baseUrl: 'https://openrouter.ai/api/v1',
      } as any;

      expect(buildModelProbeUrl(target.baseUrl, 'openrouter', 'openrouter/z-ai/glm-5.2:free')).toBe(
        'https://openrouter.ai/api/v1/models/z-ai/glm-5.2%3Afree'
      );

      // Direction 1: paid X is live (200) and in knownIds; X:free is 404 -> CONFIRMED-ABSENT (not PROBE-INVALID)
      const dir1 = await confirmAbsent(
        target,
        ['openrouter/z-ai/glm-5.2:free', 'openrouter/z-ai/glm-5.2'],
        'qwen/qwen3-coder:free',
        {
          knownIds: ['z-ai/glm-5.2', 'qwen/qwen3-coder:free'],
          fetchFn: (async (url: string) => {
            const id = decodeURIComponent(String(url).split('/models/')[1] ?? '');
            const status =
              id === 'qwen/qwen3-coder:free' || id === 'z-ai/glm-5.2' ? 200 : 404;
            return { ok: status === 200, status } as any;
          }) as any,
        }
      );
      expect(dir1.probeInvalid).toBe(false);
      expect(dir1.results).toEqual([
        { id: 'openrouter/z-ai/glm-5.2:free', status: 404, verdict: 'CONFIRMED-ABSENT' },
        { id: 'openrouter/z-ai/glm-5.2', status: 200, verdict: 'STILL-EXISTS' },
      ]);

      // Direction 2: X:free is live (200) and in knownIds; paid X is 404 -> CONFIRMED-ABSENT (not PROBE-INVALID)
      const dir2 = await confirmAbsent(
        target,
        ['openrouter/z-ai/glm-5.2', 'openrouter/z-ai/glm-5.2:free'],
        'z-ai/glm-5.2:free',
        {
          knownIds: ['z-ai/glm-5.2:free'],
          fetchFn: (async (url: string) => {
            const id = decodeURIComponent(String(url).split('/models/')[1] ?? '');
            const status = id === 'z-ai/glm-5.2:free' ? 200 : 404;
            return { ok: status === 200, status } as any;
          }) as any,
        }
      );
      expect(dir2.probeInvalid).toBe(false);
      expect(dir2.results).toEqual([
        { id: 'openrouter/z-ai/glm-5.2', status: 404, verdict: 'CONFIRMED-ABSENT' },
        { id: 'openrouter/z-ai/glm-5.2:free', status: 200, verdict: 'STILL-EXISTS' },
      ]);
    });
  });

  describe('Dimension 5: discover.ts keeps :free distinct from paid base model in both directions', () => {
    it('normalizeId and canonicalKey keep X:free and X distinct while still stripping -free', () => {
      expect(normalizeId('openrouter/z-ai/glm-5.2:free')).toBe('z-ai/glm-5.2:free');
      expect(normalizeId('openrouter/z-ai/glm-5.2')).toBe('z-ai/glm-5.2');
      expect(normalizeId('z-ai/glm-5.2:free')).not.toBe(normalizeId('z-ai/glm-5.2'));
      expect(normalizeId('oc/crouton-alpha-free')).toBe('crouton-alpha');

      expect(canonicalKey('openrouter', 'z-ai/glm-5.2:free')).toBe('openrouter/z-ai/glm-5-2:free');
      expect(canonicalKey('openrouter', 'z-ai/glm-5.2')).toBe('openrouter/z-ai/glm-5-2');
      expect(canonicalKey('openrouter', 'z-ai/glm-5.2:free')).not.toBe(
        canonicalKey('openrouter', 'z-ai/glm-5.2')
      );
      expect(canonicalKey('oc', 'Crouton-Alpha-Free')).toBe('opencode/crouton-alpha');
    });

    it('canonicalAliasKey and dedupeAliasIds do not collapse X:free and paid X in either order', () => {
      expect(canonicalAliasKey('openrouter/z-ai/glm-5.2:free')).toBe('glm-5-2:free');
      expect(canonicalAliasKey('openrouter/z-ai/glm-5.2')).toBe('glm-5-2');

      // Direction 1: paid X first, then X:free -> both preserved
      expect(
        dedupeAliasIds(['openrouter/z-ai/glm-5.2', 'openrouter/z-ai/glm-5.2:free'])
      ).toEqual(['openrouter/z-ai/glm-5.2', 'openrouter/z-ai/glm-5.2:free']);

      // Direction 2: X:free first, then paid X -> both preserved
      expect(
        dedupeAliasIds(['openrouter/z-ai/glm-5.2:free', 'openrouter/z-ai/glm-5.2'])
      ).toEqual(['openrouter/z-ai/glm-5.2:free', 'openrouter/z-ai/glm-5.2']);
    });

    it('groupDiscoverCandidates separates X:free and paid X into distinct canonical groups in both orders', () => {
      const forward = groupDiscoverCandidates([
        { providerId: 'openrouter', modelId: 'z-ai/glm-5.2' },
        { providerId: 'openrouter', modelId: 'z-ai/glm-5.2:free' },
      ]);
      expect(forward.size).toBe(2);
      expect(forward.get('openrouter/z-ai/glm-5-2')).toHaveLength(1);
      expect(forward.get('openrouter/z-ai/glm-5-2:free')).toHaveLength(1);

      const reverse = groupDiscoverCandidates([
        { providerId: 'openrouter', modelId: 'z-ai/glm-5.2:free' },
        { providerId: 'openrouter', modelId: 'z-ai/glm-5.2' },
      ]);
      expect(reverse.size).toBe(2);
      expect(reverse.get('openrouter/z-ai/glm-5-2:free')).toHaveLength(1);
      expect(reverse.get('openrouter/z-ai/glm-5-2')).toHaveLength(1);
    });
  });
});
