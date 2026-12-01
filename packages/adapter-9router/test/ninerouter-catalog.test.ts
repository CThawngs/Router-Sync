/**
 * packages/adapter-9router/test/ninerouter-catalog.test.ts
 *
 * Wave 2: 9Router live /v1/models catalog, nvidia/nvidia/* normalization,
 * and strict free-only filtering.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { NineRouterAdapter, isFreeModel, normalizeNineRouterId } from '../src/index.js';
import { createRequire } from 'node:module';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import type { ModelInfo } from '@routersync/adapter-sdk';

const require = createRequire(import.meta.url);
// eslint-disable-next-line @typescript-eslint/no-unsafe-call
const { DatabaseSync } = require('node:sqlite');

describe('NineRouterAdapter readCatalog (Wave 2)', () => {
  let tmpDbPath: string;

  beforeEach(() => {
    tmpDbPath = path.join(os.tmpdir(), `9router_cat_${Date.now()}_${Math.random().toString(36).slice(2, 7)}.sqlite`);
    const db = new DatabaseSync(tmpDbPath);
    db.exec(`
      CREATE TABLE combos (
        id TEXT PRIMARY KEY,
        name TEXT UNIQUE NOT NULL,
        kind TEXT,
        models TEXT NOT NULL,
        createdAt TEXT NOT NULL,
        updatedAt TEXT NOT NULL
      );
      CREATE TABLE settings (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        data TEXT NOT NULL
      );
      INSERT INTO settings (id, data) VALUES (1, '{"comboStrategies":{}}');
    `);
    db.close();
  });

  afterEach(() => {
    if (fs.existsSync(tmpDbPath)) fs.unlinkSync(tmpDbPath);
  });

  function seed(models: string[]): void {
    const now = new Date().toISOString();
    const db = new DatabaseSync(tmpDbPath);
    db.prepare(
      'INSERT INTO combos (id, name, kind, models, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)'
    ).run('combo-1', 'Combo 1', null, JSON.stringify(models), now, now);
    db.close();
  }

  it('maps live GET /v1/models ids and normalizes nvidia/nvidia/*', async () => {
    const feed = [
      { id: 'nvidia/nemotron-4-340b' },
      { id: 'openrouter/qwen/qwen3-coder:free' },
      { id: 'ocz/claude-opus-5' },
      { id: 'ds/deepseek-reasoner' },
      { id: 'oc/big-pickle' },
      { id: 'openai/whisper-1' },
    ];
    const fetchFn = async () =>
      new Response(JSON.stringify({ data: feed }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    const adapter = new NineRouterAdapter({ dbPath: tmpDbPath, fetchFn });
    const catalog = await adapter.readCatalog();
    const ids = catalog.map((m) => m.id);

    expect(ids).toContain('nvidia/nemotron-4-340b');
    expect(ids).not.toContain('nvidia/nvidia/nemotron-4-340b');
    expect(catalog.find((m) => m.id === 'openai/whisper-1')?.status).toBe('dead');
    expect(catalog.find((m) => m.id === 'nvidia/nemotron-4-340b')?.provider).toBe('nvidia');
  });

  it('falls back to the DB-inferred catalog when the router is offline', async () => {
    // Live combos store the duplicated prefix; catalog must normalize it so it
    // is not flagged absent against the live `nvidia/*` form.
    seed(['nvidia/nvidia/nemotron-4-340b', 'gemini/gemini-4-argon:free']);
    const adapter = new NineRouterAdapter({ dbPath: tmpDbPath, isolated: true });
    const catalog = await adapter.readCatalog();
    const ids = catalog.map((m) => m.id);
    expect(ids).toContain('nvidia/nemotron-4-340b');
    expect(ids).not.toContain('nvidia/nvidia/nemotron-4-340b');
    // genuinely absent models are not invented
    expect(ids).not.toContain('nvidia/nonexistent-model');
  });

  it('default catalog keeps paid models (backward compatible)', async () => {
    const feed = [
      { id: 'ocz/claude-opus-5' },
      { id: 'ds/deepseek-reasoner' },
      { id: 'openrouter/meta-llama/llama-3.3-70b' },
      { id: 'openrouter/qwen/qwen3-coder:free' },
    ];
    const fetchFn = async () =>
      new Response(JSON.stringify({ data: feed }), { status: 200 });
    const adapter = new NineRouterAdapter({ dbPath: tmpDbPath, fetchFn });
    const catalog = await adapter.readCatalog();
    expect(catalog.map((m) => m.id)).toEqual(
      expect.arrayContaining(['ocz/claude-opus-5', 'ds/deepseek-reasoner', 'openrouter/meta-llama/llama-3.3-70b'])
    );
  });

  it('freeOnly never marks paid models as free', async () => {
    const feed = [
      { id: 'ocz/claude-opus-5' },
      { id: 'ocz/nemotron-mini-free' },
      { id: 'ds/deepseek-reasoner' },
      { id: 'ds/deepseek-chat-free' },
      { id: 'openrouter/meta-llama/llama-3.3-70b' },
      { id: 'openrouter/qwen/qwen3-coder:free' },
      { id: 'oc/glm-5.3-flash-free' },
      { id: 'oc/big-pickle' },
      { id: 'kira/alpha' },
      { id: 'kira/beta-free' },
      { id: 'bzl/gpt-oss-120b:free' },
      { id: 'gemini/gemini-4-argon' },
    ];
    const fetchFn = async () =>
      new Response(JSON.stringify({ data: feed }), { status: 200 });
    const adapter = new NineRouterAdapter({ dbPath: tmpDbPath, fetchFn });
    const catalog = await adapter.readCatalog({ freeOnly: true });
    const ids = catalog.map((m) => m.id);

    expect(ids).toContain('ocz/nemotron-mini-free');
    expect(ids).toContain('openrouter/qwen/qwen3-coder:free');
    expect(ids).toContain('oc/glm-5.3-flash-free');
    expect(ids).toContain('oc/big-pickle');
    expect(ids).toContain('kira/beta-free');
    expect(ids).toContain('bzl/gpt-oss-120b:free');
    expect(ids).toContain('gemini/gemini-4-argon');
    // paid models must be rejected
    expect(ids).not.toContain('ocz/claude-opus-5');
    expect(ids).not.toContain('ds/deepseek-reasoner');
    expect(ids).not.toContain('openrouter/meta-llama/llama-3.3-70b');
    expect(ids).not.toContain('kira/alpha');
  });
});

describe('normalizeNineRouterId', () => {
  it('strips the duplicated nvidia/ prefix', () => {
    expect(normalizeNineRouterId('nvidia/nvidia/nemotron-4-340b')).toBe('nvidia/nemotron-4-340b');
    expect(normalizeNineRouterId('nvidia/nemotron-4-340b')).toBe('nvidia/nemotron-4-340b');
    expect(normalizeNineRouterId('openrouter/qwen/qwen3-coder:free')).toBe('openrouter/qwen/qwen3-coder:free');
  });
});

describe('isFreeModel', () => {
  const free = (id: string, provider: string) => expect(isFreeModel(id, provider)).toBe(true);
  const paid = (id: string, provider: string) => expect(isFreeModel(id, provider)).toBe(false);

  it('applies strict provider rules', () => {
    free('openrouter/qwen/qwen3-coder:free', 'openrouter');
    paid('openrouter/meta-llama/llama-3.3-70b', 'openrouter');
    free('ocz/nemotron-mini-free', 'ocz');
    paid('ocz/claude-opus-5', 'ocz');
    paid('ocz/gpt-5', 'ocz');
    free('oc/big-pickle', 'oc');
    free('oc/glm-5.3-flash-free', 'oc');
    paid('oc/glm-5.3', 'oc');
    free('kira/beta-free', 'kira');
    paid('kira/alpha', 'kira');
    free('bzl/gpt-oss-120b:free', 'bzl');
    paid('bzl/gpt-oss-120b', 'bzl');
    paid('ds/deepseek-reasoner', 'ds');
    paid('ds/deepseek-chat-free', 'ds');
    free('gemini/gemini-4-argon', 'gemini');
    free('nvidia/nemotron-4-340b', 'nvidia');
    paid('random/vendor-model', 'random');
  });
});
