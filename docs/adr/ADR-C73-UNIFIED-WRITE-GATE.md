# ADR-C73: Unified Write Gate, Scoped Approval Token, and Honest Threat Model

- **Status:** Accepted (C73 Stage 2; updated in C74 §4.1 for Honest Same-OS-User Threat Model)
- **Date:** 2026-12-04
- **Scope:** `@routersync/adapter-sdk`, `@routersync/core`, `@routersync/adapter-9router`, `@routersync/adapter-omniroute`, `@routersync/cli`, `@routersync/mcp-server`

---

## 1. Context and Root Cause of the Prior Bypass

Prior to C73, RouterSync enforced human approval and audit receipts unevenly across three distinct write surfaces:

1. **Daemon approval endpoint (`packages/daemon/src/handlers/approval.ts`) and MCP `apply_plan` Gate 3:**
   - PR `#107` and earlier Phase 3b work introduced HMAC-SHA256 `ApprovalToken` records (`<64hex>.<64hex>`) persisted in `<STATE_DIR>/approval-tokens.json` and signed with `<STATE_DIR>/consent-signing.key`.
   - However, token verification was performed only at the outer HTTP handler (`approval.ts`) or MCP tool wrapper (`apply-plan.ts`), not inside the underlying storage writers themselves.
2. **Router SQLite adapters (`OmniRouteAdapter.applyPlan` / `rollback` and `NineRouterAdapter.applyPlan` / `rollback`):**
   - PR `#105` (C71 P0-1) added `WriteAuditContext` and two-phase intent receipts (`appendApplyReceipt` before opening SQLite, `completeApplyReceipt` after read-back) to the three narrow CLI helpers in `packages/cli/src/sync/write.ts`, but left `adapter.applyPlan()` and `adapter.rollback()` without a required `WriteAuditContext` parameter.
   - Direct callers of `adapter.applyPlan()` passed `{ allowLiveDbWrite: true }` and relied on `assertWritePathAllowed` / `assertControlledWriteSandbox`, which accepted static process tokens or environment flags (`ROUTERSYNC_ALLOW_LIVE_ROUTER_WRITE=1`) without consuming an HMAC-signed `ApprovalToken` bound to `(planHash, target)`.
3. **Harness configuration writers (`HarnessWriteAdapter.apply` / `rollback` and `packages/mcp-server/src/harness-apply.ts`):**
   - `packages/cli/src/apps/write-adapter.ts` and a parallel AST writer copy in `packages/mcp-server/src/harness-apply.ts` checked `assertHarnessWriteSandboxAllowed` / `assertControlledWriteSandbox`.
   - Whenever `ROUTERSYNC_ALLOW_LIVE_HOME_WRITE=1` was present in `process.env`, a direct programmatic call to `adapter.apply()` or `applyHarnessPlanActionsSafe()` could mutate a non-`os.tmpdir()` harness configuration file without an HMAC `ApprovalToken` and without opening a pre-write intent receipt in `apply-history.json`.

---

## 2. Decision: Single Choke-Point Write Gate and Scoped Consent Token

### 2.1. Mandatory `WriteAuditContext` on Every Writer Contract
`WriteAuditContext` is promoted to `@routersync/adapter-sdk` and required on every mutating method:
- `RouterAdapter.applyPlan(plan: Plan, audit: WriteAuditContext): Promise<ApplyResult>`
- `RouterAdapter.rollback(snapshot: Snapshot, audit: WriteAuditContext): Promise<boolean>`
- `HarnessWriteAdapter.apply(options: HarnessApplyOptions, audit: WriteAuditContext): Promise<HarnessApplyResult>`
- `HarnessWriteAdapter.rollback(options: HarnessRollbackOptions, audit: WriteAuditContext): Promise<HarnessRollbackResult>`
- `applyStepRemovals`, `applyStepReordering`, and `restoreCombosFromBackup` in `packages/cli/src/sync/write.ts`, plus the shared harness writer used by `@routersync/mcp-server`.

Every writer invokes `requireWriteAuditContext(audit)` before any file read/write or SQLite connection open. Missing or blank `operation`, `planHash`, `source`, `build`, `stateDir`, or `approvalToken` fails closed immediately (`0` bytes changed, `0` SQLite handles opened).

### 2.2. Scoped Single-Use Consent Proof (`ApprovalToken`)
Environment variables (`ROUTERSYNC_ALLOW_LIVE_HOME_WRITE=1`, `ROUTERSYNC_ALLOW_LIVE_ROUTER_WRITE=1`, `ROUTERSYNC_LIVE_WRITE_TOKEN`) are **never** accepted as authorization for any write. Every write gate accepts **only** a valid, unconsumed HMAC-SHA256 `ApprovalToken` (`<64hex>.<64hex>`) signed with `<stateDir>/consent-signing.key`, bound to `(planHash, allowedTargets)`, and consumed atomically on use:

- **Production issuance (`issueInteractiveApprovalToken`):** Mints a live-capable token when running on an interactive terminal (`process.stdin.isTTY === true && process.stdout.isTTY === true`) after explicit operator confirmation (or from an existing HMAC-authenticated standing-consent `'auto-safe'` / daemon human approval record). Non-TTY piped callers are rejected.
- **Automated test sandbox issuance (`issueSandboxTestApprovalToken`):** Mints a `sandboxOnly: true` token only after verifying via `resolveDeepCanonicalPath` that **both** `stateDir` **and** every target file path reside strictly inside `os.tmpdir()` and do not alias any live router database or `bots.json` / `routines.json`. If either `stateDir` or any target path points outside `os.tmpdir()`, issuance throws `SANDBOX_OUTSIDE_TMPDIR` immediately; during consumption, `sandboxOnly` tokens are also rejected if presented against any path outside `os.tmpdir()`.

### 2.3. Two-Phase HMAC Intent Receipt Inside the Gate
Inside `executeGuardedRouterWrite` and `executeGuardedHarnessWrite` (`packages/core/src/consent/write-gate.ts`):
1. **Pre-flight fail-closed checks:** Validate `WriteAuditContext`, reject emergency freeze (`readFreezeState(stateDir).frozen`), reject forbidden runtime files (`bots.json`, `routines.json`), validate `apply-history.json` HMAC integrity if present (`CONSENT_HMAC_INVALID` aborts before touching target files), and atomically verify + consume `audit.approvalToken` against `(audit.planHash, targets)`.
2. **Phase 1 (Intent Receipt before I/O):** Append one `ApplyHistoryReceipt` per target with `success: false`, `readBackVerified: false`, and mandatory provenance (`build`, `operation`, `source`, and dynamically derived `sourceOrigin`: `'verified'` for human-backed tokens, `'unverified'` for `sandboxOnly` test tokens) **before** opening SQLite or writing target files.
3. **Mutation + Read-Back + Auto-Rollback:** Execute `BEGIN IMMEDIATE` SQLite write or `.routersync.bak` + atomic file write, verify post-write state, and auto-rollback on mismatch.
4. **Phase 2 (Receipt Completion):** Call `completeApplyReceipt` on the same `receiptId`, leaving **1** complete HMAC-protected receipt per target write in `apply-history.json`.

---

## 3. Honest Threat Model (C74 §4.1)

Because RouterSync runs locally on the operator's workstation, `ApprovalToken` is a **cooperative safety and provenance rail within the user's trust boundary**, **not** a cryptographic barrier against a hostile or determined process running as the same OS user.

### 3.1. What the Unified Write Gate Blocks
- **Accidental or unattended writes** caused by non-interactive scripts, background cron/tick jobs, or MCP tool calls without an approved `(planHash, target)` token.
- **Environment-variable inheritance bypasses** (`ROUTERSYNC_ALLOW_LIVE_HOME_WRITE=1`, `ROUTERSYNC_ALLOW_LIVE_ROUTER_WRITE=1`, `ROUTERSYNC_LIVE_WRITE_TOKEN`), which previously unlocked internal adapters if inherited by a child process.
- **Direct adapter or helper bypasses** (`adapter.apply()`, `adapter.applyPlan()`, `applyStepRemovals()`) called without a complete `WriteAuditContext` or without recording a two-phase HMAC receipt in `apply-history.json`.
- **Token replay and scope confusion:** reusing a consumed single-use token, applying a token to a different `planHash`, or applying a `sandboxOnly` (`os.tmpdir()`) token against live home/router paths.

### 3.2. What the Unified Write Gate Does NOT Block
- **Deliberate same-OS-user key access or direct file mutation:** Any process running under the **same OS user** already shares OS file permissions with RouterSync. Such a process can read `<STATE_DIR>/consent-signing.key` directly from disk to self-sign an HMAC `ApprovalToken` into `<STATE_DIR>/approval-tokens.json`, or bypass RouterSync altogether and open the user's SQLite/YAML/JSON files directly.
- **Pseudo-terminal (`PTY` / `ConPTY`) confirmation spoofing:** A local process running as the same OS user can allocate a pseudo-terminal (`node-pty`, Python `pty`, or Windows `ConPTY`) so `process.stdin.isTTY === true && process.stdout.isTTY === true`, spawn the CLI inside it, and programmatically send the confirmation word (`chạy`).

### 3.3. Mitigation Design for Stronger Isolation (Design Only — Not Implemented Yet)
Closing the same-OS-user gap requires moving trust outside flat user-writable files and terminal streams. The following three-layer architecture is **documented as future design only (not implemented in v1.0.x)**:

1. **OS Keystore with User-Presence Gate:** Move the HMAC signing key (or asymmetric private key) out of `<STATE_DIR>/consent-signing.key` into an OS-protected keystore (`Windows DPAPI / Credential Manager` with prompt protection, `macOS Keychain` with `kSecAccessControlUserPresence`, or `Linux Secret Service`), or a privileged broker service so unprivileged agent processes cannot read raw key bytes from disk.
2. **Separate OS Principal & Filesystem ACLs:** Run AI coding agents under a dedicated unprivileged OS account or sandbox container that lacks read/write ACLs on `<STATE_DIR>`, `<APPDATA>/9router`, `~/.omniroute`, and primary harness configurations, exposing only the read-only MCP socket/pipe.
3. **Out-of-Band Human Presence Challenge:** Replace in-band terminal `stdin`/`stdout` confirmation (`isTTY`) with an out-of-band confirmation channel that a `PTY`/`ConPTY` child cannot synthesize — such as a native OS desktop dialog owned by a separate broker session or a WebAuthn / FIDO2 hardware user-verification tap.
