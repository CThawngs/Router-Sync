/**
 * packages/cli/test/schedule-c175-scoped-live-write.test.ts
 *
 * C175 section 2: the Windows wrapper `run-tick-headless.vbs` sets
 * ROUTERSYNC_ALLOW_LIVE_ROUTER_WRITE=1 only inside the child process environment,
 * and only for `--mode auto-safe`.
 *
 * Safety rules for this file:
 *  - Every test uses an isolated temp state directory.
 *  - The scheduler spawn function is always a stub, so no real `schtasks`, `crontab`
 *    or `systemctl` command ever runs, and no real environment variable is set.
 *  - `node:readline` is mocked, so no test waits for real keyboard input.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const readlineAnswers: string[] = [];
const eventLog: string[] = [];

vi.mock('node:readline', () => ({
  createInterface: () => ({
    question: (promptText: string, callback: (answer: string) => void) => {
      eventLog.push(`ASK:${promptText}`);
      callback(readlineAnswers.shift() ?? 'chay');
    },
    close: () => undefined,
  }),
}));

import {
  WINDOWS_HEADLESS_VBS_NAME,
  buildTickScheduleArtifacts,
  runScheduleCommand,
  type ScheduleSpawnFn,
} from '../src/commands/schedule.js';

const ROUTER_FLAG = 'ROUTERSYNC_ALLOW_LIVE_ROUTER_WRITE';
const HOME_FLAG = 'ROUTERSYNC_ALLOW_LIVE_HOME_WRITE';

let stateDir: string;
let spawnedCommands: string[];

const spawnStub: ScheduleSpawnFn = (command) => {
  spawnedCommands.push(command);
  return { status: 0, stdout: '', stderr: '' };
};

function listFiles(root: string): string[] {
  const found: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else found.push(full);
    }
  };
  walk(root);
  return found;
}

async function installWindows(mode: string): Promise<string> {
  await runScheduleCommand({
    action: 'install',
    mode,
    intervalMinutes: '15',
    platformOverride: 'win32',
    stateDir,
    configPath: path.join(stateDir, 'routersync.yaml'),
    allowNonTtyForTest: true,
    spawnFn: spawnStub,
  });
  return fs.readFileSync(path.join(stateDir, WINDOWS_HEADLESS_VBS_NAME), 'utf8');
}

function captureConsoleLog(): void {
  vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    eventLog.push(`LOG:${args.map(String).join(' ')}`);
  });
}

beforeEach(() => {
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rs-c175-sched-'));
  spawnedCommands = [];
  eventLog.length = 0;
  readlineAnswers.length = 0;
  captureConsoleLog();
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(stateDir, { recursive: true, force: true });
});

describe('C175 wrapper content', () => {
  it('(a) auto-safe wrapper sets the router flag exactly once, in the process environment, before running the tick', async () => {
    const vbs = await installWindows('auto-safe');
    const lines = vbs.split(/\r?\n/);
    const flagLines = lines.filter((line) => line.includes(ROUTER_FLAG));

    expect(flagLines).toHaveLength(1);
    expect(flagLines[0]?.trim()).toBe(`env("${ROUTER_FLAG}") = "1"`);
    expect(vbs).toContain('Set env = sh.Environment("PROCESS")');
    expect(vbs).not.toContain(HOME_FLAG);

    const flagIndex = lines.findIndex((line) => line.includes(ROUTER_FLAG));
    const runIndex = lines.findIndex((line) => line.includes('sh.Run('));
    expect(flagIndex).toBeGreaterThan(-1);
    expect(runIndex).toBeGreaterThan(flagIndex);
    expect(vbs).toContain('"""auto-safe"""');
  });

  it('(b) propose wrapper never sets any live-write flag', async () => {
    const vbs = await installWindows('propose');
    expect(vbs).not.toContain(ROUTER_FLAG);
    expect(vbs).not.toContain(HOME_FLAG);
    expect(vbs).toContain('"""propose"""');
  });

  it('(c) no wrapper or schtasks call uses setx, the registry or SetEnvironmentVariable', async () => {
    for (const mode of ['auto-safe', 'propose']) {
      const vbs = await installWindows(mode);
      const xml = fs.readFileSync(path.join(stateDir, 'routersync-task.xml'), 'utf16le');
      for (const content of [vbs, xml]) {
        expect(content).not.toMatch(/setx/i);
        expect(content).not.toMatch(/SetEnvironmentVariable/i);
        expect(content).not.toMatch(/RegWrite|HKCU|HKLM|HKEY_/i);
        expect(content).not.toMatch(/\breg(\.exe)?\s+add\b/i);
      }
    }
    expect(spawnedCommands.length).toBeGreaterThan(0);
    expect(new Set(spawnedCommands)).toEqual(new Set(['schtasks']));
  });

  it('keeps cron, launchd and systemd artifacts free of the flag, even for auto-safe', () => {
    const artifacts = buildTickScheduleArtifacts({
      mode: 'auto-safe',
      invocation: { node: '/usr/local/bin/node', script: '/opt/rs/dist/index.js' },
      logDir: '/var/state',
    });
    for (const content of [
      artifacts.launchdPlist,
      artifacts.systemdUnit,
      artifacts.systemdTimer,
      artifacts.linuxCron,
      artifacts.windowsXml,
    ]) {
      expect(content).not.toContain(ROUTER_FLAG);
      expect(content).not.toContain(HOME_FLAG);
    }
  });
});

describe('C175 confirmation warning', () => {
  it('(d) auto-safe install warns in Vietnamese before asking the chay question, and names auto enable', async () => {
    const originalIsTty = process.stdin.isTTY;
    Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });
    try {
      await runScheduleCommand({
        action: 'install',
        mode: 'auto-safe',
        intervalMinutes: '15',
        platformOverride: 'win32',
        stateDir,
        configPath: path.join(stateDir, 'routersync.yaml'),
        spawnFn: spawnStub,
      });
    } finally {
      Object.defineProperty(process.stdin, 'isTTY', { value: originalIsTty, configurable: true });
    }

    const askIndex = eventLog.findIndex((event) => event.startsWith('ASK:'));
    const warningIndex = eventLog.findIndex(
      (event) => event.startsWith('LOG:') && event.includes(`${ROUTER_FLAG}=1`)
    );
    expect(askIndex).toBeGreaterThan(-1);
    expect(warningIndex).toBeGreaterThan(-1);
    expect(warningIndex).toBeLessThan(askIndex);

    const warning = eventLog[warningIndex] ?? '';
    expect(warning).toContain('auto-safe');
    expect(warning).toContain('chỉ cho tiến trình');
    expect(warning).toContain('auto enable');
    expect(eventLog[askIndex]).toContain("'chay'");
  });

  it('(d) propose install asks for chay without any live-write warning', async () => {
    const originalIsTty = process.stdin.isTTY;
    Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });
    try {
      await runScheduleCommand({
        action: 'install',
        mode: 'propose',
        intervalMinutes: '15',
        platformOverride: 'win32',
        stateDir,
        configPath: path.join(stateDir, 'routersync.yaml'),
        spawnFn: spawnStub,
      });
    } finally {
      Object.defineProperty(process.stdin, 'isTTY', { value: originalIsTty, configurable: true });
    }
    expect(eventLog.some((event) => event.startsWith('ASK:'))).toBe(true);
    expect(eventLog.join('\n')).not.toContain(ROUTER_FLAG);
  });
});

describe('C175 dry-run', () => {
  it('(e) auto-safe --dry-run prints the exact wrapper content, warns, and writes nothing', async () => {
    const configPath = path.join(stateDir, 'routersync.yaml');
    const expectedVbs = buildTickScheduleArtifacts({
      mode: 'auto-safe',
      configPath,
      stateDir,
    }).windowsHeadlessVbs;
    const before = listFiles(stateDir);

    await runScheduleCommand({
      action: 'install',
      mode: 'auto-safe',
      intervalMinutes: '15',
      dryRun: true,
      platformOverride: 'win32',
      stateDir,
      configPath,
      spawnFn: spawnStub,
    });

    const printed = eventLog.filter((event) => event.startsWith('LOG:')).join('\n');
    expect(printed).toContain(expectedVbs);
    expect(expectedVbs).toContain(`env("${ROUTER_FLAG}") = "1"`);
    expect(printed).toContain(`${ROUTER_FLAG}=1`);
    expect(listFiles(stateDir)).toEqual(before);
    expect(fs.existsSync(path.join(stateDir, WINDOWS_HEADLESS_VBS_NAME))).toBe(false);
    expect(spawnedCommands).toEqual([]);
  });

  it('(e) propose --dry-run prints a wrapper without the flag', async () => {
    await runScheduleCommand({
      action: 'install',
      mode: 'propose',
      intervalMinutes: '15',
      dryRun: true,
      platformOverride: 'win32',
      stateDir,
      configPath: path.join(stateDir, 'routersync.yaml'),
      spawnFn: spawnStub,
    });
    const printed = eventLog.filter((event) => event.startsWith('LOG:')).join('\n');
    expect(printed).toContain('tick --mode propose');
    expect(printed).not.toContain(ROUTER_FLAG);
  });
});

describe('C175 uninstall', () => {
  it('(f) schedule uninstall leaves no file that contains the variable name', async () => {
    await installWindows('auto-safe');
    expect(
      listFiles(stateDir).some((file) => fs.readFileSync(file).toString('latin1').includes(ROUTER_FLAG))
    ).toBe(true);

    await runScheduleCommand({
      action: 'uninstall',
      platformOverride: 'win32',
      stateDir,
      configPath: path.join(stateDir, 'routersync.yaml'),
      allowNonTtyForTest: true,
      spawnFn: spawnStub,
    });

    expect(fs.existsSync(path.join(stateDir, WINDOWS_HEADLESS_VBS_NAME))).toBe(false);
    for (const file of listFiles(stateDir)) {
      expect(fs.readFileSync(file, 'latin1')).not.toContain(ROUTER_FLAG);
    }
  });

  it('reinstalling with propose replaces an auto-safe wrapper and drops the flag', async () => {
    await installWindows('auto-safe');
    const vbs = await installWindows('propose');
    expect(vbs).not.toContain(ROUTER_FLAG);
  });
});
