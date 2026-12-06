# Privacy & Local Data Handling Notice

**Effective Date:** December 6, 2026  
**Last Updated:** December 6, 2026  
**Project:** RouterSync (`@routersync/*`) — Open-Source Local-First LLM Router & Agent Model Synchronization Tool  
**Repository:** [https://github.com/CThawngs/Router-Sync](https://github.com/CThawngs/Router-Sync)

> **Scope Notice:** This document describes software design and operational facts only. It is not legal advice and does not certify or claim compliance with any law or regulation.

---

## 1. Plain-Language Technical Summary

RouterSync is a local-first, open-source command-line tool (`routersync`), loopback HTTP daemon (`127.0.0.1`), local web dashboard, and `stdio` Model Context Protocol (`MCP`) server distributed free of charge under the [MIT License](LICENSE).

- **Zero Author Servers & Zero Telemetry:** The author and maintainers of RouterSync do not operate any backend server, cloud relay, analytics endpoint, hidden telemetry pipeline, or crash-reporting service for the Software.
- **No Data Sent to the Author:** Running RouterSync never transmits personal data, prompts, completions, API keys, OAuth tokens, router SQLite databases, configuration files, IP addresses, or usage metrics to the author or maintainers.
- **Local Execution (`127.0.0.1` & Local Files):** Every catalog scan, verification pass, plan calculation, ranking preview, pre-write backup, and human-confirmed configuration or database write executes locally on your own computer under your operating system user account.
- **Zero-Token `GET` Catalog Requests Only by Default:** Routine network requests originate directly from your machine to the endpoints you configure (`GET /models` metadata queries and allowlisted public model catalogs, spending `0` inference tokens), unless you explicitly invoke an opt-in diagnostic probe (`routersync combos probe --yes-spend-tokens` or `routersync router watch --combo <name>`).
- **Interactive `TTY` Confirmation for Direct Writes:** Direct CLI database and configuration write commands require an interactive terminal (`process.stdin.isTTY`) and manual entry of the confirmation word (`chạy`), or an explicit user-created local consent grant.

---

## 2. Software Scope & Local Operational Architecture

This notice describes the open-source **RouterSync** workspace packages (`@routersync/cli`, `@routersync/core`, `@routersync/adapter-sdk`, `@routersync/adapter-9router`, `@routersync/adapter-omniroute`, `@routersync/daemon`, `@routersync/mcp-server`, `@routersync/sources`, and `@routersync/ui`) distributed via the project repository.

### 2.1 Local Custody of Files and Credentials
Because RouterSync executes locally on your hardware without any author-operated server receiving data:
- **Local Operator Control:** All configuration files, state directories, pre-write backups, logs, and third-party API credentials remain on your local storage device under your operating system permissions.
- **No Remote Custody by Maintainers:** Maintainers have no remote technical access to your local machine, local router databases, or upstream API accounts.

### 2.2 Public Repository Interactions on GitHub
If you choose to open an issue, pull request, discussion, or private security advisory on `https://github.com/CThawngs/Router-Sync`, **GitHub, Inc.** processes your GitHub account metadata and submitted text under [GitHub's Privacy Statement](https://docs.github.com/en/site-policy/privacy-policies/github-general-privacy-statement). Project maintainers read submitted issues and advisories solely to maintain the open-source codebase and address defects. **Never include API keys, bearer tokens, raw `.env` files, or unredacted personal filesystem paths in GitHub submissions.**

---

## 3. Local Memory & Disk Storage Facts

### 3.1 Data Read Into Volatile Process Memory
To synchronize and verify model lists, RouterSync reads local router databases (such as 9Router `data.sqlite` and OmniRoute `storage.sqlite`), local AI coding harness configuration files, and local environment variables configured on your machine:
- **API Keys & Provider Credentials:** Upstream API keys stored in your local router databases are read into volatile process memory only when needed to authenticate read-only `GET /models` catalog queries (or when you explicitly run `routersync combos probe --yes-spend-tokens`).
- **Non-Persistence of Secrets:** As documented in [`SECURITY.md`](SECURITY.md), RouterSync is designed never to write raw provider API keys, router client keys, `ROUTERSYNC_GRANT_SECRET` passphrases, or ephemeral daemon HMAC signing secrets into plans, snapshots, `status.json`, `verify-status.json`, `inbox.json`, `field-report` bundles, or log files.
- **Redaction in Local Diagnostics:** Error snippets from upstream HTTP responses are truncated, and token-shaped strings (`>= 28` characters), candidate keys, bearer headers, and personal OS home paths are masked before diagnostic output is persisted locally.

### 3.2 Files Written Locally on Your Device
RouterSync writes operational state only inside your local configuration and state directories (for example, `%APPDATA%\routersync` and `%LOCALAPPDATA%\routersync\backups` on Windows, `~/.config/routersync` on macOS/Linux, or the custom path configured via `ROUTERSYNC_STATE_DIR`):
- Declarative router and ranking configuration files (`config.yaml`, `ranking.yaml`).
- Cached public model catalogs, verification ledgers, and inbox notifications (`tick-catalog.json`, `status.json`, `verify-status.json`, `inbox.json`, `cost-ledger.json`, and ring-rotated `tick.log` archives capped at `5 x 5 MiB`).
- Pre-write SQLite backups (preserved on disk by default without automatic deletion unless explicit pruning is enabled by the operator), `scrypt`/HMAC-signed local consent grants (`grant.json`, `consent-signing.key`), and `apply-history.json` receipts.

All such files stay on your local storage medium unless you copy, sync, or share them yourself.

---

## 4. Outbound Network Connections

RouterSync enforces a runtime **Outbound Guard** (`packages/core/src/cost/outbound-guard.ts`) that blocks unlisted remote domains and blocks automated calls to LLM inference endpoints (`/v1/chat/completions`, `/v1/messages`, `:generateContent`, `/v1/responses`, `/v1/completions`, `/v1/embeddings`). Outbound network traffic from your local installation is limited to three categories:

| Destination Category | Trigger | What Leaves Your Machine | Applicable Third-Party Terms |
|---|---|---|---|
| **1. User-Configured Upstream LLM Providers & Local Routers** | `scan`, `verify`, `tick`, `live-check` (`GET /models` only), or manual `combos probe --yes-spend-tokens` | Standard HTTPS request headers, your network IP address, and the API key you configured for that provider to authenticate `GET /models` (or your explicit opt-in probe request). | Governed by the privacy policy and terms of service of each provider you configure (e.g., OpenAI, Anthropic, Google, OpenRouter, Groq, Mistral, DeepSeek, Cohere, etc.). |
| **2. Allowlisted Public Model Catalogs & Vendor Deprecation Pages** | `scan`, `verify`, `tick` | Unauthenticated HTTPS `GET` requests (IP address and standard user-agent / conditional `ETag` headers; `0` API keys and `0` user identifiers) to allowlisted hosts (`openrouter.ai`, `models.dev`, `raw.githubusercontent.com`, `huggingface.co`, and vendor deprecation documentation URLs in `registry/sources.yaml`). | Governed by the respective public website or API operator's terms. |
| **3. Optional User-Configured Webhooks** | `apply_plan` / `tick` alerts **only when a webhook URL is explicitly configured by you** (disabled by default) | Scrubbed JSON alert metadata (model/combo identifiers and status summaries; `0` credentials). | Governed by the destination webhook service you configured. |

### Loopback Daemon & Local Web UI (`127.0.0.1`)
When running `routersync daemon`, the HTTP server binds exclusively to the local loopback interface (`127.0.0.1`), sets no tracking cookies, serves fonts locally from bundled `@fontsource/*` assets (making zero requests to external font CDNs), and validates `Origin` headers on state-changing routes.

---

## 5. Summary of Local-First Design Facts

1. **Local Loopback & Filesystem Execution:** All CLI commands, background `tick` passes, MCP tool calls, and local dashboard views run directly on the user's machine (`127.0.0.1` and local files).
2. **No Author Backend or Hidden Analytics:** The codebase contains no telemetry SDK, no usage beacon, no remote feature-flag server, and no author-controlled network endpoint.
3. **Direct Client-to-Provider Connections:** When you configure an upstream LLM provider, HTTP `GET /models` requests travel directly from your machine to that provider's endpoint without passing through any intermediary operated by the project author.
4. **Interactive `TTY` Gate on Writes:** Direct configuration and router database mutations require human confirmation on an interactive terminal (`TTY`) or a locally stored, user-issued standing consent record, and can be halted at any time with `pnpm routersync freeze`.

---

## 6. How to Inspect, Export, or Delete Local Files

Because all RouterSync state resides on your own computer, you can inspect, back up, or delete local state directly through your operating system at any time:

1. **Stop Scheduled Tasks or Freeze Writes (Optional):**
   - Activate the local write kill-switch: `pnpm routersync freeze`
   - Remove any OS scheduled tasks (`Windows Task Scheduler`, `launchd`, `systemd`, or `cron`) configured on your machine.
2. **Delete Local Configuration, State & Backup Directories:**
   - **Windows (PowerShell):** Remove `%APPDATA%\routersync` and `%LOCALAPPDATA%\routersync` (or your custom `ROUTERSYNC_STATE_DIR` and local `config.yaml`).
   - **macOS / Linux (POSIX):** Remove `~/.config/routersync` (or your custom `ROUTERSYNC_STATE_DIR` and local `config.yaml`).
3. **Remove the Software:** Delete your cloned repository directory or uninstall the local `@routersync/*` packages via your package manager.

Deleting RouterSync's local directories removes RouterSync snapshots, pre-write backups, consent keys, cached catalogs, and local logs from your disk. Your external router databases (`9Router`, `OmniRoute`) and upstream provider accounts remain separate and untouched.

---

## 7. Intended Audience

RouterSync is a command-line infrastructure utility intended for software developers, system administrators, and operators managing local LLM routers and coding agents. The project does not operate user accounts or collect personal information from any user, including minors.

---

## 8. Updates, Scope Disclaimer & Contact

This document describes software design and operational facts only. It is not legal advice and does not certify or claim compliance with any law or regulation.

Updates to this document are committed publicly to [`PRIVACY.md`](PRIVACY.md) in the GitHub repository with a transparent `git log` history.

- **Public Documentation & Technical Questions:** Open an issue on [https://github.com/CThawngs/Router-Sync/issues](https://github.com/CThawngs/Router-Sync/issues) (never include personal data or credentials).
- **Sensitive Security or Secret-Handling Reports:** Report privately via GitHub's **Security -> Report a vulnerability** tab as described in [`SECURITY.md`](SECURITY.md).
