import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  openBetterSqlite3,
  clearConfiguredRouterDbPaths,
  issueSandboxTestApprovalToken,
} from '@routersync/core';
import { backupRouterDb, applyStepReordering, restoreCombosFromBackup, readCombosWithDetails } from '../src/sync/write.js';

describe('backupRouterDb (pre-write SQLite backup on read-only WAL connection)', () => {
  let tmpDir: string;
  let origNineDb: string | undefined;
  let origOmniDb: string | undefined;
  let origLocalAppData: string | undefined;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rs-backup-router-db-'));
    origNineDb = process.env['ROUTERSYNC_9ROUTER_DB'];
    origOmniDb = process.env['ROUTERSYNC_OMNIROUTE_DB'];
    origLocalAppData = process.env['LOCALAPPDATA'];
    clearConfiguredRouterDbPaths();
  });

  afterEach(() => {
    clearConfiguredRouterDbPaths();
    if (origNineDb === undefined) delete process.env['ROUTERSYNC_9ROUTER_DB'];
    else process.env['ROUTERSYNC_9ROUTER_DB'] = origNineDb;
    if (origOmniDb === undefined) delete process.env['ROUTERSYNC_OMNIROUTE_DB'];
    else process.env['ROUTERSYNC_OMNIROUTE_DB'] = origOmniDb;
    if (origLocalAppData === undefined) delete process.env['LOCALAPPDATA'];
    else process.env['LOCALAPPDATA'] = origLocalAppData;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('creates an integrity-verified backup from a WAL-mode DB while a live writer is open', () => {
    const dbPath = path.join(tmpDir, 'source.sqlite');
    const localAppData = path.join(tmpDir, 'local-appdata');
    fs.mkdirSync(localAppData, { recursive: true });

    const writer = openBetterSqlite3(dbPath, { restrictToDir: tmpDir });
    writer.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE combos (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        models TEXT NOT NULL,
        createdAt TEXT NOT NULL,
        updatedAt TEXT NOT NULL
      );
      INSERT INTO combos VALUES (
        'c1', 'TestCombo', '["openrouter/a:free","nvidia/b"]', '2026-01-01', '2026-01-01'
      );
    `);

    process.env['ROUTERSYNC_9ROUTER_DB'] = dbPath;
    process.env['LOCALAPPDATA'] = localAppData;

    try {
      const backup = backupRouterDb('9router');
      expect(backup.integrity).toBe('ok');
      expect(backup.bytes).toBeGreaterThan(0);
      expect(fs.existsSync(backup.path)).toBe(true);
      expect(backup.path.startsWith(path.join(localAppData, 'routersync', 'backups'))).toBe(true);

      const check = openBetterSqlite3(backup.path, { readOnly: true });
      try {
        const row = check
          .prepare('SELECT name, models FROM combos WHERE id = ?')
          .get('c1') as { name: string; models: string } | undefined;
        expect(row).toEqual({
          name: 'TestCombo',
          models: '["openrouter/a:free","nvidia/b"]',
        });
      } finally {
        check.close();
      }
    } finally {
      writer.close();
    }
  });

  it('backs up, reorders, and restores OmniRoute combos (data JSON column) without SQL error', () => {
    const dbPath = path.join(tmpDir, 'omniroute.sqlite');
    const localAppData = path.join(tmpDir, 'local-appdata-omni');
    fs.mkdirSync(localAppData, { recursive: true });

    const writer = openBetterSqlite3(dbPath, { restrictToDir: tmpDir });
    writer.exec(`
      PRAGMA journal_mode = WAL;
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
    const initialData = JSON.stringify({ name: 'OmniCombo', strategy: 'fallback', models: ['nvidia/slow', 'openrouter/fast:free'] });
    writer.prepare('INSERT INTO combos (id, name, data, created_at, updated_at) VALUES (?, ?, ?, ?, ?)').run('o1', 'OmniCombo', initialData, '2026-01-01', '2026-01-01');

    process.env['ROUTERSYNC_OMNIROUTE_DB'] = dbPath;
    process.env['LOCALAPPDATA'] = localAppData;

    try {
      const backup = backupRouterDb('omniroute');
      expect(backup.integrity).toBe('ok');

      const stateDir = path.join(tmpDir, 'state');
      fs.mkdirSync(stateDir, { recursive: true });
      const reorderTok = issueSandboxTestApprovalToken({
        stateDir,
        targetPaths: [dbPath],
        planHash: 'plan-hash-backup-reorder',
        targets: ['router:omniroute/OmniCombo'],
      });
      const reorder = applyStepReordering(
        'omniroute',
        [{ id: 'o1', name: 'OmniCombo', orderedModelIds: ['openrouter/fast:free', 'nvidia/slow'] }],
        {
          operation: 'rank-apply',
          planHash: 'plan-hash-backup-reorder',
          source: 'routersync-cli',
          build: '@routersync/cli@1.0.0',
          stateDir,
          approvalToken: reorderTok.token,
        }
      );
      expect(reorder.errors).toEqual([]);
      expect(readCombosWithDetails('omniroute').get('OmniCombo')?.models).toEqual(['openrouter/fast:free', 'nvidia/slow']);

      const restoreTok = issueSandboxTestApprovalToken({
        stateDir,
        targetPaths: [dbPath],
        planHash: 'plan-hash-backup-restore',
        targets: ['router:omniroute/OmniCombo'],
      });
      const restored = restoreCombosFromBackup('omniroute', backup.path, {
        operation: 'undo-restore',
        planHash: 'plan-hash-backup-restore',
        source: 'routersync-cli',
        build: '@routersync/cli@1.0.0',
        stateDir,
        approvalToken: restoreTok.token,
        backupPath: backup.path,
      });
      expect(restored.errors).toEqual([]);
      expect(restored.before['OmniCombo']).toBe(2);
      expect(restored.after['OmniCombo']).toBe(2);
      expect(readCombosWithDetails('omniroute').get('OmniCombo')?.models).toEqual(['nvidia/slow', 'openrouter/fast:free']);
    } finally {
      writer.close();
    }
  });
});
