import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadL2Cache, runL2Scan } from '../src/verify/l2-scanner.js';

describe('L2 firstSeenAt', () => {
  const id = 'fixture/c204';
  let stateDir: string;

  beforeEach(() => {
    stateDir = mkdtempSync(join(tmpdir(), 'c204-l2-'));
  });

  afterEach(() => {
    rmSync(stateDir, { recursive: true, force: true });
  });

  async function scan(nowMs: number, contextLength: number) {
    const result = await runL2Scan({
      stateDir,
      nowMs,
      minIntervalMs: 0,
      fetchFn: async (url) =>
        Response.json(String(url).includes('openrouter.ai')
          ? { data: [{ id, context_length: contextLength }] }
          : {}),
    });
    expect(result.fromCache).toBe(false);
    const model = result.state.models[id];
    expect(model).toMatchObject({ id, contextLength });
    return model;
  }

  it('sets firstSeenAt to the scan time in ISO format for a new model', async () => {
    const now = Date.now() - 60_000;
    expect(await scan(now, 4096)).toHaveProperty('firstSeenAt', new Date(now).toISOString());
  });

  it('preserves firstSeenAt when a later scan refreshes the model', async () => {
    const now = Date.now();
    const firstScan = now - 3_600_000;
    await scan(firstScan, 4096);
    expect(await scan(now, 8192)).toHaveProperty('firstSeenAt', new Date(firstScan).toISOString());
  });

  it('loads a legacy cache without firstSeenAt', () => {
    const cachePath = join(stateDir, 'l2-cache.json');
    const updatedAt = new Date(Date.now() - 60_000).toISOString();
    const model = { id, price: null, isZeroPriceHidden: false, source: 'openrouter' };
    writeFileSync(cachePath, JSON.stringify({ version: 1, updatedAt, models: { [id]: model } }));
    expect(loadL2Cache(cachePath)).toMatchObject({ updatedAt, models: { [id]: model } });
  });
});
