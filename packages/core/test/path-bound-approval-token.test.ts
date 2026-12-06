/**
 * packages/core/test/path-bound-approval-token.test.ts
 *
 * Hermetic unit & gate tests for path-bound `ApprovalToken` (`allowedTargetPaths`),
 * HMAC payload binding (`PRA-M09`), cross-DB swap rejection, `WriteAuditContext`
 * enforcement, and backward compatibility with legacy daemon tokens.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  APPROVAL_TOKENS_FILENAME,
  ConsentValidationError,
  canonicalJsonStringify,
  computeHmacSha256Hex,
  computePersistentTokenPayload,
  executeGuardedRouterWriteSync,
  issueInteractiveApprovalToken,
  issuePersistentApprovalToken,
  issueSandboxTestApprovalToken,
  normalizeCanonicalTargetPaths,
  openBetterSqlite3,
  readConsentSigningKeyIfPresent,
  verifyAndConsumePersistentApprovalTokenDetailed,
  verifyPersistentApprovalTokenDetailed,
} from '../src/index.js';

function createMinimalSqliteDb(dbPath: string, comboId: string, comboName: string): void {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = openBetterSqlite3(dbPath, { allowLiveDbWrite: true });
  try {
    db.exec(`
      CREATE TABLE combos (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        data TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        sort_order INTEGER NOT NULL,
        system_message TEXT NOT NULL
      );
    `);
    db.prepare(
      'INSERT INTO combos (id, name, data, created_at, updated_at, sort_order, system_message) VALUES (?, ?, ?, ?, ?, ?, ?)'
    ).run(
      comboId,
      comboName,
      JSON.stringify({ name: comboName, models: ['groq/model-a', 'groq/model-b', 'groq/model-c'] }),
      '2026-12-01T00:00:00.000Z',
      '2026-12-01T00:00:00.000Z',
      0,
      ''
    );
  } finally {
    db.close();
  }
}

function sha256File(filePath: string): string {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

describe('path-bound ApprovalToken & WriteGate enforcement (PR-A T4c / PRA-M09)', () => {
  let tmpRoot: string;
  let stateDir: string;
  let dbPath1: string;
  let dbPath2: string;
  const origStdinTty = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');
  const origStdoutTty = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY');

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'rs-c93-pra-tok-'));
    stateDir = path.join(tmpRoot, 'state');
    dbPath1 = path.join(tmpRoot, 'sub1', 'omniroute', 'storage.sqlite');
    dbPath2 = path.join(tmpRoot, 'sub2', 'omniroute', 'storage.sqlite');
    fs.mkdirSync(stateDir, { recursive: true });
    createMinimalSqliteDb(dbPath1, 'combo-uuid-1', 'OmniRoute-Dev');
    createMinimalSqliteDb(dbPath2, 'combo-uuid-1', 'OmniRoute-Dev');
  });

  afterEach(() => {
    if (origStdinTty) {
      Object.defineProperty(process.stdin, 'isTTY', origStdinTty);
    } else {
      Object.defineProperty(process.stdin, 'isTTY', { value: undefined, configurable: true });
    }
    if (origStdoutTty) {
      Object.defineProperty(process.stdout, 'isTTY', origStdoutTty);
    } else {
      Object.defineProperty(process.stdout, 'isTTY', { value: undefined, configurable: true });
    }
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('normalizes, deduplicates, and sorts canonical targetPaths while returning undefined when empty', () => {
    expect(normalizeCanonicalTargetPaths(undefined)).toBeUndefined();
    expect(normalizeCanonicalTargetPaths([])).toBeUndefined();
    expect(normalizeCanonicalTargetPaths(['   '])).toBeUndefined();

    const relVariant = path.join(tmpRoot, 'sub1', '..', 'sub1', 'omniroute', 'storage.sqlite');
    const norm = normalizeCanonicalTargetPaths([dbPath2, dbPath1, relVariant]);
    expect(norm).toBeDefined();
    expect(norm).toHaveLength(2);
    expect(norm![0]! < norm![1]!).toBe(true);
  });

  it('binds allowedTargetPaths into computePersistentTokenPayload while keeping legacy payload byte-identical', () => {
    const nonce = '1'.repeat(64);
    const planHash = '2'.repeat(64);
    const createdAt = 1_700_000_000_000;
    const expiresAt = 1_700_000_300_000;
    const targets = ['router:omniroute/OmniRoute-Dev'];

    const legacyPayload = computePersistentTokenPayload(
      nonce,
      planHash,
      createdAt,
      expiresAt,
      targets
    );
    expect(legacyPayload).toBe(
      `${nonce}:${planHash}:${createdAt}:${expiresAt}:router:omniroute/OmniRoute-Dev`
    );

    const normPaths = normalizeCanonicalTargetPaths([dbPath1]);
    const pathBoundPayload = computePersistentTokenPayload(
      nonce,
      planHash,
      createdAt,
      expiresAt,
      targets,
      normPaths
    );
    expect(pathBoundPayload).not.toBe(legacyPayload);
    expect(pathBoundPayload).toContain('|paths=');
    expect(pathBoundPayload).toBe(`${legacyPayload}|paths=${normPaths!.join(',')}`);
  });

  it('maintains backward compatibility for legacy daemon tokens without allowedTargetPaths', () => {
    const planHash = '3'.repeat(64);
    const targets = ['router:omniroute/OmniRoute-Dev'];
    // Verify normalizeCanonicalTargetPaths works alongside legacy daemon issuance
    const normPaths = normalizeCanonicalTargetPaths([dbPath1]);
    expect(normPaths).toHaveLength(1);

    const legacyIssued = issuePersistentApprovalToken(stateDir, planHash, 60_000, targets);
    expect(legacyIssued.allowedTargetPaths).toBeUndefined();

    const verified = verifyAndConsumePersistentApprovalTokenDetailed(
      stateDir,
      legacyIssued.token,
      planHash,
      targets,
      Date.now(),
      [dbPath1]
    );
    expect(verified.valid).toBe(true);
    expect(verified.allowedTargetPaths).toBeUndefined();
  });

  it('enforces (i) missing WriteAuditContext, (ii) forged HMAC, (iii) wrong planHash, and (iv) replay rejection on path-bound tokens', () => {
    const planHashA = 'a'.repeat(64);
    const planHashB = 'b'.repeat(64);
    const targets = ['router:omniroute/OmniRoute-Dev'];
    const preSha1 = sha256File(dbPath1);

    const issued = issueSandboxTestApprovalToken({
      stateDir,
      targetPaths: [dbPath1],
      planHash: planHashA,
      targets,
    });
    expect(issued.allowedTargetPaths).toEqual(normalizeCanonicalTargetPaths([dbPath1]));

    // (i) Missing WriteAuditContext
    expect(() =>
      executeGuardedRouterWriteSync({
        fnName: 'testMissingAudit',
        dbPath: dbPath1,
        audit: undefined,
        targets,
        mutate: () => undefined,
      })
    ).toThrow(ConsentValidationError);

    // (ii) Forged HMAC signature
    const [nonce] = issued.token.split('.');
    const forgedToken = `${nonce}.${'f'.repeat(64)}`;
    expect(() =>
      executeGuardedRouterWriteSync({
        fnName: 'testForgedHmac',
        dbPath: dbPath1,
        audit: {
          operation: 'apply-plan',
          planHash: planHashA,
          source: 'routersync-cli',
          build: 'test@1.0.0',
          stateDir,
          approvalToken: forgedToken,
          targets,
        },
        targets,
        mutate: () => undefined,
      })
    ).toThrow(ConsentValidationError);

    // (iii) Wrong planHash (must NOT consume token)
    expect(() =>
      executeGuardedRouterWriteSync({
        fnName: 'testWrongPlanHash',
        dbPath: dbPath1,
        audit: {
          operation: 'apply-plan',
          planHash: planHashB,
          source: 'routersync-cli',
          build: 'test@1.0.0',
          stateDir,
          approvalToken: issued.token,
          targets,
        },
        targets,
        mutate: () => undefined,
      })
    ).toThrow(ConsentValidationError);
    expect(sha256File(dbPath1)).toBe(preSha1);

    // Valid consumption on dbPath1 succeeds once
    const okRes = executeGuardedRouterWriteSync({
      fnName: 'testValidConsume',
      dbPath: dbPath1,
      audit: {
        operation: 'apply-plan',
        planHash: planHashA,
        source: 'routersync-cli',
        build: 'test@1.0.0',
        stateDir,
        approvalToken: issued.token,
        targets,
      },
      targets,
      mutate: (db) => {
        db.prepare('UPDATE combos SET updated_at = ? WHERE id = ?').run(
          '2026-12-02T00:00:00.000Z',
          'combo-uuid-1'
        );
      },
    });
    expect(okRes.receiptIds).toHaveLength(1);

    // (iv) Replay of consumed single-use token fails
    expect(() =>
      executeGuardedRouterWriteSync({
        fnName: 'testReplay',
        dbPath: dbPath1,
        audit: {
          operation: 'apply-plan',
          planHash: planHashA,
          source: 'routersync-cli',
          build: 'test@1.0.0',
          stateDir,
          approvalToken: issued.token,
          targets,
        },
        targets,
        mutate: () => undefined,
      })
    ).toThrow(ConsentValidationError);
  });

  it('(v) rejects cross-DB path swap (dbPath1 token replayed against dbPath2) without mutating either DB', () => {
    Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });
    Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true });

    const planHash = 'c'.repeat(64);
    const targets = ['router:omniroute/OmniRoute-Dev'];
    const preSha1 = sha256File(dbPath1);
    const preSha2 = sha256File(dbPath2);

    const interactiveTok = issueInteractiveApprovalToken({
      stateDir,
      planHash,
      targets,
      targetPaths: [dbPath1],
    });
    expect(interactiveTok.allowedTargetPaths).toEqual(normalizeCanonicalTargetPaths([dbPath1]));

    const directMismatch = verifyPersistentApprovalTokenDetailed(
      stateDir,
      interactiveTok.token,
      planHash,
      targets,
      Date.now(),
      [dbPath2]
    );
    expect(directMismatch.valid).toBe(false);
    expect(directMismatch.reason).toBe('target_path_mismatch');

    const missingReqPaths = verifyPersistentApprovalTokenDetailed(
      stateDir,
      interactiveTok.token,
      planHash,
      targets,
      Date.now(),
      undefined
    );
    expect(missingReqPaths.valid).toBe(false);
    expect(missingReqPaths.reason).toBe('target_path_mismatch');

    expect(() =>
      executeGuardedRouterWriteSync({
        fnName: 'testSwappedDbPath',
        dbPath: dbPath2,
        audit: {
          operation: 'apply-plan',
          planHash,
          source: 'routersync-cli',
          build: 'test@1.0.0',
          stateDir,
          approvalToken: interactiveTok.token,
          targets,
        },
        targets,
        mutate: (db) => {
          db.prepare('DELETE FROM combos').run();
        },
      })
    ).toThrow(/target_path_mismatch/);

    expect(sha256File(dbPath1)).toBe(preSha1);
    expect(sha256File(dbPath2)).toBe(preSha2);
  });

  it('(vi) cryptographically binds allowedTargetPaths into per-token sigHex so store tampering fails invalid_signature (kills PRA-M09)', () => {
    const planHash = 'd'.repeat(64);
    const targets = ['router:omniroute/OmniRoute-Dev'];

    const issued = issueSandboxTestApprovalToken({
      stateDir,
      targetPaths: [dbPath1],
      planHash,
      targets,
    });

    // Tamper allowedTargetPaths in approval-tokens.json and re-sign outer store HMAC
    const storeFile = path.join(stateDir, APPROVAL_TOKENS_FILENAME);
    const parsedStore = JSON.parse(fs.readFileSync(storeFile, 'utf8')) as {
      version: 1;
      updatedAt: string;
      tokens: Array<Record<string, unknown>>;
      hmacSha256: string;
    };
    parsedStore.tokens[0]!['allowedTargetPaths'] = normalizeCanonicalTargetPaths([dbPath2]);

    const signingKey = readConsentSigningKeyIfPresent(stateDir);
    expect(signingKey).not.toBeNull();
    const outerCanonical = canonicalJsonStringify({
      version: 1,
      updatedAt: parsedStore.updatedAt,
      tokens: parsedStore.tokens,
    });
    parsedStore.hmacSha256 = computeHmacSha256Hex(signingKey!, outerCanonical);
    fs.writeFileSync(storeFile, `${JSON.stringify(parsedStore, null, 2)}\n`, 'utf8');

    const res = verifyAndConsumePersistentApprovalTokenDetailed(
      stateDir,
      issued.token,
      planHash,
      targets,
      Date.now(),
      [dbPath2]
    );
    expect(res.valid).toBe(false);
    expect(res.reason).toBe('invalid_signature');
  });
});
