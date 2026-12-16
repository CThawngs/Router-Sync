/**
 * packages/sources/test/openrouter-output-modalities.test.ts
 *
 * Red-first contract: OpenRouterCatalogSource exposes OUTPUT modalities without
 * changing the existing input `modalities` consumers.
 */
import { describe, expect, it } from 'vitest';
import { OpenRouterCatalogSource } from '../src/openrouter.js';

const body = {
  data: [
    { id: 'a/arr:free', context_length: 200000, pricing: { prompt: '0', completion: '0' },
      architecture: { modality: 'text+image->text', input_modalities: ['text', 'image'], output_modalities: ['text'] } },
    { id: 'b/str:free', context_length: 200000, pricing: { prompt: '0', completion: '0' },
      architecture: { modality: 'text->text+image' } },
    { id: 'c/img:free', context_length: 200000, pricing: { prompt: '0', completion: '0' },
      architecture: { modality: 'text->image', output_modalities: ['image'] } },
    { id: 'd/none:free', context_length: 200000, pricing: { prompt: '0', completion: '0' }, architecture: {} },
  ],
};

async function load() {
  const fetchFn = (async () => new Response(JSON.stringify(body), { status: 200 })) as unknown as typeof fetch;
  return new OpenRouterCatalogSource({ fetchFn }).fetchCatalog();
}

describe('OpenRouterCatalogSource output modalities', () => {
  it('reads architecture.output_modalities when present', async () => {
    const m = (await load()).find((x) => x.id === 'a/arr:free');
    expect(m?.outputModalities).toEqual(['text']);
    expect(m?.modalities).toEqual(['text', 'image']);
  });

  it('falls back to the right-hand side of architecture.modality', async () => {
    const m = (await load()).find((x) => x.id === 'b/str:free');
    expect(m?.outputModalities).toEqual(['text', 'image']);
    expect(m?.modalities).toEqual(['text']);
  });

  it('keeps image-only output and leaves unknown output undefined', async () => {
    const all = await load();
    expect(all.find((x) => x.id === 'c/img:free')?.outputModalities).toEqual(['image']);
    expect(all.find((x) => x.id === 'd/none:free')?.outputModalities).toBeUndefined();
  });
});
