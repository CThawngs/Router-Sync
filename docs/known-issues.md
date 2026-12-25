# Known Issues

The following known issues in RouterSync are tracked for users and developers, along with their resolution status and verification suites.

## 1. OmniRoute: `readRouterModelState` returns `availableModels=0` — **Resolved (`M1-02`)**

**Status:** Resolved (`M1-02`)

Previously, `readRouterModelState` in `packages/core/src/domain/model-state.ts` returned an empty `availableModels` set for OmniRoute when `syncedAvailableModels` was empty, causing OmniRoute entries in `routersync apps drift` to be classified as `MISSING` even when `routersync doctor` counted active models from `combos.data.models`.

**Resolution:** `readRouterModelState` merges active OmniRoute `comboModels` into `availableModels` by default while excluding disabled or hidden models (`radar_local_model_state` and `customModels`) and preserving `excludeComboModelsFromAvailability: true` for `routersync combos stale` so combo steps never self-validate. `classifyModelDrift` in `packages/cli/src/apps/drift.ts` aligns OmniRoute `OK`, `DISABLED`, `MISSING`, and `UNKNOWN` verdicts with `availableIds`, `disabledIds`, and `comboIds`.

**Verified in:** `packages/core/test/model-state-omniroute.test.ts`, `packages/cli/test/combos-stale-omniroute.test.ts`, `packages/cli/test/drift.test.ts`.

## 2. Combo names (`9Router-Coder-1`, `OmniRoute-Coder-1`) not found in any read set — **Resolved (`M1-03`)**

**Status:** Resolved (`M1-03`)

Previously, `comboModels` in router state contained only provider model IDs inside combos rather than combo names themselves. When an agent application referenced a bare or router-prefixed combo name (for example `9Router-Coder-1`, `9router/9Router-Coder-1`, `OmniRoute-Coder-1`, or `omniroute/OmniRoute-Coder-1`), `routersync apps drift` did not find it in `availableModels`, `comboModels`, or `customModels` and classified it as `MISSING`.

**Resolution:** `readRouterModelState` in `packages/core/src/domain/model-state.ts` populates `comboNames` on `RouterModelState` from `combos` rows (`name`, non-array JSON `name`, or fallback `id`). `buildRouterView`, `driftKindOf`, `classifyModelDrift`, and `checkIdFormatMismatch` in `packages/cli/src/apps/drift.ts` merge `state.comboNames` into `view.comboNames` and classify matching bare and router-prefixed combo names as `status: 'OK'` with `kind: 'combo'` ahead of single-model `disabledIds` checks, while keeping non-existent combo references as `MISSING`.

**Verified in:** `packages/core/test/model-state-omniroute.test.ts`, `packages/core/test/model-tiers.test.ts`, `packages/cli/test/drift.test.ts`.

## 3. 9Router `0.5.123`: `stream=true` requests omit `usageHistory` rows — **Mitigated Client-Side (`W2`)**

**Status:** Mitigated Client-Side (`W2`, PR #67 `dd3407b`)

On `9router@0.5.123` with `ponytailEnabled=true` (observed in C43 `R1` and C44 `W1`/`W3`), streaming `POST /v1/chat/completions` (`stream: true`) responses return `HTTP 200 OK` while frequently writing `0` rows to 9Router's `usageHistory` SQLite table (`W3`: `sent=3`, `usageHistory=0`; `W1`: `sent=3`, `usageHistory=1`). Any budget or quota guard that relied solely on `usageHistory` row counts could therefore undercount free-tier consumption during streaming probes.

**Resolution:** `RequestBudget`, `recentQuotaSteps`, and `reconcileSentVsUsage` in `packages/cli/src/commands/combos-budget.ts` and `packages/cli/src/commands/combos-probe.ts` enforce `--budget <n>` and 30-minute `SKIPPED-QUOTA` cooldowns (`#<attempt>` suffix stripping and combo-mode `http=429` + `quota=1` matching) strictly from client-sent HTTP requests, guard empty-key regex replacement in `packages/cli/src/commands/combos-reliability.ts`, and print explicit reconciliation at run end (`đối chiếu usage: sent=<N> usageHistory=<M> lệch=<N-M>`).

**Verified in:** `packages/cli/test/combos-budget.test.ts`, `packages/cli/test/combos-probe-r1.test.ts`.

## 4. External-CWD Tier-0 `tick` / `tick_if_due` Handoff, Custom-Node Alias Catalog Lookup & Unverifiable Provider Telemetry — **Resolved (`RS-FIELD-01..03`)**

**Status:** Resolved (`RS-FIELD-01`, `RS-FIELD-02`, `RS-FIELD-03`)

During external-scheduler Tier-0 `observe` runs outside the repository working directory, three interactions affected telemetry and freshness gating: (1) `tick_if_due` acquired `<stateDir>/tick.lock` in the parent process and spawned a detached `routersync tick --mode observe` child that rejected its own inherited lock under non-reentrant lock checks (`RS-FIELD-01`); (2) `findProviderRegistryFile`, `findGatewaysFile`, and `readRegistrySources` searched only relative to `process.cwd()`, missing shipped `registry/*.yaml` files when invoked from an external directory (`RS-FIELD-02`); and (3) `readDirectRouterModelsFor` checked only `getProviderAliases(prefix)`, omitting `ProviderTarget.id` custom-node connection identifiers and `canonicalPrefix(prefix)` aliases so router-only models triggered false `COMBO_MODEL_MISSING_FROM_CATALOGS` (`high`) alerts instead of `PROVIDER_ROUTER_LIST_MISMATCH` (`warn`) (`RS-FIELD-03`).

**Resolution:** `runTickIfDue` generates a single-use cryptographic handoff nonce into `<stateDir>/tick.lock` and passes `ROUTERSYNC_LOCK_HANDOFF_PARENT_PID` and `ROUTERSYNC_LOCK_HANDOFF_NONCE` to the detached child; `tryAcquireTickLock` and `updateTickLockOwner` use atomic compare-and-swap (`compareAndSwapTickLock`), constant-time nonce verification, and `process.ppid === handoffParentPid` lineage verification (with POSIX reparent fallback) while keeping strict non-reentrancy when handoff credentials are absent or mismatched. `findProviderRegistryFile`, `findGatewaysFile`, and `readRegistrySources` walk up from `cwd` first (preserving synthetic test fixtures) and fall back to `import.meta.url` for shipped `registry/{providers,gateways,sources}.yaml` while `findLocalProviderRegistryFile` never walks up (preserving Security Condition Z1). `readDirectRouterModelsFor` unions lowercased aliases across `prefix`, `canonicalPrefix(prefix)`, and `ProviderTarget.id` across all call sites and returns `null` when router availability evidence is absent. Separately, during read-only `observe` runs, providers with unconfigured, OAuth-managed, or encrypted upstream credentials (`no-key`, `oauth-router-managed`, `key-encrypted`) are expected to report `PROVIDER_ERROR_OR_UNVERIFIABLE_HIGH` in `field-report` while remaining protected by the `UNVERIFIABLE != ABSENT` invariant (zero model removals proposed).

**Verified in:** `packages/core/test/c51-rs-field-01-lock-handoff.test.ts`, `packages/mcp-server/test/c51-rs-field-01-tick-if-due-real-spawn.test.ts`, `packages/cli/test/c51-rs-field-02-03.test.ts`.

## 5. Two host-only test failures on the project owner's machine (C52-R3) — **Documented, not a regression**

**Status:** Documented (`C52-R3`); CI `main` stays green (18/18 checks on PR #89).

A full local `pnpm test` on the project owner's Windows host reported `Test Files 2 failed | 255 passed (257)` and `Tests 2 failed | 2022 passed | 1 skipped (2025)`. The same suite is green in CI. Both failures are properties of that host, not of the code:

1. `test/agent/security-audit.node.test.mjs:264:3` — "real repository repo-files and evidence-refs pass with 0 HIGH findings", invoked by `test/docs/agent-docs.test.ts:506`. Assertion error: `Unexpected findings on real repo` with four HIGH findings (`SEC-0001`..`SEC-0004`, rules `personal-windows-path` + `os-username`) at `evidence/router-patch:evidence/C37/NOTE.md:7` and `evidence/router-patch:evidence/C37/REPORT.md:6`. Cause: a stale local `evidence/router-patch` git ref from an older campaign still contains an unredacted host path and OS username; CI checks out only clean refs, so CI passes. Decision: document here and redact or prune that stale **local** evidence ref on the host; do not weaken the audit or commit the old evidence into `main`.

2. `packages/cli/test/c49-t5-rehearsal-and-secrets.test.ts:126:3` — "simulates 7 days of scheduled ticks, catches all 5 planted anomalies on Days 2-6, and emits 0 anomalies on normal Days 1 & 7". Error: `Test timed out in 60000ms`. Cause: host free RAM was measured at 0.5-1.17 GiB; running the whole suite with a reduced worker count stretched this 7-day simulated rehearsal past its 60 s default timeout. Re-running only that file on the same host passed `2/2` in ~48 s with no code change. Decision: document here; CI runners have sufficient memory. No production code or timeout constant was changed.

**Verified in:** local full-suite run on the host (2026-11-28), isolated re-run of `c49-t5-rehearsal-and-secrets.test.ts` (`EXITCODE=0`, 2/2), and CI check runs for PR #89 (18/18 `success`).

## 6. Same-OS-User Threat Model & Interactive TTY Gate Scope — **By Design (Documented Boundary, ADR-C73 / C74)**

**Status:** Documented Boundary (`ADR-C73`, `C74`)

RouterSync's unified write gate (`WriteAuditContext` + single-use HMAC `ApprovalToken` + two-phase `apply-history.json` receipts + interactive `TTY` `chạy` prompt) **blocks** accidental non-interactive writes, inherited `ROUTERSYNC_ALLOW_LIVE_*` flags, direct `adapter.apply()` / `applyPlan()` calls without an authorization context, token replay (`token_already_consumed`), and cross-origin browser requests (`127.0.0.1` loopback + `Origin` allowlist). However, it **does not block** a deliberate process running under the **same OS user** that reads `<STATE_DIR>/consent-signing.key` from disk, mutates user-owned SQLite/config files directly, or spawns a pseudo-terminal (`PTY` / Windows `ConPTY` where `isTTY === true`). Hardware/OS-level mitigations (OS keystore with user-presence gate, separate OS user ACLs for agents, and out-of-band native OS / WebAuthn confirmation) remain future work documented in `docs/adr/ADR-C73-UNIFIED-WRITE-GATE.md`.

**Verified in:** `packages/cli/test/c73-write-gate-and-l3.test.ts`, `packages/cli/test/p0-1-write-gate.test.ts`.

## 7. Provider Scan Coverage: Encrypted OmniRoute Keys, OAuth/Custom Prefixes & Upstream Catalog Volatility — **Known Operational Limitation (Fail-Closed)**

**Status:** Known Operational Limitation (`C74`–`C84`, Fail-Closed)

1. **Encrypted OmniRoute provider secrets:** Standalone `--router omniroute` scans cannot decrypt OmniRoute's internal encrypted provider credentials (`SYNC-NOOP`); combined multi-router runs reuse matching cleartext keys from 9Router (`BORROWED-KEY`) in volatile memory only.
2. **OAuth & parameter-gated providers (`UNVERIFIABLE != ABSENT`):** Providers managed via browser/router OAuth sessions, custom gateway prefixes (`oc`, `ocz`), or account-scoped parameters (for example Cloudflare Workers AI `accountId`) classify as `UNVERIFIABLE` rather than `ABSENT`, proposing `0` false removals.
3. **Volatile upstream catalogs:** `SHRINK-GUARD-BLOCKED` (`30%` default threshold) and two-scan confirmation protect against transient upstream catalog drops (such as partial Hugging Face or NVIDIA `/v1/models` responses).

**Verified in:** `packages/cli/test/c75-provider-alias-and-content-hash.test.ts`, `packages/cli/test/verify.test.ts`.

## 8. Price Metadata Gaps (`PRICE_UNVERIFIED`), `10%` Per-Round Rank Shrink Cap & Step-Length Read-Back — **Known Operational Limitation**

**Status:** Known Operational Limitation (`C74`–`C84`)

1. **Price metadata gaps (`PRICE_UNVERIFIED`):** Models absent from public price tables (or using vendor-specific `/` vs `:` IDs without pricing rows in `model-catalog.json`, aside from explicit `:free` suffix precedence enforced in C74) are labeled `PRICE_UNVERIFIED` and retained fail-safe during `rank`.
2. **`10%` per-round shrink cap:** Automated `tick` / `rank` pruning removes at most `10%` of a target combo's steps per cycle (`TARGET_REMOVAL_MAX_SHRINK_RATIO = 0.10`), so heavily stale combos require multiple cycles or an explicit human-reviewed plan apply.
3. **Pre-write SQLite backups:** Every router write creates a full SQLite backup verified with `PRAGMA integrity_check = ok` and preserves all existing backups on disk by default (`pruneBackups: false`); read-only `planRouterBackupPrune` previews old backups, and bounded `K = 5` pruning (with `apply-history.json` receipt pinning) runs only when explicitly opted in by the project owner.

**Verified in:** `packages/cli/test/c74-cost-and-mutations.test.ts`, `packages/cli/test/backup-router-db.test.ts`.

## 9. 100% Zero-Token Automation Guarantee vs Explicit Active Probes — **Documented Contract**

**Status:** Documented Contract (`C74`–`C84`)

100% of routine discovery, verification, planning, ranking, syncing, scheduled `tick`, loopback `daemon`, and all 29 MCP tools spend **`0` inference tokens** — calling only `GET /models`, local SQLite/config reads, and allowlisted public catalog/deprecation pages, enforced at runtime by `packages/core/src/cost/outbound-guard.ts`. The sole opt-in live diagnostic exceptions are `routersync combos probe` (which defaults to dry-run and sends bounded `max_tokens: 8` probes **only** when `--yes-spend-tokens` is explicitly passed by a human) and `routersync router watch` **only** when `--combo <name>` is explicitly supplied.

**Verified in:** `packages/cli/test/c74-cost-and-mutations.test.ts`, `packages/cli/test/combos-probe-r1.test.ts`.

## 10. Public Beta (`1.2.2`) scope limits — **Known Limitations (Documented)**

**Status:** Known Limitations (Documented)

- **Nvidia catalog shrink guard (`30%`):** when the Nvidia scan returns a much shorter list than the stored catalog (for example `84 -> 33`), `tick` labels the provider `SHRINK-GUARD-BLOCKED` and keeps the old catalog. There is no one-time "accept the new list" command yet; the block repeats on later ticks while the provider keeps returning the short list.
- **`10%` removal cap on small lists:** the per-target removal cap blocks removals on small lists, for example a 5-step harness cannot lose 2 steps (`40%`). Such removals stay in `blockedRemovals` until you approve them by hand.
- **Harness writes are off by default.** Writing to harnesses (Claude Code, Codex, Hermes Agent, OpenClaw, DeepSeek Harness, OpenCode and other BYOK agents) has not been verified on real systems.
- **Time-sensitive macOS tests:** `omniroute M2-03-T3` and `c86-sustainability-retention` can fail at random on macOS CI runners.
- **Backups are never cleaned up automatically:** the backup folder only produces a size and count warning (#155); delete old backups yourself.
- **`auto status` receipt line:** if `apply-history.json` is not valid (for example after a hand edit), the line `Biên nhận apply gần nhất` shows `chưa có`. Never edit `apply-history.json` by hand; write manual operations to `manual-ops.log` instead.
