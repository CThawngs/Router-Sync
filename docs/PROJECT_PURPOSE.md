# RouterSync Project Purpose

RouterSync is an open-source tool built to do one job reliably: automate finding, verifying, and updating LLM models from each provider into the user's local proxies, routers, and AI agent applications.

## Core Principles

1. **Real-time discovery:** Always compare against live upstream sources (provider `/models` endpoints, `models.dev`, OpenRouter, and official provider notices) so new models are discovered promptly rather than relying on stale memory or static lists.
2. **Ranked combo updates:** Add newly supported models to router combos (9Router, OmniRoute, LiteLLM) and connected agent harnesses, ordered by capability and stability so stronger, more reliable models sit at the top.
3. **Evidence-gated removals:** Remove models only when official evidence confirms the provider no longer supports them, subject to a maturity window and per-round shrink caps. Never remove a model solely because its quota or rate limit is exhausted.
4. **Zero-LLM routine loop:** All recurring work (discovery, additions, removals, ranking, and health checks) runs in deterministic scripts without calling an LLM, keeping routine runs at `llmCalls=0`, `tokens=0`, and `paidRequests=0`. LLMs are invoked only when the user explicitly asks for reasoning (for example, intent-based combo optimization via MCP or an agent integration).
5. **Definition of "free":**
   - A model whose public input and output prices are both `$0` (`$0/$0`) is free, even if its name or ID does not include the word `free`.
   - A model with no public pricing data is not treated as free (`PRICE_UNVERIFIED`).
   - Provider free-tier and trial-quota models (such as Gemini, Groq, Cohere, and similar providers whose catalog lists non-zero prices while offering free usage within rate limits when no billing card is attached) are treated as free within quota. Confirming that the provider account has no billing attached is the owner's responsibility; RouterSync may show an informational warning only and must never automatically remove or exclude them by default.
6. **Quota exhaustion (`HTTP 429`) is not unhealthiness:** Hitting a rate limit or returning `HTTP 429` indicates temporary quota exhaustion, not a broken or deprecated model. Quota backoff must never be treated as an unhealthy status or a trigger for automatic removal.
7. **Simple, safe, reversible operations:** Keep commands simple and readable, protect every live write with explicit consent, pre-write snapshots, read-back verification, and automatic rollback, and never leak local paths, user identifiers, or credentials.
