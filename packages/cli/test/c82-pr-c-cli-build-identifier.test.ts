/**
 * packages/cli/test/c82-pr-c-cli-build-identifier.test.ts
 *
 * C82 §3.4 (PR-C): `cliBuildIdentifier()` resolves `packages/cli/package.json`
 * (`name` + `version`, never `@routersync/cli@0.0.0` in normal runtime) and
 * appends `+<7-hex>` git short SHA when running inside a git checkout/worktree,
 * with clean deterministic fallback when outside git.
 */

import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { cliBuildIdentifier } from '../src/sync/write.js';

const CLI_PKG_PATH = fileURLToPath(new URL('../package.json', import.meta.url));
const CLI_DIR = path.dirname(CLI_PKG_PATH);

describe('C82 PR-C: cliBuildIdentifier resolves package manifest and git short SHA', () => {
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

  it('resolves @routersync/cli version from packages/cli/package.json and appends git short SHA in repo', () => {
    const pkg = JSON.parse(fs.readFileSync(CLI_PKG_PATH, 'utf8')) as {
      name: string;
      version: string;
    };
    const expectedSha = execFileSync('git', ['rev-parse', '--short=7', 'HEAD'], {
      cwd: CLI_DIR,
      encoding: 'utf8',
    }).trim();

    const id = cliBuildIdentifier();
    expect(id).not.toBe('@routersync/cli@0.0.0');
    expect(id).toBe(`${pkg.name}@${pkg.version}+${expectedSha}`);
    expect(id).toMatch(/^@routersync\/cli@\d+\.\d+\.\d+\+[0-9a-f]{7}$/);
  });

  it('resolves identically when imported from compiled dist/sync/write.js when dist is built', async () => {
    const distWrite = path.join(CLI_DIR, 'dist', 'sync', 'write.js');
    if (!fs.existsSync(distWrite)) {
      // In CI jobs where Vitest runs directly on TypeScript sources before `pnpm build`,
      // verify the exact relative URL depth (`dist/sync/write.js` -> `../../package.json`).
      const simulatedFromDist = fileURLToPath(
        new URL('../../package.json', pathToFileURL(distWrite))
      );
      expect(path.resolve(simulatedFromDist)).toBe(path.resolve(CLI_PKG_PATH));
      return;
    }
    const mod = (await import(pathToFileURL(distWrite).href)) as {
      cliBuildIdentifier: typeof cliBuildIdentifier;
    };
    expect(mod.cliBuildIdentifier()).toBe(cliBuildIdentifier());
  });

  it('falls back cleanly to <name>@<version> without throwing when outside a git repository', () => {
    const root = makeTempDir('rs-c82-prc-nogit-');
    const pkgPath = path.join(root, 'package.json');
    fs.writeFileSync(
      pkgPath,
      JSON.stringify({ name: '@routersync/cli', version: '1.2.3' }),
      'utf8'
    );

    expect(
      cliBuildIdentifier({
        manifestPath: pkgPath,
        gitSearchFrom: root,
        gitStopAt: root,
      })
    ).toBe('@routersync/cli@1.2.3');
  });

  it('resolves git short SHA deterministically from symbolic HEAD, detached HEAD, packed-refs, and gitdir worktrees', () => {
    // 1. Symbolic HEAD -> loose ref
    const repoLoose = makeTempDir('rs-c82-prc-loose-');
    const pkgLoose = path.join(repoLoose, 'packages', 'cli', 'package.json');
    fs.mkdirSync(path.dirname(pkgLoose), { recursive: true });
    fs.writeFileSync(pkgLoose, JSON.stringify({ name: '@routersync/cli', version: '2.0.0' }), 'utf8');
    fs.mkdirSync(path.join(repoLoose, '.git', 'refs', 'heads'), { recursive: true });
    fs.writeFileSync(path.join(repoLoose, '.git', 'HEAD'), 'ref: refs/heads/main\n', 'utf8');
    fs.writeFileSync(
      path.join(repoLoose, '.git', 'refs', 'heads', 'main'),
      'abcdef0123456789abcdef0123456789abcdef01\n',
      'utf8'
    );
    expect(
      cliBuildIdentifier({
        manifestPath: pkgLoose,
        gitSearchFrom: path.dirname(pkgLoose),
        gitStopAt: repoLoose,
      })
    ).toBe('@routersync/cli@2.0.0+abcdef0');

    // 2. Detached HEAD
    const repoDetached = makeTempDir('rs-c82-prc-detached-');
    const pkgDetached = path.join(repoDetached, 'package.json');
    fs.writeFileSync(pkgDetached, JSON.stringify({ name: '@routersync/cli', version: '2.1.0' }), 'utf8');
    fs.mkdirSync(path.join(repoDetached, '.git'), { recursive: true });
    fs.writeFileSync(
      path.join(repoDetached, '.git', 'HEAD'),
      '9876543210fedcba9876543210fedcba98765432\n',
      'utf8'
    );
    expect(
      cliBuildIdentifier({
        manifestPath: pkgDetached,
        gitSearchFrom: repoDetached,
        gitStopAt: repoDetached,
      })
    ).toBe('@routersync/cli@2.1.0+9876543');

    // 3. Packed-refs + gitdir worktree pointer
    const repoMain = makeTempDir('rs-c82-prc-wtmain-');
    const mainGit = path.join(repoMain, '.git');
    const wtGit = path.join(mainGit, 'worktrees', 'wt-sample');
    fs.mkdirSync(wtGit, { recursive: true });
    fs.writeFileSync(
      path.join(mainGit, 'packed-refs'),
      '# pack-refs with: peeled fully-peeled sorted\n11223344556677889900aabbccddeeff00112233 refs/heads/feature/test\n',
      'utf8'
    );
    fs.writeFileSync(path.join(wtGit, 'HEAD'), 'ref: refs/heads/feature/test\n', 'utf8');
    fs.writeFileSync(path.join(wtGit, 'commondir'), '../..\n', 'utf8');

    const wtCheckout = makeTempDir('rs-c82-prc-wtcheckout-');
    fs.writeFileSync(path.join(wtCheckout, '.git'), `gitdir: ${wtGit}\n`, 'utf8');
    const pkgWt = path.join(wtCheckout, 'packages', 'cli', 'package.json');
    fs.mkdirSync(path.dirname(pkgWt), { recursive: true });
    fs.writeFileSync(pkgWt, JSON.stringify({ name: '@routersync/cli', version: '2.2.0' }), 'utf8');

    expect(
      cliBuildIdentifier({
        manifestPath: pkgWt,
        gitSearchFrom: path.dirname(pkgWt),
        gitStopAt: wtCheckout,
      })
    ).toBe('@routersync/cli@2.2.0+1122334');

    // 4. Missing manifest fallback
    expect(
      cliBuildIdentifier({
        manifestPath: path.join(makeTempDir('rs-c82-prc-missing-'), 'missing-package.json'),
        gitSearchFrom: repoDetached,
        gitStopAt: repoDetached,
      })
    ).toBe('@routersync/cli@0.0.0');
  });
});
