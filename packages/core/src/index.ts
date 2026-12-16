/**
 * packages/core/src/index.ts
 *
 * Main entry point for @routersync/core.
 */

export * from './domain/schema.js';
export * from './domain/sanitize.js';
export * from './domain/invariants.js';
export * from './domain/provider-aliases.js';
export * from './planner/index.js';
export * from './applier/index.js';
export * from './applier/snapshot.js';
export * from './normalizer/index.js';
// Gate R: durable snapshot store (AT-112)
export {
  saveSnapshot,
  loadSnapshot,
  listSnapshots,
  getManagedIds,
  recordManagedId,
  LEDGER_OWNER_TARGET,
  hasWrittenEvidence,
} from './snapshots/store.js';
export type { StoredSnapshotInfo } from './snapshots/store.js';
// P2a: SQLite driver interface + better-sqlite3 implementation
export type { SqliteDriver, SqliteStatement, OpenSqliteDriver } from './sqlite/driver.js';
export {
  openBetterSqlite3,
  backupAsync,
  locateRouterDb,
  locateAllRouterDbs,
  getLiveRouterDbs,
  isLiveRouterDb,
  isSameDbFile,
  canonicalizePath,
  isPathInsideDir,
  assertNotLiveRouterDb,
  assertWritePathAllowed,
  consumeLiveWriteToken,
  grantLiveWriteToken,
  revokeLiveWriteToken,
  isLiveWriteTokenGranted,
  liveRouterDirs,
  setDefaultRestrictDir,
  getDefaultRestrictDir,
  setConfiguredRouterDbPaths,
  getConfiguredRouterDbPaths,
  getConfiguredRouterDbPath,
  clearConfiguredRouterDbPaths,
  firstNonEmpty,
  expandTildePath,
  resolveSingleConfiguredDbPath,
  resolveConfiguredDbPaths,
  type RouterDbConfigEntry,
  type RouterDbConfigLike,
} from './sqlite/better-sqlite3.js';
// P2a: Schema fingerprinter (AT-97)
export {
  fingerprint,
  assertFingerprint,
  SchemaError,
  ReadOnlyVersionError,
} from './fingerprint/index.js';
export type {
  ColumnSpec,
  TableSpec,
  FingerprintResult,
  SchemaIssue,
} from './fingerprint/index.js';
// Centralized router key resolution (least privilege, SPEC §31 / G0-5)
// The enhanced wrapper accepts both `{ scope }` and a custom `apiKeyEnv` string.
export { resolveRouterKey } from './readonly.js';
export { ROUTER_KEY_CANDIDATES } from './router-key.js';
export type {
  RouterKeyScope,
  ResolvedRouterKey,
  ResolveRouterKeyOptions,
} from './router-key.js';
// M2-03 G5: canonical read-back vocabulary (also available from core/readonly).
export { normalizeReadBackLevel, type CanonicalReadBackLevel } from '@routersync/adapter-sdk';
// Phase 3a: Secure Credential Broker
export * from './credentials/index.js';
// Phase 3d: Cross-platform paths and atomic writes (SPEC §32 / D25)
export * from './paths/index.js';
export * from './paths/atomic.js';
// Profile interview questions shared by the CLI and the read-only MCP server.
export * from './profile/questions.js';
// Model Writers (Narrow write operations for Tier transitions & custom models)
export * from './writers/model-writer.js';
// Centralized Router Model State reader
export * from './domain/model-state.js';
// M2-02: Shared outbound actionable webhook notifier
export * from './notify/webhook.js';
// C45-WP1: Canonical Harness Capability Matrix (S2, S3, S6)
export * from './harness/matrix.js';
// C45-WP3: Official Provider Domain Registry & Sanitized Research Evidence Ledger (S1, S3, S7)
export * from './research/index.js';
// C45-WP4: Controlled Automation — Standing Consent, Freeze, Apply History & Approval Tokens (S3, S4, S9)
export * from './consent/index.js';
export { normalizeCanonicalTargetPaths } from './consent/approval-token-store.js';
// C45-WP7: 4-Tier Schedule Ladder & Shared 15-Minute Tick Gate (S6, S7)
export * from './schedule/index.js';
// C45-WP8: Atomic Token/Network Cost Ledger & Outbound Domain Allowlist Guard (S7)
export * from './cost/index.js';
export * from './profile/intent-optimizer.js';
export * from './consent/daily-digest.js';
