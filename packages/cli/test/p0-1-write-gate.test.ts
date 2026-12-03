/**
 * packages/cli/test/p0-1-write-gate.test.ts
 * P0-1: Write gate table (C69 section 2.1) and source origin `unverified`.
 * - allowLiveDbWrite: true is only allowed in production write paths:
 *   adapter-9router (2), adapter-omniroute (2), write.ts (3).
 * - Every writer refuses to run without a WriteAuditContext (fail closed).
 * - sourceOrigin is 'verified' | 'unverified' and never a hardcoded default.
 */
import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  applyStepRemovals,
  applyStepReordering,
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

describe('P0-1 write gate table (C69 section 2.1)', () => {
  it('allowLiveDbWrite: true only appears in the allowed production write paths', () => {
    const allowedFiles = new Set([
      path.join(ROOT, 'packages/cli/src/sync/write.ts'),
      path.join(ROOT, 'packages/adapter-9router/src/index.ts'),
      path.join(ROOT, 'packages/adapter-omniroute/src/index.ts'),
    ]);
    const occurrences: Array<{ file: string; line: number }> = [];
    for (const file of readSrcTsFiles(path.join(ROOT, 'packages'))) {
      for (const { line, text } of codeLines(file)) {
        if (text.includes('allowLiveDbWrite: true')) occurrences.push({ file, line });
      }
    }
    for (const occ of occurrences) {
      expect(
        allowedFiles.has(occ.file),
        `allowLiveDbWrite: true outside the allowed write paths: ${path.relative(
          ROOT,
          occ.file
        )}:${occ.line}`
      ).toBe(true);
    }
    // write.ts has 3 write functions, each adapter has 2 (applyPlan + rollback).
    expect(occurrences.length).toBe(7);
  });

  it('every writer keeps the path guard, the audit context, and both receipt calls', () => {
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
      expect(body, `${name} lost assertWritePathAllowed`).toContain('assertWritePathAllowed(');
      expect(body, `${name} lost requireAuditContext`).toContain('requireAuditContext(');
      expect(body, `${name} lost the intent receipt`).toContain('openIntentReceipts(');
      expect(body, `${name} lost the completion call`).toContain('completeIntentReceipts(');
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
    expect(() =>
      restoreCombosFromBackup('9router', 'C:/does/not/exist.sqlite', undefined as never)
    ).toThrow(/missing WriteAuditContext/);
  });

  it('a context with a blank planHash is still refused', () => {
    expect(() =>
      applyStepRemovals('9router', [change], {
        operation: 'sync-removal',
        planHash: '   ',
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

  it('write.ts derives sourceOrigin from the live-write token, not a constant', () => {
    const writeSrc = fs.readFileSync(
      path.join(ROOT, 'packages/cli/src/sync/write.ts'),
      'utf8'
    );
    expect(writeSrc).toContain("isLiveWriteTokenGranted()");
    expect(writeSrc).toContain("? 'verified'");
  });
});
