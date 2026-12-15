import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  appendApplyReceipt,
  markApplyReceiptRolledBack,
  optimizeComboForIntent,
  parseIntentQuery,
  buildDailyDigestReport,
  type ModelInfo,
} from '../src/index.js';

describe('WS-3 Core: Intent Combo Optimizer & Automated Daily Digest', () => {
  describe('parseIntentQuery & optimizeComboForIntent', () => {
    const CANDIDATES: ModelInfo[] = [
      {
        id: 'anthropic/claude-sonnet-4.5',
        provider: 'anthropic',
        contextLength: 200_000,
        modalities: ['text', 'image'],
        pricing: { promptCostPerToken: 0.000003, completionCostPerToken: 0.000015 },
        capabilities: { functionCalling: true, vision: true, reasoning: true, streaming: true },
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
      {
        id: 'anthropic/claude-opus-4.5',
        provider: 'anthropic',
        contextLength: 200_000,
        modalities: ['text', 'image'],
        pricing: { promptCostPerToken: 0.000015, completionCostPerToken: 0.000075 },
        capabilities: { functionCalling: true, vision: true, reasoning: true, streaming: true },
        status: 'active',
      },
      {
        id: 'anthropic/claude-haiku-4.6',
        provider: 'anthropic',
        contextLength: 200_000,
        modalities: ['text'],
        pricing: { promptCostPerToken: 0.0000008, completionCostPerToken: 0.000004 },
        capabilities: { functionCalling: true, streaming: true },
        status: 'active',
      },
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
        id: 'qwen/qwen-2.5-coder-32b:free',
        provider: 'openrouter',
        contextLength: 262_144,
        modalities: ['text'],
        pricing: { promptCostPerToken: 0, completionCostPerToken: 0 },
        capabilities: { functionCalling: true, streaming: true },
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
        id: 'deceptive/half-free-model:free',
        provider: 'openrouter',
        contextLength: 512_000,
        modalities: ['text'],
        pricing: { promptCostPerToken: 0, completionCostPerToken: 0.000002 },
        capabilities: { functionCalling: true },
        status: 'active',
      },
      {
        id: 'unpriced/mystery-model',
        provider: 'openrouter',
        contextLength: 512_000,
        modalities: ['text'],
        status: 'active',
      },
      {
        id: 'openai/text-embedding-3-large',
        provider: 'openai',
        contextLength: 8192,
        pricing: { promptCostPerToken: 0, completionCostPerToken: 0 },
        status: 'active',
      },
      {
        id: 'nvidia/dead-model:free',
        provider: 'nvidia',
        contextLength: 1_000_000,
        pricing: { promptCostPerToken: 0, completionCostPerToken: 0 },
        status: 'dead',
      },
    ];

    it('parses natural-language query keywords deterministically ($0/free, claude/anthropic, gemini, coding, 256k/1m)', () => {
      const parsed = parseIntentQuery({
        query: 'Need free $0 coding combo with gemini or openrouter and 256k context, no openai',
      });
      expect(parsed.freeOnly).toBe(true);
      expect(parsed.taskFocus).toBe('coding');
      expect(parsed.minContextTokens).toBe(256_000);
      expect(parsed.allowedProviders).toEqual(['gemini', 'openrouter']);
      expect(parsed.blockedProviders).toContain('openai');

      const oneMillion = parseIntentQuery({
        query: 'claude and gemini reasoning with 1m context window',
      });
      expect(oneMillion.freeOnly).toBe(false);
      expect(oneMillion.taskFocus).toBe('reasoning');
      expect(oneMillion.minContextTokens).toBe(1_000_000);
      expect(oneMillion.allowedProviders).toEqual(['anthropic', 'gemini']);
    });

    it('enforces bidirectional $0 price check when freeOnly=true, rejecting output-priced or unpriced models', () => {
      const result = optimizeComboForIntent(CANDIDATES, {
        query: 'free coding 256k',
        comboName: '9Router-Dev',
        routerKind: '9router',
      });

      expect(result.readOnly).toBe(true);
      expect(result.directDbWrites).toBe(0);
      expect(result.llmCalls).toBe(0);
      expect(result.constraints.freeOnly).toBe(true);
      expect(result.recommendedModels).not.toContain('deceptive/half-free-model:free');
      expect(result.recommendedModels).not.toContain('unpriced/mystery-model');
      expect(result.recommendedModels).not.toContain('anthropic/claude-sonnet-4.6');
      expect(result.recommendedModels).not.toContain('openai/text-embedding-3-large');
      expect(result.recommendedModels).not.toContain('nvidia/dead-model:free');
      expect(result.invariantI3Satisfied).toBe(true);
    });

    it('enforces flagship > standard > mini/lite/flash guardrail and same-family version ordering', () => {
      const anthropicRes = optimizeComboForIntent(CANDIDATES, {
        allowedProviders: ['anthropic'],
        taskFocus: 'coding',
        freeOnly: false,
      });

      expect(anthropicRes.recommendedModels).toEqual([
        'anthropic/claude-opus-4.5',
        'anthropic/claude-sonnet-4.6',
        'anthropic/claude-sonnet-4.5',
        'anthropic/claude-haiku-4.6',
      ]);

      const freeRes = optimizeComboForIntent(CANDIDATES, {
        freeOnly: true,
        taskFocus: 'coding',
        minContextTokens: 256_000,
      });

      const rec = freeRes.recommendedModels;
      // Flagship gemini-2.5-pro must outrank higher-version small flash gemini-3.0-flash
      expect(rec.indexOf('google/gemini-2.5-pro:free')).toBeLessThan(
        rec.indexOf('google/gemini-3.0-flash:free')
      );
      // Same-family version order: qwen-3-coder > qwen-2.5-coder
      expect(rec.indexOf('qwen/qwen-3-coder-32b:free')).toBeLessThan(
        rec.indexOf('qwen/qwen-2.5-coder-32b:free')
      );
      // Standard 32B coder must also outrank small flash variant
      expect(rec.indexOf('qwen/qwen-3-coder-32b:free')).toBeLessThan(
        rec.indexOf('google/gemini-3.0-flash:free')
      );

      expect(freeRes.overrides.profileYamlSnippet).toContain('freeOnly: true');
      expect(freeRes.overrides.rankingYamlSnippet).toContain('comboOverrides:');
    });
  });

  describe('buildDailyDigestReport', () => {
    let tmpDir: string;

    beforeEach(() => {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rs-daily-digest-'));
    });

    afterEach(() => {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it('creates zero files or directories when stateDir does not exist', () => {
      const missingDir = path.join(tmpDir, 'non-existent-state');
      const report = buildDailyDigestReport({
        stateDir: missingDir,
        nowMs: Date.parse('2026-12-16T02:00:00.000Z'),
      });

      expect(fs.existsSync(missingDir)).toBe(false);
      expect(report.readOnly).toBe(true);
      expect(report.diskWrites).toBe(0);
      expect(report.totalTicks).toBe(0);
      expect(report.llmCalls).toBe(0);
      expect(report.tokens).toBe(0);
      expect(report.paidRequests).toBe(0);
      expect(report.verifiedApplies).toEqual({ propose: 0, autoSafe: 0, total: 0 });
    });

    it('aggregates 24h ticks, verified propose vs auto-safe applies, removals, rollbacks, 429/backoff health, and scrubs secrets/paths', () => {
      const stateDir = path.join(tmpDir, 'state');
      fs.mkdirSync(stateDir, { recursive: true });
      const nowMs = Date.parse('2026-12-16T02:00:00.000Z');
      const fakeKey = ['sk', '1234567890abcdef1234567890'].join('-');
      const winPersonalPath = ['C:', 'Users', 'alice', '.routersync', 'secret.sqlite'].join('\\');

      const oldTick = '2026-12-14T00:00:00.000Z mode=observe requests=99 changed=0 unchanged=4 backoff=0 inbox_added=0 paid-requests=0 tokens=0 llm-calls=0';
      const tick1 = `2026-12-15T10:00:00.000Z mode=propose requests=14 changed=1 unchanged=3 backoff=1 inbox_added=1 paid-requests=0 tokens=0 llm-calls=0 note="key=${fakeKey} at ${winPersonalPath}"`;
      const tick2 = '2026-12-16T01:30:00.000Z mode=auto-safe requests=16 changed=1 unchanged=3 backoff=2 inbox_added=0 paid-requests=0 tokens=0 llm-calls=0';
      fs.writeFileSync(path.join(stateDir, 'tick.log'), `${oldTick}\n${tick1}\n${tick2}\n`, 'utf8');

      fs.writeFileSync(
        path.join(stateDir, 'status.json'),
        JSON.stringify(
          {
            timestamp: '2026-12-16T01:30:00.000Z',
            mode: 'auto-safe',
            effectiveMode: 'auto-safe',
            requests: 16,
            paidRequests: 0,
            tokens: 0,
            llmCalls: 0,
            providers: [
              { prefix: 'gemini', label: 'OK', status: 200, models: 12, backoffSec: 0 },
              {
                prefix: 'openrouter',
                label: 'BACKOFF',
                status: 429,
                models: 0,
                backoffSec: 300,
                skipReason: `HTTP 429 rate_limit token=${fakeKey} path=${winPersonalPath}`,
              },
            ],
          },
          null,
          2
        ),
        'utf8'
      );

      // 1. Verified propose receipt inside window
      appendApplyReceipt(stateDir, {
        target: 'router:9router/9Router-Dev',
        planHash: 'a'.repeat(64),
        appliedAt: '2026-12-15T12:00:00.000Z',
        appliedAtLevel: 'propose',
        authorizedVia: 'interactive-tty',
        success: true,
        readBackVerified: true,
        readBackLevel: 'L2',
        rolledBack: false,
        snapshotOrBackupRef: 'snap-propose-1',
        build: 'test@1.0.0',
        operation: 'rank-apply',
        source: 'routersync-cli',
        sourceOrigin: 'verified',
      });

      // 2. Verified auto-safe receipt removing 2 dead models inside window
      appendApplyReceipt(stateDir, {
        target: 'router:9router/9Router-Dev',
        planHash: 'b'.repeat(64),
        appliedAt: '2026-12-15T18:00:00.000Z',
        appliedAtLevel: 'auto-safe',
        authorizedVia: 'standing-consent',
        success: true,
        readBackVerified: true,
        readBackLevel: 'L2',
        rolledBack: false,
        snapshotOrBackupRef: 'snap-autosafe-2',
        build: 'test@1.0.0',
        operation: 'sync-removal',
        source: 'routersync-cli',
        sourceOrigin: 'verified',
        removedModels: [
          {
            provider: 'openrouter',
            modelId: 'vendor/retired-v1:free',
            inProviderCatalog: false,
            removalPath: 'absence-only',
            firstObservedAbsentAt: '2026-12-14T18:00:00.000Z',
            removedAt: '2026-12-15T18:00:00.000Z',
            removalSettleMs: 86_400_000,
            qualifyingScanCount: 4,
          },
        ],
      });

      // 3. Rolled-back receipt inside window on another target
      appendApplyReceipt(stateDir, {
        target: 'router:omniroute/Omni-Main',
        planHash: 'c'.repeat(64),
        appliedAt: '2026-12-16T00:30:00.000Z',
        appliedAtLevel: 'auto-safe',
        authorizedVia: 'standing-consent',
        success: true,
        readBackVerified: true,
        readBackLevel: 'L2',
        rolledBack: false,
        snapshotOrBackupRef: 'snap-rollback-3',
        build: 'test@1.0.0',
        operation: 'sync-removal',
        source: 'routersync-cli',
        sourceOrigin: 'verified',
      });
      markApplyReceiptRolledBack(stateDir, {
        target: 'router:omniroute/Omni-Main',
        snapshotOrBackupRef: 'snap-rollback-3',
      });

      const report = buildDailyDigestReport({ stateDir, windowHours: 24, nowMs });

      expect(report.totalTicks).toBe(2);
      expect(report.requests).toBe(30);
      expect(report.llmCalls).toBe(0);
      expect(report.tokens).toBe(0);
      expect(report.paidRequests).toBe(0);
      expect(report.verifiedApplies).toEqual({ propose: 1, autoSafe: 1, total: 2 });
      expect(report.rollbacks).toBe(1);
      expect(report.modelsRemovedCount).toBe(1);
      expect(report.modelsRemoved[0]?.modelId).toBe('vendor/retired-v1:free');
      expect(report.providerHealth.totalProviders).toBe(2);
      expect(report.providerHealth.healthyCount).toBe(1);
      expect(report.providerHealth.rateLimited429Count).toBe(1);
      expect(report.providerHealth.backoffActiveCount).toBe(1);
      expect(report.providerHealth.backoffEventsInWindow).toBe(3);

      const serialized = JSON.stringify(report);
      expect(serialized).not.toContain(fakeKey);
      expect(serialized).not.toContain('alice');
      expect(serialized).not.toContain('secret.sqlite');
    });
  });
});
