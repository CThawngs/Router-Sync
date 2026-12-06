/**
 * packages/cli/test/c86-sustainability-retention.test.ts
 *
 * C86/C87 Sustainability, Default Backup Preservation & Legal Scope Notice Tests:
 *  1. `tick.log` 5-archive ring rotation (`tick.log.1` .. `tick.log.5`, ~25 MiB ceiling, >80h history).
 *  2. C87 §2.2b default backup preservation:
 *     (i) `backupSqliteDbAtPath` preserves ALL old backups by default (`pruneBackups: false`, `0` deletions even with >5 backups),
 *     (ii) `planRouterBackupPrune` lists exact filenames, dates, and byte sizes of old backups that would be deleted and kept/pinned (`0` deletions on disk),
 *     (iii) only explicit `pruneBackups: true` performs `K = 5` verified retention per router with `apply-history.json` receipt pinning.
 *  3. C87 §2.2a factual design scope notice in `PRIVACY.md`, `TERMS.md`, and `README.md` (zero statutory compliance claims).
 *  4. Default `ROUTERSYNC_WATCHDOG_MS = 240000` (`watchdogDelayMs`) and windowless Windows
 *     `run-tick-headless.vbs` exit-code propagation (`WScript.Quit sh.Run(cmd, 0, True)`).
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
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
  planRouterBackupPrune,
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

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');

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

describe('C86/C87 Sustainability: tick.log 5-archive rotation, default backup preservation, prune planner, and Windows headless watchdog', () => {
  let tmpDir: string;
  let savedStateDir: string | undefined;
  let savedWatchdog: string | undefined;
  let savedPruneEnv: string | undefined;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rs-c87-sustain-'));
    savedStateDir = process.env['ROUTERSYNC_STATE_DIR'];
    savedWatchdog = process.env['ROUTERSYNC_WATCHDOG_MS'];
    savedPruneEnv = process.env['ROUTERSYNC_PRUNE_BACKUPS'];
    delete process.env['ROUTERSYNC_PRUNE_BACKUPS'];
  });

  afterEach(() => {
    if (savedStateDir === undefined) delete process.env['ROUTERSYNC_STATE_DIR'];
    else process.env['ROUTERSYNC_STATE_DIR'] = savedStateDir;
    if (savedWatchdog === undefined) delete process.env['ROUTERSYNC_WATCHDOG_MS'];
    else process.env['ROUTERSYNC_WATCHDOG_MS'] = savedWatchdog;
    if (savedPruneEnv === undefined) delete process.env['ROUTERSYNC_PRUNE_BACKUPS'];
    else process.env['ROUTERSYNC_PRUNE_BACKUPS'] = savedPruneEnv;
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

  it('preserves ALL existing backups by default (0 files deleted when >5 backups exist) and plans/prunes K=5 with apply-history pinning only when pruneBackups: true', () => {
    expect(DEFAULT_MAX_BACKUPS_PER_ROUTER).toBe(5);

    const stateDir = path.join(tmpDir, 'state');
    const backupsDir = path.join(tmpDir, 'backups');
    fs.mkdirSync(stateDir, { recursive: true });
    process.env['ROUTERSYNC_STATE_DIR'] = stateDir;

    const nineSrc = path.join(tmpDir, 'live-9router.sqlite');
    const omniSrc = path.join(tmpDir, 'live-omniroute.sqlite');
    createValidSqliteDb(nineSrc, 'NineCombo');
    createValidSqliteDb(omniSrc, 'OmniCombo');

    // (i) Default behavior: create 7 backups for 9router and 8 backups for omniroute with default options -> 0 deletions!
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

    const allDefaultFiles = fs.readdirSync(backupsDir);
    expect(allDefaultFiles.filter((f) => f.startsWith('9router-') && f.endsWith('.sqlite'))).toHaveLength(7);
    expect(allDefaultFiles.filter((f) => f.startsWith('omniroute-') && f.endsWith('.sqlite'))).toHaveLength(8);
    for (const p of [...nineCreated, ...omniCreated]) {
      expect(fs.existsSync(p)).toBe(true);
    }

    // Pin the very oldest omniroute backup (#0) in apply-history.json
    const pinnedOldestOmni = omniCreated[0]!;
    appendApplyReceipt(
      stateDir,
      {
        target: 'router:omniroute/OmniCombo',
        appliedAt: '2026-12-01T00:00:00.000Z',
        appliedAtLevel: 'propose',
        authorizedVia: 'interactive-tty',
        planHash: 'b'.repeat(64),
        snapshotOrBackupRef: pinnedOldestOmni,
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

    // (ii) Read-only `planRouterBackupPrune` lists exact filenames, dates, and sizes without deleting any file on disk
    const plan = planRouterBackupPrune({
      backupsDir,
      stateDir,
      maxKeepPerRouter: 5,
    });

    // 9router: 7 total, 0 pinned -> 5 newest kept, 2 oldest planned for pruning
    expect(plan.byRouter['9router']?.wouldKeep).toHaveLength(5);
    expect(plan.byRouter['9router']?.wouldPrune.map((e) => e.path)).toEqual([
      nineCreated[1]!,
      nineCreated[0]!,
    ]);
    for (const entry of plan.byRouter['9router']!.wouldPrune) {
      expect(entry.fileName).toBe(path.basename(entry.path));
      expect(entry.backupDateIso).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
      expect(entry.mtimeIso).toMatch(/^\d{4}-\d{2}-\d{2}T/);
      expect(entry.bytes).toBeGreaterThan(0);
      expect(entry.reason).toBe('exceeds-keep-limit');
    }

    // omniroute: 8 total, oldest (#0) pinned -> 5 newest (#3..#7) + pinned (#0) = 6 kept, #2/#1 planned for pruning
    expect(plan.byRouter['omniroute']?.pinned.map((e) => e.path)).toEqual([pinnedOldestOmni]);
    expect(plan.byRouter['omniroute']?.wouldKeep).toHaveLength(6);
    expect(plan.byRouter['omniroute']?.wouldPrune.map((e) => e.path)).toEqual([
      omniCreated[2]!,
      omniCreated[1]!,
    ]);
    expect(plan.totalPruneBytes).toBeGreaterThan(0);

    // Confirm 0 files were deleted on disk by `planRouterBackupPrune`
    expect(fs.readdirSync(backupsDir)).toHaveLength(15);

    // (iii) Explicit `pruneBackups: true` executes K=5 newest retention + preserving pinned receipts
    const nineExtra = backupSqliteDbAtPath(nineSrc, backupsDir, '9router', {
      stateDir,
      pruneBackups: true,
    });
    nineCreated.push(nineExtra.path);

    const omniExtra = backupSqliteDbAtPath(omniSrc, backupsDir, 'omniroute', {
      stateDir,
      pruneBackups: true,
    });
    omniCreated.push(omniExtra.path);

    const afterExplicitPrune = fs.readdirSync(backupsDir);
    const remainingNine = afterExplicitPrune.filter((f) => f.startsWith('9router-') && f.endsWith('.sqlite'));
    const remainingOmni = afterExplicitPrune.filter((f) => f.startsWith('omniroute-') && f.endsWith('.sqlite'));

    expect(remainingNine).toHaveLength(5);
    expect(remainingOmni).toHaveLength(6); // K=5 newest + 1 older pinned in apply-history.json
    for (const p of nineCreated.slice(-5)) expect(fs.existsSync(p)).toBe(true);
    for (const p of nineCreated.slice(0, 3)) expect(fs.existsSync(p)).toBe(false);

    // Pinned oldest omniroute backup + 5 newest survive; middle unpinned ones (#1..#3) were pruned
    expect(fs.existsSync(pinnedOldestOmni)).toBe(true);
    for (const p of omniCreated.slice(-5)) expect(fs.existsSync(p)).toBe(true);
    for (const p of omniCreated.slice(1, 4)) expect(fs.existsSync(p)).toBe(false);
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

    // Dry-run check first: 0 deletions
    const dryRes = pruneRouterBackupsSafely({
      backupsDir,
      routerPrefix: 'omniroute',
      maxKeepPerRouter: 5,
      stateDir,
      dryRun: true,
    });
    expect(dryRes.pinned).toContain(oldestPinnedPath);
    expect(dryRes.pruned).toEqual([createdPaths[1]!]);
    for (const p of createdPaths) expect(fs.existsSync(p)).toBe(true);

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

  it('enforces C87 §2.2a factual software design statements in PRIVACY.md, TERMS.md, and README.md without statutory compliance claims', () => {
    const requiredNotice =
      'This document describes software design and operational facts only. It is not legal advice and does not certify or claim compliance with any law or regulation.';
    const privacy = fs.readFileSync(path.join(REPO_ROOT, 'PRIVACY.md'), 'utf8');
    const terms = fs.readFileSync(path.join(REPO_ROOT, 'TERMS.md'), 'utf8');
    const readme = fs.readFileSync(path.join(REPO_ROOT, 'README.md'), 'utf8');

    expect(privacy).toContain(requiredNotice);
    expect(terms).toContain(requiredNotice);
    expect(readme).toContain(
      'mô tả sự kiện thiết kế cục bộ, không phải tư vấn pháp lý, không chứng nhận tuân thủ'
    );
    expect(terms).toContain('AS IS');
    expect(terms).toContain('routersync.com');

    const forbiddenStatutePatterns = [
      '91/2025/QH15',
      '13/2023/NĐ-CP',
      '134/2025/QH15',
      '52/2013',
      '85/2021',
      'GDPR',
      'CCPA',
      'CPRA',
      'PDPA',
      'APPI',
      'LGPD',
      'PIPEDA',
      'COPPA',
      'AI Act',
      'neither a Personal Data Controller nor',
      'In accordance with',
      'In alignment with',
      'Compliance with',
    ];
    for (const pat of forbiddenStatutePatterns) {
      expect(privacy, `PRIVACY.md must not contain "${pat}"`).not.toContain(pat);
      expect(terms, `TERMS.md must not contain "${pat}"`).not.toContain(pat);
      expect(readme, `README.md must not contain "${pat}"`).not.toContain(pat);
    }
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
