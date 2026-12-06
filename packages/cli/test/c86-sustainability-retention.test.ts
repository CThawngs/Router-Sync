/**
 * packages/cli/test/c86-sustainability-retention.test.ts
 *
 * C86 Wave 2 Sustainability & Operational Hardening Tests (Phục vụ: S6, S7, S9):
 *  1. `tick.log` 5-archive ring rotation (`tick.log.1` .. `tick.log.5`, ~25 MiB ceiling, >80h history).
 *  2. Fail-safe per-router SQLite backup retention (`K = 5` verified `PRAGMA integrity_check = ok`
 *     backups per router, Verify-Before-Prune gate, `apply-history.json` receipt pinning,
 *     corrupted-file non-eviction, and stale 0-byte / `-wal` / `-shm` orphan cleanup).
 *  3. Default `ROUTERSYNC_WATCHDOG_MS = 240000` (`watchdogDelayMs`) and windowless Windows
 *     `run-tick-headless.vbs` exit-code propagation (`WScript.Quit sh.Run(cmd, 0, True)`).
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { appendApplyReceipt, openBetterSqlite3, readApplyHistory } from '@routersync/core';
import {
  MAX_TICK_LOG_ARCHIVES,
  MAX_TICK_LOG_BYTES,
  rotateTickLogIfNeeded,
} from '../src/commands/tick.js';
import {
  DEFAULT_MAX_BACKUPS_PER_ROUTER,
  WAL_SHM_ORPHAN_MIN_AGE_MS,
  ZERO_BYTE_ORPHAN_MIN_AGE_MS,
  backupSqliteDbAtPath,
  pruneRouterBackupsSafely,
} from '../src/sync/write.js';
import { DEFAULT_WATCHDOG_MS, watchdogDelayMs } from '../src/command-classification.js';
import {
  DEFAULT_WINDOWS_WATCHDOG_MS,
  WINDOWS_HEADLESS_VBS_NAME,
  buildTickScheduleArtifacts,
  buildWindowsHeadlessVbs,
  runScheduleCommand,
} from '../src/commands/schedule.js';

function createValidSqliteDb(filePath: string, marker: string): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const db = openBetterSqlite3(filePath, { restrictToDir: dir });
  try {
    db.exec('CREATE TABLE IF NOT EXISTS combos (id TEXT PRIMARY KEY, name TEXT, models TEXT);');
    db.prepare('INSERT OR REPLACE INTO combos (id, name, models) VALUES (?, ?, ?)').run(
      'c1',
      marker,
      JSON.stringify(['groq/llama-3.3-70b-versatile'])
    );
  } finally {
    db.close();
  }
}

describe('C86 Sustainability: tick.log 5-archive rotation, per-router SQLite backup retention, and Windows headless watchdog', () => {
  let tmpDir: string;
  let savedStateDir: string | undefined;
  let savedWatchdog: string | undefined;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rs-c86-sustain-'));
    savedStateDir = process.env['ROUTERSYNC_STATE_DIR'];
    savedWatchdog = process.env['ROUTERSYNC_WATCHDOG_MS'];
  });

  afterEach(() => {
    if (savedStateDir === undefined) delete process.env['ROUTERSYNC_STATE_DIR'];
    else process.env['ROUTERSYNC_STATE_DIR'] = savedStateDir;
    if (savedWatchdog === undefined) delete process.env['ROUTERSYNC_WATCHDOG_MS'];
    else process.env['ROUTERSYNC_WATCHDOG_MS'] = savedWatchdog;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('rotates tick.log across 5 archives (tick.log.1 .. tick.log.5) and caps at 5 without creating tick.log.6', () => {
    expect(MAX_TICK_LOG_BYTES).toBe(5 * 1024 * 1024);
    expect(MAX_TICK_LOG_ARCHIVES).toBe(5);

    const logPath = path.join(tmpDir, 'tick.log');
    for (let round = 1; round <= 7; round += 1) {
      fs.writeFileSync(logPath, `ROUND-${round}-${'x'.repeat(256)}`, 'utf8');
      expect(rotateTickLogIfNeeded(logPath, 128)).toBe(true);
    }

    for (let idx = 1; idx <= 5; idx += 1) {
      const archive = `${logPath}.${idx}`;
      expect(fs.existsSync(archive), `Expected ${archive} to exist`).toBe(true);
    }
    expect(fs.existsSync(`${logPath}.6`)).toBe(false);

    // Newest archive (.1) has round 7, oldest (.5) has round 3
    expect(fs.readFileSync(`${logPath}.1`, 'utf8')).toContain('ROUND-7-');
    expect(fs.readFileSync(`${logPath}.2`, 'utf8')).toContain('ROUND-6-');
    expect(fs.readFileSync(`${logPath}.3`, 'utf8')).toContain('ROUND-5-');
    expect(fs.readFileSync(`${logPath}.4`, 'utf8')).toContain('ROUND-4-');
    expect(fs.readFileSync(`${logPath}.5`, 'utf8')).toContain('ROUND-3-');
  });

  it('retains K=5 verified backups per router independently so omniroute writes never evict 9router backups', () => {
    expect(DEFAULT_MAX_BACKUPS_PER_ROUTER).toBe(5);

    const stateDir = path.join(tmpDir, 'state');
    const backupsDir = path.join(tmpDir, 'backups');
    fs.mkdirSync(stateDir, { recursive: true });
    process.env['ROUTERSYNC_STATE_DIR'] = stateDir;

    const nineSrc = path.join(tmpDir, 'live-9router.sqlite');
    const omniSrc = path.join(tmpDir, 'live-omniroute.sqlite');
    createValidSqliteDb(nineSrc, 'NineCombo');
    createValidSqliteDb(omniSrc, 'OmniCombo');

    const nineCreated: string[] = [];
    for (let i = 0; i < 7; i += 1) {
      const bak = backupSqliteDbAtPath(nineSrc, backupsDir, '9router', { stateDir });
      expect(bak.integrity).toBe('ok');
      nineCreated.push(bak.path);
    }

    const omniCreated: string[] = [];
    for (let i = 0; i < 8; i += 1) {
      const bak = backupSqliteDbAtPath(omniSrc, backupsDir, 'omniroute', { stateDir });
      expect(bak.integrity).toBe('ok');
      omniCreated.push(bak.path);
    }

    const remaining = fs.readdirSync(backupsDir);
    const remainingNine = remaining.filter((f) => f.startsWith('9router-') && f.endsWith('.sqlite'));
    const remainingOmni = remaining.filter((f) => f.startsWith('omniroute-') && f.endsWith('.sqlite'));

    expect(remainingNine).toHaveLength(5);
    expect(remainingOmni).toHaveLength(5);

    // The 5 newest of each router survive; the 2 oldest of 9router and 3 oldest of omniroute were pruned
    for (const p of nineCreated.slice(-5)) expect(fs.existsSync(p)).toBe(true);
    for (const p of nineCreated.slice(0, 2)) expect(fs.existsSync(p)).toBe(false);
    for (const p of omniCreated.slice(-5)) expect(fs.existsSync(p)).toBe(true);
    for (const p of omniCreated.slice(0, 3)) expect(fs.existsSync(p)).toBe(false);
  });

  it('pins and NEVER deletes backups referenced in apply-history.json even when older than top K=5', () => {
    const stateDir = path.join(tmpDir, 'state-pinned');
    const backupsDir = path.join(tmpDir, 'backups-pinned');
    fs.mkdirSync(stateDir, { recursive: true });
    fs.mkdirSync(backupsDir, { recursive: true });

    const createdPaths: string[] = [];
    for (let i = 1; i <= 7; i += 1) {
      const bakPath = path.join(
        backupsDir,
        `omniroute-2026-12-0${i}T00-00-00-000Z.sqlite`
      );
      createValidSqliteDb(bakPath, `Combo-${i}`);
      createdPaths.push(bakPath);
    }

    // Pin the very oldest backup (#1) inside apply-history.json via official HMAC receipt
    const oldestPinnedPath = createdPaths[0]!;
    appendApplyReceipt(
      stateDir,
      {
        target: 'router:omniroute/Combo-1',
        appliedAt: '2026-12-01T00:00:00.000Z',
        appliedAtLevel: 'propose',
        authorizedVia: 'interactive-tty',
        planHash: 'a'.repeat(64),
        snapshotOrBackupRef: oldestPinnedPath,
        success: true,
        rolledBack: false,
        readBackVerified: true,
        readBackLevel: 'db-real',
        build: '@routersync/cli@1.0.0',
        operation: 'sync-apply',
        source: 'routersync-cli',
        sourceOrigin: 'verified',
      },
      { allowSyntheticFixture: true }
    );
    expect(readApplyHistory(stateDir).receipts).toHaveLength(1);

    const res = pruneRouterBackupsSafely({
      backupsDir,
      routerPrefix: 'omniroute',
      maxKeepPerRouter: 5,
      stateDir,
    });

    // Oldest (#1) is pinned and survives alongside the 5 newest valid backups (#3..#7), while unpinned #2 is pruned
    expect(fs.existsSync(oldestPinnedPath)).toBe(true);
    expect(res.pinned).toContain(oldestPinnedPath);
    for (const newest of createdPaths.slice(-5)) {
      expect(fs.existsSync(newest)).toBe(true);
    }
    expect(fs.existsSync(createdPaths[1]!)).toBe(false);
    expect(res.pruned).toEqual([createdPaths[1]!]);
  });

  it('enforces Verify-Before-Prune, never counts corrupted files toward K=5, and cleans stale 0-byte & orphan -wal/-shm files', () => {
    const stateDir = path.join(tmpDir, 'state-hygiene');
    const backupsDir = path.join(tmpDir, 'backups-hygiene');
    fs.mkdirSync(stateDir, { recursive: true });
    fs.mkdirSync(backupsDir, { recursive: true });

    const nowMs = Date.UTC(2026, 11, 6, 10, 0, 0);
    const validPaths: string[] = [];
    for (let i = 1; i <= 5; i += 1) {
      const p = path.join(backupsDir, `9router-2026-12-0${i}T01-00-00-000Z.sqlite`);
      createValidSqliteDb(p, `Valid-${i}`);
      validPaths.push(p);
    }

    // Gate 1: If newlyCreatedBackup failed integrity check, abort with 0 deletions!
    const aborted = pruneRouterBackupsSafely({
      backupsDir,
      routerPrefix: '9router',
      maxKeepPerRouter: 2,
      stateDir,
      newlyCreatedBackup: {
        path: path.join(backupsDir, '9router-2026-12-06T02-00-00-000Z.sqlite'),
        integrity: 'corrupt',
        bytes: 1024,
      },
      nowMs,
    });
    expect(aborted.skippedReason).toBe('new-backup-unverified');
    expect(aborted.pruned).toEqual([]);
    for (const p of validPaths) expect(fs.existsSync(p)).toBe(true);

    // Plant a newer corrupted non-SQLite file, a stale 0-byte .sqlite (>60m), and a stale orphan -wal/-shm (>24h)
    const corruptNewer = path.join(backupsDir, '9router-2026-12-06T03-00-00-000Z.sqlite');
    fs.writeFileSync(corruptNewer, 'NOT A VALID SQLITE HEADER AT ALL', 'utf8');
    const staleMtimeSec = (nowMs - ZERO_BYTE_ORPHAN_MIN_AGE_MS - 120_000) / 1000;
    fs.utimesSync(corruptNewer, staleMtimeSec, staleMtimeSec);

    const zeroByteStale = path.join(backupsDir, '9router-2026-12-02T02-16-02-746Z.sqlite');
    fs.writeFileSync(zeroByteStale, '', 'utf8');
    fs.utimesSync(zeroByteStale, staleMtimeSec, staleMtimeSec);

    const orphanWal = path.join(backupsDir, '9router-2026-11-10T00-00-00-000Z.sqlite-wal');
    const orphanShm = path.join(backupsDir, '9router-2026-11-10T00-00-00-000Z.sqlite-shm');
    fs.writeFileSync(orphanWal, 'stale-wal', 'utf8');
    fs.writeFileSync(orphanShm, 'stale-shm', 'utf8');
    const oldSidecarSec = (nowMs - WAL_SHM_ORPHAN_MIN_AGE_MS - 3600_000) / 1000;
    fs.utimesSync(orphanWal, oldSidecarSec, oldSidecarSec);
    fs.utimesSync(orphanShm, oldSidecarSec, oldSidecarSec);

    const cleaned = pruneRouterBackupsSafely({
      backupsDir,
      routerPrefix: '9router',
      maxKeepPerRouter: 5,
      stateDir,
      nowMs,
    });

    // All 5 valid backups MUST still exist (corruptNewer did NOT evict validPaths[0]!)
    for (const p of validPaths) {
      expect(fs.existsSync(p), `Valid backup ${p} must not be evicted by corrupt file`).toBe(true);
    }
    expect(fs.existsSync(zeroByteStale)).toBe(false);
    expect(fs.existsSync(orphanWal)).toBe(false);
    expect(fs.existsSync(orphanShm)).toBe(false);
    expect(cleaned.prunedSidecars).toContain(orphanWal);
    expect(cleaned.prunedSidecars).toContain(orphanShm);
  });

  it('defaults ROUTERSYNC_WATCHDOG_MS to 240000 and builds windowless run-tick-headless.vbs propagating real exit code', async () => {
    delete process.env['ROUTERSYNC_WATCHDOG_MS'];
    expect(DEFAULT_WATCHDOG_MS).toBe(240_000);
    expect(DEFAULT_WINDOWS_WATCHDOG_MS).toBe(240_000);
    expect(watchdogDelayMs()).toBe(240_000);

    process.env['ROUTERSYNC_WATCHDOG_MS'] = '300000';
    expect(watchdogDelayMs()).toBe(300_000);
    process.env['ROUTERSYNC_WATCHDOG_MS'] = '0';
    expect(watchdogDelayMs()).toBe(0);

    const vbs = buildWindowsHeadlessVbs({
      invocation: {
        node: 'C:\\Program Files\\nodejs\\node.exe',
        script: 'C:\\routersync\\packages\\cli\\dist\\index.js',
      },
      commandArgs: ['tick', '--mode', 'observe'],
    });
    expect(vbs).toContain('env("ROUTERSYNC_WATCHDOG_MS") = "240000"');
    expect(vbs).toContain('WScript.Quit sh.Run(cmd, 0, True)');
    expect(vbs).not.toContain('sh.Run(cmd, 0, False)');

    const artifacts = buildTickScheduleArtifacts({ mode: 'observe' });
    expect(artifacts.windowsHeadlessVbs).toContain('WScript.Quit sh.Run(cmd, 0, True)');
    expect(artifacts.windowsXml).toContain('<Hidden>true</Hidden>');

    // Verify Windows `schedule install` writes run-tick-headless.vbs + wscript.exe XML in isolated stateDir
    const winStateDir = path.join(tmpDir, 'win-sched-state');
    const schtasksCalls: Array<{ cmd: string; args: string[] }> = [];
    await runScheduleCommand({
      action: 'install',
      mode: 'observe',
      stateDir: winStateDir,
      platformOverride: 'win32',
      allowNonTtyForTest: true,
      spawnFn: (cmd, args) => {
        schtasksCalls.push({ cmd, args });
        return { status: 0, stdout: 'SUCCESS', stderr: '' };
      },
    });

    const vbsPath = path.join(winStateDir, WINDOWS_HEADLESS_VBS_NAME);
    const xmlPath = path.join(winStateDir, 'routersync-task.xml');
    expect(fs.existsSync(vbsPath)).toBe(true);
    expect(fs.existsSync(xmlPath)).toBe(true);
    expect(fs.readFileSync(vbsPath, 'utf8')).toContain('WScript.Quit sh.Run(cmd, 0, True)');
    const xmlContent = fs.readFileSync(xmlPath).subarray(2).toString('utf16le');
    expect(xmlContent).toContain('<Command>wscript.exe</Command>');
    expect(xmlContent).toContain('//B //NoLogo');
    expect(xmlContent).toContain('run-tick-headless.vbs');
    expect(schtasksCalls[0]?.cmd).toBe('schtasks');
  });
});
