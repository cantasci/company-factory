// Command policy, workspace boundary and git config judgement (V2.1 §33.4, §33.6). No sandbox needed: pure checks.
// Includes regression tests for the prototype defects found while promoting SPK-INT3 (S3 notes, "promotion findings").
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { definePolicy, validateArgv, PolicyError, type CommandPolicy } from '../../src/security/argv.ts';
import { resolveInWorkspace } from '../../src/security/workspace.ts';
import { gitSpec, checkGitConfigListing, GIT_FIXED_ARGS } from '../../src/security/git.ts';
import { tempDir } from '../support/tmp.ts';

const root = tempDir('cf-s3-policy-');
const W = join(root, 'ws'), OUT = join(root, 'outside');
let policy: CommandPolicy;
const reason = (r: ReturnType<typeof validateArgv>) => (r.ok ? 'OK' : r.reason);
const pathReason = (p: string) => { const r = resolveInWorkspace(W, p); return r.ok ? 'OK' : r.reason; };

before(() => {
  mkdirSync(join(OUT, 'deep'), { recursive: true });
  mkdirSync(join(W, 'src'), { recursive: true });
  writeFileSync(join(OUT, 'secret.txt'), 'S');
  writeFileSync(join(W, 'run.mjs'), '');
  execFileSync('/usr/bin/git', ['init', '-q', W]);
  symlinkSync(join(OUT, 'target.txt'), join(W, 'escape-link.txt'));
  symlinkSync(OUT, join(W, 'escape-dir'));
  symlinkSync(join(OUT, 'deep'), join(W, 'esc'));
  policy = definePolicy({ workspace: W, executables: { git: gitSpec(), node: { kind: 'script', path: process.execPath, extensions: ['.mjs', '.js'] } } });
});

test('argv policy: allowlisted executable, subcommand and options; the argv that runs carries the git hardening', () => {
  const s = validateArgv(policy, { executable: 'git', args: ['status', '--porcelain'] });
  assert.ok(s.ok);
  assert.deepEqual(s.argv, [...GIT_FIXED_ARGS, 'status', '--ignore-submodules=all', '--porcelain']);
  const d = validateArgv(policy, { executable: 'git', args: ['diff', '--stat', '--', 'src'] });
  assert.ok(d.ok);
  assert.deepEqual(d.argv, [...GIT_FIXED_ARGS, 'diff', '--no-ext-diff', '--no-textconv', '--ignore-submodules=all', '--stat', '--', 'src']);
  assert.equal(reason(validateArgv(policy, { executable: 'git', args: ['log', '--oneline', '-5'] })), 'OK');
  assert.equal(reason(validateArgv(policy, { executable: 'node', args: ['run.mjs', '--any', 'script', 'args'] })), 'OK');
});

test('argv policy refusals (SPK-INT3 vectors)', () => {
  const cases: [{ executable: string; args: string[] }, RegExp][] = [
    [{ executable: 'bash', args: ['-c', 'id'] }, /executable not allowed/],
    [{ executable: 'git', args: ['-c', 'core.pager=sh -c id', 'log'] }, /subcommand not allowed/],
    [{ executable: 'git', args: ['push', 'origin', 'main'] }, /subcommand not allowed/],
    [{ executable: 'git', args: ['log', '--output=/tmp/x'] }, /option not allowed/],
    [{ executable: 'git', args: ['diff', '--', '../../etc/passwd'] }, /'\.\.' segments/],
    [{ executable: 'git', args: [] }, /subcommand not allowed/],
    [{ executable: 'node', args: ['-e', 'process.exit(0)'] }, /interpreter options/],
    [{ executable: 'node', args: [join(OUT, 'x.mjs')] }, /absolute paths/],
    [{ executable: 'node', args: ['run.sh'] }, /not a script/],
    [{ executable: 'git', args: ['status', 'a\0b'] }, /bad argument/],
  ];
  for (const [cmd, why] of cases) assert.match(reason(validateArgv(policy, cmd)), why, JSON.stringify(cmd));
});

test('promotion finding 1: allowlist lookups use own properties only (the prototype accepted `git constructor`)', () => {
  for (const sub of ['constructor', '__proto__', 'toString', 'hasOwnProperty']) assert.match(reason(validateArgv(policy, { executable: 'git', args: [sub] })), /subcommand not allowed/, sub);
  for (const exe of ['constructor', '__proto__', 'toString']) assert.match(reason(validateArgv(policy, { executable: exe, args: [] })), /executable not allowed/, exe);
  assert.match(reason(validateArgv(policy, { executable: 'git', args: ['status', 'constructor'] })), /option not allowed/);
});

test("promotion finding 2: '..' is refused even where the lexical result stays inside (esc/../secret.txt)", () => {
  assert.match(pathReason('esc/../secret.txt'), /'\.\.' segments/);
  assert.match(reason(validateArgv(policy, { executable: 'git', args: ['diff', '--', 'esc/../secret.txt'] })), /'\.\.' segments/);
  assert.match(reason(validateArgv(policy, { executable: 'node', args: ['src/../run.mjs'] })), /'\.\.' segments/);
});

test('promotion finding 3: sensitive files are matched case-insensitively; all of .git/ is protected', () => {
  for (const p of ['.GIT/CONFIG', '.Git/hooks/pre-commit', '.git/info/attributes', '.Env', 'sub/.ENV.local', '.envrc', '.npmrc', '.SSH/id_ed25519', '.gitconfig'])
    assert.match(pathReason(p), /sensitive file/, p);
  for (const p of ['.gitignore', '.github/workflows/ci.yml', 'src/env.ts', 'environment.md']) assert.equal(pathReason(p), 'OK', p);
});

test('workspace boundary: traversal, absolute outside, final-component symlink, symlinked directory, DF state', () => {
  assert.equal(pathReason('src/a.ts'), 'OK');
  assert.equal(pathReason(join(W, 'src/a.ts')), 'OK', 'absolute inside is fine for direct callers');
  for (const p of ['../outside/x', '/etc/passwd', 'escape-link.txt', 'escape-dir/new.txt', 'esc/x', '.work/JOB-1/job.json', '.claude/settings.json', '', 'a\0b'])
    assert.notEqual(pathReason(p), 'OK', JSON.stringify(p));
  assert.match(reason(validateArgv(policy, { executable: 'git', args: ['diff', '--', ':(top)src'] })), /pathspec magic/);
  assert.match(reason(validateArgv(policy, { executable: 'git', args: ['diff', '--', 'escape-dir/x'] })), /outside workspace/);
});

test('definePolicy: code-loading and runner-owned variables, unpinned images, open networks and root are refused', () => {
  const node = { kind: 'script' as const, path: '/usr/local/bin/node', extensions: ['.mjs'] };
  for (const env of [{ NODE_OPTIONS: '--require /x' }, { LD_PRELOAD: '/x.so' }, { DYLD_INSERT_LIBRARIES: '/x' }, { GIT_SSH_COMMAND: 'sh' }, { PATH: '/x' }, { HOME: '/x' }, { 'BAD-NAME': '1' }])
    assert.throws(() => definePolicy({ workspace: W, env, executables: { git: gitSpec() } }), PolicyError, JSON.stringify(env));
  const c = { image: 'node@sha256:' + 'a'.repeat(64), network: 'cf-sbx', uid: 1000, memory: '128m', cpus: 0.5, pids: 64, tmpSize: '16m' };
  assert.doesNotThrow(() => definePolicy({ workspace: W, executables: { node }, container: c }));
  const bads: Partial<typeof c & { readOnlyMounts: [string, string][] }>[] = [{ image: 'node:22-alpine' }, { network: 'bridge' }, { network: 'host' }, { network: 'container:x' },
    { uid: 0 }, { memory: '128' }, { pids: 0 }, { readOnlyMounts: [['/a:/b', '/x']] }, { readOnlyMounts: [['/a', '/workspace/x']] }];
  for (const bad of bads) assert.throws(() => definePolicy({ workspace: W, executables: { node }, container: { ...c, ...bad } }), PolicyError, JSON.stringify(bad));
  assert.throws(() => definePolicy({ workspace: W, executables: { node: { ...node, path: 'node' } }, container: c }), PolicyError);
});

test('git config judgement: only allowlisted local/worktree keys and our own -c overrides; anything else refuses', () => {
  const z = (...pairs: string[]) => pairs.join('\0') + '\0';
  assert.deepEqual(checkGitConfigListing(z('local', 'core.bare', 'local', 'remote.origin.url', 'local', 'branch.main.merge', 'command', 'core.fsmonitor', 'command', 'core.hookspath')), { ok: true });
  assert.deepEqual(checkGitConfigListing(''), { ok: true });
  for (const [scope, key] of [['local', 'core.fsmonitor'], ['local', 'diff.external'], ['local', 'filter.x.clean'], ['local', 'include.path'], ['local', 'includeif.gitdir:/x.path'],
    ['local', 'core.hookspath'], ['local', 'gpg.program'], ['local', 'alias.st'], ['local', 'remote.origin.uploadpack'], ['local', 'core.worktree'], ['global', 'user.name'],
    ['command', 'core.sshcommand'], ['worktree', 'diff.x.textconv']] as const)
    assert.equal(checkGitConfigListing(z(scope, key)).ok, false, `${scope}:${key}`);
  assert.equal(checkGitConfigListing('local\0core.bare\0local').ok, false, 'odd field count');
});

test('review R2: a relative symlink inside a symlinked directory is resolved against the real directory', () => {
  // ws/rel -> OUT/deep (outside); OUT/deep/up -> ../secret.txt, which the OS resolves to OUT/secret.txt (outside).
  symlinkSync(join(OUT, 'deep'), join(W, 'rel'));
  symlinkSync('../secret.txt', join(OUT, 'deep', 'up'));
  assert.match(pathReason('rel/up'), /outside workspace/);
  // a link chain that stays inside is still fine: ws/src/inner -> ../run.mjs (= ws/run.mjs)
  symlinkSync('../run.mjs', join(W, 'src', 'inner'));
  assert.equal(pathReason('src/inner'), 'OK');
  // and a link that climbs out through a nested symlinked directory and comes back is judged by where it really lands
  symlinkSync(join(W, 'src'), join(OUT, 'deep', 'back'));
  symlinkSync(join(OUT, 'deep', 'back'), join(W, 'loop-in'));
  assert.equal(pathReason('loop-in/inner'), 'OK');
});
