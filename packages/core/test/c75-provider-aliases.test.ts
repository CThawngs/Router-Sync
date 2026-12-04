import { describe, expect, it } from 'vitest';
import {
  NINE_ROUTER_PROVIDER_ALIASES,
  canonicalProviderId,
  canonicalizeResearchProvider,
  equivalentProviderKeys,
  getEquivalentProviderPrefixes,
  getProviderAliases,
  lookupByProviderAlias,
  normalizeProviderToken,
  verifyProviderSourceDomain,
} from '../src/index.js';

describe('C75 §4.1 — Core Public Provider Alias Normalization', () => {
  const hfVariants = [
    'hf',
    'huggingface',
    'hugging-face',
    'Hugging-Face',
    'hugging_face',
    'Hugging_Face',
    'HuggingFace',
    'hf-inference',
    'huggingface-inference',
    'hf-hub',
    'huggingface-hub',
  ] as const;

  it('normalizes every Hugging Face token variant to canonical "huggingface"', () => {
    expect(normalizeProviderToken('  Hugging_Face  ')).toBe('hugging-face');
    expect(normalizeProviderToken('hf__inference')).toBe('hf-inference');

    for (const variant of hfVariants) {
      expect(canonicalProviderId(variant), `canonicalProviderId(${variant})`).toBe('huggingface');
      expect(
        canonicalizeResearchProvider(variant),
        `canonicalizeResearchProvider(${variant})`
      ).toBe('huggingface');
    }
  });

  it('verifies official huggingface.co URLs across all Hugging Face alias variants', () => {
    for (const variant of hfVariants) {
      const res = verifyProviderSourceDomain(
        variant,
        'https://huggingface.co/docs/inference-providers/pricing',
        'official'
      );
      expect(res.canonicalProvider).toBe('huggingface');
      expect(res.isOfficial).toBe(true);
      expect(res.sourceTier).toBe('official');
    }
  });

  it('expands bidirectional equivalent keys and resolves Record/Map lookups across hf, huggingface, and hugging-face', () => {
    for (const variant of ['hf', 'huggingface', 'hugging-face', 'Hugging_Face', 'hf-inference']) {
      const keys = equivalentProviderKeys(variant);
      expect(keys).toContain('huggingface');
      expect(keys).toContain('hf');
      expect(keys).toContain('hugging-face');

      const modelStateAliases = getProviderAliases(variant);
      expect(modelStateAliases).toContain('huggingface');
      expect(modelStateAliases).toContain('hf');
      expect(modelStateAliases).toContain('hugging-face');

      const eqPrefixes = getEquivalentProviderPrefixes(variant, { hf: 'huggingface' });
      expect(eqPrefixes).toContain('huggingface');
      expect(eqPrefixes).toContain('hf');
      expect(eqPrefixes).toContain('hugging-face');
    }

    const recordWithHfOnly: Record<string, { status: number }> = { hf: { status: 200 } };
    expect(lookupByProviderAlias(recordWithHfOnly, 'hugging-face')).toEqual({ status: 200 });
    expect(lookupByProviderAlias(recordWithHfOnly, 'Hugging_Face')).toEqual({ status: 200 });
    expect(lookupByProviderAlias(recordWithHfOnly, 'hf-inference')).toEqual({ status: 200 });
    expect(lookupByProviderAlias(recordWithHfOnly, 'huggingface-inference')).toEqual({
      status: 200,
    });

    const mapWithCanonicalOnly = new Map<string, string[]>([
      ['huggingface', ['Qwen/Qwen3-32B']],
    ]);
    expect(lookupByProviderAlias(mapWithCanonicalOnly, 'hf')).toEqual(['Qwen/Qwen3-32B']);
    expect(lookupByProviderAlias(mapWithCanonicalOnly, 'hugging-face')).toEqual([
      'Qwen/Qwen3-32B',
    ]);
  });

  it('does NOT add hugging-face to NINE_ROUTER_PROVIDER_ALIASES so router drift routing stays intact', () => {
    expect(Object.prototype.hasOwnProperty.call(NINE_ROUTER_PROVIDER_ALIASES, 'hugging-face')).toBe(
      false
    );
  });
});
