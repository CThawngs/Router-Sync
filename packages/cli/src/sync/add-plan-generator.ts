/**
 * Deterministic add-plan generator (0 LLM calls) and its auto-safe apply pass.
 * Only $0/$0, >=128k-context, text-output, chat-capable models are proposed.
 */
import * as os from 'node:os';
import * as path from 'node:path';
import { canonicalProviderId, openBetterSqlite3 } from '@routersync/core';
import type { WriteAuditContext } from '@routersync/adapter-sdk';
import { isBlacklisted, isFreeTierQuotaProvider } from '../rank/filters.js';
import { rankComboModels, resolveComboConfig } from '../rank/ranker.js';
import type { RankingConfig } from '../rank/types.js';
import {
  ADD_PLAN_MIN_CONTEXT_TOKENS,
  computeAddPlanHashFromBody,
  previewAddPlanAgainstLiveDb,
  readAddPlanLiveStateInSnapshot,
  type AddPlanAvailableModels,
  type AddPlanComboInsertion,
  type AddPlanProviderActivation,
  type AddPlanWarning,
  type ValidatedAddPlan,
} from './add-plan.js';
import { AddPlanApplyError, applyAddPlanToNineRouterDb } from './add-plan-apply.js';
import { BRANCH2_BACKUP_PREFIX, createOnlineSqliteBackup } from './sqlite-backup.js';
import { cliBuildIdentifier } from './write.js';

export interface CatalogModel {
  id: string;
  contextLength?: number | undefined;
  outputModalities?: string[] | undefined;
  pricing?: { promptCostPerToken?: number | undefined; completionCostPerToken?: number | undefined } | undefined;
}
export interface CatalogSnapshot {
  sourceUrl: string;
  retrievedAt: string;
  models: CatalogModel[];
}
export interface GenerateAddPlanOptions {
  dbPath: string;
  availableModels: AddPlanAvailableModels;
  rankingConfig: RankingConfig;
  snapshots: readonly CatalogSnapshot[];
  combos?: readonly string[] | undefined;
  provider?: string | undefined;
  maxAddsPerCombo?: number | undefined;
  maxAddsByCombo?: ReadonlyMap<string, number> | undefined;
  strictZeroPrice?: boolean | undefined;
}

export function defaultBackupsDir(stateDir?: string): string {
  if (stateDir) return path.join(path.resolve(stateDir), 'backups');
  const home = os.homedir();
  const base = process.platform === 'win32' ? (process.env['LOCALAPPDATA'] ?? path.join(home, 'AppData', 'Local'))
    : process.platform === 'darwin' ? path.join(home, 'Library', 'Application Support')
    : (process.env['XDG_STATE_HOME'] ?? path.join(home, '.local', 'state'));
  return path.join(base, 'routersync', 'backups');
}

const byText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

interface Collected {
  provider: string;
  cfg: RankingConfig;
  combos: ReadonlyMap<string, { models: readonly string[]; modelsAreValid: boolean }>;
  cands: AddPlanProviderActivation[];
  filteredNonZero: string[];
  strictZeroPrice: boolean;
  router: '9router' | 'omniroute';
}

/** Active (non-deprecated) models.dev entries of one canonical provider, as add-plan catalog rows. */
export function modelsDevCandidates(
  canon: string,
  entries: Iterable<{
    id: string;
    source?: string | undefined;
    provider?: string | undefined;
    status?: string | undefined;
    contextLength?: number | undefined;
    outputModalities?: string[] | undefined;
    inputPrice?: number | null | undefined;
    outputPrice?: number | null | undefined;
  }>
): CatalogModel[] {
  const out = new Map<string, CatalogModel>();
  for (const e of entries) {
    if (e.source === 'openrouter' || !e.provider || canonicalProviderId(e.provider) !== canon || e.status === 'deprecated') continue;
    out.set(e.id, {
      id: e.id,
      contextLength: e.contextLength,
      outputModalities: e.outputModalities,
      pricing: { promptCostPerToken: e.inputPrice ?? undefined, completionCostPerToken: e.outputPrice ?? undefined },
    });
  }
  return [...out.values()];
}

/** Free (>=128k, text-out, chat) candidates. mode 'new' = not Available yet; 'available' = Available, enabled. */
function collect(o: GenerateAddPlanOptions, mode: 'new' | 'available'): Collected | null {
  const provider = o.provider ?? 'openrouter';
  const pc = canonicalProviderId(provider);
  const cfg = o.rankingConfig;
  const db = openBetterSqlite3(o.dbPath, { readOnly: true, busyTimeoutMs: 2000 });
  let live;
  const disabled = new Set<string>();
  try {
    live = readAddPlanLiveStateInSnapshot(db);
    const rows = db
      .prepare("SELECT value FROM kv WHERE scope = 'disabledModels' AND key IN (?, ?)")
      .all(provider, pc) as Array<{ value?: unknown }>;
    for (const r of rows) {
      try {
        for (const m of JSON.parse(String(r.value)) as unknown[]) disabled.add(String(m));
      } catch {
        return null;
      }
    }
  } finally {
    db.close();
  }
  if (live.blockers.length > 0) return null;
  const { connections, combos, customModelKeys } = live.state;
  if (!connections.some((c) => c.isActive && canonicalProviderId(c.provider) === pc)) return null;
  const avail = o.availableModels.byProvider.get(pc) ?? new Set<string>();
  const custom = new Set(
    [...customModelKeys].map((k) => k.split('|')).filter((p) => canonicalProviderId(p[0] ?? '') === pc).map((p) => p[1])
  );

  const strictZeroPrice = Boolean(o.strictZeroPrice ?? cfg.strictZeroPrice);
  const { cands, filteredNonZero } = pickFreeCandidates(provider, o.snapshots, cfg, disabled, (id) => (avail.has(id) || custom.has(id)) === (mode === 'available'), strictZeroPrice);
  return { provider, cfg, combos, cands, filteredNonZero, strictZeroPrice, router: '9router' };
}

/** Free (>=128k, text-out, chat-only, enabled) candidates whose "known" state satisfies `wantKnown`. */
function pickFreeCandidates(
  provider: string,
  snapshots: readonly CatalogSnapshot[],
  cfg: RankingConfig,
  disabled: ReadonlySet<string>,
  wantKnown: (id: string) => boolean,
  strictZeroPrice = false
): { cands: AddPlanProviderActivation[]; filteredNonZero: string[] } {
  const seen = new Map<string, Array<{ m: CatalogModel; s: CatalogSnapshot }>>();
  for (const s of snapshots) {
    for (const m of s.models) seen.set(m.id, [...(seen.get(m.id) ?? []), { m, s }]);
  }
  const cands: AddPlanProviderActivation[] = [];
  const filteredNonZero: string[] = [];
  const isFreeTier = isFreeTierQuotaProvider(provider, cfg.zeroPaymentProviders);
  for (const [id, rows] of seen) {
    const priced = rows.every(({ m }) => {
      const p = m.pricing?.promptCostPerToken, c = m.pricing?.completionCostPerToken;
      return typeof p === 'number' && Number.isFinite(p) && p >= 0 && typeof c === 'number' && Number.isFinite(c) && c >= 0;
    });
    const ctxs = rows.map(({ m }) => m.contextLength);
    const outs = rows.flatMap(({ m }) => m.outputModalities ?? []);
    const everyTextOut = rows.every(({ m }) => m.outputModalities === undefined || m.outputModalities.includes('text'));
    if (
      !priced ||
      ctxs.some((c) => c === undefined || c < ADD_PLAN_MIN_CONTEXT_TOKENS) ||
      !outs.includes('text') ||
      !everyTextOut ||
      id.startsWith('~') ||
      id.includes('/~') ||
      /toolcall/i.test(id) ||
      isBlacklisted(id, cfg.blacklist) ||
      disabled.has(id) ||
      !wantKnown(id)
    ) {
      continue;
    }
    const maxIn = Math.max(...rows.map(({ m }) => m.pricing!.promptCostPerToken!));
    const maxOut = Math.max(...rows.map(({ m }) => m.pricing!.completionCostPerToken!));
    if (maxIn > 0 || maxOut > 0) {
      if (!isFreeTier) continue;
      if (strictZeroPrice) { filteredNonZero.push(`${provider}/${id}`); continue; }
    }
    cands.push({
      provider, model: id, type: 'llm',
      evidence: {
        priceUsd: { input: maxIn, output: maxOut }, contextTokens: Math.min(...(ctxs as number[])),
        outputModalities: [...new Set(outs)].sort(byText),
        sources: rows.map(({ s }) => ({ url: s.sourceUrl, retrievedAt: s.retrievedAt })).sort((a, b) => byText(a.url, b.url)),
      },
    });
  }
  cands.sort((a, b) => b.evidence.contextTokens - a.evidence.contextTokens || byText(a.model, b.model));
  return { cands, filteredNonZero };
}

export interface ComboOnlyInsertionOptions {
  provider: string;
  combos: ReadonlyMap<string, readonly string[]>;
  snapshots: readonly CatalogSnapshot[];
  rankingConfig: RankingConfig;
  router: 'omniroute';
  maxAddsPerCombo?: number | undefined;
  maxAddsByCombo?: ReadonlyMap<string, number> | undefined;
  strictZeroPrice?: boolean | undefined;
  /** Bare model ids the user disabled on the router; never re-inserted. */
  disabled?: ReadonlySet<string> | undefined;
}

/** Rank-based insertions for routers without a 9Router DB (OmniRoute): same $0/$0, >=128k, text, chat-only gates. */
export function generateComboOnlyInsertions(o: ComboOnlyInsertionOptions): Placement[] {
  const strictZeroPrice = Boolean(o.strictZeroPrice ?? o.rankingConfig.strictZeroPrice);
  const { cands, filteredNonZero } = pickFreeCandidates(o.provider, o.snapshots, o.rankingConfig, o.disabled ?? new Set(), () => true, strictZeroPrice);
  const combos = new Map([...o.combos].map(([n, m]) => [n, { models: [...m], modelsAreValid: true }]));
  return place({ combos: [...o.combos.keys()], maxAddsPerCombo: o.maxAddsPerCombo, maxAddsByCombo: o.maxAddsByCombo }, { provider: o.provider, cfg: o.rankingConfig, combos, cands, filteredNonZero, strictZeroPrice, router: o.router }).placed;
}

export interface Placement {
  combo: string;
  current: string[];
  added: string[];
}

/** Rank-based insertion (cap per combo) for every target combo. */
function place(
  o: { combos?: readonly string[] | undefined; maxAddsPerCombo?: number | undefined; maxAddsByCombo?: ReadonlyMap<string, number> | undefined },
  c: Collected
): { placed: Placement[]; used: Set<string> } {
  const baseCap = o.maxAddsPerCombo ?? 3;
  const providerCanon = canonicalProviderId(c.provider);
  const providerLower = c.provider.toLowerCase();
  const placed: Placement[] = [];
  const used = new Set<string>();
  for (const name of [...(o.combos ?? ['9Router-Agent', '9Router-Dev'])].sort(byText)) {
    const comboCap = o.maxAddsByCombo?.get(name);
    const cap = comboCap === undefined ? baseCap : Math.min(baseCap, comboCap);
    if (cap <= 0) continue;
    const combo = c.combos.get(name);
    if (!combo?.modelsAreValid) continue;
    const effectiveCfg = resolveComboConfig(name, c.cfg);
    const isProviderProfiled = effectiveCfg.providerPriority.some((p) => {
      const trimmed = p.trim();
      if (!trimmed) return false;
      return trimmed.toLowerCase() === providerLower || canonicalProviderId(trimmed) === providerCanon;
    });
    const current = [...combo.models];
    const added: string[] = [];
    for (const cand of c.cands) {
      const step = `${c.provider}/${cand.model}`;
      if (added.length >= cap) break;
      if (current.some((x) => x.toLowerCase() === step.toLowerCase())) continue;
      const ranked = rankComboModels(name, c.router, [...current, step], c.cfg).rankedModels.map((r) => r.id);
      const idx = ranked.indexOf(step);
      if (idx < 0) continue;
      if (!isProviderProfiled) {
        current.push(step);
      } else {
        const before = new Set(ranked.slice(0, idx));
        current.splice(current.filter((x) => before.has(x)).length, 0, step);
      }
      added.push(step);
      used.add(cand.model);
    }
    if (added.length > 0) placed.push({ combo: name, current, added });
  }
  return { placed, used };
}

/** Branch 1: build a hash-locked plan for models not yet Available (custom model + combo insert), or null. */
export function generateAddPlan(o: GenerateAddPlanOptions, pre?: Collected, warnOut?: AddPlanWarning[]): ValidatedAddPlan | null {
  const c = pre ?? collect(o, 'new');
  if (!c) return null;
  const { placed, used } = place(o, c);
  const insertions: AddPlanComboInsertion[] = placed.flatMap((p) =>
    p.added.map((step) => ({ combo: p.combo, model: step, position: p.current.indexOf(step), reason: 'Auto: free, >=128k context, text output, ranked position.' }))
  );
  if (insertions.length === 0) return null;
  const body = {
    schemaVersion: 1 as const,
    router: '9router' as const,
    providerActivations: c.cands.filter((x) => used.has(x.model)).sort((a, b) => byText(a.model, b.model)),
    comboInsertions: insertions.sort((a, b) => byText(a.combo, b.combo) || a.position - b.position),
  };
  const plan: ValidatedAddPlan = { ...body, planHash: computeAddPlanHashFromBody(body) };
  const preview = previewAddPlanAgainstLiveDb(plan, { dbPath: o.dbPath, availableModels: o.availableModels, strictZeroPrice: c.strictZeroPrice, freeTierProviders: c.cfg.zeroPaymentProviders });
  if (preview.warnings && warnOut) warnOut.push(...preview.warnings);
  return preview.status === 'ready' ? plan : null;
}

/** Branch 2: free models already Available at runtime (not disabled) that are missing from a target combo. */
export function generateAvailableInsertions(o: GenerateAddPlanOptions): Placement[] {
  const c = collect(o, 'available');
  return c ? place(o, c).placed : [];
}

export interface AvailableInsertPassOptions extends GenerateAddPlanOptions {
  backupsDir?: string | undefined;
  stateDir?: string | undefined;
  applyCombo: (combo: string, models: string[], planHash: string) => Promise<{ ok: boolean; error?: string | undefined; rolledBack?: boolean | undefined }>;
}

async function applyPlacements(placements: readonly Placement[], applyCombo: AvailableInsertPassOptions['applyCombo']): Promise<AutoSafeAddPassResult> {
  const inserted: string[] = [];
  const hashes: string[] = [];
  const addedByCombo: Record<string, number> = {};
  for (const p of placements) {
    const planHash = computeAddPlanHashFromBody({ combo: p.combo, models: p.current });
    const r = await applyCombo(p.combo, p.current, planHash);
    if (!r.ok) return { status: 'failed', planHash, error: r.error ?? 'apply failed', insertedModels: inserted, addedByCombo, rolledBack: r.rolledBack === true };
    inserted.push(...p.added);
    addedByCombo[p.combo] = (addedByCombo[p.combo] ?? 0) + p.added.length;
    hashes.push(planHash);
  }
  return inserted.length > 0 ? { status: 'applied', planHash: hashes.join(','), appliedAtLevel: 'auto-safe', insertedModels: inserted, addedByCombo } : { status: 'none' };
}

/** Apply Branch-2 insertions one combo at a time; stops at the first failure (caller trips the circuit). */
export async function runAvailableInsertPass(o: AvailableInsertPassOptions): Promise<AutoSafeAddPassResult> {
  const placements = generateAvailableInsertions(o);
  if (placements.length === 0) return { status: 'none' };
  if (o.backupsDir) {
    try {
      await createOnlineSqliteBackup({ sourceDbPath: o.dbPath, backupsDir: o.backupsDir, stateDir: o.stateDir, prefix: BRANCH2_BACKUP_PREFIX });
    } catch (e) {
      return { status: 'blocked', error: e instanceof Error ? e.message : String(e) };
    }
  }
  return applyPlacements(placements, o.applyCombo);
}

/** OmniRoute: apply ranked combo-only insertions one combo at a time (same failure contract as Branch 2). */
export function runComboOnlyInsertPass(
  o: ComboOnlyInsertionOptions & { applyCombo: AvailableInsertPassOptions['applyCombo'] }
): Promise<AutoSafeAddPassResult> {
  return applyPlacements(generateComboOnlyInsertions(o), o.applyCombo);
}
export interface AutoSafeAddPassOptions extends GenerateAddPlanOptions {
  stateDir: string;
  backupsDir: string;
  issueToken: (planHash: string, targets: string[]) => string;
  sandboxRehearsal?: boolean | undefined;
}
export interface AutoSafeAddPassResult {
  status: 'none' | 'applied' | 'blocked' | 'failed';
  planHash?: string;
  appliedAtLevel?: 'auto-safe';
  insertedModels?: string[];
  addedByCombo?: Record<string, number> | undefined;
  priceWarnings?: AddPlanWarning[] | undefined;
  filteredNonZeroModels?: string[] | undefined;
  error?: string;
  rolledBack?: boolean;
}

/** Generate and apply one plan under standing consent; any failure is reported, never thrown. */
export async function runAutoSafeAddPass(o: AutoSafeAddPassOptions): Promise<AutoSafeAddPassResult> {
  const c = collect(o, 'new'), warnings: AddPlanWarning[] = [];
  const filtered = c?.filteredNonZero.length ? { filteredNonZeroModels: c.filteredNonZero } : {};
  const plan = c ? generateAddPlan(o, c, warnings) : null;
  if (!plan) return { status: 'none', ...filtered };
  const targets = [...new Set(plan.comboInsertions.map((c) => `router:9router/${c.combo}`))];
  let approvalToken: string;
  try {
    approvalToken = o.issueToken(plan.planHash, targets);
  } catch (e) {
    return { status: 'blocked', planHash: plan.planHash, error: e instanceof Error ? e.message : String(e) };
  }
  const audit: WriteAuditContext = {
    operation: 'tick-auto-safe',
    planHash: plan.planHash,
    source: 'routersync-tick',
    build: cliBuildIdentifier(),
    stateDir: o.stateDir,
    approvalToken,
    routerTargetId: '9router',
    targets,
    appliedAt: new Date().toISOString(),
    appliedAtLevel: 'auto-safe',
    authorizedVia: 'standing-consent',
  };
  try {
    const r = await applyAddPlanToNineRouterDb({
      dbPath: o.dbPath,
      plan,
      expectedPlanHash: plan.planHash,
      backupsDir: o.backupsDir,
      stateDir: o.stateDir,
      availableModels: o.availableModels,
      strictZeroPrice: c?.strictZeroPrice,
      freeTierProviders: c?.cfg.zeroPaymentProviders,
      audit,
      sandboxRehearsal: o.sandboxRehearsal,
    });
    const addedByCombo: Record<string, number> = {};
    for (const ins of plan.comboInsertions) {
      addedByCombo[ins.combo] = (addedByCombo[ins.combo] ?? 0) + 1;
    }
    return { status: 'applied', planHash: plan.planHash, appliedAtLevel: 'auto-safe', insertedModels: r.insertedCustomModelKeys, addedByCombo, ...(warnings?.length ? { priceWarnings: warnings } : {}), ...filtered };
  } catch (e) {
    return {
      status: 'failed',
      planHash: plan.planHash,
      error: e instanceof Error ? e.message : String(e),
      rolledBack: e instanceof AddPlanApplyError && e.rolledBack === true,
    };
  }
}
