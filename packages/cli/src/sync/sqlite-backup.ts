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
export const BRANCH2_BACKUP_PREFIX = 'branch2-9router';
export const DEFAULT_BACKUP_WARN_MAX_FILES = 10;
export const DEFAULT_BACKUP_WARN_MAX_BYTES = 2 * 1024 * 1024 * 1024; // 2 GiB

export interface SqliteBackupFileEntry { name: string; path: string; bytes: number; mtimeMs: number; }
export interface CreateOnlineSqliteBackupResult { path: string; bytes: number; quickCheck: 'ok'; prunedPaths: string[]; }
export interface CreateOnlineSqliteBackupOptions {
  sourceDbPath: string; backupsDir?: string | undefined; stateDir?: string | undefined;
  prefix?: string | undefined; maxKeep?: number | undefined; now?: Date | undefined;
  backupImpl?: ((sourceDbPath: string, destPath: string) => Promise<void>) | undefined;
  quickCheckImpl?: ((destPath: string) => { ok: boolean; detail: string }) | undefined;
}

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

export interface InspectSqliteBackupUsageOptions {
  backupsDir?: string | undefined;
  maxFiles?: number | undefined;
  maxBytes?: number | undefined;
}

export interface SqliteBackupUsageReport {
  fileCount: number;
  totalBytes: number;
  formattedSize: string;
  maxFiles: number;
  maxBytes: number;
  countExceeded: boolean;
  bytesExceeded: boolean;
  exceeded: boolean;
  reasonCodes: Array<'BACKUP_COUNT_EXCEEDED' | 'BACKUP_SIZE_EXCEEDED'>;
  warningMessage: string;
}

function formatBackupBytes(bytes: number): string {
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GiB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

/** Strictly read-only backup count & size check across all `*.sqlite` backups (`0` writes, `0` deletions). */
export function inspectSqliteBackupUsage(options: InspectSqliteBackupUsageOptions = {}): SqliteBackupUsageReport {
  const files = listSqliteBackups(options.backupsDir);
  const fileCount = files.length;
  const totalBytes = files.reduce((sum, entry) => sum + entry.bytes, 0);
  const maxFiles = options.maxFiles !== undefined ? Math.max(1, Math.floor(options.maxFiles)) : DEFAULT_BACKUP_WARN_MAX_FILES;
  const maxBytes = options.maxBytes !== undefined ? Math.max(1, Math.floor(options.maxBytes)) : DEFAULT_BACKUP_WARN_MAX_BYTES;
  const countExceeded = fileCount >= maxFiles;
  const bytesExceeded = totalBytes >= maxBytes;
  const exceeded = countExceeded || bytesExceeded;
  const reasonCodes: Array<'BACKUP_COUNT_EXCEEDED' | 'BACKUP_SIZE_EXCEEDED'> = [];
  if (countExceeded) reasonCodes.push('BACKUP_COUNT_EXCEEDED');
  if (bytesExceeded) reasonCodes.push('BACKUP_SIZE_EXCEEDED');
  const formattedSize = formatBackupBytes(totalBytes);
  const warningMessage = exceeded
    ? `[BACKUP-USAGE-WARNING] SQLite backups reached warning threshold: files=${fileCount}/${maxFiles}, totalSize=${formattedSize}/${formatBackupBytes(maxBytes)}. Warning-only (0 files deleted); preview safe cleanup read-only via planRouterBackupPrune.`
    : '';
  return { fileCount, totalBytes, formattedSize, maxFiles, maxBytes, countExceeded, bytesExceeded, exceeded, reasonCodes, warningMessage };
}

export function listSqliteBackups(explicitBackupsDir?: string): SqliteBackupFileEntry[] {
  const dir = resolveSqliteBackupsDir(explicitBackupsDir);
  try {
    if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) return [];
    const entries: SqliteBackupFileEntry[] = [];
    for (const d of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!d.isFile() || !d.name.endsWith('.sqlite')) continue;
      const fullPath = path.join(dir, d.name);
      try { const st = fs.statSync(fullPath); entries.push({ name: d.name, path: fullPath, bytes: st.size, mtimeMs: st.mtimeMs }); } catch {}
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
  } catch (err) { return { ok: false, detail: err instanceof Error ? err.message : String(err) }; }
  finally { try { db?.close(); } catch {} }
}

function cleanupBackupFile(filePath: string): void {
  for (const candidate of [filePath, `${filePath}-wal`, `${filePath}-shm`]) { try { fs.rmSync(candidate, { force: true }); } catch {} }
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
  do { destPath = path.join(targetDir, `${prefix}-${stamp}-${String(monotonicSeq++ % 100_000).padStart(5, '0')}.sqlite`); } while (fs.existsSync(destPath));
  try { await (options.backupImpl ?? backupAsync)(options.sourceDbPath, destPath); }
  catch (err) { cleanupBackupFile(destPath); throw new Error(`SQLITE_BACKUP_FAILED: ${err instanceof Error ? err.message : String(err)}`); }
  const qc = (options.quickCheckImpl ?? verifySqliteQuickCheck)(destPath);
  if (!qc.ok) { cleanupBackupFile(destPath); throw new Error(`SQLITE_BACKUP_QUICK_CHECK_FAILED: ${qc.detail}`); }
  const bytes = fs.statSync(destPath).size;
  const maxKeep = Math.max(1, Math.floor(options.maxKeep ?? DEFAULT_SQLITE_BACKUP_RETENTION));
  const pruneRes = pruneRouterBackupsSafely({ backupsDir: targetDir, routerPrefix: prefix, maxKeepPerRouter: maxKeep, stateDir: options.stateDir, newlyCreatedBackup: { path: destPath, integrity: 'ok', bytes } });
  return { path: destPath, bytes, quickCheck: 'ok', prunedPaths: pruneRes.pruned };
}
