import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import {
  createRouterSyncMcpServer,
  READ_ONLY_TOOL_NAMES,
  ALL_MCP_TOOL_NAMES,
  type BuildDigestFn,
} from '../src/index.js';
import { appendApplyReceipt, type ComboDefinition, type ModelInfo } from '@routersync/core';

const MOCK_COMBOS: ComboDefinition[] = [
  {
    id: 'combo-dev',
    name: '9Router-Dev',
    strategy: 'fallback',
    models: ['google/gemini-3.0-flash:free', 'qwen/qwen-2.5-coder-32b:free'],
    managed: true,
    minSteps: 2,
    freeOnly: true,
  },
];

const MOCK_CATALOG: ModelInfo[] = [
  {
    id: 'google/gemini-2.5-pro:free',
    provider: 'gemini',
    contextLength: 1_048_576,
    modalities: ['text', 'image'],
    pricing: { promptCostPerToken: 0, completionCostPerToken: 0 },
    capabilities: { functionCalling: true, vision: true, reasoning: true, streaming: true },
    status: 'active',
  },
  {
    id: 'google/gemini-3.0-flash:free',
    provider: 'gemini',
    contextLength: 1_048_576,
    modalities: ['text', 'image'],
    pricing: { promptCostPerToken: 0, completionCostPerToken: 0 },
    capabilities: { functionCalling: true, vision: true, streaming: true },
    status: 'active',
  },
  {
    id: 'qwen/qwen-3-coder-32b:free',
    provider: 'openrouter',
    contextLength: 262_144,
    modalities: ['text'],
    pricing: { promptCostPerToken: 0, completionCostPerToken: 0 },
    capabilities: { functionCalling: true, reasoning: true, streaming: true },
    status: 'active',
  },
  {
    id: 'qwen/qwen-2.5-coder-32b:free',
    provider: 'openrouter',
    contextLength: 262_144,
    modalities: ['text'],
    pricing: { promptCostPerToken: 0, completionCostPerToken: 0 },
    capabilities: { functionCalling: true, streaming: true },
    status: 'active',
  },
  {
    id: 'anthropic/claude-sonnet-4.6',
    provider: 'anthropic',
    contextLength: 200_000,
    modalities: ['text', 'image'],
    pricing: { promptCostPerToken: 0.000003, completionCostPerToken: 0.000015 },
    capabilities: { functionCalling: true, vision: true, reasoning: true, streaming: true },
    status: 'active',
  },
];

describe('WS-3 MCP Tools: optimize_combo_for_intent & daily_digest_report', () => {
  const ORIGINAL_ENV = { ...process.env };
  let tmpRoot: string;
  let stateDir: string;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-ws3-'));
    stateDir = path.join(tmpRoot, 'state');
    process.env['ROUTERSYNC_STATE_DIR'] = stateDir;
    process.env['ROUTERSYNC_HOME'] = path.join(tmpRoot, 'home');
    process.env['LOCALAPPDATA'] = path.join(tmpRoot, 'local');
  });

  afterEach(() => {
    for (const k of Object.keys(process.env)) {
      if (!(k in ORIGINAL_ENV)) delete process.env[k];
    }
    Object.assign(process.env, ORIGINAL_ENV);
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  async function connectClient(
    nowMs?: number,
    extra: { combos?: ComboDefinition[]; buildDigestFn?: BuildDigestFn } = {}
  ) {
    const server = createRouterSyncMcpServer({
      mockCombos: extra.combos ?? MOCK_COMBOS,
      mockCatalog: MOCK_CATALOG,
      ...(nowMs !== undefined ? { nowMs } : {}),
      ...(extra.buildDigestFn !== undefined ? { buildDigestFn: extra.buildDigestFn } : {}),
    });
    const client = new Client({ name: 'ws3-test-client', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    return {
      async call(name: string, args: Record<string, unknown> = {}) {
        const res = await client.callTool({ name, arguments: args });
        const content = res.content as Array<{ type: string; text: string }>;
        return JSON.parse(content[0]?.text ?? '{}') as Record<string, any>;
      },
      async close() {
        await client.close();
        await server.close();
      },
    };
  }

  it('registers optimize_combo_for_intent and daily_digest_report inside READ_ONLY_TOOL_NAMES', () => {
    expect(READ_ONLY_TOOL_NAMES).toContain('optimize_combo_for_intent');
    expect(READ_ONLY_TOOL_NAMES).toContain('daily_digest_report');
    expect(ALL_MCP_TOOL_NAMES).toContain('optimize_combo_for_intent');
    expect(ALL_MCP_TOOL_NAMES).toContain('daily_digest_report');
  });

  it('optimize_combo_for_intent ranks live catalog deterministically for user intent with 0 disk writes', async () => {
    const mcp = await connectClient();
    try {
      const payload = await mcp.call('optimize_combo_for_intent', {
        comboName: '9Router-Dev',
        query: 'free coding 256k',
      });

      expect(fs.existsSync(stateDir)).toBe(false);
      expect(payload['readOnly']).toBe(true);
      expect(payload['directDbWrites']).toBe(0);
      expect(payload['llmCalls']).toBe(0);
      expect(payload['currentComboModels']).toEqual([
        'google/gemini-3.0-flash:free',
        'qwen/qwen-2.5-coder-32b:free',
      ]);

      const rec = payload['recommendedModels'] as string[];
      expect(rec).not.toContain('anthropic/claude-sonnet-4.6');
      expect(rec[0]).toBe('google/gemini-2.5-pro:free');
      expect(rec.indexOf('qwen/qwen-3-coder-32b:free')).toBeLessThan(
        rec.indexOf('qwen/qwen-2.5-coder-32b:free')
      );
      expect(payload['overrides'].profileYamlSnippet).toContain('freeOnly: true');
    } finally {
      await mcp.close();
    }
  });

  it('daily_digest_report summarizes 24h ticks, applies, and 429 health strictly read-only', async () => {
    const fixedNow = Date.parse('2026-12-16T02:00:00.000Z');
    fs.mkdirSync(stateDir, { recursive: true });
    const dummySecret = ['sk', 'abcdef1234567890abcdef1234'].join('-');

    fs.writeFileSync(
      path.join(stateDir, 'tick.log'),
      `2026-12-16T01:00:00.000Z mode=auto-safe requests=12 changed=1 unchanged=4 backoff=1 inbox_added=0 paid-requests=0 tokens=0 llm-calls=0 note="secret=${dummySecret}"\n`,
      'utf8'
    );
    fs.writeFileSync(
      path.join(stateDir, 'status.json'),
      JSON.stringify({
        timestamp: '2026-12-16T01:00:00.000Z',
        mode: 'auto-safe',
        requests: 12,
        paidRequests: 0,
        tokens: 0,
        llmCalls: 0,
        providers: [
          { prefix: 'gemini', label: 'OK', status: 200, models: 8, backoffSec: 0 },
          { prefix: 'groq', label: 'BACKOFF', status: 429, models: 0, backoffSec: 120 },
        ],
      }),
      'utf8'
    );
    appendApplyReceipt(stateDir, {
      target: 'router:9router/9Router-Dev',
      planHash: 'd'.repeat(64),
      appliedAt: '2026-12-16T01:05:00.000Z',
      appliedAtLevel: 'auto-safe',
      authorizedVia: 'standing-consent',
      success: true,
      readBackVerified: true,
      readBackLevel: 'L2',
      rolledBack: false,
      snapshotOrBackupRef: 'snap-mcp-1',
      build: 'test@1.0.0',
      operation: 'rank-apply',
      source: 'routersync-cli',
      sourceOrigin: 'verified',
    });

    const beforeFiles = fs.readdirSync(stateDir).sort();
    const mcp = await connectClient(fixedNow);
    try {
      const digest = await mcp.call('daily_digest_report', { windowHours: 24 });
      expect(digest['readOnly']).toBe(true);
      expect(digest['totalTicks']).toBe(1);
      expect(digest['llmCalls']).toBe(0);
      expect(digest['paidRequests']).toBe(0);
      expect(digest['verifiedApplies']).toEqual({ propose: 0, autoSafe: 1, total: 1 });
      expect(digest['providerHealth'].rateLimited429Count).toBe(1);
      expect(JSON.stringify(digest)).not.toContain(dummySecret);
      expect(fs.readdirSync(stateDir).sort()).toEqual(beforeFiles);
    } finally {
      await mcp.close();
    }
  });

  it('enforces MCP-layer sanitizeObject defense-in-depth on both optimize_combo_for_intent and daily_digest_report (M5)', async () => {
    const fakeSk = ['sk', 'ant-api03-1234567890abcdef1234'].join('-');
    const fakeJwt = [
      ['ey', 'J'].join(''),
      'hbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signature123456',
    ].join('');
    const fakeBearer = `Bearer ${fakeJwt}`;

    const taintedCombos: ComboDefinition[] = [
      {
        id: 'combo-tainted',
        name: 'Tainted-Combo',
        strategy: 'fallback',
        models: [`openrouter/leaked-route?api_key=${fakeSk}`, 'google/gemini-3.0-flash:free'],
        managed: true,
        minSteps: 2,
        freeOnly: true,
      },
    ];

    const mcp = await connectClient(Date.parse('2026-12-16T02:00:00.000Z'), {
      combos: taintedCombos,
      buildDigestFn: () => ({
        windowHours: 24,
        totalTicks: 1,
        notes: [`upstream=${fakeSk}`, `header=${fakeBearer}`],
        secretToken: fakeSk,
        readOnly: true,
        diskWrites: 0,
      }),
    });

    try {
      const intentPayload = await mcp.call('optimize_combo_for_intent', {
        comboName: 'Tainted-Combo',
        allowedProviders: ['gemini', fakeBearer],
        freeOnly: true,
      });
      const serializedIntent = JSON.stringify(intentPayload);
      expect(serializedIntent).not.toContain(fakeSk);
      expect(serializedIntent).not.toContain(fakeJwt);
      expect(intentPayload['currentComboModels'][0]).toContain('[REDACTED_SECRET]');
      expect(intentPayload['constraints'].allowedProviders).toContain('[REDACTED_SECRET]');

      const directComboSecret = await mcp.call('optimize_combo_for_intent', {
        comboName: `Custom-${fakeSk}`,
        freeOnly: true,
      });
      expect(JSON.stringify(directComboSecret)).not.toContain(fakeSk);
      expect(directComboSecret['comboName']).toContain('[REDACTED_SECRET]');

      const digestPayload = await mcp.call('daily_digest_report', { windowHours: 24 });
      const serializedDigest = JSON.stringify(digestPayload);
      expect(serializedDigest).not.toContain(fakeSk);
      expect(serializedDigest).not.toContain(fakeJwt);
      expect(digestPayload['notes']).toEqual([
        'upstream=[REDACTED_SECRET]',
        'header=Bearer [REDACTED_SECRET]',
      ]);
      expect(digestPayload['secretToken']).toBe('[REDACTED_SECRET]');
    } finally {
      await mcp.close();
    }
  });
});
