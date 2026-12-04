/**
 * packages/cli/test/wp7-doctor-schedule.test.ts
 *
 * C45-WP7 Red-First Doctor Diagnostics Tests (Phục vụ: S6):
 *  - Backward-compatible `DoctorReport` top-level fields + extended `schedule` + 9 `harnessSchedules`
 *  - Read-only Tier 1..4 schedule detection in isolated `os.tmpdir()`
 *  - Exact `> 2x` stale-tick warning boundary (`29m` & `30m` clean vs `31m` warning on `15m` interval — kills M3)
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  clearConfiguredRouterDbPaths,
  loadHarnessMatrix,
  setConfiguredRouterDbPaths,
} from '@routersync/core';
import { runDoctorCommand } from '../src/commands/doctor.js';
import { parseChangelogNotices } from '../src/verify/l3-scanner.js';
import { runVerifyPhase } from '../src/verify/verifier.js';

describe('C45-WP7: routersync doctor Schedule Ladder & Stale-Tick Diagnostics', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rs-wp7-doctor-'));
    setConfiguredRouterDbPaths({
      '9router': path.join(tmpDir, 'isolated-9router.sqlite'),
      omniroute: path.join(tmpDir, 'isolated-omniroute.sqlite'),
    });
  });

  afterEach(() => {
    clearConfiguredRouterDbPaths();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('reports all 9 harnessSchedules in canonical matrix order with zero disk mutations', async () => {
    const homeDir = path.join(tmpDir, 'home');
    const tickStateDir = path.join(tmpDir, 'state');
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(tickStateDir, { recursive: true });

    const beforeHome = fs.readdirSync(homeDir);
    const report = await runDoctorCommand({
      configPath: path.join(tmpDir, 'missing-config.yaml'),
      homeDir,
      tickStateDir,
      probeOsScheduleFn: () => ({ installed: false, detail: '' }),
      json: true,
      silent: true,
    });
    expect(fs.readdirSync(homeDir)).toEqual(beforeHome);

    const matrix = loadHarnessMatrix();
    expect(report.harnessSchedules).toHaveLength(9);
    expect(report.harnessSchedules.map((h) => h.harnessId)).toEqual(
      matrix.harnesses.map((h) => h.id)
    );

    const nativeCapable = report.harnessSchedules
      .filter((h) => h.zeroTokenNativeCapable)
      .map((h) => h.harnessId);
    expect(nativeCapable).toEqual(['hermes', 'antigravity']);
    expect(report.schedule.activeTier).toBe('none');
    expect(report.schedule.configuredIntervalMinutes).toBe(15);
    expect(report.schedule.staleThresholdMinutes).toBe(30);
  });

  it('enforces exact > 2x stale-tick threshold: 29m and 30m clean, 31m triggers staleTickWarning + recommendation (kills M3)', async () => {
    const homeDir = path.join(tmpDir, 'home');
    const tickStateDir = path.join(tmpDir, 'state');
    fs.mkdirSync(path.join(homeDir, '.hermes', 'scripts'), { recursive: true });
    fs.writeFileSync(
      path.join(homeDir, '.hermes', 'scripts', 'routersync-tick.sh'),
      '#!/bin/sh\n',
      'utf8'
    );
    fs.mkdirSync(tickStateDir, { recursive: true });

    const baseMs = Date.parse('2026-11-24T12:00:00.000Z');
    fs.writeFileSync(
      path.join(tickStateDir, 'status.json'),
      JSON.stringify({ timestamp: new Date(baseMs).toISOString(), mode: 'propose' }),
      'utf8'
    );

    // 29 minutes old (<= 30m threshold on 15m interval) -> NOT stale
    const r29 = await runDoctorCommand({
      configPath: path.join(tmpDir, 'missing.yaml'),
      homeDir,
      tickStateDir,
      probeOsScheduleFn: () => ({ installed: false, detail: '' }),
      nowMs: baseMs + 29 * 60_000,
      silent: true,
    });
    expect(r29.schedule.installed).toBe(true);
    expect(r29.schedule.activeTier).toBe('harness-native');
    expect(r29.schedule.lastTickAgeMinutes).toBe(29);
    expect(r29.schedule.staleTickWarning).toBe(false);

    // Exact 30 minutes old (=== 2x, NOT strictly > 2x) -> NOT stale
    const r30 = await runDoctorCommand({
      configPath: path.join(tmpDir, 'missing.yaml'),
      homeDir,
      tickStateDir,
      probeOsScheduleFn: () => ({ installed: false, detail: '' }),
      nowMs: baseMs + 30 * 60_000,
      silent: true,
    });
    expect(r30.schedule.staleTickWarning).toBe(false);

    // 31 minutes old (> 30m threshold, ~2.07x overdue) -> MUST warn (kills M3 if threshold changed to 10x or false)
    const r31 = await runDoctorCommand({
      configPath: path.join(tmpDir, 'missing.yaml'),
      homeDir,
      tickStateDir,
      probeOsScheduleFn: () => ({ installed: false, detail: '' }),
      nowMs: baseMs + 31 * 60_000,
      silent: true,
    });
    expect(r31.schedule.lastTickAgeMinutes).toBe(31);
    expect(r31.schedule.staleTickWarning).toBe(true);
    expect(
      r31.recommendations.some(
        (rec) => rec.includes('31') && rec.includes('30') && /schedule install|routersync tick/i.test(rec)
      )
    ).toBe(true);
  });

  it('honors explicit policy.schedule.sync ("every 1h" -> 120m threshold) and detects OS / daemon tiers', async () => {
    const homeDir = path.join(tmpDir, 'home');
    const tickStateDir = path.join(tmpDir, 'state');
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(tickStateDir, { recursive: true });

    const cfgPath = path.join(tmpDir, 'routersync.yaml');
    fs.writeFileSync(
      cfgPath,
      [
        'version: 1',
        'routers:',
        '  - id: nine',
        '    adapter: 9router',
        'policy:',
        '  mode: manual',
        '  schedule:',
        '    sync: every 1h',
        '',
      ].join('\n'),
      'utf8'
    );

    const baseMs = Date.parse('2026-11-24T12:00:00.000Z');
    fs.writeFileSync(
      path.join(tickStateDir, 'status.json'),
      JSON.stringify({ timestamp: new Date(baseMs).toISOString() }),
      'utf8'
    );
    // Live daemon.lock owned by current process.pid
    fs.writeFileSync(
      path.join(tickStateDir, 'daemon.lock'),
      JSON.stringify({ pid: process.pid, startedAt: new Date(baseMs).toISOString() }),
      'utf8'
    );

    const r119 = await runDoctorCommand({
      configPath: cfgPath,
      homeDir,
      tickStateDir,
      probeOsScheduleFn: () => ({ installed: false, detail: '' }),
      nowMs: baseMs + 119 * 60_000,
      silent: true,
    });
    expect(r119.schedule.activeTier).toBe('daemon');
    expect(r119.schedule.configuredIntervalMinutes).toBe(60);
    expect(r119.schedule.staleThresholdMinutes).toBe(120);
    expect(r119.schedule.staleTickWarning).toBe(false);

    const r125 = await runDoctorCommand({
      configPath: cfgPath,
      homeDir,
      tickStateDir,
      probeOsScheduleFn: () => ({ installed: false, detail: '' }),
      nowMs: baseMs + 125 * 60_000,
      silent: true,
    });
    expect(r125.schedule.staleTickWarning).toBe(true);
  });

  it('detects Windows native Hermes YAML, DSH Cordis patch, OpenMausBot config.json, and OpenClaw', async () => {
    const homeDir = path.join(tmpDir, 'win-home');
    const tickStateDir = path.join(tmpDir, 'win-state');
    fs.mkdirSync(path.join(homeDir, 'AppData', 'Local', 'hermes'), { recursive: true });
    fs.writeFileSync(path.join(homeDir, 'AppData', 'Local', 'hermes', 'config.yaml'), 'model:\n  provider: openai\n', 'utf8');
    fs.mkdirSync(path.join(homeDir, '.dsh', 'profiles', 'desktop'), { recursive: true });
    fs.writeFileSync(path.join(homeDir, '.dsh', 'profiles', 'desktop', 'cordis.patch.yml'), '[]\n', 'utf8');
    fs.mkdirSync(path.join(homeDir, '.openmausbot'), { recursive: true });
    fs.writeFileSync(path.join(homeDir, '.openmausbot', 'config.json'), '{}\n', 'utf8');
    fs.mkdirSync(path.join(homeDir, '.openclaw'), { recursive: true });
    fs.writeFileSync(path.join(homeDir, '.openclaw', 'openclaw.json'), '{}\n', 'utf8');
    fs.mkdirSync(tickStateDir, { recursive: true });

    const report = await runDoctorCommand({
      configPath: path.join(tmpDir, 'missing.yaml'),
      homeDir,
      tickStateDir,
      probeOsScheduleFn: () => ({ installed: true, detail: 'Windows Task Scheduler (RouterSync)' }),
      silent: true,
    });

    const appMap = new Map(report.apps.map((a) => [a.name, a.detected]));
    expect(appMap.get('Hermes Agent')).toBe(true);
    expect(appMap.get('DSH Desktop')).toBe(true);
    expect(appMap.get('OpenMausBot')).toBe(true);
    expect(appMap.get('OpenClaw')).toBe(true);

    const hMap = new Map(report.harnessSchedules.map((h) => [h.harnessId, h.detected]));
    expect(hMap.get('hermes')).toBe(true);
    expect(hMap.get('dsh')).toBe(true);
    expect(hMap.get('openmausbot')).toBe(true);
  });

  it('excludes Recommended replacement table columns from L3 deprecation false-positives', async () => {
    const html = `
      <table>
        <tr><th>Shutdown date</th><th>Legacy model</th><th>Status</th><th>Recommended replacement</th><th>Deprecation date</th></tr>
        <tr><td>Dec 11, 2026</td><td>gpt-5 , gpt-5-2025-08-07</td><td>Deprecated</td><td>gpt-6.2-sol</td><td>Jun 11, 2026</td></tr>
      </table>
    `;
    const notices = parseChangelogNotices(
      'openai-deprecations',
      'https://platform.openai.com/docs/deprecations',
      html,
      '2026-12-04'
    );
    expect(notices).toHaveLength(1);
    expect(notices[0]?.modelMatches).toContain('gpt-5');
    expect(notices[0]?.modelMatches).not.toContain('gpt-6.2-sol');

    const vDir = path.join(tmpDir, 'verify-state');
    fs.mkdirSync(vDir, { recursive: true });
    const nowMs = Date.parse('2026-12-04T03:00:00.000Z');
    fs.writeFileSync(
      path.join(vDir, 'l2-cache.json'),
      JSON.stringify({
        version: 1,
        updatedAt: new Date(nowMs).toISOString(),
        models: {
          'gpt-5': { price: 1.25, isZeroPriceHidden: false, source: 'models.dev' },
          'gpt-6.2-sol': { price: 2.2, isZeroPriceHidden: false, source: 'models.dev' },
        },
      }),
      'utf8'
    );
    fs.writeFileSync(
      path.join(vDir, 'l3-cache.json'),
      JSON.stringify({
        version: 1,
        updatedAt: new Date(nowMs).toISOString(),
        sourceHashes: { 'openai-deprecations': 'abc12345' },
        notices,
      }),
      'utf8'
    );

    const summary = await runVerifyPhase({
      stateDir: vDir,
      nowMs,
      silent: true,
      models: [
        { id: 'gpt-5', prefix: 'openai', l1Exists: true, l1Status: 200 },
        { id: 'gpt-6.2-sol', prefix: 'openai', l1Exists: true, l1Status: 200 },
      ],
    });
    const byId = new Map(summary.records.map((r) => [r.id, r.label]));
    expect(byId.get('gpt-5')).toBe('SẮP-NGỪNG');
    expect(byId.get('gpt-6.2-sol')).toBe('ĐÃ-XÁC-NHẬN-CÒN');
  });
});
