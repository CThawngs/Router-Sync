/**
 * test/harness/sandbox-audit.ts
 *
 * Shared os.tmpdir()-only test helper for minting single-use sandbox
 * WriteAuditContext instances in unit and acceptance tests.
 *
 * Strictly calls `issueSandboxTestApprovalToken`, which hard-refuses any
 * `stateDir` or `targetPath` outside `os.tmpdir()`.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Plan, Snapshot, WriteAuditContext } from '@routersync/adapter-sdk';
import { issueSandboxTestApprovalToken } from '@routersync/core';

const createdAuditDirs: string[] = [];

export function cleanupSandboxAuditDirs(): void {
  while (createdAuditDirs.length > 0) {
    const dir = createdAuditDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore cleanup race on Windows
    }
  }
}

function ensureSandboxStateDir(explicitStateDir?: string): string {
  if (explicitStateDir) {
    fs.mkdirSync(explicitStateDir, { recursive: true });
    return explicitStateDir;
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rs-test-audit-'));
  createdAuditDirs.push(dir);
  return dir;
}

export function deriveRouterTargetsFromPlan(routerName: string, plan: Plan): string[] {
  const names = [
    ...plan.additions.map((a) => a.name),
    ...plan.modifications.map((m) => m.name),
    ...plan.deletions,
  ].filter(Boolean);
  const unique = [...new Set(names)];
  return unique.length > 0
    ? unique.map((n) => `router:${routerName}/${n}`)
    : [`router:${routerName}`];
}

export function sandboxFakeRouterAudit(routerName: string, plan: Plan): WriteAuditContext {
  const sDir = ensureSandboxStateDir();
  const dummyPath = path.join(sDir, 'fake-router.sqlite');
  return sandboxRouterPlanAudit({
    dbPath: dummyPath,
    routerName,
    plan,
    stateDir: sDir,
  });
}

export function sandboxRouterPlanAudit(params: {
  dbPath: string;
  routerName: string;
  plan: Plan;
  stateDir?: string | undefined;
  operation?: string | undefined;
  verifiedOrigin?: boolean | undefined;
}): WriteAuditContext {
  const sDir = ensureSandboxStateDir(params.stateDir);
  const targets = deriveRouterTargetsFromPlan(params.routerName, params.plan);
  const planHash = params.plan.id || 'sandbox-plan';
  const tok = issueSandboxTestApprovalToken({
    stateDir: sDir,
    targetPaths: [params.dbPath],
    planHash,
    targets,
    verifiedOrigin: params.verifiedOrigin,
  });
  return {
    operation: params.operation ?? 'sandbox-rehearsal',
    planHash,
    source: 'routersync-test',
    build: '@routersync/test@1.0.0',
    stateDir: sDir,
    approvalToken: tok.token,
    targets,
  };
}

export function sandboxRouterRollbackAudit(params: {
  dbPath: string;
  routerName: string;
  snapshot: Snapshot;
  stateDir?: string | undefined;
}): WriteAuditContext {
  const sDir = ensureSandboxStateDir(params.stateDir);
  const routerKey =
    params.snapshot.target && params.snapshot.target !== 'default'
      ? params.snapshot.target
      : params.routerName;
  const targets = [`router:${routerKey}`];
  const planHash = params.snapshot.id || 'sandbox-rollback';
  const tok = issueSandboxTestApprovalToken({
    stateDir: sDir,
    targetPaths: [params.dbPath],
    planHash,
    targets,
  });
  return {
    operation: 'sandbox-rehearsal',
    planHash,
    source: 'routersync-test',
    build: '@routersync/test@1.0.0',
    stateDir: sDir,
    approvalToken: tok.token,
    routerTargetId: routerKey,
    targets,
  };
}

export function sandboxHarnessAudit(params: {
  harnessId: string;
  configPath: string;
  backupPath?: string | undefined;
  planHash?: string | undefined;
  stateDir?: string | undefined;
}): WriteAuditContext {
  const sDir = ensureSandboxStateDir(params.stateDir);
  const resolvedBak = params.backupPath ?? `${params.configPath}.routersync.bak`;
  const planHash = params.planHash ?? 'sandbox-harness-plan';
  const targets = [`harness:${params.harnessId}`];
  const tok = issueSandboxTestApprovalToken({
    stateDir: sDir,
    targetPaths: [params.configPath, resolvedBak],
    planHash,
    targets,
  });
  return {
    operation: 'sandbox-rehearsal',
    planHash,
    source: 'routersync-test',
    build: '@routersync/test@1.0.0',
    stateDir: sDir,
    approvalToken: tok.token,
    targets,
  };
}
