// Independent verify_full (factory.df.independent_verify, GAP-057) and the object-store copy it runs on.
// Runs on the Seatbelt backend (macOS); the container variant is verify-container.test.ts.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readlinkSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { branchHead, gitDirOf, materializeCommit, GitTreeError } from '../../../src/adapters/deliver-floor/git-tree.ts';
import { readDfState } from '../../../src/adapters/deliver-floor/state.ts';
import { pinOf } from './support.ts';
import { independentVerify, parseSimpleCommand, VerificationStore, type VerifyOutcome } from '../../../src/adapters/deliver-floor/verify.ts';
import { definePolicy } from '../../../src/security/argv.ts';
import { Runner } from '../../../src/security/runner.ts';
import type { FactoryError } from '../../../src/contract/errors.ts';
import { flagsWith } from '../../support/flags.ts';
import { closeAll, freshSchema, pgSkip } from '../../support/pg.ts';
import { dfSkip, dl, git, newDfJob, repoWith, sandbox } from './support.ts';
import { tempDir } from '../../support/tmp.ts';

after(closeAll);
const skip = dfSkip || (process.platform === 'darwin' ? false : 'Seatbelt backend is macOS only');
const gate = { assertToolsEnabled: async () => null };
const runnerFor = (ws: string) => new Runner({
  policy: definePolicy({ workspace: ws, executables: { node: { kind: 'script', path: process.execPath, extensions: ['.mjs'] } } }),
  flags: flagsWith(['factory.sandbox.enforced'], { 'factory.sandbox.backend': 'seatbelt' }), gate,
});
const RUNNER = `import { readdirSync } from 'node:fs';
let failed = 0;
for (const f of readdirSync('tests').filter((f) => f.endsWith('.test.mjs')).sort()) {
  try { await import('./tests/' + f); console.log('ok ' + f); } catch (e) { failed++; console.log('not ok ' + f + ': ' + e.message); }
}
process.exit(failed ? 1 : 0);
`;
const passing = { 'run-tests.mjs': RUNNER, 'tests/a.test.mjs': "if (1 + 1 !== 2) throw new Error('math');\n" };
const failing = { ...passing, 'tests/b.test.mjs': "throw new Error('b is broken');\n" };
const isErr = (r: VerifyOutcome | FactoryError): r is FactoryError => 'error' in r;
const scratch = () => tempDir('cf-s4-scratch-');

function jobWith(files: Record<string, string>, verifyFull = 'node run-tests.mjs') {
  const j = newDfJob(files);
  dl(j.root, j.s, 'jobset', `.settings.verify_full=${JSON.stringify(verifyFull)}`);
  return j;
}

test('parseSimpleCommand: plain words only; shell syntax and environment assignments are refused', () => {
  assert.deepEqual(parseSimpleCommand('npm test'), { ok: true, command: { executable: 'npm', args: ['test'] } });
  assert.deepEqual(parseSimpleCommand('  node --test --test-reporter=spec tests/  '), { ok: true, command: { executable: 'node', args: ['--test', '--test-reporter=spec', 'tests/'] } });
  for (const bad of ['', '   ', 'npm test && rm -rf /', 'npm test; id', 'npm test | tee x', 'echo $HOME', 'npm test > out', "npm test 'x'", 'npm test `id`', 'ls *', 'CI=1 npm test', 'a\nb', 'x(1)'])
    assert.equal(parseSimpleCommand(bad).ok, false, JSON.stringify(bad));
  assert.equal(parseSimpleCommand(undefined).ok, false);
});

test('copy from the object store: files, modes and inner symlinks; export-ignore and smudge filters do not apply (negative controls)', { skip }, async () => {
  const s = sandbox(), repo = join(s.base, 'r');
  const mark = join(s.base, 'SMUDGE-RAN');
  repoWith(repo, s.home, { 'a.txt': 'A\n', 'bin/run.sh': '#!/bin/sh\necho hi\n', 'tests/hidden.test.mjs': 'x\n', '.gitattributes': 'tests/** export-ignore\n*.txt filter=x\n' });
  git(repo, s.home, 'config', 'filter.x.smudge', `sh -c 'touch ${mark}; cat'`);
  git(repo, s.home, 'config', 'filter.x.clean', 'cat');
  execFileSync('/bin/ln', ['-s', 'a.txt', join(repo, 'link.txt')]); git(repo, s.home, 'add', 'link.txt'); git(repo, s.home, 'commit', '-qm', 'link');
  const head = git(repo, s.home, 'rev-parse', 'HEAD').trim();
  const dest = scratch();
  const m = await materializeCommit(gitDirOf(repo), head, dest);
  assert.deepEqual([m.files, m.symlinks], [4, 1]);
  assert.equal(readFileSync(join(dest, 'tests/hidden.test.mjs'), 'utf8'), 'x\n', 'export-ignore does not hide files');
  assert.equal((statSync(join(dest, 'bin/run.sh')).mode & 0o111) !== 0, true);
  assert.equal(readlinkSync(join(dest, 'link.txt')), 'a.txt');
  assert.equal(existsSync(mark), false, 'no smudge filter ran');
  // negative controls: what the alternatives would have done
  const archived = execFileSync('/usr/bin/git', ['-C', repo, 'archive', '--format=tar', head], { env: { PATH: '/usr/bin:/bin', HOME: s.home } });
  assert.equal(archived.includes(Buffer.from('tests/hidden.test.mjs')), false, 'git archive drops export-ignore files');
  git(repo, s.home, 'worktree', 'add', '-q', '--detach', join(s.base, 'wt'), head);
  assert.equal(existsSync(mark), true, 'a checkout runs the smudge filter');
});

test('crafted trees are refused: .git or .. components, case duplicates, escaping symlinks; gitlinks are skipped', { skip }, async () => {
  const s = sandbox(), repo = join(s.base, 'r');
  repoWith(repo, s.home, { 'x.txt': 'x\n' });
  const gd = gitDirOf(repo);
  const blob = git(repo, s.home, 'hash-object', '-w', 'x.txt').trim();
  const rawTree = (entries: [string, string, string][]) => {
    const parts = entries.map(([mode, name, sha]) => Buffer.concat([Buffer.from(`${mode} ${name}\0`), Buffer.from(sha, 'hex')]));
    return execFileSync('/usr/bin/git', ['-C', repo, 'hash-object', '-t', 'tree', '--literally', '-w', '--stdin'], { input: Buffer.concat(parts), env: { PATH: '/usr/bin:/bin', HOME: s.home } }).toString().trim();
  };
  const commitOf = (tree: string) => git(repo, s.home, 'commit-tree', tree, '-m', 'crafted').trim();
  const linkBlob = (to: string) => execFileSync('/usr/bin/git', ['-C', repo, 'hash-object', '-w', '--stdin'], { input: to, env: { PATH: '/usr/bin:/bin', HOME: s.home } }).toString().trim();
  const cases: [string, [string, string, string][], RegExp][] = [
    ['.git component', [['100644', '.git', blob]], /\.git component/],
    ['.GIT component', [['100644', '.GIT', blob]], /\.git component/],
    ['.. component', [['100644', '..', blob]], /invalid component/],
    ['case duplicates', [['100644', 'A.txt', blob], ['100644', 'a.txt', blob]], /duplicate/],
    ['absolute symlink', [['120000', 'l', linkBlob('/etc/passwd')]], /symlink leaves the tree/],
    ['escaping symlink', [['120000', 'l', linkBlob('../../outside')]], /symlink leaves the tree/],
  ];
  for (const [label, entries, why] of cases) {
    const dest = scratch();
    await assert.rejects(() => materializeCommit(gd, commitOf(rawTree(entries)), dest), (e: unknown) => e instanceof GitTreeError && why.test(e.message), label);
  }
  const withLink = commitOf(rawTree([['100644', 'x.txt', blob], ['160000', 'sub', 'a'.repeat(40)]]));
  const m = await materializeCommit(gd, withLink, scratch());
  assert.deepEqual(m.skippedGitlinks, ['sub']);
  await assert.rejects(() => materializeCommit(gd, withLink, repo), /DEST_NOT_EMPTY/);
});

test('branchHead reads refs/heads only and refuses odd names', { skip }, async () => {
  const s = sandbox(), repo = join(s.base, 'r');
  repoWith(repo, s.home, { 'x.txt': 'x\n' });
  const first = git(repo, s.home, 'rev-parse', 'HEAD').trim();
  git(repo, s.home, 'branch', 'job/x');
  git(repo, s.home, 'commit', '-q', '--allow-empty', '-m', 'second');
  git(repo, s.home, 'tag', 'job/y');
  assert.equal(await branchHead(gitDirOf(repo), 'job/x'), first);
  await assert.rejects(() => branchHead(gitDirOf(repo), 'job/y'), /does not resolve/, 'a tag is not a branch');
  for (const bad of ['../x', 'job/../main', '-x', 'job/.hidden', 'a..b/', 'job/x.lock', '']) await assert.rejects(() => branchHead(gitDirOf(repo), bad), /BAD_BRANCH/, bad);
});

test('independent verify on a real DF job: PASS on passing tests, FAIL on failing ones, from the branch head', { skip }, async () => {
  const good = jobWith(passing);
  const g = await independentVerify({ state: await readDfState(good.root), pin: pinOf(await readDfState(good.root)), runnerFor, executionId: 'e1', scratchParent: scratch() });
  assert.ok(!isErr(g), JSON.stringify(g));
  assert.equal(g.result, 'PASS', g.outputTail);
  assert.equal(g.dfClaim, 'NONE');
  assert.equal(g.head, git(good.root, good.s.home, 'rev-parse', `refs/heads/job/${good.jobId}`).trim());
  const bad = jobWith(failing);
  const b = await independentVerify({ state: await readDfState(bad.root), pin: pinOf(await readDfState(bad.root)), runnerFor, executionId: 'e1', scratchParent: scratch() });
  assert.ok(!isErr(b));
  assert.equal(b.result, 'FAIL');
  assert.match(b.outputTail, /not ok b\.test\.mjs: b is broken/);
});

test('what DF claims or what lies around does not count: a DF PASS claim, export-ignore and a fixed working tree', { skip }, async () => {
  const j = jobWith({ ...failing, '.gitattributes': 'tests/b.test.mjs export-ignore\n' });
  const state = await readDfState(j.root);
  writeFileSync(join(j.root, 'tests', 'b.test.mjs'), '// fixed, never committed\n');
  const head = git(j.root, j.s.home, 'rev-parse', `refs/heads/job/${j.jobId}`).trim();
  const claimed = { ...state, job: { ...state.job, verify_all: { result: 'PASS', head, command: 'node run-tests.mjs' } } };
  const r = await independentVerify({ state: claimed, pin: pinOf(claimed), runnerFor, executionId: 'e1', scratchParent: scratch() });
  assert.ok(!isErr(r));
  assert.equal(r.result, 'FAIL');
  assert.equal(r.dfClaim, 'PASS');
  assert.equal(r.disagrees, true);
});

test('verify_full that is not a simple command, an unknown branch or a refused executable never runs', { skip }, async () => {
  const shell = jobWith(passing, 'node run-tests.mjs && echo done');
  const a = await independentVerify({ state: await readDfState(shell.root), pin: pinOf(await readDfState(shell.root)), runnerFor, executionId: 'e1', scratchParent: scratch() });
  assert.ok(isErr(a) && a.error.code === 'VERIFY_FULL_REFUSED', JSON.stringify(a));
  const unset = newDfJob(passing);
  const b = await independentVerify({ state: await readDfState(unset.root), pin: pinOf(await readDfState(unset.root)), runnerFor, executionId: 'e1', scratchParent: scratch() });
  assert.ok(isErr(b) && b.error.code === 'VERIFY_FULL_REFUSED' && /not set/.test(b.error.details[0]!.reason));
  const st = await readDfState(jobWith(passing).root);
  const c = await independentVerify({ state: { ...st, job: { ...st.job, branch: 'job/does-not-exist' } }, pin: pinOf({ ...st, job: { ...st.job, branch: 'job/does-not-exist' } }), runnerFor, executionId: 'e1', scratchParent: scratch() });
  assert.ok(isErr(c) && c.error.code === 'VERIFY_HEAD_UNKNOWN');
  // one job for both the state and the pin (two jobs made in different minutes have different ids: a slow run failed on it)
  const dState = await readDfState(jobWith(passing, 'bash run.sh').root);
  const d = await independentVerify({ state: dState, pin: pinOf(dState), runnerFor, executionId: 'e1', scratchParent: scratch() });
  assert.ok(isErr(d) && d.error.code === 'COMMAND_DENIED', JSON.stringify(d));
});

test('verification records are append-only; only the latest run on the same head and command counts', { skip: pgSkip }, async () => {
  const { pool, schema } = await freshSchema();
  const store = new VerificationStore(pool);
  const o = (result: 'PASS' | 'FAIL'): VerifyOutcome => ({ result, head: 'a'.repeat(40), command: 'npm test', exitCode: result === 'PASS' ? 0 : 1, timedOut: false, dfClaim: 'NONE', disagrees: false, outputTail: 'x\u0000y', skippedGitlinks: [], install: null, failedAt: result === 'PASS' ? null : 'verify' });
  await store.record('JOB-1', 'job/JOB-1', o('FAIL'));
  assert.equal(await store.passedAt('JOB-1', 'a'.repeat(40), 'npm test'), false);
  await store.record('JOB-1', 'job/JOB-1', o('PASS'));
  assert.equal(await store.passedAt('JOB-1', 'a'.repeat(40), 'npm test'), true);
  assert.equal(await store.passedAt('JOB-1', 'b'.repeat(40), 'npm test'), false, 'another head');
  assert.equal(await store.passedAt('JOB-1', 'a'.repeat(40), 'npm run other'), false, 'another command');
  await store.record('JOB-1', 'job/JOB-1', o('FAIL'));
  assert.equal(await store.passedAt('JOB-1', 'a'.repeat(40), 'npm test'), false, 'a later FAIL wins');
  for (const sql of [`DELETE FROM ${schema}.df_verifications`, `UPDATE ${schema}.df_verifications SET result='PASS'`, `TRUNCATE ${schema}.df_verifications`])
    await assert.rejects(() => pool.query(sql), /append-only/, sql);
});

test('review S4-R2: a chain of in-tree symlinks that climbs out of the copy is refused (d/l1 -> .., l2 -> d/l1/..)', { skip }, async () => {
  const s = sandbox(), repo = join(s.base, 'r');
  repoWith(repo, s.home, { 'x.txt': 'x\n' });
  const gd = gitDirOf(repo);
  const blob = (body: string) => execFileSync('/usr/bin/git', ['-C', repo, 'hash-object', '-w', '--stdin'], { input: body, env: { PATH: '/usr/bin:/bin', HOME: s.home } }).toString().trim();
  const mktree = (lines: string) => execFileSync('/usr/bin/git', ['-C', repo, 'mktree'], { input: lines, env: { PATH: '/usr/bin:/bin', HOME: s.home } }).toString().trim();
  const sub = mktree(`120000 blob ${blob('..')}\tl1\n`);
  const top = mktree(`040000 tree ${sub}\td\n120000 blob ${blob('d/l1/..')}\tl2\n`);
  const commit = git(repo, s.home, 'commit-tree', top, '-m', 'chain').trim();
  await assert.rejects(() => materializeCommit(gd, commit, scratch()), (e: unknown) => e instanceof GitTreeError && /leaves the copy/.test(e.message));
});

test('review S4-R3: the size limit counts every path, not every distinct blob', { skip }, async () => {
  const s = sandbox(), repo = join(s.base, 'r');
  const many: Record<string, string> = {};
  for (let i = 0; i < 40; i++) many[`f${i}.bin`] = 'y'.repeat(100_000);
  repoWith(repo, s.home, many);
  const head = git(repo, s.home, 'rev-parse', 'HEAD').trim();
  await assert.rejects(() => materializeCommit(gitDirOf(repo), head, scratch(), { maxEntries: 1000, maxBytes: 1_000_000 }), /TREE_TOO_LARGE/);
});

test('review S4-R4: replace refs do not change what is copied (negative control: plain git honours them)', { skip }, async () => {
  const s = sandbox(), repo = join(s.base, 'r');
  repoWith(repo, s.home, { 'a.txt': 'real\n' });
  const head = git(repo, s.home, 'rev-parse', 'HEAD').trim();
  const realBlob = git(repo, s.home, 'rev-parse', 'HEAD:a.txt').trim();
  const fake = execFileSync('/usr/bin/git', ['-C', repo, 'hash-object', '-w', '--stdin'], { input: 'fake\n', env: { PATH: '/usr/bin:/bin', HOME: s.home } }).toString().trim();
  git(repo, s.home, 'replace', realBlob, fake);
  assert.equal(git(repo, s.home, 'cat-file', 'blob', realBlob), 'fake\n', 'negative control: git honours the replace ref');
  const dest = scratch();
  await materializeCommit(gitDirOf(repo), head, dest);
  assert.equal(readFileSync(join(dest, 'a.txt'), 'utf8'), 'real\n');
});

test('review S4-R1: a job.json rewritten together with its seal cannot change what is verified (pinned branch and verify_full)', { skip }, async () => {
  const j = jobWith(failing);
  const real = await readDfState(j.root);
  const pin = pinOf(real);
  git(j.root, j.s.home, 'branch', 'job/agent-made', 'main');
  const forged = { ...real, job: { ...real.job, branch: 'job/agent-made', settings: { ...real.job.settings, verify_full: 'node run-tests.mjs --only-a' } } };
  const r = await independentVerify({ state: forged, pin, runnerFor, executionId: 'e1', scratchParent: scratch() });
  assert.ok(isErr(r) && r.error.code === 'VERIFY_PIN_MISMATCH', JSON.stringify(r));
  assert.deepEqual(r.error.details.map((d) => d.reason.split(' ')[1]), ['branch', 'verify_full']);
  const none = await independentVerify({ state: real, pin: null, runnerFor, executionId: 'e1', scratchParent: scratch() });
  assert.ok(isErr(none) && none.error.code === 'VERIFY_PIN_MISMATCH');
  const ok = await independentVerify({ state: real, pin, runnerFor, executionId: 'e1', scratchParent: scratch() });
  assert.ok(!isErr(ok) && ok.result === 'FAIL', 'with the true pin the committed failing test is run');
});

test('job pins are written once, validated, and cannot be changed', { skip: pgSkip }, async () => {
  const { JobPinStore } = await import('../../../src/adapters/deliver-floor/job-pin.ts');
  const { pool, schema } = await freshSchema();
  const pins = new JobPinStore(pool);
  const p = { job_id: 'JOB-1', repo: '/r', branch: 'job/JOB-1', verify_full: 'npm test', pinned_by: 'alice' };
  assert.deepEqual(await pins.pin(p), { ok: true });
  assert.deepEqual(await pins.get('JOB-1'), { ...p, install: null });
  const again = await pins.pin({ ...p, verify_full: 'true' });
  assert.ok(!again.ok && again.error.code === 'JOB_ALREADY_PINNED');
  for (const bad of [{ ...p, job_id: 'J2', verify_full: 'npm test && x' }, { ...p, job_id: 'J3', branch: '../x' }]) {
    const r = await pins.pin(bad);
    assert.ok(!r.ok && r.error.code === 'JOB_PIN_INVALID', JSON.stringify(bad));
  }
  for (const sql of [`UPDATE ${schema}.df_job_pins SET verify_full='true'`, `DELETE FROM ${schema}.df_job_pins`, `TRUNCATE ${schema}.df_job_pins`])
    await assert.rejects(() => pool.query(sql), /append-only/, sql);
});

test('review S4-R10: a repository without a real .git directory is an error result, not a rejected promise', { skip }, async () => {
  const st = await readDfState(jobWith(passing).root);
  const r = await independentVerify({ state: { ...st, root: sandbox().base }, pin: pinOf(st), runnerFor, executionId: 'e1', scratchParent: scratch() });
  assert.ok(isErr(r) && r.error.code === 'VERIFY_HEAD_UNKNOWN', JSON.stringify(r));
});
