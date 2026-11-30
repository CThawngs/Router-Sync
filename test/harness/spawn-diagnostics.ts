/**
 * test/harness/spawn-diagnostics.ts
 *
 * One-line explanation of why a spawned command failed.
 *
 * A `spawnSync` call that is killed by its timeout returns `status: null` and
 * an `error`, while a command that fails on its own returns a non-zero
 * `status`. Without this helper the two cases look the same in CI: the
 * captured stdout/stderr are empty and the failure message says nothing about
 * what actually happened.
 */

/** The parts of a `spawnSync` result that the diagnostics need. */
export type SpawnOutcome = {
  /** Exit code, or `null` when the process never produced one. */
  code: number | null;
  /** How long the call took, in milliseconds. */
  elapsedMs: number;
  /** Signal that killed the process, when there was one. */
  signal?: NodeJS.Signals | null | undefined;
  /** Spawn error, for example `ETIMEDOUT` when the timeout was reached. */
  error?: Error | undefined;
};

/**
 * Describe a failed spawn in one sentence.
 *
 * The result is never empty, so a CI log always names the cause: exit code,
 * kill signal or spawn error.
 */
export function describeSpawnFailure(outcome: SpawnOutcome): string {
  if (outcome.error) {
    const errorCode = (outcome.error as NodeJS.ErrnoException).code;
    if (errorCode) return `spawn error ${errorCode}: ${outcome.error.message}`;
    return `spawn error: ${outcome.error.message}`;
  }
  if (outcome.code === null) {
    if (outcome.signal) return `killed by signal ${outcome.signal}`;
    return 'killed without an exit code';
  }
  return `exit code ${outcome.code}`;
}
