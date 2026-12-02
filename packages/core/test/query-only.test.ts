import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { openBetterSqlite3 } from '../src/index.js';
import { openReadOnlyDb } from '../src/readonly.js';

describe('C14 (c): query_only on read-only connections', () => {
  let dir: string;
  let dbPath: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rs-query-only-'));
    dbPath = path.join(dir, 't.sqlite');
    const db = openBetterSqlite3(dbPath, { restrictToDir: dir });
    db.exec("CREATE TABLE t (id TEXT); INSERT INTO t VALUES ('a');");
    db.close();
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('openBetterSqlite3 readOnly:true enables query_only', () => {
    const db = openBetterSqlite3(dbPath, { readOnly: true });
    try {
      expect(db.pragma('query_only')).toBe(1);
      expect(() => db.prepare("INSERT INTO t VALUES ('b')").run()).toThrow();
    } finally { db.close(); }
  });

  it('openBetterSqlite3 writable connection leaves query_only off', () => {
    const db = openBetterSqlite3(dbPath, { restrictToDir: dir });
    try {
      expect(db.pragma('query_only')).toBe(0);
    } finally { db.close(); }
  });

  it('openReadOnlyDb enables query_only', () => {
    const db = openReadOnlyDb(dbPath, { timeoutMs: 1000 });
    try {
      expect(db.pragma('query_only', { simple: true })).toBe(1);
    } finally { db.close(); }
  });

  it('openBetterSqlite3 readOnly:true allows backup() (WAL + concurrent writer) and restores query_only', () => {
    // Put source DB into WAL mode and keep an active writer open (simulating a live router).
    const writer = openBetterSqlite3(dbPath, { restrictToDir: dir });
    writer.exec("PRAGMA journal_mode = WAL; INSERT INTO t VALUES ('wal-row');");

    const backupPath = path.join(dir, 'snapshot.sqlite');
    const ro = openBetterSqlite3(dbPath, { readOnly: true, busyTimeoutMs: 5000 });
    try {
      expect(ro.pragma('query_only')).toBe(1);
      ro.backup(backupPath);
      // query_only must be restored immediately after backup() completes
      expect(ro.pragma('query_only')).toBe(1);
      expect(() => ro.prepare("INSERT INTO t VALUES ('blocked')").run()).toThrow();
    } finally {
      ro.close();
      writer.close();
    }

    // Verify the snapshot is intact and contains both committed and WAL rows.
    const verify = openBetterSqlite3(backupPath, { readOnly: true });
    try {
      const ic = verify.prepare('PRAGMA integrity_check').get() as Record<string, unknown>;
      expect(String(Object.values(ic)[0])).toBe('ok');
      const rows = verify.prepare('SELECT id FROM t ORDER BY id').all() as Array<{ id: string }>;
      expect(rows.map((r) => r.id)).toEqual(['a', 'wal-row']);
    } finally {
      verify.close();
    }
  });

  it('openBetterSqlite3 readOnly:true restores query_only even when backup() fails', () => {
    const existingDest = path.join(dir, 'already-exists.sqlite');
    fs.writeFileSync(existingDest, 'occupied', 'utf8');
    const ro = openBetterSqlite3(dbPath, { readOnly: true });
    try {
      // VACUUM INTO refuses to overwrite an existing file
      expect(() => ro.backup(existingDest)).toThrow();
      expect(ro.pragma('query_only')).toBe(1);
      expect(() => ro.prepare("INSERT INTO t VALUES ('blocked')").run()).toThrow();
    } finally {
      ro.close();
    }
  });
});
