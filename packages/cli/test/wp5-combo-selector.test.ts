/**
 * packages/cli/test/wp5-combo-selector.test.ts
 *
 * C45 WP5 Test Suite — Specialist Non-Chat Filtering (5 Families + Multimodal Preservation)
 * & Full Cross-Provider Interleaving (Phục vụ: S4).
 */

import { describe, it, expect } from 'vitest';
import { classifyNonChatSpecialist, isNonChat, DEFAULT_NON_CHAT_PATTERNS } from '../src/rank/filters.js';
import { interleaveAcrossProviders } from '../src/rank/interleave.js';

describe('C45 WP5 — Non-Chat Specialist Classification (5 Families + Multimodal Preservation)', () => {
  it('filters all 5 non-chat model families by modelId and explicit metadata', () => {
    // 1. Embedding family
    expect(classifyNonChatSpecialist('openai/text-embedding-3-large')).toBe('embedding');
    expect(classifyNonChatSpecialist('baai/bge-m3')).toBe('embedding');
    expect(classifyNonChatSpecialist('intfloat/e5-large-v2')).toBe('embedding');
    expect(classifyNonChatSpecialist('nomic-ai/nomic-embed-text-v1.5')).toBe('embedding');
    expect(classifyNonChatSpecialist('jinaai/jina-embeddings-v3')).toBe('embedding');
    expect(classifyNonChatSpecialist('voyageai/voyage-code-3')).toBe('embedding');
    expect(classifyNonChatSpecialist({ modelId: 'custom/vec-v1', mode: 'embedding' })).toBe('embedding');

    // 2. Audio (TTS / ASR / STT) family
    expect(classifyNonChatSpecialist('openai/gpt-4o-mini-tts')).toBe('audio');
    expect(classifyNonChatSpecialist('openai/gpt-4o-transcribe')).toBe('audio');
    expect(classifyNonChatSpecialist('groq/whisper-large-v3-turbo')).toBe('audio');
    expect(classifyNonChatSpecialist('hexgrad/kokoro-82m')).toBe('audio');
    expect(classifyNonChatSpecialist('groq/playai-tts')).toBe('audio');
    expect(classifyNonChatSpecialist('nvidia/canary-1b')).toBe('audio');
    expect(classifyNonChatSpecialist({ modelId: 'custom/voice-v1', mode: 'audio_transcription' })).toBe('audio');

    // 3. Moderation / Safety Guard family
    expect(classifyNonChatSpecialist('openai/omni-moderation-latest')).toBe('moderation');
    expect(classifyNonChatSpecialist('groq/llama-guard-3-8b')).toBe('moderation');
    expect(classifyNonChatSpecialist('meta/prompt-guard-86m')).toBe('moderation');
    expect(classifyNonChatSpecialist('google/shieldgemma-9b')).toBe('moderation');
    expect(classifyNonChatSpecialist({ modelId: 'custom/safety-v1', mode: 'moderation' })).toBe('moderation');

    // 4. Image generation family
    expect(classifyNonChatSpecialist('openai/dall-e-3')).toBe('image-gen');
    expect(classifyNonChatSpecialist('openai/gpt-image-1')).toBe('image-gen');
    expect(classifyNonChatSpecialist('google/imagen-3.0-generate-002')).toBe('image-gen');
    expect(classifyNonChatSpecialist('black-forest-labs/flux-1-schnell')).toBe('image-gen');
    expect(classifyNonChatSpecialist('stabilityai/sdxl-turbo')).toBe('image-gen');
    expect(classifyNonChatSpecialist('recraft-ai/recraft-v3')).toBe('image-gen');
    expect(classifyNonChatSpecialist('ideogram-ai/ideogram-v2')).toBe('image-gen');
    expect(classifyNonChatSpecialist({ modelId: 'custom/painter', mode: 'image_generation' })).toBe('image-gen');

    // 5. Rerank family
    expect(classifyNonChatSpecialist('cohere/rerank-english-v3.0')).toBe('rerank');
    expect(classifyNonChatSpecialist('baai/bge-reranker-v2-m3')).toBe('rerank');
    expect(classifyNonChatSpecialist('jinaai/jina-reranker-v2-base-multilingual')).toBe('rerank');
    expect(classifyNonChatSpecialist({ modelId: 'custom/ranker', mode: 'rerank' })).toBe('rerank');
  });

  it('keeps general multimodal chat models eligible (zero false positives)', () => {
    const generalChatModels = [
      'openai/gpt-4o',
      'openai/gpt-4o-mini',
      'gemini/gemini-2.5-pro',
      'gemini/gemini-2.5-flash',
      'anthropic/claude-sonnet-4-5',
      'qwen/qwen2.5-coder-32b-instruct',
      'deepseek/deepseek-r1',
    ];
    for (const modelId of generalChatModels) {
      expect(classifyNonChatSpecialist(modelId), `${modelId} must remain chat-eligible`).toBeNull();
      expect(isNonChat(modelId, [...DEFAULT_NON_CHAT_PATTERNS])).toBe(false);
    }
  });
});

describe('C45 WP5 — Cross-Provider Interleaving', () => {
  it('verifies odd-count max-remaining-bucket optimality (5 items: 3 groq, 2 gemini)', () => {
    const oddInterleaved = interleaveAcrossProviders([
      { step: 'gemini/g1', provider: 'gemini', score: 95 },
      { step: 'gemini/g2', provider: 'gemini', score: 94 },
      { step: 'groq/q1', provider: 'groq', score: 80 },
      { step: 'groq/q2', provider: 'groq', score: 79 },
      { step: 'groq/q3', provider: 'groq', score: 78 },
    ]);
    expect(oddInterleaved.adjacentSameProviderCount).toBe(0);
    expect(oddInterleaved.ordered.map((x) => x.provider)).toEqual([
      'groq',
      'gemini',
      'groq',
      'gemini',
      'groq',
    ]);
  });
});
