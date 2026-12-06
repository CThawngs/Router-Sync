/**
 * packages/cli/test/c86-free-only-agents-and-realtime-tracking.test.ts
 *
 * C86 Wave 2 — Red-First Regression & Contract Suite:
 *  1. P0: Strict $0 free-only guard in `apps plan` / `HarnessWriteAdapter` / `agents`
 *     (blocks paid OpenRouter models `qwen/qwen4-35b-a3b` & `tngtech/deepseek-r1t2-chimera`,
 *     hidden zero-price `stealth/tinsel-alpha`, and L2-known paid models, while preserving
 *     verified `*:free`, `openrouter/free`, and router combo references).
 *  2. P1: Groq `GET /openai/v1/models` HTTP 400 recovery across multi-account router DB rows
 *     (healthy key preferred & automatic zero-token key rotation on HTTP 400/401/403
 *     `organization_restricted`, plus clean URL normalization without query parameters)
 *     so decommissioned `llama-3.3-70b-versatile` & `meta-llama/llama-4-scout-17b-16e-instruct`
 *     are detected in real time.
 *  3. P1: OpenCode (`oc`/`ocz`/`opencode`) L2 `models.dev` free & deprecated detection
 *     (0 tokens, read-only, fail-closed when L2 data is absent).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  NINE_ROUTER_EXPECTED_APP_VERSION,
  canonicalProviderId,
  clearConfiguredRouterDbPaths,
  equivalentProviderKeys,
  openBetterSqlite3,
} from '@routersync/core';
import { scanOpenAiCompatibleModels } from '@routersync/sources';
import { getHarnessWriteAdapter } from '../src/apps/write-adapter.js';
import { dryRunAgentModelUpdate } from '../src/commands/agents.js';
import { runAppsPlanCommand } from '../src/commands/apps.js';
import { EXTERNAL_ALIAS, matchedExternalRecord } from '../src/commands/dead-models.js';
import {
  fetchModelEntries,
  fetchModelList,
  resolveProviderTargets,
} from '../src/sync/providers.js';
import { runTickCommand } from '../src/commands/tick.js';
import { runVerifyPhase } from '../src/verify/verifier.js';

const FAKE_OR_KEY = ['sk', 'or', 'syntheticTestKeyAlpha001'].join('-');
const FAKE_GEMINI_KEY = ['AIza', 'SyntheticGeminiKeyPlaceholder01'].join('-');
const FAKE_GROQ_HEALTHY_KEY = ['gsk', 'healthyGroqKey001'].join('_');
const FAKE_GROQ_RESTRICTED_KEY_A = ['gsk', 'restrictedGroqKeyA'].join('_');
const FAKE_GROQ_RESTRICTED_KEY_B = ['gsk', 'restrictedGroqKeyB'].join('_');

describe('C86 Wave 2: Free-Only AI Agent Guardrails & Zero-Token Real-Time Tracking', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rs-c86-free-rt-'));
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

  describe('1. P0 — Block paid models in `apps plan` / `write-adapter` / `agents`', () => {
    it('excludes paid & hidden-zero OpenRouter models (`qwen/qwen4-35b-a3b`, `tngtech/deepseek-r1t2-chimera`, `stealth/tinsel-alpha`) and L2-paid models in `apps plan --app dsh` and `--app openmausbot`, while keeping verified `*:free`, `openrouter/free`, and router combo refs', async () => {
      const stateDir = path.join(tmpDir, 'state');
      const sandboxHome = path.join(tmpDir, 'home');
      fs.mkdirSync(stateDir, { recursive: true });
      fs.mkdirSync(sandboxHome, { recursive: true });

      // Write tick-catalog.json containing paid + hidden-zero + verified :free OpenRouter models + L2-paid Gemini model
      const nowIso = '2026-12-06T02:30:00.000Z';
      fs.writeFileSync(
        path.join(stateDir, 'tick-catalog.json'),
        JSON.stringify(
          {
            version: 1,
            updatedAt: nowIso,
            providers: {
              openrouter: {
                prefix: 'openrouter',
                router: '9router',
                hash: 'or-hash-c86',
                ids: [
                  'qwen/qwen4-35b-a3b',
                  'tngtech/deepseek-r1t2-chimera',
                  'stealth/tinsel-alpha',
                  '~recursive/flint-latest:free',
                  'scaledown/toolcall:free',
                  'openrouter/free',
                ],
                absenceCounts: {},
                consecutiveFailures: 0,
                backoffUntilMs: 0,
                lastStatus: 200,
                lastLabel: 'OK',
                updatedAt: nowIso,
              },
              gemini: {
                prefix: 'gemini',
                router: '9router',
                hash: 'gem-hash-c86',
                ids: ['gemini-4-argon', 'gemini-3.8-flash'],
                absenceCounts: {},
                consecutiveFailures: 0,
                backoffUntilMs: 0,
                lastStatus: 200,
                lastLabel: 'OK',
                updatedAt: nowIso,
              },
              '9router': {
                prefix: '9router',
                router: '9router',
                hash: 'r9-hash-c86',
                ids: ['9Router-Agent', '9Router-Dev'],
                absenceCounts: {},
                consecutiveFailures: 0,
                backoffUntilMs: 0,
                lastStatus: 200,
                lastLabel: 'OK',
                updatedAt: nowIso,
              },
            },
          },
          null,
          2
        ),
        'utf8'
      );

      // Write l2-cache.json confirming paid prices on qwen4-35b-a3b, deepseek-r1t2-chimera, and gemini-4-argon
      fs.writeFileSync(
        path.join(stateDir, 'l2-cache.json'),
        JSON.stringify(
          {
            version: 1,
            updatedAt: nowIso,
            models: {
              'qwen/qwen4-35b-a3b': {
                id: 'qwen/qwen4-35b-a3b',
                price: 0.42,
                isZeroPriceHidden: false,
                source: 'openrouter',
                rawPricing: { prompt: '0.00000006', completion: '0.00000036' },
              },
              'tngtech/deepseek-r1t2-chimera': {
                id: 'tngtech/deepseek-r1t2-chimera',
                price: 3.625,
                isZeroPriceHidden: false,
                source: 'openrouter',
                rawPricing: { prompt: '0.000001', completion: '0.000002625' },
              },
              'stealth/tinsel-alpha': {
                id: 'stealth/tinsel-alpha',
                price: 0,
                isZeroPriceHidden: true,
                source: 'openrouter',
                rawPricing: { prompt: '0', completion: '0' },
              },
              '~recursive/flint-latest:free': {
                id: '~recursive/flint-latest:free',
                price: 0,
                isZeroPriceHidden: false,
                source: 'openrouter',
                rawPricing: { prompt: '0', completion: '0' },
              },
              'scaledown/toolcall:free': {
                id: 'scaledown/toolcall:free',
                price: 0,
                isZeroPriceHidden: false,
                source: 'openrouter',
                rawPricing: { prompt: '0', completion: '0' },
              },
              'openrouter/free': {
                id: 'openrouter/free',
                price: 0,
                isZeroPriceHidden: false,
                source: 'openrouter',
                rawPricing: { prompt: '0', completion: '0' },
              },
              'google/gemini-4-argon': {
                id: 'gemini-4-argon',
                provider: 'google',
                price: 4.0,
                isZeroPriceHidden: false,
                source: 'models.dev',
              },
              'gemini-4-argon': {
                id: 'gemini-4-argon',
                provider: 'google',
                price: 4.0,
                isZeroPriceHidden: false,
                source: 'models.dev',
              },
            },
          },
          null,
          2
        ),
        'utf8'
      );

      // 1) DSH cordis.patch.yml
      const dshConfigPath = path.join(tmpDir, 'cordis.patch.yml');
      fs.writeFileSync(
        dshConfigPath,
        [
          '- id: llm-pi-ai',
          '  name: "@deepseek-ai/dsh-llm-pi-ai"',
          '  config:',
          '    providers:',
          '      openrouter:',
          '        baseURL: https://openrouter.ai/api/v1',
          `        apiKey: ${FAKE_OR_KEY}`,
          '        models:',
          '          - id: openrouter/free',
          '      gemini:',
          '        baseURL: https://generativelanguage.googleapis.com/v1beta/openai',
          `        apiKey: ${FAKE_GEMINI_KEY}`,
          '        models:',
          '          - id: gemini-3.8-flash',
          '      9router:',
          '        baseURL: http://127.0.0.1:20128/v1',
          '        models:',
          '          - id: 9Router-Agent',
          '',
        ].join('\n'),
        'utf8'
      );

      // 2) OpenMausBot config.json
      const ombConfigPath = path.join(tmpDir, 'config.json');
      fs.writeFileSync(
        ombConfigPath,
        JSON.stringify(
          {
            defaultModelSelection: '9Router-Agent',
            instances: {
              openrouter: {
                driver: 'openai-compat',
                config: {
                  url: 'https://openrouter.ai/api/v1',
                  key: FAKE_OR_KEY,
                  managedModels: ['openrouter/free'],
                },
              },
              '9router': {
                driver: 'openai-compat',
                config: {
                  url: 'http://127.0.0.1:20128/v1',
                  managedModels: ['9Router-Agent'],
                },
              },
            },
          },
          null,
          2
        ),
        'utf8'
      );

      const captured: string[] = [];
      vi.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array) => {
        captured.push(String(chunk));
        return true;
      });

      await runAppsPlanCommand({
        app: 'dsh',
        config: dshConfigPath,
        stateDir,
        home: sandboxHome,
        json: true,
      });
      const dshPlan = JSON.parse(captured.splice(0).join('')) as {
        additions: Array<{ provider: string; model: string }>;
      };

      expect(dshPlan.additions).toEqual([
        { provider: 'openrouter', model: '~recursive/flint-latest:free' },
        { provider: 'openrouter', model: 'scaledown/toolcall:free' },
        { provider: '9router', model: '9Router-Dev' },
      ]);

      await runAppsPlanCommand({
        app: 'openmausbot',
        config: ombConfigPath,
        stateDir,
        home: sandboxHome,
        json: true,
      });
      const ombPlan = JSON.parse(captured.splice(0).join('')) as {
        additions: Array<{ provider: string; model: string }>;
      };

      expect(ombPlan.additions).toEqual([
        { provider: 'openrouter', model: '~recursive/flint-latest:free' },
        { provider: 'openrouter', model: 'scaledown/toolcall:free' },
        { provider: '9router', model: '9Router-Dev' },
      ]);

      // Also verify direct write-adapter call WITHOUT l2-cache.json still blocks non-:free OpenRouter IDs
      const dshAdapter = getHarnessWriteAdapter('dsh')!;
      const directPlan = await dshAdapter.plan({
        configPath: dshConfigPath,
        homeDir: sandboxHome,
        processRunner: () => [],
        catalog: {
          openrouter: {
            liveModels: [
              'qwen/qwen4-35b-a3b',
              'tngtech/deepseek-r1t2-chimera',
              'stealth/tinsel-alpha',
              '~recursive/flint-latest:free',
              'scaledown/toolcall:free',
              'openrouter/free',
            ],
            deprecatedModels: [],
          },
        },
      });
      expect(directPlan.additions).toEqual([
        { provider: 'openrouter', model: '~recursive/flint-latest:free' },
        { provider: 'openrouter', model: 'scaledown/toolcall:free' },
      ]);
    });

    it('blocks paid OpenRouter models in `agents` dry-run while keeping `*:free` models', () => {
      const dshConfigPath = path.join(tmpDir, 'dsh-agents.yml');
      fs.writeFileSync(
        dshConfigPath,
        [
          'providers:',
          '  openrouter:',
          '    baseURL: https://openrouter.ai/api/v1',
          '    models:',
          '      - id: openrouter/free',
          '        name: OpenRouter Free',
          '',
        ].join('\n'),
        'utf8'
      );

      const res = dryRunAgentModelUpdate('dsh', {
        configPath: dshConfigPath,
        provider: 'openrouter',
        models: [
          'openrouter/qwen/qwen4-35b-a3b',
          'openrouter/tngtech/deepseek-r1t2-chimera',
          'qwen/qwen4-35b-a3b',
          'openrouter/scaledown/toolcall:free',
        ],
      });

      expect(res.wouldAdd).toBe(1);
      expect(res.updatedContent).toContain('openrouter/scaledown/toolcall:free');
      expect(res.updatedContent).not.toContain('qwen4-35b-a3b');
      expect(res.updatedContent).not.toContain('deepseek-r1t2-chimera');
    });
  });

  describe('2. P1 — Fix Groq `/openai/v1/models` HTTP 400 in scanner & target resolution', () => {
    it('rotates past restricted HTTP 400 Groq accounts in 9Router DB to the healthy key (0 tokens, GET /openai/v1/models) and detects retired Groq models', async () => {
      const nineDbPath = path.join(tmpDir, '9router-groq.sqlite');
      const db = openBetterSqlite3(nineDbPath);
      db.exec(`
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
      `);
      const ins = db.prepare(
        'INSERT INTO providerConnections (id, provider, name, authType, isActive, data) VALUES (?, ?, ?, ?, ?, ?)'
      );
      // Row 1: healthy account
      ins.run(
        'groq-1',
        'groq',
        'main',
        'apikey',
        1,
        JSON.stringify({ apiKey: FAKE_GROQ_HEALTHY_KEY, testStatus: 'connected' })
      );
      // Row 2: restricted account with recorded errorCode
      ins.run(
        'groq-2',
        'groq',
        'workspace-a',
        'apikey',
        1,
        JSON.stringify({
          apiKey: FAKE_GROQ_RESTRICTED_KEY_A,
          errorCode: 400,
          lastError: 'organization_restricted',
        })
      );
      // Row 3: restricted account WITHOUT recorded errorCode (last active row — previously overwrote row 1!)
      ins.run(
        'groq-3',
        'groq',
        'workspace-b',
        'apikey',
        1,
        JSON.stringify({ apiKey: FAKE_GROQ_RESTRICTED_KEY_B })
      );
      db.close();

      vi.stubEnv('ROUTERSYNC_9ROUTER_DB', nineDbPath);

      const targets = resolveProviderTargets('9router', ['groq']);
      expect(targets).toHaveLength(1);
      const groqTarget = targets[0]!;
      expect(groqTarget.skipReason).toBeUndefined();
      expect(groqTarget.baseUrl).toBe('https://api.groq.com/openai/v1');

      const seenRequests: Array<{ url: string; method: string; auth: string }> = [];
      const mockFetch: typeof fetch = async (input, init) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        const method = init?.method ?? 'GET';
        const headersObj = (init?.headers ?? {}) as Record<string, string>;
        const auth = headersObj['Authorization'] ?? '';
        seenRequests.push({ url, method, auth });

        if (auth === `Bearer ${FAKE_GROQ_HEALTHY_KEY}`) {
          return new Response(
            JSON.stringify({
              object: 'list',
              data: [
                { id: 'meta-llama/llama-4-maverick-17b-128e-instruct', object: 'model' },
                { id: 'qwen/qwen3.8-27b', object: 'model' },
              ],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          );
        }

        return new Response(
          JSON.stringify({
            error: {
              message: 'Organization has been restricted.',
              type: 'invalid_request_error',
              code: 'organization_restricted',
            },
          }),
          { status: 400, headers: { 'content-type': 'application/json' } }
        );
      };

      const listOutcome = await fetchModelList(groqTarget, {
        fetchFn: mockFetch,
        retryDelaysMs: [],
      });
      expect(listOutcome.ok).toBe(true);
      expect(listOutcome.status).toBe(200);
      expect(listOutcome.models).toEqual([
        'meta-llama/llama-4-maverick-17b-128e-instruct',
        'qwen/qwen3.8-27b',
      ]);
      // Retired Groq models are confirmed absent from live scan
      expect(listOutcome.models).not.toContain('llama-3.3-70b-versatile');
      expect(listOutcome.models).not.toContain('meta-llama/llama-4-scout-17b-16e-instruct');

      const entriesOutcome = await fetchModelEntries(groqTarget, { fetchFn: mockFetch });
      expect(entriesOutcome.ok).toBe(true);
      expect(entriesOutcome.status).toBe(200);
      expect(entriesOutcome.entries.map((e) => e.id)).toEqual([
        'meta-llama/llama-4-maverick-17b-128e-instruct',
        'qwen/qwen3.8-27b',
      ]);

      // Every request was strictly zero-token GET https://api.groq.com/openai/v1/models
      expect(seenRequests.length).toBeGreaterThanOrEqual(2);
      for (const req of seenRequests) {
        expect(req.method).toBe('GET');
        expect(req.url).toBe('https://api.groq.com/openai/v1/models');
      }
    });

    it('normalizes Groq `/v1` or query-string base URLs to clean `GET https://api.groq.com/openai/v1/models` in both CLI and @routersync/sources scanners', async () => {
      const requestedUrls: string[] = [];
      const mockFetch: typeof fetch = async (input) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        requestedUrls.push(url);
        if (url !== 'https://api.groq.com/openai/v1/models') {
          return new Response('Bad Request', { status: 400 });
        }
        return new Response(
          JSON.stringify({ object: 'list', data: [{ id: 'qwen/qwen3.8-27b' }] }),
          { status: 200 }
        );
      };

      const cliRes = await fetchModelList(
        {
          id: 'groq',
          label: 'groq',
          prefix: 'groq',
          baseUrl: 'https://api.groq.com/v1? extraneous=1'.replace(' ', ''),
          apiKey: `Bearer ${FAKE_GROQ_HEALTHY_KEY}`,
          keySource: '9router-key',
        },
        { fetchFn: mockFetch, retryDelaysMs: [] }
      );
      expect(cliRes.ok).toBe(true);
      expect(cliRes.models).toEqual(['qwen/qwen3.8-27b']);

      const srcRes = await scanOpenAiCompatibleModels('https://api.groq.com?foo=bar', {
        apiKey: FAKE_GROQ_HEALTHY_KEY,
        fetchFn: mockFetch,
      });
      expect(srcRes.ok).toBe(true);
      expect(srcRes.models.map((m) => m.id)).toEqual(['qwen/qwen3.8-27b']);
      expect(requestedUrls).toEqual([
        'https://api.groq.com/openai/v1/models',
        'https://api.groq.com/openai/v1/models',
      ]);
    });
  });

  describe('3. P1 — Connect OpenCode (`oc`/`ocz`/`opencode`) free & deprecated detection via L2 `models.dev`', () => {
    it('maps `oc`, `ocz`, `opencode`, and `opencode-zen` aliases canonically across core and dead-models', () => {
      for (const alias of ['oc', 'ocz', 'opencode', 'opencode-zen']) {
        expect(canonicalProviderId(alias)).toBe('opencode');
        expect(equivalentProviderKeys(alias)).toEqual(
          expect.arrayContaining(['opencode', 'oc', 'ocz', 'opencode-zen'])
        );
      }
      expect(EXTERNAL_ALIAS['oc']).toBe('opencode');
      expect(EXTERNAL_ALIAS['ocz']).toBe('opencode');

      const mdByProvider = new Map<string, ReadonlySet<string>>([
        ['opencode', new Set(['tinsel-alpha-free', 'mimo-v2.6-flash-free'])],
      ]);
      expect(
        matchedExternalRecord('oc', 'tinsel-alpha-free', 'oc/tinsel-alpha-free', mdByProvider, new Set())
      ).toBe('models-dev:opencode/tinsel-alpha-free');
      expect(
        matchedExternalRecord('ocz', 'mimo-v2.6-flash-free', 'ocz/mimo-v2.6-flash-free', mdByProvider, new Set())
      ).toBe('models-dev:opencode/mimo-v2.6-flash-free');
    });

    it('detects deprecated OpenCode `*-free` models (`ĐÃ-XÁC-NHẬN-NGỪNG`) and proposes new `$0` OpenCode free models via L2 `models.dev` even when L1 is SKIPPED (0 tokens)', async () => {
      const stateDir = path.join(tmpDir, 'verify-oc');
      const nowMs = Date.parse('2026-12-06T02:30:00.000Z');

      const mockFetch: typeof fetch = async (input) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.includes('models.dev/api.json')) {
          return new Response(
            JSON.stringify({
              openrouter: {
                models: {
                  free: { cost: { input: 0, output: 0 } },
                },
              },
              opencode: {
                models: {
                  'beam-free': { status: 'deprecated', cost: { input: 0, output: 0 } },
                  'deepseek-v4-flash-free': { status: 'deprecated', cost: { input: 0, output: 0 } },
                  'mimo-v2.6-flash-free': { cost: { input: 0, output: 0 } },
                  'tinsel-alpha-free': { status: 'active', cost: { input: 0, output: 0 } },
                  'subq-savant-1.4-free': { status: 'beta', cost: { input: 0, output: 0 } },
                  'qwen3-coder': { cost: { input: 0.45, output: 1.8 } },
                },
              },
            }),
            { status: 200, headers: { etag: '"md-oc-c86"' } }
          );
        }
        if (url.includes('openrouter.ai/api/v1/models')) {
          return new Response(JSON.stringify({ data: [] }), { status: 200 });
        }
        return new Response('', { status: 200 });
      };

      const summary = await runVerifyPhase({
        stateDir,
        nowMs,
        fetchFn: mockFetch,
        combos: [
          {
            name: '9Router-Agent',
            router: '9router',
            models: [
              'oc/beam-free',
              'ocz/deepseek-v4-flash-free',
              'opencode/mimo-v2.6-flash-free',
            ],
          },
        ],
        models: [
          {
            id: 'beam-free',
            prefix: 'oc',
            isUnscanned: true,
            unscannedReason: 'unknown-prefix',
          },
          {
            id: 'deepseek-v4-flash-free',
            prefix: 'ocz',
            isUnscanned: true,
            unscannedReason: 'unknown-prefix',
          },
          {
            id: 'mimo-v2.6-flash-free',
            prefix: 'opencode',
            isUnscanned: true,
            unscannedReason: 'key-encrypted',
          },
        ],
        silent: true,
      });

      expect(summary.accounting.paidRequests).toBe(0);
      expect(summary.accounting.tokens).toBe(0);
      expect(summary.accounting.llmCalls).toBe(0);

      const beamRec = summary.records.find((r) => r.fullStep === 'oc/beam-free');
      const dsRec = summary.records.find((r) => r.fullStep === 'ocz/deepseek-v4-flash-free');
      const mimoRec = summary.records.find((r) => r.fullStep === 'opencode/mimo-v2.6-flash-free');

      expect(beamRec?.label).toBe('ĐÃ-XÁC-NHẬN-NGỪNG');
      expect(dsRec?.label).toBe('ĐÃ-XÁC-NHẬN-NGỪNG');
      expect(mimoRec?.label).toBe('ĐÃ-XÁC-NHẬN-CÒN');

      // New $0 OpenCode free models discovered from L2 models.dev, while paid qwen3-coder is excluded
      const proposedSteps = summary.proposals.map((p) => p.fullStep);
      expect(proposedSteps).toContain('oc/tinsel-alpha-free');
      expect(proposedSteps).toContain('oc/subq-savant-1.4-free');
      expect(proposedSteps).not.toContain('oc/qwen3-coder');
      expect(proposedSteps).not.toContain('oc/beam-free');
      for (const prop of summary.proposals) {
        expect(prop.pricing?.free).toBe(true);
      }
    });

    it('stays strictly fail-closed (`CHƯA-QUÉT`) for `oc`/`ocz`/`opencode` when L2 `models.dev` data is missing or unreachable', async () => {
      const stateDir = path.join(tmpDir, 'verify-oc-failclosed');
      const nowMs = Date.parse('2026-12-06T02:30:00.000Z');

      const offlineFetch: typeof fetch = async () => new Response('Service Unavailable', { status: 503 });

      const summary = await runVerifyPhase({
        stateDir,
        nowMs,
        fetchFn: offlineFetch,
        models: [
          {
            id: 'beam-free',
            prefix: 'oc',
            isUnscanned: true,
            unscannedReason: 'unknown-prefix',
          },
          {
            id: 'mimo-v2.6-flash-free',
            prefix: 'opencode',
            isUnscanned: true,
            unscannedReason: 'key-encrypted',
          },
        ],
        silent: true,
      });

      expect(summary.records.find((r) => r.fullStep === 'oc/beam-free')?.label).toBe('CHƯA-QUÉT');
      expect(summary.records.find((r) => r.fullStep === 'opencode/mimo-v2.6-flash-free')?.label).toBe(
        'CHƯA-QUÉT'
      );
      expect(summary.proposals).toEqual([]);
    });

    it('surfaces OpenCode L2 deprecated & $0 free candidates in `tick` (`verify-status.json` + `inbox.json`) and blocks paid OpenRouter harness additions at 0 tokens', async () => {
      const stateDir = path.join(tmpDir, 'tick-c86-e2e');
      const plansDir = path.join(stateDir, 'plans');
      const nineDbPath = path.join(tmpDir, 'tick-9router.sqlite');
      const omniDbPath = path.join(tmpDir, 'tick-omni.sqlite');
      const cfgPath = path.join(tmpDir, 'routersync-tick.yaml');
      const dshPath = path.join(tmpDir, 'tick-dsh.yml');
      fs.writeFileSync(dshPath, '# synthetic dsh\n', 'utf8');

      const db9 = openBetterSqlite3(nineDbPath);
      db9.exec(`
        CREATE TABLE _meta (key TEXT PRIMARY KEY, value TEXT);
        CREATE TABLE kv (scope TEXT, key TEXT, value TEXT, PRIMARY KEY (scope, key));
        CREATE TABLE keyValue (namespace TEXT, key TEXT, value TEXT);
        CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT);
        CREATE TABLE providerConnections (id TEXT PRIMARY KEY, provider TEXT, name TEXT, authType TEXT, isActive INTEGER, apiKey TEXT, providerSpecificData TEXT, data TEXT);
        CREATE TABLE providerNodes (id TEXT PRIMARY KEY, data TEXT);
        CREATE TABLE combos (id TEXT PRIMARY KEY, name TEXT, models TEXT, data TEXT, kind TEXT, sortOrder INTEGER, createdAt TEXT, updatedAt TEXT);
      `);
      db9.prepare('INSERT INTO _meta (key, value) VALUES (?, ?)').run(
        'appVersion',
        NINE_ROUTER_EXPECTED_APP_VERSION
      );
      db9
        .prepare(
          'INSERT INTO providerConnections (id, provider, name, authType, isActive, data) VALUES (?, ?, ?, ?, ?, ?)'
        )
        .run('or-1', 'openrouter', 'main', 'apikey', 1, JSON.stringify({ apiKey: FAKE_OR_KEY }));
      db9
        .prepare(
          'INSERT INTO combos (id, name, models, data, kind, sortOrder, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
        )
        .run(
          'c-agent',
          '9Router-Agent',
          JSON.stringify([
            'oc/beam-free',
            'ocz/glm-5.3-flash-free',
            'oc/mimo-v2.6-flash-free',
            ...Array.from({ length: 18 }, (_, i) => `openrouter/keep-${i}:free`),
          ]),
          null,
          'free',
          0,
          '2026-12-01T00:00:00Z',
          '2026-12-01T00:00:00Z'
        );
      db9.close();

      const dbo = openBetterSqlite3(omniDbPath);
      dbo.exec(`
        CREATE TABLE provider_connections (id TEXT PRIMARY KEY, provider TEXT, name TEXT, auth_type TEXT, is_active INTEGER, api_key TEXT, provider_specific_data TEXT);
        CREATE TABLE provider_nodes (id TEXT PRIMARY KEY, prefix TEXT, base_url TEXT);
        CREATE TABLE combos (id TEXT PRIMARY KEY, name TEXT, data TEXT, system_message TEXT, sort_order INTEGER, created_at TEXT, updated_at TEXT);
        CREATE TABLE key_value (namespace TEXT, key TEXT, value TEXT, PRIMARY KEY (namespace, key));
      `);
      dbo.close();

      fs.writeFileSync(
        cfgPath,
        [
          'version: 1',
          'routers:',
          '  - id: 9router',
          '    adapter: 9router',
          '    db:',
          `      path: "${nineDbPath.replace(/\\/g, '/')}"`,
          '  - id: omniroute',
          '    adapter: omniroute',
          '    db:',
          `      path: "${omniDbPath.replace(/\\/g, '/')}"`,
          'adopt:',
          '  - router: 9router',
          '    name: 9Router-Agent',
          '    mode: full',
          '',
        ].join('\n'),
        'utf8'
      );

      vi.stubEnv('ROUTERSYNC_9ROUTER_DB', nineDbPath);
      vi.stubEnv('ROUTERSYNC_OMNIROUTE_DB', omniDbPath);

      const nowMs = Date.parse('2026-12-06T02:30:00.000Z');
      // Pre-seed tick-catalog with baseline OpenRouter models so newly added paid + free models trigger delta check
      fs.mkdirSync(stateDir, { recursive: true });
      fs.writeFileSync(
        path.join(stateDir, 'tick-catalog.json'),
        JSON.stringify({
          version: 1,
          updatedAt: '2026-12-05T00:00:00.000Z',
          providers: {
            openrouter: {
              prefix: 'openrouter',
              router: '9router',
              hash: 'old-or',
              ids: Array.from({ length: 18 }, (_, i) => `keep-${i}:free`),
              absenceCounts: {},
              consecutiveFailures: 0,
              backoffUntilMs: 0,
              lastStatus: 200,
              lastLabel: 'OK',
              updatedAt: '2026-12-05T00:00:00.000Z',
            },
          },
        }),
        'utf8'
      );

      const mockFetch: typeof fetch = async (input) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.includes('openrouter.ai/api/v1/models')) {
          return new Response(
            JSON.stringify({
              data: [
                ...Array.from({ length: 18 }, (_, i) => ({
                  id: `keep-${i}:free`,
                  pricing: { prompt: '0', completion: '0' },
                })),
                {
                  id: 'qwen/qwen4-35b-a3b',
                  pricing: { prompt: '0.00000006', completion: '0.00000036' },
                },
                {
                  id: 'tngtech/deepseek-r1t2-chimera',
                  pricing: { prompt: '0.000001', completion: '0.000002625' },
                },
                {
                  id: 'scaledown/toolcall:free',
                  pricing: { prompt: '0', completion: '0' },
                },
                {
                  id: 'openrouter/free',
                  pricing: { prompt: '0', completion: '0' },
                },
              ],
            }),
            { status: 200 }
          );
        }
        if (url.includes('models.dev/api.json')) {
          return new Response(
            JSON.stringify({
              openrouter: {
                models: {
                  free: { cost: { input: 0, output: 0 } },
                },
              },
              opencode: {
                models: {
                  'beam-free': { status: 'deprecated', cost: { input: 0, output: 0 } },
                  'glm-5.3-flash-free': { status: 'deprecated', cost: { input: 0, output: 0 } },
                  'mimo-v2.6-flash-free': { cost: { input: 0, output: 0 } },
                  'tinsel-alpha-free': { status: 'active', cost: { input: 0, output: 0 } },
                },
              },
            }),
            { status: 200 }
          );
        }
        return new Response('', { status: 200 });
      };

      const tickSummary = await runTickCommand({
        configPath: cfgPath,
        stateDir,
        plansDir,
        nowMs,
        minScanIntervalMs: 0,
        mode: 'propose',
        fetchFn: mockFetch,
        harnessTargets: [
          {
            harnessId: 'dsh',
            configPath: dshPath,
            providers: [
              {
                providerId: 'openrouter',
                models: ['openrouter/free'],
                keyPresent: true,
              },
            ],
          },
        ],
      });

      expect(tickSummary.paidRequests).toBe(0);
      expect(tickSummary.tokens).toBe(0);
      expect(tickSummary.llmCalls).toBe(0);

      const verifyStatus = JSON.parse(
        fs.readFileSync(path.join(stateDir, 'verify-status.json'), 'utf8')
      ) as {
        records: Array<{ fullStep: string; label: string; l2: { isZeroPriceHidden: boolean } }>;
        proposals: Array<{ fullStep: string; pricing?: { free?: boolean; isZeroPriceHidden?: boolean } }>;
      };
      expect(verifyStatus.records.find((r) => r.fullStep === 'oc/beam-free')?.label).toBe(
        'ĐÃ-XÁC-NHẬN-NGỪNG'
      );
      expect(verifyStatus.records.find((r) => r.fullStep === 'ocz/glm-5.3-flash-free')?.label).toBe(
        'ĐÃ-XÁC-NHẬN-NGỪNG'
      );
      const orFreeProp = verifyStatus.proposals.find((p) => p.fullStep === 'openrouter/openrouter/free');
      expect(orFreeProp?.pricing?.isZeroPriceHidden).toBe(false);
      expect(orFreeProp?.pricing?.free).toBe(true);

      const tickPlan = JSON.parse(
        fs.readFileSync(path.join(plansDir, 'tick-plan.json'), 'utf8')
      ) as {
        harnessActions: Array<{ providerId: string; modelId: string; action: string }>;
        routerActions: Array<{ fullStep: string; action: string }>;
      };
      // Paid OpenRouter models MUST NOT leak into harness ADD_MODEL actions!
      expect(tickPlan.harnessActions).toEqual([
        expect.objectContaining({
          providerId: 'openrouter',
          modelId: 'scaledown/toolcall:free',
          action: 'ADD_MODEL',
        }),
      ]);
      // Deprecated OpenCode models & new $0 OpenCode models surfaced in routerActions
      expect(
        tickPlan.routerActions.some(
          (a) => a.fullStep === 'oc/beam-free' && a.action === 'REMOVE_MODEL'
        )
      ).toBe(true);
      expect(
        tickPlan.routerActions.some(
          (a) => a.fullStep === 'ocz/glm-5.3-flash-free' && a.action === 'REMOVE_MODEL'
        )
      ).toBe(true);
      expect(
        tickPlan.routerActions.some(
          (a) => a.fullStep === 'oc/tinsel-alpha-free' && a.action === 'ADD_MODEL'
        )
      ).toBe(true);
    });
  });
});
