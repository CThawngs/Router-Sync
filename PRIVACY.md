# Privacy Policy

**Effective Date:** December 6, 2026  
**Last Updated:** December 6, 2026  
**Project:** RouterSync (`@routersync/*`) — Open-Source Local-First LLM Router & Agent Model Synchronization Tool  
**Repository:** [https://github.com/CThawngs/Router-Sync](https://github.com/CThawngs/Router-Sync)

---

## 1. Executive Summary (Plain-Language Overview)

RouterSync is a **100% local-first, open-source command-line tool (`routersync`), loopback daemon (`127.0.0.1`), local web dashboard, and stdio Model Context Protocol (`MCP`) server** distributed free of charge under the [MIT License](LICENSE).

- **Zero Telemetry & Zero Author Servers:** The author and maintainers of RouterSync **do not operate any central backend, cloud relay, analytics server, telemetry pipeline, or crash-reporting service** for the Software.
- **Zero Collection of Personal Data or Secrets:** We **never** collect, receive, transmit, store, rent, sell, or share your personal data, prompts, completions, API keys, OAuth credentials, router SQLite databases, configuration files, IP addresses, or usage metrics.
- **100% Local Execution:** Every scan, verification, plan computation, ranking preview, backup snapshot, and human-approved database or configuration write occurs **exclusively on your own device** under your operating system user account.
- **Direct Outbound Requests Only Under Your Control:** Network requests made by RouterSync originate directly from your machine to:
  1. The upstream LLM providers and local routers that **you** configure (strictly `GET /models` metadata queries by default, or explicit opt-in probes when you pass `--yes-spend-tokens`).
  2. Publicly accessible model catalog and official deprecation documentation endpoints listed in the canonical outbound allowlist (`registry/sources.yaml` and `registry/providers.yaml`), without sending any user credentials or personal identifiers.
  3. Optional notification webhook URLs only if **you** explicitly configure them.

---

## 2. Scope & Role Under Data Protection Laws

This Privacy Policy applies to the open-source **RouterSync** software packages (`@routersync/cli`, `@routersync/core`, `@routersync/adapter-sdk`, `@routersync/adapter-9router`, `@routersync/adapter-omniroute`, `@routersync/daemon`, `@routersync/mcp-server`, `@routersync/sources`, and `@routersync/ui`) and documentation distributed via the official GitHub repository.

### 2.1 Self-Hosted Local Software (No Controller / Processor Relationship)
Because RouterSync runs entirely on your local hardware without transmitting any information back to the author or maintainers:
- **You (the User / Operator)** retain exclusive custody and control over all local configuration files, state directories, snapshots, logs, and third-party API credentials on your device.
- **The Author and Maintainers** do not determine the purposes or means of processing any personal data stored on your machine and do not process data on your behalf. Accordingly, for local software execution, the author and maintainers are **neither a Personal Data Controller nor a Personal Data Processor** under Vietnam's Law on Personal Data Protection (Law No. 91/2025/QH15) and Decree No. 13/2023/NĐ-CP, the EU/UK General Data Protection Regulation (GDPR), the California Consumer Privacy Act / California Privacy Rights Act (CCPA/CPRA), or equivalent global privacy laws.

### 2.2 Voluntary Community Interactions on GitHub
If you voluntarily open an issue, pull request, discussion, or private security advisory on the public GitHub repository (`https://github.com/CThawngs/Router-Sync`), **GitHub, Inc.** processes your GitHub account username, public profile metadata, and submitted text as an independent data controller under [GitHub's Privacy Statement](https://docs.github.com/en/site-policy/privacy-policies/github-general-privacy-statement). Project maintainers review such public or security-advisory submissions solely to maintain the open-source project, respond to bug reports, and remediate vulnerabilities. **Never include API keys, bearer tokens, raw `.env` files, or unredacted personal filesystem paths in GitHub submissions.**

---

## 3. Technical Data Handling & Local Storage Architecture

### 3.1 Data Read Into Volatile Process Memory Only
To perform model catalog synchronization and health verification, RouterSync reads local router databases (such as 9Router `data.sqlite` and OmniRoute `storage.sqlite`), local AI coding harness configuration files, and local environment variables configured by you:
- **API Keys & Provider Credentials:** Upstream API keys stored in your local router databases are read into volatile process memory solely when required to call read-only `GET /models` endpoints (or when you explicitly run `routersync combos probe --yes-spend-tokens`).
- **Strict Non-Persistence of Secrets:** As documented in [`SECURITY.md`](SECURITY.md), RouterSync **never** writes raw provider API keys, router client keys, `ROUTERSYNC_GRANT_SECRET` passphrases, or ephemeral daemon HMAC signing secrets into plans, snapshots, `status.json`, `verify-status.json`, `inbox.json`, `field-report` bundles, or log files.
- **Automatic Redaction & Scrubbing:** Error snippets from upstream HTTP responses are truncated, and token-shaped substrings (`>= 28` characters) as well as personal OS home paths are automatically masked before diagnostic output is written locally.

### 3.2 Data Stored Locally on Your Device
RouterSync writes operational state exclusively inside your local configuration and state directories (for example, `%APPDATA%\routersync` on Windows or `~/.config/routersync` on macOS/Linux, or the custom path set in `ROUTERSYNC_STATE_DIR`):
- Declarative router and ranking rules (`config.yaml`, `ranking.yaml`).
- Cached public model catalogs, verification ledgers, and inbox notifications (`tick-catalog.json`, `status.json`, `verify-status.json`, `inbox.json`, `cost-ledger.json`, rotated local logs up to 5 MiB).
- Pre-write router step-list backup snapshots, `scrypt`/HMAC-verified standing consent grants (`grant.json`, `consent-signing.key`), and tamper-evident apply receipts (`apply-history.json`).

All such files remain strictly on your local storage medium unless you copy, sync, or share them yourself.

---

## 4. Outbound Network Connections & Third-Party Services

RouterSync enforces a runtime **Outbound Guard** (`packages/core/src/cost/outbound-guard.ts`) that blocks unlisted remote domains and forbids automated calls to paid LLM inference endpoints (`/v1/chat/completions`, `/v1/messages`, `:generateContent`, `/v1/responses`, `/v1/completions`, `/v1/embeddings`). Network traffic generated by your local installation is limited to three categories:

| Destination Category | Trigger | What Leaves Your Machine | Applicable Privacy Terms |
|---|---|---|---|
| **1. Configured Upstream LLM Providers & Local Routers** | `scan`, `verify`, `tick`, `live-check` (`GET /models` only), or manual `combos probe --yes-spend-tokens` | Standard HTTPS request headers, your network IP address, and the API key you configured for that specific provider to authenticate `GET /models` (or your explicit probe request). | Governed solely by the Privacy Policy and Terms of Service of each provider you configure (e.g., OpenAI, Anthropic, Google, OpenRouter, Groq, Mistral, DeepSeek, Cohere, etc.). |
| **2. Public Model Catalogs & Official Deprecation Docs** | `scan`, `verify`, `tick` | Unauthenticated HTTPS `GET` requests (IP address and standard user-agent/conditional `ETag` headers; **zero API keys and zero personal data**) to allowlisted hosts (`openrouter.ai`, `models.dev`, `raw.githubusercontent.com`, `huggingface.co`, and official vendor deprecation pages). | Governed by the respective public website/API operator's privacy policy (OpenRouter, GitHub, Hugging Face, etc.). |
| **3. Optional User-Configured Webhooks** | `apply_plan` / `tick` alerts **only when a webhook URL is explicitly configured by you** (disabled by default) | Sanitized JSON alert metadata (model/combo identifiers and status summaries; **zero credentials**). | Governed by the destination webhook service you configured. |

### Loopback Daemon & Local UI (`127.0.0.1`)
When running `routersync daemon`, the HTTP server binds exclusively to the local loopback interface (`127.0.0.1`), uses no third-party tracking cookies, loads fonts locally from bundled `@fontsource/*` packages (zero calls to external font CDNs such as Google Fonts), and enforces strict `Origin` header validation.

---

## 5. Compliance with Vietnamese & International Privacy Laws

### 5.1 Socialist Republic of Vietnam (Law No. 91/2025/QH15 & Decree No. 13/2023/NĐ-CP)
In accordance with Vietnam's **Law on Personal Data Protection (Law No. 91/2025/QH15, effective January 1, 2026)** and the foundational principles established under **Decree No. 13/2023/NĐ-CP**:
1. **Transparency & Purpose Limitation:** RouterSync operates transparently as an offline/local-first software tool. No hidden background collection, behavioral tracking, or unauthorized personal data processing exists in the codebase.
2. **Strict Prohibition on Data Trading:** Neither the Software nor its maintainers buy, sell, rent, or unlawfully transfer personal data in any form.
3. **Cross-Border Data Transfers:** The author and maintainers perform **zero cross-border transfers of personal data**. When you configure an international LLM API provider on your own device, your local client communicates directly with that provider at your sole instruction and consent.
4. **Full Exercise of Data Subject Rights Locally:** You hold direct, immediate technical sovereignty over all data on your device — including the right to know, inspect, export, rectify, restrict, object to processing (via `routersync freeze` or stopping scheduled tasks), and permanently erase all local state at any time without needing permission from the author (see Section 6).

### 5.2 European Union (EEA) & United Kingdom (EU GDPR & UK GDPR)
In alignment with **Regulation (EU) 2016/679 (GDPR)** and the **UK GDPR / Data Protection Act 2018**:
- **Data Protection by Design and by Default (Article 25) & Data Minimization (Article 5(1)(c)):** RouterSync is architected so that personal data and API credentials never leave your local environment to reach the author, and web UI assets (including typography) are self-hosted inside the local bundle rather than fetched from third-party CDNs.
- **No International Transfers by Author (Chapter V):** Because no personal data is transmitted to the author, no controller-to-processor or international data transfer to the author takes place.
- **Rights under Articles 15–22:** For local data, you exercise access, rectification, portability, restriction, and erasure directly on your local filesystem. For voluntary contributions or issues posted on GitHub, data subject requests may be exercised directly through GitHub's privacy portal or by editing/deleting your GitHub issue/comment.

### 5.3 United States & California (CCPA / CPRA & State Privacy Laws)
Under the **California Consumer Privacy Act**, as amended by the **California Privacy Rights Act (Cal. Civ. Code § 1798.100 et seq.)**, and applicable state privacy statutes (including Virginia VCDPA, Colorado CPA, Connecticut CTDPA, and Texas TDPSA):
- **Categories Collected:** Zero categories of Personal Information or Sensitive Personal Information are collected by the author from your use of the Software.
- **No Sale or Sharing:** We **do not "sell"** Personal Information and **do not "share"** Personal Information for cross-context behavioral advertising, nor do we engage in automated profiling of consumers.

### 5.4 Asia-Pacific & Global Frameworks (Singapore PDPA, Japan APPI, Brazil LGPD, Canada PIPEDA)
RouterSync adheres to internationally recognized privacy principles across jurisdictions — including **Singapore's Personal Data Protection Act (PDPA)**, **Japan's Act on the Protection of Personal Information (APPI)**, **Brazil's Lei Geral de Proteção de Dados (LGPD)**, and **Canada's PIPEDA** — by ensuring zero covert collection, local user consent before state changes, secret redaction in diagnostics, and complete local erasability.

---

## 6. How to Inspect, Export, or Permanently Delete Local Data

Because all RouterSync state resides on your own computer, you can inspect or permanently erase all stored data at any time:

1. **Disable Scheduled Runs or Freeze Writes (Optional):**
   - Activate the write kill-switch: `pnpm routersync freeze`
   - Remove any OS scheduled tasks (`Windows Task Scheduler`, `launchd`, `systemd`, or `cron`) that you configured using `examples/schedule/`.
2. **Delete Local Configuration & State Directories:**
   - **Windows (PowerShell):** Remove `%APPDATA%\routersync` (or your custom `ROUTERSYNC_STATE_DIR` and local `config.yaml`).
   - **macOS / Linux (POSIX):** Remove `~/.config/routersync` (or your custom `ROUTERSYNC_STATE_DIR` and local `config.yaml`).
3. **Remove the Software:** Delete your cloned repository folder or uninstall the local `@routersync/*` packages via your package manager.

Note: RouterSync's pre-write snapshots reside inside your local RouterSync state directory; deleting that directory removes all RouterSync snapshots, consent keys, cached catalogs, and history logs permanently from your disk. Your external router databases (`9Router`, `OmniRoute`) and upstream provider accounts remain untouched and subject to their own deletion procedures.

---

## 7. Children's Privacy

RouterSync is a technical developer utility intended for software engineers, system administrators, and AI infrastructure operators. We do not knowingly solicit or collect any personal information from children under 16 years of age (or the applicable age of digital consent under local law, including Vietnam's Law on Personal Data Protection and Law on Children, US COPPA, and EU/UK GDPR).

---

## 8. Changes to This Privacy Policy & Contact

Any updates to this Privacy Policy will be committed publicly to [`PRIVACY.md`](PRIVACY.md) in the official GitHub repository with an updated **Last Updated** date and transparent version history in `git log`.

For questions regarding this Privacy Policy or privacy-related code inquiries:
- **Public Privacy & Documentation Questions:** Open an issue on [https://github.com/CThawngs/Router-Sync/issues](https://github.com/CThawngs/Router-Sync/issues) (do not include personal data or credentials).
- **Sensitive Security or Data-Exposure Vulnerabilities:** Report privately via GitHub's **Security -> Report a vulnerability** tab as detailed in [`SECURITY.md`](SECURITY.md).
