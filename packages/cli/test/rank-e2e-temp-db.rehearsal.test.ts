/**
 * packages/cli/test/rank-e2e-temp-db.rehearsal.test.ts
 *
 * Isolated E2E rehearsal against a temporary SQLite database:
 * 1) Always-on synthetic temp-DB E2E test (runs in CI and locally) covering
 *    per-combo overrides, fast-first providerPriority, demoteProviders +
 *    interleaving strict tail, addModels gating, idempotent re-rank, and
 *    snapshot/rollback restore.
 * 2) Optional local live-DB clone rehearsal (runs when LIVE_DB and
 *    ROUTERSYNC_REHEARSAL_SPEC exist; never touches the live router DB).
 */

import { describe, it, expect, afterEach } from 'vitest';
import { rankComboModels } from '../src/rank/ranker.js';
import { loadRankingConfig, rankingConfigSchema } from '../src/rank/config.js';
import { NineRouterAdapter } from '../../adapter-9router/src/index.js';
import {
  cleanupSandboxAuditDirs,
  sandboxRouterPlanAudit,
  sandboxRouterRollbackAudit,
} from '../../../test/harness/sandbox-audit.js';
import { createRequire } from 'node:module';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';

const require = createRequire(import.meta.url);
// eslint-disable-next-line @typescript-eslint/no-unsafe-call
const { DatabaseSync } = require('node:sqlite');

const LIVE_DB_DIR = path.join(
  process.env['APPDATA'] ?? path.join(os.homedir(), 'AppData', 'Roaming'),
  '9router',
  'db'
);
const LIVE_DB = path.join(LIVE_DB_DIR, 'data.sqlite');
const STAGED_SPEC_PATH = process.env['ROUTERSYNC_REHEARSAL_SPEC'] ?? '';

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
      } catch {
        // ignore malformed row
      }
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

function nvidiaIndices(ids: string[]): number[] {
  return ids
    .map((id, i) => (id.startsWith('nvidia/') ? i : -1))
    .filter((i) => i >= 0);
}

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

describe('RS-WAVE2 E2E rehearsal (isolated temp SQLite DB)', () => {
  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      fs.rmSync(dir, { recursive: true, force: true });
    }
    cleanupSandboxAuditDirs();
  });

  it('rehearses per-combo ranking, strict nvidia tail, addModels, idempotency, and rollback on synthetic temp DB', async () => {
    const dir = makeTempDir('rs-e2e-synth-');
    const dbPath = path.join(dir, 'data.sqlite');

    const initialModels = [
      'nvidia/nvidia/nemotron-3-ultra-550b-a55b',
      'nvidia/qwen/qwen3-coder-480b-a35b-instruct',
      'openrouter/qwen/qwen3-coder:free',
      'openrouter/openai/gpt-oss-120b:free',
      'oc/big-pickle',
      'groq/llama-3.3-70b-versatile',
      'gemini/gemini-2.5-flash',
      'cf/qwen/qwen3-30b-a3b-fp8',
      'ds/deepseek-v4.1-flash',
      'groq/canopylabs/orpheus-v1-english',
      'nvidia/meta/llama-3.3-70b-instruct',
      'openrouter/meta-llama/llama-3.3-70b-instruct:free',
      'fastproxy/qwen/qwen3-coder-480b-free',
      'groq/llama-3.1-8b-instant',
      'cf/meta/llama-3.1-8b-instruct',
      'gemini/gemini-2.5-flash-lite',
      'openrouter/google/gemma-4-31b-it:free',
      'oc/minimax-m2.5-free',
      'ocz/glm-5-free',
      'nvidia/deepseek-ai/deepseek-v3.2',
    ];

    const db = new DatabaseSync(dbPath);
    try {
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
      const now = new Date().toISOString();
      const ins = db.prepare(
        'INSERT INTO combos (id, name, kind, models, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)'
      );
      ins.run('combo-dev', '9Router-Dev', null, JSON.stringify(initialModels), now, now);
      ins.run('combo-agent', '9Router-Agent', null, JSON.stringify(initialModels), now, now);
    } finally {
      db.close();
    }

    const config = rankingConfigSchema.parse({
      version: 1,
      excludeCombos: ['test-'],
      nonChatPatterns: ['tts', 'orpheus'],
      blacklist: ['=ds/deepseek-v4.1-flash'],
      zeroPaymentProviders: ['groq', 'gemini', 'cf', 'nvidia'],
      demoteProviders: ['nvidia'],
      providerPriority: ['openrouter', 'oc', 'ocz', 'groq', 'gemini', 'fastproxy', 'cf'],
      criteria: [
        { id: 'tierHierarchy', name: 'Tier', priority: 1 },
        { id: 'providerPriority', name: 'Provider priority', priority: 2 },
        { id: 'coding', name: 'Coding', priority: 3 },
      ],
      interleaving: {
        enabled: true,
        applyToTiers: [6, 99],
        preserveUnratedOrder: true,
      },
      tierRules: {
        tier1: ['qwen3-coder', 'gpt-oss-120b', 'big-pickle'],
        tier2: ['llama-3.3-70b', 'gemini-2.5-flash', 'minimax-m2.5'],
      },
      modelScores: [],
      comboOverrides: {
        '9Router-Dev': {
          providerPriority: ['openrouter', 'oc', 'fastproxy', 'ocz', 'groq', 'gemini', 'cf'],
          tierRules: {
            tier1: ['qwen3-coder', 'minimax-m2.5', 'glm-5'],
            tier2: ['gpt-oss-120b', 'big-pickle', 'llama-3.3-70b'],
          },
          addModels: [
            'oc/nemotron-3-super-free',
            'ds/deepseek-paid-should-drop',
          ],
        },
        '9Router-Agent': {
          providerPriority: ['gemini', 'openrouter', 'groq', 'oc', 'ocz', 'fastproxy', 'cf'],
          tierRules: {
            tier1: ['gemini-2.5-flash', 'gpt-oss-120b', 'big-pickle'],
            tier2: ['gemma-4-31b', 'llama-3.3-70b', 'qwen3-30b'],
          },
          addModels: [
            'gemini/gemini-2.5-pro',
            'groq/canopylabs/orpheus-tts-should-drop',
          ],
        },
      },
    });

    const combos = readComboModels(dbPath);
    const devBefore = combos.get('9Router-Dev')!;
    const agentBefore = combos.get('9Router-Agent')!;

    const dev = rankComboModels('9Router-Dev', '9router', devBefore, config, { maxShrinkRatio: 0.15 });
    const agent = rankComboModels('9Router-Agent', '9router', agentBefore, config, { maxShrinkRatio: 0.15 });

    const devAfter = dev.rankedModels.map((m) => m.id);
    const agentAfter = agent.rankedModels.map((m) => m.id);

    // Caller arrays must not be mutated
    expect(devBefore.length).toBe(initialModels.length);
    expect(agentBefore.length).toBe(initialModels.length);

    // 0 paid and 0 non-chat retained (including rejected addModels)
    expect(dev.rankedModels.every((m) => m.priceStatus !== 'PAID')).toBe(true);
    expect(agent.rankedModels.every((m) => m.priceStatus !== 'PAID')).toBe(true);
    expect(devAfter).not.toContain('ds/deepseek-v4.1-flash');
    expect(devAfter).not.toContain('ds/deepseek-paid-should-drop');
    expect(agentAfter).not.toContain('groq/canopylabs/orpheus-v1-english');
    expect(agentAfter).not.toContain('groq/canopylabs/orpheus-tts-should-drop');

    // Valid addModels are present
    expect(devAfter).toContain('oc/nemotron-3-super-free');
    expect(agentAfter).toContain('gemini/gemini-2.5-pro');

    // All nvidia/* strictly at the bottom tail even with interleaving.enabled=true
    for (const ids of [devAfter, agentAfter]) {
      const nv = nvidiaIndices(ids);
      expect(nv.length).toBe(4);
      expect(nv).toEqual([ids.length - 4, ids.length - 3, ids.length - 2, ids.length - 1]);
      expect(ids.slice(0, nv[0]!).some((id) => id.startsWith('nvidia/'))).toBe(false);
    }

    // Clear workload differentiation between Dev and Agent
    expect(devAfter[0]).toBe('openrouter/qwen/qwen3-coder:free');
    expect(agentAfter[0]).toBe('gemini/gemini-2.5-flash');
    expect(devAfter.slice(0, 10)).not.toEqual(agentAfter.slice(0, 10));

    // Idempotent re-rank
    const devRe = rankComboModels('9Router-Dev', '9router', devAfter, config, { maxShrinkRatio: 0.15 });
    const agentRe = rankComboModels('9Router-Agent', '9router', agentAfter, config, { maxShrinkRatio: 0.15 });
    expect(devRe.positionChangesCount).toBe(0);
    expect(devRe.droppedCount).toBe(0);
    expect(agentRe.positionChangesCount).toBe(0);
    expect(agentRe.droppedCount).toBe(0);

    // Adapter snapshot + mutation + rollback restore on temp DB
    const adapter = new NineRouterAdapter({ dbPath, isolated: true, stateDir: dir });
    const snapshot = await adapter.createSnapshot();
    expect(snapshot.combos.length).toBe(2);
    const synthPlan = {
      id: 'synth-rehearsal-undo',
      target: '9router',
      timestamp: new Date().toISOString(),
      additions: [
        {
          id: 'routersync-synth-check',
          name: 'Synth Check',
          strategy: 'fallback' as const,
          models: ['oc/big-pickle'],
          managed: true,
        },
      ],
      modifications: [],
      deletions: [],
      reasons: {},
    };
    const applied = await adapter.applyPlan(
      synthPlan,
      sandboxRouterPlanAudit({ dbPath, routerName: '9router', plan: synthPlan, stateDir: dir })
    );
    expect(applied.success).toBe(true);
    expect((await adapter.readCombos()).length).toBe(3);
    expect(
      await adapter.rollback(
        snapshot,
        sandboxRouterRollbackAudit({ dbPath, routerName: '9router', snapshot, stateDir: dir })
      )
    ).toBe(true);
    const restored = await adapter.readCombos();
    expect(restored.length).toBe(2);
    for (const c of restored) {
      expect(c.models.length).toBe(initialModels.length);
    }
    expect(integrityOk(dbPath)).toBe(true);
  });

  it.skipIf(!fs.existsSync(LIVE_DB) || !STAGED_SPEC_PATH || !fs.existsSync(STAGED_SPEC_PATH))(
    'rehearses staged spec on a temp clone of the local live 9Router DB',
    async () => {
      const dir = makeTempDir('rs-e2e-liveclone-');
      const rehearsalDb = path.join(dir, 'data.sqlite');
      fs.copyFileSync(LIVE_DB, rehearsalDb);
      for (const suffix of ['-shm', '-wal']) {
        const src = LIVE_DB + suffix;
        if (fs.existsSync(src)) fs.copyFileSync(src, rehearsalDb + suffix);
      }

      expect(integrityOk(rehearsalDb)).toBe(true);

      const { config } = loadRankingConfig(STAGED_SPEC_PATH, { quiet: true });
      const modelsByCombo = readComboModels(rehearsalDb);
      expect(modelsByCombo.has('9Router-Dev')).toBe(true);
      expect(modelsByCombo.has('9Router-Agent')).toBe(true);

      const devBefore = modelsByCombo.get('9Router-Dev')!;
      const agentBefore = modelsByCombo.get('9Router-Agent')!;

      const dev = rankComboModels('9Router-Dev', '9router', devBefore, config, { maxShrinkRatio: 0.10 });
      const agent = rankComboModels('9Router-Agent', '9router', agentBefore, config, { maxShrinkRatio: 0.10 });

      const devAfter = dev.rankedModels.map((m) => m.id);
      const agentAfter = agent.rankedModels.map((m) => m.id);

      const devAdded = devAfter.filter((id) => !devBefore.includes(id));
      const agentAdded = agentAfter.filter((id) => !agentBefore.includes(id));

      // Invariant I3 (>= 2 steps) and shrink cap
      expect(dev.retainedCount).toBeGreaterThanOrEqual(2);
      expect(agent.retainedCount).toBeGreaterThanOrEqual(2);
      expect(dev.shrinkCappedCount ?? 0).toBe(0);
      expect(agent.shrinkCappedCount ?? 0).toBe(0);

      // 0 paid models retained
      expect(dev.rankedModels.every((m) => m.priceStatus !== 'PAID')).toBe(true);
      expect(agent.rankedModels.every((m) => m.priceStatus !== 'PAID')).toBe(true);

      // All nvidia/* strictly at bottom tail
      const devNv = nvidiaIndices(devAfter);
      const agentNv = nvidiaIndices(agentAfter);
      expect(devNv.length).toBeGreaterThan(0);
      expect(agentNv.length).toBeGreaterThan(0);
      const devTail = Array.from({ length: devNv.length }, (_, i) => dev.retainedCount - devNv.length + i);
      const agentTail = Array.from({ length: agentNv.length }, (_, i) => agent.retainedCount - agentNv.length + i);
      expect(devNv).toEqual(devTail);
      expect(agentNv).toEqual(agentTail);
      expect(devAfter.slice(0, devNv[0]!).some((id) => id.startsWith('nvidia/'))).toBe(false);
      expect(agentAfter.slice(0, agentNv[0]!).some((id) => id.startsWith('nvidia/'))).toBe(false);

      // Intra-family version rule: nemotron-3.5-super-vl ranks ahead of nemotron-3-ultra
      const idxSuperVl = agentAfter.indexOf('openrouter/nvidia/nemotron-3.5-super-vl:free');
      const idxUltra = agentAfter.indexOf('openrouter/nvidia/nemotron-3-ultra-550b-a55b:free');
      if (idxSuperVl >= 0 && idxUltra >= 0) {
        expect(idxSuperVl).toBeLessThan(idxUltra);
      }

      // Distinct Top-15 between Dev and Agent
      expect(devAfter.slice(0, 15)).not.toEqual(agentAfter.slice(0, 15));
      expect(dev.rankedModels[0]?.id).not.toBe(agent.rankedModels[0]?.id);

      // Idempotent re-rank
      const devRe = rankComboModels('9Router-Dev', '9router', devAfter, config, { maxShrinkRatio: 0.10 });
      const agentRe = rankComboModels('9Router-Agent', '9router', agentAfter, config, { maxShrinkRatio: 0.10 });
      expect(devRe.positionChangesCount).toBe(0);
      expect(devRe.droppedCount).toBe(0);
      expect(agentRe.positionChangesCount).toBe(0);
      expect(agentRe.droppedCount).toBe(0);

      // Undo / restore on temp DB
      const adapter = new NineRouterAdapter({ dbPath: rehearsalDb, isolated: true, stateDir: dir });
      const snapshot = await adapter.createSnapshot();
      expect(snapshot.combos.length).toBe(2);
      const undoPlan = {
        id: 'rehearsal-undo',
        target: '9router',
        timestamp: new Date().toISOString(),
        additions: [
          {
            id: 'routersync-rehearsal-undo',
            name: 'Rehearsal Undo',
            strategy: 'fallback' as const,
            models: ['oc/big-pickle'],
            managed: true,
          },
        ],
        modifications: [],
        deletions: [],
        reasons: {},
      };
      const applied = await adapter.applyPlan(
        undoPlan,
        sandboxRouterPlanAudit({
          dbPath: rehearsalDb,
          routerName: '9router',
          plan: undoPlan,
          stateDir: dir,
        })
      );
      expect(applied.success).toBe(true);
      expect((await adapter.readCombos()).length).toBe(3);
      expect(
        await adapter.rollback(
          snapshot,
          sandboxRouterRollbackAudit({
            dbPath: rehearsalDb,
            routerName: '9router',
            snapshot,
            stateDir: dir,
          })
        )
      ).toBe(true);
      const restored = await adapter.readCombos();
      expect(restored.length).toBe(2);
      for (const c of restored) {
        expect(c.models.length).toBe(devBefore.length);
      }
      expect(integrityOk(rehearsalDb)).toBe(true);

      console.log(`E2E-REHEARSAL 9Router-Dev before=${devBefore.length} after=${dev.retainedCount} dropped=${dev.droppedCount} added=${devAdded.length} shrinkCapped=${dev.shrinkCappedCount ?? 0}`);
      console.log(`E2E-REHEARSAL 9Router-Dev Top-15 AFTER: ${JSON.stringify(devAfter.slice(0, 15))}`);
      console.log(`E2E-REHEARSAL 9Router-Dev nvidia indices [${devNv[0]}..${devNv[devNv.length - 1]}] count=${devNv.length} retained=${dev.retainedCount}`);
      console.log(`E2E-REHEARSAL 9Router-Agent before=${agentBefore.length} after=${agent.retainedCount} dropped=${agent.droppedCount} added=${agentAdded.length} shrinkCapped=${agent.shrinkCappedCount ?? 0}`);
      console.log(`E2E-REHEARSAL 9Router-Agent Top-15 AFTER: ${JSON.stringify(agentAfter.slice(0, 15))}`);
      console.log(`E2E-REHEARSAL 9Router-Agent nvidia indices [${agentNv[0]}..${agentNv[agentNv.length - 1]}] count=${agentNv.length} retained=${agent.retainedCount}`);
      console.log(`E2E-REHEARSAL re-rank dev moved=${devRe.positionChangesCount} dropped=${devRe.droppedCount} | agent moved=${agentRe.positionChangesCount} dropped=${agentRe.droppedCount}`);
      console.log('E2E-REHEARSAL undo/restore: 3 -> 2 combos, intact steps, integrity=ok');
    }
  );
});
