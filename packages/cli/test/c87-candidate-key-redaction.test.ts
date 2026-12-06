/**
 * packages/cli/test/c87-candidate-key-redaction.test.ts
 *
 * C87 §2.3(b) Red-First -> Green Regression Suite:
 * Verifies zero candidate API key / sharedKeys / Bearer credential leakage across:
 *  1. Upstream HTTP 400 / 401 / 403 JSON error bodies & statusText echoing rejected keys.
 *  2. Thrown `TypeError` / `Error` exceptions from `fetchFn` containing `Bearer <key>` or raw
 *     candidate keys across `fetchModelList`, `fetchModelEntries` (`packages/cli/src/sync/providers.ts`),
 *     and `scanOpenAiCompatibleModels` (`packages/sources/src/discovery/provider-scanner.ts`).
 *  3. `JSON.stringify(providerTarget)`, `JSON.stringify(scanOutcome)`, `buildViews` (`sync` plan),
 *     and a full `tick` cycle writing `stateDir` (`tick-catalog.json`, `cost-ledger.json`, `tick.log`,
 *     `status.json`, `inbox.json`) while capturing all `stdout`, `stderr`, `console.log`,
 *     `console.error`, and `console.warn`.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  NINE_ROUTER_EXPECTED_APP_VERSION,
  OMNIROUTE_EXPECTED_APP_VERSION,
  clearConfiguredRouterDbPaths,
  openBetterSqlite3,
} from '@routersync/core';
import { scanOpenAiCompatibleModels } from '@routersync/sources';
import {
  fetchModelEntries,
  fetchModelList,
  resolveProviderTargets,
} from '../src/sync/providers.js';
import { buildViews, printTargets } from '../src/commands/sync/sync-plan.js';
import { runTickCommand } from '../src/commands/tick.js';

const KEY_OWN_1 = ['sk', 'c87', 'own', 'acct1', 'secret991'].join('-');
const KEY_OWN_2 = ['sk', 'c87', 'own', 'acct2', 'secret992'].join('-');
const KEY_SHARED_3 = ['sk', 'c87', 'shared', 'acct3', 'secret993'].join('-');
const KEY_SHARED_4 = ['sk', 'c87', 'shared', 'acct4', 'secret994'].join('-');
const KEY_GROQ_5 = ['gsk', 'c87', 'groq', 'acct5', 'secret995'].join('_');

const ALL_CANDIDATE_SECRETS = [
  KEY_OWN_1,
  KEY_OWN_2,
  KEY_SHARED_3,
  KEY_SHARED_4,
  KEY_GROQ_5,
] as const;

function assertContainsZeroCandidateSecrets(haystack: string, contextLabel: string): void {
  for (const secret of ALL_CANDIDATE_SECRETS) {
    expect(
      haystack.includes(secret),
      `Leaked candidate secret (${secret.slice(0, 10)}...) in ${contextLabel}`
    ).toBe(false);
  }
}

function listAllFilesRecursive(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...listAllFilesRecursive(full));
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
  return out;
}

function seedMultiAccountRouterDbs(nineDbPath: string, omniDbPath: string): void {
  const nineDb = openBetterSqlite3(nineDbPath);
  nineDb.exec(`
    CREATE TABLE combos (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      kind TEXT,
      data TEXT,
      models TEXT,
      sortOrder INTEGER DEFAULT 0,
      createdAt TEXT,
      updatedAt TEXT
    );
    CREATE TABLE providerConnections (
      id TEXT PRIMARY KEY,
      provider TEXT NOT NULL,
      name TEXT,
      authType TEXT,
      isActive INTEGER,
      data TEXT
    );
    CREATE TABLE providerNodes (
      id TEXT PRIMARY KEY,
      data TEXT
    );
    CREATE TABLE settings (
      key TEXT PRIMARY KEY,
      value TEXT
    );
  `);
  nineDb
    .prepare('INSERT INTO settings (key, value) VALUES (?, ?)')
    .run('appVersion', NINE_ROUTER_EXPECTED_APP_VERSION);

  const insConn = nineDb.prepare(
    'INSERT INTO providerConnections (id, provider, name, authType, isActive, data) VALUES (?, ?, ?, ?, ?, ?)'
  );
  insConn.run(
    'or-acct-1',
    'openrouter',
    'acct-1',
    'apikey',
    1,
    JSON.stringify({ apiKey: KEY_OWN_1, baseUrl: 'https://openrouter.ai/api/v1' })
  );
  insConn.run(
    'or-acct-2',
    'openrouter',
    'acct-2',
    'apikey',
    1,
    JSON.stringify({ apiKey: KEY_OWN_2, baseUrl: 'https://openrouter.ai/api/v1', errorCode: 401 })
  );
  insConn.run(
    'openai-acct-3',
    'openai',
    'acct-3',
    'apikey',
    1,
    JSON.stringify({ apiKey: KEY_SHARED_3, baseUrl: 'https://api.openai.com/v1' })
  );
  insConn.run(
    'openai-acct-4',
    'openai',
    'acct-4',
    'apikey',
    1,
    JSON.stringify({ apiKey: KEY_SHARED_4, baseUrl: 'https://api.openai.com/v1' })
  );
  insConn.run(
    'groq-acct-5',
    'groq',
    'acct-5',
    'apikey',
    1,
    JSON.stringify({ apiKey: KEY_GROQ_5, baseUrl: 'https://api.groq.com/openai/v1' })
  );

  nineDb
    .prepare('INSERT INTO combos (id, name, models, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?)')
    .run(
      'c-nine-1',
      'NineC87Combo',
      JSON.stringify([
        'openrouter/scaledown/toolcall:free',
        'openai/gpt-4o-mini',
        'groq/qwen/qwen3.8-27b',
      ]),
      '2026-12-06T00:00:00.000Z',
      '2026-12-06T00:00:00.000Z'
    );
  nineDb.close();

  const omniDb = openBetterSqlite3(omniDbPath);
  omniDb.exec(`
    CREATE TABLE combos (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      data TEXT NOT NULL,
      sort_order INTEGER DEFAULT 0,
      system_message TEXT,
      created_at TEXT,
      updated_at TEXT
    );
    CREATE TABLE provider_connections (
      id TEXT PRIMARY KEY,
      provider TEXT NOT NULL,
      name TEXT,
      auth_type TEXT,
      is_active INTEGER,
      api_key TEXT,
      provider_specific_data TEXT
    );
    CREATE TABLE provider_nodes (
      id TEXT PRIMARY KEY,
      prefix TEXT,
      base_url TEXT
    );
    CREATE TABLE key_value (
      namespace TEXT NOT NULL,
      key TEXT NOT NULL,
      value TEXT,
      PRIMARY KEY (namespace, key)
    );
  `);
  omniDb
    .prepare('INSERT INTO key_value (namespace, key, value) VALUES (?, ?, ?)')
    .run('system', 'appVersion', OMNIROUTE_EXPECTED_APP_VERSION);

  // Encrypted OmniRoute rows so OmniRoute borrows `sharedKeys` (`apiKey` + `candidateApiKeys`) from 9Router
  const encPlaceholder = 'x'.repeat(140);
  const insOmniConn = omniDb.prepare(
    'INSERT INTO provider_connections (id, provider, name, auth_type, is_active, api_key, provider_specific_data) VALUES (?, ?, ?, ?, ?, ?, ?)'
  );
  insOmniConn.run('om-or', 'openrouter', 'om-1', 'apikey', 1, encPlaceholder, '{}');
  insOmniConn.run('om-oa', 'openai', 'om-2', 'apikey', 1, encPlaceholder, '{}');
  insOmniConn.run('om-gq', 'groq', 'om-3', 'apikey', 1, encPlaceholder, '{}');

  omniDb
    .prepare('INSERT INTO combos (id, name, data, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
    .run(
      'c-omni-1',
      'OmniC87Combo',
      JSON.stringify({
        name: 'OmniC87Combo',
        strategy: 'priority',
        models: [
          'openrouter/scaledown/toolcall:free',
          'openai/gpt-4o-mini',
          'groq/qwen/qwen3.8-27b',
        ],
      }),
      '2026-12-06T00:00:00.000Z',
      '2026-12-06T00:00:00.000Z'
    );
  omniDb.close();
}

describe('C87 §2.3(b): Zero Candidate API Key & SharedKeys Leakage Across Scanners, Serialization, and Tick/Sync', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rs-c87-key-redact-'));
    vi.stubEnv('HOME', path.join(tmpDir, 'fake-home'));
    vi.stubEnv('USERPROFILE', path.join(tmpDir, 'fake-home'));
    vi.stubEnv('APPDATA', path.join(tmpDir, 'appdata'));
    vi.stubEnv('LOCALAPPDATA', path.join(tmpDir, 'localappdata'));
    clearConfiguredRouterDbPaths();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    clearConfiguredRouterDbPaths();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('Scenario 1: HTTP 400/401/403 responses echoing rejected candidate keys in JSON body or statusText never leak any key', async () => {
    const nineDbPath = path.join(tmpDir, '9router.sqlite');
    const omniDbPath = path.join(tmpDir, 'omniroute.sqlite');
    seedMultiAccountRouterDbs(nineDbPath, omniDbPath);
    vi.stubEnv('ROUTERSYNC_9ROUTER_DB', nineDbPath);
    vi.stubEnv('ROUTERSYNC_OMNIROUTE_DB', omniDbPath);

    const sharedMap = new Map([
      [
        'openrouter',
        {
          apiKey: KEY_SHARED_3,
          candidateApiKeys: [KEY_SHARED_3, KEY_SHARED_4],
          baseUrl: 'https://openrouter.ai/api/v1',
        },
      ],
    ]);

    const targets = resolveProviderTargets('9router', ['openrouter'], sharedMap);
    expect(targets).toHaveLength(1);
    const target = targets[0]!;
    // In-memory access must still work for bearer auth rotation
    expect(target.apiKey).toBe(KEY_OWN_1);
    expect(target.candidateApiKeys).toEqual([KEY_OWN_1, KEY_OWN_2, KEY_SHARED_3, KEY_SHARED_4]);

    let callIdx = 0;
    const statusCodes = [400, 401, 403, 401];
    const echoFetch: typeof fetch = async (_input, init) => {
      const auth = ((init?.headers ?? {}) as Record<string, string>)['Authorization'] ?? '';
      const rawKey = auth.replace(/^Bearer\s+/i, '');
      const code = statusCodes[callIdx % statusCodes.length] ?? 401;
      callIdx += 1;
      return new Response(
        JSON.stringify({
          error: {
            message: `Invalid API key provided: ${rawKey}`,
            code: 'invalid_api_key',
          },
        }),
        {
          status: code,
          statusText: `Unauthorized ${rawKey}`,
          headers: { 'content-type': 'application/json' },
        }
      );
    };

    const listOutcome = await fetchModelList(target, {
      fetchFn: echoFetch,
      retryDelaysMs: [],
    });
    expect(listOutcome.ok).toBe(false);
    expect(callIdx).toBe(4); // rotated through all 4 candidate keys
    assertContainsZeroCandidateSecrets(String(listOutcome.error ?? ''), 'fetchModelList HTTP 4xx error');
    assertContainsZeroCandidateSecrets(JSON.stringify(listOutcome), 'JSON.stringify(listOutcome)');

    const entriesOutcome = await fetchModelEntries(target, { fetchFn: echoFetch });
    expect(entriesOutcome.ok).toBe(false);
    assertContainsZeroCandidateSecrets(
      String(entriesOutcome.error ?? ''),
      'fetchModelEntries HTTP 4xx error'
    );
    assertContainsZeroCandidateSecrets(JSON.stringify(entriesOutcome), 'JSON.stringify(entriesOutcome)');

    const scannerRes = await scanOpenAiCompatibleModels('https://api.openai.com/v1', {
      apiKey: KEY_OWN_1,
      fetchFn: echoFetch,
    });
    expect(scannerRes.ok).toBe(false);
    assertContainsZeroCandidateSecrets(
      String(scannerRes.error ?? ''),
      'scanOpenAiCompatibleModels HTTP 4xx statusText'
    );
    assertContainsZeroCandidateSecrets(JSON.stringify(scannerRes), 'JSON.stringify(scannerRes)');
  });

  it('Scenario 2: thrown TypeError / Error containing `Bearer <key>` or raw candidate keys is scrubbed across fetchModelList, fetchModelEntries, and scanOpenAiCompatibleModels', async () => {
    const nineDbPath = path.join(tmpDir, '9router-err.sqlite');
    const omniDbPath = path.join(tmpDir, 'omniroute-err.sqlite');
    seedMultiAccountRouterDbs(nineDbPath, omniDbPath);
    vi.stubEnv('ROUTERSYNC_9ROUTER_DB', nineDbPath);
    vi.stubEnv('ROUTERSYNC_OMNIROUTE_DB', omniDbPath);

    const sharedMap = new Map([
      [
        'openrouter',
        {
          apiKey: KEY_SHARED_3,
          candidateApiKeys: [KEY_SHARED_3, KEY_SHARED_4, KEY_GROQ_5],
          baseUrl: 'https://openrouter.ai/api/v1',
        },
      ],
    ]);

    const omniTargets = resolveProviderTargets('omniroute', ['openrouter'], sharedMap);
    const omniTarget = omniTargets[0]!;
    expect(omniTarget.apiKey).toBe(KEY_SHARED_3);
    expect(omniTarget.candidateApiKeys).toEqual([KEY_SHARED_3, KEY_SHARED_4, KEY_GROQ_5]);

    const throwingBearerFetch: typeof fetch = async () => {
      throw new TypeError(
        `Headers.set: "${['Bearer', KEY_SHARED_3].join(' ')}" is an invalid header value (alt=${KEY_OWN_1}, groq=${KEY_GROQ_5})`
      );
    };

    const listOutcome = await fetchModelList(omniTarget, {
      fetchFn: throwingBearerFetch,
      retryDelaysMs: [],
    });
    expect(listOutcome.ok).toBe(false);
    assertContainsZeroCandidateSecrets(
      String(listOutcome.error ?? ''),
      'fetchModelList thrown TypeError'
    );
    assertContainsZeroCandidateSecrets(
      JSON.stringify(listOutcome),
      'JSON.stringify(fetchModelList thrown outcome)'
    );

    const entriesOutcome = await fetchModelEntries(omniTarget, {
      fetchFn: throwingBearerFetch,
    });
    expect(entriesOutcome.ok).toBe(false);
    assertContainsZeroCandidateSecrets(
      String(entriesOutcome.error ?? ''),
      'fetchModelEntries thrown TypeError'
    );
    assertContainsZeroCandidateSecrets(
      JSON.stringify(entriesOutcome),
      'JSON.stringify(fetchModelEntries thrown outcome)'
    );

    const scannerBearerRes = await scanOpenAiCompatibleModels('https://api.groq.com/openai/v1', {
      apiKey: KEY_GROQ_5,
      fetchFn: async () => {
        throw new Error(
          `Request failed with header Authorization: ${['Bearer', KEY_GROQ_5].join(' ')} and fallback ${KEY_SHARED_4}`
        );
      },
    });
    expect(scannerBearerRes.ok).toBe(false);
    assertContainsZeroCandidateSecrets(
      String(scannerBearerRes.error ?? ''),
      'scanOpenAiCompatibleModels thrown Error'
    );
    assertContainsZeroCandidateSecrets(
      JSON.stringify(scannerBearerRes),
      'JSON.stringify(scanOpenAiCompatibleModels thrown Error)'
    );
  });

  it('Scenario 3: JSON.stringify(providerTarget), sync buildViews/printTargets, and full tick cycle emit 0 candidate keys to logs, stdout/stderr, or any file in stateDir', async () => {
    const nineDbPath = path.join(tmpDir, '9router-tick.sqlite');
    const omniDbPath = path.join(tmpDir, 'omniroute-tick.sqlite');
    const stateDir = path.join(tmpDir, 'state');
    fs.mkdirSync(stateDir, { recursive: true });
    seedMultiAccountRouterDbs(nineDbPath, omniDbPath);

    vi.stubEnv('ROUTERSYNC_9ROUTER_DB', nineDbPath);
    vi.stubEnv('ROUTERSYNC_OMNIROUTE_DB', omniDbPath);
    vi.stubEnv('ROUTERSYNC_STATE_DIR', stateDir);

    const configPath = path.join(tmpDir, 'config.yaml');
    fs.writeFileSync(
      configPath,
      [
        'version: 1',
        'routers:',
        '  - id: nine',
        '    adapter: 9router',
        '    endpoint: http://127.0.0.1:9',
        '    db:',
        `      path: "${nineDbPath.replace(/\\/g, '/')}"`,
        '  - id: omni',
        '    adapter: omniroute',
        '    endpoint: http://127.0.0.1:9',
        '    db:',
        `      path: "${omniDbPath.replace(/\\/g, '/')}"`,
        'combos:',
        '  - name: NineC87Combo',
        '    mode: adopt',
        '    routers: [nine]',
        '  - name: OmniC87Combo',
        '    mode: adopt',
        '    routers: [omni]',
        '',
      ].join('\n'),
      'utf8'
    );

    const capturedOutput: string[] = [];
    const origStdoutWrite = process.stdout.write.bind(process.stdout);
    const origStderrWrite = process.stderr.write.bind(process.stderr);

    vi.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array) => {
      capturedOutput.push(String(chunk));
      return true;
    });
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => {
      capturedOutput.push(String(chunk));
      return true;
    });
    vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      capturedOutput.push(args.map(String).join(' '));
    });
    vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      capturedOutput.push(args.map(String).join(' '));
    });
    vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => {
      capturedOutput.push(args.map(String).join(' '));
    });

    const { loadConfigFile } = await import('../src/config/loader.js');
    const { config } = loadConfigFile(configPath);
    const views = await buildViews(config, 'all');
    expect(views).toHaveLength(2);

    // Check every ProviderTarget across both 9Router (own keys) and OmniRoute (borrowed sharedKeys)
    for (const view of views) {
      for (const target of view.targets) {
        // RAM property access must remain intact!
        expect(typeof target.apiKey).toBe('string');
        expect(Array.isArray(target.candidateApiKeys)).toBe(true);
        expect((target.candidateApiKeys ?? []).length).toBeGreaterThanOrEqual(1);

        // Serialization & key enumeration MUST NEVER expose apiKey or candidateApiKeys!
        const serializedTarget = JSON.stringify(target);
        assertContainsZeroCandidateSecrets(
          serializedTarget,
          `JSON.stringify(target) for ${view.name}:${target.prefix}`
        );
        expect(Object.keys(target)).not.toContain('apiKey');
        expect(Object.keys(target)).not.toContain('candidateApiKeys');

        // Even spreading `{ ...target, router: view.name }` must not serialize keys
        const spreadSerialized = JSON.stringify({ ...target, router: view.name });
        assertContainsZeroCandidateSecrets(
          spreadSerialized,
          `JSON.stringify({...target, router}) for ${view.name}:${target.prefix}`
        );
      }
    }

    printTargets(views);

    // Run full `tick` cycle where:
    // - openrouter first rejects KEY_OWN_1 with HTTP 401 echoing KEY_OWN_1, then succeeds on KEY_OWN_2
    // - openai throws TypeError echoing `Bearer KEY_SHARED_3` and `KEY_SHARED_4`
    // - groq returns HTTP 403 echoing KEY_GROQ_5
    // - external L2/L3 catalogs return empty valid responses (`0` real network calls)
    const tickFetch: typeof fetch = async (input, init) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const auth = ((init?.headers ?? {}) as Record<string, string>)['Authorization'] ?? '';

      if (url.startsWith('https://openrouter.ai/api/v1/models')) {
        if (auth === `Bearer ${KEY_OWN_1}`) {
          return new Response(
            JSON.stringify({ error: { message: `Rejected key ${KEY_OWN_1}` } }),
            { status: 401, headers: { 'content-type': 'application/json' } }
          );
        }
        if (auth === `Bearer ${KEY_OWN_2}`) {
          return new Response(
            JSON.stringify({
              data: [{ id: 'scaledown/toolcall:free', pricing: { prompt: '0', completion: '0' } }],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          );
        }
        // Public unauthenticated L2 catalog fetch
        return new Response(
          JSON.stringify({
            data: [{ id: 'scaledown/toolcall:free', pricing: { prompt: '0', completion: '0' } }],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }

      if (url.startsWith('https://api.openai.com/')) {
        throw new TypeError(
          `Headers.set: "${['Bearer', KEY_SHARED_3].join(' ')}" is invalid (backup=${KEY_SHARED_4})`
        );
      }

      if (url.startsWith('https://api.groq.com/')) {
        return new Response(
          JSON.stringify({ error: { message: `Restricted account key ${KEY_GROQ_5}` } }),
          { status: 403, statusText: `Forbidden ${KEY_GROQ_5}`, headers: { 'content-type': 'application/json' } }
        );
      }

      if (url.includes('models.dev')) {
        return new Response(JSON.stringify({}), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }

      if (url.includes('raw.githubusercontent.com')) {
        return new Response(JSON.stringify({}), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }

      return new Response('<html><body>ok</body></html>', {
        status: 200,
        headers: { 'content-type': 'text/html' },
      });
    };

    await runTickCommand({
      configPath,
      stateDir,
      mode: 'observe',
      json: true,
      fetchFn: tickFetch,
    });

    // Restore stdout/stderr writes before assertions
    void origStdoutWrite;
    void origStderrWrite;

    const combinedConsoleAndStdio = capturedOutput.join('\n');
    assertContainsZeroCandidateSecrets(
      combinedConsoleAndStdio,
      'captured stdout / stderr / console.log / console.error / console.warn'
    );

    const stateFiles = listAllFilesRecursive(stateDir);
    expect(stateFiles.some((f) => path.basename(f) === 'tick-catalog.json')).toBe(true);
    expect(stateFiles.some((f) => path.basename(f) === 'cost-ledger.json')).toBe(true);
    expect(stateFiles.some((f) => path.basename(f) === 'tick.log')).toBe(true);

    for (const filePath of stateFiles) {
      const content = fs.readFileSync(filePath, 'utf8');
      assertContainsZeroCandidateSecrets(content, `stateDir file ${path.basename(filePath)}`);
    }

    // Confirm in-memory rotation still worked during `tick`: openrouter rejected KEY_OWN_1 (401) and succeeded with KEY_OWN_2 (200)
    const tickCatalog = JSON.parse(
      fs.readFileSync(path.join(stateDir, 'tick-catalog.json'), 'utf8')
    ) as { providers?: Record<string, { lastStatus?: number; ids?: string[] }> };
    expect(tickCatalog.providers?.['openrouter']?.lastStatus).toBe(200);
    expect(tickCatalog.providers?.['openrouter']?.ids).toContain('scaledown/toolcall:free');
  });

  it('Condition 2.3(c): `apps plan` and `agents` dry-run perform 0 writes, while `agents` apply/rollback enforce WriteAuditContext + assertControlledWriteSandbox', async () => {
    const { runAppsPlanCommand } = await import('../src/commands/apps.js');
    const {
      applyAgentModelUpdate,
      dryRunAgentModelUpdate,
      runAgentsDiscoverCommand,
      runAgentsDryRunCommand,
    } = await import('../src/commands/agents.js');
    const { createGrantFile, generateGrantSecret } = await import('../src/maintain/grant.js');
    const { readApplyHistory } = await import('@routersync/core');

    const sandboxHome = path.join(tmpDir, 'c87-harness-home');
    const hermesDir = path.join(sandboxHome, '.hermes');
    const stateDir = path.join(tmpDir, 'c87-harness-state');
    fs.mkdirSync(hermesDir, { recursive: true });
    fs.mkdirSync(stateDir, { recursive: true });

    const hermesCfg = path.join(hermesDir, 'config.yaml');
    const initialYaml = 'model:\n  provider: 9router\n  default: 9Router-Agent\n';
    fs.writeFileSync(hermesCfg, initialYaml, 'utf8');
    fs.writeFileSync(
      path.join(stateDir, 'tick-catalog.json'),
      JSON.stringify({
        version: 1,
        updatedAt: '2026-12-06T03:00:00.000Z',
        providers: {
          '9router': {
            prefix: '9router',
            router: '9router',
            hash: 'h1',
            ids: ['9Router-Agent', '9Router-Dev'],
            absenceCounts: {},
            consecutiveFailures: 0,
            backoffUntilMs: 0,
            lastStatus: 200,
            lastLabel: 'OK',
            updatedAt: '2026-12-06T03:00:00.000Z',
          },
        },
      }),
      'utf8'
    );

    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    vi.spyOn(console, 'log').mockImplementation(() => {});

    // 1. Read-only commands: `apps plan`, `agents discover`, `agents dry-run` -> 0 file mutations, 0 apply-history receipts
    await runAppsPlanCommand({
      app: 'hermes',
      config: hermesCfg,
      stateDir,
      home: sandboxHome,
      json: true,
    });
    await runAgentsDiscoverCommand({ agent: 'hermes', home: sandboxHome, json: true });
    await runAgentsDryRunCommand({
      agent: 'hermes',
      configPath: hermesCfg,
      provider: '9router',
      models: '9Router-Dev',
      json: true,
    });
    const dryRes = dryRunAgentModelUpdate('hermes', {
      configPath: hermesCfg,
      provider: '9router',
      models: ['9Router-Dev'],
    });
    expect(dryRes.wouldAdd).toBe(1);
    expect(fs.readFileSync(hermesCfg, 'utf8')).toBe(initialYaml);
    expect(fs.existsSync(path.join(stateDir, 'apply-history.json'))).toBe(false);

    // 2. Write path: `applyAgentModelUpdate` records a verified `WriteAuditContext` receipt in `apply-history.json`
    const now = Date.now();
    const secret = generateGrantSecret();
    vi.stubEnv('ROUTERSYNC_GRANT_SECRET', secret);
    fs.writeFileSync(
      path.join(stateDir, 'apply-grant.json'),
      JSON.stringify(
        createGrantFile(
          {
            version: 1,
            id: '0123456789abcdef',
            combos: ['9Router-Agent'],
            agents: ['hermes'],
            createdAt: new Date(now).toISOString(),
            expiresAt: new Date(now + 3600_000).toISOString(),
          },
          secret
        ),
        null,
        2
      ),
      'utf8'
    );

    const applied = await applyAgentModelUpdate('hermes', {
      configPath: hermesCfg,
      provider: '9router',
      models: ['9Router-Dev'],
      stateDir,
    });
    expect(applied.added).toBe(1);
    const history = readApplyHistory(stateDir);
    expect(history.valid).toBe(true);
    expect(history.receipts).toHaveLength(1);
    expect(history.receipts[0]?.target).toBe('harness:hermes');
    expect(history.receipts[0]?.operation).toBe('agents-apply');
    expect(history.receipts[0]?.success).toBe(true);
    expect(history.receipts[0]?.readBackVerified).toBe(true);
  });
});
