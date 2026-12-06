/**
 * packages/cli/src/commands/sync/apply-plan-cli.ts
 *
 * Compile-only Red-First stub for PR-A (`routersync apply-plan`).
 */

export interface ApplyPlanCommandOptions {
  filePath: string;
  expectedPlanHash: string;
  apply?: boolean | undefined;
  configPath?: string | undefined;
  stateDir?: string | undefined;
  json?: boolean | undefined;
  promptLine?: ((prompt: string) => Promise<string>) | undefined;
  beforeRouterWriteHook?: ((router: '9router' | 'omniroute', dbPath: string) => void) | undefined;
  afterRouterWriteBeforeVerifyHook?:
    | ((router: '9router' | 'omniroute', dbPath: string) => void)
    | undefined;
}

export async function runApplyPlanCommand(_options: ApplyPlanCommandOptions): Promise<void> {
  throw new Error('NOT_IMPLEMENTED_RED_FIRST');
}
