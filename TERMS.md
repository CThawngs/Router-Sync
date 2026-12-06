# Terms of Service, Acceptable Use & Legal Disclaimers

**Effective Date:** December 6, 2026  
**Last Updated:** December 6, 2026  
**Project:** RouterSync (`@routersync/*`) — Open-Source Local-First LLM Router & Agent Model Synchronization Tool  
**Repository:** [https://github.com/CThawngs/Router-Sync](https://github.com/CThawngs/Router-Sync)

---

## 1. Nature of the Software & Relationship to the MIT License

1. **100% Free Open-Source Software (No Commercial SaaS or Online Sales):** RouterSync is a free, open-source, locally executed software toolkit distributed under the [MIT License](LICENSE). Neither this repository nor its documentation constitutes an e-commerce storefront, paid cloud service, subscription platform, or paid API relay. There are **no fees, no paid tiers, no user accounts, no shopping cart, and no online ordering or payment processing**.
2. **MIT License Precedence:** Your rights to copy, use, modify, merge, publish, distribute, and sublicense the RouterSync source code and packages are governed by the [MIT License](LICENSE). Nothing in this document restricts the permissions granted under the MIT License for the copyrighted software code itself. Instead, this document sets forth mandatory **Acceptable Use Rules, Third-Party Compliance Obligations, Trademark & Non-Affiliation Notices, Safety Boundaries, and Legal Disclaimers** applicable to your operational deployment of RouterSync and interaction with external networks and project trademarks.

---

## 2. Third-Party Provider Terms of Service (ToS) Compliance

RouterSync connects locally to third-party LLM routers (such as `9Router`, `OmniRoute`, and `LiteLLM`), AI coding agent harnesses (such as Claude Code, Codex, Antigravity, Cursor, DeepSeek Harness, Hermes Agent, OpenCode, OpenMausBot, and OpenClaw), and upstream AI model providers (such as OpenAI, Anthropic, Google, OpenRouter, Groq, Mistral, DeepSeek, Cohere, Fireworks, Together/SambaNova/Cerebras/NVIDIA, and Hugging Face) **solely using credentials and configurations supplied by you**.

By operating RouterSync, you acknowledge and agree that:
1. **Sole User Responsibility:** You are 100% responsible for reading, accepting, and complying with the Terms of Service, Acceptable Use Policies, API Usage Guidelines, OAuth/session policies, and billing terms of **every** third-party provider, router, and client application you connect.
2. **No Unauthorized Credential Use or Quota Evasion:** You must not use RouterSync to:
   - Share, pool, resell, proxy, or rotate API keys, OAuth tokens, or subscription sessions in violation of a provider's Terms of Service.
   - Evade, circumvent, or abuse per-account rate limits, free-tier quotas, trial restrictions, geographic restrictions, or account suspensions imposed by any provider.
   - Access any provider endpoint using stolen, leaked, unauthorized, or fraudulently obtained credentials.
3. **Account Risk Assumption:** Automated or multi-router usage of OAuth sessions or consumer subscription credentials in third-party routers may violate upstream provider rules and result in rate-limiting, billing charges, or permanent account termination by those providers. The author and contributors of RouterSync bear **zero responsibility or liability** for any upstream account suspension, ban, quota loss, or API charge.

---

## 3. Zero-Scraping Policy, Outbound Guard & Respect for `robots.txt` / Rate Limits

RouterSync is engineered for **low-frequency, zero-token catalog verification** — never for aggressive data harvesting or web scraping:
1. **Canonical Outbound Allowlist & Zero-Inference Guard:** Unmodified RouterSync enforces `OutboundGuard` (`packages/core/src/cost/outbound-guard.ts`), restricting automated requests strictly to official `GET /models` endpoints, public model registries (`openrouter.ai`, `models.dev`, LiteLLM's MIT-licensed JSON on GitHub, Hugging Face public API), and official vendor deprecation pages, while blocking inference endpoints by default.
2. **Respect for `robots.txt`, Caching & Rate Limits:** When operating or modifying RouterSync (including scheduled `tick` jobs or MCP `submit_research` workflows), you must:
   - Respect `robots.txt` directives, HTTP `429 Too Many Requests` responses, `Retry-After` headers, and published rate limits of every target server.
   - Preserve conditional caching (`ETag` / `If-Modified-Since` and local `tick` intervals) rather than polling external websites or APIs in tight loops.
   - Never use RouterSync (or derivative builds) for unauthorized web scraping, bulk dataset extraction, denial-of-service (DoS/DDoS) traffic, port scanning, or automated credential stuffing.

---

## 4. AI Governance, Model Metadata & Pricing Disclaimers

1. **Informational Catalog & Pricing Estimates Only:** Model availability, deprecation dates, context window sizes, capability tags, rankings, and token pricing displayed by RouterSync (including `cost_report`, `verify`, `rank`, OpenRouter catalogs, `models.dev`, and LiteLLM price tables) are **informational, best-effort metadata snapshots**. Upstream providers change model pricing, rate limits, free-tier eligibility, and model lifecycle dates at any time without notice. Always verify live pricing directly on your provider's official billing page before running workloads.
2. **Opt-In Token-Spending Commands:** While default diagnostic commands (`scan`, `plan`, `rank`, `verify`, `tick`, `doctor`, `status`) make zero inference calls, explicitly invoking live probing (`routersync combos probe --yes-spend-tokens`) sends minimal test requests using your configured credentials and **may incur real token/API charges** on your provider account. You assume full financial responsibility for all API requests made from your machine.
3. **Human-Centered Oversight (Vietnam AI Law & EU AI Act Alignment):** Consistent with the human-centric and human-oversight principles of **Vietnam's Law on Artificial Intelligence (Law No. 134/2025/QH15)** and the **EU Artificial Intelligence Act (Regulation (EU) 2024/1689)**, RouterSync is developer configuration infrastructure — not an autonomous decision-making system — and requires explicit human authorization (interactive TTY confirmation word `chạy` or cryptographically scoped human-issued standing consent) before modifying live router configurations. AI agents must never spoof or bypass human confirmation gates.

---

## 5. Security Boundary, Backups & Same-OS-User Threat Model

1. **Operator Responsibility for Writes:** Every write to your local router database or agent harness configuration (`sync --apply`, `rank --apply`, `undo --apply`, `rollback --write`, `maintain apply`, daemon approval, or `planHash`-bound MCP `apply_plan`) is executed at your own risk. Although RouterSync creates pre-write snapshots and performs post-write serving-path read-backs, **you are responsible for maintaining independent backups** of your router databases (`data.sqlite`, `storage.sqlite`) and agent configuration files before applying changes in production environments.
2. **Same-OS-User Boundary Disclosure:** As documented in [`SECURITY.md`](SECURITY.md) and `docs/adr/ADR-C73-UNIFIED-WRITE-GATE.md`, RouterSync's unified write gate blocks accidental writes, environment-variable bypasses, token replay, and cross-origin browser requests (`127.0.0.1` loopback + `Origin` allowlist). However, it **cannot prevent a malicious or untrusted process running under the exact same Operating System user account** from reading local files (`<STATE_DIR>/consent-signing.key`, router SQLite credentials) or spawning a local pseudo-terminal (`PTY` / `ConPTY`). Do not run untrusted code or untrusted autonomous agents under the same OS user account that holds production API keys without OS-level isolation.

---

## 6. Acceptable Use & Compliance with Vietnamese and International Laws

You may use RouterSync only for lawful purposes. You agree **not** to use the Software in any manner that violates applicable laws or regulations in your jurisdiction or in the **Socialist Republic of Vietnam**, including:

1. **Cybersecurity & Information Security Laws:** Vietnam's **Law on Cybersecurity (Law No. 24/2018/QH14)**, **Law on Cyberinformation Security (Law No. 86/2015/QH13)**, the **Computer Fraud and Abuse Act (CFAA)**, the **EU Directive 2013/40/EU**, and equivalent global cybercrime statutes. Specifically, you must not use RouterSync to conduct unauthorized intrusion, bypass authentication gates, distribute malware, disrupt information systems, or route unlawful content prohibited under Article 8 of the Law on Cybersecurity 2018.
2. **Data Protection & Privacy Laws:** Vietnam's **Law on Personal Data Protection (Law No. 91/2025/QH15)** and foundational **Decree No. 13/2023/NĐ-CP**, **EU/UK GDPR**, **US CCPA/CPRA**, and other applicable privacy laws when routing or managing systems that process personal data.
3. **Intellectual Property Laws:** Vietnam's **Law on Intellectual Property (Law No. 50/2005/QH11, as amended in 2009, 2019, and 2022)** and international copyright, patent, and trade-secret treaties.
4. **Export Controls & Economic Sanctions:** You represent that you are not using or redistributing the Software in violation of applicable international export control or trade sanctions laws (including United Nations Security Council resolutions, Vietnam trade regulations, EU sanctions, or U.S. EAR / OFAC regulations to the extent applicable to open-source software hosted on GitHub/npm).

---

## 7. Trademarks & Non-Affiliation Notice

1. **Third-Party Trademarks:** `9Router`, `OmniRoute`, `LiteLLM`, `OpenAI`, `Anthropic`, `Claude`, `Google`, `Gemini`, `Antigravity`, `Cursor`, `DeepSeek`, `OpenRouter`, `Groq`, `Mistral`, `Cohere`, `Hugging Face`, `OpenCode`, `OpenMausBot`, `Hermes`, and all other third-party product, company, and model names referenced in this repository are trademarks or registered trademarks of their respective owners. Their nominative use in RouterSync serves solely to identify technical interoperability targets and implies **no affiliation, sponsorship, partnership, or endorsement**.
2. **Independent Project Scope Disambiguation:** This open-source project (`CThawngs/Router-Sync`, npm scope `@routersync/*` — an **LLM API Router & AI Agent Model Catalog Synchronization CLI/MCP Toolkit**) is an independent developer tool and is **not affiliated with, connected to, or endorsed by Bytelegion OÜ (`routersync.com`, developer of the consumer Wi-Fi / hardware travel router companion app) or Routersync Tecnologia**, nor any hardware networking router vendor (such as GL.iNet, OpenWrt, or ASUS).
3. **No Implied Trademark License:** Consistent with standard open-source practice, the [MIT License](LICENSE) grants copyright permissions in the source code and documentation, **not** a trademark license to use the project author's name (`CThawngs`) or project branding to misrepresent modified forks as official releases or imply endorsement.

---

## 8. Disclaimer of Warranties & Limitation of Liability

1. **"AS IS" AND "AS AVAILABLE" DISCLAIMER:** TO THE MAXIMUM EXTENT PERMITTED BY APPLICABLE LAW (INCLUDING MANDATORY PROVISIONS OF VIETNAM'S CIVIL CODE NO. 91/2015/QH13 AND LAW ON PROTECTION OF CONSUMERS' RIGHTS NO. 19/2023/QH15 WHERE APPLICABLE), THE SOFTWARE, DOCUMENTATION, REGISTRY CATALOGS, AND RANKING RULES ARE PROVIDED **"AS IS"** AND **"AS AVAILABLE"**, WITHOUT WARRANTY OF ANY KIND, EXPRESS, IMPLIED, OR STATUTORY, INCLUDING WITHOUT LIMITATION THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE, ACCURACY OF MODEL PRICING OR DEPRECATION DATA, UNINTERRUPTED OPERATION, AND NONINFRINGEMENT.
2. **LIMITATION OF LIABILITY:** TO THE MAXIMUM EXTENT PERMITTED BY APPLICABLE LAW, IN NO EVENT SHALL THE AUTHORS, MAINTAINERS, OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, PUNITIVE, OR CONSEQUENTIAL DAMAGES (INCLUDING, WITHOUT LIMITATION, UNEXPECTED LLM API / TOKEN BILLING CHARGES, UPSTREAM ACCOUNT SUSPENSIONS OR RATE LIMITS, CORRUPTED ROUTER DATABASES OR AGENT CONFIGURATIONS, DATA LOSS, DOWNTIME, OR LOST PROFITS), WHETHER IN AN ACTION OF CONTRACT, TORT, STRICT LIABILITY, OR OTHERWISE, ARISING FROM, OUT OF, OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGES.
3. **Statutory Consumer Carve-Out:** Some jurisdictions do not allow the exclusion of certain statutory warranties or the limitation of liability for intentional misconduct or gross negligence. In such jurisdictions, the exclusions and limitations above apply to the fullest extent permitted by mandatory local law without invalidating the remainder of these Terms.

---

## 9. Indemnification

To the extent permitted by applicable law, if you deploy, integrate, redistribute, or operate RouterSync in a commercial, enterprise, or multi-user environment, you agree to defend, indemnify, and hold harmless the project author and contributors from and against any third-party claims, liabilities, damages, penalties, and reasonable legal expenses arising out of: (a) your breach of these Terms or any third-party API provider's Terms of Service; (b) your violation of applicable data protection, cybersecurity, or intellectual property laws; or (c) modifications or custom configurations made by you.

---

## 10. Governing Law, Severability & Contact

1. **Governing Law & Dispute Resolution:** Subject to mandatory consumer protection or data protection laws of your country of residence that apply by operation of law, any dispute arising out of or relating to these Terms or the project shall be governed by and construed in accordance with the laws of the **Socialist Republic of Vietnam**, without regard to conflict-of-law principles, with good-faith amicable negotiation as the primary step prior to competent court jurisdiction in Vietnam.
2. **Severability:** If any provision of these Terms is held to be invalid or unenforceable under applicable law, that provision shall be enforced to the maximum permissible extent, and the remaining provisions shall remain in full force and effect.
3. **Contact & Reporting:**
   - **General Legal, Trademark, or Licensing Inquiries:** Open an issue on [https://github.com/CThawngs/Router-Sync/issues](https://github.com/CThawngs/Router-Sync/issues).
   - **Security Vulnerabilities:** Follow the private disclosure procedure in [`SECURITY.md`](SECURITY.md).
