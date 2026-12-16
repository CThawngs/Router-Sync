/**
 * packages/mcp-server/src/intent-and-digest.ts
 *
 * WS-3 Read-Only MCP Tools:
 *  - `optimize_combo_for_intent`: deterministic user-intent combo optimizer (0 LLM tokens, 0 DB writes).
 *  - `daily_digest_report`: read-only 24h operational digest across tick.log, apply-history.json, and status.json.
 */

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import {
  ModelInfoSchema,
  buildDailyDigestReport,
  optimizeComboForIntent,
  type ComboDefinition,
  type DailyDigestOptions,
  type ModelInfo,
} from '@routersync/core';
import { sanitizeObject } from './sanitize.js';
import { resolveStatePaths } from './state.js';

export type BuildDigestFn = (options: DailyDigestOptions) => unknown;

export interface IntentAndDigestToolOptions {
  getAllCombos: () => Promise<ComboDefinition[]>;
  getAllCatalog: () => Promise<ModelInfo[]>;
  resolveNowMs: () => number;
  buildDigestFn?: BuildDigestFn | undefined;
}

export function registerIntentAndDigestTools(
  server: McpServer,
  options: IntentAndDigestToolOptions
): void {
  server.tool(
    'optimize_combo_for_intent',
    'Deterministically filters and ranks candidate models for a user intent (structured fields plus optional natural-language query) with zero background LLM calls and zero direct DB writes, returning recommended combo order and profile.yaml/ranking.yaml override snippets',
    {
      query: z
        .string()
        .max(1000)
        .optional()
        .describe('Optional natural-language intent query (e.g. "free coding with gemini 256k, no openai")'),
      comboName: z
        .string()
        .max(120)
        .optional()
        .describe('Target combo name for override snippets and current-order comparison'),
      routerKind: z
        .enum(['9router', 'omniroute', 'litellm'])
        .optional()
        .describe('Target router kind for strategy mapping (default 9router)'),
      freeOnly: z
        .boolean()
        .optional()
        .describe('When true, strictly requires bidirectional $0 prompt and $0 completion pricing'),
      allowedProviders: z
        .array(z.string())
        .optional()
        .describe('Optional allowlist of preferred providers in priority order'),
      blockedProviders: z
        .array(z.string())
        .optional()
        .describe('Optional blocklist of providers to exclude'),
      minContextTokens: z
        .number()
        .int()
        .nonnegative()
        .optional()
        .describe('Minimum required context length in tokens (e.g. 128000, 256000, 1000000)'),
      requiredModalities: z
        .array(z.string())
        .optional()
        .describe('Required modalities (e.g. ["text", "image"])'),
      taskFocus: z
        .enum(['coding', 'agent', 'reasoning', 'fast', 'general'])
        .optional()
        .describe('Primary workload focus'),
      maxModels: z
        .number()
        .int()
        .min(2)
        .max(50)
        .optional()
        .describe('Maximum number of ranked models to recommend (2..50, default 12)'),
      candidates: z
        .array(ModelInfoSchema)
        .optional()
        .describe('Optional explicit candidate catalog; defaults to active router catalog'),
    },
    async (args) => {
      const catalog =
        args.candidates && args.candidates.length > 0
          ? args.candidates
          : await options.getAllCatalog();
      const combos = await options.getAllCombos();
      const wantedCombo = args.comboName?.trim().toLowerCase();
      const matchedCombo = wantedCombo
        ? combos.find(
            (c) => c.name.toLowerCase() === wantedCombo || c.id.toLowerCase() === wantedCombo
          )
        : undefined;

      const result = optimizeComboForIntent(catalog, {
        query: args.query,
        comboName: matchedCombo?.name ?? args.comboName,
        routerKind: args.routerKind,
        freeOnly: args.freeOnly,
        allowedProviders: args.allowedProviders,
        blockedProviders: args.blockedProviders,
        minContextTokens: args.minContextTokens,
        requiredModalities: args.requiredModalities,
        taskFocus: args.taskFocus,
        maxModels: args.maxModels,
      });

      return {
        content: [
          {
            type: 'text' as const,
            text: JSON.stringify(
              sanitizeObject({
                ...result,
                totalCatalogCandidates: catalog.length,
                currentComboModels: matchedCombo ? matchedCombo.models : null,
              }),
              null,
              2
            ),
          },
        ],
      };
    }
  );

  server.tool(
    'daily_digest_report',
    'Reads <stateDir>/tick.log, <stateDir>/apply-history.json, and <stateDir>/status.json strictly read-only (zero disk writes, zero LLM tokens, full secret and local-path sanitization) and summarizes ticks, token/paid accounting, verified propose vs auto-safe applies, removed models, rollbacks, and provider 429/backoff health',
    {
      windowHours: z
        .number()
        .int()
        .min(1)
        .max(720)
        .optional()
        .describe('Lookback window in hours (1..720, default 24)'),
    },
    async (args) => {
      const paths = resolveStatePaths();
      const buildDigest = options.buildDigestFn ?? buildDailyDigestReport;
      const report = buildDigest({
        stateDir: paths.stateDir,
        windowHours: args.windowHours,
        nowMs: options.resolveNowMs(),
      });
      return {
        content: [
          {
            type: 'text' as const,
            text: JSON.stringify(sanitizeObject(report), null, 2),
          },
        ],
      };
    }
  );
}
