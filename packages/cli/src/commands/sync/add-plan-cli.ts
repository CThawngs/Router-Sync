/**
 * packages/cli/src/commands/sync/add-plan-cli.ts
 *
 * Read-only CLI handler for `routersync add-plan`.
 *
 * Validates a hash-locked add-plan and previews it against the live 9Router
 * database (read-only). `--apply` additionally needs a real TTY and a typed
 * confirmation, then delegates to the guarded apply layer.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import * as readline from 'node:readline';
import {
  canonicalProviderId,
  resolveControlStateDir,
  getNineRouterAvailableModelIds,
  locateRouterDb,
} from '@routersync/core';
import { OpenRouterCatalogSource } from '@routersync/sources';
import {
  loadConfigFile,
  resolveConfigFilePath,
  resolveRouterDbPath,
} from '../../config/loader.js';
import {
  previewAddPlanAgainstLiveDbWithRuntimeCatalog,
  validateAndVerifyAddPlan,
  type AddPlanAvailableModels,
  type AddPlanPreview,
} from '../../sync/add-plan.js';
import { applyAddPlanToNineRouterDb } from '../../sync/add-plan-apply.js';
import { defaultBackupsDir } from '../../sync/add-plan-generator.js';
import { loadRankingConfig } from '../../rank/config.js';
import { mintCliHumanConfirmedToken } from '../../sync/write.js';

export interface AddPlanCommandOptions {
  filePath: string;
  expectedPlanHash: string;
  configPath?: string | undefined;
  strictZeroPrice?: boolean | undefined;
  json?: boolean | undefined;
  fetchFn?: typeof fetch | undefined;
  apply?: boolean | undefined;
  dbPath?: string | undefined;
  stateDir?: string | undefined;
  backupsDir?: string | undefined;
  promptFn?: ((text: string) => Promise<string>) | undefined;
}

function resolveNineRouterDbPath(configPath?: string): string {
  if (configPath) {
    const { config, filePath } = loadConfigFile(configPath);
    const matchingRouters = config.routers.filter((router) => router.adapter === '9router');
    if (matchingRouters.length !== 1) {
      throw new Error(
        `Add-plan requires exactly one 9router entry in the configuration; found ${matchingRouters.length}.`
      );
    }
    const router = matchingRouters[0];
    if (!router) {
      throw new Error('Add-plan could not resolve the configured 9router database.');
    }
    return resolveRouterDbPath(router, path.dirname(path.resolve(filePath)));
  }

  const resolvedConfigPath = resolveConfigFilePath();
  if (fs.existsSync(resolvedConfigPath)) {
    const { config, filePath } = loadConfigFile(resolvedConfigPath);
    const matchingRouters = config.routers.filter((router) => router.adapter === '9router');
    if (matchingRouters.length === 1) {
      const router = matchingRouters[0];
      if (router) {
        return resolveRouterDbPath(router, path.dirname(path.resolve(filePath)));
      }
    }
  }

  return locateRouterDb('9router');
}

function mergeAvailableModels(
  byProvider: Map<string, Set<string>>,
  provider: string,
  modelIds: ReadonlySet<string>
): void {
  const providerKey = canonicalProviderId(provider);
  const merged = byProvider.get(providerKey) ?? new Set<string>();
  for (const modelId of modelIds) merged.add(modelId);
  byProvider.set(providerKey, merged);
}

export async function buildAvailableModelSet(
  runtimeVersion: string | undefined,
  providerActivations: readonly { provider: string }[],
  fetchFn: typeof fetch
): Promise<AddPlanAvailableModels> {
  const byProvider = new Map<string, Set<string>>();
  if (!runtimeVersion) {
    return { runtimeVersion: '', byProvider };
  }

  if (runtimeVersion === '0.5.119') {
    for (const activation of providerActivations) {
      const modelIds = getNineRouterAvailableModelIds(activation.provider);
      if (modelIds.size > 0) {
        mergeAvailableModels(byProvider, activation.provider, modelIds);
      }
    }
    return { runtimeVersion, byProvider };
  }

  if (runtimeVersion === '0.6.2') {
    for (const a of providerActivations) {
      if (canonicalProviderId(a.provider) !== 'openrouter') mergeAvailableModels(byProvider, a.provider, getNineRouterAvailableModelIds(a.provider));
    }
    const needsOpenRouter = providerActivations.some(
      (activation) => canonicalProviderId(activation.provider) === 'openrouter'
    );
    if (needsOpenRouter) {
      try {
        const catalog = await new OpenRouterCatalogSource({ fetchFn }).fetchCatalog();
        const modelIds = new Set(
          catalog.map((model) => model.id).filter((modelId) => modelId.length > 0)
        );
        mergeAvailableModels(byProvider, 'openrouter', modelIds);
      } catch {
        // Leave the provider absent so preview fails closed with an explicit blocker.
      }
    }
  }

  return { runtimeVersion, byProvider };
}

/**
 * Validate and preview an add-plan without writing router state.
 */
export async function runAddPlanCommand(
  options: AddPlanCommandOptions
): Promise<AddPlanPreview> {
  if (typeof options.filePath !== 'string' || options.filePath.trim().length === 0) {
    throw new Error('--file path is required.');
  }

  if (options.apply && (process.stdin.isTTY !== true || process.stdout.isTTY !== true)) {
    throw new Error('--apply requires an interactive terminal (stdin and stdout must be a TTY).');
  }
  const resolvedPlanPath = path.resolve(options.filePath.trim());
  if (!fs.existsSync(resolvedPlanPath)) {
    throw new Error('Add-plan JSON file does not exist.');
  }

  const rawPlan = fs.readFileSync(resolvedPlanPath, 'utf8');
  const plan = validateAndVerifyAddPlan(rawPlan, options.expectedPlanHash);
  const dbPath = options.dbPath ?? resolveNineRouterDbPath(options.configPath);
  const rankCfg = loadRankingConfig(undefined, { quiet: true }).config;
  let cfgStrict = false;
  try {
    const f = options.configPath ?? resolveConfigFilePath();
    if (fs.existsSync(f)) { const c = loadConfigFile(f).config; cfgStrict = Boolean(c?.strictZeroPrice || c?.policy?.strictZeroPrice); }
  } catch (e) { if (options.configPath) throw e; }
  const strictZeroPrice = options.strictZeroPrice ?? Boolean(cfgStrict || rankCfg?.strictZeroPrice);
  const buildAvailableModels = (runtimeVersion: string | undefined) =>
    buildAvailableModelSet(runtimeVersion, plan.providerActivations, options.fetchFn ?? globalThis.fetch);
  const preview = await previewAddPlanAgainstLiveDbWithRuntimeCatalog(plan, {
    dbPath, buildAvailableModels, strictZeroPrice, freeTierProviders: rankCfg.zeroPaymentProviders,
  });

  if (options.json) {
    console.log(JSON.stringify(preview));
  } else {
    console.log(`Add-plan preview: ${preview.status}`);
    console.log(`Plan hash: ${preview.planHash}`);
    console.log(`Provider activations: ${preview.providerActivations.length}`);
    console.log(`Combo insertions: ${preview.comboInsertions.length}`);
    console.log(`Router writes: ${preview.writes}`);
    console.log(`Backups created: ${preview.backups}`);
    const blockerCodes = [
      ...preview.blockers.map((entry) => entry.code),
      ...preview.providerActivations.flatMap((entry) =>
        entry.blockers.map((blocker) => blocker.code)
      ),
      ...preview.comboInsertions.flatMap((entry) =>
        entry.blockers.map((blocker) => blocker.code)
      ),
    ];
    if (blockerCodes.length > 0) {
      console.log(`Blockers: ${blockerCodes.join(', ')}`);
    }
    if (preview.warnings?.length) console.log(`Warnings: ${preview.warnings.map((w) => w.code).join(', ')}`);
  }

  if (preview.status !== 'ready') {
    process.exitCode = 1;
    return preview;
  }
  if (options.apply) await confirmAndApply(options, plan, dbPath, buildAvailableModels, { strictZeroPrice, freeTierProviders: rankCfg.zeroPaymentProviders });
  return preview;
}

async function confirmAndApply(
  options: AddPlanCommandOptions,
  plan: ReturnType<typeof validateAndVerifyAddPlan>,
  dbPath: string,
  buildAvailableModels: (v: string | undefined) => Promise<AddPlanAvailableModels>,
  policy: { strictZeroPrice: boolean; freeTierProviders: readonly string[] }
): Promise<void> {
  const ask =
    options.promptFn ??
    ((text: string) =>
      new Promise<string>((resolve) => {
        const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
        rl.question(text, (answer) => {
          rl.close();
          resolve(answer);
        });
      }));
  const answer = await ask('Type "chay" to apply this plan to 9Router (automatic backup): ');
  if (answer.trim().toLowerCase() !== 'chay') {
    console.log('Aborted: confirmation word not typed. Nothing was written.');
    process.exitCode = 1;
    return;
  }
  const stateDir = resolveControlStateDir(options.stateDir);
  const targets = [...new Set(plan.comboInsertions.map((c) => `router:9router/${c.combo.trim()}`))];
  const approvalToken = mintCliHumanConfirmedToken({
    stateDir,
    targetPaths: [dbPath],
    planHash: plan.planHash,
    targets: targets.length > 0 ? targets : ['router:9router/customModels'],
    verifiedOrigin: true,
  });
  const res = await applyAddPlanToNineRouterDb({
    dbPath,
    plan,
    expectedPlanHash: plan.planHash,
    backupsDir: options.backupsDir ?? defaultBackupsDir(stateDir),
    stateDir,
    buildAvailableModels,
    ...policy,
    approvalToken,
  });
  console.log(`Applied: ${res.insertedCustomModelKeys.length} custom model(s), ${res.updatedCombos.length} combo(s); backup + read-back verified.`);
}
