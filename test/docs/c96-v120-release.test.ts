/**
 * test/docs/c96-v120-release.test.ts
 *
 * C96 Wave 1 & Wave 2 Red-First Contract Suite (`Phục vụ: S3, S4, S9, S10`):
 *  - T-V120-1: `tools/release/prepare-v1-release.mjs` targets (`1.2.0-rc.1`, `1.2.0`, legacy `1.0.0` preserved),
 *    dry-run zero-write safety, atomic write & read-back verification, idempotency, and invalid target rejection.
 *  - T-V120-2: Uniform `1.2.0` across all 10 workspace `package.json` manifests (8 publishable + 2 private),
 *    `cliBuildIdentifier()`, `createCliProgram().version()`, and `getDaemonVersion()`.
 *  - T-V120-3: Dynamic MCP server handshake version (`client.getServerVersion()`) & `mcpServerBuildIdentifier()`
 *    provenance parity on `apply_plan` HMAC-signed receipts in `os.tmpdir()`.
 *  - T-V120-4: Honest Release Notes (`docs/RELEASE-NOTES-v1.2.0.md`), `CHANGELOG.md`, and `docs/RELEASE-CANDIDATE.md`
 *    covering all 3 C96 §3.2 known limitations with measurable boundaries.
 *  - T-V120-5: Release docs hygiene, `verifyDocCliSync` zero-issue validation, personal-path clean scan,
 *    K6.2 git safety, and zero Unicode emojis.
 *  - T-V120-6: Stacked PR GitHub Actions CI workflow trigger contract (`ci.yml` + `validate-workflows.mjs`).
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { openBetterSqlite3, readApplyHistory } from '@routersync/core';
import { createApprovalToken, resetTokenRegistry } from '@routersync/daemon';
import { resetDaemonVersionCache, getDaemonVersion } from '../../packages/daemon/src/handlers/health.js';
import { createCliProgram } from '../../packages/cli/src/index.js';
import { cliBuildIdentifier } from '../../packages/cli/src/sync/write.js';
import { createRouterSyncMcpServer } from '../../packages/mcp-server/src/server.js';
import { computeCanonicalTickPlanHash } from '../../packages/mcp-server/src/apply-plan.js';
import { verifyDocCliSync } from './c46-f3-doc-cli-sync.test.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');

interface ReleaseScriptModule {
  ALLOWED_TARGETS: string[];
  WORKSPACE_MANIFESTS: Array<{ relPath: string; publishable: boolean }>;
  parseArgs: (argv: string[]) => {
    target: string;
    write: boolean;
    json: boolean;
    help: boolean;
    root: string;
  };
  prepareV1Release: (opts?: {
    target?: string;
    write?: boolean;
    root?: string;
  }) => {
    mode: string;
    target: string;
    distTag: string;
    explicitTag: string;
    explicitTagPushCommand: string;
    totalManifests: number;
    publishableCount: number;
    privateCount: number;
    entries: Array<{
      relPath: string;
      name: string;
      publishable: boolean;
      private: boolean;
      previousVersion: string;
      targetVersion: string;
      changed: boolean;
      written: boolean;
    }>;
  };
}

interface PersonalPathGuardModule {
  buildPatterns: (opts?: { root?: string }) => unknown[];
  loadPrivatePatterns: (root?: string) => unknown[];
  scanFile: (
    filePath: string,
    patterns?: unknown[]
  ) => Array<{ line: number; rule: string; snippet: string }>;
}

async function loadReleaseScript(): Promise<ReleaseScriptModule> {
  const scriptUrl = pathToFileURL(
    path.join(REPO_ROOT, 'tools', 'release', 'prepare-v1-release.mjs')
  ).href;
  return (await import(scriptUrl)) as ReleaseScriptModule;
}

async function loadPersonalPathGuard(): Promise<PersonalPathGuardModule> {
  const guardUrl = pathToFileURL(
    path.join(REPO_ROOT, 'tools', 'guard', 'no-personal-paths.mjs')
  ).href;
  return (await import(guardUrl)) as PersonalPathGuardModule;
}

function readRel(...parts: string[]): string {
  return fs.readFileSync(path.join(REPO_ROOT, ...parts), 'utf8');
}

describe('C96 Wave 2: v1.2.0 Release Preparation, Dynamic MCP Version & Honest Release Notes', () => {
  it('T-V120-1: extends prepare-v1-release.mjs targets, preserves legacy 1.0.0, guarantees dry-run zero-write safety, and enforces atomic read-back', async () => {
    const mod = await loadReleaseScript();
    const scriptPath = path.join(REPO_ROOT, 'tools', 'release', 'prepare-v1-release.mjs');

    expect(mod.ALLOWED_TARGETS).toEqual([
      '1.0.0',
      '1.0.0-rc.1',
      '1.1.0',
      '1.2.0-rc.1',
      '1.2.0',
      '1.2.1',
      '1.2.2',
      '1.3.0',
    ]);
    expect(mod.WORKSPACE_MANIFESTS).toHaveLength(10);

    // Verify --help mentions 1.2.0-rc.1 and 1.2.0
    const helpRes = spawnSync(process.execPath, [scriptPath, '--help'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      windowsHide: true,
    });
    expect(helpRes.status).toBe(0);
    expect(helpRes.stdout).toContain('1.2.0-rc.1');
    expect(helpRes.stdout).toContain('1.2.0');

    // Verify missing --target value error mentions 1.2.0-rc.1 and 1.2.0
    expect(() => mod.parseArgs(['--target'])).toThrow(/1\.2\.0-rc\.1/);
    expect(() => mod.parseArgs(['--target'])).toThrow(/1\.2\.0/);

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rs-c96-t1-'));
    try {
      const seededRawByRel = new Map<string, string>();
      for (const spec of mod.WORKSPACE_MANIFESTS) {
        const dest = path.join(tmpDir, spec.relPath);
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        const pkgName =
          spec.relPath === 'package.json'
            ? 'routersync'
            : `@routersync/${spec.relPath.split('/')[1]}`;
        const raw = `${JSON.stringify(
          {
            name: pkgName,
            version: '1.0.0',
            private: !spec.publishable,
          },
          null,
          2
        )}\n`;
        fs.writeFileSync(dest, raw, 'utf8');
        seededRawByRel.set(spec.relPath, raw);
      }

      // Dry-run for 1.2.0-rc.1 MUST NOT modify any on-disk file (kills V120-M03, V120-M04)
      const dryRc = mod.prepareV1Release({
        target: '1.2.0-rc.1',
        write: false,
        root: tmpDir,
      });
      expect(dryRc.mode).toBe('dry-run');
      expect(dryRc.target).toBe('1.2.0-rc.1');
      expect(dryRc.distTag).toBe('next');
      expect(dryRc.explicitTag).toBe('v1.2.0-rc.1');
      expect(dryRc.explicitTagPushCommand).toBe('git push origin v1.2.0-rc.1');
      expect(dryRc.entries.every((e) => e.changed === true && e.written === false)).toBe(true);

      for (const spec of mod.WORKSPACE_MANIFESTS) {
        const afterDryRaw = fs.readFileSync(path.join(tmpDir, spec.relPath), 'utf8');
        expect(afterDryRaw).toBe(seededRawByRel.get(spec.relPath));
      }

      // Write for 1.2.0 updates all 10 manifests atomically and verifies read-back (kills V120-M01, V120-M05)
      const writeV120 = mod.prepareV1Release({
        target: '1.2.0',
        write: true,
        root: tmpDir,
      });
      expect(writeV120.mode).toBe('write');
      expect(writeV120.target).toBe('1.2.0');
      expect(writeV120.distTag).toBe('latest');
      expect(writeV120.explicitTag).toBe('v1.2.0');
      expect(writeV120.explicitTagPushCommand).toBe('git push origin v1.2.0');
      expect(writeV120.publishableCount).toBe(8);
      expect(writeV120.privateCount).toBe(2);
      expect(writeV120.entries.every((e) => e.written === true)).toBe(true);

      for (const spec of mod.WORKSPACE_MANIFESTS) {
        const diskPkg = JSON.parse(
          fs.readFileSync(path.join(tmpDir, spec.relPath), 'utf8')
        ) as { version: string };
        expect(diskPkg.version).toBe('1.2.0');
      }

      // Idempotent second call at 1.2.0 performs zero writes
      const secondCall = mod.prepareV1Release({
        target: '1.2.0',
        write: true,
        root: tmpDir,
      });
      expect(secondCall.entries.every((e) => e.changed === false && e.written === false)).toBe(
        true
      );

      // Legacy 1.0.0 dry-run probe (used by live-check.ts#L339) works against 1.2.0 manifests (kills V120-M02)
      const legacyProbe = mod.prepareV1Release({
        target: '1.0.0',
        write: false,
        root: tmpDir,
      });
      expect(legacyProbe.mode).toBe('dry-run');
      expect(legacyProbe.entries.every((e) => e.previousVersion === '1.2.0' && !e.written)).toBe(
        true
      );

      // Unsupported targets fail closed
      for (const badTarget of ['1.4.0', '2.0.0', '']) {
        expect(() =>
          mod.prepareV1Release({ target: badTarget, write: false, root: tmpDir })
        ).toThrow(/Unsupported --target/);
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('T-V120-2: aligns all 10 workspace package.json manifests, CLI version, CLI build identifier, and daemon version uniformly to 1.3.0', async () => {
    const mod = await loadReleaseScript();
    let publishable = 0;
    let priv = 0;

    for (const spec of mod.WORKSPACE_MANIFESTS) {
      const pkg = JSON.parse(readRel(spec.relPath)) as {
        name?: string;
        version?: string;
        private?: boolean;
      };
      expect(pkg.version, `Expected ${spec.relPath} version to be 1.3.0`).toBe('1.3.0');
      if (pkg.private === true) {
        priv += 1;
      } else {
        publishable += 1;
      }
    }

    expect(publishable).toBe(8);
    expect(priv).toBe(2);

    expect(cliBuildIdentifier()).toBe('@routersync/cli@1.3.0');
    expect(createCliProgram().version()).toBe('1.3.0');

    resetDaemonVersionCache();
    expect(getDaemonVersion()).toBe('1.3.0');
  });

  it('T-V120-3: binds dynamic MCP server initialize version and apply_plan receipt build provenance to packages/mcp-server/package.json', async () => {
    const mcpServerPkg = JSON.parse(readRel('packages', 'mcp-server', 'package.json')) as {
      version: string;
    };
    expect(mcpServerPkg.version).toBe('1.3.0');

    // 1. Live MCP initialize handshake reports dynamic version 1.3.0 (kills V120-M06)
    const server = createRouterSyncMcpServer({ mockCombos: [], mockCatalog: [] });
    const client = new Client({ name: 'c96-v120-handshake-check', version: '1.0.0' });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st), client.connect(ct)]);
    try {
      expect(client.getServerVersion()).toEqual({
        name: 'routersync-mcp',
        version: '1.3.0',
      });
    } finally {
      await client.close();
      await server.close();
    }

    // 2. Dynamic inspection of readMcpServerPackageVersion & mcpServerBuildIdentifier (kills V120-M07)
    const mcpMod = (await import('../../packages/mcp-server/src/server.js')) as Record<
      string,
      unknown
    >;
    const mcpIndexMod = (await import('../../packages/mcp-server/src/index.js')) as Record<
      string,
      unknown
    >;
    expect(typeof mcpMod['readMcpServerPackageVersion']).toBe('function');
    expect(typeof mcpMod['mcpServerBuildIdentifier']).toBe('function');
    expect(typeof mcpIndexMod['readMcpServerPackageVersion']).toBe('function');
    expect(typeof mcpIndexMod['mcpServerBuildIdentifier']).toBe('function');

    const readVer = mcpMod['readMcpServerPackageVersion'] as (
      manifestUrl?: string | URL
    ) => string;
    const buildId = mcpMod['mcpServerBuildIdentifier'] as (manifestUrl?: string | URL) => string;

    expect(readVer()).toBe('1.3.0');
    expect(buildId()).toBe('@routersync/mcp-server@1.3.0');

    const tmpManifestDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rs-c96-mcp-ver-'));
    try {
      const customManifest = path.join(tmpManifestDir, 'custom-pkg.json');
      fs.writeFileSync(
        customManifest,
        JSON.stringify({ name: '@routersync/mcp-server', version: '9.8.7' }),
        'utf8'
      );
      expect(readVer(pathToFileURL(customManifest))).toBe('9.8.7');
      expect(buildId(pathToFileURL(customManifest))).toBe('@routersync/mcp-server@9.8.7');

      const malformedManifest = path.join(tmpManifestDir, 'malformed.json');
      fs.writeFileSync(malformedManifest, '{ invalid json', 'utf8');
      expect(readVer(pathToFileURL(malformedManifest))).toBe('0.0.0');
      expect(buildId(pathToFileURL(malformedManifest))).toBe('@routersync/mcp-server@0.0.0');

      const whitespaceManifest = path.join(tmpManifestDir, 'whitespace.json');
      fs.writeFileSync(
        whitespaceManifest,
        JSON.stringify({ name: '   ', version: '   ' }),
        'utf8'
      );
      expect(readVer(pathToFileURL(whitespaceManifest))).toBe('0.0.0');
      expect(buildId(pathToFileURL(whitespaceManifest))).toBe('@routersync/mcp-server@0.0.0');

      const missingManifest = path.join(tmpManifestDir, 'does-not-exist.json');
      expect(readVer(pathToFileURL(missingManifest))).toBe('0.0.0');
      expect(buildId(pathToFileURL(missingManifest))).toBe('@routersync/mcp-server@0.0.0');
    } finally {
      fs.rmSync(tmpManifestDir, { recursive: true, force: true });
    }

    // 3. Sandboxed MCP apply_plan receipt build provenance assertion (kills V120-M08)
    const origEnv = { ...process.env };
    const tmpSandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'rs-c96-mcp-apply-'));
    try {
      const stateDir = path.join(tmpSandbox, 'state');
      const configDir = path.join(tmpSandbox, 'home', 'config');
      const plansDir = path.join(stateDir, 'plans');
      fs.mkdirSync(plansDir, { recursive: true });
      fs.mkdirSync(configDir, { recursive: true });

      const nineDbPath = path.join(tmpSandbox, 'nine-sandbox.sqlite');
      const db = openBetterSqlite3(nineDbPath);
      db.exec(`
        CREATE TABLE combos (
          id TEXT PRIMARY KEY,
          name TEXT UNIQUE NOT NULL,
          kind TEXT,
          models TEXT NOT NULL,
          createdAt TEXT NOT NULL,
          updatedAt TEXT NOT NULL
        );
        CREATE TABLE settings (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          data TEXT NOT NULL
        );
        INSERT INTO settings (id, data) VALUES (1, '{}');
      `);
      const ts = '2026-12-07T00:00:00.000Z';
      db.prepare(
        'INSERT INTO combos (id, name, kind, models, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)'
      ).run(
        'coding-main',
        'coding-main',
        null,
        JSON.stringify(['openai/gpt-4o-old', 'openai/gpt-4.1', 'anthropic/claude-sonnet-4']),
        ts,
        ts
      );
      db.close();

      const configPath = path.join(configDir, 'routersync.yaml');
      fs.writeFileSync(
        configPath,
        [
          'version: 1',
          'routers:',
          '  - id: nine',
          '    adapter: 9router',
          '    db:',
          `      path: ${nineDbPath}`,
          'combos:',
          '  - id: coding-main',
          '    name: coding-main',
          '    freeOnly: false',
          '    minSteps: 2',
          '    models:',
          '      - openai/gpt-4.1',
          '      - anthropic/claude-sonnet-4',
          '',
        ].join('\n'),
        'utf8'
      );

      process.env['ROUTERSYNC_STATE_DIR'] = stateDir;
      process.env['ROUTERSYNC_HOME'] = path.join(tmpSandbox, 'home');
      process.env['LOCALAPPDATA'] = path.join(tmpSandbox, 'local');
      resetTokenRegistry();

      const routerActions = [
        {
          targetType: 'router',
          router: '9router',
          comboName: 'coding-main',
          provider: 'openai',
          modelId: 'gpt-4o-old',
          fullStep: 'openai/gpt-4o-old',
          action: 'REMOVE_MODEL',
          reason: 'OFFICIAL_DEPRECATION',
          sourcePublishedAt: ts,
          sourceFirstChangedAt: ts,
          planCreatedAt: ts,
          detectionLatencyMs: 0,
        },
      ];
      const planHash =
        computeCanonicalTickPlanHash({
          routerActions: routerActions as never,
          harnessActions: [],
        }) ?? '';
      fs.writeFileSync(
        path.join(plansDir, 'tick-plan.json'),
        JSON.stringify(
          {
            version: 1,
            mode: 'propose',
            planCreatedAt: ts,
            planHash,
            accounting: { requests: 1, paidRequests: 0, tokens: 0, llmCalls: 0 },
            routerActions,
            harnessActions: [],
            blockedRemovals: [],
            detectionLatency: { measuredCount: 1, minMs: 0, maxMs: 0, p50Ms: 0 },
          },
          null,
          2
        ),
        'utf8'
      );

      const tok = createApprovalToken(planHash);
      const applyServer = createRouterSyncMcpServer({ configPath });
      const applyClient = new Client({ name: 'c96-apply-receipt-check', version: '1.0.0' });
      const [ct2, st2] = InMemoryTransport.createLinkedPair();
      await Promise.all([applyServer.connect(st2), applyClient.connect(ct2)]);
      try {
        const res = await applyClient.callTool({
          name: 'apply_plan',
          arguments: {
            planHash,
            targets: ['router:nine/coding-main'],
            approvalToken: tok.token,
          },
        });
        expect(Boolean(res.isError)).toBe(false);
      } finally {
        await applyClient.close();
        await applyServer.close();
      }

      const hist = readApplyHistory(stateDir);
      expect(hist.valid).toBe(true);
      expect(hist.receipts.length).toBeGreaterThanOrEqual(1);
      expect(hist.receipts[0]?.build).toBe('@routersync/mcp-server@1.3.0');
    } finally {
      resetTokenRegistry();
      for (const k of Object.keys(process.env)) {
        if (!(k in origEnv)) delete process.env[k];
      }
      Object.assign(process.env, origEnv);
      fs.rmSync(tmpSandbox, { recursive: true, force: true });
    }
  });

  it('T-V120-4: documents all 3 C96 §3.2 known limitations honestly in docs/RELEASE-NOTES-v1.2.0.md, CHANGELOG.md, and docs/RELEASE-CANDIDATE.md', () => {
    const releaseNotesPath = path.join(REPO_ROOT, 'docs', 'RELEASE-NOTES-v1.2.0.md');
    expect(fs.existsSync(releaseNotesPath)).toBe(true);
    const releaseNotes = fs.readFileSync(releaseNotesPath, 'utf8');
    expect(releaseNotes.trim().length).toBeGreaterThan(500);

    const changelog = readRel('CHANGELOG.md');
    const rcDoc = readRel('docs', 'RELEASE-CANDIDATE.md');

    expect(changelog).toContain('## [1.2.0]');
    expect(changelog).toContain('## [1.1.0]');
    expect(changelog).toContain('## [1.0.0]');
    expect(changelog).toContain('## [0.1.0]');

    expect(rcDoc).toContain('1.2.0-rc.1');
    expect(rcDoc).toContain('1.2.0');
    expect(rcDoc).toContain('git push origin v1.2.0');
    expect(rcDoc).toContain('docs/RELEASE-NOTES-v1.2.0.md');

    // Limitation 1: V2B static plan does not perform autonomous live pricing or account balance checks
    for (const token of [
      'planHash',
      'preComboSha256',
      'EOL-410',
      'NON-CHAT',
      'LOW-CTX',
      'PU',
      'PAID',
    ]) {
      expect(releaseNotes).toContain(token);
      expect(changelog).toContain(token);
    }
    expect(releaseNotes).toMatch(/does not query real-time provider billing|no autonomous live pricing/i);
    expect(changelog).toMatch(/no autonomous live pricing|does not query live provider billing/i);

    // Limitation 2: shrink-guard 10% cap + 3 queued catalog scanner limitations
    for (const token of [
      '10%',
      'shrink-guard',
      'SHRINK-GUARD-BLOCKED',
      '--max-shrink-ratio',
      'R5',
      'confirm-absent',
      '410',
      'pickDeterministicControlId',
      'nvidia/',
      'huggingface',
    ]) {
      expect(releaseNotes).toContain(token);
    }

    // Limitation 3: Same-OS-user local trust boundary (kills V120-M10)
    for (const token of [
      'consent-signing.key',
      'ApprovalToken',
      'allowedTargetPaths',
      'DIRECT_WRITE_DETECTED',
    ]) {
      expect(releaseNotes).toContain(token);
    }
    expect(releaseNotes).toMatch(/same[- ]OS[- ]user/i);
    expect(changelog).toMatch(/same[- ]OS[- ]user/i);
    expect(changelog).toContain('consent-signing.key');
    expect(changelog).toContain('DIRECT_WRITE_DETECTED');
  });

  it('T-V120-5: passes Doc-CLI sync, personal-path hygiene, K6.2 git safety, and zero-emoji checks across release documentation', async () => {
    const releaseNotesPath = path.join(REPO_ROOT, 'docs', 'RELEASE-NOTES-v1.2.0.md');
    expect(fs.existsSync(releaseNotesPath)).toBe(true);

    const releaseNotes = fs.readFileSync(releaseNotesPath, 'utf8');
    const rcDoc = readRel('docs', 'RELEASE-CANDIDATE.md');
    const changelog = readRel('CHANGELOG.md');

    const rnSync = verifyDocCliSync(releaseNotes);
    expect(rnSync.issues).toEqual([]);

    const rcSync = verifyDocCliSync(rcDoc);
    expect(rcSync.issues).toEqual([]);

    const guard = await loadPersonalPathGuard();
    const patterns = [
      ...guard.buildPatterns({ root: REPO_ROOT }),
      ...guard.loadPrivatePatterns(REPO_ROOT),
    ];

    const targetRelFiles = [
      'docs/RELEASE-NOTES-v1.2.0.md',
      'docs/RELEASE-CANDIDATE.md',
      'CHANGELOG.md',
      'README.md',
      'SECURITY.md',
      'SKILL.md',
    ];

    const forbiddenGitStrings = [
      ['push origin', 'master'].join(' '),
      ['--', 'tags'].join(''),
      ['git push', '--all'].join(' '),
    ];
    const emojiRe = /\p{Extended_Pictographic}/u;

    for (const rel of targetRelFiles) {
      const abs = path.join(REPO_ROOT, rel);
      expect(guard.scanFile(abs, patterns), `Personal path violation in ${rel}`).toEqual([]);

      const text = fs.readFileSync(abs, 'utf8');
      for (const bad of forbiddenGitStrings) {
        expect(text, `Forbidden K6.2 git string '${bad}' found in ${rel}`).not.toContain(bad);
      }
    }

    for (const [label, text] of [
      ['docs/RELEASE-NOTES-v1.2.0.md', releaseNotes],
      ['docs/RELEASE-CANDIDATE.md', rcDoc],
      ['CHANGELOG.md', changelog],
    ] as const) {
      expect(emojiRe.test(text), `Unexpected Unicode emoji in ${label}`).toBe(false);
    }
  });

  it('T-V120-6: configures ci.yml single pull_request trigger for stacked release PRs without duplicate push runs while passing validate-workflows.mjs', () => {
    const ciYml = readRel('.github', 'workflows', 'ci.yml');
    expect(ciYml).toMatch(/pull_request:\s*\r?\n\s*branches:\s*\[main,\s*master,\s*'feat\/\*\*'\s*\]/);
    expect(ciYml).toMatch(/push:\s*\r?\n\s*branches:\s*\[main,\s*master\]/);
    expect(ciYml).not.toContain('chore/release-**');

    const res = spawnSync(
      process.execPath,
      [path.join(REPO_ROOT, 'tools', 'ci', 'validate-workflows.mjs')],
      {
        cwd: REPO_ROOT,
        encoding: 'utf8',
        windowsHide: true,
      }
    );
    expect(res.status, `validate-workflows failed: ${res.stdout}\n${res.stderr}`).toBe(0);
  });

  it('T-V120-7: exempts standard POSIX CI runner username ("runner") in validate-workflows.mjs while still rejecting real personal usernames', () => {
    const validateScriptUrl = pathToFileURL(
      path.join(REPO_ROOT, 'tools', 'ci', 'validate-workflows.mjs')
    ).href;
    const inlineHarness = [
      "import os from 'node:os';",
      'const origUserInfo = os.userInfo.bind(os);',
      'os.userInfo = () => ({ ...origUserInfo(), username: process.env.MOCK_OS_USERNAME ?? origUserInfo().username });',
      'if (process.env.TARGET_WORKFLOW_DIR) {',
      "  process.argv = [process.argv[0], 'validate-workflows.mjs', process.env.TARGET_WORKFLOW_DIR];",
      '} else {',
      "  process.argv = [process.argv[0], 'validate-workflows.mjs'];",
      '}',
      `await import(${JSON.stringify(validateScriptUrl)});`,
    ].join('\n');

    // 1. Simulated POSIX GitHub Actions runner (`os.userInfo().username === 'runner'`) against real `.github/workflows`
    const runnerRes = spawnSync(process.execPath, ['--input-type=module', '-e', inlineHarness], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      windowsHide: true,
      env: {
        ...process.env,
        USERPROFILE: path.join(os.tmpdir(), 'rs-mock-ci-home'),
        MOCK_OS_USERNAME: 'runner',
      },
    });
    expect(
      runnerRes.status,
      `Expected validate-workflows.mjs to pass under POSIX username 'runner', got: ${runnerRes.stdout}\n${runnerRes.stderr}`
    ).toBe(0);
    expect(runnerRes.stdout).toContain('OK: 2 workflow files validated');

    // 2. Non-exempt personal OS username MUST still be rejected (`exitCode = 1`)
    const tmpWfDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rs-c96-wf-personal-'));
    try {
      fs.writeFileSync(
        path.join(tmpWfDir, 'ci.yml'),
        [
          'name: ci',
          'on: push',
          'jobs:',
          '  verify:',
          '    runs-on: ubuntu-latest',
          '    timeout-minutes: 10',
          '    steps:',
          '      - uses: actions/checkout@v7.0.1',
          '      - run: echo personal_dev_acct_leak',
          '',
        ].join('\n'),
        'utf8'
      );

      const personalRes = spawnSync(
        process.execPath,
        ['--input-type=module', '-e', inlineHarness],
        {
          cwd: REPO_ROOT,
          encoding: 'utf8',
          windowsHide: true,
          env: {
            ...process.env,
            MOCK_OS_USERNAME: 'personal_dev_acct_leak',
            TARGET_WORKFLOW_DIR: tmpWfDir,
          },
        }
      );
      expect(personalRes.status).toBe(1);
      expect(`${personalRes.stdout}\n${personalRes.stderr}`).toContain(
        'contains a personal path or the machine user name'
      );
    } finally {
      fs.rmSync(tmpWfDir, { recursive: true, force: true });
    }
  });
});
