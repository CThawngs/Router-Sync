/**
 * packages/cli/test/rank-e2e-temp-db.rehearsal.test.ts
 *
 * Wave 2: isolated E2E rehearsal against a TEMP COPY of the live 9Router DB
 * ($env:TEMP\rs-e2e-rehearsal). Never touches the live router DB.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { rankComboModels } from '../src/rank/ranker.js';
import { loadRankingConfig } from '../src/rank/config.js';
import { createRequire } from 'node:module';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';

const require = createRequire(import.meta.url);
// eslint-disable-next-line @typescript-eslint/no-unsafe-call
const { DatabaseSync } = require('node:sqlite');

const LIVE_DB =
  path.join(
    process.env['APPDATA'] ?? path.join(os.homedir(), 'AppData', 'Roaming'),
    '9router',
    'db',
    'data.sqlite',
  ) + '';
const REHEARSAL_DIR = path.join(os.tmpdir(), 'rs-e2e-rehearsal');
const REHEARSAL_DB = path.join(REHEARSAL_DIR, 'data.sqlite');
const REHEARSAL_YAML = path.join(REHEARSAL_DIR, 'ranking.yaml');

const RANKING_YAML = `version: 1
blacklist: []
demoteProviders:
  - "nvidia"
providerPriority:
  - "openrouter"
  - "oc"
  - "ocz"
  - "groq"
  - "gemini"
  - "kira"
  - "cf"
tierRules:
  tier6_fallback:
    - "fallback-dev"
    - "fallback-agent"
criteria:
  - id: tierHierarchy
    name: Tier
    priority: 1
  - id: providerPriority
    name: Provider priority
    priority: 2
modelScores: []
interleaving:
  enabled: false
comboOverrides:
  "9Router-Dev":
    providerPriority:
      - "openrouter"
      - "oc"
      - "gemini"
  "9Router-Agent":
    providerPriority:
      - "oc"
      - "openrouter"
      - "gemini"
`;

function readComboModels(dbPath: string): Map<string, string[]> {
  const db = new DatabaseSync(dbPath, { readonly: true });
  try {
    const rows = db.prepare('SELECT name, models FROM combos').all() as Array<{
      name: string;
      models: string;
    }>;
    const map = new Map<string, string[]>();
    for (const row of rows) {
      try {
        map.set(row.name, JSON.parse(row.models));
      } catch {}
    }
    return map;
  } finally {
    db.close();
  }
}

function integrityOk(dbPath: string): boolean {
  const db = new DatabaseSync(dbPath, { readonly: true });
  try {
    const row = db.prepare('PRAGMA integrity_check').get() as {
      integrity_check: string;
    };
    return row.integrity_check === 'ok';
  } finally {
    db.close();
  }
}

describe('RS-WAVE2 E2E rehearsal (temp DB clone)', () => {
  beforeEach(() => {
    fs.mkdirSync(REHEARSAL_DIR, { recursive: true });
    fs.writeFileSync(REHEARSAL_YAML, RANKING_YAML, 'utf8');
    if (fs.existsSync(LIVE_DB)) {
      fs.copyFileSync(LIVE_DB, REHEARSAL_DB);
    }
  });

  afterEach(() => {
    // Scratch copy only: remove it so nothing is left on the machine.
    if (fs.existsSync(REHEARSAL_DB)) fs.unlinkSync(REHEARSAL_DB);
    if (fs.existsSync(REHEARSAL_YAML)) fs.unlinkSync(REHEARSAL_YAML);
    try {
      fs.rmdirSync(REHEARSAL_DIR);
    } catch {}
  });

  it.skipIf(!fs.existsSync(LIVE_DB))(
    'rehearses rank on a temp clone of the live 9Router DB',
    () => {
      expect(integrityOk(REHEARSAL_DB)).toBe(true);

      const modelsByCombo = readComboModels(REHEARSAL_DB);
      expect(modelsByCombo.has('9Router-Dev')).toBe(true);
      expect(modelsByCombo.has('9Router-Agent')).toBe(true);

      const devBefore = modelsByCombo.get('9Router-Dev')!;
      const agentBefore = modelsByCombo.get('9Router-Agent')!;

      const { config } = loadRankingConfig(REHEARSAL_YAML, { quiet: true });

      const dev = rankComboModels(
        '9Router-Dev',
        '9router',
        devBefore,
        config,
        { maxShrinkRatio: 0.10 },
      );
      const agent = rankComboModels(
        '9Router-Agent',
        '9router',
        agentBefore,
        config,
        { maxShrinkRatio: 0.10 },
      );

      const devAfter = dev.rankedModels.map((m) => m.id);
      const agentAfter = agent.rankedModels.map((m) => m.id);

      // Distinct top-10 for the two combos (per-combo overrides take effect).
      expect(devAfter.slice(0, 10)).not.toEqual(agentAfter.slice(0, 10));
      expect(dev.rankedModels[0]?.id).not.toBe(agent.rankedModels[0]?.id);

      // Invariant I3 (>= 2 steps) and 10% shrink cap.
      expect(dev.retainedCount).toBeGreaterThanOrEqual(2);
      expect(agent.retainedCount).toBeGreaterThanOrEqual(2);
      expect(dev.shrinkCappedCount ?? 0).toBeLessThanOrEqual(
        Math.floor(dev.originalCount * 0.10),
      );
      expect(agent.shrinkCappedCount ?? 0).toBeLessThanOrEqual(
        Math.floor(agent.originalCount * 0.10),
      );

      // 0 paid models retained.
      expect(dev.rankedModels.every((m) => m.priceStatus !== 'PAID')).toBe(true);
      expect(agent.rankedModels.every((m) => m.priceStatus !== 'PAID')).toBe(true);

      // All nvidia/* strictly at the bottom tail (contiguous last N indices).
      const nvidiaAt = (result: typeof dev) =>
        result.rankedModels
          .map((m, i) => ({ id: m.id, i }))
          .filter((v) => v.id.startsWith('nvidia/'))
          .map((v) => v.i);
      const devNv = nvidiaAt(dev);
      const agentNv = nvidiaAt(agent);
      expect(devNv.length).toBeGreaterThan(0);
      expect(agentNv.length).toBeGreaterThan(0);
      const devTail = Array.from(
        { length: devNv.length },
        (_, i) => dev.retainedCount - devNv.length + i,
      );
      const agentTail = Array.from(
        { length: agentNv.length },
        (_, i) => agent.retainedCount - agentNv.length + i,
      );
      expect([...devNv].sort((a, b) => a - b)).toEqual(devTail);
      expect([...agentNv].sort((a, b) => a - b)).toEqual(agentTail);

      // DB integrity still ok (read-only usage of the temp copy).
      expect(integrityOk(REHEARSAL_DB)).toBe(true);

      console.log(
        `E2E-REHEARSAL 9Router-Dev BEFORE(top10): ${JSON.stringify(devBefore.slice(0, 10))}`,
      );
      console.log(
        `E2E-REHEARSAL 9Router-Dev AFTER (top10): ${JSON.stringify(devAfter.slice(0, 10))}`,
      );
      console.log(
        `E2E-REHEARSAL 9Router-Dev nvidia indices: ${JSON.stringify(devNv)} retained=${dev.retainedCount}`,
      );
      console.log(
        `E2E-REHEARSAL 9Router-Agent BEFORE(top10): ${JSON.stringify(agentBefore.slice(0, 10))}`,
      );
      console.log(
        `E2E-REHEARSAL 9Router-Agent AFTER (top10): ${JSON.stringify(agentAfter.slice(0, 10))}`,
      );
      console.log(
        `E2E-REHEARSAL 9Router-Agent nvidia indices: ${JSON.stringify(agentNv)} retained=${agent.retainedCount}`,
      );
    },
  );
});
