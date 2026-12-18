/**
 * Reusable online SQLite backup, read-only `PRAGMA quick_check` verifier,
 * directory listing, and retention helper for Branch-2 live router writes (#152 / #145).
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { backupAsync, getDefaultRestrictDir, isPathInsideDir, openBetterSqlite3, type SqliteDriver } from '@routersync/core';
import { defaultBackupsDir } from './add-plan-generator.js';
import { pruneRouterBackupsSafely } from './write.js';

export const DEFAULT_SQLITE_BACKUP_RETENTION = 5;
export const BRANCH2_BACKUP_PREFIX = '9router-branch2';

export interface SqliteBackupFileEntry { name: string; path: string; bytes: number; mtimeMs: number; }

export interface CreateOnlineSqliteBackupOptions {
  sourceDbPath: string;
  backupsDir?: string | undefined;
  stateDir?: string | undefined;
  prefix?: string | undefined;
  maxKeep?: number | undefined;
  now?: Date | undefined;
  backupImpl?: ((sourceDbPath: string, destPath: string) => Promise<void>) | undefined;
  quickCheckImpl?: ((destPath: string) => { ok: boolean; detail: string }) | undefined;
}

export interface CreateOnlineSqliteBackupResult { path: string; bytes: number; quickCheck: 'ok'; prunedPaths: string[]; }

function isInsideOsTmpDir(candidatePath: string): boolean {
  const rawTmp = os.tmpdir();
  if (isPathInsideDir(candidatePath, rawTmp)) return true;
  try {
    const realTmp = fs.realpathSync(rawTmp);
    let cur = path.resolve(candidatePath);
    const tail: string[] = [];
    while (!fs.existsSync(cur) && path.dirname(cur) !== cur) {
      tail.unshift(path.basename(cur));
      cur = path.dirname(cur);
    }
    const realCandidate = fs.existsSync(cur) ? path.join(fs.realpathSync(cur), ...tail) : path.resolve(candidatePath);
    return isPathInsideDir(realCandidate, realTmp);
  } catch { return false; }
}

export const resolveSqliteBackupsDir = (explicitBackupsDir?: string): string =>
  explicitBackupsDir ? path.resolve(explicitBackupsDir) : defaultBackupsDir();

export function resolveBackupsDirForState(stateDir: string, explicitBackupsDir?: string): string {
  if (explicitBackupsDir) return path.resolve(explicitBackupsDir);
  const def = defaultBackupsDir();
  return isInsideOsTmpDir(stateDir) && !isInsideOsTmpDir(def) ? path.join(path.resolve(stateDir), 'backups-branch2') : def;
}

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
  } catch { return []; }
}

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
  if ((restrictDir && !isPathInsideDir(targetDir, restrictDir)) || (isInsideOsTmpDir(options.sourceDbPath) && !isInsideOsTmpDir(targetDir))) {
    throw new Error('SQLITE_BACKUP_SANDBOX_VIOLATION: refusing to write backup outside os.tmpdir() sandbox');
  }
  fs.mkdirSync(targetDir, { recursive: true });
  const prefix = (options.prefix ?? BRANCH2_BACKUP_PREFIX).trim() || BRANCH2_BACKUP_PREFIX;
  const stamp = (options.now ?? new Date()).toISOString().replace(/[:.]/g, '-');
  let destPath: string;
  do {
    destPath = path.join(targetDir, `${prefix}-${stamp}-${String(monotonicSeq++ % 100_000).padStart(5, '0')}.sqlite`);
  } while (fs.existsSync(destPath));

  try { await (options.backupImpl ?? backupAsync)(options.sourceDbPath, destPath); }
  catch (err) {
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
  const pruneRes = pruneRouterBackupsSafely({
    backupsDir: targetDir, routerPrefix: prefix, maxKeepPerRouter: maxKeep,
    stateDir: options.stateDir, newlyCreatedBackup: { path: destPath, integrity: 'ok', bytes },
  });
  return { path: destPath, bytes, quickCheck: 'ok', prunedPaths: pruneRes.pruned };
}
