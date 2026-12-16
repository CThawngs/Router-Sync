/**
 * packages/sources/src/openrouter.ts
 *
 * OpenRouter public models catalog source.
 * Conforms to zero-inference-token rule (GET /api/v1/models only) + outbound allowlist guard.
 */

import type { CatalogSource, ModelInfo } from '@routersync/adapter-sdk';
import { createGuardedFetch, normalizeModelInfo } from '@routersync/core';

export interface OpenRouterCatalogOptions {
  endpoint?: string | undefined;
  fetchFn?: typeof fetch | undefined;
}

/** ModelInfo plus OUTPUT modalities (`modalities` stays the input side). */
export type OpenRouterModelInfo = ModelInfo & { outputModalities?: string[] | undefined };

const splitModalities = (s: string): string[] => s.split('+').map((x) => x.trim()).filter(Boolean);

export class OpenRouterCatalogSource implements CatalogSource {
  readonly name = 'openrouter';
  private endpoint: string;
  private fetchFn: typeof fetch;

  constructor(options: OpenRouterCatalogOptions = {}) {
    this.endpoint = options.endpoint ?? 'https://openrouter.ai/api/v1/models';
    this.fetchFn = createGuardedFetch(options.fetchFn ?? globalThis.fetch);
  }

  async fetchCatalog(): Promise<OpenRouterModelInfo[]> {
    const res = await this.fetchFn(this.endpoint, {
      method: 'GET',
      headers: {
        Accept: 'application/json',
      },
    });

    if (!res.ok) {
      throw new Error(`Failed to fetch OpenRouter catalog: HTTP ${res.status} ${res.statusText}`);
    }

    const json = (await res.json()) as { data?: unknown[] };
    if (!json || !Array.isArray(json.data)) {
      throw new Error('Invalid OpenRouter catalog response: expected data array');
    }

    return json.data.map((item) => {
      const raw = item as Record<string, unknown>;
      const arch = (raw['architecture'] as Record<string, unknown>) ?? {};
      const modalityStr = String(arch['modality'] ?? '');
      const modalities = modalityStr ? modalityStr.split('->')[0]?.split('+') : undefined;

      const outArr = arch['output_modalities'];
      const outRhs = modalityStr.split('->')[1];
      const outputModalities = Array.isArray(outArr)
        ? outArr.map(String)
        : outRhs
          ? splitModalities(outRhs)
          : undefined;
      const info: OpenRouterModelInfo = normalizeModelInfo(
        {
          id: raw['id'],
          name: raw['name'],
          context_length: raw['context_length'],
          pricing: raw['pricing'],
          modalities,
          supports_vision: modalityStr.includes('image'),
        },
        'openrouter'
      );
      if (outputModalities?.length) info.outputModalities = outputModalities;
      return info;
    });
  }
}
