# ADR-C75: Canonical Combo Content Hash for Direct-Write Detection & Public Provider Alias Normalization

- **Status:** ACCEPTED
- **Date:** 2026-12-05
- **Authors:** RouterSync Architecture & Engineering
- **Related:** `sync`, `undo`, `rank`, `autopilot`, `diff`, `status`, `tick`, `verify`, Invariants I1–I8, AT-157

## 1. Context

Two structural gaps were identified during read-only operational audits:

1. **Timestamp-blind direct SQLite writes (§4.2):** Legitimate RouterSync write paths (`sync --apply`, `undo --apply`, `rank --apply`) update `combos.models` + `updatedAt` (`9router`) or `combos.data` + `updated_at` (`omniroute`). However, if an external SQLite command or unauthorized process executes `UPDATE combos SET models = ...` (or `SET data = ...`) without modifying `updatedAt` / `updated_at`, timestamp-only checks cannot detect the mutation. Furthermore, `sync --apply` and `undo --apply` previously updated `sync-last.json` without refreshing `<SYNC_STATE_DIR>/last-applied.json`, while `autopilot.ts` read a mismatched nested path (`state/last-applied.json`) and an absent `hash` property.
2. **Fragmented public provider alias tables (§4.1):** Harness configurations declare `providerId` values such as `hugging-face` (or case/underscore/inference variants), whereas router connections and `tick-catalog.json` store `hf` or `huggingface`. Six local alias maps across `@routersync/core` and `@routersync/cli` lacked bidirectional equivalence for `hugging-face`, causing reachable catalog entries to be misclassified as unscanned (`CHƯA-QUÉT`).

## 2. Decision

### 2.1 Canonical Combo Content Hashing (`packages/cli/src/sync/combo-content-hash.ts`)
- Implement a pure, clock-independent hashing module built on `canonicalJsonStringify` (`@routersync/core`):
  1. **Raw JSON parsing & whitespace invariance:** Parse stringified `models` (`9router`) or `data` (`omniroute`) JSON before extracting ordered step strings (`typeof item === 'string' ? item : String(item.model)`), ensuring formatting differences (`["a", "b"]` vs `["a","b"]`) produce identical hashes.
  2. **Timestamp exclusion:** Strip `updatedAt`, `updated_at`, `createdAt`, and `created_at` keys recursively before hashing.
  3. **Strict step-order preservation:** Never sort the `models` step array; swapping two steps (`["openai/gpt-5", "gemini/gemini-2.5-pro"]` -> `["gemini/gemini-2.5-pro", "openai/gpt-5"]`) produces distinct 64-char lowercase SHA-256 hex digests.
  4. **Router-level digest:** `computeRouterCombosDigest` sorts combo entries by `${router}/${name.trim()}` ascending so the aggregate SHA-256 digest is independent of SQLite row return order.

### 2.2 Backward-Compatible `last-applied.json` Baseline (`sync-state.ts`)
- Extend `LastAppliedRecord` additively at `<SYNC_STATE_DIR>/last-applied.json` while preserving `router` and `combos`:
  - `version: 2`, `appliedAt`, `routersDigest`, `comboContentHashes: Record<string, string>`, and `comboUpdatedAt: Record<string, string | null>`.
- Write the baseline uniformly at the end of `sync --apply`, `undo --apply`, and `rank --apply`, and route `autopilot.ts` through the shared `sync-state.ts` reader.
- On read (`readLastAppliedBaseline`), if a legacy `last-applied.json` lacks `comboContentHashes`, parse `combos[key]` in memory and compute `computeComboContentHash` on the fly without mutating disk state.

### 2.3 Strictly Read-Only `detectDirectWriteDrift` & CLI Integration
- Open router SQLite databases via `openBetterSqlite3(dbPath, { readOnly: true, busyTimeoutMs: 5000 })` with zero `mkdir` or lockfile creation, preserving read-only lock `AT-157`.
- Emit `DIRECT_WRITE_DETECTED` whenever `actualHash !== expectedHash`, reporting `expectedHash`, `actualHash`, `updatedAtUnchanged` (true when column timestamp matches baseline `comboUpdatedAt`), and positional `orderDiffCount`.
- When `last-applied.json` is absent, return `{ baselinePresent: false, findings: [] }` silently. Surface findings in `status` (`directWriteDrift` JSON field + warning line), `sync-status`, `diff` (`DIRECT-WRITE-CHECK` block), and `tick` (`tick.log`, `tick-plan.json`, `status.json`, and `inbox.json` warning proposal, never auto-overwriting router DBs).
- Keep TTY confirmation strict (`isTTY` required, pipe/env auto-fill rejected per I1) with defensive `.replace(/đ/g, 'd')` folding so both `"chạy"` and `"chay"` match on interactive terminals.

### 2.4 Single Source of Truth for Public Provider Aliases (`packages/core/src/domain/provider-aliases.ts`)
- Centralize public provider normalization (`normalizeProviderToken`, `canonicalProviderId`, `equivalentProviderKeys`, `lookupByProviderAlias`) in `@routersync/core` and `registry/providers.yaml` (`hugging-face`, `hugging_face`, `hf-inference`, `huggingface-inference`, `hf-hub`, `huggingface-hub` <-> `huggingface` / `hf`).
- Preserve raw `hp.providerId` in Harness config files for lossless planning, and leave `NINE_ROUTER_PROVIDER_ALIASES` (`9router-provider-models.ts`) untouched so router-routing drift classification remains unchanged.

## 3. Alternatives Considered

- **Relying on SQLite `updatedAt` / `updated_at` triggers:** Rejected because external writers can disable triggers or copy/modify rows while preserving timestamp strings, and installing triggers requires mutating third-party router schemas.
- **Hashing raw SQLite column strings directly:** Rejected because benign JSON whitespace differences across serializers would cause false-positive drift alerts.
- **Mutating `NINE_ROUTER_PROVIDER_ALIASES` for `hugging-face`:** Rejected because `9router` built-in provider routing intentionally treats direct `hugging-face` harness provider IDs as `UNKNOWN` (`NOT-ROUTED`) in drift checks.

## 4. Consequences

- Direct out-of-band combo edits—including step swaps that preserve `updatedAt`—are deterministically surfaced across `status`, `sync-status`, `diff`, `autopilot`, and `tick` with zero writes during inspection (`AT-157`).
- Legacy `last-applied.json` files continue to work without migration scripts, and bidirectional public alias lookup eliminates false `CHƯA-QUÉT` labels between `hf`, `huggingface`, and `hugging-face`.
