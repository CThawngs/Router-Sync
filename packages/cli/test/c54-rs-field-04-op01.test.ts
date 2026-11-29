/**
 * packages/cli/test/c54-rs-field-04-op01.test.ts
 *
 * RS-FIELD-04 / Rule OP-01: a provider that moves from UNVERIFIABLE to a
 * verifiable status invalidates earlier ABSENT conclusions. The daily
 * field-report must count providers whose verification status changed and
 * require an ABSENT cross-check against the raw catalog before the day may
 * be accepted as clean. Every identifier below is a synthetic fixture.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runFieldReportCommand } from '../src/commands/field-report.js';
import { evaluateProviderVerificationChanges } from '../src/sync/provider-verification-status.js';

interface SyntheticObservation {
  providerId: string;
  timestamp: string;
  unverifiable: boolean;
}

function observation(
  providerId: string,
  hour: number,
  unverifiable: boolean
): SyntheticObservation {
  return {
    providerId,
    timestamp: `2026-11-29T${String(hour).padStart(2, '0')}:00:00.000Z`,
    unverifiable,
  };
}

describe('C54 RS-FIELD-04 / OP-01 verification status change gate', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rs-c54-op01-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('counts distinct providers that flip verification status and flags a newly verifiable provider', () => {
    const result = evaluateProviderVerificationChanges([
      observation('synth-a', 0, true),
      observation('synth-a', 1, false),
      observation('synth-b', 0, true),
      observation('synth-b', 1, true),
      observation('synth-c', 0, false),
      observation('synth-c', 1, false),
      observation('synth-d', 0, false),
      observation('synth-d', 1, true),
      observation('synth-e', 0, true),
    ]);

    expect(result.providersStatusChanged).toBe(2);
    expect(result.changedProviderIds).toEqual(['synth-a', 'synth-d']);
    expect(result.requiresAbsentCrossCheck).toBe(true);
  });

  it('does not demand an ABSENT cross-check when no provider became verifiable', () => {
    const result = evaluateProviderVerificationChanges([
      observation('synth-d', 0, false),
      observation('synth-d', 1, true),
    ]);

    expect(result.providersStatusChanged).toBe(1);
    expect(result.requiresAbsentCrossCheck).toBe(false);
  });

  it('records the daily count and ABSENT cross-check requirement in the field report', async () => {
    const stateDir = path.join(tmpDir, 'state');
    const outDir = path.join(tmpDir, 'report');
    fs.mkdirSync(stateDir, { recursive: true });

    const tickLine = (hour: number, providerId: string, unverifiable: boolean): string => {
      const timestamp = `2026-11-29T${String(hour).padStart(2, '0')}:00:00.000Z`;
      const telemetry = {
        startedAt: timestamp,
        providers: [
          {
            providerId,
            scanned: true,
            ok: !unverifiable,
            status: unverifiable ? 0 : 200,
            label: unverifiable ? 'UNVERIFIABLE' : 'OK',
            unverifiable,
            scannedModels: unverifiable ? null : ['synth-model-x'],
            routerModels: null,
          },
        ],
      };
      return `${timestamp} mode=observe field_telemetry=${JSON.stringify(telemetry)}`;
    };

    fs.writeFileSync(
      path.join(stateDir, 'tick.log'),
      [
        tickLine(0, 'synth-a', true),
        tickLine(1, 'synth-a', false),
        tickLine(1, 'synth-b', true),
        tickLine(2, 'synth-b', true),
        '',
      ].join('\n'),
      'utf8'
    );

    await runFieldReportCommand({
      out: outDir,
      stateDir,
      env: {},
      nowMs: Date.parse('2026-11-29T03:00:00.000Z'),
      silent: true,
    });

    const summary = JSON.parse(
      fs.readFileSync(path.join(outDir, 'summary.json'), 'utf8')
    ) as {
      counts: { providers_status_changed: number };
      verificationStatusChanges: {
        changedProviderIds: string[];
        requiresAbsentCrossCheck: boolean;
        note: string | null;
      };
    };

    expect(summary.counts.providers_status_changed).toBe(1);
    expect(summary.verificationStatusChanges.changedProviderIds).toEqual(['synth-a']);
    expect(summary.verificationStatusChanges.requiresAbsentCrossCheck).toBe(true);
    expect(summary.verificationStatusChanges.note).toMatch(/ABSENT/);

    const readme = fs.readFileSync(path.join(outDir, 'README.md'), 'utf8');
    expect(readme).toContain('OP-01');
  });

  it('fires OP-01 across frames when a provider flips at the frame boundary (red-first)', () => {
    const frameA = evaluateProviderVerificationChanges([
      observation('synth-x', 0, true),
    ]);
    expect(frameA.latestStatus['synth-x']).toBe(true);
    expect(frameA.requiresAbsentCrossCheck).toBe(false);

    // Frame B contains only the verifiable observation. Without the carried
    // status from frame A this test turns red: the flag would stay false.
    const frameB = evaluateProviderVerificationChanges(
      [observation('synth-x', 1, false)],
      frameA.latestStatus
    );
    expect(frameB.providersStatusChanged).toBe(1);
    expect(frameB.changedProviderIds).toEqual(['synth-x']);
    expect(frameB.requiresAbsentCrossCheck).toBe(true);

    // Mutation guard: dropping the carried status removes the flag.
    const withoutCarry = evaluateProviderVerificationChanges([
      observation('synth-x', 1, false),
    ]);
    expect(withoutCarry.requiresAbsentCrossCheck).toBe(false);
  });

  it('carries verification status through the exported summary into the next frame', async () => {
    const writeFrame = async (dirName: string, unverifiable: boolean): Promise<void> => {
      const stateDir = path.join(tmpDir, `state-${dirName}`);
      const outDir = path.join(tmpDir, dirName);
      fs.mkdirSync(stateDir, { recursive: true });
      const timestamp = '2026-11-29T05:00:00.000Z';
      const telemetry = {
        startedAt: timestamp,
        providers: [
          {
            providerId: 'synth-y',
            scanned: true,
            ok: !unverifiable,
            status: unverifiable ? 0 : 200,
            label: unverifiable ? 'UNVERIFIABLE' : 'OK',
            unverifiable,
            scannedModels: unverifiable ? null : ['synth-model-y'],
            routerModels: null,
          },
        ],
      };
      fs.writeFileSync(
        path.join(stateDir, 'tick.log'),
        `${timestamp} mode=observe field_telemetry=${JSON.stringify(telemetry)}\n`,
        'utf8'
      );
      await runFieldReportCommand({
        out: outDir,
        stateDir,
        env: {},
        nowMs: Date.parse('2026-11-29T06:00:00.000Z'),
        silent: true,
      });
    };

    await writeFrame('frame-a', true);
    await writeFrame('frame-b', false);

    const summaryB = JSON.parse(
      fs.readFileSync(path.join(tmpDir, 'frame-b', 'summary.json'), 'utf8')
    ) as {
      verificationStatusChanges: {
        changedProviderIds: string[];
        requiresAbsentCrossCheck: boolean;
        latestStatus: Record<string, boolean>;
      };
    };
    expect(summaryB.verificationStatusChanges.changedProviderIds).toEqual(['synth-y']);
    expect(summaryB.verificationStatusChanges.requiresAbsentCrossCheck).toBe(true);
    expect(summaryB.verificationStatusChanges.latestStatus['synth-y']).toBe(false);

    const diskFiles = fs.readdirSync(path.join(tmpDir, 'frame-b')).sort();
    expect(diskFiles.length).toBe(8);
  });

  it('picks the previous frame by generatedAt, not by folder name', async () => {
    const makePrior = (
      caseDir: string,
      name: string,
      generatedAt: string,
      status: boolean
    ): void => {
      const dir = path.join(tmpDir, caseDir, name);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(
        path.join(dir, 'summary.json'),
        JSON.stringify({
          schemaVersion: 1,
          generatedAt,
          verificationStatusChanges: { latestStatus: { 'synth-z': status } },
        }),
        'utf8'
      );
    };

    const runCurrent = async (caseDir: string): Promise<{ changed: string[]; flag: boolean }> => {
      const root = path.join(tmpDir, caseDir);
      const stateDir = path.join(root, 'state');
      const outDir = path.join(root, 'frame-current');
      fs.mkdirSync(stateDir, { recursive: true });
      const timestamp = '2026-11-30T01:00:00.000Z';
      const telemetry = {
        startedAt: timestamp,
        providers: [
          {
            providerId: 'synth-z',
            scanned: true,
            ok: true,
            status: 200,
            label: 'OK',
            unverifiable: false,
            scannedModels: ['synth-model-z'],
            routerModels: null,
          },
        ],
      };
      fs.writeFileSync(
        path.join(stateDir, 'tick.log'),
        `${timestamp} mode=observe field_telemetry=${JSON.stringify(telemetry)}\n`,
        'utf8'
      );
      await runFieldReportCommand({
        out: outDir,
        stateDir,
        env: {},
        nowMs: Date.parse('2026-11-30T02:00:00.000Z'),
        silent: true,
      });
      const summary = JSON.parse(
        fs.readFileSync(path.join(outDir, 'summary.json'), 'utf8')
      ) as {
        verificationStatusChanges: {
          changedProviderIds: string[];
          requiresAbsentCrossCheck: boolean;
        };
      };
      return {
        changed: summary.verificationStatusChanges.changedProviderIds,
        flag: summary.verificationStatusChanges.requiresAbsentCrossCheck,
      };
    };

    // Mutation guard: sorting by folder name picks `ngay-9` (unverifiable=true)
    // and turns the flag on, so this case fails if the timestamp fix is removed.
    makePrior('case-a', 'ngay-9', '2026-11-29T09:00:00.000Z', true);
    makePrior('case-a', 'ngay-10', '2026-11-29T10:00:00.000Z', false);
    makePrior('case-a', 'ngay-11', '2026-11-29T11:00:00.000Z', false);
    const caseA = await runCurrent('case-a');
    expect(caseA.changed).toEqual([]);
    expect(caseA.flag).toBe(false);

    // A differently named folder can be the real previous frame by timestamp.
    makePrior('case-b', 'ngay-9', '2026-11-29T09:00:00.000Z', false);
    makePrior('case-b', 'kiem-tra-prefix', '2026-11-29T12:00:00.000Z', true);
    makePrior('case-b', 'ngay-11', '2026-11-29T11:00:00.000Z', false);
    const caseB = await runCurrent('case-b');
    expect(caseB.changed).toEqual(['synth-z']);
    expect(caseB.flag).toBe(true);

    // Missing or malformed prior summaries are skipped, not fatal.
    makePrior('case-c', 'ngay-9', '2026-11-29T09:00:00.000Z', true);
    fs.mkdirSync(path.join(tmpDir, 'case-c', 'broken'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir, 'case-c', 'broken', 'summary.json'),
      '{not json',
      'utf8'
    );
    const caseC = await runCurrent('case-c');
    expect(caseC.changed).toEqual(['synth-z']);
    expect(caseC.flag).toBe(true);
  });
});
