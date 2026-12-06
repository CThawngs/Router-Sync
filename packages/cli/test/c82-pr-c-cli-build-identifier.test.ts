/**
 * packages/cli/test/c82-pr-c-cli-build-identifier.test.ts
 *
 * C82 §3.4 / C83 §2 / C86 (PR #114): `cliBuildIdentifier()` reads only
 * `../../package.json` (`packages/cli/package.json` from both `src/sync/` and
 * `dist/sync/`), returning `@routersync/cli@<version>` with no runtime `.git`
 * probing and falling back cleanly to `@routersync/cli@0.0.0` on error.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { cliBuildIdentifier } from '../src/sync/write.js';

const CLI_PKG_PATH = fileURLToPath(new URL('../package.json', import.meta.url));
const CLI_DIR = path.dirname(CLI_PKG_PATH);

describe('C82 PR-C / C86 PR #114: cliBuildIdentifier reads ../../package.json cleanly', () => {
  const tempDirs: string[] = [];

  function makeTempDir(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('resolves exact @routersync/cli@<version> from packages/cli/package.json without runtime .git suffix', () => {
    const pkg = JSON.parse(fs.readFileSync(CLI_PKG_PATH, 'utf8')) as {
      name: string;
      version: string;
    };

    const id = cliBuildIdentifier();
    expect(id).not.toBe('@routersync/cli@0.0.0');
    expect(id).toBe(`${pkg.name}@${pkg.version}`);
    expect(id).toMatch(/^@routersync\/cli@\d+\.\d+\.\d+$/);
  });

  it('resolves identically from both src/sync/write.ts and compiled dist/sync/write.js', async () => {
    const distWrite = path.join(CLI_DIR, 'dist', 'sync', 'write.js');
    const simulatedFromDist = fileURLToPath(
      new URL('../../package.json', pathToFileURL(distWrite))
    );
    expect(path.resolve(simulatedFromDist)).toBe(path.resolve(CLI_PKG_PATH));

    if (fs.existsSync(distWrite)) {
      const mod = (await import(`${pathToFileURL(distWrite).href}?t=${Date.now()}`)) as {
        cliBuildIdentifier: typeof cliBuildIdentifier;
      };
      expect(mod.cliBuildIdentifier()).toBe(cliBuildIdentifier());
    }
  });

  it('ignores any .git directory and falls back to @routersync/cli@0.0.0 on missing or invalid manifests', () => {
    const root = makeTempDir('rs-c86-pr114-');
    fs.mkdirSync(path.join(root, '.git'), { recursive: true });
    fs.writeFileSync(
      path.join(root, '.git', 'HEAD'),
      'abcdef0123456789abcdef0123456789abcdef01\n',
      'utf8'
    );

    const validPkg = path.join(root, 'package.json');
    fs.writeFileSync(
      validPkg,
      JSON.stringify({ name: '@routersync/cli', version: '2.3.4' }),
      'utf8'
    );
    expect(cliBuildIdentifier(validPkg)).toBe('@routersync/cli@2.3.4');
    expect(cliBuildIdentifier(pathToFileURL(validPkg))).toBe('@routersync/cli@2.3.4');

    const emptyVerPkg = path.join(root, 'empty-version.json');
    fs.writeFileSync(emptyVerPkg, JSON.stringify({ name: '@routersync/cli', version: '  ' }), 'utf8');
    expect(cliBuildIdentifier(emptyVerPkg)).toBe('@routersync/cli@0.0.0');

    const malformedPkg = path.join(root, 'malformed.json');
    fs.writeFileSync(malformedPkg, '{ invalid json', 'utf8');
    expect(cliBuildIdentifier(malformedPkg)).toBe('@routersync/cli@0.0.0');

    expect(cliBuildIdentifier(path.join(root, 'does-not-exist.json'))).toBe('@routersync/cli@0.0.0');
  });
});
