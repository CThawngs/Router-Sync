/**
 * packages/cli/test/command-classification.test.ts
 *
 * Verifies command classification for interactive static-plan execution (`apply-plan`).
 */

import { describe, it, expect } from 'vitest';
import { COMMAND_CLASSES, classifyCommand } from '../src/command-classification.js';

describe('command-classification: apply-plan', () => {
  it('registers apply-plan as interactive in COMMAND_CLASSES', () => {
    expect(COMMAND_CLASSES['apply-plan']).toBe('interactive');
  });

  it('classifies apply-plan preview and --apply argv as interactive', () => {
    const hash = 'a'.repeat(64);
    expect(
      classifyCommand(['apply-plan', '--file', 'plan.json', '--expected-plan-hash', hash])
    ).toBe('interactive');
    expect(
      classifyCommand([
        'apply-plan',
        '--file',
        'plan.json',
        '--expected-plan-hash',
        hash,
        '--apply',
      ])
    ).toBe('interactive');
  });
});

describe('command-classification: add-plan', () => {
  it('registers the preview-only add-plan command as short', () => {
    expect(COMMAND_CLASSES['add-plan']).toBe('short');
  });

  it('classifies add-plan argv as short', () => {
    const hash = 'a'.repeat(64);
    expect(
      classifyCommand(['add-plan', '--file', 'plan.json', '--expected-plan-hash', hash])
    ).toBe('short');
  });
});
