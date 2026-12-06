# Terms of Use, Operational Boundaries & Disclaimers

**Effective Date:** December 6, 2026  
**Last Updated:** December 6, 2026  
**Project:** RouterSync (`@routersync/*`) — Open-Source Local-First LLM Router & Agent Model Synchronization Tool  
**Repository:** [https://github.com/CThawngs/Router-Sync](https://github.com/CThawngs/Router-Sync)

> **Scope Notice:** This document describes software design and operational facts only. It is not legal advice and does not certify or claim compliance with any law or regulation.

---

## 1. Open-Source MIT License & Nature of the Software

1. **Free Open-Source Local Software (No Hosted Service or Storefront):** RouterSync is a free, open-source software toolkit executed locally on your own computer (`127.0.0.1` and local files) and distributed under the [MIT License](LICENSE). Neither this repository nor its documentation operates a hosted cloud service, paid API relay, user account system, subscription plan, or online storefront. There are **no fees, no paid tiers, and no payment processing**.
2. **MIT License Precedence:** Your permissions to copy, use, modify, merge, publish, distribute, and sublicense the RouterSync source code and packages are granted by the [MIT License](LICENSE). Nothing in this document restricts the copyright permissions granted by the MIT License; this document states operational facts, third-party service responsibilities, trademark non-affiliation facts, and standard warranty/liability disclaimers.

---

## 2. User Responsibility for Third-Party Provider Terms of Service

RouterSync connects from your local machine to third-party LLM routers (such as `9Router`, `OmniRoute`, and `LiteLLM`), AI coding agent harnesses (such as Claude Code, Codex, Antigravity, Cursor, DeepSeek Harness, Hermes Agent, OpenCode, OpenMausBot, and OpenClaw), and upstream model providers (such as OpenAI, Anthropic, Google, OpenRouter, Groq, Mistral, DeepSeek, Cohere, Fireworks, Together, SambaNova, Cerebras, NVIDIA, and Hugging Face) **using only the endpoints, credentials, and local files configured by you**.

When operating RouterSync:
1. **Sole Operator Responsibility:** You are solely responsible for reviewing, accepting, and abiding by the Terms of Service, Acceptable Use Policies, API usage rules, OAuth/session rules, and billing terms of every third-party provider, router, and client application you configure.
2. **Prohibited Credential & Quota Misuse:** Do not use RouterSync to share, pool, resell, or rotate API keys, OAuth tokens, or consumer subscription sessions in breach of an upstream provider's terms, to evade provider rate limits or bans, or to access endpoints with unauthorized credentials.
3. **Upstream Account Risk:** Using OAuth sessions or subscription credentials across third-party routers is governed entirely by the upstream provider's rules and may result in rate-limiting, API charges, or account suspension by that provider. The author and contributors of RouterSync have no control over and bear **zero responsibility or liability** for any upstream account suspension, ban, quota change, or billing charge.

---

## 3. Outbound Network Behavior, Caching & Interactive Write Gates

### 3.1 Zero-Token `GET` Catalog Queries & Outbound Guard
Unmodified RouterSync enforces `OutboundGuard` (`packages/core/src/cost/outbound-guard.ts`), which restricts routine automated network requests to user-configured `GET /models` catalog endpoints, allowlisted public model registries (`openrouter.ai`, `models.dev`, LiteLLM's MIT-licensed JSON on GitHub, Hugging Face public API), and vendor deprecation documentation URLs (`0` inference tokens), while blocking automated calls to chat, completion, responses, or embeddings endpoints.

### 3.2 Rate-Limit Hygiene & Non-Scraping Design
RouterSync uses conditional HTTP caching (`ETag` / `If-Modified-Since`) and minimum `tick` intervals (`15` minutes by default) to avoid redundant network traffic. When running or modifying RouterSync, operators should respect target server `robots.txt` rules, HTTP `429 Too Many Requests` / `Retry-After` responses, and published API rate limits, and must not repurpose the tool for unauthorized bulk scraping, denial-of-service traffic, or automated credential probing.

### 3.3 Human Confirmation on Interactive `TTY` & Pricing Metadata Facts
1. **Interactive `TTY` Confirmation for Writes:** RouterSync is local configuration synchronization software, not an unattended decision service. Direct CLI mutations to router databases or agent harness files (`sync --apply`, `rank --apply`, `undo --apply`, `rollback --write`, `apps apply --write`, `agents --apply`) require direct user confirmation on an interactive terminal (`process.stdin.isTTY` plus manual entry of `chạy`), or an explicit user-created local consent grant (`grant.json` / standing consent) when `freeze` is not active.
2. **Informational Catalog & Price Snapshots:** Model availability, deprecation dates, context window sizes, rankings, and pricing metadata read from external catalogs are best-effort informational snapshots. Upstream providers can change pricing, free-tier rules, or model availability at any time; verify current billing rates directly with your provider before running inference workloads.
3. **Opt-In Token-Spending Diagnostics:** Only manual diagnostic commands invoked with explicit flags (`routersync combos probe --yes-spend-tokens` or `routersync router watch --combo <name>`) send live test probes using your configured credentials, which may incur provider charges under your account.

---

## 4. Local Security Boundary & Pre-Write Backups

1. **Operator Responsibility & Local Backups:** Every write to a local router database or agent harness configuration file is performed at your own election and risk. RouterSync creates a verified pre-write SQLite backup (`PRAGMA integrity_check = ok`) before router writes, preserves existing backups on disk by default without automatic deletion unless explicit pruning is enabled by the project owner, and performs post-write serving-path read-backs. You remain responsible for maintaining independent backups of critical databases (`data.sqlite`, `storage.sqlite`) and configuration files.
2. **Same-OS-User Threat Boundary:** As documented in [`SECURITY.md`](SECURITY.md) and `docs/adr/ADR-C73-UNIFIED-WRITE-GATE.md`, RouterSync's unified write gate blocks accidental non-TTY writes, environment-variable bypasses, token replay, and cross-origin browser requests (`127.0.0.1` loopback + `Origin` validation). It **cannot** stop a process running under the **exact same operating system user account** from reading local files (`<STATE_DIR>/consent-signing.key`, router SQLite credentials) or opening a local pseudo-terminal (`PTY` / `ConPTY`). Do not execute untrusted code under the same OS user account that holds production credentials.

---

## 5. Lawful Operation Responsibility

RouterSync is a general-purpose local configuration utility. If you deploy, modify, or redistribute the Software, you alone are responsible for operating lawfully in your jurisdiction—including respecting unauthorized-access rules, third-party intellectual property rights, data-handling rules applicable to your own infrastructure, and applicable trade or export restrictions. Neither the Software nor this repository certifies or claims legal compliance for your environment.

---

## 6. Trademarks & Non-Affiliation Notice

1. **Third-Party Trademarks:** `9Router`, `OmniRoute`, `LiteLLM`, `OpenAI`, `Anthropic`, `Claude`, `Google`, `Gemini`, `Antigravity`, `Cursor`, `DeepSeek`, `OpenRouter`, `Groq`, `Mistral`, `Cohere`, `Hugging Face`, `OpenCode`, `OpenMausBot`, `Hermes`, and all other third-party product, company, and model names referenced in this repository belong to their respective owners. Nominative references in RouterSync identify technical interoperability targets only and imply **no affiliation, sponsorship, partnership, or endorsement**.
2. **Non-Affiliation with `routersync.com` and Hardware Router Vendors:** This open-source project (`CThawngs/Router-Sync`, npm scope `@routersync/*` — an **LLM API Router & AI Agent Model Catalog Synchronization CLI/MCP Toolkit**) is an independent developer project and is **not affiliated with, connected to, or endorsed by Bytelegion OÜ (`routersync.com`, developer of the consumer Wi-Fi / hardware travel router companion app) or Routersync Tecnologia**, nor any hardware networking router vendor (such as GL.iNet, OpenWrt, or ASUS).
3. **No Implied Trademark Grant:** The [MIT License](LICENSE) grants copyright permissions in the source code and documentation; it does not grant permission to use the project author's name (`CThawngs`) or project branding to misrepresent modified forks as official releases or imply endorsement.

---

## 7. Disclaimer of Warranties & Limitation of Liability

1. **"AS IS" AND "AS AVAILABLE" DISCLAIMER:** THE SOFTWARE, DOCUMENTATION, REGISTRY CATALOGS, AND RANKING RULES ARE PROVIDED **"AS IS"** AND **"AS AVAILABLE"**, WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE, ACCURACY OF MODEL PRICING OR DEPRECATION DATA, UNINTERRUPTED OPERATION, AND NONINFRINGEMENT, TO THE MAXIMUM EXTENT PERMITTED BY APPLICABLE LAW.
2. **LIMITATION OF LIABILITY:** TO THE MAXIMUM EXTENT PERMITTED BY APPLICABLE LAW, IN NO EVENT SHALL THE AUTHORS, MAINTAINERS, OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES, OR OTHER LIABILITY (INCLUDING, WITHOUT LIMITATION, DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL DAMAGES, UNEXPECTED LLM API OR TOKEN BILLING CHARGES, UPSTREAM ACCOUNT SUSPENSIONS OR RATE LIMITS, CORRUPTED ROUTER DATABASES OR AGENT CONFIGURATIONS, DATA LOSS, DOWNTIME, OR LOST PROFITS), WHETHER IN AN ACTION OF CONTRACT, TORT, OR OTHERWISE, ARISING FROM, OUT OF, OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGES.

---

## 8. Scope Disclaimer & Contact

This document describes software design and operational facts only. It is not legal advice and does not certify or claim compliance with any law or regulation.

- **General Repository, Trademark, or Licensing Questions:** Open an issue on [https://github.com/CThawngs/Router-Sync/issues](https://github.com/CThawngs/Router-Sync/issues).
- **Security Vulnerabilities:** Follow the private reporting instructions in [`SECURITY.md`](SECURITY.md).
