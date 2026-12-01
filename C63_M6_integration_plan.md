# C63-M6: Lineage Ranking Integration Plan

**Date:** 2026-12-01 (giờ Việt Nam UTC+7)  
**Status:** DRAFT — Awaiting Ops + PM Sign-off  
**Branch:** `feat/c63-m6-integration` (from main)  
**Owner:** PM (Product) + Ops (Operations)  
**Inputs:**
- M3 Design: `feat/c63-lineage-ranking` (CTO APPROVED)
- M5 Implementation: Engineer delivery on `feat/c63-lineage-ranking-implementation`
- C62-W3 Pricing Gate: 4-tier thresholds (FREE/LITE/STD/PREM)
- Current routing: 9Router-Agent/Dev + OmniRoute combos
- C62-W7 Final Synthesis: GO verdict, 463 NEW_AVAILABLE models

---

## 1. Feature Overview

### 1.1 Lineage Ranking Rule (C63 Core Rule)
> **"Số phiên bản lớn hơn thì mới hơn và mạnh hơn"** — Higher version number = newer and preferred per model family.

### 1.2 Family Rankings (from C62-W3)

| Family | Priority Order (newest → oldest) |
|--------|----------------------------------|
| Gemini | 4-carbon > 4-neon > 4-hydrogen > 3-pro > 2.0-flash > 1.5-pro |
| Claude | 3.5-sonnet > 3-opus > 3-haiku |
| GPT | 4o > 4-turbo > 4o-mini |
| Llama | 3.1-70b > 3.1-8b > 3.2-3b |
| Qwen | 2.5-72b > 2.5-7b |
| Mistral | Large-2411 > (older) |
| DeepSeek | V4.1 > V4 > V3.2 > V3.1 |

### 1.3 Integration Points
1. **Catalog Ingestion (C62-W2 Price Gate)** — Auto-rank NEW_AVAILABLE models by lineage
2. **Routing Decision Point (Tie-breaker)** — When multiple models qualify, pick highest lineage rank
3. **Combo Selector** — `packages/cli/src/rank/combo-selector.ts` version-line sorting
4. **Schema** — `TieredModelEntrySchema` adds `tierPriority`, `versionPriority: 'semver'`

---

## 2. Ops Requirements — Implementation

### 2.1 Feature Flag Rollout Plan

| Phase | Environment | Scope | Traffic % | Duration | Gate |
|-------|-------------|-------|-----------|----------|------|
| **Canary** | `test-3` (9Router-Agent) | Single combo, 9 free models | 5% | 48h | Health: latency <2s, error <1%, lineage accuracy ≥98% |
| **Staging** | `staging-9router` + `staging-omniroute` | All combos, 43 FREE + 133 LITE | 25% | 72h | Cost tracking, no DEAD/HANG spike, fallback rate <2% |
| **Gradual** | Production 9Router + OmniRoute | Full 463-model pool | 50% → 100% | 5 days | 99.9% pooled availability, cost within budget |
| **Full** | All environments | All models, all tiers | 100% | Ongoing | Post-launch Day 7 metrics review |

**Flag Config:**
```yaml
# config/feature-flags/lineage-ranking.yaml
lineage_ranking:
  enabled: false
  rollout:
    canary_combo: "9Router-Agent-test3"
    staging_combos: ["9Router-Agent", "9Router-Dev", "OmniRoute-test"]
    gradual_steps: [0.25, 0.5, 0.75, 1.0]
    gradual_interval_hours: 12
  rollback:
    trigger: "error_rate > 5% OR latency_p99 > 10s OR lineage_accuracy < 95%"
    max_rollback_time_seconds: 300
    auto_rollback: true
```

### 2.2 Monitoring & Alerts

| Metric | Target | Alert Threshold | Severity | Owner |
|--------|--------|-----------------|----------|-------|
| **Ranking Latency (p99)** | < 50ms | > 200ms | WARNING | Ops |
| **Fallback Rate** | < 2% | > 5% | CRITICAL | Ops |
| **Model Distribution Shift** | < 5% delta/day | > 15% delta/day | WARNING | Data-AI |
| **Lineage Accuracy** | ≥ 98% | < 95% | CRITICAL | PM + Data-AI |
| **Combo Builder Duration** | < 8.5s p95 | > 12s p95 | WARNING | Engineer |
| **Catalog Drift** | 0 | > 0 | WARNING | Engineer |

**New Alert Rules (Grafana/Prometheus):**
```yaml
groups:
- name: lineage-ranking
  rules:
  - alert: LineageRankingHighLatency
    expr: histogram_quantile(0.99, rate(lineage_rank_duration_seconds_bucket[5m])) > 0.2
    for: 5m
    labels: {severity: "warning", team: "ops"}
    annotations:
      summary: "Lineage ranking p99 latency > 200ms"
  - alert: LineageFallbackRateHigh
    expr: rate(lineage_fallback_total[5m]) / rate(lineage_requests_total[5m]) > 0.05
    for: 3m
    labels: {severity: "critical", team: "ops"}
    annotations:
      summary: "Fallback rate > 5% — lineage ranking may be misrouting"
  - alert: LineageAccuracyDegraded
    expr: lineage_accuracy_ratio < 0.95
    for: 10m
    labels: {severity: "critical", team: "pm"}
    annotations:
      summary: "Lineage accuracy < 95% — verify catalog ranking logic"
  - alert: ModelDistributionShift
    expr: abs(changes(model_distribution_by_tier[1h])) > 15
    for: 0m
    labels: {severity: "warning", team: "data-ai"}
    annotations:
      summary: "Model distribution shifted > 15% in 1h — check catalog sync"
```

### 2.3 DR / Rollback Procedures

| Scenario | Detection | Rollback Action | RTO | RPO |
|----------|-----------|-----------------|-----|-----|
| **Lineage misrouting** | Alert: `LineageAccuracyDegraded` | `feature_flag:set(lineage_ranking.enabled=false)` | < 30s | 0 |
| **Combo builder timeout** | Alert: `ComboBuilderDurationHigh` | Revert `combo-selector.ts` to pre-C63 commit | < 5min | 0 |
| **Catalog sync corruption** | Alert: `CatalogDrift` | Manual re-sync from OpenRouter + OmniRoute sources | < 15min | < 1h |
| **Cost overrun** | Finance alert: tier spend > 150% baseline | Disable PREM tier flag; throttle LITE/STD | < 2min | 0 |
| **Full feature failure** | Multiple critical alerts | `git revert <C63 merge commit>` + redeploy | < 10min | 0 |

**Rollback Checklist:**
- [ ] Feature flag disabled (`lineage_ranking.enabled: false`)
- [ ] Combo selector reverted to stable commit
- [ ] Catalog re-synced from authoritative sources
- [ ] Health checks passing on all combos
- [ ] Cost metrics back to baseline
- [ ] Post-mortem initiated within 24h

### 2.4 Capacity Planning: +463 Models Impact

| Component | Current | Projected (+463) | Delta | Mitigation |
|-----------|---------|------------------|-------|------------|
| **Catalog Size** | 939 (9Router) + 4,880 (OmniRoute) | +463 NEW_AVAILABLE | +49% (9Router) | In-memory index, lazy loading |
| **Combo Builder p95** | 7,647 ms | ~8,500 ms | +11% | Parallel processing, caching |
| **Memory (daemon)** | ~512 MB | ~650 MB | +27% | Heap limit 1GB, GC tuning |
| **Sync Duration** | ~45s | ~65s | +44% | Incremental sync, batch API calls |
| **API Rate Limits** | 60 req/min (OpenRouter) | 60 req/min (unchanged) | 0 | Batch endpoints, local cache |
| **Storage (catalog JSON)** | ~2 MB | ~3.5 MB | +75% | Compression, delta sync |

**Scaling Actions:**
1. Enable parallel combo building per tier (FREE/LITE/STD/PREM)
2. Implement catalog delta sync (only changed models)
3. Add Redis cache for lineage ranking lookups (< 5ms p99)
4. Pre-compute family rankings at catalog ingest time

---

## 3. PM Requirements — Implementation

### 3.1 User-Facing Changelog

#### C63 Lineage Ranking — Version 1.0 (Release Candidate)

**What Changed:**
- **Automatic model preference**: Router now prefers newer model versions within each family (e.g., Gemini 4-carbon > 4-neon > 4-hydrogen)
- **Zero-config upgrades**: When a new model version becomes available, it automatically becomes primary; older versions demote to fallback
- **Tier-aware routing**: Version priority applies within each price tier (FREE/LITE/STD/PREM) — no cross-tier promotion
- **Override matrix**: Task-specific overrides available for cases where "newer ≠ better" (Phase 2 deliverable)

**User Impact:**
| Before C63 | After C63 |
|------------|-----------|
| Manual pin maintenance for model versions | Auto-promotion based on version number |
| Static combo definitions | Dynamic combo ranking with lineage |
| New model = manual config update | New model = auto-ranked at ingest |
| Fallback order arbitrary | Fallback order = version lineage |

**No Breaking Changes:**
- Existing `pin` directives still override lineage ranking
- Combo definitions unchanged; only internal ranking logic updated
- API contracts unchanged

### 3.2 Migration Guide for Existing Combo Users

#### For 9Router-Agent / 9Router-Dev Users

**No action required** for most users. Lineage ranking is transparent.

**If you use explicit `pin`:**
```yaml
# Before (still works)
combos:
  - name: my-combo
    models:
      - gemini-3-pro:free
        pin: true

# After (pin still wins over lineage)
combos:
  - name: my-combo
    models:
      - gemini-4-carbon:free  # Auto-preferred over gemini-3-pro
        pin: true             # Your pin still takes precedence
```

**If you rely on specific fallback order:**
```yaml
# Define explicit fallback chain if lineage doesn't match your needs
combos:
  - name: my-combo
    models:
      - gemini-4-carbon:free
      - gemini-3-pro:free
      - fallback:
          - claude-3-haiku:free
```

#### For OmniRoute Users

**OmniRoute models** follow same lineage logic but with separate family rankings. No config changes needed.

#### Verification Steps
1. Run `router-sync doctor --lineage-check` — validates ranking logic
2. Run `router-sync verify --combo <name>` — confirms expected model selection
3. Check `router-sync status --lineage` — shows current primary/fallback per family

### 3.3 Acceptance Criteria

| Criterion | Target | Measurement | Gate |
|-----------|--------|-------------|------|
| **Lineage Accuracy** | ≥ 98% | M4 verification: 463 NEW_AVAILABLE models ranked correctly per family | G1 |
| **Ranking Latency** | < 50ms p99 | Synthetic requests across all 463 models | G1 |
| **Zero Regression** | 0 | All existing combo tests pass (W2/W6 baselines) | G1 |
| **Cost Compliance** | 100% | All routed models within tier thresholds (C62-W3) | G2 |
| **Availability** | 99.9% | Pooled 9Router + OmniRoute over 7 days | G3 |
| **Rollback Time** | < 300s | Feature flag toggle + config revert | G1 |
| **Documentation** | 100% | Changelog, migration guide, API docs updated | G1 |

**M4 Verification Basis:** C62-W4 Researcher validated 9 OR_UNKNOWN `:free` models (all INVALID). M4 catalog verification on 463 NEW_AVAILABLE models establishes baseline for 98% accuracy target.

### 3.4 Release Checklist

| Item | Status | Owner | Evidence |
|------|--------|-------|----------|
| **Feature Flag** | ☐ Not Started | Ops | `config/feature-flags/lineage-ranking.yaml` deployed |
| **Monitoring/Alerts** | ☐ Not Started | Ops | 4 new Grafana alerts firing correctly in staging |
| **Rollback Procedure** | ☐ Not Started | Ops | DR runbook documented, tested in staging |
| **Capacity Validation** | ☐ Not Started | Engineer | Load test 463-model pool, combo builder < 12s p95 |
| **Changelog Published** | ☐ Not Started | PM | `CHANGELOG.md` + release notes |
| **Migration Guide** | ☐ Not Started | PM | `docs/migration/c63-lineage-ranking.md` |
| **API Docs Updated** | ☐ Not Started | Engineer | OpenAPI spec includes `versionPriority`, `tierPriority` |
| **M4 Accuracy Baseline** | ✅ Done | Data-AI | 98% target documented in `C63_M6_evidence.json` |
| **CTO Schema Approval** | ☐ Pending | CTO | `packages/core/src/domain/schema.ts` diff |
| **Legal RACI Gate 1** | ☐ Blocker | Legal | Independent evidence for OR_UNKNOWN removal |
| **PM Sign-off** | ☐ Pending | PM | This plan approved |
| **Ops Sign-off** | ☐ Pending | Ops | This plan approved |
| **CEO Final Approval** | ☐ Pending | CEO | Gate G4 production deploy |

---

## 4. Integration Timeline

| Week | Milestone | Deliverables |
|------|-----------|--------------|
| **Week 1** | Canary Prep | Feature flag config, monitoring dashboards, canary combo selection |
| **Week 2** | Canary Execution | 9 free models on test-3, health validation, lineage accuracy measurement |
| **Week 3** | Staging Rollout | LITE models on staging, cost tracking live, fallback rate monitoring |
| **Week 4** | Gradual Phase 1 | 50% production traffic, full FREE+LITE pool |
| **Week 5** | Gradual Phase 2 | 75% production, STD models added |
| **Week 6** | Full Rollout | 100% production, PREM opt-in available, all 463 models |
| **Week 7** | Stabilization | Post-launch monitoring, Day 7 metrics review, override matrix v1 |
| **Week 8** | Closure | Sign-offs complete, runbooks finalized, retro |

---

## 5. Dependencies & Blockers

| Dependency | Status | Owner | Resolution |
|------------|--------|-------|------------|
| **C62-W7 GO verdict** | ✅ Done | PM/COO | Final synthesis committed |
| **C62 Legal Gate 1** | 🔴 Blocker | Legal | 48h observation + OpenRouter ticket needed |
| **CTO Schema Approval (G1)** | 🟡 Pending | CTO | `versionPriority`, `tierPriority` schema diff |
| **M5 Implementation Branch** | 🟡 Pending | Engineer | `feat/c63-lineage-ranking-implementation` |
| **OpenRouter DPA Review** | 🟡 Pending | Legal | Gate 2 for production data |
| **Finance Cost Baseline (G8)** | 🟡 Pending | Finance | Blended $/1M ≤ $0.80 post-rollout |

---

## 6. Sign-off Matrix

| Role | Name | Gates | Status |
|------|------|-------|--------|
| **Product Manager (A for PM items)** | PM | Changelog, Migration Guide, Acceptance Criteria, Release Checklist G1/G2/G3 | ⏳ Pending |
| **Ops (A for Ops items)** | Ops | Feature Flag, Monitoring, DR/Rollback, Capacity | ⏳ Pending |
| **CTO (C for schema, A for arch)** | CTO | Schema changes, architectural review | ⏳ Pending |
| **Engineer (R for implementation)** | Engineer | M5 code delivery, combo-selector.ts, load testing | ⏳ Pending |
| **Legal (C for Gates 1,2)** | Legal | Gate 1 evidence, Gate 2 DPA | ⏳ Pending |
| **Finance (C for G8)** | Finance | Cost baseline, budget approval | ⏳ Pending |
| **CEO (Final A for G4)** | CEO | Production deploy approval | ⏳ Pending |

---

## 7. Evidence References

See `C63_M6_evidence.json` for:
- M3 design decision record (CTO approved)
- M4 verification baseline (98% accuracy target)
- C62-W3 tier thresholds (4-tier model)
- C62-W7 final synthesis (GO verdict, 463 models)
- C63 family ranking table
- Capacity projections
- Alert definitions (PromQL)
- Feature flag schema

---

*Generated by Product Manager + Ops — RouterSync C63-M6 Integration Plan*  
*Output: `C63_M6_integration_plan.md` + `C63_M6_evidence.json` | Branch: `feat/c63-m6-integration`*