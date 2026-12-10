// Independent verify_full on the product backend (container): a real DF job whose verify_full is `npm test` (package.json
// runs `node --test`), in the pinned node image, without network (--network none). Needs Docker: CF_DOCKER_TESTS=1.
import { test } from 'node:test';
import assert from 'node:assert/strict';


import { join } from 'node:path';
import { readDfState } from '../../../src/adapters/deliver-floor/state.ts';
import { pinOf } from './support.ts';
import { independentVerify, type VerifyOutcome } from '../../../src/adapters/deliver-floor/verify.ts';
import { definePolicy } from '../../../src/security/argv.ts';
import { Runner } from '../../../src/security/runner.ts';
import type { FactoryError } from '../../../src/contract/errors.ts';
import { flagsWith } from '../../support/flags.ts';
import { dfSkip, dl, newDfJob } from './support.ts';
import { tempDir } from '../../support/tmp.ts';

const skip = dfSkip || (process.env.CF_DOCKER_TESTS === '1' ? false : 'CF_DOCKER_TESTS not set: run scripts/test-full.sh');
const IMAGE = 'node@sha256:4e5e4d771c83a7427bf92fa7706b43a3bb0e0374ff2583319a4af2e46e05e694';
const gate = { assertToolsEnabled: async () => null };
const runnerFor = (ws: string) => new Runner({
  policy: definePolicy({
    workspace: ws, env: { NPM_CONFIG_UPDATE_NOTIFIER: 'false', NPM_CONFIG_FUND: 'false' },
    container: { image: IMAGE, network: 'none', uid: 1000, memory: '256m', cpus: 1, pids: 128, tmpSize: '32m' },
    executables: { npm: { kind: 'subcommands', path: '/usr/local/bin/npm', subcommands: { test: [] } } },
  }),
  flags: flagsWith(['factory.sandbox.enforced']), gate,
});
const pkg = JSON.stringify({ name: 'p', version: '1.0.0', private: true, scripts: { test: 'node --test' } });
const isErr = (r: VerifyOutcome | FactoryError): r is FactoryError => 'error' in r;

test('container: npm test on the job branch head — PASS for passing tests, FAIL for a failing one', { skip }, async () => {
  for (const [files, want] of [
    [{ 'package.json': pkg, 'a.test.mjs': "import { test } from 'node:test'; test('a', () => {});\n" }, 'PASS'],
    [{ 'package.json': pkg, 'a.test.mjs': "import { test } from 'node:test'; test('a', () => { throw new Error('nope'); });\n" }, 'FAIL'],
  ] as const) {
    const j = newDfJob(files);
    dl(j.root, j.s, 'jobset', '.settings.verify_full="npm test"');
    const r = await independentVerify({ state: await readDfState(j.root), pin: pinOf(await readDfState(j.root)), runnerFor, executionId: 'c1', scratchParent: tempDir('cf-s4-c-'), timeoutMs: 120_000 });
    assert.ok(!isErr(r), JSON.stringify(r));
    assert.equal(r.result, want, r.outputTail);
  }
});
