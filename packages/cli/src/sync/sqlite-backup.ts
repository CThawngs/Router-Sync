/**
 * Reusable online SQLite backup, read-only `PRAGMA quick_check` verifier,
 * directory listing, and retention helper for Branch-2 live router writes (#152 / #145).
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { backupAsync, getDefaultRestrictDir, isPathInsideDir, openBetterSqlite3, type SqliteDriver } from '@routersync/core';
import { defaultBackupsDir } from './add-plan-generator.js';

export const DEFAULT_SQLITE_BACKUP_RETENTION = 5;

export interface SqliteBackupFileEntry {
  name: string;
  path: string;
  bytes: number;
  mtimeMs: number;
}

export interface CreateOnlineSqliteBackupOptions {
  sourceDbPath: string;
  backupsDir?: string | undefined;
  prefix?: string | undefined;
  maxKeep?: number | undefined;
  now?: Date | undefined;
  backupImpl?: ((sourceDbPath: string, destPath: string) => Promise<void>) | undefined;
  quickCheckImpl?: ((destPath: string) => { ok: boolean; detail: string }) | undefined;
}

export interface CreateOnlineSqliteBackupResult {
  path: string;
  bytes: number;
  quickCheck: 'ok';
  prunedPaths: string[];
}

export const resolveSqliteBackupsDir = (explicitBackupsDir?: string): string =>
  explicitBackupsDir ? path.resolve(explicitBackupsDir) : defaultBackupsDir();

/** Strictly read-only listing of `.sqlite` backup files sorted newest-first (`0` disk writes). */
export function listSqliteBackups(explicitBackupsDir?: string): SqliteBackupFileEntry[] {
  const dir = resolveSqliteBackupsDir(explicitBackupsDir);
  try {
    if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) return [];
    const entries: SqliteBackupFileEntry[] = [];
    for (const d of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!d.isFile() || !d.name.endsWith('.sqlite')) continue;
      const fullPath = path.join(dir, d.name);
      try {
        const st = fs.statSync(fullPath);
        entries.push({ name: d.name, path: fullPath, bytes: st.size, mtimeMs: st.mtimeMs });
      } catch {}
    }
    return entries.sort((a, b) => b.name.localeCompare(a.name) || b.mtimeMs - a.mtimeMs);
  } catch {
    return [];
  }
}

/** Strictly read-only `PRAGMA quick_check` on a created backup file. */
export function verifySqliteQuickCheck(filePath: string): { ok: boolean; detail: string } {
  let db: SqliteDriver | undefined;
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile() || st.size <= 0) return { ok: false, detail: 'empty-or-not-file' };
    db = openBetterSqlite3(filePath, { readOnly: true });
    const rows = db.prepare('PRAGMA quick_check').all();
    const values = rows.map((r) => (r && typeof r === 'object' ? String(Object.values(r)[0]) : String(r)));
    return { ok: values.length === 1 && values[0] === 'ok', detail: values.join('; ') || 'unknown' };
  } catch (err) {
    return { ok: false, detail: err instanceof Error ? err.message : String(err) };
  } finally {
    try { db?.close(); } catch {}
  }
}

function cleanupBackupFile(filePath: string): void {
  for (const candidate of [filePath, `${filePath}-wal`, `${filePath}-shm`]) {
    try { fs.rmSync(candidate, { force: true }); } catch {}
  }
}

let monotonicSeq = 0;

export async function createOnlineSqliteBackup(options: CreateOnlineSqliteBackupOptions): Promise<CreateOnlineSqliteBackupResult> {
  const targetDir = resolveSqliteBackupsDir(options.backupsDir);
  const restrictDir = getDefaultRestrictDir();
  if (restrictDir && !isPathInsideDir(targetDir, restrictDir)) {
    throw new Error('SQLITE_BACKUP_SANDBOX_VIOLATION: backupsDir is outside active test sandbox');
  }
  fs.mkdirSync(targetDir, { recursive: true });
  const prefix = (options.prefix ?? '9router').trim() || '9router';
  const stamp = (options.now ?? new Date()).toISOString().replace(/[:.]/g, '-');
  let destPath: string;
  do {
    destPath = path.join(targetDir, `${prefix}-${stamp}-${String(monotonicSeq++ % 10_000).padStart(4, '0')}.sqlite`);
  } while (fs.existsSync(destPath));

  try {
    await (options.backupImpl ?? backupAsync)(options.sourceDbPath, destPath);
  } catch (err) {
    cleanupBackupFile(destPath);
    throw new Error(`SQLITE_BACKUP_FAILED: ${err instanceof Error ? err.message : String(err)}`);
  }
  const qc = (options.quickCheckImpl ?? verifySqliteQuickCheck)(destPath);
  if (!qc.ok) {
    cleanupBackupFile(destPath);
    throw new Error(`SQLITE_BACKUP_QUICK_CHECK_FAILED: ${qc.detail}`);
  }
  const bytes = fs.statSync(destPath).size;
  const maxKeep = Math.max(1, Math.floor(options.maxKeep ?? DEFAULT_SQLITE_BACKUP_RETENTION));
  const all = listSqliteBackups(targetDir).sort((a, b) =>
    a.path === destPath ? -1 : b.path === destPath ? 1 : b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name)
  );
  const prunedPaths: string[] = [];
  for (const stale of all.slice(maxKeep)) {
    cleanupBackupFile(stale.path);
    prunedPaths.push(stale.path);
  }
  return { path: destPath, bytes, quickCheck: 'ok', prunedPaths };
}
