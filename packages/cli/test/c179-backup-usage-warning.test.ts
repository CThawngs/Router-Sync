/**
 * Red-First unit & integration suite for Issue #145 (stacked on #152):
 * Read-only SQLite backup count & total size monitoring (`>= 10` files OR `>= 2 GiB` default,
 * configurable thresholds for tests), surfaced in `auto status` and deduplicated in `tick` inbox,
 * strictly warning-only (`0` user backup files deleted).
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runAutoStatusCommand, type AutoDeps, type AutoStatusOptions } from '../src/commands/auto.js';
import { runTickCommand, type TickCommandOptions } from '../src/commands/tick.js';
import { defaultBackupsDir } from '../src/sync/add-plan-generator.js';
import * as sqliteBackupMod from '../src/sync/sqlite-backup.js';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

type ExtendedAutoStatusOptions = AutoStatusOptions & {
  backupsDir?: string | undefined;
  backupWarnMaxFiles?: number | undefined;
  backupWarnMaxBytes?: number | undefined;
};

type ExtendedTickOptions = TickCommandOptions & {
  backupsDir?: string | undefined;
  backupWarnMaxFiles?: number | undefined;
  backupWarnMaxBytes?: number | undefined;
};

let rootDir: string;
let stateDir: string;
let backupsDir: string;
let configPath: string;
let outLines: string[];

function seedBackupFiles(count: number, bytesEach: number): string[] {
  fs.mkdirSync(backupsDir, { recursive: true });
  const payload = Buffer.alloc(bytesEach, 0x53);
  const prefixes = ['branch2-9router', '9router', 'omniroute'];
  const created: string[] = [];
  for (let i = 0; i < count; i += 1) {
    const prefix = prefixes[i % prefixes.length]!;
    const name = `${prefix}-2026-12-18T00-00-${String(i).padStart(2, '0')}-000Z-${String(i).padStart(5, '0')}.sqlite`;
    fs.writeFileSync(path.join(backupsDir, name), payload);
    created.push(name);
  }
  return created.sort();
}

const listBackupsOnDisk = (): string[] =>
  fs.existsSync(backupsDir) ? fs.readdirSync(backupsDir).filter((f) => f.endsWith('.sqlite')).sort() : [];

function makeAutoDeps(): AutoDeps {
  return {
    stateDir,
    platform: 'win32',
    out: (line) => outLines.push(line),
    err: () => undefined,
    scheduleQuery: () => ({ installed: false, os: 'windows', taskName: 'RouterSync', detail: 'none' }),
    readComboSteps: async () => null,
  };
}

function readBackupInboxWarnings(): Array<{ id: string; title: string; type: string; label?: string; body: string }> {
  const inboxPath = path.join(stateDir, 'inbox.json');
  if (!fs.existsSync(inboxPath)) return [];
  const raw = JSON.parse(fs.readFileSync(inboxPath, 'utf8')) as {
    items?: Array<{ id: string; title: string; type: string; label?: string; body: string }>;
  };
  return (raw.items ?? []).filter(
    (i) => i.label === 'BACKUP-USAGE-WARNING' || i.title.startsWith('[BACKUP-USAGE-WARNING]')
  );
}

async function runMinimalTick(extra: Partial<ExtendedTickOptions> = {}, nowMs = Date.now()): Promise<void> {
  const opts: ExtendedTickOptions = {
    configPath,
    stateDir,
    mode: 'propose',
    nowMs,
    minScanIntervalMs: 0,
    harnessTargets: [],
    fetchFn: async () => new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } }),
    json: true,
    ...extra,
  };
  await runTickCommand(opts);
}

beforeEach(() => {
  rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rs-c179-a3-'));
  stateDir = path.join(rootDir, 'state');
  const home = path.join(rootDir, 'home');
  const cfgHome = path.join(rootDir, 'cfg');
  const routerDir = path.join(rootDir, 'router');
  for (const d of [stateDir, home, cfgHome, routerDir]) fs.mkdirSync(d, { recursive: true });
  vi.stubEnv('ROUTERSYNC_STATE_DIR', stateDir);
  vi.stubEnv('ROUTERSYNC_HOME', home);
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  vi.stubEnv('APPDATA', cfgHome);
  vi.stubEnv('XDG_CONFIG_HOME', cfgHome);
  vi.stubEnv('LOCALAPPDATA', path.join(rootDir, 'localappdata'));
  vi.stubEnv('XDG_STATE_HOME', path.join(rootDir, 'xdg-state'));
  backupsDir = defaultBackupsDir();

  const dummyDbPath = path.join(routerDir, 'data.sqlite');
  const db = new Database(dummyDbPath);
  db.exec(`
    CREATE TABLE _meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE combos (id TEXT PRIMARY KEY, name TEXT UNIQUE NOT NULL, kind TEXT, models TEXT NOT NULL, createdAt TEXT NOT NULL, updatedAt TEXT NOT NULL);
    CREATE TABLE kv (scope TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY (scope, key));
    CREATE TABLE providerConnections (id TEXT PRIMARY KEY, provider TEXT NOT NULL, authType TEXT NOT NULL, name TEXT, email TEXT, priority INTEGER, isActive INTEGER DEFAULT 1, data TEXT NOT NULL, createdAt TEXT NOT NULL, updatedAt TEXT NOT NULL);
    CREATE TABLE providerNodes (id TEXT PRIMARY KEY, type TEXT, name TEXT, data TEXT NOT NULL, createdAt TEXT NOT NULL, updatedAt TEXT NOT NULL);
    CREATE TABLE settings (id INTEGER PRIMARY KEY CHECK (id = 1), data TEXT NOT NULL);
    INSERT INTO settings VALUES (1, '{}');
  `);
  db.close();
  configPath = path.join(rootDir, 'routersync.yaml');
  fs.writeFileSync(
    configPath,
    `version: 1\nrouters:\n  - id: nine\n    adapter: 9router\n    isolated: false\n    baseUrl: http://127.0.0.1:9\n    db:\n      path: ${JSON.stringify(dummyDbPath)}\n    reload:\n      type: none\nschedule:\n  intervalMinutes: 15\nresearch:\n  maxWeeklyResearchSessions: 5\n`,
    'utf8'
  );
  outLines = [];
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  fs.rmSync(rootDir, { recursive: true, force: true });
});

describe('SQLite backup count & total size usage warning (#145)', () => {
  it('(a) emits no warning when backup count and total size are below thresholds, and deletes 0 files', async () => {
    const seeded = seedBackupFiles(9, 256);

    const statusOpts: ExtendedAutoStatusOptions = { stateDir };
    const code = await runAutoStatusCommand(statusOpts, makeAutoDeps());
    expect(code).toBe(0);

    const statusText = outLines.join('\n');
    expect(statusText).toContain('Sao lưu SQLite: 9 tệp');
    expect(statusText).not.toContain('[BACKUP-USAGE-WARNING]');

    await runMinimalTick();
    expect(readBackupInboxWarnings()).toEqual([]);
    expect(listBackupsOnDisk()).toEqual(seeded);
  });

  it('(b) emits warning in auto status and deduplicated in tick inbox when file count >= default threshold (10) across all prefixes, deleting 0 files', async () => {
    const seeded = seedBackupFiles(10, 256);

    const statusOpts: ExtendedAutoStatusOptions = { stateDir };
    await runAutoStatusCommand(statusOpts, makeAutoDeps());
    const statusText = outLines.join('\n');
    expect(statusText).toContain('[BACKUP-USAGE-WARNING]');
    expect(statusText).toContain('10');
    expect(statusText).toContain('planRouterBackupPrune');
    expect(statusText).not.toContain(rootDir);
    expect(statusText).not.toContain(os.homedir());

    const t0 = Date.now();
    await runMinimalTick({}, t0);
    await runMinimalTick({}, t0 + 60_000);

    const warnings = readBackupInboxWarnings();
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.type).toBe('warning');
    expect(warnings[0]?.body).toContain('planRouterBackupPrune');
    expect(JSON.stringify(warnings[0])).not.toContain(rootDir);
    expect(JSON.stringify(warnings[0])).not.toContain(os.homedir());
    expect(listBackupsOnDisk()).toEqual(seeded);
  });

  it('(c) enforces default 2 GiB constant, stays silent at maxBytes - 1, and emits warning at exact boundary totalBytes === maxBytes without deleting any files (QA M2)', async () => {
    expect((sqliteBackupMod as { DEFAULT_BACKUP_WARN_MAX_BYTES?: number }).DEFAULT_BACKUP_WARN_MAX_BYTES).toBe(
      2 * 1024 * 1024 * 1024
    );
    expect((sqliteBackupMod as { DEFAULT_BACKUP_WARN_MAX_FILES?: number }).DEFAULT_BACKUP_WARN_MAX_FILES).toBe(10);

    const seeded = seedBackupFiles(3, 2048); // exact totalBytes = 6144 (count 3 < 10)

    // 1 byte below threshold (6144 < 6145) -> no warning.
    const belowOpts: ExtendedAutoStatusOptions = { stateDir, backupWarnMaxBytes: 6145 };
    await runAutoStatusCommand(belowOpts, makeAutoDeps());
    expect(outLines.join('\n')).not.toContain('[BACKUP-USAGE-WARNING]');
    await runMinimalTick({ backupWarnMaxBytes: 6145 }, Date.now());
    expect(readBackupInboxWarnings()).toEqual([]);
    outLines = [];

    // Exact boundary totalBytes === maxBytes (6144 === 6144) -> triggers warning, 0 files deleted.
    const exactOpts: ExtendedAutoStatusOptions = { stateDir, backupWarnMaxBytes: 6144 };
    await runAutoStatusCommand(exactOpts, makeAutoDeps());
    const statusText = outLines.join('\n');
    expect(statusText).toContain('[BACKUP-USAGE-WARNING]');
    expect(statusText).toContain('planRouterBackupPrune');
    expect(statusText).not.toContain(rootDir);
    expect(statusText).not.toContain(os.homedir());

    const t0 = Date.now() + 60_000;
    await runMinimalTick({ backupWarnMaxBytes: 6144 }, t0);
    await runMinimalTick({ backupWarnMaxBytes: 6144 }, t0 + 60_000);

    const warnings = readBackupInboxWarnings();
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.title).toContain('BACKUP_SIZE_EXCEEDED');
    expect(listBackupsOnDisk()).toEqual(seeded);
    for (const f of seeded) {
      expect(fs.statSync(path.join(backupsDir, f)).size).toBe(2048);
    }
  });

  it('(d) ignores non-.sqlite files (.txt, .json, .sqlite-wal, .tmp) in count, bytes, auto status, and tick warnings (kills D8)', async () => {
    const seeded = seedBackupFiles(9, 256); // 9 files, 2304 bytes (< 10 files and < 4096 bytes)
    const nonSqliteFiles = [
      'readme.txt',
      'metadata.json',
      'branch2-9router-2026-12-18T00-00-00-000Z-00000.sqlite-wal',
      'partial-backup.sqlite.tmp',
    ];
    const bigPayload = Buffer.alloc(4096, 0x4e);
    for (const name of nonSqliteFiles) {
      fs.writeFileSync(path.join(backupsDir, name), bigPayload);
    }

    const report = sqliteBackupMod.inspectSqliteBackupUsage({ backupsDir, maxFiles: 10, maxBytes: 4096 });
    expect(report.fileCount).toBe(9);
    expect(report.totalBytes).toBe(9 * 256);
    expect(report.exceeded).toBe(false);

    await runAutoStatusCommand({ stateDir, backupWarnMaxFiles: 10, backupWarnMaxBytes: 4096 }, makeAutoDeps());
    const statusText = outLines.join('\n');
    expect(statusText).toContain('Sao lưu SQLite: 9 tệp');
    expect(statusText).not.toContain('[BACKUP-USAGE-WARNING]');

    await runMinimalTick({ backupWarnMaxFiles: 10, backupWarnMaxBytes: 4096 }, Date.now());
    expect(readBackupInboxWarnings()).toEqual([]);
    expect(listBackupsOnDisk()).toEqual(seeded);
    for (const name of nonSqliteFiles) {
      expect(fs.existsSync(path.join(backupsDir, name))).toBe(true);
    }
  });
});
