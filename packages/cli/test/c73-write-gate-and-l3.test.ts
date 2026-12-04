/**
 * packages/cli/test/c73-write-gate-and-l3.test.ts
 *
 * C73 Red-First TDD Suite:
 *  - §2.1 Unified Write Gate across HarnessWriteAdapter.apply/rollback and
 *         OmniRouteAdapter / NineRouterAdapter applyPlan/rollback:
 *         * Rejects ROUTERSYNC_ALLOW_LIVE_HOME_WRITE=1 / ROUTERSYNC_ALLOW_LIVE_ROUTER_WRITE=1
 *           without a valid single-use HMAC ApprovalToken (0 bytes changed, 0 DB opens).
 *         * Rejects missing or incomplete WriteAuditContext (0 bytes changed, 0 DB opens).
 *         * Rejects corrupt apply-history.json HMAC in Phase 1 before opening DB or mutating files.
 *         * Valid ApprovalToken + WriteAuditContext writes and leaves 1 complete receipt with
 *           dynamic sourceOrigin in apply-history.json; replaying the same token is rejected.
 *         * issueSandboxTestApprovalToken refuses paths outside os.tmpdir();
 *           issueInteractiveApprovalToken refuses non-TTY execution.
 *  - §2.2 L3 Scanner shutdownDate extraction across HTML <table> and Markdown |...| tables:
 *         * Reads "Tentative retirement date" / "Retirement date" / "Shutdown date" instead of
 *           confusing the "Deprecated" column date; supports Month DD, YYYY ("Not sooner than ..."),
 *           DD Month YYYY, and YYYY-MM-DD.
 *         * Preserves the standalone-L3 non-auto-removal invariant.
 *  - §2.9 OmniRoute data.name backfill preparation (--dry-run + gated applyPlan + byte-exact rollback).
 */

import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as corePkg from '@routersync/core';
import { NineRouterAdapter } from '@routersync/adapter-9router';
import { OmniRouteAdapter } from '@routersync/adapter-omniroute';
import type { ComboDefinition, Plan, WriteAuditContext } from '@routersync/adapter-sdk';
import { getHarnessWriteAdapter } from '../src/apps/write-adapter.js';
import { parseChangelogNotices } from '../src/verify/l3-scanner.js';
import { runVerifyPhase } from '../src/verify/verifier.js';

function sha256File(filePath: string): string {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

describe('C73 §2.1 — Unified Write Gate & Single Unforgeable ApprovalToken', () => {
  const ENV_KEYS = [
    'ROUTERSYNC_ALLOW_LIVE_HOME_WRITE',
    'ROUTERSYNC_ALLOW_LIVE_ROUTER_WRITE',
    'ROUTERSYNC_STATE_DIR',
    'ROUTERSYNC_LIVE_WRITE_TOKEN',
    'OPENAI_API_KEY',
  ] as const;

  let tmpDir: string;
  let stateDir: string;
  let savedEnv: Record<string, string | undefined>;

  beforeEach(() => {
    savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rs-c73-gate-'));
    stateDir = path.join(tmpDir, 'state');
    fs.mkdirSync(stateDir, { recursive: true });
    process.env['ROUTERSYNC_STATE_DIR'] = stateDir;
  });

  afterEach(() => {
    for (const k of ENV_KEYS) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function seedHermesConfig(dir: string): string {
    const cfgPath = path.join(dir, 'hermes-config.yaml');
    fs.writeFileSync(
      cfgPath,
      [
        '# synthetic hermes config',
        'model:',
        '  default: openai/gpt-4.1',
        'custom_providers:',
        '  openai:',
        '    base_url: https://api.openai.com/v1',
        '    api_key_env: OPENAI_API_KEY',
        '    models:',
        '      - gpt-4.1',
        '      - gpt-4o-legacy',
        '',
      ].join('\n'),
      'utf8'
    );
    return cfgPath;
  }

  function seedOmniRouteDb(dir: string): string {
    const dbPath = path.join(dir, 'omniroute-test.sqlite');
    const db = corePkg.openBetterSqlite3(dbPath, { restrictToDir: dir });
    try {
      db.exec(`
        CREATE TABLE combos (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL UNIQUE,
          data TEXT NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          sort_order INTEGER NOT NULL DEFAULT 0,
          system_message TEXT DEFAULT NULL
        );
      `);
      db.prepare(
        'INSERT INTO combos (id, name, data, created_at, updated_at, sort_order, system_message) VALUES (?, ?, ?, ?, ?, ?, ?)'
      ).run(
        'c1',
        'OmniCombo',
        JSON.stringify({ name: 'OmniCombo', models: ['openai/gpt-4.1', 'openai/gpt-4o-legacy'], managed: true }),
        '2026-01-01T00:00:00.000Z',
        '2026-01-01T00:00:00.000Z',
        0,
        null
      );
    } finally {
      db.close();
    }
    return dbPath;
  }

  function seedNineRouterDb(dir: string): string {
    const dbPath = path.join(dir, 'ninerouter-test.sqlite');
    const db = corePkg.openBetterSqlite3(dbPath, { restrictToDir: dir });
    try {
      db.exec(`
        CREATE TABLE combos (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          models TEXT NOT NULL,
          createdAt TEXT NOT NULL,
          updatedAt TEXT NOT NULL,
          kind TEXT
        );
        CREATE TABLE settings (id INTEGER PRIMARY KEY, data TEXT NOT NULL);
        INSERT INTO settings (id, data) VALUES (1, '{}');
      `);
      db.prepare(
        'INSERT INTO combos (id, name, models, createdAt, updatedAt, kind) VALUES (?, ?, ?, ?, ?, ?)'
      ).run('routersync-c1', 'NineCombo', JSON.stringify(['openai/gpt-4.1', 'openai/gpt-4o-legacy']), '2026-01-01', '2026-01-01', null);
    } finally {
      db.close();
    }
    return dbPath;
  }

  it('rejects HarnessWriteAdapter.apply() with ROUTERSYNC_ALLOW_LIVE_HOME_WRITE=1 when ApprovalToken is missing (0 bytes changed)', async () => {
    process.env['ROUTERSYNC_ALLOW_LIVE_HOME_WRITE'] = '1';
    process.env['OPENAI_API_KEY'] = 'synth-key-only';
    const cfgPath = seedHermesConfig(tmpDir);
    const shaBefore = sha256File(cfgPath);
    const adapter = getHarnessWriteAdapter('hermes')!;

    await expect(
      (adapter.apply as unknown as (opts: unknown, audit?: unknown) => Promise<unknown>)({
        configPath: cfgPath,
        homeDir: tmpDir,
        catalog: {
          openai: { liveModels: ['gpt-4.1'], deprecatedModels: ['gpt-4o-legacy'] },
        },
        processRunner: () => [],
      })
    ).rejects.toThrow(/WriteAuditContext|APPROVAL_TOKEN_REQUIRED|WRITE-GUARD/i);

    expect(sha256File(cfgPath)).toBe(shaBefore);
    expect(fs.existsSync(`${cfgPath}.routersync.bak`)).toBe(false);
  });

  it('rejects OmniRouteAdapter.applyPlan() and NineRouterAdapter.applyPlan() with ROUTERSYNC_ALLOW_LIVE_ROUTER_WRITE=1 when ApprovalToken is missing (0 bytes changed, 0 DB opens)', async () => {
    process.env['ROUTERSYNC_ALLOW_LIVE_ROUTER_WRITE'] = '1';
    const omniDbPath = seedOmniRouteDb(tmpDir);
    const nineDbPath = seedNineRouterDb(tmpDir);
    const omniShaBefore = sha256File(omniDbPath);
    const nineShaBefore = sha256File(nineDbPath);

    let omniOpenCalls = 0;
    const omniAdapter = new OmniRouteAdapter({
      dbPath: omniDbPath,
      isolated: true,
      openDriver: (p, o) => {
        omniOpenCalls += 1;
        return corePkg.openBetterSqlite3(p, o);
      },
    });
    const omniPlan: Plan = {
      id: 'plan-omni-bypass',
      target: 'omniroute',
      timestamp: new Date().toISOString(),
      additions: [],
      modifications: [
        {
          id: 'c1',
          name: 'OmniCombo',
          models: ['openai/gpt-4.1'],
          managed: true,
        } as ComboDefinition,
      ],
      deletions: [],
      reasons: { c1: 'test' },
    };

    await expect(
      (omniAdapter.applyPlan as unknown as (p: Plan, audit?: unknown) => Promise<unknown>)(omniPlan, {
        operation: 'router-apply',
        planHash: 'plan-omni-bypass',
        source: 'routersync-cli',
        build: '@routersync/cli@1.0.0',
        stateDir,
        approvalToken: 'forged-or-missing-token',
      })
    ).rejects.toThrow(/APPROVAL_TOKEN_REQUIRED|invalid_signature|token_not_found/i);

    expect(omniOpenCalls).toBe(0);
    expect(sha256File(omniDbPath)).toBe(omniShaBefore);

    let nineOpenCalls = 0;
    const nineAdapter = new NineRouterAdapter({
      dbPath: nineDbPath,
      isolated: true,
      openDriver: (p, o) => {
        nineOpenCalls += 1;
        return corePkg.openBetterSqlite3(p, o);
      },
    });
    const ninePlan: Plan = {
      id: 'plan-nine-bypass',
      target: '9router',
      timestamp: new Date().toISOString(),
      additions: [],
      modifications: [
        {
          id: 'routersync-c1',
          name: 'NineCombo',
          models: ['openai/gpt-4.1'],
          managed: true,
        } as ComboDefinition,
      ],
      deletions: [],
      reasons: { 'routersync-c1': 'test' },
    };

    await expect(
      (nineAdapter.applyPlan as unknown as (p: Plan, audit?: unknown) => Promise<unknown>)(ninePlan)
    ).rejects.toThrow(/WriteAuditContext|APPROVAL_TOKEN_REQUIRED|WRITE-GUARD/i);

    expect(nineOpenCalls).toBe(0);
    expect(sha256File(nineDbPath)).toBe(nineShaBefore);
  });

  it('aborts in Phase 1 before opening SQLite or mutating files when apply-history.json HMAC is invalid', async () => {
    const issueSandboxTok = (corePkg as Record<string, unknown>)['issueSandboxTestApprovalToken'] as
      | ((opts: {
          stateDir: string;
          targetPaths: string[];
          planHash: string;
          targets: string[];
        }) => { token: string })
      | undefined;
    expect(typeof issueSandboxTok).toBe('function');

    const omniDbPath = seedOmniRouteDb(tmpDir);
    const omniShaBefore = sha256File(omniDbPath);
    const tok = issueSandboxTok!({
      stateDir,
      targetPaths: [omniDbPath],
      planHash: 'plan-corrupt-hmac',
      targets: ['router:omniroute/OmniCombo'],
    });

    // Tamper apply-history.json HMAC
    fs.writeFileSync(
      path.join(stateDir, 'apply-history.json'),
      JSON.stringify({
        version: 1,
        updatedAt: new Date().toISOString(),
        receipts: [],
        hmacSha256: '0'.repeat(64),
      }),
      'utf8'
    );

    let openCalls = 0;
    const omniAdapter = new OmniRouteAdapter({
      dbPath: omniDbPath,
      isolated: true,
      openDriver: (p, o) => {
        openCalls += 1;
        return corePkg.openBetterSqlite3(p, o);
      },
    });
    const plan: Plan = {
      id: 'plan-corrupt-hmac',
      target: 'omniroute',
      timestamp: new Date().toISOString(),
      additions: [],
      modifications: [
        { id: 'c1', name: 'OmniCombo', models: ['openai/gpt-4.1'], managed: true } as ComboDefinition,
      ],
      deletions: [],
      reasons: {},
    };

    await expect(
      (omniAdapter.applyPlan as unknown as (p: Plan, audit: WriteAuditContext) => Promise<unknown>)(plan, {
        operation: 'router-apply',
        planHash: 'plan-corrupt-hmac',
        source: 'routersync-cli',
        build: '@routersync/cli@1.0.0',
        stateDir,
        approvalToken: tok.token,
      })
    ).rejects.toThrow(/CONSENT_HMAC_INVALID/i);

    expect(openCalls).toBe(0);
    expect(sha256File(omniDbPath)).toBe(omniShaBefore);
  });

  it('writes 1 complete receipt with dynamic sourceOrigin when given a valid ApprovalToken + WriteAuditContext, and rejects token replay', async () => {
    const issueSandboxTok = (corePkg as Record<string, unknown>)['issueSandboxTestApprovalToken'] as
      | ((opts: {
          stateDir: string;
          targetPaths: string[];
          planHash: string;
          targets: string[];
        }) => { token: string })
      | undefined;
    expect(typeof issueSandboxTok).toBe('function');

    const omniDbPath = seedOmniRouteDb(tmpDir);
    const omniAdapter = new OmniRouteAdapter({ dbPath: omniDbPath, isolated: true });
    const plan: Plan = {
      id: 'plan-valid-1',
      target: 'omniroute',
      timestamp: new Date().toISOString(),
      additions: [],
      modifications: [
        { id: 'c1', name: 'OmniCombo', models: ['openai/gpt-4.1'], managed: true } as ComboDefinition,
      ],
      deletions: [],
      reasons: {},
    };

    const tok = issueSandboxTok!({
      stateDir,
      targetPaths: [omniDbPath],
      planHash: 'plan-valid-1',
      targets: ['router:omniroute/OmniCombo'],
    });

    const audit: WriteAuditContext = {
      operation: 'router-apply',
      planHash: 'plan-valid-1',
      source: 'routersync-cli',
      build: '@routersync/cli@1.0.0',
      stateDir,
      approvalToken: tok.token,
    };

    const res = await (omniAdapter.applyPlan as unknown as (p: Plan, a: WriteAuditContext) => Promise<{ success: boolean }>)(
      plan,
      audit
    );
    expect(res.success).toBe(true);

    const history = corePkg.readApplyHistory(stateDir);
    expect(history.valid).toBe(true);
    expect(history.receipts).toHaveLength(1);
    expect(history.receipts[0]?.target).toBe('router:omniroute/OmniCombo');
    expect(history.receipts[0]?.success).toBe(true);
    expect(history.receipts[0]?.readBackVerified).toBe(true);
    expect(history.receipts[0]?.sourceOrigin).toBe('unverified');

    // Replay same single-use token -> rejected with 0 extra changes!
    await expect(
      (omniAdapter.applyPlan as unknown as (p: Plan, a: WriteAuditContext) => Promise<unknown>)(plan, audit)
    ).rejects.toThrow(/token_already_consumed|APPROVAL_TOKEN_REQUIRED/i);
    expect(corePkg.readApplyHistory(stateDir).receipts).toHaveLength(1);
  });

  it('enforces os.tmpdir() boundary on issueSandboxTestApprovalToken and TTY boundary on issueInteractiveApprovalToken', () => {
    const issueSandboxTok = (corePkg as Record<string, unknown>)['issueSandboxTestApprovalToken'] as
      | ((opts: {
          stateDir: string;
          targetPaths: string[];
          planHash: string;
          targets: string[];
        }) => { token: string })
      | undefined;
    const issueInteractiveTok = (corePkg as Record<string, unknown>)['issueInteractiveApprovalToken'] as
      | ((opts: {
          stateDir: string;
          planHash: string;
          targets: string[];
        }) => { token: string })
      | undefined;

    expect(typeof issueSandboxTok).toBe('function');
    expect(typeof issueInteractiveTok).toBe('function');

    const outsidePath = path.join(os.homedir(), 'outside-tmpdir-target.sqlite');
    expect(() =>
      issueSandboxTok!({
        stateDir,
        targetPaths: [outsidePath],
        planHash: 'plan-outside',
        targets: ['router:omniroute/OmniCombo'],
      })
    ).toThrow(/SANDBOX_OUTSIDE_TMPDIR/i);

    const origStdinTTY = process.stdin.isTTY;
    const origStdoutTTY = process.stdout.isTTY;
    Object.defineProperty(process.stdin, 'isTTY', { value: false, configurable: true });
    Object.defineProperty(process.stdout, 'isTTY', { value: false, configurable: true });
    try {
      expect(() =>
        issueInteractiveTok!({
          stateDir,
          planHash: 'plan-non-tty',
          targets: ['router:omniroute/OmniCombo'],
        })
      ).toThrow(/APPROVAL_TOKEN_REQUIRED|interactive/i);
    } finally {
      Object.defineProperty(process.stdin, 'isTTY', { value: origStdinTTY, configurable: true });
      Object.defineProperty(process.stdout, 'isTTY', { value: origStdoutTTY, configurable: true });
    }
  });
});

describe('C73 §2.2 — L3 Scanner shutdownDate Extraction & Non-Auto-Removal Invariant', () => {
  it('extracts shutdownDate from "Tentative retirement date" instead of "Deprecated" in HTML <table> across date formats', () => {
    const syntheticHtml = `
      <h2>Model status</h2>
      <table>
        <thead>
          <tr>
            <th>Model</th>
            <th>Deprecated</th>
            <th>Tentative retirement date</th>
            <th>Recommended replacement</th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <td>gpt-4o-synth-alpha</td>
            <td>2026-03-01</td>
            <td>Not sooner than November 30, 2026</td>
            <td>gpt-4.1-synth-next</td>
          </tr>
          <tr>
            <td>claude-3-synth-beta</td>
            <td>Deprecated on March 10, 2026</td>
            <td>Not sooner than 15 January 2027</td>
            <td>claude-4-synth-next</td>
          </tr>
          <tr>
            <td>gemini-1.5-synth-gamma</td>
            <td>2025-11-01</td>
            <td>2026-05-20</td>
            <td>gemini-2.5-synth-next</td>
          </tr>
        </tbody>
      </table>
    `;

    const notices = parseChangelogNotices(
      'synthetic-status',
      'https://platform.openai.com/docs/deprecations',
      syntheticHtml,
      '2026-10-01'
    );

    const alpha = notices.find((n) => n.modelMatches.includes('gpt-4o-synth-alpha'));
    expect(alpha).toBeDefined();
    expect((alpha as unknown as { shutdownDate?: string | null })?.shutdownDate).toBe('2026-11-30');
    expect(alpha?.noticeType).toBe('upcoming_deprecation');
    expect(alpha?.modelMatches).not.toContain('gpt-4.1-synth-next');

    const beta = notices.find((n) => n.modelMatches.includes('claude-3-synth-beta'));
    expect(beta).toBeDefined();
    expect((beta as unknown as { shutdownDate?: string | null })?.shutdownDate).toBe('2027-01-15');
    expect(beta?.noticeType).toBe('upcoming_deprecation');
    expect(beta?.modelMatches).not.toContain('claude-4-synth-next');

    const gamma = notices.find((n) => n.modelMatches.includes('gemini-1.5-synth-gamma'));
    expect(gamma).toBeDefined();
    expect((gamma as unknown as { shutdownDate?: string | null })?.shutdownDate).toBe('2026-05-20');
    expect(gamma?.noticeType).toBe('deprecated');
  });

  it('extracts shutdownDate from Markdown |...| lifecycle tables and surfaces it in verify-status L3 evidence without standalone auto-removal', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rs-c73-l3-'));
    try {
      const sourcesYaml = path.join(tmpDir, 'sources.yaml');
      fs.writeFileSync(
        sourcesYaml,
        [
          'sources:',
          '  - id: openai-deprecations',
          '    url: https://platform.openai.com/docs/deprecations',
          '    loai: changelog',
          '    reliability: 1',
          '',
        ].join('\n'),
        'utf8'
      );

      const syntheticMarkdown = [
        '## Model status',
        '',
        '| Model | Deprecated | Tentative retirement date | Recommended replacement |',
        '| --- | --- | --- | --- |',
        '| gpt-4o-synth-md1 | 2026-02-15 | Not sooner than November 30, 2026 | gpt-5-synth-md2 |',
        '| gpt-4o-synth-retired | 2025-09-01 | 10 October 2026 | gpt-5-synth-md2 |',
        '',
      ].join('\n');

      const fakeFetch: typeof globalThis.fetch = vi.fn(async (input: string | URL | Request) => {
        const u = String(input);
        if (u.includes('platform.openai.com')) {
          return new Response(syntheticMarkdown, { status: 200 });
        }
        return new Response(JSON.stringify({ data: [] }), { status: 200 });
      });

      const nowMs = Date.parse('2026-10-20T00:00:00.000Z');
      const summary = await runVerifyPhase({
        stateDir: tmpDir,
        nowMs,
        fetchFn: fakeFetch,
        silent: true,
        l3Options: {
          sourcesFilePath: sourcesYaml,
          stateDir: tmpDir,
          nowMs,
          minIntervalMs: 0,
          fetchFn: fakeFetch,
        },
        models: [
          // Still present in L1 -> L3 alone MUST NOT mark deprecated or auto-remove; elevates to SẮP-NGỪNG
          { id: 'gpt-4o-synth-md1', prefix: 'openai', l1Exists: true, l1Status: 200, absenceCount: 0 },
          // Even retired date in L3 while L1 still serves it -> stays ĐÃ-XÁC-NHẬN-CÒN, 0 absentStableCandidates
          { id: 'gpt-4o-synth-retired', prefix: 'openai', l1Exists: true, l1Status: 200, absenceCount: 0 },
        ],
      });

      const recUpcoming = summary.records.find((r) => r.id === 'gpt-4o-synth-md1');
      expect(recUpcoming?.label).toBe('SẮP-NGỪNG');
      expect((recUpcoming?.l3 as unknown as { shutdownDate?: string | null })?.shutdownDate).toBe('2026-11-30');

      const recStillInL1 = summary.records.find((r) => r.id === 'gpt-4o-synth-retired');
      expect(recStillInL1?.label).toBe('ĐÃ-XÁC-NHẬN-CÒN');
      expect((recStillInL1?.l3 as unknown as { shutdownDate?: string | null })?.shutdownDate).toBe('2026-10-10');
      expect(summary.absentStableCandidates).toEqual([]);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('C73 §2.9 — Stage 1 OmniRoute data.name Backfill Preparation & Rehearsal', () => {
  it('computes dry-run planHash with 0 mutations, then applies via gated OmniRouteAdapter.applyPlan and rolls back byte-exact in os.tmpdir()', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rs-c73-s29-'));
    try {
      const stateDir = path.join(tmpDir, 'state');
      const backupsDir = path.join(tmpDir, 'backups');
      fs.mkdirSync(stateDir, { recursive: true });
      fs.mkdirSync(backupsDir, { recursive: true });

      const dbPath = path.join(tmpDir, 'storage.sqlite');
      const db = corePkg.openBetterSqlite3(dbPath, { restrictToDir: tmpDir });
      try {
        db.exec(`
          CREATE TABLE combos (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL UNIQUE,
            data TEXT NOT NULL,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            sort_order INTEGER NOT NULL DEFAULT 0,
            system_message TEXT DEFAULT NULL,
            tool_filter_regex TEXT DEFAULT NULL,
            context_cache_protection INTEGER DEFAULT 0
          );
          CREATE TABLE provider_connections (id TEXT PRIMARY KEY, name TEXT);
          INSERT INTO provider_connections (id, name) VALUES ('p1', 'openai');
        `);
        const ins = db.prepare(
          'INSERT INTO combos (id, name, data, created_at, updated_at, sort_order, system_message) VALUES (?, ?, ?, ?, ?, ?, ?)'
        );
        ins.run('test-1', 'test-1', JSON.stringify({ models: ['m1', 'm2'], managed: true, minSteps: 2, freeOnly: true }), '2026-11-01T00:00:00Z', '2026-11-01T00:00:00Z', 0, null);
        ins.run('test-2', 'test-2', JSON.stringify({ models: ['m1', 'm2'], managed: true, minSteps: 2, freeOnly: true }), '2026-11-01T00:00:00Z', '2026-11-01T00:00:00Z', 0, null);
        ins.run('test-3', 'test-3', JSON.stringify({ models: ['m1', 'm2'], managed: true }), '2026-11-01T00:00:00Z', '2026-11-01T00:00:00Z', 0, null);
        ins.run(
          'dev-id',
          'OmniRoute-Dev',
          JSON.stringify({
            models: [{ id: 's1', kind: 'model', model: 'openai/gpt-4.1', providerId: 'p1', weight: 1 }],
            config: { maxRetries: 2 },
            strategy: 'priority',
          }),
          '2026-07-01T00:00:00Z',
          '2026-11-30T00:00:00Z',
          1,
          null
        );
        ins.run(
          'agent-id',
          'OmniRoute-Agent',
          JSON.stringify({
            models: [{ id: 's2', kind: 'model', model: 'openai/gpt-4.1-mini', providerId: 'p1', weight: 1 }],
            config: { maxRetries: 2 },
            strategy: 'round-robin',
          }),
          '2026-07-04T00:00:00Z',
          '2026-11-30T00:00:00Z',
          2,
          null
        );
      } finally {
        db.close();
      }

      const writeMod = (await import('../src/sync/write.js')) as Record<string, unknown>;
      const runBackfill = writeMod['runOmniRouteNameBackfill'] as
        | ((opts: {
            dbPath: string;
            stateDir: string;
            backupsDir: string;
            write?: boolean;
            sandboxRehearsal?: boolean;
          }) => Promise<{
            mode: 'dry-run' | 'write';
            planHash: string;
            combos: Array<{ id: string; name: string; stepsBefore: number; stepsAfter: number; keysBefore: string[]; keysAfter: string[] }>;
            backupPath?: string;
            fenceBefore?: string;
            fenceAfter?: string;
            snapshot?: unknown;
          }>)
        | undefined;
      expect(typeof runBackfill).toBe('function');

      const shaBeforeDryRun = sha256File(dbPath);
      const dryRes = await runBackfill!({ dbPath, stateDir, backupsDir, write: false });
      expect(dryRes.mode).toBe('dry-run');
      expect(dryRes.planHash).toMatch(/^[0-9a-f]{16,64}$/);
      expect(dryRes.combos).toHaveLength(5);
      expect(sha256File(dbPath)).toBe(shaBeforeDryRun);

      // Rehearse full write + rollback in os.tmpdir()
      const preRowsDb = corePkg.openBetterSqlite3(dbPath, { readOnly: true });
      const preRowsJson = JSON.stringify(
        preRowsDb.prepare('SELECT id, name, data, created_at, updated_at, sort_order, system_message FROM combos ORDER BY id ASC').all()
      );
      preRowsDb.close();

      const writeRes = await runBackfill!({
        dbPath,
        stateDir,
        backupsDir,
        write: true,
        sandboxRehearsal: true,
      });
      expect(writeRes.mode).toBe('write');
      expect(writeRes.fenceBefore).toBe(writeRes.fenceAfter);

      const history = corePkg.readApplyHistory(stateDir);
      expect(history.valid).toBe(true);
      expect(history.receipts).toHaveLength(5);
      expect(history.receipts.every((r) => r.success && r.readBackVerified)).toBe(true);

      // Verify rich object step preserved and no 'managed' key injected into OmniRoute-Dev
      const midDb = corePkg.openBetterSqlite3(dbPath, { readOnly: true });
      const devRow = midDb.prepare('SELECT data FROM combos WHERE name = ?').get('OmniRoute-Dev') as { data: string };
      midDb.close();
      const devData = JSON.parse(devRow.data) as Record<string, unknown>;
      expect(devData['name']).toBe('OmniRoute-Dev');
      expect(Object.keys(devData).sort()).toEqual(['config', 'models', 'name', 'strategy']);
      expect((devData['models'] as Array<Record<string, unknown>>)[0]).toEqual({
        id: 's1',
        kind: 'model',
        model: 'openai/gpt-4.1',
        providerId: 'p1',
        weight: 1,
      });

      // Rehearse byte-exact row rollback via gated OmniRouteAdapter.rollback
      const issueSandboxTok = (corePkg as Record<string, unknown>)['issueSandboxTestApprovalToken'] as (opts: {
        stateDir: string;
        targetPaths: string[];
        planHash: string;
        targets: string[];
      }) => { token: string };
      const rbTok = issueSandboxTok({
        stateDir,
        targetPaths: [dbPath],
        planHash: writeRes.planHash,
        targets: writeRes.combos.map((c) => `router:omniroute/${c.name}`),
      });
      const adapter = new OmniRouteAdapter({ dbPath, isolated: true });
      const rbOk = await adapter.rollback(writeRes.snapshot as never, {
        operation: 'omniroute-name-backfill-rollback',
        planHash: writeRes.planHash,
        source: 'routersync-cli',
        build: '@routersync/cli@1.0.0',
        stateDir,
        approvalToken: rbTok.token,
        targets: writeRes.combos.map((c) => `router:omniroute/${c.name}`),
      });
      expect(rbOk).toBe(true);

      const postRbDb = corePkg.openBetterSqlite3(dbPath, { readOnly: true });
      const postRowsJson = JSON.stringify(
        postRbDb.prepare('SELECT id, name, data, created_at, updated_at, sort_order, system_message FROM combos ORDER BY id ASC').all()
      );
      postRbDb.close();
      expect(postRowsJson).toBe(preRowsJson);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

