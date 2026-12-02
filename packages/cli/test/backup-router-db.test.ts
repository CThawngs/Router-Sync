import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { openBetterSqlite3, clearConfiguredRouterDbPaths } from '@routersync/core';
import { backupRouterDb } from '../src/sync/write.js';

describe('backupRouterDb (pre-write SQLite backup on read-only WAL connection)', () => {
  let tmpDir: string;
  let origNineDb: string | undefined;
  let origLocalAppData: string | undefined;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rs-backup-router-db-'));
    origNineDb = process.env['ROUTERSYNC_9ROUTER_DB'];
    origLocalAppData = process.env['LOCALAPPDATA'];
    clearConfiguredRouterDbPaths();
  });

  afterEach(() => {
    clearConfiguredRouterDbPaths();
    if (origNineDb === undefined) delete process.env['ROUTERSYNC_9ROUTER_DB'];
    else process.env['ROUTERSYNC_9ROUTER_DB'] = origNineDb;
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
});
