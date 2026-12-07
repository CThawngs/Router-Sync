# RouterSync `v1.2.0` Release Notes (Pre-Release Over `v1.1.0` Soak Baseline)

- **Version:** `1.2.0` (`8` publishable `@routersync/*` packages + `2` private workspace packages)
- **Baseline:** Builds directly upon the `v1.1.0` (`3ad5b023`) zero-token 72-hour soak baseline (`2026-12-06 15:57:57 UTC+7 -> 2026-12-09 16:00:00 UTC+7`) and static-plan pruning feature branch `PR-A` (`#117`, `c4cc476c`).
- **Cutover Gate:** Remains an unmerged Draft PR until after the `v1.1.0` 72-hour soak review gate (`2026-12-09 16:00:00 UTC+7`). Upon cutover, `v1.2.0` is initially published as a GitHub `pre-release` prior to executing the project owner's interactive `R5` static removal plan and subsequent 24-hour post-apply observation window.

---

## 1. Release Scope & Functional Additions

### 1.1. Human-Gated Static Combo Removal CLI (`routersync apply-plan`)
- Introduces `routersync apply-plan` (`packages/cli/src/commands/sync/apply-plan-cli.ts`, `packages/cli/src/sync/static-plan.ts`) for deterministic, hash-locked bulk pruning of stale, non-chat, paid, or low-context combo steps across `9router` and `omniroute`:
  ```sh
  # Read-only pre-flight preview against live SQLite databases (0 writes, 0 backups)
  routersync apply-plan --file <plan.json> --expected-plan-hash <64-hex>

  # Interactive human-gated execution (requires real TTY, R5 count confirmation, and "chay")
  routersync apply-plan --file <plan.json> --expected-plan-hash <64-hex> --apply
  ```
- **Cryptographic & Schema Verification:** Recomputes the canonical SHA-256 `planHash` over normalized JSON keys and rejects mismatches (`PLAN_HASH_MISMATCH`), duplicate removals, or steps leaving fewer than `minSteps >= 2`.
- **7-Reason Strict Schema Contract:** Supports `PU`, `PAID`, `ABS`, `DUP`, `EOL-410`, `NON-CHAT`, and `LOW-CTX` with mandatory structured evidence fields:
  - `EOL-410`: requires `httpStatus === 410`, ISO-8601 `probedAt`, and upstream `endpoint`.
  - `NON-CHAT`: requires `modality` (`embedding`, `rerank`, `moderation`, `tts`, `stt`, `image`, `audio`, or `video`) and `source`.
  - `LOW-CTX`: requires integer `contextLength` in `[1, 127999]` and `source`.
- **WAL-Safe Read-Only Pre-Flight & TOCTOU Drift Detection:** Opens live SQLite databases strictly via `mode=ro` (`?immutable=1` is forbidden on live WAL files), checks every target combo's live step list against `preComboSha256`, and snapshots non-combo SQLite tables via `tableFence` (`tableFenceAtPath` / `tableFenceDetail`).
- **Interactive `R5` Bulk-Removal Gate & Single Write Path:** Whenever total removals exceed `60` steps (`totalRemoved > 60`) or any target combo shrinks by more than `25%` (`removed / stepsBefore > 0.25`), the CLI requires typing the exact total removal integer before prompting for `"chay"`. Writes execute exclusively through `WriteAuditContext` + path-bound single-use `ApprovalToken` + `applyStepRemovals`, followed by ordered post-write read-back (`verifyOrderedStepsReadBack`), `tableFence` verification, and automatic cross-router backup compensation rollback (`restoreCombosFromBackup`) on any failure.

### 1.2. Dynamic Package Version Binding in `@routersync/mcp-server`
- Adds `readMcpServerPackageVersion()` and `mcpServerBuildIdentifier()` in `packages/mcp-server/src/server.ts` (re-exported from `packages/mcp-server/src/index.ts`), resolving `../package.json` dynamically from both `src/` and compiled `dist/`.
- Replaces hardcoded `'1.0.0'` in `new McpServer({ name: 'routersync-mcp', version })` (`packages/mcp-server/src/server.ts`) and hardcoded `'@routersync/mcp-server@1.0.0'` in router and harness `WriteAuditContext.build` (`packages/mcp-server/src/apply-plan.ts`), ensuring live MCP `initialize` handshakes and `apply-history.json` HMAC-signed provenance receipts always match `@routersync/mcp-server@1.2.0`.

### 1.3. Release Tooling Extension (`tools/release/prepare-v1-release.mjs`)
- Extends `ALLOWED_TARGETS` to `['1.0.0', '1.0.0-rc.1', '1.1.0', '1.2.0-rc.1', '1.2.0']` while preserving `'1.0.0'` as the default read-only probe target used by `routersync live-check` (`packages/cli/src/commands/live-check.ts`).
- Aligns all `10` workspace `package.json` manifests (`8` publishable + `2` private) uniformly to `1.2.0`:
  ```sh
  node tools/release/prepare-v1-release.mjs --target 1.2.0-rc.1 --dry-run
  node tools/release/prepare-v1-release.mjs --target 1.2.0 --dry-run
  ```

---

## 2. Known Limitations & Honest Operational Boundaries

### 2.1. V2B Static Plan Does Not Perform Autonomous Live Pricing or Account Balance Verification
- `routersync apply-plan` (`packages/cli/src/sync/static-plan.ts`, `packages/cli/src/commands/sync/apply-plan-cli.ts`) validates the canonical SHA-256 `planHash`, verifies live router combo step lists against `preComboSha256`, enforces `minSteps >= 2` and non-modification of `tableFence` tables, and checks embedded schema evidence for `EOL-410` (`httpStatus === 410`, `probedAt`, `endpoint`), `NON-CHAT` (`modality`, `source`), and `LOW-CTX` (`1 <= contextLength <= 127999`, `source`).
- It **does not query real-time provider billing endpoints, live per-token pricing tables, or live provider account credit balances** at preview or `--apply` time (no autonomous live pricing or balance verification).
- Step classifications under `PU` (`PRICE-UNCHECKED` / missing public price row) and `PAID` rely strictly on prior L2 public catalog audits (`models.dev`, OpenRouter, LiteLLM) and explicit human project-owner review of the static plan JSON file and its `planHash`.

### 2.2. `shrink-guard` (`10%` Automatic Cap / Catalog Drop Freeze) & 3 Queued Catalog Scanner Limitations
- Routine zero-token automation enforces conservative shrink thresholds: per-target automatic pruning in `routersync tick` and `routersync rank` caps removals at **`10%`** per cycle (`enforceTargetShrinkCap` in `packages/cli/src/commands/tick.ts`; `maxShrinkRatio: 0.10` in `packages/cli/src/commands/rank.ts`), and L1 provider catalog ingestion freezes updates with `SHRINK-GUARD-BLOCKED` (`packages/cli/src/commands/tick.ts`) when an upstream provider's returned model list drops sharply (such as `nvidia` returning HTTP `410` on `56/84` legacy model IDs or `hf`/`huggingface` returning HTTP `200` with empty routing providers on `62/66` repository IDs).
- Operators **must not** raise `--max-shrink-ratio` globally to bypass `shrink-guard` while unprobed or unrouted IDs share the same catalog snapshot; intentional bulk pruning (`> 10%` or `> 60` steps) must run exclusively through `routersync apply-plan --file <plan.json> --expected-plan-hash <64-hex> --apply` gated by the interactive `R5` exact integer prompt and `"chay"`.
- In addition, **three known catalog/confirm scanner limitations remain queued** for a post-`v1.2.0` maintenance ticket (excluded from `v1.2.0` to keep the release diff focused and preserve soak stability):
  1. `confirm-absent` (`packages/cli/src/sync/confirm.ts`) currently maps only HTTP `404` to `CONFIRMED-ABSENT` and classifies HTTP `410` (`410 Gone`) responses as `UNKNOWN` rather than `CONFIRMED-ABSENT`.
  2. `pickDeterministicControlId` (`packages/cli/src/sync/providers.ts`) strips `<prefix>/` once before `buildModelProbeUrl` (`packages/cli/src/sync/confirm.ts`) strips `<prefix>/` a second time, double-stripping vendor-namespaced IDs whose upstream bare model ID legitimately begins with `nvidia/` (for example `nvidia/nvidia/llama-3.1-nemotron-70b-instruct` becomes `llama-3.1-nemotron-70b-instruct` instead of `nvidia/llama-3.1-nemotron-70b-instruct`).
  3. Raw-prefix keying in `tick-catalog.json` (`packages/cli/src/commands/tick.ts`) indexes provider snapshots under raw router prefixes, storing `hf` and `huggingface` under separate keys when routers declare distinct aliases instead of deduplicating under a single canonical provider key on write.

### 2.3. Same-OS-User Threat Model (`Same-OS-User Local Trust Boundary`)
- Control-plane state files (`consent-signing.key`, `standing-consent.json`, `approval-tokens.json`, `apply-history.json`) and live `9router` / `omniroute` SQLite database files reside under the **same-OS-user** local account (`packages/core/src/consent/write-gate.ts`, `SECURITY.md`).
- RouterSync's interactive `TTY` check (`process.stdin.isTTY === true && process.stdout.isTTY === true`), `R5` exact removal-count integer prompt + `"chay"`, and `allowedTargetPaths`-bound single-use HMAC `ApprovalToken` prevent accidental CLI/MCP writes, unattended stdin piping, environment-variable bypasses (`ROUTERSYNC_ALLOW_LIVE_*`), and cross-target token replay across RouterSync's own interfaces.
- These controls **cannot** stop a malicious or compromised local process running under the **same OS user** privileges from reading `consent-signing.key`, spawning a local pseudo-terminal (`PTY` / `ConPTY`), or directly opening and mutating the SQLite database files on disk. Out-of-band direct SQLite writes are detected post-hoc on subsequent read-only inspections via `DIRECT_WRITE_DETECTED` (`packages/cli/src/commands/tick.ts`, `packages/cli/src/commands/status.ts`, `packages/cli/src/commands/diff.ts`).

---

## 3. Verification Commands

```sh
pnpm build
pnpm typecheck
pnpm lint
node tools/ci/validate-workflows.mjs
pnpm test
node tools/agent/pack-verify.mjs --skip-publish-dry-run
node tools/agent/security-audit.mjs
```
