/**
 * Issue #144 (C183 A6): Read-only local path leak scanner & post-cleanup verifier tests.
 * Uses only synthetic runtime-constructed paths inside os.tmpdir().
 */
import { afterEach, describe, expect, it } from 'vitest';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  proposePathReplacement,
  runCli,
  scanLocalTargets,
} from '../tools/guard/scan-local-paths.mjs';

const DIRS = [];
const winPath = (...parts) => parts.join('\\');
const posixPath = (...parts) => `/${parts.join('/')}`;
const sha256 = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

afterEach(() => {
  while (DIRS.length) fs.rmSync(DIRS.pop(), { recursive: true, force: true });
});

function makeTempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rs-c183-a6-'));
  DIRS.push(dir);
  return dir;
}

describe('tools/guard/scan-local-paths.mjs (#144)', () => {
  it('(1) detects Windows & POSIX user/repo/state/appdata paths, proposes placeholders, and scrubs raw usernames & secrets', () => {
    const dir = makeTempDir();
    const winUser = 'winacct91';
    const macUser = 'macacct92';
    const linUser = 'linacct93';
    const fakeKey = ['sk', 'projSyntheticToken1234567890abcdef'].join('-');

    const dirtyPlan = path.join(dir, 'old-plan.json');
    fs.writeFileSync(
      dirtyPlan,
      JSON.stringify(
        {
          configPath: winPath('C:', 'Users', winUser, 'AppData', 'Roaming', 'routersync', 'config.yaml'),
          backupsDir: winPath('C:', 'Users', winUser, 'AppData', 'Local', 'routersync', 'backups'),
          repoPath: winPath('C:', 'Users', winUser, 'Projects', 'Router-Sync', 'packages', 'cli'),
          statePath: winPath('C:', 'Users', winUser, '.routersync', 'state', 'inbox.json'),
          notePath: winPath('C:', 'Users', winUser, 'Documents', 'draft.md'),
        },
        null,
        2
      ),
      'utf8'
    );

    const dirtyNotes = path.join(dir, 'external-notes.md');
    fs.writeFileSync(
      dirtyNotes,
      [
        `mac repo: ${posixPath('Users', macUser, 'work', 'Router-Sync', 'docs')}`,
        `linux state: ${posixPath('home', linUser, '.local', 'state', 'routersync', 'status.json')}`,
        `linux homeWithKey: ${posixPath('home', linUser, 'scratch', 'log.txt')} token=${fakeKey}`,
      ].join('\n'),
      'utf8'
    );

    const res = scanLocalTargets([dir]);
    expect(res.ok).toBe(false);
    expect(res.scannedFiles).toBe(2);
    const placeholders = res.findings.map((f) => f.placeholder);
    expect(placeholders).toEqual(
      expect.arrayContaining(['<APPDATA>', '<LOCALAPPDATA>', '<REPO>', '<STATE_DIR>', '<HOME>'])
    );

    const serialized = JSON.stringify(res);
    expect(serialized).not.toContain(winUser);
    expect(serialized).not.toContain(macUser);
    expect(serialized).not.toContain(linUser);
    expect(serialized).not.toContain('projSyntheticToken1234567890abcdef');
    expect(serialized).toContain('<REDACTED_SECRET>');

    const out = [];
    const code = runCli([dir, '--json'], { stdout: (s) => out.push(s), stderr: () => {} });
    expect(code).toBe(1);
    const parsedCli = JSON.parse(out.join(''));
    expect(parsedCli.ok).toBe(false);
    expect(JSON.stringify(parsedCli)).not.toContain(winUser);
  });

  it('(2) ignores already-redacted placeholders (<HOME>, <REPO>, <STATE_DIR>, <APPDATA>, <LOCALAPPDATA>) and exits 0', () => {
    const dir = makeTempDir();
    fs.writeFileSync(
      path.join(dir, 'clean-plan.json'),
      JSON.stringify({
        home: '<HOME>/notes/session.md',
        repo: '<REPO>/packages/cli/src/index.ts',
        state: '<STATE_DIR>/tick-catalog.json',
        appdata: '<APPDATA>/routersync/ranking.yaml',
        localAppdata: '<LOCALAPPDATA>/routersync/backups',
      }),
      'utf8'
    );
    fs.writeFileSync(
      path.join(dir, 'clean-notes.md'),
      '# Sanitized Notes\n- Checked `<STATE_DIR>/status.json` and `<REPO>/docs/OPERATIONS.md`.\n',
      'utf8'
    );

    const out = [];
    const code = runCli([dir, '--verify-clean', '--json'], { stdout: (s) => out.push(s), stderr: () => {} });
    expect(code).toBe(0);
    const parsed = JSON.parse(out.join(''));
    expect(parsed.ok).toBe(true);
    expect(parsed.findings).toEqual([]);
    expect(parsed.integrityErrors).toEqual([]);
  });

  it('(3) --verify-clean detects malformed JSON after manual redaction and exits 1', () => {
    const dir = makeTempDir();
    fs.writeFileSync(path.join(dir, 'broken.json'), '{"cfg": "<APPDATA>/routersync/config.yaml", ', 'utf8');

    const withoutVerify = scanLocalTargets([dir], { verifyClean: false });
    expect(withoutVerify.findings).toEqual([]);
    expect(withoutVerify.ok).toBe(true);

    const errOut = [];
    const code = runCli([dir, '--verify-clean'], { stdout: () => {}, stderr: (s) => errOut.push(s) });
    expect(code).toBe(1);
    expect(errOut.join('\n')).toContain('INVALID_JSON');
  });

  it('(4) guarantees strictly read-only execution (mtime & bytes unchanged) and never touches .routersync/keep', () => {
    const dir = makeTempDir();
    const keepDir = path.join(dir, '.routersync', 'keep');
    fs.mkdirSync(keepDir, { recursive: true });
    const keepCanary = path.join(keepDir, 'pinned.json');
    fs.writeFileSync(keepCanary, JSON.stringify({ raw: winPath('C:', 'Users', 'keepacct99', 'secret.txt') }), 'utf8');

    const targetFile = path.join(dir, 'audit-target.txt');
    fs.writeFileSync(targetFile, `path=${winPath('C:', 'Users', 'auditacct98', 'plan.json')}\n`, 'utf8');
    const fixedTime = new Date('2026-12-01T00:00:00.000Z');
    fs.utimesSync(keepCanary, fixedTime, fixedTime);
    fs.utimesSync(targetFile, fixedTime, fixedTime);

    const beforeHashKeep = sha256(keepCanary);
    const beforeHashTarget = sha256(targetFile);
    const beforeMtimeKeep = fs.statSync(keepCanary).mtimeMs;
    const beforeMtimeTarget = fs.statSync(targetFile).mtimeMs;

    const res = scanLocalTargets([dir], { verifyClean: true });
    expect(res.ok).toBe(false);
    expect(res.skippedKeepPaths.length).toBe(1);
    expect(res.findings).toHaveLength(1);
    expect(proposePathReplacement(winPath('D:', 'work', 'Router-Sync', 'README.md')).placeholder).toBe('<REPO>');

    expect(sha256(keepCanary)).toBe(beforeHashKeep);
    expect(sha256(targetFile)).toBe(beforeHashTarget);
    expect(fs.statSync(keepCanary).mtimeMs).toBe(beforeMtimeKeep);
    expect(fs.statSync(targetFile).mtimeMs).toBe(beforeMtimeTarget);
  });
});
