/**
 * packages/adapter-omniroute/test/p0-3-combo-name.test.ts
 * P0-3: adapter OmniRoute `comboToPayload` đặt `payload.name = combo.name`.
 * Test đỏ trước: đọc JSON `data` sau ghi, khẳng định `name`.
 * Đột biến: bỏ dòng `payload.name = combo.name` → `data.name` undefined → CI đỏ.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { OmniRouteAdapter } from '../src/index.js';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
const { DatabaseSync } = require('node:sqlite');
import type { Plan, ComboDefinition } from '@routersync/adapter-sdk';
import {
  cleanupSandboxAuditDirs,
  sandboxRouterPlanAudit,
} from '../../../test/harness/sandbox-audit.js';

describe('P0-3 OmniRoute comboToPayload name', () => {
  let tmpDbPath: string;
  beforeEach(() => {
    tmpDbPath = path.join(os.tmpdir(), `omni_p03_${Date.now()}_${Math.random().toString(36).slice(2, 7)}.sqlite`);
    const db = new DatabaseSync(tmpDbPath);
    db.exec(`
      CREATE TABLE combos (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL UNIQUE,
        data TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        sort_order INTEGER NOT NULL DEFAULT 0,
        system_message TEXT DEFAULT NULL
      );
    `);
    db.close();
  });
  afterEach(() => {
    if (fs.existsSync(tmpDbPath)) fs.unlinkSync(tmpDbPath);
    cleanupSandboxAuditDirs();
  });

  it('sets payload.name = combo.name in data column after write', async () => {
    const adapter = new OmniRouteAdapter({ dbPath: tmpDbPath, isolated: true });
    const plan: Plan = {
      id: 'plan-p03-1',
      target: 'omniroute',
      timestamp: new Date().toISOString(),
      additions: [
        { id: 'c1', name: 'MyComboName', models: ['model-a', 'model-b'], sortOrder: 0, systemMessage: null } as unknown as ComboDefinition,
      ],
      modifications: [],
      deletions: [],
      reasons: {},
    };
    const result = await adapter.applyPlan(
      plan,
      sandboxRouterPlanAudit({ dbPath: tmpDbPath, routerName: 'omniroute', plan })
    );
    expect(result.success).toBe(true);

    const db = new DatabaseSync(tmpDbPath, { readonly: true });
    const row = db.prepare('SELECT data FROM combos WHERE id = ?').get('c1') as { data: string };
    db.close();
    const data = JSON.parse(row.data);
    expect(data.name).toBe('MyComboName');
  });
});
