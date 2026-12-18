/**
 * packages/cli/src/rank/types.ts
 *
 * Types and interfaces for model classification, scoring, priority-order
 * lexicographic comparison (Policy §8.4), and provider interleaving (D1).
 */

export interface RankingCriterion {
  id: string;
  name: string;
  priority: number; // 1 = highest priority
}

export interface ModelScoreEntry {
  idPattern: string;
  scores: Record<string, number>;
  sources: string[];
  checked_at: string;
  stability?: number | 'UNKNOWN' | undefined;
  contextWindow?: number | 'UNKNOWN' | undefined;
  reason?: string | undefined;
}

export type EvidenceLabel =
  | 'DEAD'
  | 'OPERATOR-DISABLED'
  | 'PROVIDER-INACTIVE'
  | 'NON-CHAT'
  | 'PAID';

export interface RankingConfig {
  version: number;
  strictZeroPrice?: boolean | undefined;
  blacklist: string[];
  operatorDisabled?: string[] | undefined;
  providerInactive?: string[] | undefined;
  nonChatPatterns: string[];
  zeroPaymentProviders: string[];
  demoteProviders: string[];
  excludeCombos: string[];
  criteria: RankingCriterion[];
  tierRules: Record<string, string[]>;
  modelScores: ModelScoreEntry[];
  interleaving: {
    enabled: boolean;
    applyToTiers: number[];
    preserveUnratedOrder: boolean;
  };
  /**
   * Ordered provider prefixes; index 0 = highest priority. Unlisted providers
   * sort after listed ones.
   */
  providerPriority: string[];
  /**
   * Per-combo ranking overrides. Key = exact combo name or simple prefix glob
   * (`name*`). `tierRules` / `providerPriority` / `demoteProviders` /
   * `criteria` / `modelScores` / `interleaving` override the config values;
   * `blacklist` merges additively with the config blacklist; `addModels`
   * are merged into the combo's raw model list before gating.
   */
  comboOverrides: Record<string, ComboRankingOverride>;
}

/**
 * Per-combo ranking override (ranking.yaml `comboOverrides`).
 * All fields are optional and explicitly include `undefined` so the schema
 * parse output (all-optional) is assignable under exactOptionalPropertyTypes.
 */
export interface ComboRankingOverride {
  /** Replace tierRules for this combo. */
  tierRules?: Record<string, string[]> | undefined;
  /**
   * Ordered provider prefixes; index 0 = highest priority. Unlisted sort after
   * listed ones.
   */
  providerPriority?: string[] | undefined;
  /**
   * Evaluated STRICTLY FIRST — demoted providers always land at the bottom
   * tail.
   */
  demoteProviders?: string[] | undefined;
  criteria?: RankingCriterion[] | undefined;
  modelScores?: ModelScoreEntry[] | undefined;
  interleaving?: {
    enabled?: boolean | undefined;
    applyToTiers?: number[] | undefined;
    preserveUnratedOrder?: boolean | undefined;
  } | undefined;
  /** Merged additively with the config blacklist. */
  blacklist?: string[] | undefined;
  /**
   * Curated free models missing from this combo that are merged into the raw
   * model list before gating, so they pass the same blacklist / non-chat /
   * price gates as models already present. Default `[]` (no-op).
   */
  addModels?: string[] | undefined;
}

export type PriceStatus = 'FREE' | 'PRICE_UNVERIFIED' | 'PAID';

export interface ModelRankItem {
  id: string;
  raw: unknown;
  provider: string;
  tier: number; // 1-6 or 99 (unrated)
  scores: Record<string, number>;
  totalScore: number;
  originalIndex: number;
  priceStatus: PriceStatus;
  isDropped: boolean;
  dropReason?:
    | 'blacklist'
    | 'operator-disabled'
    | 'provider-inactive'
    | 'non-chat'
    | 'paid'
    | undefined;
  evidenceLabel?: EvidenceLabel | undefined;
  stability?: number | 'UNKNOWN' | undefined;
  contextWindow?: number | 'UNKNOWN' | undefined;
}

export interface ComboRankResult {
  comboName: string;
  routerId: string;
  originalCount: number;
  retainedCount: number;
  droppedCount: number;
  rankedModels: ModelRankItem[];
  droppedModels: ModelRankItem[];
  top15Before: string[];
  top15After: string[];
  positionChangesCount: number;
  providerAdditions: Record<string, number>;
  providerRemovals: Record<string, number>;
  coverageBefore: Record<string, number>;
  coverageAfter: Record<string, number>;
  lostProviders: string[];
  pendingOperatorDisabled?: string[] | undefined;
  pendingProviderInactive?: string[] | undefined;
  shrinkCappedCount?: number | undefined;
}
