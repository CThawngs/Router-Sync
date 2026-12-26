import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { rankingConfigSchema } from '../src/rank/config.js';
import { rankComboModels } from '../src/rank/ranker.js';
import { generateComboOnlyInsertions, type CatalogModel } from '../src/sync/add-plan-generator.js';

const combo = 'omni-main';
const id = 'vendor/mega-strong:free';
const step = `openrouter/${id}`;
const old = ['groq/leader', 'groq/zulu', 'groq/alpha'];
const sourceUrl = 'https://openrouter.ai/api/v1/models';
const free: CatalogModel = {
  id, contextLength: 262_144, outputModalities: ['text'],
  pricing: { promptCostPerToken: 0, completionCostPerToken: 0 },
};
const tiers = { tierRules: { tier1: ['leader'], tier2: ['mega-strong'] } };
let stateDir: string;
beforeEach(() => { stateDir = mkdtempSync(join(tmpdir(), 'c204-placement-')); });
afterEach(() => { rmSync(stateDir, { recursive: true, force: true }); });

function scan(policy: object, models = [free]) {
  const options = {
    stateDir, provider: 'openrouter', router: 'omniroute' as const,
    combos: new Map([[combo, [...old]]]),
    rankingConfig: rankingConfigSchema.parse({
      providerPriority: ['groq'], interleaving: { enabled: false }, ...policy,
    }),
    snapshots: [{ sourceUrl, retrievedAt: new Date(Date.now()).toISOString(), models }],
  };
  return generateComboOnlyInsertions(options);
}

function inboxIds(): string[] {
  const file = join(stateDir, 'inbox.json');
  if (!existsSync(file)) return [];
  const data = JSON.parse(readFileSync(file, 'utf8'));
  return (Array.isArray(data) ? data : data.items).map((item: { id: string }) => item.id);
}

describe('C204 placement', () => {
  it('ranks an unlisted provider by tierRules without reordering old steps', () => {
    expect(scan(tiers)[0]?.current).toEqual([old[0], step, ...old.slice(1)]);
    expect(inboxIds()).toEqual([]);
  });

  it('ranks an unlisted provider by modelScores alone', () => {
    const policy = {
      criteria: [{ id: 'quality', name: 'Quality', priority: 1 }],
      modelScores: [{ idPattern: 'mega-strong', scores: { quality: 90 },
        sources: [sourceUrl], checked_at: new Date(Date.now()).toISOString().slice(0, 10) }],
    };
    const config = rankingConfigSchema.parse({
      providerPriority: ['groq'], interleaving: { enabled: false }, ...policy,
    });
    expect(rankComboModels(combo, 'omniroute', [...old, step], config).rankedModels[0]?.id).toBe(step);
    expect(scan(policy)[0]?.current).toEqual([step, ...old]);
    expect(inboxIds()).toEqual([]);
  });

  it('appends an unmatched step after every old step', () => {
    expect(scan({})[0]?.current).toEqual([...old, step]);
  });

  it('keeps exactly one needs-ranking item across two scans', () => {
    const expected = [`needs-ranking-${combo}-${step}`];
    scan({});
    const first = inboxIds();
    scan({});
    expect([first, inboxIds()]).toEqual([expected, expected]);
  });

  it('preserves ranked placement for a listed provider', () => {
    expect(scan({ ...tiers, providerPriority: ['openrouter', 'groq'] })[0]?.current)
      .toEqual([old[0], step, ...old.slice(1)]);
    expect(inboxIds()).toEqual([]);
  });

  it('requires explicit zero input and output prices even for a tier match (#159)', () => {
    const { id, contextLength, outputModalities } = free;
    expect(scan(tiers, [{ id, contextLength, outputModalities }])).toEqual([]);
    for (const [input, output] of [[1, 0], [0, 1]] as const) {
      expect(scan(tiers, [{ ...free, pricing: {
        promptCostPerToken: input, completionCostPerToken: output,
      } }])).toEqual([]);
    }
    expect(inboxIds()).toEqual([]);
  });
});