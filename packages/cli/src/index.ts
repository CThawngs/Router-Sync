#!/usr/bin/env node
/**
 * packages/cli/src/index.ts
 *
 * RouterSync CLI entry point.
 */

import { Command } from 'commander';
import { readFileSync, realpathSync } from 'node:fs';
try { (process.stdout as any).setDefaultEncoding?.('utf8'); } catch { /* ignore */ }
import { enforceNodeVersion } from './node-check.js';
import { runInitCommand } from './commands/init.js';
import { runScanCommand } from './commands/scan.js';
import { runPlanCommand } from './commands/plan.js';
import { runApplyCommand } from './commands/apply.js';
import { runRollbackCommand } from './commands/rollback.js';
import { runStatusCommand } from './commands/status.js';
// (doctor.js imported dynamically at the doctor handler — V6-1)
import { runMcpInstallCommand } from './commands/mcp-install.js'; // mcp selftest stays eager (doctor-adjacent, small)
// runMcpServeHttpCommand is imported dynamically at its handler — V6-1

import { runResearchCommand } from './commands/research.js';
import { runConfirmAbsentCommand } from './commands/confirm-absent.js';
import { runDiffCommand } from './commands/diff.js';
import {
  runMcpPairCommand,
  runMcpRevokeCommand,
  runMcpListCommand,
} from './commands/mcp-http.js';
// daemon.js imported dynamically at handlers — V6-1 (daemon, pause, resume); daemon-log stays eager
import { runDaemonLogExport } from './commands/daemon-log.js';
// schedule.js imported dynamically at handler — V6-1
// tick.js imported dynamically at handler — V6-3
// track.js imported dynamically at handlers — V6-1
import {
  runMaintainPlanCommand,
  runMaintainApplyCommand,
  runMaintainAuthorizeCommand,
  runMaintainGrantStatusCommand,
  runMaintainRevokeGrantCommand,
  runMaintainCreateCommand,
  runMaintainSecretSelftestCommand,
} from './commands/maintain.js';
import {
  runSyncCommand,
  runUndoCommand,
  runSyncStatusCommand,
  runOmniRouteBackfillCliCommand,
  runApplyPlanCommand,
  runAddPlanCommand,
} from './commands/sync/index.js';
import { runRankCommand } from './commands/rank.js';
import { installWatchdog } from './watchdog.js';
import { runHealthCommand } from './commands/health.js';
// sim.js imported dynamically at handler — V6-3
// storage.js imported dynamically at handler — V6-3
// discover.js imported dynamically at handler — V6-3
// autopilot.js imported dynamically at handler — V6-3
// profile.js imported dynamically at handlers — V6-3
import { runExportLiteLLMCommand } from './commands/export.js';
import {
  runAgentsDiscoverCommand,
  runAgentsDryRunCommand,
  runAgentsApplyCommand,
  runAgentsRollbackCommand,
  runAgentsUpdateCommand,
} from './commands/agents.js';
import {
  runAppsInspectCommand,
  runAppsPlanCommand,
  runAppsApplyCommand,
  runAppsRollbackCommand,
} from './commands/apps.js';
import { runAppsDriftCommand } from './commands/drift.js';
import { installConfiguredRouterDbPaths } from './config/loader.js';

// Enforce Node.js >= 22.0.0 on startup (Condition A7 / AT-100)
enforceNodeVersion();

/** C15 Q1.2: maxRSS is kilobytes on all platforms; convert to MB. */
export function maxRssKbToMb(maxRssKb: number): number {
  return Math.round(maxRssKb / 1024);
}

/**
 * C15 Q1.2: Emit performance metrics on stderr when ROUTERSYNC_PERF=1.
 * process.resourceUsage().maxRSS is reported in KILOBYTES on every platform.
 */
export function installPerfHook(): void {
  if (process.env.ROUTERSYNC_PERF !== '1') return;
  const t0 = process.hrtime.bigint();
  const cpu0 = process.cpuUsage();

  // C20 X1: verify talks to providers, so wall time mixes network latency with
  // CPU work. Count outbound calls (the CLI uses global fetch) so a budget can
  // separate the two. The wrapper only exists when ROUTERSYNC_PERF=1.
  let fetchCount = 0;
  const originalFetch = globalThis.fetch;
  if (typeof originalFetch === 'function') {
    globalThis.fetch = ((input: Parameters<typeof originalFetch>[0], init?: Parameters<typeof originalFetch>[1]) => {
      fetchCount += 1;
      return originalFetch(input, init);
    }) as typeof originalFetch;
  }

  process.on('exit', () => {
    try {
      const elapsedMs = Number(process.hrtime.bigint() - t0) / 1_000_000;
      const cpu = process.cpuUsage(cpu0);
      const ru = process.resourceUsage();
      const payload = {
        pid: process.pid,
        durationMs: Math.round(elapsedMs * 10) / 10,
        cpuUserMs: Math.round(cpu.user / 1000),
        cpuSystemMs: Math.round(cpu.system / 1000),
        cpuTotalMs: Math.round((cpu.user + cpu.system) / 1000),
        maxRssMB: maxRssKbToMb(ru.maxRSS),
        heapUsedMB: Math.round(process.memoryUsage().heapUsed / (1024 * 1024)),
        fetchCount,
      };
      process.stderr.write(`[routersync-perf] ${JSON.stringify(payload)}\n`);
    } catch {
      // Do not crash on exit
    }
  });
}
installPerfHook();

/** Version string taken from the package manifest so it never drifts. */
function readPackageVersion(): string {
  try {
    const manifest = new URL('../package.json', import.meta.url);
    const parsed = JSON.parse(readFileSync(manifest, 'utf8')) as { version?: string };
    return parsed.version ?? '0.0.0';
  } catch {
    return '0.0.0';
  }
}

export interface CliProgramOptions {
  fetchFn?: typeof fetch | undefined;
}

export function createCliProgram(options: CliProgramOptions = {}): Command {
  const program = new Command();

  program
    .name('routersync')
    .description('Keeps model lists and combos in sync across LLM routers and agent harnesses')
    .version(readPackageVersion());

  // C4o/O2: unified CLI hook to install configured router DB paths before any command runs
  program.hook('preAction', (_thisCommand, actionCommand) => {
    const opts = actionCommand.opts() as { config?: string; configPath?: string };
    const isAgents = actionCommand.name() === 'agents' || actionCommand.parent?.name() === 'agents';
    const isAppsConfig = actionCommand.parent?.name() === 'apps' && actionCommand.name() !== 'drift';
    const isLiteLLM = actionCommand.name() === 'litellm' || actionCommand.parent?.name() === 'litellm';
    const isPilotReport = actionCommand.name() === 'pilot-report';
    const isFieldReport = actionCommand.name() === 'field-report';
    const cfg = actionCommand.name() === 'rank' || isAgents || isAppsConfig || isLiteLLM || isPilotReport || isFieldReport
      ? undefined // rank's -c is ranking.yaml, agents'/apps'/litellm's -c is target config, not routersync.yaml
      : (opts.configPath ?? opts.config);
    installConfiguredRouterDbPaths(cfg);
  });

  // init command
  program
    .command('init')
    .description('Initialize a default routersync.yaml configuration file')
    .option('-p, --path <path>', 'Destination path for the configuration file')
    .option('-f, --force', 'Overwrite existing configuration file')
    .option('--json', 'Output result in JSON format')
    .action(async (opts: { path?: string; force?: boolean; json?: boolean }) => {
      await runInitCommand(opts);
    });

  // scan command
  program
    .command('scan')
    .description('Scan configured routers for health and active model combos')
    .option('-c, --config-path <path>', 'Path to routersync.yaml configuration')
    .option('--json', 'Output result in JSON format')
    .option('--completeness', 'Two-round completeness scan (zero-token model-list probes)')
    .option('--parity', 'One snapshot, compare CLI scan vs daemon scan job per pair')
    .option('--per-node [targets]', 'Three per-node key scans >=60s apart for custom nodes (comma-separated router:node list)')
    .option('--delta', 'So catalog trong cache: cũ (mới nhất tốt) vs mới theo cặp + anomaly log (C3q Q1)')
    .option('--catalog-dir <dir>', 'Catalog directory (thí nghiệm trên bản sao)')
    .option('--scan-gap-ms <ms>', 'Required gap between scan rounds in ms (default 60000)', '60000')
    .action(async (opts: { configPath?: string; json?: boolean; completeness?: boolean; parity?: boolean; perNode?: boolean | string; delta?: boolean; catalogDir?: string; scanGapMs?: string }) => {
      const { scanGapMs, ...rest } = opts;
      const scanOpts: Parameters<typeof runScanCommand>[0] = { ...rest };
      if (scanGapMs !== undefined) scanOpts.scanGapMs = Number(scanGapMs);
      await runScanCommand(scanOpts);
    });

  // plan command
  program
    .command('plan')
    .description('Compute deterministic combo changes without writing to routers')
    .option('-c, --config-path <path>', 'Path to routersync.yaml configuration')
    .option('--json', 'Output result in JSON format')
    .action(async (opts: { configPath?: string; json?: boolean }) => {
      await runPlanCommand(opts);
    });

  // apply command
  program
    .command('apply')
    .description('Apply calculated plan to routers (dry-run by default; requires --write)')
    .option('-c, --config-path <path>', 'Path to routersync.yaml configuration')
    .option('--state-dir <dir>', 'Custom control-plane state directory')
    .option('--write', 'Execute live changes (requires interactive TTY or active standing consent)')
    .option('--yes', 'Prohibited by security policy — will be rejected')
    .option('--json', 'Output result in JSON format')
    .action(async (opts: { configPath?: string; stateDir?: string; write?: boolean; yes?: boolean; json?: boolean }) => {
      await runApplyCommand(opts);
    });

  // rollback command
  program
    .command('rollback [snapshotId]')
    .description('Rollback router state to a persisted snapshot (logical row-level restore). DRY-RUN by default; --write requires interactive TTY + confirmation')
    .option('-c, --config-path <path>', 'Path to routersync.yaml configuration')
    .option('--state-dir <dir>', 'Custom control-plane state directory')
    .option('--write', 'Perform the REAL restore (requires interactive TTY and confirmation; default is dry-run)')
    .option('--json', 'Output result in JSON format')
    .action(async (snapshotId: string | undefined, opts: { configPath?: string; stateDir?: string; write?: boolean; json?: boolean }) => {
      await runRollbackCommand({ ...opts, snapshotId });
    });

  // status command
  program
    .command('status')
    .description('Display status, health, freeze state, and per-target consent/read-back levels')
    .option('-c, --config-path <path>', 'Path to routersync.yaml configuration')
    .option('--state-dir <dir>', 'Custom control-plane state directory')
    .option('--json', 'Output result in JSON format')
    .action(async (opts: { configPath?: string; stateDir?: string; json?: boolean }) => {
      await runStatusCommand(opts);
    });

  // consent command group (C45-WP4 §3.3.1 — lazy loaded)
  const consentCmd = program
    .command('consent')
    .description('Manage per-target standing consent policy (30-day TTL, propose | auto-safe | off)');

  consentCmd
    .command('grant')
    .description('Grant standing consent for a specific router combo or writable harness target')
    .requiredOption('--target <target>', 'Canonical target scope (router:<routerId>/<combo> | harness:<id>)')
    .option('--level <level>', 'Consent level: propose | auto-safe | off', 'propose')
    .option('--days <days>', 'Consent TTL in days (1..90, default 30)', '30')
    .option('--state-dir <dir>', 'Custom control-plane state directory')
    .option('--yes', 'Prohibited by security policy — will be rejected')
    .option('--json', 'Output result in JSON format')
    .action(
      async (opts: {
        target: string;
        level?: string;
        days?: string;
        stateDir?: string;
        yes?: boolean;
        json?: boolean;
      }) => {
        const { runConsentGrantCommand } = await import('./commands/consent.js');
        await runConsentGrantCommand(opts);
      }
    );

  consentCmd
    .command('status')
    .description('Display active standing consent policy and expiry status (read-only)')
    .option('--state-dir <dir>', 'Custom control-plane state directory')
    .option('--json', 'Output result in JSON format')
    .action(async (opts: { stateDir?: string; json?: boolean }) => {
      const { runConsentStatusCommand } = await import('./commands/consent.js');
      await runConsentStatusCommand(opts);
    });

  consentCmd
    .command('revoke')
    .description('Revoke standing consent for a target or all targets')
    .option('--target <target>', 'Canonical target scope (or --all)')
    .option('--all', 'Revoke standing consent for all targets')
    .option('--state-dir <dir>', 'Custom control-plane state directory')
    .option('--json', 'Output result in JSON format')
    .action(async (opts: { target?: string; all?: boolean; stateDir?: string; json?: boolean }) => {
      const { runConsentRevokeCommand } = await import('./commands/consent.js');
      await runConsentRevokeCommand(opts);
    });

  // auto command group (C171 §2 — lazy loaded; reuses consent/schedule handlers and their prompts)
  const autoCmd = program
    .command('auto')
    .description('One-step auto-safe automation: status | enable | stop');

  autoCmd
    .command('status')
    .description('Single-screen read-only summary of consent, schedule, ticks, inbox and receipts')
    .option('--state-dir <dir>', 'Custom control-plane state directory')
    .action(async (opts: { stateDir?: string }) => {
      const { runAutoStatusCommand } = await import('./commands/auto.js');
      process.exitCode = await runAutoStatusCommand(opts);
    });

  autoCmd
    .command('enable')
    .description('Grant auto-safe consent then install the 15-minute schedule (both confirmations stay interactive)')
    .option('--target <target>', 'Target scope (router:<routerId>/<combo>)', 'router:9router/9Router-Agent')
    .option('--days <days>', 'Consent TTL in days (1..90)', '7')
    .option('--state-dir <dir>', 'Custom control-plane state directory')
    .action(async (opts: { target?: string; days?: string; stateDir?: string }) => {
      const { runAutoEnableCommand } = await import('./commands/auto.js');
      process.exitCode = await runAutoEnableCommand(opts);
    });

  autoCmd
    .command('stop')
    .description('Revoke all standing consents and uninstall the schedule')
    .option('--state-dir <dir>', 'Custom control-plane state directory')
    .action(async (opts: { stateDir?: string }) => {
      const { runAutoStopCommand } = await import('./commands/auto.js');
      process.exitCode = await runAutoStopCommand(opts);
    });

  // freeze & unfreeze commands (C45-WP4 §3.3.2 — lazy loaded)
  program
    .command('freeze')
    .description('Immediately activate emergency write freeze across CLI, Daemon, and MCP')
    .option('--reason <text>', 'Optional reason recorded in freeze.json')
    .option('--state-dir <dir>', 'Custom control-plane state directory')
    .option('--json', 'Output result in JSON format')
    .action(async (opts: { reason?: string; stateDir?: string; json?: boolean }) => {
      const { runFreezeCommand } = await import('./commands/freeze.js');
      await runFreezeCommand(opts);
    });

  program
    .command('unfreeze')
    .description('Deactivate emergency write freeze (requires interactive TTY confirmation)')
    .option('--state-dir <dir>', 'Custom control-plane state directory')
    .option('--yes', 'Prohibited by security policy — will be rejected')
    .option('--json', 'Output result in JSON format')
    .action(async (opts: { stateDir?: string; yes?: boolean; json?: boolean }) => {
      const { runUnfreezeCommand } = await import('./commands/freeze.js');
      await runUnfreezeCommand(opts);
    });

  // live-check command (C45-WP9: 100% read-only owner live pilot pre-flight - lazy loaded)
  program
    .command('live-check')
    .description('Run 100% read-only pre-flight checks and isolated os.tmpdir() rehearsal for owner live pilot')
    .option('--router-target <scope>', 'Pilot router combo target (e.g. router:omniroute/coding-main)')
    .option('--harness-target <scope>', 'Pilot Tier-A harness target (e.g. harness:hermes)')
    .option('--harness-config-path <path>', 'Optional explicit path override to pilot harness config file')
    .option('-c, --config <path>', 'Path to routersync.yaml configuration')
    .option('--state-dir <dir>', 'Path to RouterSync state directory')
    .option('--require-consent', 'Require active standing consent on both pilot targets to pass')
    .option('--json', 'Emit deterministic machine-readable LiveCheckReport JSON')
    .action(
      async (opts: {
        routerTarget?: string;
        harnessTarget?: string;
        harnessConfigPath?: string;
        config?: string;
        stateDir?: string;
        requireConsent?: boolean;
        json?: boolean;
      }) => {
        const { runLiveCheckCommand } = await import('./commands/live-check.js');
        const report = await runLiveCheckCommand({
          routerTarget: opts.routerTarget,
          harnessTarget: opts.harnessTarget,
          harnessConfigPath: opts.harnessConfigPath,
          config: opts.config,
          stateDir: opts.stateDir,
          requireConsent: opts.requireConsent,
          json: opts.json,
        });
        if (report.status !== 'READY_FOR_OWNER_LIVE_PILOT') {
          process.exitCode = 1;
        }
      }
    );

  // pilot-report command (C46-F6: 100% read-only S9 post-pilot sign-off aggregator - lazy loaded)
  program
    .command('pilot-report')
    .allowUnknownOption(false)
    .allowExcessArguments(false)
    .description('Aggregate read-only post-pilot S9 sign-off metrics without modifying <stateDir>')
    .option('--state-dir <dir>', 'Path to RouterSync control-plane state directory')
    .option('-c, --config <path>', 'Optional path to routersync.yaml configuration')
    .option('--router-target <scope>', 'Optional pilot router combo scope (e.g. router:omniroute/rs-pilot)')
    .option('--harness-target <scope>', 'Optional pilot harness scope (e.g. harness:hermes)')
    .option('--serving-reflection-ms <ms>', 'Optional observed /v1/models reflection latency in ms (reported separately from detectionLatencyMs)')
    .option('--false-removals <n>', 'Owner-observed false removals (required without complete catalog evidence)')
    .option('--unplanned-interventions <n>', 'Owner-observed unplanned interventions (required for a passing report)')
    .option('--pilot-started-at <iso-8601>', 'Restrict evidence to this pilot start, within the last 30 days')
    .option('--accept-vacuous-detection', 'Explicitly waive an empty detection sample, with a report warning')
    .option('--mode <mode>', "Sign-off mode: 'live' (default, rejects synthetic evidence) or 'isolated-fixture' (state dir must be inside os.tmpdir())")
    .option('--out <file>', 'Write formatted report to external file (must be outside <stateDir>)')
    .option('--json', 'Emit deterministic machine-readable PilotReportResult JSON')
    .action(
      async (opts: {
        stateDir?: string;
        config?: string;
        routerTarget?: string;
        harnessTarget?: string;
        servingReflectionMs?: string;
        falseRemovals?: string;
        unplannedInterventions?: string;
        acceptVacuousDetection?: boolean;
        pilotStartedAt?: string;
        mode?: string;
        out?: string;
        json?: boolean;
      }) => {
        const pilotReport = await import('./commands/pilot-report.js');
        await pilotReport.runPilotReportCommand({
          ...opts,
          mode: pilotReport.normalizePilotReportMode(opts.mode),
        });
      }
    );

  // field-report command (C49-T1: 100% read-only sanitized field bundle exporter - lazy loaded)
  program
    .command('field-report')
    .allowUnknownOption(false)
    .allowExcessArguments(false)
    .description('Export sanitized read-only field testing bundle (<= 8 files) outside <stateDir>')
    .requiredOption('--out <dir>', 'Destination directory outside <stateDir> for the <= 8 report files')
    .option('--state-dir <dir>', 'Path to RouterSync control-plane state directory')
    .option('-c, --config <path>', 'Optional path to routersync.yaml configuration')
    .option('--error-rate-threshold <ratio>', 'Provider scan error/unverifiable rate threshold in [0..1] (default 0.2)')
    .option('--expected-interval-ms <ms>', 'Expected scheduled tick interval in ms')
    .option('--slow-tick-ms <ms>', 'Slow tick wall-clock duration threshold in ms (default 30000)')
    .option('--since <iso-8601>', 'Optional lower window timestamp bound (ISO-8601)')
    .option('--until <iso-8601>', 'Optional upper window timestamp bound (ISO-8601)')
    .option('--json', 'Emit deterministic machine-readable FieldReportRunResult summary JSON')
    .action(
      async (opts: {
        out: string;
        stateDir?: string;
        config?: string;
        errorRateThreshold?: string;
        expectedIntervalMs?: string;
        slowTickMs?: string;
        since?: string;
        until?: string;
        json?: boolean;
      }) => {
        const { runFieldReportCommand } = await import('./commands/field-report.js');
        await runFieldReportCommand(opts);
      }
    );

  // doctor command (Condition C4 & AT-95)
  program
    .command('doctor')
    .description('Diagnose harness configuration and circular dependencies')
    .option('-c, --config-path <path>', 'Path to routersync.yaml configuration')
    .option('--hermes <path>', 'Path to hermes config.json')
    .option('--dsh <path>', 'Path to dsh config.yml')
    .option('--json', 'Output result in JSON format')
    .option('--out <file>', 'Write report text to file (UTF-8)')
    .action(async (opts: { configPath?: string; hermes?: string; dsh?: string; json?: boolean; out?: string }) => {
      const report = await (await import('./commands/doctor.js')).runDoctorCommand({
        configPath: opts.configPath,
        hermesConfigPath: opts.hermes,
        dshConfigPath: opts.dsh,
        json: opts.json,
        out: opts.out,
      });
      if (!report.registry.available) {
        console.error(
          `REGISTRY_MISSING: no public registry found (providers=0, source=${report.registry.source}).`
        );
        process.exitCode = 1;
      }
    });

  // mcp command group (Condition C2 & AT-94)
  const mcpCmd = program
    .command('mcp')
    .description('Manage MCP server integrations');

  mcpCmd
    .command('install')
    .description('Install read-only RouterSync MCP server into harness (all 9 WP1 harnesses + openclaw)')
    .requiredOption('--client <client>', 'Harness client type (hermes | claude-code | codex | antigravity | opencode | cursor | grok-bot | openmausbot | dsh | openclaw)')
    .option('--print', 'Print harness configuration snippet without modifying files')
    .option('--write', 'Execute live file modification (requires interactive TTY confirmation)')
    .option('--yes', 'Rejected flag')
    .option('--file <path>', 'Custom path to harness configuration file')
    .option('--json', 'Output result in JSON format')
    .action(async (opts: { client: string; print?: boolean; write?: boolean; yes?: boolean; file?: string; json?: boolean }) => {
      await runMcpInstallCommand({
        client: opts.client,
        print: opts.print,
        write: opts.write,
        targetFile: opts.file,
        json: opts.json,
      });
    });

  mcpCmd
    .command('serve-http')
    .description('Start loopback HTTP MCP server on 127.0.0.1')
    .option('-p, --port <port>', 'Port to bind to (default: 3128)', '3128')
    .action(async (opts: { port?: string }) => {
      await (await import('./commands/mcp-http.js')).runMcpServeHttpCommand({ port: opts.port });
    });

  mcpCmd
    .command('pair')
    .description('Generate single-use 5-minute pairing code for client authentication')
    .option('--client <name>', 'Client name identifier')
    .action((opts: { client?: string }) => {
      runMcpPairCommand({ client: opts.client });
    });

  mcpCmd
    .command('revoke <id>')
    .description('Revoke active MCP authentication token by id')
    .action((id: string) => {
      runMcpRevokeCommand(id);
    });

  mcpCmd
    .command('selftest')
    .description('Run stdio MCP selftest with raw JSON-RPC (--raw)')
    .option('--raw', 'Print raw JSON-RPC frames')
    .action(async (opts: { raw?: boolean }) => {
      if (opts.raw) await (await import('./commands/mcp-selftest.js')).runMcpSelftestRaw();
      else console.log('mcp selftest requires --raw');
    });

  mcpCmd
    .command('list')
    .description('List registered MCP tokens and their status')
    .action(() => {
      runMcpListCommand();
    });

  const researchCmd = program
    .command('research')
    .description('W3 deterministic research (LLM/paid-search NOT RUN by default)');
  researchCmd
    .command('run')
    .description('Run deterministic sources once')
    .option('--once', 'Run once')
    .option('--out <path>', 'Write output to file')
    .action(async (opts: { once?: boolean; out?: string }) => { await runResearchCommand({ subcommand: 'run', once: opts.once, out: opts.out }); });
  researchCmd.command('status').action(async () => { await runResearchCommand({ subcommand: 'status' }); });
  researchCmd
    .command('queue')
    .option('-c, --config <path>', 'Custom path to configuration file (routersync.yaml)')
    .option('--state-dir <dir>', 'Custom state directory')
    .option('--json', 'Output research queue and weekly budget in JSON format')
    .action(async (opts: { config?: string; stateDir?: string; json?: boolean }) => {
      await runResearchCommand({
        subcommand: 'queue',
        configPath: opts.config,
        stateDir: opts.stateDir,
        json: opts.json,
      });
    });
  researchCmd.command('evidence <model>').action(async (model: string) => { await runResearchCommand({ subcommand: 'evidence', model }); });
  researchCmd.command('price-confirm').action(async () => { await runResearchCommand({ subcommand: 'price-confirm' }); });
  researchCmd
    .command('submit [file]')
    .description('Submit research evidence JSON (validated, untrusted, zero router writes)')
    .option('-c, --config <path>', 'Custom path to configuration file (routersync.yaml)')
    .option('--state-dir <dir>', 'Custom state directory')
    .option('--session-id <id>', 'Explicit research session ID for weekly cap accounting')
    .action(
      async (
        file: string | undefined,
        opts: { config?: string; stateDir?: string; sessionId?: string }
      ) => {
        await runResearchCommand({
          subcommand: 'submit',
          file,
          configPath: opts.config,
          stateDir: opts.stateDir,
          sessionId: opts.sessionId,
        });
      }
    );

  // inbox command (Round C4c A8): list, ack, snooze items
  const inboxCmd = program
    .command('inbox')
    .description('Manage notification and proposal inbox');
  inboxCmd
    .command('list')
    .description('List pending inbox items')
    .action(async () => {
      const { runInboxCommand } = await import('./commands/inbox.js');
      await runInboxCommand({ action: 'list' });
    });
  inboxCmd
    .command('ack <id>')
    .description('Acknowledge an inbox item')
    .action(async (id: string) => {
      const { runInboxCommand } = await import('./commands/inbox.js');
      await runInboxCommand({ action: 'ack', id });
    });
  inboxCmd
    .command('snooze <id>')
    .description('Snooze an inbox item for N days')
    .option('--days <days>', 'Number of days to snooze', '7')
    .action(async (id: string, opts: { days: string }) => {
      const { runInboxCommand } = await import('./commands/inbox.js');
      await runInboxCommand({ action: 'snooze', id, days: Number(opts.days) || 7 });
    });

  // diff command (D3 C3d): catalog diff
  program
    .command('diff')
    .description('Diff scan catalogs (NEW / GONE-UNCONFIRMED, no removal proposals)')
    .option('--catalog-dir <dir>', 'Catalog directory')
    .action(async (opts: { catalogDir?: string }) => {
      await runDiffCommand({ catalogDir: opts.catalogDir });
    });

  // dead-models (G1 C3g): 0 token, từ tập id STEP-EXISTS
  program
    .command('dead-models')
    .description('List ABSENT-UNCONFIRMED ids from health STEP-EXISTS set')
    .option('--payload-keys <prefix>', 'Print catalog payload field names for one provider prefix from cache')
    .option('--live-price <prefix>', 'Fetch live prices for one provider and print price evaluation')
    .option('--id <model>', 'Filter evaluation or live price to specific model ID(s) comma-separated')
    .action(async (opts: { payloadKeys?: string; livePrice?: string; id?: string }) => {
      await (await import('./commands/dead-models.js')).runDeadModelsCommand({
        payloadKeys: opts.payloadKeys,
        livePrice: opts.livePrice,
        id: opts.id,
      });
    });

  // confirm-absent command (D1b C3d): probe-only, read-only
  program
    .command('confirm-absent')
    .description('Probe model-existence without writes (--probe-only)')
    .option('-c, --config-path <path>', 'Path to routersync.yaml configuration')
    .option('--probe-only', 'Probe-only mode (never writes routers)')
    .option('--prefix <prefix>', 'Limit to one prefix')
    .option('--ids <ids>', 'Probe danh sách id mất/hong (phân tách bằng dấu phẩy, tối đa 30), cách nhau >=1s (C3q Q1)')
    .action(async (opts: { configPath?: string; probeOnly?: boolean; prefix?: string; ids?: string }) => {
      await runConfirmAbsentCommand({ ...opts, ids: opts.ids ? opts.ids.split(',').map((s) => s.trim()).filter(Boolean) : undefined });
    });

  // daemon command (S1 Read-Only Slice)
  const daemonCmd = program
    .command('daemon')
    .description('Run the RouterSync local daemon (S1 read-only slice)')
    .option('-p, --port <port>', 'Port to bind to (default: 3128)', '3128')
    .option('-c, --config <path>', 'Custom path to configuration file (routersync.yaml)')
    .option('-u, --profile <path>', 'Custom path to user profile (profile.yaml)')
    .option('--interval <minutes>', 'Override scheduler interval in minutes (default: profile schedule, else 15)')
    .option('--mode <mode>', 'Daemon S1 read-only mode (default: observe; use tick/schedule for propose)')
    .option('--once', 'Run one scan tick then exit (no port, no scheduler loop)')
    .option('--json', 'Output startup result in JSON format')
    .action(async (opts: { port?: string; config?: string; profile?: string; interval?: string; mode?: string; once?: boolean; json?: boolean }) => {
      await (await import('./commands/daemon.js')).runDaemonCommand(opts);
    });

  daemonCmd
    .command('pause')
    .description('Pause daemon scheduler (file-backed)')
    .action(async () => {
      await (await import('./commands/daemon.js')).runDaemonPauseCommand();
    });

  daemonCmd
    .command('resume')
    .description('Resume daemon scheduler')
    .action(async () => {
      await (await import('./commands/daemon.js')).runDaemonResumeCommand();
    });

  const daemonLogCmd = daemonCmd
    .command('log')
    .description('Print or export daemon job log (jobs.jsonl)');

  daemonLogCmd
    .command('export')
    .description('Export daemon job log to stdout or file (-o)')
    .option('--out <file>', 'Write log to file instead of stdout')
    .option('--json', 'Output in JSON format')
    .action(async (opts: { out?: string; json?: boolean }) => {
      await runDaemonLogExport(opts);
    });

  // tick command (F1 C4a: single idempotent zero-token tick)
  program
    .command('tick')
    .description('Run a single zero-token catalog & inbox tick (idempotent, file-locked)')
    .option('-c, --config <path>', 'Custom path to configuration file (routersync.yaml)')
    .option('--mode <mode>', 'Autonomy mode: observe | propose | auto-safe (default: propose)', 'propose')
    .option('--grace-cycles <n>', 'Grace cycles before marking missing model DEAD (default: 2)', '2')
    .option('--max-shrink-ratio <ratio>', 'Maximum allowed catalog shrink ratio before shrink-guard blocks (default: 0.3)', '0.3')
    .option('--state-dir <dir>', 'Custom state directory')
    .option('--toast', 'Emit console toast summary when new inbox proposals are created')
    .option('--webhook-url <url>', 'Optional webhook URL for new proposal notifications')
    .option('--json', 'Output tick summary in JSON format')
    .action(
      async (opts: {
        config?: string;
        mode?: string;
        graceCycles?: string;
        maxShrinkRatio?: string;
        stateDir?: string;
        toast?: boolean;
        webhookUrl?: string;
        json?: boolean;
      }) => {
        await (await import('./commands/tick.js')).runTickCommand({
          configPath: opts.config,
          mode: opts.mode,
          graceCycles: opts.graceCycles,
          maxShrinkRatio: opts.maxShrinkRatio,
          stateDir: opts.stateDir,
          toast: opts.toast,
          webhookUrl: opts.webhookUrl,
          json: opts.json,
        });
      }
    );

  // schedule command (W4 / F1 C4a + C45-WP7: install | status | uninstall | --dry-run)
  program
    .command('schedule [action]')
    .description('Manage OS schedule for routersync tick (install | status | uninstall | --dry-run)')
    .option('-c, --config <path>', 'Custom path to configuration file (routersync.yaml)')
    .option('--state-dir <dir>', 'Custom state directory')
    .option('--interval-minutes <n>', 'Scan interval in minutes (default 15)')
    .option('--scheduler <mode>', 'Linux scheduler backend: auto | systemd | cron (default auto)', 'auto')
    .option('--harness <id>', 'Resolve schedule capability from harness-matrix.json for target harness')
    .option('--mode <mode>', 'Autonomy mode for scheduled tick (default propose)', 'propose')
    .option('--dry-run', 'Print schedule artifacts for all 3 OSes without installing')
    .option('--json', 'Output artifacts or status in JSON format')
    .action(
      async (
        action: string | undefined,
        opts: {
          config?: string;
          stateDir?: string;
          harness?: string;
          scheduler?: 'auto' | 'systemd' | 'cron';
          intervalMinutes?: string;
          mode?: string;
          dryRun?: boolean;
          json?: boolean;
        }
      ) => {
        await (await import('./commands/schedule.js')).runScheduleCommand({
          action,
          configPath: opts.config,
          ...opts,
        });
      }
    );

  // combos command group (C15 Q4)
  const combosCmd = program.command('combos').description('Read-only combo diagnostics');

  combosCmd
    .command('stale')
    .description('List 9Router combo steps against direct or snapshot availability evidence (read-only)')
    .option(
      '--router <router>',
      'Target router: 9router | omniroute | all (OmniRoute is omitted until its reader exists)',
      'all'
    )
    .option('--source <source>', 'Availability evidence: direct | snapshot', 'direct')
    .option('--json', 'Output result in JSON format')
    .action(async (opts: { router?: string; source?: string; json?: boolean }) => {
      const { parseStaleSource, runCombosStaleCommand } = await import(
        './commands/combos-stale.js'
      );
      await runCombosStaleCommand({
        router: opts.router,
        source: parseStaleSource(opts.source ?? 'direct'),
        json: opts.json,
      });
    });

  combosCmd
  combosCmd
    .command('probe')
    .description('Try a combo the way a client does (dry-run by default; needs --yes-spend-tokens to send)')
    .option('--mode <mode>', 'combo | step', 'combo')
    .option('--combo <name>', 'Combo to probe (repeatable)', (v: string, prev: string[]) => [...prev, v], [] as string[])
    .option('--all', 'Every combo')
    .option('--yes-spend-tokens', 'Actually send requests (spends the owner\'s tokens)')
    .option('--max-minutes <n>', 'Wall-clock budget for a real run', '40')
    .option('--combo-timeout-sec <n>', 'Per-combo deadline in seconds (1..600, default 120)')
    .option('--stop-after-sec <n>', 'Alias for per-combo deadline (hard cap for a measurement round)')
    .option('--strategy-report', 'Include each combo strategy in the report')
    .option('--only <regex>', 'Step mode: only probe steps matching this regex')
    .option('--timeline', 'Record every new usageHistory row while waiting (1 s poll)')
    .option('--max-tokens <n>', 'max_tokens per request (1..64, default 8)', '8')
    .option('--no-stream', 'Send stream: false')
    .option('--repeat <n>', 'Repeat each combo/step n times', '1')
    .option('--concurrency <n>', 'Combo mode: concurrent requests per attempt (1 or 2)', '1')
    .option('--budget <n>', 'Max requests per run (default 40); stops and lists unmeasured steps')
    .option('--skip-quota-from <file>', 'Skip steps that returned 429/quota recently (repeatable)')
    .option('--json', 'Output result in JSON format')
    .action(
      async (opts: {
        mode?: string;
        combo?: string[];
        all?: boolean;
        yesSpendTokens?: boolean;
        maxMinutes?: string;
        comboTimeoutSec?: string;
        stopAfterSec?: string;
        strategyReport?: boolean;
        only?: string;
        timeline?: boolean;
        maxTokens?: string;
        stream?: boolean;
        repeat?: string;
        concurrency?: string;
        budget?: string;
        skipQuotaFrom?: string[];
        json?: boolean;
      }) => {
        const { runCombosProbeCommand } = await import('./commands/combos-probe.js');
        await runCombosProbeCommand({
          mode: opts.mode === 'step' ? 'step' : 'combo',
          combos: opts.combo ?? [],
          all: opts.all,
          yesSpendTokens: opts.yesSpendTokens,
          maxMinutes: Number(opts.maxMinutes ?? 40),
          comboTimeoutSec: opts.comboTimeoutSec === undefined ? undefined : Number(opts.comboTimeoutSec),
          stopAfterSec: opts.stopAfterSec === undefined ? undefined : Number(opts.stopAfterSec),
          strategyReport: opts.strategyReport === true,
          only: opts.only,
          timeline: opts.timeline,
          maxTokens: opts.maxTokens === undefined ? undefined : Number(opts.maxTokens),
          stream: opts.stream === false ? false : undefined,
          repeat: opts.repeat === undefined ? undefined : Number(opts.repeat),
          concurrency: opts.concurrency === undefined ? undefined : Number(opts.concurrency),
          budget: opts.budget === undefined ? undefined : Number(opts.budget),
          skipQuotaFrom: opts.skipQuotaFrom,
          json: opts.json,
        });
      }
    );

  combosCmd
    .command('plan')
    .description('Build a combo trimming plan from probe results (read-only; writes a plan file only)')
    .option('--router <router>', 'Router to read the current combo order from', '9router')
    .option('--from <file>', 'Probe output file (repeatable)', (v: string, prev: string[]) => [...prev, v], [] as string[])
    .option('--out <file>', 'Where to write the plan JSON', 'combo-plan.json')
    .option('--min-gap-minutes <n>', 'Minimum gap between two runs that must agree', '1')
    .option('--emit-reorder <file>', 'Write a reordered copy of every combo (real names; local only)')
    .option('--order-file <file>', 'Owner-provided step order (one full id per line, # = comment)')
    .option('--order <mode>', 'Order mode: speed (default) or file', 'speed')
    .action(async (opts: {
      router?: string;
      from?: string[];
      out?: string;
      minGapMinutes?: string;
      emitReorder?: string;
      orderFile?: string;
      order?: string;
    }) => {
      const { runCombosPlan } = await import('./commands/combos-plan.js');
      runCombosPlan({
        router: opts.router,
        from: opts.from ?? [],
        out: opts.out ?? 'combo-plan.json',
        minGapMinutes: Number(opts.minGapMinutes ?? 1),
        emitReorder: opts.emitReorder,
        orderFile: opts.orderFile,
        orderMode: opts.order === 'file' ? 'file' : 'speed',
      });
    });

  combosCmd
    .command('reliability')
    .description('Measure per-step reliability from probe results (read-only)')
    .option('--from <file>', 'Probe result file (step mode)')
    .option('--repeat <n>', 'Requests per round', '3')
    .option('--rounds <r>', 'Rounds per step', '2')
    .option('--gap-sec <s>', 'Gap between requests', '5')
    .option('--max-minutes <n>', 'Total budget', '40')
    .option('--budget <n>', 'Max requests per run (default 40)')
    .option('--skip-quota-from <file>', 'Skip recent 429/quota steps (repeatable)')
    .action(async (opts: {
      from?: string;
      repeat?: string;
      rounds?: string;
      gapSec?: string;
      maxMinutes?: string;
      budget?: string;
      skipQuotaFrom?: string[];
    }) => {
      const { runReliability } = await import('./commands/combos-reliability.js');
      const res = await runReliability({
        from: opts.from ?? '',
        repeat: Number(opts.repeat ?? 3),
        rounds: Number(opts.rounds ?? 2),
        gapSec: Number(opts.gapSec ?? 5),
        maxMinutes: Number(opts.maxMinutes ?? 40),
        budget: opts.budget === undefined ? undefined : Number(opts.budget),
        skipQuotaFrom: opts.skipQuotaFrom,
      });
      console.log('xong: ' + res.steps.length + ' bước, chưa đo ' + res.skipped.length + '; ' + res.requests);
    });

  // router command group (C35 R1: lấy mẫu sức khỏe router)
  const routerCmd = program.command('router').description('Router health sampling (read-only)');

  routerCmd
    .command('watch')
    .description('Sample free RAM, router process and /v1/models latency into a JSONL file')
    .option('--router <router>', 'Router to sample', '9router')
    .option('--minutes <n>', 'How long to sample', '10')
    .option('--interval-sec <n>', 'Seconds between samples', '10')
    .option('--combo <name>', 'Also probe this combo every --combo-every-min minutes')
    .option('--combo-every-min <n>', 'Minutes between combo probes', '5')
    .option('--out <file>', 'Where to write the JSONL samples')
    .option('--summarize <file>', 'Print a summary of an existing JSONL file and exit')
    .action(async (opts: { router?: string; minutes?: string; intervalSec?: string; combo?: string; comboEveryMin?: string; out?: string; summarize?: string }) => {
      const { runRouterWatch, runSummarize } = await import('./commands/router-watch.js');
      if (opts.summarize) {
        runSummarize(opts.summarize);
        return;
      }
      const res = await runRouterWatch({
        minutes: Number(opts.minutes ?? 10),
        intervalSec: Number(opts.intervalSec ?? 10),
        combo: opts.combo,
        comboEveryMin: Number(opts.comboEveryMin ?? 5),
        out: opts.out,
      });
      console.log(`đã ghi ${res.samples} mẫu -> ${res.out}`);
    });

  // verify command (Round C4b F3b: multi-layer verification & accounting)
  program
    .command('verify')
    .description('Verify models across 3 layers (L1/L2/L3), assign 6 labels, output accounting line')
    .option('-c, --config <path>', 'Custom path to configuration file (routersync.yaml)')
    .option('--state-dir <dir>', 'Custom state directory')
    .option('--mock-3layer', 'Run verification against 3-layer mock sources (6 canonical test cases)')
    .option('--json', 'Output verify summary in JSON format')
    .option('--full', 'Output full verify JSON (default: compact summary ≤ 100 KB)')
    .option('--out <file>', 'Write JSON output to file instead of stdout')
    .option('--deadline-ms <ms>', 'Verify deadline in milliseconds (default: 60000)')
    .action(
      async (opts: { config?: string; stateDir?: string; mock3layer?: boolean; mock3Layer?: boolean; json?: boolean; full?: boolean; out?: string; deadlineMs?: string }) => {
        await (await import('./commands/verify.js')).runVerifyCommand({
          configPath: opts.config,
          stateDir: opts.stateDir,
          mock3Layer: opts.mock3layer || opts.mock3Layer,
          json: opts.json,
          full: opts.full,
          out: opts.out,
          deadlineMs: opts.deadlineMs ? Number(opts.deadlineMs) : undefined,
        });
      }
    );

  // track command group (Condition TRACK-01 / Zero-Token Tracking)
  const trackCmd = program
    .command('track')
    .description('Zero-token model tracking across providers');

  trackCmd
    .command('once')
    .description('Perform a single model tracking scan across configured providers')
    .option('--providers-file <path>', 'Path to providers JSON configuration file')
    .option('--discover', 'Auto-discover providers from router database')
    .option('--router <router>', 'Router source to discover from (catalog, 9router, omniroute)')
    .option('--plan', 'Compute auto-maintenance plan after tracking')
    .option('--enrich', 'Enrich model metadata (pricing, free status) via zero-token GET')
    .option('--json', 'Output scan result in JSON format')
    .action(async (opts: { providersFile?: string; discover?: boolean; router?: string; plan?: boolean; enrich?: boolean; json?: boolean }) => {
      await (await import('./commands/track.js')).runTrackOnceCommand(opts);
    });

  trackCmd
    .command('watch')
    .description('Continuously monitor model list changes at configured interval')
    .option('--providers-file <path>', 'Path to providers JSON configuration file')
    .option('--interval-sec <seconds>', 'Scan interval in seconds (minimum 300s)', '300')
    .option('--max-runs <count>', 'Maximum number of scan iterations')
    .option('--json', 'Output each scan result in single-line JSON format')
    .action(async (opts: { providersFile?: string; intervalSec?: string; maxRuns?: string; json?: boolean }) => {
      await (await import('./commands/track.js')).runTrackWatchCommand(opts);
    });

  trackCmd
    .command('status')
    .description('Display latest model tracking status across configured providers')
    .option('--providers-file <path>', 'Path to providers JSON configuration file')
    .option('--json', 'Output status in JSON format')
    .action(async (opts: { providersFile?: string; json?: boolean }) => {
      await (await import('./commands/track.js')).runTrackStatusCommand(opts);
    });

  trackCmd
    .command('autostart')
    .description('Print or setup system autostart configuration for model tracker daemon')
    .option('--print', 'Print autostart service configuration instructions without modifying system')
    .action(async (opts: { print?: boolean }) => {
      await (await import('./commands/track.js')).runTrackAutostartCommand(opts);
    });

  // maintain command group (Model Auto-Maintenance / Condition D26)
  const maintainCmd = program
    .command('maintain')
    .description('Zero-token model auto-maintenance and health planner');

  maintainCmd
    .command('plan')
    .description('Generate zero-token auto-maintenance plan for router combos (simulation/dry-run only)')
    .option('-c, --config <path>', 'Path to routersync configuration file')
    .option('--router <router>', 'Target router ID')
    .option('--json', 'Output plan in JSON format')
    .action(async (opts: { config?: string; router?: string; json?: boolean }) => {
      await runMaintainPlanCommand({
        configPath: opts.config,
        router: opts.router,
        json: opts.json,
      });
    });

  maintainCmd
    .command('apply')
    .description('Apply auto-maintenance plan to target combo (restricted to test-<n> combos)')
    .option('--only <combo>', 'Target test combo name to apply (strictly matching ^test-\\d+$)')
    .option('--plan-hash <hash>', 'Exact plan hash computed by maintain plan')
    .option('--agents <agents>', 'Target agents scope validation')
    .option('-y, --yes', 'Bypass confirmation prompt (forbidden for maintain apply)')
    .option('--dry-run', 'Simulate maintain apply without making actual changes')
    .option('-c, --config <path>', 'Path to routersync configuration file')
    .option('--router <router>', 'Target router ID')
    .option('--state-dir <dir>', 'Custom state directory')
    .option('--json', 'Output result in JSON format')
    .action(
      async (opts: {
        only?: string;
        planHash?: string;
        agents?: string;
        yes?: boolean;
        dryRun?: boolean;
        config?: string;
        router?: string;
        stateDir?: string;
        json?: boolean;
      }) => {
        await runMaintainApplyCommand({
          only: opts.only,
          planHash: opts.planHash,
          agents: opts.agents,
          yes: opts.yes,
          dryRun: opts.dryRun,
          configPath: opts.config,
          router: opts.router,
          stateDir: opts.stateDir,
          json: opts.json,
        });
      }
    );

  maintainCmd
    .command('authorize')
    .description('Authorize limited-time write grant for test combos and agents')
    .option('--only <combos>', 'Target test combo names to authorize (comma-separated, strictly matching ^test-\\d+$)')
    .option('--hours <hours>', 'Duration in hours (1-8)', '1')
    .option('--agents <agents>', 'Allowed agents (comma-separated: hermes, dsh)')
    .option('--state-dir <dir>', 'Custom state directory')
    .option('-c, --config <path>', 'Path to routersync configuration file')
    .action(async (opts: { only?: string; hours?: string; agents?: string; stateDir?: string }) => {
      await runMaintainAuthorizeCommand({
        only: opts.only,
        hours: opts.hours,
        agents: opts.agents,
        stateDir: opts.stateDir,
      });
    });

  maintainCmd
    .command('grant-status')
    .description('Display active write grant status')
    .option('--state-dir <dir>', 'Custom state directory')
    .option('--json', 'Output grant status in JSON format')
    .action(async (opts: { stateDir?: string; json?: boolean }) => {
      await runMaintainGrantStatusCommand({
        stateDir: opts.stateDir,
        json: opts.json,
      });
    });

  maintainCmd
    .command('revoke-grant')
    .description('Revoke active write grant immediately')
    .option('--state-dir <dir>', 'Custom state directory')
    .action(async (opts: { stateDir?: string }) => {
      await runMaintainRevokeGrantCommand({
        stateDir: opts.stateDir,
      });
    });

  // C3u U3a: kiểm bí mật trên TTY thật (không mở router, không ghi DB).
  maintainCmd
    .command('secret-selftest')
    .description('Self-test grant secret resolution and validation (tmp state-dir only)')
    .option('--state-dir <dir>', 'Custom state directory')
    .action(async (opts: { stateDir?: string }) => {
      await runMaintainSecretSelftestCommand({
        stateDir: opts.stateDir,
      });
    });

  maintainCmd
    .command('create [name]')
    .description('Create new test combo on router')
    .option('--name <name>', 'Name of test combo to create (strictly matching ^test-\\d+$)')
    .option('--models <models>', 'Comma-separated list of models (at least 2)')
    .option('--free', 'Enforce all models must be verified free')
    .option('--router <router>', 'Target router ID')
    .option('--strategy <strategy>', 'Routing strategy')
    .option('-c, --config <path>', 'Path to routersync configuration file')
    .option('--state-dir <dir>', 'Custom state directory')
    .option('--json', 'Output result in JSON format')
    .action(
      async (
        nameArg: string | undefined,
        opts: {
          name?: string;
          models?: string;
          free?: boolean;
          router?: string;
          strategy?: string;
          config?: string;
          stateDir?: string;
          json?: boolean;
        }
      ) => {
        await runMaintainCreateCommand({
          name: opts.name || nameArg,
          models: opts.models,
          free: opts.free,
          router: opts.router,
          strategy: opts.strategy,
          configPath: opts.config,
          stateDir: opts.stateDir,
          json: opts.json,
        });
      }
    );

  // sync command group (ROUND 56: provider scan + combo step pruning)
  program
    .command('sync')
    .description('Read each provider model list (zero tokens) and prune dead combo steps (plan by default)')
    .option('-c, --config <path>', 'Path to routersync configuration file')
    .option('--router <router>', 'Target router: 9router | omniroute | all', 'all')
    .option('--apply', 'Write the plan after a second "chay" confirmation (backup + read-back first)')
    .option('--scan-gap-ms <ms>', 'Gap between the two scans in ms (minimum 60000)', '60000')
    .option('--timeout-ms <ms>', 'Per-request GET timeout in ms', '15000')
    .option('--json', 'Output result in JSON format')
    .action(
      async (opts: {
        config?: string;
        router?: string;
        apply?: boolean;
        scanGapMs?: string;
        timeoutMs?: string;
        json?: boolean;
      }) => {
        await runSyncCommand({
          configPath: opts.config,
          router: opts.router,
          apply: opts.apply,
          scanGapMs: Math.max(Number(opts.scanGapMs ?? 60000) || 0, 60000),
          timeoutMs: Number(opts.timeoutMs ?? 15000) || 15000,
          json: opts.json,
        });
      }
    );

  program
    .command('undo')
    .description('Restore combo step lists from the newest sync backup (plan by default)')
    .option('--router <router>', 'Target router: 9router | omniroute', '9router')
    .option('--backup <path>', 'Explicit backup file to restore from')
    .option('--apply', 'Perform the restore (requires "chay")')
    .option('--json', 'Output result in JSON format')
    .action(async (opts: { router?: string; backup?: string; apply?: boolean; json?: boolean }) => {
      await runUndoCommand(opts);
    });

  program
    .command('apply-plan')
    .allowUnknownOption(false)
    .description('Preview (read-only default) or apply (--apply) a hash-locked static combo removal plan')
    .requiredOption('--file <path>', 'Path to static removal plan JSON file (schemaVersion: 1)')
    .requiredOption('--expected-plan-hash <hash>', 'Expected 64-character SHA-256 hex digest of canonical plan body')
    .option('--apply', 'Execute backup + gated narrow SQLite write on an interactive TTY')
    .option('-c, --config <path>', 'Optional path to routersync configuration file')
    .option('--state-dir <dir>', 'Optional explicit control-plane state directory')
    .option('--json', 'Output preview or execution summary as JSON')
    .action(
      async (opts: {
        file: string;
        expectedPlanHash: string;
        apply?: boolean;
        config?: string;
        stateDir?: string;
        json?: boolean;
      }) => {
        await runApplyPlanCommand({
          filePath: opts.file,
          expectedPlanHash: opts.expectedPlanHash,
          apply: Boolean(opts.apply),
          configPath: opts.config,
          stateDir: opts.stateDir,
          json: Boolean(opts.json),
        });
      }
    );

  program
    .command('add-plan')
    .allowUnknownOption(false)
    .exitOverride()
    .description('Preview a hash-locked 9Router model-registration and combo-insertion plan (read-only)')
    .requiredOption('--file <path>', 'Path to add-plan JSON file (schemaVersion: 1)')
    .requiredOption('--expected-plan-hash <hash>', 'Expected 64-character SHA-256 hex digest of canonical plan body')
    .option('-c, --config <path>', 'Optional path to routersync configuration file')
    .option('--json', 'Output the preview as JSON')
    .option('--apply', 'Apply after preview: needs a TTY and typing "chay" (default: read-only)')
    .action(
      async (opts: {
        file: string;
        expectedPlanHash: string;
        config?: string;
        json?: boolean;
        apply?: boolean;
      }) => {
        await runAddPlanCommand({
          apply: Boolean(opts.apply),
          filePath: opts.file,
          expectedPlanHash: opts.expectedPlanHash,
          configPath: opts.config,
          json: Boolean(opts.json),
          fetchFn: options.fetchFn,
        });
      }
    );

  program
    .command('sync-status')
    .description('Show combo step counts, newest sync backup, and last sync record')
    .option('-c, --config <path>', 'Path to routersync configuration file')
    .option('--json', 'Output result in JSON format')
    .action(async (opts: { config?: string; json?: boolean }) => {
      await runSyncStatusCommand({ configPath: opts.config, json: opts.json });
    });

  program
    .command('backfill-omniroute-names')
    .description('Preview (--dry-run default) or apply (--write) OmniRoute combos.data.name backfill')
    .option('--db <path>', 'Optional explicit OmniRoute SQLite path')
    .option('--state-dir <dir>', 'Optional explicit state directory')
    .option('--dry-run', 'Strictly read-only preview of missing data.name keys (default)', true)
    .option('--write', 'Execute online backup + gated OmniRouteAdapter.applyPlan (interactive TTY required)')
    .option('--json', 'Output result in JSON format')
    .action(
      async (opts: {
        db?: string;
        stateDir?: string;
        dryRun?: boolean;
        write?: boolean;
        json?: boolean;
      }) => {
        await runOmniRouteBackfillCliCommand({
          dbPath: opts.db,
          stateDir: opts.stateDir,
          write: Boolean(opts.write),
          json: opts.json,
        });
      }
    );

  // rank command (Policy §8.4 Lexicographic + Dynamic Tiers + D1 Interleaving)
  program
    .command('rank')
    .description('Evaluate, score, and rank combo models (Policy §8.4 + Dynamic Tiers + D1)')
    .option('--router <router>', 'Target router: 9router | omniroute | all', 'all')
    .option('-c, --config <path>', 'Custom path to ranking.yaml configuration')
    .option('--dry-run', 'Preview changes without modifying router databases (default)', true)
    .option('--apply', 'Apply ranked step ordering to routers (requires confirmation)')
    .option('--scan-gap-ms <ms>', 'Wait gap between scans in milliseconds (default: 60000)')
    .option('--scan', 'Optional scan trigger')
    .option('--json', 'Output result in JSON format (compact summary ≤ 100 KB by default)')
    .option('--full', 'Output full JSON result (may be large; use with --json)')
    .option('--out <file>', 'Write JSON output to file instead of stdout')
    .option('--write-outputs', 'Write CLASSIFY.txt, UNRATED.txt, and RANK-PREVIEW.txt to disk')
    .option('--output-dir <dir>', 'Directory to write output files')
    .action(
      async (opts: {
        router?: string;
        config?: string;
        dryRun?: boolean;
        apply?: boolean;
        scanGapMs?: string;
        scan?: boolean;
        json?: boolean;
        full?: boolean;
        out?: string;
        writeOutputs?: boolean;
        outputDir?: string;
      }) => {
        await runRankCommand({
          ...opts,
          scanGapMs: opts.scanGapMs ? Number(opts.scanGapMs) : undefined,
        });
      }
    );

  // health command (Round 61: read-only router health)
  program
    .command('health')
    .description('Read-only router health report (zero model calls, zero tokens)')
    .option('--router <router>', 'Target router: 9router | omniroute | all', 'all')
    .option('--days <days>', 'Lookback window in days (default: 7)', '7')
    .option('--json', 'Output result in JSON format')
    .option('--out <file>', 'Write report text to file (UTF-8)')
    .option('--prefix-map', 'Print prefix -> provider connection mapping only')
    .option('--summary', 'Print concise HEAlTH summary ≤150 lines (F2)')
    .option('--full', 'Print full health (outside package)')
    .action(async (opts: { router?: string; days?: string; json?: boolean; out?: string; prefixMap?: boolean; summary?: boolean; full?: boolean }) => {
      const healthOpts: { router?: string; days?: number; json?: boolean; out?: string; prefixMap?: boolean; summary?: boolean } = {};
      if (opts.router !== undefined) healthOpts.router = opts.router;
      if (opts.days !== undefined) healthOpts.days = Number(opts.days);
      if (opts.json !== undefined) healthOpts.json = opts.json;
      if (opts.out !== undefined) healthOpts.out = opts.out;
      if (opts.prefixMap !== undefined) healthOpts.prefixMap = opts.prefixMap;
      if (opts.summary !== undefined) healthOpts.summary = opts.summary;
      await runHealthCommand(healthOpts);
    });

  // sim command (A6: 7-day simulation on redacted copies, undo to raw)
  program
    .command('sim')
    .description('7-day simulation on redacted DB copies with final undo (zero live writes)')
    .option('--days <days>', 'Simulation length in days (default: 7)', '7')
    .option('--out <file>', 'Write report text to file (UTF-8)')
    .action(async (opts: { days?: string; out?: string }) => {
      const simOpts: { days?: number; out?: string } = {};
      if (opts.days !== undefined) simOpts.days = Number(opts.days);
      if (opts.out !== undefined) simOpts.out = opts.out;
      await (await import('./commands/sim.js')).runSimCommand(simOpts);
    });

  // storage command (B1: read-only storage inspection on a copy)
  const storageCmd = program
    .command('storage')
    .description('Read-only storage inspection (copy-based, allow-listed columns)');

  storageCmd
    .command('inspect')
    .description('Inspect OmniRoute storage tables: key_value, discovery_results, provider_specific_data, model_combo_mappings, model_capabilities')
    .option('--router <router>', 'Target router: omniroute', 'omniroute')
    .option('--out <file>', 'Write report text to file (UTF-8)')
    .action(async (opts: { router?: string; out?: string }) => {
      const stOpts: { router?: string; out?: string } = {};
      if (opts.router !== undefined) stOpts.router = opts.router;
      if (opts.out !== undefined) stOpts.out = opts.out;
      await (await import('./commands/storage.js')).runStorageInspectCommand(stOpts);
    });

  // discover command (Round 61: read-only model discovery)
  program
    .command('discover')
    .description('Read-only model discovery vs snapshot baseline (zero model calls)')
    .option('--json', 'Output result in JSON format')
    .option('--out <file>', 'Write report text to file (UTF-8)')
    .option('--full', 'Print full report (not truncated)')
    .action(async (opts: { json?: boolean; out?: string; full?: boolean }) => {
      const discoverOpts: { json?: boolean; out?: string; full?: boolean } = {};
      if (opts.json !== undefined) discoverOpts.json = opts.json;
      if (opts.out !== undefined) discoverOpts.out = opts.out;
      if (opts.full !== undefined) discoverOpts.full = opts.full;
      await (await import('./commands/discover.js')).runDiscoverCommand(discoverOpts);
    });

  // autopilot command group (Round 61: propose-only auto-maintenance plan)
  const autopilotCmd = program
    .command('autopilot')
    .description('Propose-only auto-maintenance plan (no writes at R61)');

  autopilotCmd
    .command('plan')
    .description('Generate unified auto-maintenance plan per router (propose only)')
    .option('--json', 'Output result in JSON format')
    .option('--out <file>', 'Write JSON plan to an additional file path')
    .option('--keep-head <n>', 'Keep first N combo steps unmoved (default 0)')
    .action(async (opts: { json?: boolean; out?: string; keepHead?: string }) => {
      const autoOpts: { json?: boolean; out?: string; keepHead?: number } = {};
      if (opts.json !== undefined) autoOpts.json = opts.json;
      if (opts.out !== undefined) autoOpts.out = opts.out;
      if (opts.keepHead !== undefined) autoOpts.keepHead = Number(opts.keepHead);
      await (await import('./commands/autopilot.js')).runAutopilotPlanCommand(autoOpts);
    });

  // profile command group (Round 59: User Profile, P1-P3 General, C1-C5 Combo Rules)
  const profileCmd = program
    .command('profile')
    .description('Manage user profile, workload preferences (P1-P3) and combo constraints (C1-C5)');

  profileCmd
    .command('init')
    .description('Initialize or reconfigure user profile')
    .option('-p, --path <path>', 'Custom profile file path')
    .option('-y, --yes', 'Non-interactive mode with default or specified options')
    .option('--workload <role>', 'Workload role: coding | reasoning | general-chat | agent')
    .option('--cost <pref>', 'Cost preference: free-only | budget | performance-first')
    .option('--strategy <strat>', 'Routing strategy: fallback | round-robin | priority-matrix')
    .action(
      async (opts: {
        path?: string;
        yes?: boolean;
        workload?: string;
        cost?: string;
        strategy?: string;
      }) => {
        await (await import('./commands/profile.js')).runProfileCommand({ subcommand: 'init', ...opts });
      }
    );

  profileCmd
    .command('show')
    .description('Display current user profile summary')
    .option('-p, --path <path>', 'Custom profile file path')
    .option('--json', 'Output in JSON format')
    .action(async (opts: { path?: string; json?: boolean }) => {
      await (await import('./commands/profile.js')).runProfileCommand({ subcommand: 'show', ...opts });
    });

  profileCmd
    .command('export')
    .description('Export profile in JSON format')
    .option('-p, --path <path>', 'Custom profile file path')
    .option('--json', 'Output in JSON format')
    .action(async (opts: { path?: string; json?: boolean }) => {
      await (await import('./commands/profile.js')).runProfileCommand({ subcommand: 'export', ...opts });
    });

  profileCmd
    .command('interview')
    .description('Run or inspect the <= 12-question adaptive user interview (or legacy W2 interview)')
    .option('-p, --path <path>', 'Custom profile file path')
    .option('--adaptive', 'Use the C45 WP6 <= 12-question adaptive interview flow')
    .option('--answers <jsonOrFile>', 'Evaluate answers from JSON string or file path')
    .option('--write', 'Persist validated adaptive profile to profile.yaml')
    .option('--json', 'Output in JSON format')
    .action(
      async (opts: {
        path?: string;
        adaptive?: boolean;
        answers?: string;
        write?: boolean;
        json?: boolean;
      }) => {
        await (await import('./commands/profile.js')).runProfileCommand({
          subcommand: 'interview',
          ...opts,
        });
      }
    );

  profileCmd.action(async () => {
    await (await import('./commands/profile.js')).runProfileCommand({ subcommand: 'show' });
  });

  // litellm command group (C45 WP5: Lossless LiteLLM YAML CST Config Adapter)
  const litellmCmd = program
    .command('litellm')
    .description('Lossless LiteLLM Proxy config.yaml adapter (inspect | plan | apply | rollback)');

  litellmCmd
    .command('inspect')
    .description('Inspect LiteLLM config.yaml deployments, credential pools, and fallbacks (read-only)')
    .requiredOption('-c, --config <path>', 'Path to LiteLLM config.yaml')
    .option('--json', 'Output result in JSON format')
    .action(async (opts: { config: string; json?: boolean }) => {
      const { runLiteLLMCommand } = await import('./commands/litellm.js');
      runLiteLLMCommand({ subcommand: 'inspect', config: opts.config, json: opts.json });
    });

  litellmCmd
    .command('plan')
    .description('Plan lossless YAML CST sync for a LiteLLM combo without modifying disk')
    .requiredOption('-c, --config <path>', 'Path to LiteLLM config.yaml')
    .option('-u, --profile <path>', 'Optional user profile.yaml path')
    .option('--combo <alias>', 'Target primary model_name alias (default: routersync-default)')
    .option('--models <csv>', 'Comma-separated <provider>/<modelId> steps (at least 2)')
    .option('--strategy <strategy>', 'Routing strategy: fallbacks | simple-shuffle | least-busy')
    .option('--json', 'Output plan in JSON format')
    .action(
      async (opts: {
        config: string;
        profile?: string;
        combo?: string;
        models?: string;
        strategy?: 'fallbacks' | 'simple-shuffle' | 'least-busy';
        json?: boolean;
      }) => {
        const { runLiteLLMCommand } = await import('./commands/litellm.js');
        runLiteLLMCommand({ subcommand: 'plan', ...opts });
      }
    );

  litellmCmd
    .command('apply')
    .description('Apply lossless YAML CST sync to a sandbox LiteLLM config.yaml with .routersync.bak + read-back')
    .requiredOption('-c, --config <path>', 'Path to sandbox LiteLLM config.yaml')
    .option('-u, --profile <path>', 'Optional user profile.yaml path')
    .option('--combo <alias>', 'Target primary model_name alias (default: routersync-default)')
    .option('--models <csv>', 'Comma-separated <provider>/<modelId> steps (at least 2)')
    .option('--strategy <strategy>', 'Routing strategy: fallbacks | simple-shuffle | least-busy')
    .option('--plan-hash <hash>', 'Optional expected SHA-256 planHash')
    .option('--backup <path>', 'Optional custom backup path (default: <config>.routersync.bak)')
    .option('--json', 'Output apply result in JSON format')
    .action(
      async (opts: {
        config: string;
        profile?: string;
        combo?: string;
        models?: string;
        strategy?: 'fallbacks' | 'simple-shuffle' | 'least-busy';
        planHash?: string;
        backup?: string;
        json?: boolean;
      }) => {
        const { runLiteLLMCommand } = await import('./commands/litellm.js');
        runLiteLLMCommand({
          subcommand: 'apply',
          config: opts.config,
          profile: opts.profile,
          combo: opts.combo,
          models: opts.models,
          strategy: opts.strategy,
          expectedPlanHash: opts.planHash,
          backup: opts.backup,
          json: opts.json,
        });
      }
    );

  litellmCmd
    .command('rollback')
    .description('Restore LiteLLM config.yaml byte-for-byte from .routersync.bak')
    .requiredOption('-c, --config <path>', 'Path to LiteLLM config.yaml')
    .option('--backup <path>', 'Optional custom backup path (default: <config>.routersync.bak)')
    .option('--json', 'Output rollback result in JSON format')
    .action(async (opts: { config: string; backup?: string; json?: boolean }) => {
      const { runLiteLLMCommand } = await import('./commands/litellm.js');
      runLiteLLMCommand({
        subcommand: 'rollback',
        config: opts.config,
        backup: opts.backup,
        json: opts.json,
      });
    });

  const exportCmd = program
    .command('export')
    .description('Export combos to external proxy configurations');

  exportCmd
    .command('litellm [combo]')
    .description('Export combo to LiteLLM Proxy YAML configuration')
    .option('--combo <name>', 'Name of combo to export (e.g. test-3)')
    .option('--router <router>', 'Router ID')
    .option('-c, --config <path>', 'Path to routersync configuration file')
    .option('--out <path>', 'Output file path')
    .option('--alias <alias>', 'Alias name for the exported proxy model')
    .option('--retries <count>', 'Number of retries in router_settings', '2')
    .option('--strategy <strategy>', 'Routing strategy in router_settings', 'simple-shuffle')
    .action(
      async (
        comboArg: string | undefined,
        opts: {
          combo?: string;
          router?: string;
          config?: string;
          out?: string;
          alias?: string;
          retries?: string;
          strategy?: string;
        }
      ) => {
        await runExportLiteLLMCommand({
          combo: comboArg || opts.combo,
          router: opts.router,
          config: opts.config,
          out: opts.out,
          alias: opts.alias,
          retries: opts.retries,
          strategy: opts.strategy,
        });
      }
    );

  // apps command group — read-only agent app inspection (no write flag)
  const appsCmd = program
    .command('apps')
    .description('Inspect agent app configuration (read-only)');

  appsCmd
    .command('inspect')
    .description('Read provider/model configuration of supported agent apps')
    .option('--app <app>', 'Target app (hermes, dsh, opencode)')
    .option('--home <dir>', 'Custom user home directory')
    .option('-c, --config <path>', 'Explicit config file (single app only)')
    .option('--json', 'Output results in JSON format')
    .action(async (opts: { app?: string; home?: string; config?: string; json?: boolean }) => {
      await runAppsInspectCommand({
        app: opts.app,
        home: opts.home,
        config: opts.config,
        json: opts.json,
      });
    });

  appsCmd
    .command('drift-model')
    .description('Đối chiếu model mà OpenMausBot trỏ tới với router (chỉ đọc)')
    .option('--home <dir>', 'Custom user home directory')
    .option('-c, --config <path>', 'Explicit OpenMausBot config file')
    .option('--from <file>', 'Reliability result file (repeatable)', (v: string, prev: string[]) => [...prev, v], [] as string[])
    .action(async (opts: { home?: string; config?: string; from?: string[] }) => {
      const { runAppsDrift } = await import('./commands/apps-drift.js');
      runAppsDrift({ homeDir: opts.home, configPath: opts.config, from: opts.from });
    });

  appsCmd
    .command('drift')
    .description('Đối chiếu model app agent với trạng thái router (chỉ đọc)')
    .option('--app <app>', 'Target app (hermes, dsh, opencode)')
    .option('--router <router>', 'Router để đối chiếu (9router, omniroute)')
    .option('--home <dir>', 'Custom user home directory')
    .option('-c, --config <path>', 'routersync.yaml hoặc config app (single app only)')
    .option('--redact', 'Che tên provider không public (mặc định bật khi ghi tệp)')
    .option('--no-redact', 'Tắt che tên provider')
    .option('--json', 'Output results in JSON format')
    .action(async (opts: { app?: string; router?: string; home?: string; config?: string; redact?: boolean; json?: boolean }) => {
      await runAppsDriftCommand({
        app: opts.app,
        router: opts.router,
        home: opts.home,
        config: opts.config,
        redact: opts.redact,
        json: opts.json,
      });
    });

  appsCmd
    .command('plan')
    .description('Compute Direction A model list plan for a target harness (read-only)')
    .requiredOption('--app <app>', 'Target harness ID from harness-matrix.json')
    .option('--catalog <path>', 'Path to verified provider catalog JSON (defaults to <stateDir>/tick-catalog.json)')
    .option('--state-dir <dir>', 'Custom control-plane state directory')
    .option('-c, --config <path>', 'Explicit harness config file path')
    .option('--home <dir>', 'Custom user home directory')
    .option('--json', 'Output plan in JSON format')
    .action(
      async (opts: {
        app: string;
        catalog?: string;
        stateDir?: string;
        config?: string;
        home?: string;
        json?: boolean;
      }) => {
        await runAppsPlanCommand(opts);
      }
    );

  appsCmd
    .command('apply')
    .description('Apply lossless model list plan to a target harness (--write with standing consent or --sandbox-copy)')
    .requiredOption('--app <app>', 'Target harness ID from harness-matrix.json')
    .requiredOption('-c, --config <path>', 'Path to harness config file')
    .option('--catalog <path>', 'Path to verified provider catalog JSON (defaults to <stateDir>/tick-catalog.json)')
    .option('--state-dir <dir>', 'Custom control-plane state directory')
    .option('--home <dir>', 'Custom user home directory')
    .option('--write', 'Execute controlled write (requires standing consent; propose requires interactive TTY confirmation)')
    .option('--sandbox-copy', 'Confirm target config is an isolated sandbox copy in os.tmpdir()')
    .option('--yes', 'Prohibited by security policy ? will be rejected')
    .option('--plan-hash <hash>', 'Expected planHash from apps plan')
    .option('--backup <path>', 'Custom backup file path')
    .option('--json', 'Output apply result in JSON format')
    .action(
      async (opts: {
        app: string;
        config: string;
        catalog?: string;
        stateDir?: string;
        home?: string;
        write?: boolean;
        sandboxCopy?: boolean;
        yes?: boolean;
        planHash?: string;
        backup?: string;
        json?: boolean;
      }) => {
        await runAppsApplyCommand(opts);
      }
    );

  appsCmd
    .command('rollback')
    .description('Restore harness config byte-for-byte from backup')
    .requiredOption('--app <app>', 'Target harness ID from harness-matrix.json')
    .requiredOption('-c, --config <path>', 'Path to harness config file')
    .option('--backup <path>', 'Explicit backup file path')
    .option('--expected-sha256 <hash>', 'Expected pre-apply SHA-256 hex')
    .option('--state-dir <dir>', 'Custom control-plane state directory')
    .option('--write', 'Execute restore from backup')
    .option('--json', 'Output rollback result in JSON format')
    .action(
      async (opts: {
        app: string;
        config: string;
        backup?: string;
        expectedSha256?: string;
        stateDir?: string;
        write?: boolean;
        json?: boolean;
      }) => {
        await runAppsRollbackCommand({
          app: opts.app,
          config: opts.config,
          backup: opts.backup,
          expectedPreSha256: opts.expectedSha256,
          stateDir: opts.stateDir,
          write: opts.write,
          json: opts.json,
        });
      }
    );

  // agents command group (Agent Configuration Management / Condition AGENT-WRITE-01)
  const agentsCmd = program
    .command('agents')
    .description('Manage agent harness model definitions (Hermes Agent, DeepSeek Harness)');

  agentsCmd
    .command('discover')
    .description('Discover configuration files for supported agent harnesses')
    .option('--agent <agent>', 'Target agent (hermes, dsh, or all)', 'all')
    .option('--home <dir>', 'Custom user home directory')
    .option('--json', 'Output results in JSON format')
    .action(async (opts: { agent?: string; home?: string; json?: boolean }) => {
      await runAgentsDiscoverCommand({
        agent: opts.agent,
        home: opts.home,
        json: opts.json,
      });
    });

  agentsCmd
    .command('dry-run')
    .description('Preview model list additions/modifications for target agents')
    .option('--agent <agent>', 'Target agent (hermes, dsh, or all)', 'all')
    .option('--models <models>', 'Comma-separated model IDs (defaults to test-3)', 'test-3')
    .option('--provider <provider>', 'Provider identifier in agent config')
    .option('--home <dir>', 'Custom user home directory')
    .option('-c, --config <path>', 'Custom agent config file path')
    .option('--json', 'Output results in JSON format')
    .action(
      async (opts: {
        agent?: string;
        models?: string;
        provider?: string;
        home?: string;
        config?: string;
        json?: boolean;
      }) => {
        await runAgentsDryRunCommand({
          agent: opts.agent,
          models: opts.models,
          provider: opts.provider,
          home: opts.home,
          configPath: opts.config,
          json: opts.json,
        });
      }
    );

  agentsCmd
    .command('apply')
    .description('Apply model definitions to target agent configuration files')
    .option('--agent <agent>', 'Target agent (hermes, dsh, or all)', 'all')
    .option('--models <models>', 'Comma-separated model IDs (defaults to test-3)', 'test-3')
    .option('--provider <provider>', 'Provider identifier in agent config')
    .option('--home <dir>', 'Custom user home directory')
    .option('-c, --config <path>', 'Custom agent config file path')
    .option('--state-dir <dir>', 'Custom state directory for grant validation')
    .option('--grant <id>', 'Grant authorization token')
    .action(
      async (opts: {
        agent?: string;
        models?: string;
        provider?: string;
        home?: string;
        config?: string;
        stateDir?: string;
        grant?: string;
      }) => {
        await runAgentsApplyCommand({
          agent: opts.agent,
          models: opts.models,
          provider: opts.provider,
          home: opts.home,
          configPath: opts.config,
          stateDir: opts.stateDir,
          grant: opts.grant,
        });
      }
    );

  agentsCmd
    .command('rollback')
    .description('Restore original agent configuration from backup')
    .option('--agent <agent>', 'Target agent (hermes, dsh, or all)', 'all')
    .option('--home <dir>', 'Custom user home directory')
    .option('-c, --config <path>', 'Custom agent config file path')
    .option('--backup <path>', 'Explicit backup file path to restore from')
    .action(
      async (opts: {
        agent?: string;
        home?: string;
        config?: string;
        backup?: string;
      }) => {
        await runAgentsRollbackCommand({
          agent: opts.agent,
          home: opts.home,
          configPath: opts.config,
          backup: opts.backup,
        });
      }
    );

  agentsCmd
    .command('update')
    .description('Unified agent model update workflow (dry-run, apply, rollback, roundtrip)')
    .option('--agent <agent>', 'Target agent (hermes, dsh, or all)', 'all')
    .option('--models <models>', 'Comma-separated model IDs (defaults to test-3)', 'test-3')
    .option('--provider <provider>', 'Provider identifier in agent config')
    .option('--home <dir>', 'Custom user home directory')
    .option('-c, --config <path>', 'Custom agent config file path')
    .option('--state-dir <dir>', 'Custom state directory for grant validation')
    .option('--grant <id>', 'Grant authorization token')
    .option('--dry-run', 'Preview changes without modifying files')
    .option('--apply', 'Apply changes to configuration files')
    .option('--rollback', 'Rollback changes from backup')
    .option('--roundtrip', 'Apply changes, verify readback, and immediately rollback')
    .option('--json', 'Output results in JSON format')
    .action(
      async (opts: {
        agent?: string;
        models?: string;
        provider?: string;
        home?: string;
        config?: string;
        stateDir?: string;
        grant?: string;
        dryRun?: boolean;
        apply?: boolean;
        rollback?: boolean;
        roundtrip?: boolean;
        json?: boolean;
      }) => {
        await runAgentsUpdateCommand({
          agent: opts.agent,
          models: opts.models,
          provider: opts.provider,
          home: opts.home,
          configPath: opts.config,
          stateDir: opts.stateDir,
          grant: opts.grant,
          dryRun: opts.dryRun,
          apply: opts.apply,
          rollback: opts.rollback,
          roundtrip: opts.roundtrip,
          json: opts.json,
        });
      }
    );

  return program;
}

// Execute when invoked directly from CLI
function isDirectExecution(): boolean {
  const rawArgv = process.argv[1];
  if (!rawArgv) return false;
  const argvPath = rawArgv.replace(/\\/g, '/');
  if (
    argvPath.endsWith('dist/index.js') ||
    argvPath.endsWith('src/index.ts') ||
    argvPath.endsWith('/routersync') ||
    argvPath === 'routersync'
  ) {
    return true;
  }
  try {
    const real = realpathSync(rawArgv).replace(/\\/g, '/');
    return (
      real.endsWith('dist/index.js') ||
      real.endsWith('src/index.ts') ||
      real.endsWith('/routersync')
    );
  } catch {
    return false;
  }
}

if (isDirectExecution()) {
  const clearWatchdog = installWatchdog(process.argv);
  createCliProgram()
    .parseAsync(process.argv)
    .catch((err: unknown) => {
      console.error(`[routersync] Error: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    })
    .finally(() => clearWatchdog());
}
