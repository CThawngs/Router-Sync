import { describe, expect, it } from 'vitest';
import { describeSpawnFailure } from './spawn-diagnostics.js';

describe('describeSpawnFailure', () => {
  it('names the exit code when the command failed on its own', () => {
    expect(describeSpawnFailure({ code: 1, elapsedMs: 12 })).toBe('exit code 1');
  });

  it('names the spawn error code when the command could not run', () => {
    const error = Object.assign(new Error('spawnSync npm ETIMEDOUT'), { code: 'ETIMEDOUT' });
    const description = describeSpawnFailure({ code: null, elapsedMs: 180_000, error });
    expect(description).toContain('ETIMEDOUT');
  });

  it('names the signal when the process was killed', () => {
    expect(describeSpawnFailure({ code: null, elapsedMs: 480_000, signal: 'SIGTERM' })).toBe(
      'killed by signal SIGTERM'
    );
  });

  it('never returns an empty description', () => {
    expect(describeSpawnFailure({ code: null, elapsedMs: 1 }).length).toBeGreaterThan(0);
  });
});
