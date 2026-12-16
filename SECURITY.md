# Security Policy

## 1. Supported Versions & v1.0 Security Scope

| Version | Supported | Default Posture |
|---|---|---|
| `1.2.x` / `1.1.x` | Yes | Read-only by default (`scan`, `plan`, `status`, `doctor`, `verify`, `tick`, `combos stale`, `apps inspect`, `apps drift`, `live-check`, `field-report`, `add-plan` and `apply-plan` without `--apply`, loopback daemon, and 28 read-only MCP tools out of 31 total). All write paths fail closed without explicit human TTY authorization (`R5` integer confirmation + `chạy`) or HMAC-validated standing consent / path-bound `ApprovalToken` (`propose` / `auto-safe`) and respect the instant `freeze` kill-switch. |
| `1.0.0` | Yes | Read-only by default (`scan`, `plan`, `status`, `doctor`, `verify`, `tick`, `combos stale`, `apps inspect`, `apps drift`, `live-check`, `field-report`, loopback daemon, and 27 read-only MCP tools out of 29 total). All write paths fail closed without explicit human authorization or cryptographically verified standing consent (`propose` / `auto-safe`) and respect the instant `freeze` kill-switch. |
| `0.1.0` | Unreleased diagnostic snapshot | Read-only diagnostic baseline (`< 1.0.0`, superseded by `1.0.0`). |

### Read-Only Default Surface & Controlled MCP Surface

- **CLI observation & planning:** `routersync scan`, `routersync status`, `routersync doctor`, `routersync plan`, `routersync verify`, `routersync tick` (default unconsented posture), `routersync combos stale`, `routersync apps inspect`, `routersync apps drift`, `routersync live-check`, and `routersync field-report` open router SQLite databases in read-only mode and make zero inference calls (`GET /models` and public catalogues only; `routersync combos probe` defaults to dry-run unless `--yes-spend-tokens` is explicitly passed).
- **Runtime Outbound & Zero-Inference Guard:** `packages/core/src/cost/outbound-guard.ts` enforces a canonical HTTPS domain allowlist (`registry/sources.yaml` and `registry/providers.yaml`) and throws `OutboundGuardError('FORBIDDEN_LLM_ENDPOINT')` before `fetch` executes if any automated workflow attempts to call a chat, completion, responses, or embeddings endpoint.
- **S1 Loopback Daemon:** `routersync daemon` binds strictly to `127.0.0.1` (never `0.0.0.0`) and enforces an `Origin` allowlist on state-changing HTTP endpoints to block cross-site browser requests (CSRF / DNS-rebinding defense; see `docs/security/`).
- **MCP Server (31 Tools):** `packages/mcp-server` exposes **31 tools**: 28 read-only diagnostic/scheduling/cost/intent tools (including `optimize_combo_for_intent` and `daily_digest_report`, which write nothing and call no LLM), ledger-append `tick_if_due`, official-domain-verified `submit_research` (writes research evidence ledger only after allowlisted HTTPS provenance checks), and controlled `apply_plan` — which enforces an **8-Gate Fail-Closed Pipeline** (`WRITE_FROZEN` kill-switch check, canonical `planHash` recomputation, standing consent / single-use `ApprovalToken` verification with `'off'` veto, `os.tmpdir()` sandbox deep-realpath check, invariants `I1..I8`, atomic snapshot -> write -> serving-path read-back -> unconditional auto-rollback on mismatch, HMAC-signed `apply-history.json` receipt, and sanitized inbox/webhook alert).

### Trust Boundaries

- **Same-OS-user local process vs external origins:** Local files owned by the current OS user (`config.yaml`, `ranking.yaml`, router SQLite databases, `<STATE_DIR>/consent-signing.key`) sit inside the same-OS-user boundary, whereas browser pages (`Origin` headers), LAN/remote network peers, upstream provider HTTP responses, model IDs, and deprecation notices are treated as untrusted input. Consequently, the unified write gate prevents accidental writes, `ROUTERSYNC_ALLOW_LIVE_*` env inheritance, direct adapter bypasses, and token replay, but **cannot** stop a deliberate process running as the **same OS user** from reading `<STATE_DIR>/consent-signing.key` or spawning a `PTY`/`ConPTY` (`isTTY === true`) to spoof confirmation (see [`docs/adr/ADR-C73-UNIFIED-WRITE-GATE.md`](docs/adr/ADR-C73-UNIFIED-WRITE-GATE.md) §3 for the honest threat model and unimplemented OS-keystore / ACL / out-of-band mitigation design).
- **Mandatory human-gated write paths:** RouterSync refuses unattended or piped writes across every write mechanism unless backed by explicit human action:
  1. **Interactive TTY + Confirmation Word:** `routersync sync --apply`, `routersync undo --apply`, `routersync rank --apply`, and `routersync rollback --write` require an interactive `TTY` (`process.stdin.isTTY`) plus manual entry of the confirmation word (`chạy`), preceded by a database snapshot and followed by serving-path read-back.
  2. **Scoped Maintain `GrantFile` (`ROUTERSYNC_GRANT_SECRET`):** `routersync maintain authorize` and `routersync maintain apply` (`docs/adr/ADR-MAINTAIN-02-apply-grant-lifecycle.md`) enforce combo allowlists, refuse `--yes` bypasses, derive verification material with `scrypt`, and verify a time-bounded HMAC-SHA256 `GrantFile` (`grant.json`) before touching target combos.
  3. **Daemon Single-Use HMAC `ApprovalToken` & Controlled MCP `apply_plan`:** `POST /api/v1/changes/approve` and MCP `apply_plan` enforce exact `planHash` binding, standing consent or constant-time HMAC-SHA256 signature verification (`<nonceHex>.<sigHex>`), strict TTL expiry, single-use nonce consumption (`token_already_consumed` on replay), and instant `routersync freeze` veto.
  4. **Unified Router & Harness Write Gate (`WriteAuditContext` + `executeGuardedRouterWriteSync`):** `packages/core/src/consent/write-gate.ts` enforces non-forgeable authorization context, pre-write snapshots, serving-path read-back, and two-phase HMAC `apply-history.json` receipts across every router and harness write path.

---

## 2. What RouterSync NEVER Writes to Disk

RouterSync enforces a strict data-minimization contract across state files, plans, snapshots, logs, npm tarballs, and `evidence/*` branches (see also [`PRIVACY.md`](PRIVACY.md)). RouterSync **NEVER writes to disk**:

1. **Raw provider API keys or router client credentials** read from 9Router or OmniRoute SQLite databases (`apiKeys`, `apiKeys.key`, `provider_connections` secrets, or bearer credentials). Keys are read into memory only when needed for read-only `GET /models` or authorized probes and are never serialized into plans, `status.json`, `verify-status.json`, or logs.
2. **Plaintext `ROUTERSYNC_GRANT_SECRET` passphrases:** `grant.json` persists only a random `salt`, `scrypt` digest, scoped combo metadata, timestamps, and HMAC `mac` — never the raw secret.
3. **Daemon ephemeral HMAC signing keys or raw `ApprovalToken` secrets:** The daemon's ephemeral session signing key (`signingKey`) lives strictly in process memory and is excluded from JSON serialization and disk state.
4. **Unredacted upstream HTTP error bodies or long token-like substrings (`>= 28` characters):** `routersync combos probe`, `field-report`, `inbox.json`, `status.json`, and evidence transcripts truncate error snippets and mask token-shaped strings and local filesystem paths before output.
5. **`.env` files, personal OS home paths, OS usernames, machine hostnames, or private local provider names** in git-tracked repository files, publishable `@routersync/*` tarballs, or `evidence/*` git refs (only `.env.example` with safe loopback placeholder URLs is tracked).

---

## 3. Automated Multi-Surface Security Auditing

Every commit, tarball, and evidence package is guarded by automated checks:

- **Pre-commit & CI static guards:** `tools/guard/no-secrets.mjs`, `tools/guard/no-personal-paths.mjs`, and `tools/guard/no-evidence-in-main.mjs` run during `pnpm lint` and git hooks (`pnpm hooks:install`).
- **Multi-surface auditor & write-gate checklist:** `tools/agent/security-audit.mjs` (covered by `test/agent/security-audit.node.test.mjs`) audits:
  1. Tracked and non-ignored repository files (`repo-files`), `.env` leakage, and K6.2 git publish rules.
  2. All `evidence/*` git refs without working-tree checkout (`evidence-refs`).
  3. All publishable `@routersync/*` npm tarballs (`tarballs`).
  4. Recent public GitHub Actions workflow logs when invoked with `--with-ci-logs` (`ci-logs`).
  5. Programmatic fail-closed router write gates (`grant`, `approval-token`, and `unified-write-gate`) in isolated `os.tmpdir()` fixtures (`write-gates`), reporting sanitized findings without ever echoing matched secret or personal substrings.

---

## 4. Reporting a Vulnerability & Coordinated Disclosure Safe Harbor

We take security, data protection, and secret hygiene seriously. If you discover a potential vulnerability (especially regarding secret leakage, API key handling, outbound guard bypasses, or unintended write operations), please report it responsibly:

1. **Do not** create a public GitHub issue, pull request, or discussion containing exploit details.
2. Use GitHub's private vulnerability reporting: open this repository's **Security** tab and choose **Report a vulnerability** (`https://github.com/CThawngs/Router-Sync/security/advisories/new`). That channel is strictly private between you and the maintainers.
3. If private reporting is temporarily unavailable, open a regular issue containing only a generic, non-technical category notice (no proof-of-concept, no credentials, no personal data) and request a private disclosure channel.
4. Include detailed reproduction steps on local synthetic fixtures, environment information, and sanitized logs (ensure all API keys, bearer tokens, and personal paths are completely redacted).
5. **Response Target:** You will receive an acknowledgment within **48 hours**, followed by remediation status updates and coordinated disclosure credit (if desired) once resolved.
6. **Good-Faith Security Research Safe Harbor:** Good-faith vulnerability research conducted solely on **your own local installations and synthetic test fixtures** — without accessing third-party accounts, disrupting external services, violating provider Terms of Service, or publicly exposing unpatched exploits — is welcomed by the project maintainers and will not be treated by the project author as a breach of [`TERMS.md`](TERMS.md).

For data-handling and acceptable-use policies, please also review [`PRIVACY.md`](PRIVACY.md) and [`TERMS.md`](TERMS.md). Thank you for helping keep RouterSync and its community secure!
