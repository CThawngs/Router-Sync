import * as fs from 'node:fs';
import * as path from 'node:path';
import { sanitizeUntrustedString } from '../domain/sanitize.js';
import { readApplyHistory } from './apply-history.js';
import { resolveControlStateDir } from './types.js';

type U<T> = T | undefined;
export interface DailyDigestOptions { stateDir?: U<string>; windowHours?: U<number>; nowMs?: U<number>; }
export interface DegradedProviderDigest { prefix: string; status: number; label: string; backoffSec: number; reason?: U<string>; }
export interface RemovedModelDigestItem { provider: string; modelId: string; target: string; appliedAt: string; }

const P_RE = /[A-Za-z]:[\\/][^\s"'<>|]+|(?<![A-Za-z0-9_])\/(?:Users|home|var|tmp|private|etc|opt)\/[^\s"'<>|]+/g;
export const sanitizeDigestString = (v: unknown, max = 240): string =>
  sanitizeUntrustedString(String(v ?? '').replace(P_RE, '[REDACTED_PATH]'), max).replace(P_RE, '[REDACTED_PATH]');
const cl = sanitizeDigestString, num = (v: unknown): number => +(v as number) || 0;
const kv = (s: string, k: string): number => +((new RegExp(`(?:^|\\s)(?:${k})=(\\d+)`).exec(s))?.[1] ?? 0);
const rj = (s: string): Record<string, unknown> | null => {
  try { const o = JSON.parse(s); return o && typeof o === 'object' && !Array.isArray(o) ? o as Record<string, unknown> : null; } catch { return null; }
};

export function buildDailyDigestReport(opt: DailyDigestOptions = {}) {
  const dir = resolveControlStateDir(opt.stateDir), wh = Math.max(1, Math.min(720, Math.trunc(opt.windowHours ?? 24)));
  const now = opt.nowMs ?? Date.now(), s0 = now - wh * 36e5, notes: string[] = [];
  let ticks = 0, reqs = 0, llm = 0, tok = 0, paid = 0, boW = 0, prop = 0, auto = 0, rb = 0, nP = 0, nOk = 0, n429 = 0, nBo = 0;
  const inW = (t: number): boolean => t >= s0 && t <= now;
  const add = (rq: number, lm: number, tk: number, pd: number, bo: number, nt: unknown): void => {
    ticks++; reqs += rq; llm += lm; tok += tk; paid += pd; boW += bo;
    if (typeof nt === 'string' && nt.trim() && notes.length < 10) notes.push(cl(nt));
  };
  // Mirror tick's five retained archives. A rotation can leave gaps between files.
  const log = path.join(dir, 'tick.log');
  const logs = [log, ...[1, 2, 3, 4, 5].map(i => log + '.' + i)].filter(p => fs.existsSync(p));
  for (const lp of logs) try {
    for (const raw of fs.readFileSync(lp, 'utf8').split(/\r?\n/)) {
      const l = raw.trim();
      if (!l) continue;
      const o = l.startsWith('{') ? rj(l) : null;
      if (o) {
        if (inW(Date.parse(String(o['timestamp'] ?? o['startedAt'] ?? '')))) add(num(o['requests']), num(o['llmCalls']), num(o['tokens']), num(o['paidRequests']), num(o['backoff']), o['note']);
      } else {
        const m = /^(\d{4}-\d{2}-\d{2}T\S+)\s*(.*)$/.exec(l);
        if (m && inW(Date.parse(m[1]!))) {
          const r = m[2]!, nm = /(?:^|\s)(?:note|error|reason)=(?:"((?:\\.|[^"\\])*)"|'([^']*)'|([^\s]+))/.exec(r);
          add(kv(r, 'requests'), kv(r, 'llm-calls|llmCalls'), kv(r, 'tokens'), kv(r, 'paid-requests|paidRequests'), kv(r, 'backoff'), nm?.[1] ?? nm?.[2] ?? nm?.[3]);
        }
      }
    }
  } catch { /* ignore */ }

  const rem: RemovedModelDigestItem[] = [], deg: DegradedProviderDigest[] = [];
  for (const r of readApplyHistory(dir).receipts) if (inW(Date.parse(r.appliedAt))) {
    if (r.rolledBack) rb++;
    else if (r.success && r.readBackVerified) {
      if (r.appliedAtLevel === 'propose') prop++; else auto++;
      for (const e of r.removedModels ?? []) rem.push({ provider: cl(e.provider, 64), modelId: cl(e.modelId, 160), target: cl(r.target, 160), appliedAt: r.appliedAt });
    }
  }

  const sp = path.join(dir, 'status.json'), stObj = fs.existsSync(sp) ? rj((() => { try { return fs.readFileSync(sp, 'utf8'); } catch { return ''; } })()) : null;
  if (stObj) {
    if (!logs.length && inW(Date.parse(String(stObj['timestamp'] ?? '')))) add(num(stObj['requests']), num(stObj['llmCalls']), num(stObj['tokens']), num(stObj['paidRequests']), 0, null);
    for (const rp of Array.isArray(stObj['providers']) ? stObj['providers'] : []) if (rp && typeof rp === 'object') {
      const p = rp as Record<string, unknown>, st = num(p['status']), bs = num(p['backoffSec']), lb = cl(p['label'] ?? 'UNKNOWN', 40), pf = cl(p['prefix'] ?? 'unknown', 64);
      const rr = typeof p['skipReason'] === 'string' ? p['skipReason'] : undefined, is429 = st === 429 || Boolean(rr && /429|rate[_ -]?limit/i.test(rr)), isBo = bs > 0 || lb === 'BACKOFF';
      nP++; if (is429) n429++; if (isBo) nBo++;
      if (st >= 200 && st < 400 && !isBo && !is429) nOk++;
      else if (is429 || isBo || st >= 400) deg.push({ prefix: pf, status: st, label: lb, backoffSec: bs, ...(rr ? { reason: cl(rr, 200) } : {}) });
    }
  }
  return {
    windowHours: wh, windowStart: new Date(s0).toISOString(), windowEnd: new Date(now).toISOString(),
    totalTicks: ticks, requests: reqs, llmCalls: llm, tokens: tok, paidRequests: paid,
    verifiedApplies: { propose: prop, autoSafe: auto, total: prop + auto }, modelsRemovedCount: rem.length, modelsRemoved: rem, rollbacks: rb,
    providerHealth: { totalProviders: nP, healthyCount: nOk, rateLimited429Count: n429, backoffActiveCount: nBo, backoffEventsInWindow: boW, degradedProviders: deg },
    notes, readOnly: true as const, diskWrites: 0 as const,
  };
}
export type DailyDigestReport = ReturnType<typeof buildDailyDigestReport>;
