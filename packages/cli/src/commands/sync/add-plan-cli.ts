/**
 * packages/cli/src/commands/sync/add-plan-cli.ts
 *
 * Read-only CLI handler for `routersync add-plan`.
 *
 * The command validates a hash-locked add-plan and previews it against the
 * live 9Router database. It has no apply, backup, rollback, or write path.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  canonicalProviderId,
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
  openAddPlanReadOnlyDb,
  previewAddPlanAgainstLiveDb,
  readAddPlanLiveStateInSnapshot,
  validateAndVerifyAddPlan,
  type AddPlanAvailableModels,
  type AddPlanPreview,
} from '../../sync/add-plan.js';

export interface AddPlanCommandOptions {
  filePath: string;
  expectedPlanHash: string;
  configPath?: string | undefined;
  json?: boolean | undefined;
  fetchFn?: typeof fetch | undefined;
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

function readLiveRuntimeVersion(dbPath: string): string | undefined {
  let db: ReturnType<typeof openAddPlanReadOnlyDb> | undefined;
  try {
    db = openAddPlanReadOnlyDb(dbPath);
    return readAddPlanLiveStateInSnapshot(db).state.appVersion;
  } catch {
    return undefined;
  } finally {
    db?.close();
  }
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

async function buildAvailableModelSet(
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

  const resolvedPlanPath = path.resolve(options.filePath.trim());
  if (!fs.existsSync(resolvedPlanPath)) {
    throw new Error('Add-plan JSON file does not exist.');
  }

  const rawPlan = fs.readFileSync(resolvedPlanPath, 'utf8');
  const plan = validateAndVerifyAddPlan(rawPlan, options.expectedPlanHash);
  const dbPath = resolveNineRouterDbPath(options.configPath);
  const runtimeVersion = readLiveRuntimeVersion(dbPath);
  const availableModels = await buildAvailableModelSet(
    runtimeVersion,
    plan.providerActivations,
    options.fetchFn ?? globalThis.fetch
  );
  const preview = previewAddPlanAgainstLiveDb(plan, {
    dbPath,
    availableModels,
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
  }

  if (preview.status !== 'ready') {
    process.exitCode = 1;
  }

  return preview;
}
