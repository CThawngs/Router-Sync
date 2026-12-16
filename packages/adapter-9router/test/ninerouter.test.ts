/**
 * packages/adapter-9router/test/ninerouter.test.ts
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { NineRouterAdapter } from '../src/index.js';
import { applyPlanSafe, getManagedIds, readApplyHistory } from '@routersync/core';
import { createRequire } from 'node:module';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import type { Plan } from '@routersync/adapter-sdk';
import { FakeRouter } from '../../../test/harness/fake-router.js';
import {
  cleanupSandboxAuditDirs,
  sandboxRouterPlanAudit,
  sandboxRouterRollbackAudit,
} from '../../../test/harness/sandbox-audit.js';

const require = createRequire(import.meta.url);
// eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
const { DatabaseSync } = require('node:sqlite');

describe('NineRouterAdapter (Tier 3 SQLite + Health)', () => {
  let tmpDbPath: string;

  beforeEach(() => {
    tmpDbPath = path.join(os.tmpdir(), `9router_test_${Date.now()}_${Math.random().toString(36).substring(2, 7)}.sqlite`);
    // eslint-disable-next-line @typescript-eslint/no-unsafe-call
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
    if (fs.existsSync(tmpDbPath)) {
      fs.unlinkSync(tmpDbPath);
    }
    cleanupSandboxAuditDirs();
  });

  it('checks health via HTTP probe with 0 tokens', async () => {
    const mockFetch = async () =>
      new Response(JSON.stringify({ status: 'ok', timestamp: new Date().toISOString() }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });

    const adapter = new NineRouterAdapter({
      dbPath: tmpDbPath,
      healthUrl: 'http://localhost:20128/api/health',
      fetchFn: mockFetch as unknown as typeof fetch,
    });

    const health = await adapter.checkHealth();
    expect(health.ok).toBe(true);
    expect(health.status).toBe('ok');
    expect(health.latencyMs).toBeGreaterThanOrEqual(0);
  });

  it('reads combos and correlates strategies from settings', async () => {
    // eslint-disable-next-line @typescript-eslint/no-unsafe-call
    const db = new DatabaseSync(tmpDbPath);
    const now = new Date().toISOString();
    db.prepare(`
      INSERT INTO combos (id, name, kind, models, createdAt, updatedAt)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(
      'creative-combo',
      'Creative Combo',
      'custom',
      JSON.stringify(['claude-3-5-sonnet', 'gpt-4o']),
      now,
      now
    );

    db.prepare('UPDATE settings SET data = ? WHERE id = 1').run(
      JSON.stringify({
        comboStrategies: {
          'Creative Combo': 'round-robin',
        },
      })
    );
    db.close();

    const adapter = new NineRouterAdapter({ dbPath: tmpDbPath, isolated: true });
    const combos = await adapter.readCombos();

    expect(combos).toHaveLength(1);
    expect(combos[0]?.id).toBe('creative-combo');
    expect(combos[0]?.name).toBe('Creative Combo');
    expect(combos[0]?.strategy).toBe('round-robin');
    expect(combos[0]?.models).toEqual(['claude-3-5-sonnet', 'gpt-4o']);
  });

  it('applies a plan and verifies rollback works seamlessly', async () => {
    const adapter = new NineRouterAdapter({ dbPath: tmpDbPath, isolated: true });

    const initialSnapshot = await adapter.createSnapshot();
    expect(initialSnapshot.combos).toHaveLength(0);

    const plan: Plan = {
      id: 'plan_9router_1',
      target: '9router',
      timestamp: new Date().toISOString(),
      additions: [
        {
          id: 'combo-9r',
          name: 'Combo 9R',
          strategy: 'least-used',
          models: ['m1', 'm2'],
          managed: true,
        },
      ],
      modifications: [],
      deletions: [],
      reasons: {},
    };

    const applyResult = await adapter.applyPlan(
      plan,
      sandboxRouterPlanAudit({ dbPath: tmpDbPath, routerName: '9router', plan })
    );
    expect(applyResult.success).toBe(true);

    const combosAfter = await adapter.readCombos();
    expect(combosAfter).toHaveLength(1);
    expect(combosAfter[0]?.id).toBe('combo-9r');
    expect(combosAfter[0]?.strategy).toBe('least-used');

    // Rollback
    const rollbackOk = await adapter.rollback(
      initialSnapshot,
      sandboxRouterRollbackAudit({ dbPath: tmpDbPath, routerName: '9router', snapshot: initialSnapshot })
    );
    expect(rollbackOk).toBe(true);

    const combosRollback = await adapter.readCombos();
    expect(combosRollback).toHaveLength(0);
  });

  it('preserves combos.kind (e.g. "free") when modifying an existing combo', async () => {
    const seed = new DatabaseSync(tmpDbPath);
    const now = new Date().toISOString();
    seed
      .prepare('INSERT INTO combos (id, name, kind, models, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)')
      .run('combo-free', 'Free Combo', 'free', JSON.stringify(['m1']), now, now);
    seed.close();
    const adapter = new NineRouterAdapter({ dbPath: tmpDbPath, isolated: true });
    const plan: Plan = {
      id: 'plan_9router_kind',
      target: '9router',
      timestamp: new Date().toISOString(),
      additions: [],
      modifications: [
        { id: 'combo-free', name: 'Free Combo', strategy: 'fallback', models: ['m1', 'm2'], managed: true },
      ],
      deletions: [],
      reasons: {},
    };
    const res = await adapter.applyPlan(
      plan,
      sandboxRouterPlanAudit({ dbPath: tmpDbPath, routerName: '9router', plan })
    );
    expect(res.success).toBe(true);
    const check = new DatabaseSync(tmpDbPath);
    const row = check.prepare("SELECT kind, models FROM combos WHERE id = 'combo-free'").get() as {
      kind: string | null;
      models: string;
    };
    check.close();
    expect(row.kind).toBe('free');
    expect(JSON.parse(row.models)).toEqual(['m1', 'm2']);
  });

  // Owner brief 2026-10-15 §4a: serving-path wait ceiling >= 60 s, poll-based.
  // Fake clock: combo NOT listed at 25 s, listed at 40 s → verified. Proves the
  // DEFAULT ceiling (no override) tolerates the Gate L / AT-111 measured
  // reflection latency (19.7–31.2 s, n=3) — a correct write is never marked
  // STALE and rolled back wrongly.
  it('serving-path poll: not listed at 25 s, listed at 40 s → verified (default >= 60 s ceiling)', async () => {
    vi.useFakeTimers();
    try {
      const writeStart = Date.now();
      const mockFetch = (async (url: string | URL | Request) => {
        if (String(url).includes('/v1/models')) {
          const elapsed = Date.now() - writeStart;
          const data =
            elapsed >= 40_000
              ? [{ id: 'slow-combo' }]
              : [{ id: 'other-combo' }];
          return new Response(JSON.stringify({ data }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response('ok', { status: 200 });
      }) as unknown as typeof fetch;

      const adapter = new NineRouterAdapter({
        dbPath: tmpDbPath,
        clientApiKey: 'canar...89',
        fetchFn: mockFetch,
        // NO servingWaitMs override — the production default (>= 60 s) is under test.
      });

      const plan: Plan = {
        id: 'plan_slow_reflect',
        target: '9router',
        timestamp: new Date().toISOString(),
        additions: [
          {
            id: 'slow-combo',
            name: 'Slow Combo',
            strategy: 'fallback',
            models: ['m1'],
            managed: true,
          },
        ],
        modifications: [],
        deletions: [],
        reasons: {},
      };

      const applyPromise = adapter.applyPlan(
        plan,
        sandboxRouterPlanAudit({ dbPath: tmpDbPath, routerName: '9router', plan })
      );
      await vi.advanceTimersByTimeAsync(45_000);
      const res = await applyPromise;

      expect(res.success).toBe(true);
      expect(res.readBackVerified).toBe(true);
      expect(res.readBackLevel).toBe('existence-only');
      expect(res.applyState).toBe('verified');
    } finally {
      vi.useRealTimers();
    }
  });

  // Owner brief 2026-10-15 §4b: the ledger write path is real product code
  // (VITEST branch removed). Instance A writes a combo whose id has NO
  // routersync- prefix; the durable ledger in the injected state dir makes
  // instance B's rollback recognize it as managed and delete it.
  it('managed-id ledger: plain id written by instance A is recognized as managed by instance B rollback', async () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rs_ledger_test_'));
    try {
      const adapterA = new NineRouterAdapter({
        dbPath: tmpDbPath,
        isolated: true,
        stateDir,
      });
      const snapBefore = await adapterA.createSnapshot();
      expect(snapBefore.combos).toHaveLength(0);

      const planA: Plan = {
        id: 'plan_ledger_a',
        target: '9router',
        timestamp: new Date().toISOString(),
        additions: [
          {
            id: 'plain-managed-001',
            name: 'Plain Managed',
            strategy: 'fallback',
            models: ['m1'],
            managed: true,
          },
        ],
        modifications: [],
        deletions: [],
        reasons: {},
      };
      const resA = await adapterA.applyPlan(
        planA,
        sandboxRouterPlanAudit({ dbPath: tmpDbPath, routerName: '9router', plan: planA, stateDir })
      );
      expect(resA.success).toBe(true);

      // Durable ledger recorded the id (no prefix, cross-process recognition).
      expect(getManagedIds(stateDir)).toContain('plain-managed-001');

      // Instance B: fresh session set, same state dir → rollback deletes the row.
      const adapterB = new NineRouterAdapter({
        dbPath: tmpDbPath,
        isolated: true,
        stateDir,
      });
      const rollbackOk = await adapterB.rollback(
        snapBefore,
        sandboxRouterRollbackAudit({ dbPath: tmpDbPath, routerName: '9router', snapshot: snapBefore, stateDir })
      );
      expect(rollbackOk).toBe(true);

      const combos = await adapterB.readCombos();
      expect(combos.find((c) => c.id === 'plain-managed-001')).toBeUndefined();
    } finally {
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });
});

/**
 * M2-03 Phase 1 — Red-Before serving-path read-back tests.
 * Every assertion below targets behavior that does not exist on unpatched main.
 */
describe('M2-03: 9Router serving-path HTTP read-back', () => {
  let tmpDbPath: string;

  beforeEach(() => {
    tmpDbPath = path.join(
      os.tmpdir(),
      `9router_m203_${Date.now()}_${Math.random().toString(36).substring(2, 7)}.sqlite`
    );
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
    cleanupSandboxAuditDirs();
  });

  function seed(combo: { id: string; name: string; models: string[] }): void {
    const now = new Date().toISOString();
    const db = new DatabaseSync(tmpDbPath);
    db.prepare(
      'INSERT INTO combos (id, name, kind, models, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)'
    ).run(combo.id, combo.name, null, JSON.stringify(combo.models), now, now);
    db.close();
  }

  function rows(): Array<{ id: string; models: string }> {
    const db = new DatabaseSync(tmpDbPath);
    try {
      return db.prepare('SELECT id, models FROM combos ORDER BY id').all() as Array<{
        id: string;
        models: string;
      }>;
    } finally {
      db.close();
    }
  }

  function makePlan(additions: Plan['additions'], modifications: Plan['modifications']): Plan {
    return {
      id: `plan_m203_${Math.random().toString(36).substring(2, 9)}`,
      target: '9router',
      timestamp: new Date().toISOString(),
      additions,
      modifications,
      deletions: [],
      reasons: {},
    };
  }

  it('M2-03-T1: /v1/models delayed reflection is polled until the added/modified combos are served', async () => {
    const fake = new FakeRouter({ name: 'fake-nine-m203', reflectAfterPolls: 2 });
    await fake.startServer();
    try {
      seed({ id: 'existing-9', name: 'existing-9', models: ['m0'] });
      const initial = [
        { id: 'existing-9', name: 'existing-9', strategy: 'fallback', models: ['m0'], managed: true },
      ];
      const added = { id: 'delayed-9', name: 'delayed-9', strategy: 'fallback', models: ['m1'], managed: true };
      const modified = { ...initial[0]!, models: ['m0', 'm9'] };
      fake.setPreApplySnapshot(initial as never);
      fake.setReflectedCombos([modified, added] as never);
      fake.resetCounters();

      const adapter = new NineRouterAdapter({
        dbPath: tmpDbPath,
        clientApiKey: 'rs-m2-03-nine-test-key',
        apiBaseUrl: fake.baseUrl,
        servingWaitMs: 250,
      });
      const planT1 = makePlan([added], [modified]);
      const result = (await applyPlanSafe(adapter, planT1, {
        dryRun: false,
        audit: sandboxRouterPlanAudit({ dbPath: tmpDbPath, routerName: '9router', plan: planT1 }),
      })) as unknown as Record<string, unknown>;

      expect(result['success']).toBe(true);
      expect(result['readBackLevel']).toBe('existence-only');
      expect(result['canonicalReadBackLevel']).toBe('existence-only');
      expect(fake.modelsRequests).toBeGreaterThanOrEqual(2);
    } finally {
      await fake.stopServer();
    }
  });

  it('M2-03-T4: stale serving path triggers applier rollback and SQLite returns to the exact pre-apply snapshot', async () => {
    const fake = new FakeRouter({ name: 'fake-nine-stale', staleServingPath: true });
    await fake.startServer();
    try {
      seed({ id: 'existing-9', name: 'existing-9', models: ['m0'] });
      const initial = [
        { id: 'existing-9', name: 'existing-9', strategy: 'fallback', models: ['m0'], managed: true },
      ];
      const added = { id: 'stale-9', name: 'stale-9', strategy: 'fallback', models: ['m1'], managed: true };
      const modified = { ...initial[0]!, models: ['m0', 'm9'] };
      fake.setPreApplySnapshot(initial as never);
      fake.setReflectedCombos([modified, added] as never);
      const before = rows();

      const adapter = new NineRouterAdapter({
        dbPath: tmpDbPath,
        clientApiKey: 'rs-m2-03-nine-test-key',
        apiBaseUrl: fake.baseUrl,
        servingWaitMs: 200,
      });
      const planT1 = makePlan([added], [modified]);
      const result = (await applyPlanSafe(adapter, planT1, {
        dryRun: false,
        audit: sandboxRouterPlanAudit({ dbPath: tmpDbPath, routerName: '9router', plan: planT1 }),
      })) as unknown as Record<string, unknown>;

      expect(result['success']).toBe(false);
      expect(result['staleDetected']).toBe(true);
      expect(result['rollbackExecuted']).toBe(true);
      expect(rows()).toEqual(before);
    } finally {
      await fake.stopServer();
    }
  });

  it('M2-03-T5: isolated NineRouter apply reports canonical db-only read-back', async () => {
    seed({ id: 'existing-9', name: 'existing-9', models: ['m0'] });
    const initial = [
      { id: 'existing-9', name: 'existing-9', strategy: 'fallback', models: ['m0'], managed: true },
    ];
    const added = { id: 'isolated-9', name: 'isolated-9', strategy: 'fallback', models: ['m1'], managed: true };
    const adapter = new NineRouterAdapter({ dbPath: tmpDbPath, isolated: true, servingWaitMs: 100 });
    const planT5 = makePlan([added], []);
    const result = (await applyPlanSafe(adapter, planT5, {
      dryRun: false,
      audit: sandboxRouterPlanAudit({ dbPath: tmpDbPath, routerName: '9router', plan: planT5 }),
    })) as unknown as Record<string, unknown>;

    expect(result['success']).toBe(true);
    expect(result['readBackLevel']).toBe('db-only (degraded)');
    expect(result['canonicalReadBackLevel']).toBe('db-only');
  });
});

describe('NineRouterAdapter.rollback read-back verification', () => {
  let tmpDbPath: string;
  let stateDir: string;

  beforeEach(() => {
    tmpDbPath = path.join(
      os.tmpdir(),
      `9router_rb_${Date.now()}_${Math.random().toString(36).substring(2, 7)}.sqlite`
    );
    stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rs_9r_rb_state_'));
    // eslint-disable-next-line @typescript-eslint/no-unsafe-call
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
    if (fs.existsSync(stateDir)) fs.rmSync(stateDir, { recursive: true, force: true });
    cleanupSandboxAuditDirs();
  });

  function seedCombo(row: { id: string; name: string; kind: string | null; models: string[] }): void {
    const now = new Date().toISOString();
    // eslint-disable-next-line @typescript-eslint/no-unsafe-call
    const db = new DatabaseSync(tmpDbPath);
    db.prepare(
      'INSERT INTO combos (id, name, kind, models, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)'
    ).run(row.id, row.name, row.kind, JSON.stringify(row.models), now, now);
    db.close();
  }

  function execSql(sql: string): void {
    // eslint-disable-next-line @typescript-eslint/no-unsafe-call
    const db = new DatabaseSync(tmpDbPath);
    db.exec(sql);
    db.close();
  }

  it('applyPlanSafe reports rollbackExecuted=false and apply-history rolledBack=false when BEFORE UPDATE blocks rollback on STALE serving path', async () => {
    seedCombo({ id: 'routersync-existing', name: 'existing-9', kind: 'free', models: ['m0'] });
    execSql(`
      CREATE TRIGGER block_rollback_update BEFORE UPDATE ON combos
      WHEN length(NEW.models) < length(OLD.models)
      BEGIN
        SELECT RAISE(IGNORE);
      END;
    `);

    const staleFetch = (async () =>
      new Response(JSON.stringify({ data: [{ id: 'unrelated-combo' }] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })) as unknown as typeof fetch;

    const adapter = new NineRouterAdapter({
      dbPath: tmpDbPath,
      stateDir,
      clientApiKey: 'rs-rb-test-key',
      fetchFn: staleFetch,
      servingWaitMs: 60,
    });
    const plan: Plan = {
      id: 'plan_rb_stale_ignore',
      target: '9router',
      timestamp: new Date().toISOString(),
      additions: [],
      modifications: [
        {
          id: 'routersync-existing',
          name: 'existing-9',
          strategy: 'fallback',
          models: ['m0', 'm9'],
          managed: true,
        },
      ],
      deletions: [],
      reasons: {},
    };

    const result = await applyPlanSafe(adapter, plan, {
      dryRun: false,
      audit: sandboxRouterPlanAudit({ dbPath: tmpDbPath, routerName: '9router', plan, stateDir }),
    });

    expect(result.success).toBe(false);
    expect(result.staleDetected).toBe(true);
    expect(result.rollbackExecuted).toBe(false);

    const history = readApplyHistory(stateDir);
    expect(history.valid).toBe(true);
    expect(history.receipts).toHaveLength(1);
    expect(history.receipts[0]?.success).toBe(false);
    expect(history.receipts[0]?.rolledBack).toBe(false);
  });

  it('applyPlanSafe reports rollbackExecuted=false and apply-history rolledBack=false when AFTER UPDATE corrupts models during STALE rollback', async () => {
    seedCombo({ id: 'routersync-existing-2', name: 'existing-9b', kind: 'free', models: ['m0'] });
    execSql(`
      CREATE TRIGGER corrupt_rollback_models AFTER UPDATE ON combos
      WHEN NEW.models = '["m0"]'
      BEGIN
        UPDATE combos SET models = '["corrupted-during-rollback"]' WHERE id = NEW.id;
      END;
    `);

    const staleFetch = (async () =>
      new Response(JSON.stringify({ data: [{ id: 'unrelated-combo' }] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })) as unknown as typeof fetch;

    const adapter = new NineRouterAdapter({
      dbPath: tmpDbPath,
      stateDir,
      clientApiKey: 'rs-rb-test-key',
      fetchFn: staleFetch,
      servingWaitMs: 60,
    });
    const plan: Plan = {
      id: 'plan_rb_stale_corrupt',
      target: '9router',
      timestamp: new Date().toISOString(),
      additions: [],
      modifications: [
        {
          id: 'routersync-existing-2',
          name: 'existing-9b',
          strategy: 'fallback',
          models: ['m0', 'm9'],
          managed: true,
        },
      ],
      deletions: [],
      reasons: {},
    };

    const result = await applyPlanSafe(adapter, plan, {
      dryRun: false,
      audit: sandboxRouterPlanAudit({ dbPath: tmpDbPath, routerName: '9router', plan, stateDir }),
    });

    expect(result.success).toBe(false);
    expect(result.staleDetected).toBe(true);
    expect(result.rollbackExecuted).toBe(false);

    const history = readApplyHistory(stateDir);
    expect(history.valid).toBe(true);
    expect(history.receipts).toHaveLength(1);
    expect(history.receipts[0]?.success).toBe(false);
    expect(history.receipts[0]?.rolledBack).toBe(false);
  });

  it('direct rollback returns false when AFTER UPDATE alters models, name, or kind', async () => {
    const cases: Array<{ field: 'models' | 'name' | 'kind'; triggerBody: string }> = [
      {
        field: 'models',
        triggerBody: `UPDATE combos SET models = '["wrong-model"]' WHERE id = NEW.id;`,
      },
      {
        field: 'name',
        triggerBody: `UPDATE combos SET name = 'Tampered Name' WHERE id = NEW.id;`,
      },
      {
        field: 'kind',
        triggerBody: `UPDATE combos SET kind = 'tampered-kind' WHERE id = NEW.id;`,
      },
    ];

    for (const c of cases) {
      execSql('DELETE FROM combos; DROP TRIGGER IF EXISTS tamper_after_update;');
      seedCombo({ id: 'routersync-target', name: 'Original Name', kind: 'free', models: ['m0'] });
      const adapter = new NineRouterAdapter({ dbPath: tmpDbPath, isolated: true, stateDir });
      const snapshot = await adapter.createSnapshot();

      execSql(
        `UPDATE combos SET name = 'Mutated Name', kind = 'mutated', models = '["m0","m1"]' WHERE id = 'routersync-target';`
      );
      execSql(`
        CREATE TRIGGER tamper_after_update AFTER UPDATE ON combos
        BEGIN
          ${c.triggerBody}
        END;
      `);

      const ok = await adapter.rollback(
        snapshot,
        sandboxRouterRollbackAudit({ dbPath: tmpDbPath, routerName: '9router', snapshot, stateDir })
      );
      expect(ok, `Expected rollback to fail on tampered ${c.field}`).toBe(false);
    }
  });

  it('direct rollback returns false when BEFORE DELETE blocks deletion of a newly added combo', async () => {
    const adapter = new NineRouterAdapter({ dbPath: tmpDbPath, isolated: true, stateDir });
    const snapshot = await adapter.createSnapshot();

    const plan: Plan = {
      id: 'plan_rb_block_delete',
      target: '9router',
      timestamp: new Date().toISOString(),
      additions: [
        {
          id: 'routersync-added-row',
          name: 'Added Row',
          strategy: 'fallback',
          models: ['m1'],
          managed: true,
        },
      ],
      modifications: [],
      deletions: [],
      reasons: {},
    };
    const res = await adapter.applyPlan(
      plan,
      sandboxRouterPlanAudit({ dbPath: tmpDbPath, routerName: '9router', plan, stateDir })
    );
    expect(res.success).toBe(true);

    execSql(`
      CREATE TRIGGER block_combo_delete BEFORE DELETE ON combos
      BEGIN
        SELECT RAISE(IGNORE);
      END;
    `);

    const ok = await adapter.rollback(
      snapshot,
      sandboxRouterRollbackAudit({ dbPath: tmpDbPath, routerName: '9router', snapshot, stateDir })
    );
    expect(ok).toBe(false);
  });

  it('restores a combo that was managed=false at snapshot time after applyPlan modified it without touchedComboIds', async () => {
    seedCombo({ id: 'plain-adopted-combo', name: 'Plain Adopted', kind: 'free', models: ['m0'] });
    const adapterA = new NineRouterAdapter({ dbPath: tmpDbPath, isolated: true, stateDir });
    const snapshot = await adapterA.createSnapshot();
    expect(snapshot.combos.find((c) => c.id === 'plain-adopted-combo')?.managed).toBe(false);
    expect(snapshot.metadata?.['touchedComboIds']).toBeUndefined();

    const plan: Plan = {
      id: 'plan_rb_adopted_mod',
      target: '9router',
      timestamp: new Date().toISOString(),
      additions: [],
      modifications: [
        {
          id: 'plain-adopted-combo',
          name: 'Plain Adopted',
          strategy: 'fallback',
          models: ['m0', 'm2'],
          managed: true,
        },
      ],
      deletions: [],
      reasons: {},
    };

    const resA = await adapterA.applyPlan(
      plan,
      sandboxRouterPlanAudit({ dbPath: tmpDbPath, routerName: '9router', plan, stateDir })
    );
    expect(resA.success).toBe(true);

    const okSameSession = await adapterA.rollback(
      snapshot,
      sandboxRouterRollbackAudit({ dbPath: tmpDbPath, routerName: '9router', snapshot, stateDir })
    );
    expect(okSameSession).toBe(true);
    expect((await adapterA.readCombos()).find((c) => c.id === 'plain-adopted-combo')?.models).toEqual(['m0']);

    const resAgain = await adapterA.applyPlan(
      plan,
      sandboxRouterPlanAudit({ dbPath: tmpDbPath, routerName: '9router', plan, stateDir })
    );
    expect(resAgain.success).toBe(true);

    const adapterB = new NineRouterAdapter({ dbPath: tmpDbPath, isolated: true, stateDir });
    const okLedgerSession = await adapterB.rollback(
      snapshot,
      sandboxRouterRollbackAudit({ dbPath: tmpDbPath, routerName: '9router', snapshot, stateDir })
    );
    expect(okLedgerSession).toBe(true);
    expect((await adapterB.readCombos()).find((c) => c.id === 'plain-adopted-combo')?.models).toEqual(['m0']);
  });

  it('direct rollback returns false when settings table write aborts during strategy restore even if combos already match', async () => {
    seedCombo({
      id: 'routersync-settings-rb',
      name: 'Settings Rollback Target',
      kind: 'free',
      models: ['m0'],
    });
    execSql(
      `UPDATE settings SET data = '{"comboStrategies":{"Settings Rollback Target":{"fallbackStrategy":"priority"}}}' WHERE id = 1;`
    );

    const adapter = new NineRouterAdapter({ dbPath: tmpDbPath, isolated: true, stateDir });
    const snapshot = await adapter.createSnapshot();
    expect(
      snapshot.combos.find((c) => c.id === 'routersync-settings-rb')?.strategy
    ).toBe('priority');

    const plan: Plan = {
      id: 'plan_rb_strategy_only',
      target: '9router',
      timestamp: new Date().toISOString(),
      additions: [],
      modifications: [
        {
          id: 'routersync-settings-rb',
          name: 'Settings Rollback Target',
          strategy: 'round-robin',
          models: ['m0'],
          managed: true,
        },
      ],
      deletions: [],
      reasons: {},
    };

    const applyRes = await adapter.applyPlan(
      plan,
      sandboxRouterPlanAudit({ dbPath: tmpDbPath, routerName: '9router', plan, stateDir })
    );
    expect(applyRes.success).toBe(true);

    execSql(`
      CREATE TRIGGER abort_settings_rollback_insert BEFORE INSERT ON settings
      BEGIN
        SELECT RAISE(ABORT, 'settings_write_aborted');
      END;
      CREATE TRIGGER abort_settings_rollback_update BEFORE UPDATE ON settings
      BEGIN
        SELECT RAISE(ABORT, 'settings_write_aborted');
      END;
    `);

    const rollbackOk = await adapter.rollback(
      snapshot,
      sandboxRouterRollbackAudit({ dbPath: tmpDbPath, routerName: '9router', snapshot, stateDir })
    );
    expect(rollbackOk).toBe(false);
  });

  it('restores a non-prefixed combo via in-memory sessionWrittenIds when managed-ids.json is absent on disk', async () => {
    seedCombo({
      id: 'adopted-session-only',
      name: 'Adopted Session Only',
      kind: null,
      models: ['m0'],
    });

    const adapter = new NineRouterAdapter({ dbPath: tmpDbPath, isolated: true, stateDir });
    const snapBefore = await adapter.createSnapshot();
    expect(snapBefore.combos.find((c) => c.id === 'adopted-session-only')?.managed).toBe(false);
    expect(snapBefore.metadata?.['touchedComboIds']).toBeUndefined();

    const plan: Plan = {
      id: 'plan_rb_session_only',
      target: '9router',
      timestamp: new Date().toISOString(),
      additions: [],
      modifications: [
        {
          id: 'adopted-session-only',
          name: 'Adopted Session Only',
          strategy: 'fallback',
          models: ['m0', 'm3'],
          managed: true,
        },
      ],
      deletions: [],
      reasons: {},
    };

    const applyRes = await adapter.applyPlan(
      plan,
      sandboxRouterPlanAudit({ dbPath: tmpDbPath, routerName: '9router', plan, stateDir })
    );
    expect(applyRes.success).toBe(true);

    const ledgerFile = path.join(stateDir, 'managed-ids.json');
    if (fs.existsSync(ledgerFile)) {
      fs.unlinkSync(ledgerFile);
    }
    expect(getManagedIds(stateDir)).toEqual([]);

    const rollbackOk = await adapter.rollback(
      snapBefore,
      sandboxRouterRollbackAudit({
        dbPath: tmpDbPath,
        routerName: '9router',
        snapshot: snapBefore,
        stateDir,
      })
    );
    expect(rollbackOk).toBe(true);
    expect(
      (await adapter.readCombos()).find((c) => c.id === 'adopted-session-only')?.models
    ).toEqual(['m0']);
  });
});
