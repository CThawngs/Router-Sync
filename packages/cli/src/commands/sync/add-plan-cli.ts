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
  getNineRouterAvailableModelIds,
  locateRouterDb,
} from '@routersync/core';
import {
  loadConfigFile,
  resolveConfigFilePath,
  resolveRouterDbPath,
} from '../../config/loader.js';
import {
  previewAddPlanAgainstLiveDb,
  validateAndVerifyAddPlan,
  type AddPlanPreview,
} from '../../sync/add-plan.js';

export interface AddPlanCommandOptions {
  filePath: string;
  expectedPlanHash: string;
  configPath?: string | undefined;
  json?: boolean | undefined;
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

function buildAvailableModelSet(
  providerActivations: readonly { provider: string }[]
): ReadonlySet<string> {
  const availableModels = new Set<string>();
  for (const activation of providerActivations) {
    for (const modelId of getNineRouterAvailableModelIds(activation.provider)) {
      availableModels.add(`${activation.provider}/${modelId}`);
    }
  }
  return availableModels;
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
  const preview = previewAddPlanAgainstLiveDb(plan, {
    dbPath,
    availableModels: buildAvailableModelSet(plan.providerActivations),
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
