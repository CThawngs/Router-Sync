/**
 * packages/cli/test/p0-1-write-gate.test.ts
 * P0-1: Write gate table (C69 section 2.1) and source origin `unverified`.
 * - allowLiveDbWrite: true is only allowed in production write paths:
 *   adapter-9router (2), adapter-omniroute (2), write.ts (3).
 * - Every writer refuses to run without a WriteAuditContext (fail closed).
 * - sourceOrigin is 'verified' | 'unverified' and never a hardcoded default.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  ConsentValidationError,
  appendApplyReceipt,
  canonicalJsonStringify,
  clearConfiguredRouterDbPaths,
  computeHmacSha256Hex,
  ensureConsentSigningKey,
  issueSandboxTestApprovalToken,
  liveRouterDirs,
  openBetterSqlite3,
  readApplyHistory,
  revokeLiveWriteToken,
  type ApplyHistoryReceipt,
} from '@routersync/core';
import {
  applyStepRemovals,
  applyStepReordering,
  backupRouterDb,
  readCombosWithDetails,
  restoreCombosFromBackup,
} from '../src/sync/write';

const ROOT = path.resolve(__dirname, '../../../');
const SEP = path.sep;

function readSrcTsFiles(dir: string): string[] {
  const out: string[] = [];
  function walk(d: string) {
    for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === 'node_modules' || entry.name === 'dist') continue;
        if (entry.name === 'test' || entry.name === '__tests__') continue;
        walk(full);
      } else if (entry.name.endsWith('.ts') && !full.includes(`${SEP}dist${SEP}`)) {
        out.push(full);
      }
    }
  }
  walk(dir);
  return out;
}

function codeLines(file: string): Array<{ line: number; text: string }> {
  return fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .map((text, i) => ({ line: i + 1, text }))
    .filter(({ text }) => {
      const t = text.trim();
      return !t.startsWith('//') && !t.startsWith('*') && !t.startsWith('/*');
    });
}

describe('P0-1 & C73 §2.1 unified write gate table', () => {
  it('eliminates raw allowLiveDbWrite: true from adapters/CLI and restricts _liveWriteCapability strictly to write-gate.ts', () => {
    const rawAllowOccurrences: Array<{ file: string; line: number }> = [];
    const capOccurrences: Array<{ file: string; line: number }> = [];
    for (const file of readSrcTsFiles(path.join(ROOT, 'packages'))) {
      for (const { line, text } of codeLines(file)) {
        if (text.includes('allowLiveDbWrite: true')) rawAllowOccurrences.push({ file, line });
        if (text.includes('_liveWriteCapability: INTERNAL_LIVE_DB_WRITE_CAPABILITY')) {
          capOccurrences.push({ file, line });
        }
      }
    }
    expect(rawAllowOccurrences).toEqual([]);
    const allowedGateFile = path.join(ROOT, 'packages/core/src/consent/write-gate.ts');
    for (const occ of capOccurrences) {
      expect(occ.file).toBe(allowedGateFile);
    }
    expect(capOccurrences).toHaveLength(2);
  });

  it('every narrow writer delegates through executeGuardedRouterWriteSync with Phase 1 + Phase 2 receipts', () => {
    const src = fs.readFileSync(path.join(ROOT, 'packages/cli/src/sync/write.ts'), 'utf8');
    for (const name of [
      'applyStepRemovals',
      'applyStepReordering',
      'restoreCombosFromBackup',
    ]) {
      const start = src.indexOf(`export function ${name}`);
      expect(start, `${name} not found`).toBeGreaterThan(-1);
      const next = src.indexOf('export function ', start + 1);
      const body = src.slice(start, next === -1 ? undefined : next);
      expect(body, `${name} must delegate through executeGuardedRouterWriteSync`).toContain(
        'executeGuardedRouterWriteSync('
      );
    }
    const gateSrc = fs.readFileSync(
      path.join(ROOT, 'packages/core/src/consent/write-gate.ts'),
      'utf8'
    );
    expect(gateSrc).toContain('requireWriteAuditContext(');
    expect(gateSrc).toContain('verifyAndConsumePersistentApprovalTokenDetailed(');
    expect(gateSrc).toContain('appendApplyReceipt(');
    expect(gateSrc).toContain('completeApplyReceipt(');

    for (const adapterFile of [
      'packages/adapter-9router/src/index.ts',
      'packages/adapter-omniroute/src/index.ts',
    ]) {
      const adapterSrc = fs.readFileSync(path.join(ROOT, adapterFile), 'utf8');
      for (const methodName of ['applyPlan', 'rollback']) {
        const idx = adapterSrc.indexOf(`async ${methodName}(`);
        expect(idx, `${methodName} missing in ${adapterFile}`).toBeGreaterThan(-1);
        const nextAsync = adapterSrc.indexOf('\n  async ', idx + 10);
        const nextPrivate = adapterSrc.indexOf('\n  private ', idx + 10);
        const bounds = [nextAsync, nextPrivate].filter((n) => n > -1);
        const end = bounds.length > 0 ? Math.min(...bounds) : adapterSrc.length;
        expect(
          adapterSrc.slice(idx, end),
          `${adapterFile}#${methodName} must delegate through executeGuardedRouterWrite`
        ).toContain('executeGuardedRouterWrite(');
      }
    }
  });
});

describe('P0-1 writers fail closed without an audit context', () => {
  const change = { id: 'combo-1', name: 'combo-1', remove: ['provider/model'] };
  const reorder = { id: 'combo-1', name: 'combo-1', orderedModelIds: ['provider/model'] };

  it('applyStepRemovals refuses without WriteAuditContext', () => {
    expect(() =>
      applyStepRemovals('9router', [change], undefined as never)
    ).toThrow(/missing WriteAuditContext/);
  });

  it('applyStepReordering refuses without WriteAuditContext', () => {
    expect(() =>
      applyStepReordering('9router', [reorder], undefined as never)
    ).toThrow(/missing WriteAuditContext/);
  });

  it('restoreCombosFromBackup refuses without WriteAuditContext', () => {
    const tmpBak = path.join(os.tmpdir(), `rs-p01-empty-${Date.now()}.sqlite`);
    const db = openBetterSqlite3(tmpBak, { restrictToDir: os.tmpdir() });
    db.exec('CREATE TABLE combos (id TEXT PRIMARY KEY, name TEXT, models TEXT, createdAt TEXT, updatedAt TEXT)');
    db.close();
    try {
      expect(() =>
        restoreCombosFromBackup('9router', tmpBak, undefined as never)
      ).toThrow(/missing WriteAuditContext/);
    } finally {
      fs.rmSync(tmpBak, { force: true });
    }
  });

  it('a context with a blank planHash is still refused', () => {
    expect(() =>
      applyStepRemovals('9router', [change], {
        operation: 'sync-removal',
        planHash: '   ',
        source: 'routersync-cli',
        build: '@routersync/cli@1.0.0',
        stateDir: os.tmpdir(),
        approvalToken: 'tok',
      })
    ).toThrow(/missing WriteAuditContext/);
  });
});

describe('P0-1 sourceOrigin is not hardcoded', () => {
  it('ApplyHistoryReceipt accepts verified | unverified only', () => {
    const typesPath = path.join(ROOT, 'packages/core/src/consent/types.ts');
    const typesContent = fs.readFileSync(typesPath, 'utf8');
    expect(typesContent).toContain("sourceOrigin?: 'verified' | 'unverified' | undefined;");
  });

  it('write-gate.ts derives sourceOrigin dynamically from token origin, not a constant', () => {
    const gateSrc = fs.readFileSync(
      path.join(ROOT, 'packages/core/src/consent/write-gate.ts'),
      'utf8'
    );
    expect(gateSrc).toContain("issuedVia === 'sandbox-test' ? 'unverified' : 'verified'");
  });
});

/**
 * End-to-end receipt contract against an isolated temp sqlite DB and a temp
 * ROUTERSYNC_STATE_DIR. Live router directories are never touched: the first
 * assertion of every test proves the fixture path is outside liveRouterDirs().
 */
describe('P0-1 writers persist a verified, HMAC-signed provenance receipt', () => {
  const ENV_KEYS = [
    'ROUTERSYNC_STATE_DIR',
    'ROUTERSYNC_9ROUTER_DB',
    'ROUTERSYNC_OMNIROUTE_DB',
    'ROUTERSYNC_LIVE_WRITE_TOKEN',
    'LOCALAPPDATA',
  ] as const;
  let tmpDir: string;
  let stateDir: string;
  let savedEnv: Record<string, string | undefined>;

  beforeEach(() => {
    savedEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rs-p0-1-receipt-'));
    stateDir = path.join(tmpDir, 'state');
    fs.mkdirSync(stateDir, { recursive: true });
    const localAppData = path.join(tmpDir, 'local-appdata');
    fs.mkdirSync(localAppData, { recursive: true });
    process.env['ROUTERSYNC_STATE_DIR'] = stateDir;
    process.env['LOCALAPPDATA'] = localAppData;
    delete process.env['ROUTERSYNC_LIVE_WRITE_TOKEN'];
    revokeLiveWriteToken();
    clearConfiguredRouterDbPaths();
  });

  afterEach(() => {
    revokeLiveWriteToken();
    clearConfiguredRouterDbPaths();
    for (const key of ENV_KEYS) {
      const original = savedEnv[key];
      if (original === undefined) delete process.env[key];
      else process.env[key] = original;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function assertOutsideLiveRouterDirs(dbPath: string): void {
    const normalized = path.resolve(dbPath).toLowerCase();
    for (const liveDir of liveRouterDirs()) {
      expect(
        normalized === liveDir || normalized.startsWith(liveDir + path.sep),
        `fixture DB ${dbPath} must not live inside a real router dir (${liveDir})`
      ).toBe(false);
    }
  }

  function createNineRouterDb(): string {
    const dbPath = path.join(tmpDir, 'ninerouter.sqlite');
    assertOutsideLiveRouterDirs(dbPath);
    const db = openBetterSqlite3(dbPath, { restrictToDir: tmpDir });
    try {
      db.exec(`
        CREATE TABLE combos (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          models TEXT NOT NULL,
          createdAt TEXT NOT NULL,
          updatedAt TEXT NOT NULL,
          kind TEXT
        );
        CREATE TABLE settings (id INTEGER PRIMARY KEY, data TEXT NOT NULL);
        INSERT INTO settings (id, data) VALUES (1, '{}');
      `);
      db.prepare(
        'INSERT INTO combos (id, name, models, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?)'
      ).run('n1', 'NineCombo', JSON.stringify(['nvidia/slow', 'openrouter/fast:free']), '2026-01-01', '2026-01-01');
    } finally {
      db.close();
    }
    process.env['ROUTERSYNC_9ROUTER_DB'] = dbPath;
    return dbPath;
  }

  function createOmniRouteDb(): string {
    const dbPath = path.join(tmpDir, 'omniroute.sqlite');
    assertOutsideLiveRouterDirs(dbPath);
    const db = openBetterSqlite3(dbPath, { restrictToDir: tmpDir });
    try {
      db.exec(`
        CREATE TABLE combos (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          data TEXT NOT NULL,
          sort_order INTEGER DEFAULT 0,
          system_message TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
      `);
      const data = JSON.stringify({
        name: 'OmniCombo',
        strategy: 'fallback',
        models: ['nvidia/slow', 'openrouter/fast:free', 'retired/model'],
      });
      db.prepare(
        'INSERT INTO combos (id, name, data, created_at, updated_at) VALUES (?, ?, ?, ?, ?)'
      ).run('o1', 'OmniCombo', data, '2026-01-01', '2026-01-01');
    } finally {
      db.close();
    }
    process.env['ROUTERSYNC_OMNIROUTE_DB'] = dbPath;
    return dbPath;
  }

  /** Reads the ledger through the HMAC-verifying reader; fails the test if it is not valid. */
  function verifiedReceipts(): ApplyHistoryReceipt[] {
    const ledger = readApplyHistory(stateDir);
    expect(ledger.present).toBe(true);
    expect(ledger.errorCode).toBeUndefined();
    expect(ledger.valid).toBe(true);
    return ledger.receipts;
  }

  function expectCompleteReceipt(
    receipt: ApplyHistoryReceipt | undefined,
    expected: { target: string; operation: string; sourceOrigin: 'verified' | 'unverified' }
  ): void {
    expect(receipt, `missing receipt for ${expected.target}`).toBeDefined();
    const r = receipt!;
    expect(r.target).toBe(expected.target);
    expect(r.build).toMatch(/^@routersync\/cli@\S+$/);
    expect(r.operation).toBe(expected.operation);
    expect(r.source).toBe('routersync-cli');
    expect(r.sourceOrigin).toBe(expected.sourceOrigin);
    expect(['interactive-tty', 'non-interactive']).toContain(r.authorizedVia);
    expect(r.success).toBe(true);
    expect(r.readBackVerified).toBe(true);
    expect(r.readBackLevel).toBe('db-real');
  }

  it('applyStepReordering (9router, sandbox test token) writes an unverified but complete, read-back verified receipt', () => {
    const dbPath = createNineRouterDb();
    const tok = issueSandboxTestApprovalToken({
      stateDir,
      targetPaths: [dbPath],
      planHash: 'plan-hash-reorder-9r',
      targets: ['router:9router/NineCombo'],
    });
    const outcome = applyStepReordering(
      '9router',
      [{ id: 'n1', name: 'NineCombo', orderedModelIds: ['openrouter/fast:free', 'nvidia/slow'] }],
      {
        operation: 'rank-apply',
        planHash: 'plan-hash-reorder-9r',
        source: 'routersync-cli',
        build: '@routersync/cli@1.0.0',
        stateDir,
        approvalToken: tok.token,
      }
    );
    expect(outcome.errors).toEqual([]);
    expect(readCombosWithDetails('9router').get('NineCombo')?.models).toEqual([
      'openrouter/fast:free',
      'nvidia/slow',
    ]);

    const receipts = verifiedReceipts();
    expect(receipts).toHaveLength(1);
    expectCompleteReceipt(receipts[0], {
      target: 'router:9router/NineCombo',
      operation: 'rank-apply',
      sourceOrigin: 'unverified',
    });
    expect(receipts[0]!.planHash).toBe('plan-hash-reorder-9r');
  });

  it('applyStepRemovals (omniroute, verified-origin token) records sourceOrigin verified', () => {
    const dbPath = createOmniRouteDb();
    const tok = issueSandboxTestApprovalToken({
      stateDir,
      targetPaths: [dbPath],
      planHash: 'plan-hash-removal-omni',
      targets: ['router:omniroute/OmniCombo'],
      verifiedOrigin: true,
    });
    const outcome = applyStepRemovals(
      'omniroute',
      [{ id: 'o1', name: 'OmniCombo', remove: ['retired/model'] }],
      {
        operation: 'sync-removal',
        planHash: 'plan-hash-removal-omni',
        source: 'routersync-cli',
        build: '@routersync/cli@1.0.0',
        stateDir,
        approvalToken: tok.token,
      }
    );
    expect(outcome.errors).toEqual([]);
    expect(outcome.after['OmniCombo']).toBe(2);

    const receipts = verifiedReceipts();
    expect(receipts).toHaveLength(1);
    expectCompleteReceipt(receipts[0], {
      target: 'router:omniroute/OmniCombo',
      operation: 'sync-removal',
      sourceOrigin: 'verified',
    });
  });

  it('restoreCombosFromBackup writes an undo-restore receipt after a reorder, and the ledger stays valid', () => {
    const dbPath = createOmniRouteDb();
    const backup = backupRouterDb('omniroute');
    expect(backup.integrity).toBe('ok');
    assertOutsideLiveRouterDirs(backup.path);

    const reorderTok = issueSandboxTestApprovalToken({
      stateDir,
      targetPaths: [dbPath],
      planHash: 'plan-hash-reorder-omni',
      targets: ['router:omniroute/OmniCombo'],
    });
    applyStepReordering(
      'omniroute',
      [
        {
          id: 'o1',
          name: 'OmniCombo',
          orderedModelIds: ['retired/model', 'openrouter/fast:free', 'nvidia/slow'],
        },
      ],
      {
        operation: 'rank-apply',
        planHash: 'plan-hash-reorder-omni',
        source: 'routersync-cli',
        build: '@routersync/cli@1.0.0',
        stateDir,
        approvalToken: reorderTok.token,
      }
    );
    const undoTok = issueSandboxTestApprovalToken({
      stateDir,
      targetPaths: [dbPath],
      planHash: 'plan-hash-undo-omni',
      targets: ['router:omniroute/OmniCombo'],
    });
    const restored = restoreCombosFromBackup('omniroute', backup.path, {
      operation: 'undo-restore',
      planHash: 'plan-hash-undo-omni',
      source: 'routersync-cli',
      build: '@routersync/cli@1.0.0',
      stateDir,
      approvalToken: undoTok.token,
      backupPath: backup.path,
    });
    expect(restored.errors).toEqual([]);
    expect(readCombosWithDetails('omniroute').get('OmniCombo')?.models).toEqual([
      'nvidia/slow',
      'openrouter/fast:free',
      'retired/model',
    ]);

    const receipts = verifiedReceipts();
    expect(receipts).toHaveLength(2);
    expectCompleteReceipt(receipts[0], {
      target: 'router:omniroute/OmniCombo',
      operation: 'rank-apply',
      sourceOrigin: 'unverified',
    });
    expectCompleteReceipt(receipts[1], {
      target: 'router:omniroute/OmniCombo',
      operation: 'undo-restore',
      sourceOrigin: 'unverified',
    });
    expect(receipts[1]!.snapshotOrBackupRef).toBe(backup.path);
  });
});

describe('P0-1 apply-history schema: optional provenance, strict when present', () => {
  let stateDir: string;

  beforeEach(() => {
    stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rs-p0-1-schema-'));
  });

  afterEach(() => {
    fs.rmSync(stateDir, { recursive: true, force: true });
  });

  function baseReceipt(): Parameters<typeof appendApplyReceipt>[1] {
    return {
      target: 'harness:hermes',
      planHash: 'plan-hash-legacy',
      appliedAt: new Date().toISOString(),
      appliedAtLevel: 'propose',
      authorizedVia: 'interactive-tty',
      success: true,
      readBackVerified: true,
      readBackLevel: 'file',
      rolledBack: false,
      snapshotOrBackupRef: '',
      build: '@routersync/cli@1.0.0',
      operation: 'test-op',
      source: 'routersync-cli',
      sourceOrigin: 'verified',
    };
  }

  it('accepts a legacy receipt via explicit allowLegacyOmitProvenance and stores no undefined keys while requiring all 4 provenance fields by default', () => {
    const legacyInput = { ...baseReceipt() };
    delete (legacyInput as Record<string, unknown>)['build'];
    delete (legacyInput as Record<string, unknown>)['operation'];
    delete (legacyInput as Record<string, unknown>)['source'];
    delete (legacyInput as Record<string, unknown>)['sourceOrigin'];

    expect(() => appendApplyReceipt(stateDir, legacyInput)).toThrow(ConsentValidationError);

    const receipt = appendApplyReceipt(stateDir, legacyInput, {
      allowLegacyOmitProvenance: true,
    });
    for (const key of ['build', 'operation', 'source', 'sourceOrigin']) {
      expect(Object.prototype.hasOwnProperty.call(receipt, key), `${key} must be omitted`).toBe(false);
    }
    const ledger = readApplyHistory(stateDir);
    expect(ledger.valid).toBe(true);
    expect(ledger.receipts).toHaveLength(1);
  });

  it("accepts authorizedVia 'non-interactive' (written by non-TTY router writes)", () => {
    appendApplyReceipt(stateDir, { ...baseReceipt(), authorizedVia: 'non-interactive' });
    const ledger = readApplyHistory(stateDir);
    expect(ledger.errorCode).toBeUndefined();
    expect(ledger.valid).toBe(true);
  });

  it.each([
    ['empty build', { build: '' }],
    ['empty operation', { operation: '' }],
    ['empty source', { source: '' }],
    ['unknown sourceOrigin', { sourceOrigin: 'trusted-by-default' }],
    ['non-string build', { build: 42 }],
  ])('rejects a receipt with malformed provenance (%s) with ConsentValidationError and CONSENT_SCHEMA_INVALID on disk', (_label, patch) => {
    expect(() =>
      appendApplyReceipt(stateDir, { ...baseReceipt(), ...(patch as object) } as never)
    ).toThrow(ConsentValidationError);

    // Also verify readApplyHistory flags malformed provenance if written onto disk
    const signingKey = ensureConsentSigningKey(stateDir);
    const badReceipt = {
      receiptId: 'bad-prov-receipt-1',
      ...baseReceipt(),
      ...(patch as object),
    };
    const updatedAt = new Date().toISOString();
    const hmacSha256 = computeHmacSha256Hex(
      signingKey,
      canonicalJsonStringify({ version: 1, updatedAt, receipts: [badReceipt] })
    );
    fs.writeFileSync(
      path.join(stateDir, 'apply-history.json'),
      JSON.stringify({ version: 1, updatedAt, receipts: [badReceipt], hmacSha256 }, null, 2),
      'utf8'
    );
    const ledger = readApplyHistory(stateDir);
    expect(ledger.valid).toBe(false);
    expect(ledger.errorCode).toBe('CONSENT_SCHEMA_INVALID');
  });
});

describe('C74 PR107-M3: applyStepRemovals preserves/backfills data.name on OmniRoute', () => {
  it('sets data.name = change.name when OmniRoute combos.data initially lacks name', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rs-p01-m3-'));
    const dbPath = path.join(tmp, 'omni-m3.sqlite');
    const stDir = path.join(tmp, 'state');
    fs.mkdirSync(stDir, { recursive: true });
    const prevEnv = process.env['ROUTERSYNC_OMNIROUTE_DB'];

    try {
      const db = openBetterSqlite3(dbPath, { restrictToDir: tmp });
      db.exec(
        'CREATE TABLE combos (id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, data TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, sort_order INTEGER NOT NULL DEFAULT 0, system_message TEXT DEFAULT NULL)'
      );
      db.prepare(
        'INSERT INTO combos (id, name, data, created_at, updated_at, sort_order, system_message) VALUES (?, ?, ?, ?, ?, ?, ?)'
      ).run(
        'c-no-name',
        'BackfillCombo',
        JSON.stringify({ models: ['openai/gpt-4.1', 'openai/dead-model'] }),
        '2026-12-01T00:00:00.000Z',
        '2026-12-01T00:00:00.000Z',
        0,
        null
      );
      db.close();
      process.env['ROUTERSYNC_OMNIROUTE_DB'] = dbPath;

      const tok = issueSandboxTestApprovalToken({
        stateDir: stDir,
        targetPaths: [dbPath],
        planHash: 'hash-m3',
        targets: ['router:omniroute/BackfillCombo'],
      });
      const res = applyStepRemovals(
        'omniroute',
        [{ id: 'c-no-name', name: 'BackfillCombo', remove: ['openai/dead-model'] }],
        {
          operation: 'sync-removal',
          planHash: 'hash-m3',
          source: 'routersync-cli',
          build: '@routersync/cli@1.0.0',
          stateDir: stDir,
          approvalToken: tok.token,
        }
      );
      expect(res.errors).toEqual([]);

      const ro = openBetterSqlite3(dbPath, { readOnly: true });
      const row = ro.prepare('SELECT data FROM combos WHERE id = ?').get('c-no-name') as {
        data: string;
      };
      ro.close();
      const parsed = JSON.parse(row.data) as Record<string, unknown>;
      expect(parsed['name']).toBe('BackfillCombo');
      expect(parsed['models']).toEqual(['openai/gpt-4.1']);
    } finally {
      if (prevEnv === undefined) delete process.env['ROUTERSYNC_OMNIROUTE_DB'];
      else process.env['ROUTERSYNC_OMNIROUTE_DB'] = prevEnv;
      clearConfiguredRouterDbPaths();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
