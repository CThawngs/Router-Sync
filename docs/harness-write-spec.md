# Adding one free model to an agent app

Design for review. This document grants no permission to write. No live harness write or rollback has been verified here.

## Decision

Pilot OpenCode on a disposable copy first. Its provider catalog is a map keyed by model ID.
One insertion has a precise structural diff, requires no default change and can be tested twice for idempotence.
Start with a single existing provider and one user-selected file. Do not auto-discover a second write target.

## What ships today

- The root harness-matrix.json, its packaged copy and docs/harness-matrix.md describe nine harnesses.
  Hermes, OpenCode, DeepSeek Harness and OpenMausBot have write adapters. Claude Code, Codex,
  Antigravity, Cursor and Grok Bot are report-only. A matrix entry does not certify a live write.
- The legacy packages/cli/src/commands/agents.ts accepts only hermes and dsh.
  Its text-based Hermes insertion can select the first models block. Its DSH operation searches for
  nine-router or 9router. Neither proves a safe general edit for an arbitrary provider.
- packages/adapter-sdk/src/agent-app.ts separates read-only AgentAppAdapter.inspect from
  HarnessWriteAdapter.plan, apply and rollback. The latter is an interface. Implementations live in
  packages/cli/src/apps/write-adapter.ts. The inspect registry in apps/inspect.ts contains the four
  write-capable IDs. The other five cannot be assumed to have local model inventory readers.
- docs/adapters/agent-apps.md covers inspection. The Hermes, DeepSeek and OpenCode adapter notes
  describe different settings surfaces. Installing an MCP entry does not test model insertion.
  docs/adapters/openclaw.md describes report-only configuration, but OpenClaw has no entry in
  the matrix, legacy command or four-app registry. Its provider example is guidance only.
- Current price eligibility in isEligibleFreeHarnessModelAddition can accept selected suffixes,
  aggregate prices and delegated routes. A new pilot must additionally prove both input and output
  are zero from a fresh public catalog for the exact provider, endpoint and ID. Reject missing,
  hidden, dynamic and quota-only pricing. Do not infer cost from a suffix or proxy alias alone.

## Existing gates and proposed pilot controls

The following controls are cumulative. An environment setting alone never authorizes a write.

1. Keep inspection and planning read-only. Use a disposable copy and the sandbox-copy path before
   proposing a live change. Reject symlinks, junction escapes, non-regular files and ambiguous homes.
2. The controlled apps apply path requires --write for a live edit. It rejects --yes, checks freeze,
   adapter mode and target consent. The live home boundary is ROUTERSYNC_ALLOW_LIVE_HOME_WRITE=1.
   The separate router live-write flag is irrelevant to app configuration. Keep both off in rehearsal.
3. Bind one action to the canonical path, harness, provider, model, pre-image digest and plan hash.
   Require the scoped approval token, provenance and a valid ledger through the central write gate.
   In propose mode the human confirms on an interactive terminal. Never emulate the confirmation.
   Auto-safe requires a qualifying read-back verified, non-rolled-back propose receipt and standing
   consent for the same harness. Keep automation disabled for this pilot.
4. Before enabling a pilot, add per-build format fixtures, explicit two-price proof, a one-model
   diff limit, a lock and a final pre-image check. Reject duplicate IDs, conflicting overlays,
   running writers and edits to defaults, authentication, URLs, permissions or unrelated providers.
   Reject a schema version that has no passing fixture. Do not log file contents, headers or secrets.
5. Require an independent review, successful copy rehearsal and explicit owner authorization for the
   named app, operation, backup, read-back, reload policy and conditional restore. A second pilot
   requires a separate decision. No live inference request is needed for verification.

## Backup and verification protocol for each supported file

Apply this procedure separately to the single resolved file in each app section below.

- Stop if the app can overwrite the file or the active profile is uncertain. Record its version,
  canonical path, byte digest, permissions, encoding, BOM and newline style. Preserve comments.
- Before replacement, save a unique owner-only byte copy outside version control and verify its
  digest. Keep the exact backup reference in the receipt. Never overwrite an earlier backup.
- Patch the smallest syntax node, parse the candidate and allow only the approved insertion.
  Recheck the source digest, then use an atomic same-directory replacement with original permissions.
- Reopen from disk with a fresh parser. Compare all other nodes and default slots to the pre-image.
  Check the app-specific invariant below and, after an approved reload, confirm catalog visibility.
  Replanning must produce zero changes. Retain the backup and the read-back result.
- On failure, restore the saved bytes atomically only if the current digest matches this operation's
  post-image. Reopen, verify the original digest and parse again. If another writer intervened, stop
  and preserve both versions. Never erase or re-sign a receipt to conceal a failed attempt.

## App-specific contracts

### OpenCode

- JSONC at `<HOME>/.config/opencode/opencode.json` or the selected .jsonc sibling.
  Insert only `provider.<provider>.models.<id>` using the existing provider's record shape.
- Read back one additional key, unchanged siblings, model and small_model. Reject conflicting files
  or project overrides. A full JSON rewrite can erase comments. The provider can contain secrets.

### Hermes Agent

- YAML at `<LOCALAPPDATA>/hermes/config.yaml` or `<HOME>/.hermes/config.yaml`.
  Resolve the effective home first. Back up only that file. If both exist, require profile evidence.
- Insert one entry in `providers.<provider>.models` or the matched `custom_providers[].models`.
  Preserve the existing sequence or mapping shape. Read back the ID once under that provider and
  compare model.default, model.provider and provider order. Reject duplicate names, aliases with
  shared anchors and lossy YAML rewrites. Do not inspect adjacent credential stores.

### DeepSeek Harness

- YAML at `<HOME>/.dsh/profiles/desktop/cordis.patch.yml`. Locate the unique row named
  `@deepseek-ai/dsh-llm-pi-ai` and append one native record to `config.providers.<provider>.models[]`.
- Reparse tags without executing constructors. Verify exactly one ID and unchanged plugin order,
  default-model row and other providers. Preserve comments and tagged nodes. Back up the patch,
  leave the generated base file untouched and check for desktop rewrites after reload.

### OpenMausBot

- JSON at `<HOME>/.openmausbot/config.json`. Only an existing openai-compat instance qualifies.
  Add one entry to `instances.<instance>.config.managedModels` in the instance's native form.
- Require a supported app-owned transaction or an approved offline write with no competing process.
  Read back one ID, unchanged defaults and unchanged other instances. A running app may replace
  disk contents from memory. Never target bot or routine state. Treat backups as sensitive.

### Report-only and unsupported apps

No file edit, backup or restore is authorized for these targets. Any future file adapter must first
pass the same backup, restore and read-back protocol on an isolated copy.

- Claude Code uses JSON at `<HOME>/.claude/settings.json`. Inspect modelSettings and any
  availableModels policy separately from model and modelPicker.options. A policy list may restrict
  the picker. Verify policy precedence and unchanged overrides before defining an insertion.
- Codex uses TOML at `<HOME>/.codex/config.toml`. model selects a default. model_provider and
  model_providers describe routing. Only consider a separately verified catalog referenced by
  model_catalog_json. Back up that catalog separately and check profile inheritance and comments.
- OpenClaw uses a documented JSON5 file at `<HOME>/.openclaw/openclaw.json`. Verify the actual
  version and models.providers schema before specifying an append. Preserve agents.defaults.model
  and its fallback order. A skills directory is insufficient evidence of installation.
- Cursor and Antigravity use app-owned model selectors. Do not patch Cursor's state.vscdb, IDE
  caches or MCP settings. Grok Bot has no verified local catalog. Require an official model API
  with snapshot, conditional restore and read-back semantics before considering these targets.
- Gemini CLI settings.json under `<HOME>/.gemini` and Cline globalState.json under
  `<HOME>/.cline/data` expose selection state. Preserve model and both plan/act provider and
  model slots. Neither provides a proven append target in RouterSync. Copilot CLI, editor
  extensions and standalone desktop wrappers also need separate schema and ownership evidence.

## Acceptance tests before a live trial

Test one valid insertion twice, an unknown provider, a nonzero or missing price, a duplicate ID,
a stale digest, a locked file, invalid syntax, comment retention, a changed default, a bad receipt,
an interrupted replacement and an intervening user edit. Verify byte-exact restore on failure.
A blocked case must leave the source untouched. No test may use a real home or live router.
