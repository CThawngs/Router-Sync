/**
 * packages/core/src/consent/approval-token-store.ts
 *
 * Cross-process HMAC-protected single-use approval token ledger
 * (`<stateDir>/approval-tokens.json`, signed with `<stateDir>/consent-signing.key`).
 *
 * Shares the exact same wire format as `packages/daemon/src/security/approval-token.ts`
 * so daemon-issued tokens can be verified & consumed atomically by MCP `apply_plan`.
 */

import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { atomicWriteFileSync } from '../paths/atomic.js';
import {
  canonicalJsonStringify,
  computeHmacSha256Hex,
  ensureConsentSigningKey,
  readConsentSigningKeyIfPresent,
  verifyHmacSha256Hex,
} from './signing.js';
import {
  type ApprovalTokenOrigin,
  type PersistentApprovalTokenEntry,
  type PersistentApprovalTokenStoreFile,
  type PersistentTokenVerifyDetailedResult,
  type PersistentTokenVerifyResult,
  resolveControlStateDir,
} from './types.js';
import { resolveDeepCanonicalPath } from './sandbox-guard.js';

export const APPROVAL_TOKENS_FILENAME = 'approval-tokens.json';
const HEX_64_RE = /^[0-9a-f]{64}$/i;
const MAX_STORED_TOKENS = 250;

export function normalizeCanonicalTargetPaths(
  targetPaths?: readonly string[] | undefined
): string[] | undefined {
  if (!targetPaths || targetPaths.length === 0) return undefined;
  const foldCase = process.platform === 'win32' || process.platform === 'darwin';
  const normalized = new Set<string>();
  for (const raw of targetPaths) {
    if (typeof raw !== 'string' || raw.trim().length === 0) continue;
    const deep = resolveDeepCanonicalPath(raw.trim());
    normalized.add(foldCase ? deep.toLowerCase() : deep);
  }
  return normalized.size > 0 ? [...normalized].sort() : undefined;
}

export function computePersistentTokenPayload(
  nonceHex: string,
  planHash: string,
  createdAt: number,
  expiresAt: number,
  allowedTargets?: string[] | undefined,
  allowedTargetPaths?: string[] | undefined
): string {
  const targetsSuffix =
    allowedTargets && allowedTargets.length > 0
      ? `:${[...allowedTargets].sort().join(',')}`
      : '';
  const pathsSuffix =
    allowedTargetPaths && allowedTargetPaths.length > 0
      ? `|paths=${[...allowedTargetPaths].sort().join(',')}`
      : '';
  return `${nonceHex}:${planHash}:${createdAt}:${expiresAt}${targetsSuffix}${pathsSuffix}`;
}

function readTokenStoreEntries(stateDir: string, signingKey: Buffer): PersistentApprovalTokenEntry[] | null {
  const filePath = path.join(stateDir, APPROVAL_TOKENS_FILENAME);
  if (!fs.existsSync(filePath)) {
    return [];
  }
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      parsed['version'] !== 1 ||
      typeof parsed['updatedAt'] !== 'string' ||
      !Array.isArray(parsed['tokens']) ||
      typeof parsed['hmacSha256'] !== 'string'
    ) {
      return null;
    }
    const canonical = canonicalJsonStringify({
      version: 1,
      updatedAt: parsed['updatedAt'],
      tokens: parsed['tokens'],
    });
    if (!verifyHmacSha256Hex(signingKey, canonical, parsed['hmacSha256'])) {
      return null;
    }
    return parsed['tokens'] as PersistentApprovalTokenEntry[];
  } catch {
    return null;
  }
}

function writeTokenStoreEntries(
  stateDir: string,
  signingKey: Buffer,
  tokens: PersistentApprovalTokenEntry[],
  nowMs: number
): void {
  const bounded = tokens.slice(-MAX_STORED_TOKENS);
  const updatedAt = new Date(nowMs).toISOString();
  const canonical = canonicalJsonStringify({
    version: 1,
    updatedAt,
    tokens: bounded,
  });
  const hmacSha256 = computeHmacSha256Hex(signingKey, canonical);
  const payload: PersistentApprovalTokenStoreFile = {
    version: 1,
    updatedAt,
    tokens: bounded,
    hmacSha256,
  };
  atomicWriteFileSync(
    path.join(stateDir, APPROVAL_TOKENS_FILENAME),
    `${JSON.stringify(payload, null, 2)}\n`,
    { mode: 0o600 }
  );
}

export interface IssuedPersistentApprovalToken {
  token: string;
  planHash: string;
  allowedTargets?: string[] | undefined;
  allowedTargetPaths?: string[] | undefined;
  sandboxOnly?: boolean | undefined;
  issuedVia?: ApprovalTokenOrigin | undefined;
  createdAt: number;
  expiresAt: number;
  consumed: boolean;
}

export interface IssuePersistentApprovalTokenMeta {
  issuedVia?: ApprovalTokenOrigin | undefined;
  sandboxOnly?: boolean | undefined;
  allowedTargetPaths?: readonly string[] | undefined;
}

export function issuePersistentApprovalToken(
  explicitStateDir: string | undefined,
  planHash: string,
  ttlMs = 300_000,
  allowedTargets?: string[] | undefined,
  nowMs = Date.now(),
  meta?: IssuePersistentApprovalTokenMeta | undefined
): IssuedPersistentApprovalToken {
  const stateDir = resolveControlStateDir(explicitStateDir);
  const signingKey = ensureConsentSigningKey(stateDir);
  const nonceHex = crypto.randomBytes(32).toString('hex');
  const createdAt = nowMs;
  const expiresAt = createdAt + ttlMs;
  const normalizedTargets =
    allowedTargets && allowedTargets.length > 0
      ? [...new Set(allowedTargets.map((t) => t.trim()).filter((t) => t.length > 0))].sort()
      : undefined;
  const normalizedPaths = normalizeCanonicalTargetPaths(meta?.allowedTargetPaths);

  const payload = computePersistentTokenPayload(
    nonceHex,
    planHash,
    createdAt,
    expiresAt,
    normalizedTargets,
    normalizedPaths
  );
  const sigHex = crypto.createHmac('sha256', signingKey).update(payload, 'utf8').digest('hex');

  const existing = readTokenStoreEntries(stateDir, signingKey) ?? [];
  const entry: PersistentApprovalTokenEntry = {
    nonceHex,
    sigHex,
    planHash,
    ...(normalizedTargets ? { allowedTargets: normalizedTargets } : {}),
    ...(normalizedPaths ? { allowedTargetPaths: normalizedPaths } : {}),
    ...(meta?.sandboxOnly !== undefined ? { sandboxOnly: meta.sandboxOnly } : {}),
    ...(meta?.issuedVia !== undefined ? { issuedVia: meta.issuedVia } : {}),
    createdAt,
    expiresAt,
    consumed: false,
  };
  writeTokenStoreEntries(stateDir, signingKey, [...existing, entry], nowMs);

  return {
    token: `${nonceHex}.${sigHex}`,
    planHash,
    ...(normalizedTargets ? { allowedTargets: normalizedTargets } : {}),
    ...(normalizedPaths ? { allowedTargetPaths: normalizedPaths } : {}),
    ...(meta?.sandboxOnly !== undefined ? { sandboxOnly: meta.sandboxOnly } : {}),
    ...(meta?.issuedVia !== undefined ? { issuedVia: meta.issuedVia } : {}),
    createdAt,
    expiresAt,
    consumed: false,
  };
}

function verifyPersistentApprovalTokenInternal(
  explicitStateDir: string | undefined,
  token: string,
  planHash: string,
  requestedTargets: string[] | undefined,
  nowMs: number,
  consume: boolean,
  requestedTargetPaths?: readonly string[] | undefined
): PersistentTokenVerifyDetailedResult {
  if (typeof token !== 'string' || !token.includes('.')) {
    return { valid: false, reason: 'token_not_found' };
  }

  const parts = token.split('.');
  if (parts.length !== 2 || !HEX_64_RE.test(parts[0]!) || !HEX_64_RE.test(parts[1]!)) {
    return { valid: false, reason: 'invalid_signature' };
  }

  const nonceHex = parts[0]!.toLowerCase();
  const sigHex = parts[1]!.toLowerCase();
  const actualSigBuf = Buffer.from(sigHex, 'hex');

  const stateDir = resolveControlStateDir(explicitStateDir);
  const signingKey = readConsentSigningKeyIfPresent(stateDir);
  if (!signingKey) {
    const dummyKey = crypto.randomBytes(32);
    const dummySig = crypto.createHmac('sha256', dummyKey).update(nonceHex, 'utf8').digest();
    crypto.timingSafeEqual(dummySig, actualSigBuf);
    return { valid: false, reason: 'invalid_signature' };
  }

  const entries = readTokenStoreEntries(stateDir, signingKey);
  if (!entries) {
    return { valid: false, reason: 'invalid_signature' };
  }

  const idx = entries.findIndex((e) => e.nonceHex.toLowerCase() === nonceHex);
  if (idx < 0) {
    const dummySig = crypto.createHmac('sha256', signingKey).update(nonceHex, 'utf8').digest();
    crypto.timingSafeEqual(dummySig, actualSigBuf);
    return { valid: false, reason: 'invalid_signature' };
  }

  const record = entries[idx]!;
  const expectedPayload = computePersistentTokenPayload(
    record.nonceHex,
    record.planHash,
    record.createdAt,
    record.expiresAt,
    record.allowedTargets,
    record.allowedTargetPaths
  );
  const expectedSigBuf = crypto.createHmac('sha256', signingKey).update(expectedPayload, 'utf8').digest();
  if (
    expectedSigBuf.length !== actualSigBuf.length ||
    !crypto.timingSafeEqual(expectedSigBuf, actualSigBuf)
  ) {
    return { valid: false, reason: 'invalid_signature' };
  }

  if (record.consumed) {
    return { valid: false, reason: 'token_already_consumed' };
  }

  if (nowMs > record.expiresAt) {
    return { valid: false, reason: 'token_expired' };
  }

  // Wrong planHash does NOT consume token (mirrors daemon approval-token.ts:133-136)
  if (record.planHash !== planHash) {
    return { valid: false, reason: 'plan_hash_mismatch' };
  }

  const normalizedReqTargets =
    requestedTargets && requestedTargets.length > 0
      ? [...new Set(requestedTargets.map((t) => t.trim()).filter((t) => t.length > 0))]
      : undefined;

  if (record.allowedTargets && record.allowedTargets.length > 0 && normalizedReqTargets) {
    const allowedSet = new Set(record.allowedTargets);
    for (const reqTarget of normalizedReqTargets) {
      if (!allowedSet.has(reqTarget)) {
        return { valid: false, reason: 'target_scope_mismatch' };
      }
    }
  }

  if (record.allowedTargetPaths && record.allowedTargetPaths.length > 0) {
    const reqPaths = normalizeCanonicalTargetPaths(requestedTargetPaths);
    if (!reqPaths || reqPaths.length === 0) {
      return { valid: false, reason: 'target_path_mismatch' };
    }
    const allowedPathSet = new Set(record.allowedTargetPaths);
    for (const rp of reqPaths) {
      if (!allowedPathSet.has(rp)) {
        return { valid: false, reason: 'target_path_mismatch' };
      }
    }
  }

  const prevConsumedSet = new Set(record.consumedTargets ?? []);
  if (normalizedReqTargets) {
    for (const reqTarget of normalizedReqTargets) {
      if (prevConsumedSet.has(reqTarget)) {
        return { valid: false, reason: 'token_already_consumed' };
      }
    }
  }

  if (consume) {
    let nextConsumed = true;
    let nextConsumedTargets: string[] | undefined = record.consumedTargets;
    if (
      record.allowedTargets &&
      record.allowedTargets.length > 0 &&
      normalizedReqTargets &&
      normalizedReqTargets.length > 0
    ) {
      const merged = new Set([...prevConsumedSet, ...normalizedReqTargets]);
      nextConsumedTargets = [...merged].sort();
      nextConsumed = record.allowedTargets.every((allowed) => merged.has(allowed));
    }
    const updatedEntries = entries.map((item, i) =>
      i === idx
        ? {
            ...item,
            ...(nextConsumedTargets ? { consumedTargets: nextConsumedTargets } : {}),
            consumed: nextConsumed,
          }
        : item
    );
    writeTokenStoreEntries(stateDir, signingKey, updatedEntries, nowMs);
  }
  return {
    valid: true,
    issuedVia: record.issuedVia,
    sandboxOnly: Boolean(record.sandboxOnly),
    allowedTargets: record.allowedTargets,
    ...(record.allowedTargetPaths ? { allowedTargetPaths: record.allowedTargetPaths } : {}),
  };
}

export function verifyPersistentApprovalToken(
  explicitStateDir: string | undefined,
  token: string,
  planHash: string,
  requestedTargets?: string[] | undefined,
  nowMs = Date.now(),
  requestedTargetPaths?: readonly string[] | undefined
): PersistentTokenVerifyResult {
  const res = verifyPersistentApprovalTokenInternal(
    explicitStateDir,
    token,
    planHash,
    requestedTargets,
    nowMs,
    false,
    requestedTargetPaths
  );
  return res.valid ? { valid: true } : { valid: false, reason: res.reason };
}

export function verifyAndConsumePersistentApprovalToken(
  explicitStateDir: string | undefined,
  token: string,
  planHash: string,
  requestedTargets?: string[] | undefined,
  nowMs = Date.now(),
  requestedTargetPaths?: readonly string[] | undefined
): PersistentTokenVerifyResult {
  const res = verifyPersistentApprovalTokenInternal(
    explicitStateDir,
    token,
    planHash,
    requestedTargets,
    nowMs,
    true,
    requestedTargetPaths
  );
  return res.valid ? { valid: true } : { valid: false, reason: res.reason };
}

export function verifyPersistentApprovalTokenDetailed(
  explicitStateDir: string | undefined,
  token: string,
  planHash: string,
  requestedTargets?: string[] | undefined,
  nowMs = Date.now(),
  requestedTargetPaths?: readonly string[] | undefined
): PersistentTokenVerifyDetailedResult {
  return verifyPersistentApprovalTokenInternal(
    explicitStateDir,
    token,
    planHash,
    requestedTargets,
    nowMs,
    false,
    requestedTargetPaths
  );
}

export function verifyAndConsumePersistentApprovalTokenDetailed(
  explicitStateDir: string | undefined,
  token: string,
  planHash: string,
  requestedTargets?: string[] | undefined,
  nowMs = Date.now(),
  requestedTargetPaths?: readonly string[] | undefined
): PersistentTokenVerifyDetailedResult {
  return verifyPersistentApprovalTokenInternal(
    explicitStateDir,
    token,
    planHash,
    requestedTargets,
    nowMs,
    true,
    requestedTargetPaths
  );
}
