// D-033 / GAP-066: the independent verification installs dependencies in a clean sandbox, bound to the lockfile, without
// packages from the machine, and repeats. Container backend, --network none: the dependency is a tarball in the repository
// (file: dependency with an integrity hash in package-lock.json), so nothing is fetched. Needs Docker: CF_DOCKER_TESTS=1.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { readDfState } from '../../../src/adapters/deliver-floor/state.ts';
import { independentVerify, type VerifyOutcome } from '../../../src/adapters/deliver-floor/verify.ts';
import { lockfileInstall } from '../../../src/adapters/deliver-floor/job-pin.ts';
import { definePolicy } from '../../../src/security/argv.ts';
import { Runner } from '../../../src/security/runner.ts';
import type { FactoryError } from '../../../src/contract/errors.ts';
import { flagsWith } from '../../support/flags.ts';
import { dfSkip, dl, newDfJob, pinOf, sandbox } from './support.ts';
import { tempDir } from '../../support/tmp.ts';

const skip = dfSkip || (process.env.CF_DOCKER_TESTS === '1' ? false : 'CF_DOCKER_TESTS not set: run scripts/test-full.sh');
const IMAGE = 'node@sha256:4e5e4d771c83a7427bf92fa7706b43a3bb0e0374ff2583319a4af2e46e05e694';
const gate = { assertToolsEnabled: async () => null };
const runnerFor = (ws: string) => new Runner({
  policy: definePolicy({
    workspace: ws, env: { NPM_CONFIG_UPDATE_NOTIFIER: 'false', NPM_CONFIG_FUND: 'false', NPM_CONFIG_AUDIT: 'false' },
    container: { image: IMAGE, network: 'none', uid: 1000, memory: '256m', cpus: 1, pids: 128, tmpSize: '32m' },
    executables: { npm: { kind: 'subcommands', path: '/usr/local/bin/npm', subcommands: { ci: ['--ignore-scripts', '--no-audit', '--no-fund', '--offline', '--prefer-offline'], test: [] } } },
  }),
  flags: flagsWith(['factory.sandbox.enforced']), gate,
});
const isErr = (r: VerifyOutcome | FactoryError): r is FactoryError => 'error' in r;
const scratch = () => tempDir('cf-s4-d-');

/** A project whose test needs a dependency; the dependency is a tarball in the repository, pinned by integrity in the lockfile. */
function project(o: { lockfile?: 'ok' | 'missing' | 'stale'; dependency?: 'tarball' | 'registry' } = {}): Record<string, string | Buffer> {
  const { base } = sandbox();
  mkdirSync(join(base, 'package'));
  writeFileSync(join(base, 'package', 'package.json'), JSON.stringify({ name: 'dep', version: '1.0.0', main: 'index.js' }));
  writeFileSync(join(base, 'package', 'index.js'), 'module.exports = 42;\n');
  execFileSync('/usr/bin/tar', ['-czf', join(base, 'dep-1.0.0.tgz'), '-C', base, 'package']);
  const tgz = readFileSync(join(base, 'dep-1.0.0.tgz'));
  const registry = o.dependency === 'registry';
  const locked: Record<string, string> = registry ? { 'left-pad': '1.3.0' } : { dep: 'file:vendor/dep-1.0.0.tgz' };
  const declared = o.lockfile === 'stale' ? { ...locked, other: 'file:vendor/dep-1.0.0.tgz' } : locked;
  const lock = {
    name: 'p', version: '1.0.0', lockfileVersion: 3, requires: true,
    packages: {
      '': { name: 'p', version: '1.0.0', dependencies: locked },
      ...(registry
        ? { 'node_modules/left-pad': { version: '1.3.0', resolved: 'https://registry.npmjs.org/left-pad/-/left-pad-1.3.0.tgz', integrity: 'sha512-XI5MPzVNApjAyhQzphX8BkmKsKUxD4LdyK24iZeQ3JFnVLiD1ZvxW8oX9ydLA0z7uXdMWQIlQGlRZ5qGeJUPnA==' } }
        : { 'node_modules/dep': { version: '1.0.0', resolved: 'file:vendor/dep-1.0.0.tgz', integrity: `sha512-${createHash('sha512').update(tgz).digest('base64')}` } }),
    },
  };
  const files: Record<string, string | Buffer> = {
    'package.json': JSON.stringify({ name: 'p', version: '1.0.0', private: true, scripts: { test: 'node --test' }, dependencies: declared }),
    'a.test.cjs': registry
      ? "const { test } = require('node:test'); test('pad', () => { require('left-pad'); });\n"
      : "const { test } = require('node:test'); const assert = require('node:assert'); test('dep', () => assert.strictEqual(require('dep'), 42));\n",
    'vendor/dep-1.0.0.tgz': tgz,
  };
  if (o.lockfile !== 'missing') files['package-lock.json'] = JSON.stringify(lock, null, 2);
  return files;
}

async function verify(files: Record<string, string | Buffer>, install: string | null) {
  const j = newDfJob(files);
  dl(j.root, j.s, 'jobset', '.settings.verify_full="npm test"');
  const state = await readDfState(j.root);
  return independentVerify({ state, pin: { ...pinOf(state), install }, runnerFor, executionId: 'd1', scratchParent: scratch(), timeoutMs: 120_000, installTimeoutMs: 120_000 });
}

test('lockfile-bound install commands only (npm ci with known flags)', () => {
  assert.ok(lockfileInstall('npm ci'));
  assert.ok(lockfileInstall('npm ci --ignore-scripts --no-audit'));
  for (const bad of ['npm install', 'npm i', 'npm ci --registry=http://evil', 'npm ci && x', 'yarn', 'npm ci-x', '']) assert.equal(lockfileInstall(bad), null, bad);
});

test('GAP-066: npm ci from the lockfile in a clean container, then the tests — PASS, and the same again on a second run', { skip }, async () => {
  for (let run = 1; run <= 2; run++) {
    const r = await verify(project(), 'npm ci');
    assert.ok(!isErr(r), JSON.stringify(r));
    assert.equal(r.result, 'PASS', r.outputTail);
    assert.deepEqual(r.install, { command: 'npm ci', exitCode: 0, succeeded: true }, `run ${run}`);
  }
});

test('GAP-066: without the install step the same tests FAIL — nothing from the machine fills the gap', { skip }, async () => {
  const r = await verify(project(), null);
  assert.ok(!isErr(r));
  assert.equal(r.result, 'FAIL');
  assert.equal(r.failedAt, 'verify');
  assert.match(r.outputTail, /Cannot find module 'dep'/);
});

test('GAP-066: a missing or stale lockfile, or a registry dependency without network, fails at install — never a PASS', { skip }, async () => {
  const missing = await verify(project({ lockfile: 'missing' }), 'npm ci');
  assert.ok(!isErr(missing) && missing.result === 'FAIL' && missing.failedAt === 'install', JSON.stringify(missing));
  assert.match(missing.outputTail, /no lockfile/);
  const stale = await verify(project({ lockfile: 'stale' }), 'npm ci');
  assert.ok(!isErr(stale) && stale.result === 'FAIL' && stale.failedAt === 'install', JSON.stringify(stale));
  const registry = await verify(project({ dependency: 'registry' }), 'npm ci');
  assert.ok(!isErr(registry) && registry.result === 'FAIL' && registry.failedAt === 'install', JSON.stringify(registry));
});
