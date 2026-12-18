/**
 * packages/cli/test/auto.test.ts
 *
 * Unit tests for `routersync auto <status|enable|stop>` (C171 section 2).
 *
 * Safety rules for this file:
 *  - Every test uses an isolated temp state directory.
 *  - `consent` and `schedule` handlers are always injected as mocks, so no real
 *    operating-system scheduler or real state directory is ever touched.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  STANDING_CONSENT_FILENAME,
  appendApplyReceipt,
  readStandingConsent,
  revokeStandingConsentTarget,
  upsertStandingConsentTarget,
} from '@routersync/core';
import { COMMAND_CLASSES } from '../src/command-classification.js';
import {
  runAutoEnableCommand,
  runAutoStatusCommand,
  runAutoStopCommand,
  type AutoDeps,
} from '../src/commands/auto.js';
import { WINDOWS_HEADLESS_VBS_NAME, buildTickScheduleArtifacts } from '../src/commands/schedule.js';

const TARGET = 'router:9router/9Router-Agent';

let stateDir: string;
let outLines: string[];
let errLines: string[];

/** Snapshot of every file under a directory: relative path -> "size:mtimeMs". */
function snapshotTree(root: string): Record<string, string> {
  const result: Record<string, string> = {};
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        result[`${path.relative(root, full)}/`] = 'dir';
        walk(full);
      } else {
        const st = fs.statSync(full);
        result[path.relative(root, full)] = `${st.size}:${st.mtimeMs}`;
      }
    }
  };
  walk(root);
  return result;
}

function makeDeps(overrides: Partial<AutoDeps> = {}): AutoDeps {
  return {
    stateDir,
    platform: 'win32',
    out: (line) => outLines.push(line),
    err: (line) => errLines.push(line),
    isAdministrator: () => true,
    consentGrant: vi.fn(async () => undefined),
    consentRevoke: vi.fn(async () => undefined),
    runSchedule: vi.fn(async () => true),
    scheduleQuery: () => ({ installed: true, os: 'windows', taskName: 'RouterSync', detail: 'present' }),
    readComboSteps: async () => null,
    ...overrides,
  };
}

beforeEach(() => {
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rs-auto-test-'));
  outLines = [];
  errLines = [];
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(stateDir, { recursive: true, force: true });
});

describe('auto status', () => {
  it('performs zero writes and zero network calls, and masks paths and secrets', async () => {
    upsertStandingConsentTarget(stateDir, { target: TARGET, level: 'propose', ttlDays: 7 });
    fs.writeFileSync(
      path.join(stateDir, 'inbox.json'),
      JSON.stringify({
        updatedAt: new Date(0).toISOString(),
        items: [
          { id: '1', title: '[AUTO-SAFE-APPLIED] x', type: 'alert', timestamp: 'now', body: '', label: 'AUTO-SAFE-APPLIED' },
          { id: '2', title: '[AUTO-SAFE-APPLIED] y', type: 'alert', timestamp: 'now', body: '', label: 'AUTO-SAFE-APPLIED' },
          { id: '3', title: '[AUTO-ROLLBACK] z', type: 'alert', timestamp: 'now', body: '', label: 'AUTO-ROLLBACK' },
        ],
      })
    );
    fs.writeFileSync(path.join(stateDir, 'tick.lock'), '{}');

    const fakeSecret = `sk-${'a'.repeat(32)}`;
    const fetchSpy = vi.fn(async () => {
      throw new Error('network is forbidden in auto status');
    });
    vi.stubGlobal('fetch', fetchSpy);

    const before = snapshotTree(stateDir);
    const code = await runAutoStatusCommand(
      {},
      makeDeps({
        scheduleQuery: () => ({
          installed: true,
          os: 'windows',
          taskName: 'RouterSync',
          detail: `${path.join(stateDir, 'run-tick-headless.vbs')} key=${fakeSecret}`,
        }),
      })
    );
    const after = snapshotTree(stateDir);
    vi.unstubAllGlobals();

    expect(code).toBe(0);
    expect(after).toEqual(before);
    expect(fetchSpy).not.toHaveBeenCalled();

    const text = outLines.join('\n');
    expect(text).toContain('<STATE_DIR>');
    expect(text).toContain('AUTO-SAFE-APPLIED');
    expect(text).toContain('tick.lock');
    expect(text).not.toContain(stateDir);
    expect(text).not.toContain(fakeSecret);
    expect(text).not.toContain(os.homedir());
  });

  it('prints the list-price line only when per-step L2 price data is present', async () => {
    upsertStandingConsentTarget(stateDir, { target: TARGET, level: 'propose', ttlDays: 7 });
    const deps = makeDeps({
      readComboSteps: async () => [
        { name: 'prov/free-model', label: 'FREE-BY-PRICE', l2Price: 0 },
        { name: 'prov/listed-model', label: 'FREE-BY-SUFFIX', l2Price: 0.5 },
        { name: 'prov/paid-model', label: 'PAID', l2Price: 1 },
      ],
    });
    await runAutoStatusCommand({}, deps);
    const text = outLines.join('\n');
    expect(text).toContain('3 bước');
    expect(text).toContain('1 bước PAID');
    expect(text).toContain('2 bước có giá niêm yết khác 0 trên nhà cung cấp hạn mức miễn phí');
    expect(text).toContain('prov/listed-model');
  });
});

describe('auto enable', () => {
  it('revokes the just-granted consent when schedule install fails', async () => {
    const consentGrant = vi.fn(async () => undefined);
    const consentRevoke = vi.fn(async () => undefined);
    const runSchedule = vi.fn(async (opts: { dryRun?: boolean | undefined }) => Boolean(opts.dryRun));

    const code = await runAutoEnableCommand({ target: TARGET, days: 7 }, makeDeps({ consentGrant, consentRevoke, runSchedule }));

    expect(code).not.toBe(0);
    expect(consentGrant).toHaveBeenCalledTimes(1);
    expect(consentRevoke).toHaveBeenCalledTimes(1);
    expect(consentRevoke).toHaveBeenCalledWith(expect.objectContaining({ target: TARGET }));
    expect(errLines.join('\n')).toMatch(/revok|thu hồi/i);
  });

  it('stops before granting consent when Administrator rights are missing', async () => {
    const consentGrant = vi.fn(async () => undefined);
    const runSchedule = vi.fn(async () => true);

    const code = await runAutoEnableCommand(
      { target: TARGET, days: 7 },
      makeDeps({ consentGrant, runSchedule, isAdministrator: () => false })
    );

    expect(code).not.toBe(0);
    expect(consentGrant).not.toHaveBeenCalled();
    expect(runSchedule).not.toHaveBeenCalledWith(expect.objectContaining({ dryRun: false }));
    expect(errLines.join('\n')).toContain('Administrator');
  });

  it('grants consent first, then installs the schedule with interval 15 and mode auto-safe', async () => {
    const order: string[] = [];
    const consentGrant = vi.fn(async () => {
      order.push('grant');
    });
    const runSchedule = vi.fn(async (opts: { dryRun?: boolean | undefined }) => {
      order.push(opts.dryRun ? 'dry-run' : 'install');
      return true;
    });

    const code = await runAutoEnableCommand({}, makeDeps({ consentGrant, runSchedule }));

    expect(code).toBe(0);
    expect(order).toEqual(['dry-run', 'grant', 'install']);
    expect(consentGrant).toHaveBeenCalledWith(
      expect.objectContaining({ target: TARGET, level: 'auto-safe', days: 7 })
    );
    expect(runSchedule).toHaveBeenLastCalledWith(
      expect.objectContaining({ action: 'install', intervalMinutes: '15', mode: 'auto-safe' })
    );
  });

  it('has no bypass path for the confirmation prompts', async () => {
    const consentGrant = vi.fn(async () => undefined);
    const runSchedule = vi.fn(async () => true);
    process.env['ROUTERSYNC_YES'] = '1';
    try {
      const code = await runAutoEnableCommand(
        { target: TARGET, yes: true } as never,
        makeDeps({ consentGrant, runSchedule })
      );
      expect(code).not.toBe(0);
      expect(consentGrant).not.toHaveBeenCalled();
    } finally {
      delete process.env['ROUTERSYNC_YES'];
    }

    // A normal run must never forward bypass seams to the underlying handlers.
    await runAutoEnableCommand({ target: TARGET }, makeDeps({ consentGrant, runSchedule }));
    const grantArgs = consentGrant.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(grantArgs['yes']).toBeUndefined();
    expect(grantArgs['promptFn']).toBeUndefined();
    expect(grantArgs['isTTY']).toBeUndefined();
    for (const call of runSchedule.mock.calls) {
      expect((call[0] as Record<string, unknown>)['allowNonTtyForTest']).toBeUndefined();
    }

    const source = fs.readFileSync(path.join(__dirname, '..', 'src', 'commands', 'auto.ts'), 'utf8');
    expect(source).not.toMatch(/allowNonTtyForTest\s*:\s*true/);
    expect(source).not.toMatch(/yes\s*:\s*true/);
    expect(source).not.toMatch(/process\.env/);
  });
});

describe('auto stop', () => {
  it('still uninstalls the schedule when consent revoke --all fails, and exits non-zero', async () => {
    const consentRevoke = vi.fn(async () => {
      throw new Error('revoke exploded');
    });
    const runSchedule = vi.fn(async () => true);

    const code = await runAutoStopCommand({}, makeDeps({ consentRevoke, runSchedule }));

    expect(code).not.toBe(0);
    expect(consentRevoke).toHaveBeenCalledWith(expect.objectContaining({ all: true }));
    expect(runSchedule).toHaveBeenCalledWith(expect.objectContaining({ action: 'uninstall' }));
  });

  it('exits zero when both steps succeed and prints each step result', async () => {
    const code = await runAutoStopCommand({}, makeDeps());
    expect(code).toBe(0);
    const text = outLines.join('\n');
    expect(text).toMatch(/consent/i);
    expect(text).toMatch(/schedule/i);
  });
});

describe('auto enable: failing dry-run (QA M2b)', () => {
  it('does not grant consent or run the real install, and exits 1, when schedule install --dry-run returns false', async () => {
    const consentGrant = vi.fn(async () => undefined);
    const consentRevoke = vi.fn(async () => undefined);
    const runSchedule = vi.fn(async () => false);

    const code = await runAutoEnableCommand(
      { target: TARGET, days: 7 },
      makeDeps({ consentGrant, consentRevoke, runSchedule })
    );

    expect(code).toBe(1);
    expect(consentGrant).not.toHaveBeenCalled();
    expect(consentRevoke).not.toHaveBeenCalled();
    expect(runSchedule).toHaveBeenCalledTimes(1);
    expect(runSchedule).toHaveBeenCalledWith(expect.objectContaining({ action: 'install', dryRun: true }));
    for (const call of runSchedule.mock.calls) {
      expect((call[0] as { dryRun?: boolean }).dryRun).toBe(true);
    }
  });
});

describe('auto command classification (CTO P1)', () => {
  it('registers auto commands so the watchdog cannot kill an interactive prompt', () => {
    expect(COMMAND_CLASSES['auto']).toBe('interactive');
    expect(COMMAND_CLASSES['auto status']).toBe('short');
    expect(COMMAND_CLASSES['auto enable']).toBe('interactive');
    expect(COMMAND_CLASSES['auto stop']).toBe('interactive');
  });
});

describe('auto status: local read-only SQLite, zero HTTP (CTO P2)', () => {
  it('says so in its header and the implementation never pings a router over HTTP', async () => {
    const fetchSpy = vi.fn(async () => {
      throw new Error('HTTP is forbidden in auto status');
    });
    vi.stubGlobal('fetch', fetchSpy);
    await runAutoStatusCommand({}, makeDeps());
    vi.unstubAllGlobals();

    expect(fetchSpy).not.toHaveBeenCalled();
    const header = outLines[0] ?? '';
    expect(header).toContain('SQLite');
    expect(header).toContain('0 HTTP');
    expect(header).not.toMatch(/0 mạng/);

    const source = fs.readFileSync(path.join(__dirname, '..', 'src', 'commands', 'auto.ts'), 'utf8');
    expect(source).not.toMatch(/checkHealth|fetch\(|https?:\/\//);
  });
});

describe('auto status: scheduled live router write line (C175)', () => {
  const ENABLED_LINE = 'ghi router thật cho tick lịch: bật (cờ trong tệp bọc)';
  const DISABLED_LINE = 'ghi router thật cho tick lịch: tắt';
  const FLAG = 'ROUTERSYNC_ALLOW_LIVE_ROUTER_WRITE';

  async function statusLines(): Promise<string[]> {
    const code = await runAutoStatusCommand({}, makeDeps());
    expect(code).toBe(0);
    return outLines.filter((line) => line.includes('ghi router thật cho tick lịch'));
  }

  function writeWrapper(mode: string): void {
    const { windowsHeadlessVbs } = buildTickScheduleArtifacts({ mode, stateDir });
    fs.writeFileSync(path.join(stateDir, WINDOWS_HEADLESS_VBS_NAME), windowsHeadlessVbs, 'utf8');
  }

  it('prints "bật" when the wrapper file contains the flag line', async () => {
    writeWrapper('auto-safe');
    expect(await statusLines()).toEqual([ENABLED_LINE]);
  });

  it('prints "tắt" for a propose wrapper without the flag line', async () => {
    writeWrapper('propose');
    expect(await statusLines()).toEqual([DISABLED_LINE]);
  });

  it('prints "tắt" when no wrapper file exists', async () => {
    expect(await statusLines()).toEqual([DISABLED_LINE]);
  });

  it('prints "tắt" when the flag name only appears in a comment or is not set to 1', async () => {
    const wrapper = path.join(stateDir, WINDOWS_HEADLESS_VBS_NAME);
    fs.writeFileSync(wrapper, `' env("${FLAG}") = "1"\r\nenv("${FLAG}") = "0"\r\n`, 'utf8');
    expect(await statusLines()).toEqual([DISABLED_LINE]);
  });

  it('reads the wrapper only: the state directory is unchanged and no network call is made', async () => {
    writeWrapper('auto-safe');
    const fetchSpy = vi.fn(async () => {
      throw new Error('network is forbidden in auto status');
    });
    vi.stubGlobal('fetch', fetchSpy);
    const before = snapshotTree(stateDir);
    await runAutoStatusCommand({}, makeDeps());
    const after = snapshotTree(stateDir);
    vi.unstubAllGlobals();
    expect(after).toEqual(before);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe('auto status: AUTO-SAFE-NOT-RUN transparency (C173)', () => {
  it('counts AUTO-SAFE-NOT-RUN items and prints the latest reasons when the count is above zero', async () => {
    upsertStandingConsentTarget(stateDir, { target: TARGET, level: 'propose', ttlDays: 7 });
    fs.writeFileSync(
      path.join(stateDir, 'inbox.json'),
      JSON.stringify({
        updatedAt: new Date(0).toISOString(),
        items: [
          { id: 'auto-safe-not-run-MISSING_RANKING_POLICY', title: '[AUTO-SAFE-NOT-RUN] MISSING_RANKING_POLICY', type: 'warning', timestamp: 'now', body: '', label: 'AUTO-SAFE-NOT-RUN' },
          { id: 'auto-safe-not-run-SANDBOX_OUTSIDE_TMPDIR', title: '[AUTO-SAFE-NOT-RUN] SANDBOX_OUTSIDE_TMPDIR', type: 'warning', timestamp: 'now', body: '', label: 'AUTO-SAFE-NOT-RUN' },
        ],
      })
    );
    await runAutoStatusCommand({}, makeDeps());
    const text = outLines.join('\n');
    expect(text).toContain('AUTO-SAFE-NOT-RUN=2');
    expect(text).toContain('MISSING_RANKING_POLICY');
    expect(text).toContain('SANDBOX_OUTSIDE_TMPDIR');
  });

  it('prints a repeated reason only once when several items share it', async () => {
    upsertStandingConsentTarget(stateDir, { target: TARGET, level: 'propose', ttlDays: 7 });
    const makeItem = (id: string) => ({ id, title: '[AUTO-SAFE-NOT-RUN] SANDBOX_OUTSIDE_TMPDIR', type: 'warning', timestamp: 'now', body: '', label: 'AUTO-SAFE-NOT-RUN' });
    fs.writeFileSync(
      path.join(stateDir, 'inbox.json'),
      JSON.stringify({ updatedAt: new Date(0).toISOString(), items: [makeItem('auto-safe-not-run-a'), makeItem('auto-safe-not-run-b')] })
    );
    await runAutoStatusCommand({}, makeDeps());
    const text = outLines.join('\n');
    expect(text).toContain('AUTO-SAFE-NOT-RUN=2');
    expect(text.split('SANDBOX_OUTSIDE_TMPDIR').length - 1).toBe(1);
  });

  it('prints no reason line when there are zero AUTO-SAFE-NOT-RUN items', async () => {
    upsertStandingConsentTarget(stateDir, { target: TARGET, level: 'propose', ttlDays: 7 });
    await runAutoStatusCommand({}, makeDeps());
    const text = outLines.join('\n');
    expect(text).toContain('AUTO-SAFE-NOT-RUN=0');
    expect(text).not.toContain('Lý do auto-safe chưa chạy');
  });
});

describe('auto enable: prior signed standing-consent rollback (#148)', () => {
  const OTHER_TARGET = 'router:9router/9Router-Dev';

  function seedVerifiedProposeReceipt(target: string): void {
    appendApplyReceipt(stateDir, {
      build: 'test@1.0.0',
      operation: 'test-fixture',
      source: 'vitest',
      sourceOrigin: 'verified',
      target,
      planHash: `hash-verified-${target.replace(/[^a-zA-Z0-9]/g, '-')}`,
      appliedAt: '2026-11-24T02:00:00.000Z',
      appliedAtLevel: 'propose',
      authorizedVia: 'interactive-tty',
      success: true,
      readBackVerified: true,
      readBackLevel: 'db-only',
      rolledBack: false,
      snapshotOrBackupRef: 'snap-ok-148',
    });
  }

  it('restores the exact prior signed consent file (signature-valid, newly granted target absent) when schedule install fails', async () => {
    const priorNowMs = Date.parse('2026-12-01T00:00:00.000Z');
    upsertStandingConsentTarget(stateDir, {
      target: OTHER_TARGET,
      level: 'propose',
      ttlDays: 30,
      nowMs: priorNowMs,
    });
    seedVerifiedProposeReceipt(TARGET);

    const consentPath = path.join(stateDir, STANDING_CONSENT_FILENAME);
    const priorRaw = fs.readFileSync(consentPath, 'utf8');
    let grantedSeenDuringInstall = false;

    const consentGrant = vi.fn(async (opts: { target?: string | undefined; days?: number | string | undefined }) => {
      upsertStandingConsentTarget(stateDir, {
        target: opts.target ?? TARGET,
        level: 'auto-safe',
        ttlDays: Number(opts.days ?? 7),
      });
    });
    const consentRevoke = vi.fn(async (opts: { target?: string | undefined }) => {
      revokeStandingConsentTarget(stateDir, opts.target ?? TARGET);
    });
    const runSchedule = vi.fn(async (opts: { dryRun?: boolean | undefined }) => {
      if (opts.dryRun) return true;
      const mid = readStandingConsent(stateDir);
      grantedSeenDuringInstall =
        mid.valid &&
        mid.targets.some((t) => t.target === TARGET && t.level === 'auto-safe') &&
        mid.targets.some((t) => t.target === OTHER_TARGET);
      return false;
    });

    const code = await runAutoEnableCommand(
      { target: TARGET, days: 7 },
      makeDeps({ consentGrant, consentRevoke, runSchedule })
    );

    expect(code).toBe(1);
    expect(consentGrant).toHaveBeenCalledTimes(1);
    expect(grantedSeenDuringInstall).toBe(true);
    expect(consentRevoke).not.toHaveBeenCalled();

    const restoredRaw = fs.readFileSync(consentPath, 'utf8');
    expect(restoredRaw).toBe(priorRaw);

    const after = readStandingConsent(stateDir, priorNowMs + 1000);
    expect(after.present).toBe(true);
    expect(after.valid).toBe(true);
    expect(after.targets.map((t) => t.target)).toEqual([OTHER_TARGET]);
    expect(after.targets.some((t) => t.target === TARGET)).toBe(false);
  });

  it('restores the exact prior signed consent entry (level and expiry intact) instead of deleting it when upgrading an existing target fails at schedule install', async () => {
    const priorNowMs = Date.parse('2026-12-01T00:00:00.000Z');
    seedVerifiedProposeReceipt(TARGET);
    const priorEntry = upsertStandingConsentTarget(stateDir, {
      target: TARGET,
      level: 'propose',
      ttlDays: 30,
      nowMs: priorNowMs,
    });

    const consentPath = path.join(stateDir, STANDING_CONSENT_FILENAME);
    const priorRaw = fs.readFileSync(consentPath, 'utf8');

    const consentGrant = vi.fn(async (opts: { target?: string | undefined; days?: number | string | undefined }) => {
      upsertStandingConsentTarget(stateDir, {
        target: opts.target ?? TARGET,
        level: 'auto-safe',
        ttlDays: Number(opts.days ?? 7),
        nowMs: priorNowMs + 60_000,
      });
    });
    const consentRevoke = vi.fn(async (opts: { target?: string | undefined }) => {
      revokeStandingConsentTarget(stateDir, opts.target ?? TARGET);
    });
    const runSchedule = vi.fn(async (opts: { dryRun?: boolean | undefined }) => Boolean(opts.dryRun));

    const code = await runAutoEnableCommand(
      { target: TARGET, days: 7 },
      makeDeps({ consentGrant, consentRevoke, runSchedule })
    );

    expect(code).toBe(1);
    expect(consentGrant).toHaveBeenCalledTimes(1);
    expect(consentRevoke).not.toHaveBeenCalled();
    expect(fs.readFileSync(consentPath, 'utf8')).toBe(priorRaw);

    const after = readStandingConsent(stateDir, priorNowMs + 1000);
    expect(after.present).toBe(true);
    expect(after.valid).toBe(true);
    expect(after.targets).toHaveLength(1);
    expect(after.targets[0]?.target).toBe(TARGET);
    expect(after.targets[0]?.level).toBe('propose');
    expect(after.targets[0]?.expiresAt).toBe(priorEntry.expiresAt);
  });

  it('revokes the newly granted consent cleanly when no prior consent existed and schedule install fails', async () => {
    seedVerifiedProposeReceipt(TARGET);

    const consentGrant = vi.fn(async (opts: { target?: string | undefined; days?: number | string | undefined }) => {
      upsertStandingConsentTarget(stateDir, {
        target: opts.target ?? TARGET,
        level: 'auto-safe',
        ttlDays: Number(opts.days ?? 7),
      });
    });
    const consentRevoke = vi.fn(async (opts: { target?: string | undefined }) => {
      revokeStandingConsentTarget(stateDir, opts.target ?? TARGET);
    });
    const runSchedule = vi.fn(async (opts: { dryRun?: boolean | undefined }) => Boolean(opts.dryRun));

    const code = await runAutoEnableCommand(
      { target: TARGET, days: 7 },
      makeDeps({ consentGrant, consentRevoke, runSchedule })
    );

    expect(code).toBe(1);
    expect(consentGrant).toHaveBeenCalledTimes(1);
    expect(consentRevoke).toHaveBeenCalledTimes(1);
    expect(consentRevoke).toHaveBeenCalledWith(expect.objectContaining({ target: TARGET }));

    const after = readStandingConsent(stateDir);
    expect(after.valid).toBe(true);
    expect(after.targets).toEqual([]);
    expect(after.activeTargets).toEqual([]);
  });
});
