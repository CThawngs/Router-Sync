import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { openBetterSqlite3, clearConfiguredRouterDbPaths, readApplyHistory } from '@routersync/core';
import { applyStepReordering, tableFence } from '../src/sync/write.js';

const ENV_KEYS = [
  'ROUTERSYNC_9ROUTER_DB',
  'ROUTERSYNC_OMNIROUTE_DB',
  'LOCALAPPDATA',
  'ROUTERSYNC_STATE_DIR',
  'ROUTERSYNC_ALLOW_LIVE_ROUTER_WRITE',
] as const;

function sha256(filePath: string): string {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

/** OmniRoute-shaped fixture (combos.data JSON column), same shape the adapter accepts. */
function createOmniRouteDb(dbPath: string, restrictDir: string): void {
  const db = openBetterSqlite3(dbPath, { restrictToDir: restrictDir });
  try {
    db.exec(`
      PRAGMA journal_mode = MEMORY;
      PRAGMA synchronous = OFF;
      CREATE TABLE combos (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        data TEXT NOT NULL,
        sort_order INTEGER DEFAULT 0,
        system_message TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE key_value (namespace TEXT, key TEXT, value TEXT);
    `);
    const data = JSON.stringify({
      name: 'TestCombo',
      strategy: 'fallback',
      models: ['nvidia/slow', 'openrouter/fast:free'],
    });
    db.prepare(
      'INSERT INTO combos (id, name, data, created_at, updated_at) VALUES (?, ?, ?, ?, ?)'
    ).run('o1', 'TestCombo', data, '2026-01-01', '2026-01-01');
  } finally {
    db.close();
  }
}

describe('RS-FIELD-07: rank --apply write gate + audit receipt', () => {
  let tmpDir: string;
  let saved: Record<string, string | undefined>;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rs-c68-p0-1-'));
    saved = {};
    for (const key of ENV_KEYS) saved[key] = process.env[key];
    clearConfiguredRouterDbPaths();
  });

  afterEach(() => {
    clearConfiguredRouterDbPaths();
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('refuses a router DB write outside os.tmpdir() when the live-write flag is unset (0 writes)', () => {
    const outsideDir = fs.mkdtempSync(path.join(os.homedir(), '.rs-c68-p0-1-outside-'));
    try {
      const dbPath = path.join(outsideDir, 'storage.sqlite');
      const stateDir = path.join(tmpDir, 'state');
      createOmniRouteDb(dbPath, outsideDir);
      process.env['ROUTERSYNC_OMNIROUTE_DB'] = dbPath;
      process.env['ROUTERSYNC_STATE_DIR'] = stateDir;
      delete process.env['ROUTERSYNC_ALLOW_LIVE_ROUTER_WRITE'];

      const before = sha256(dbPath);
      expect(() =>
        applyStepReordering('omniroute', [
          { id: 'o1', name: 'TestCombo', orderedModelIds: ['openrouter/fast:free', 'nvidia/slow'] },
        ])
      ).toThrow(/SANDBOX_OUTSIDE_TMPDIR/);

      expect(sha256(dbPath)).toBe(before);
      expect(fs.existsSync(path.join(stateDir, 'apply-history.json'))).toBe(false);
    } finally {
      fs.rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  it('writes an apply-history receipt carrying plan hash, build, backup path, fence and operation', () => {
    const dbPath = path.join(tmpDir, 'storage.sqlite');
    const stateDir = path.join(tmpDir, 'state');
    const backupPath = path.join(tmpDir, 'backup.sqlite');
    createOmniRouteDb(dbPath, tmpDir);
    process.env['ROUTERSYNC_OMNIROUTE_DB'] = dbPath;
    process.env['ROUTERSYNC_STATE_DIR'] = stateDir;
    process.env['ROUTERSYNC_ALLOW_LIVE_ROUTER_WRITE'] = '1';

    const fenceBefore = tableFence('omniroute');
    const outcome = applyStepReordering(
      'omniroute',
      [{ id: 'o1', name: 'TestCombo', orderedModelIds: ['openrouter/fast:free', 'nvidia/slow'] }],
      {
        operation: 'rank-apply',
        planHash: 'rank-testhash',
        backupPath,
        fenceBeforeDigest: fenceBefore.digest,
      }
    );
    expect(outcome.errors).toEqual([]);
    expect(outcome.written.map((c) => c.name)).toEqual(['TestCombo']);

    const history = readApplyHistory(stateDir);
    expect(history.present).toBe(true);
    expect(history.valid).toBe(true);
    expect(history.receipts).toHaveLength(1);

    const receipt = history.receipts[0]!;
    expect(receipt.target).toBe('router:omniroute/TestCombo');
    expect(receipt.operation).toBe('rank-apply');
    expect(receipt.planHash).toBe('rank-testhash');
    expect(receipt.source).toBe('routersync-cli');
    expect(receipt.build).toMatch(/^@routersync\/cli@/);
    expect(receipt.snapshotOrBackupRef).toBe(backupPath);
    expect(receipt.preDigest).toBe(fenceBefore.digest);
    expect(receipt.postDigest).toMatch(/^[0-9a-f]{16}$/);
  });
});
