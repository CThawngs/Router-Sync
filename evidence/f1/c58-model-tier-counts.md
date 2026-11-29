# C58 — Aggregate Model-Tier Counts (read-only, offline)

## Scope and method

- Campaign C58 / M1. Supporting workstreams: S2, S9, S10.
- Measurement only. No router, harness, live state, model configuration, consent, apply, rollback,
  deployment, policy threshold, or removal policy was changed.
- Source: a byte copy of the primary router live database, opened strictly read-only (`mode=ro`).
  The live database file was never opened for write and remains untouched.
- Cross-checks: pre-existing read-only observation artifacts (classification, ground truth,
  diagnostic and scheduler logs), the tier specification documents, and the shipped classifier
  implementation.
- The installed application version is `0.5.123` while the specification expects `0.5.119`.
  Per specification section 2.3 this sets `versionMismatch = true`: any model not present in
  `kv.scope=disabledModels`, custom models, or aliases is classified `UNKNOWN`.
- Counts below are **distinct models**, deduplicated across provider aliases. The implementation's
  alias-expanded `availableModels.size` is `434`; the distinct-model count is `432`. The 2-unit
  difference is alias duplication, not two additional models.

## Table 1 — Primary router: distinct models by tier and combo membership

| Tier | inCombo = true | inCombo = false | Total | Rule |
| :--- | ---: | ---: | ---: | :--- |
| A (active / available) | 56 | 376 | 432 | custom models minus disabled models |
| B (known / disabled) | 0 | 32 | 32 | scoped `kv.scope=disabledModels`, 7 provider scopes |
| C (discovered / unconfigured) | 0 | 1,682 | 1,682 | public tick catalog only, absent from all router configuration |
| UNKNOWN (unverifiable) | 175 | 0 | 175 | combo reference with no available-list evidence under version mismatch |
| **Total** | **231** | **2,090** | **2,321** | |

## Table 2 — Combo steps by resolved tier

| Target tier | Steps | Share |
| :--- | ---: | ---: |
| A | 499 | 24.04% |
| B (disabled) | 0 | 0.00% |
| UNKNOWN | 1,579 | 75.96% |
| **Total steps** | **2,078** | **100.00%** |

- Distinct combo references: `232` raw, `231` after normalization.
- No disabled model is referenced by any combo (`B / inCombo = 0`). The escalatable condition
  "combo step points at a disabled model without an explanation" was **not** observed, so no
  `RS-FIELD-06` (P0) trigger is raised from this evidence.
- The `1,579` steps resolving to UNKNOWN are stale/unverifiable references caused by the version
  mismatch (all non-custom references lack a trustworthy available-list basis). This is a routing
  reliability risk and is reported as such; it is not evidence of a disabled model in an active combo.

## Table 3 — Disabled models vs provider visibility

| Condition | Count |
| :--- | ---: |
| ABSENT from provider catalog **and** disabled in router | 23 |
| PRESENT at provider **and** disabled in router | 0 |
| Disabled, provider not covered by catalog (unverifiable) | 9 |
| **Total disabled** | **32** |

## Table 4 — Temporarily locked models (kept separate from "off")

| Condition | Count |
| :--- | ---: |
| Non-null transient `modelLock_*` entries | 371 |
| Null `modelLock_*` entries | 517 |
| Connections carrying `modelLock_*` keys | 71 |

Transient locks are **not** merged into Tier B. They are not a disabled state.

## Secondary router — observation-only (partially verified)

| Tier | inCombo = true | inCombo = false | Total | Basis |
| :--- | ---: | ---: | ---: | :--- |
| A | 254 | 0 | 254 | prior read-only doctor observation, combo members |
| UNKNOWN | 0 | 37 | 37 | public catalog entries minus observed combo members |
| **Total** | **254** | **37** | **291** | |

No live database copy was mandated for this router, so these figures come from pre-existing
observation artifacts only and are **not** merged into Table 1.

## Safety attestations

- 0 secrets, keys, tokens, passwords, or credentials in this file.
- 0 real model, provider, or combo identifiers in this file; aggregates and rule names only.
- 0 personal names, usernames, emails, or personal filesystem paths in this file.
- Live database integrity: read-only copy used; source file size and modification time recorded
  before the measurement and re-checked afterwards, unchanged.
- Evidence package: this is file 10 of 10 in `evidence/f1`; no file was deleted, renamed, or edited.
- Delivery: `[skip ci]` commit on the evidence branch; no pull request; no change to `main`.

## Unverified / limitations

- Secondary-router figures are observation-derived, not measured from a live database copy.
- "ABSENT" in Table 3 is a catalog-membership snapshot, not a confirmed 3-cycle / 24-hour
  `ABSENT-STABLE` episode; the 9 unverifiable cases carry no provider-catalog coverage.
- The `1,579` UNKNOWN combo steps are classified conservatively under `versionMismatch`; whether
  each one is genuinely unroutable requires a version-matched available-list basis and was not
  asserted here.
