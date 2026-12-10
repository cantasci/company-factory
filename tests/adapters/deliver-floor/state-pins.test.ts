// Deliver Floor state reader, seal checks and pins (SPK-DF1 F1/F4, SPK-DF2 F6, SPK-DF3 §4, D-022).
// Real DF jobs come from the pinned `dl`; tampered states are synthetic directories (see support.ts).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdirSync, readFileSync, writeFileSync, appendFileSync, symlinkSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { readDfState, sealViolations, sha256, DfStateError } from '../../../src/adapters/deliver-floor/state.ts';
import { checkGuardHooks, settingsViolations, computeKitPin } from '../../../src/adapters/deliver-floor/pins.ts';
import { KIT, PIN, dfSkip as skip, newDfJob, sandbox, dl } from './support.ts';

/** A synthetic DF-shaped directory (never touched by dl). */
function synthetic(o: { phase: string; jobSeal?: 'ok' | 'missing' | 'bad'; boardSeal?: 'ok' | 'missing' | 'bad'; id?: string }) {
  const { base } = sandbox();
  const id = o.id ?? 'JOB-SYN-1', dir = join(base, '.work', id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(base, '.work', 'ACTIVE'), `${id}\n`);
  const job = JSON.stringify({ id, phase: o.phase, branch: `job/${id}`, settings: {}, verify_all: null });
  const board = JSON.stringify({ cards: [] });
  writeFileSync(join(dir, 'job.json'), job); writeFileSync(join(dir, 'board.json'), board);
  for (const [f, body, mode] of [['job.json', job, o.jobSeal ?? 'ok'], ['board.json', board, o.boardSeal ?? 'ok']] as const) {
    if (mode === 'ok') writeFileSync(join(dir, `.seal-${f}`), sha256(body));
    if (mode === 'bad') writeFileSync(join(dir, `.seal-${f}`), sha256(body + 'x'));
  }
  return { root: base, dir };
}

test('a real dl job: the seal is the sha256 of job.json; read-only state; board seal not required before work starts', { skip }, async () => {
  const { root, jobId } = newDfJob();
  const s = await readDfState(root);
  assert.equal(s.jobId, jobId);
  assert.equal(s.job.phase, 'intake');
  assert.equal(s.seals.job, 'ok', 'our seal computation agrees with dl\'s');
  assert.equal(s.seals.board, 'not_required');
  assert.equal(readFileSync(join(s.jobDir, '.seal-job.json'), 'utf8').trim(), sha256(readFileSync(join(s.jobDir, 'job.json'))));
  assert.deepEqual(sealViolations(s), []);
});

test('seals: a missing seal is tampering (DF accepts it, SPK-DF2 F6); a mismatch too; board sealed once work started', async () => {
  const v = async (o: Parameters<typeof synthetic>[0]) => sealViolations(await readDfState(synthetic(o).root, { attempts: 2, delayMs: 10 })).map((x) => x.check);
  assert.deepEqual(await v({ phase: 'executing' }), []);
  assert.deepEqual(await v({ phase: 'executing', jobSeal: 'missing' }), ['seal_presence']);
  assert.deepEqual(await v({ phase: 'executing', jobSeal: 'bad' }), ['seal_integrity']);
  assert.deepEqual(await v({ phase: 'executing', boardSeal: 'missing' }), ['seal_presence']);
  assert.deepEqual(await v({ phase: 'integrating', boardSeal: 'bad' }), ['seal_integrity']);
  assert.deepEqual(await v({ phase: 'planning', boardSeal: 'missing' }), [], 'board is not sealed before executing');
});

test('a write in progress (file first, seal right after) is not reported as tampering', async () => {
  const { root, dir } = synthetic({ phase: 'executing' });
  const next = JSON.stringify({ id: 'JOB-SYN-1', phase: 'executing', branch: 'job/JOB-SYN-1', settings: { x: 1 }, verify_all: null });
  writeFileSync(join(dir, 'job.json'), next);
  setTimeout(() => writeFileSync(join(dir, '.seal-job.json'), sha256(next)), 150);
  const s = await readDfState(root, { attempts: 10, delayMs: 50 });
  assert.equal(s.seals.job, 'ok');
});

test('unsafe state is refused: symlinked job.json or job directory, a bad ACTIVE id, mismatched id', async () => {
  const a = synthetic({ phase: 'executing' });
  rmSync(join(a.dir, 'job.json'));
  symlinkSync('/etc/hosts', join(a.dir, 'job.json'));
  await assert.rejects(() => readDfState(a.root), (e: unknown) => e instanceof DfStateError && e.code === 'DF_SYMLINK');
  for (const id of ['../../etc', 'a/b', '.hidden', '']) {
    const b = synthetic({ phase: 'executing' });
    writeFileSync(join(b.root, '.work', 'ACTIVE'), id);
    await assert.rejects(() => readDfState(b.root), (e: unknown) => e instanceof DfStateError && ['DF_BAD_JOB_ID', 'DF_NO_ACTIVE_JOB'].includes(e.code), id);
  }
  const c = synthetic({ phase: 'executing', id: 'JOB-A' });
  writeFileSync(join(c.root, '.work', 'ACTIVE'), 'JOB-B');
  cpSync(join(c.dir), join(c.root, '.work', 'JOB-B'), { recursive: true });
  await assert.rejects(() => readDfState(c.root), (e: unknown) => e instanceof DfStateError && e.code === 'DF_BAD_JOB');
});

test('settings pin: a fresh dl job drifts (suite_runs absent, suite_reuse true, plan gate off); dl jobset with the pin clears it', { skip }, async () => {
  const { root, s } = newDfJob();
  const before = settingsViolations((await readDfState(root)).job).map((v) => v.detail);
  assert.ok(before.some((d) => d.startsWith('settings.suite_runs')), before.join('; '));
  assert.ok(before.some((d) => d.startsWith('settings.suite_reuse is true')), before.join('; '));
  assert.ok(before.some((d) => d === 'settings.gates.plan is false, pinned true'), before.join('; '));
  dl(root, s, 'jobset', '.settings.suite_runs="card" | .settings.merge_verify=true | .settings.qa_verify_full=true | .settings.suite_reuse=false | .settings.gates.plan=true');
  const after = await readDfState(root);
  assert.deepEqual(settingsViolations(after.job), []);
  assert.equal(after.seals.job, 'ok', 'dl resealed its own write');
  dl(root, s, 'jobset', '.settings.merge_verify=false');
  assert.deepEqual(settingsViolations((await readDfState(root)).job).map((v) => v.check), ['settings_pin']);
  dl(root, s, 'jobset', '.settings.merge_verify=true | .settings.gates.plan=false');
  assert.deepEqual(settingsViolations((await readDfState(root)).job).map((v) => v.detail), ['settings.gates.plan is false, pinned true'], 'turning the plan gate off before execution is drift');
});

// --- guard hooks (D-022): synthetic Claude Code config directories, the real pinned kit files ---
const hooksJson = JSON.parse(readFileSync(join(KIT, 'hooks', 'hooks.json'), 'utf8'));
const settingsTemplate = readFileSync(join(KIT, 'settings.hooks.json'), 'utf8');

function pluginSetup(o: { enabled?: boolean | 'absent'; tamper?: boolean } = {}) {
  const { base } = sandbox();
  const cfg = join(base, 'claude'), repo = join(base, 'repo'), install = join(cfg, 'plugins', 'cache', 'deliver-floor', 'deliver', '0.25.1');
  mkdirSync(join(cfg, 'plugins'), { recursive: true }); mkdirSync(repo, { recursive: true });
  cpSync(KIT, install, { recursive: true });
  if (o.tamper) appendFileSync(join(install, 'hooks', 'deliver', 'bash-guard.sh'), '\nexit 0\n');
  writeFileSync(join(cfg, 'plugins', 'installed_plugins.json'), JSON.stringify({ version: 2, plugins: { 'deliver@deliver-floor': [{ scope: 'user', installPath: install }] } }));
  const enabled = o.enabled ?? true;
  writeFileSync(join(cfg, 'settings.json'), JSON.stringify(enabled === 'absent' ? {} : { enabledPlugins: { 'deliver@deliver-floor': enabled } }));
  return { cfg, repo, install };
}

test('guard hooks, plugin mode: installed + enabled + pinned files → ok; disabled, not enabled or changed → refused', { skip }, () => {
  const ok = pluginSetup();
  const r = checkGuardHooks({ claudeConfigDir: ok.cfg, repo: ok.repo, pin: PIN });
  assert.equal(r.ok, true, JSON.stringify(r.violations));
  assert.deepEqual(r.modes, ['plugin']);
  assert.deepEqual(computeKitPin(join(ok.install, 'hooks', 'deliver'), PIN.df_commit).files, PIN.files, 'the pin matches the pinned kit');
  for (const [label, setup] of [['disabled', pluginSetup({ enabled: false })], ['not enabled', pluginSetup({ enabled: 'absent' })], ['changed bash-guard.sh', pluginSetup({ tamper: true })]] as const) {
    const x = checkGuardHooks({ claudeConfigDir: setup.cfg, repo: setup.repo, pin: PIN });
    assert.equal(x.ok, false, label);
    assert.ok(x.violations.some((v) => /bash-guard is not registered/.test(v.detail)), `${label}: ${JSON.stringify(x.violations)}`);
  }
  const tampered = checkGuardHooks({ claudeConfigDir: pluginSetup({ tamper: true }).cfg, repo: ok.repo, pin: PIN });
  assert.match(JSON.stringify(tampered.violations), /bash-guard\.sh differs from the pin/);
});

test('guard hooks, plugin mode: disableAllHooks in any layer, or a project setting that disables the plugin, refuses', { skip }, () => {
  const a = pluginSetup();
  mkdirSync(join(a.repo, '.claude'));
  writeFileSync(join(a.repo, '.claude', 'settings.local.json'), JSON.stringify({ disableAllHooks: true }));
  assert.match(JSON.stringify(checkGuardHooks({ claudeConfigDir: a.cfg, repo: a.repo, pin: PIN }).violations), /local settings set disableAllHooks/);
  const b = pluginSetup();
  mkdirSync(join(b.repo, '.claude'));
  writeFileSync(join(b.repo, '.claude', 'settings.json'), JSON.stringify({ enabledPlugins: { 'deliver@deliver-floor': false } }));
  assert.equal(checkGuardHooks({ claudeConfigDir: b.cfg, repo: b.repo, pin: PIN }).ok, false);
  const c = pluginSetup();
  writeFileSync(join(c.repo, 'broken.json'), '{');
  assert.match(JSON.stringify(checkGuardHooks({ claudeConfigDir: c.cfg, repo: c.repo, pin: PIN, extraSettings: [join(c.repo, 'broken.json')] }).violations), /extra0 settings unreadable/);
});

test('guard hooks, copied kit (D-022): user install (absolute dir) and project install (${CLAUDE_PROJECT_DIR}) are both accepted', { skip }, () => {
  const { base } = sandbox();
  const cfg = join(base, 'claude'), repo = join(base, 'repo');
  cpSync(join(KIT, 'hooks'), join(cfg, 'hooks'), { recursive: true });
  mkdirSync(repo, { recursive: true });
  writeFileSync(join(cfg, 'settings.json'), settingsTemplate.replaceAll('__HOOKS_DIR__', JSON.stringify(join(cfg, 'hooks', 'deliver')).replaceAll('"', '\\"')));
  const user = checkGuardHooks({ claudeConfigDir: cfg, repo, pin: PIN });
  assert.equal(user.ok, true, JSON.stringify(user.violations));
  assert.deepEqual(user.modes, ['copied-kit']);

  const cfg2 = join(base, 'claude2');
  mkdirSync(cfg2);
  cpSync(join(KIT, 'hooks'), join(repo, '.claude', 'hooks'), { recursive: true });
  writeFileSync(join(repo, '.claude', 'settings.json'), settingsTemplate.replaceAll('__HOOKS_DIR__', '\\"${CLAUDE_PROJECT_DIR}/.claude/hooks/deliver\\"'));
  const project = checkGuardHooks({ claudeConfigDir: cfg2, repo, pin: PIN });
  assert.equal(project.ok, true, JSON.stringify(project.violations));
});

test('guard hooks: a registration counts only in the exact installed form and matcher; nothing registered → three violations', { skip }, () => {
  const { base } = sandbox();
  const cfg = join(base, 'claude'), repo = join(base, 'repo');
  cpSync(join(KIT, 'hooks'), join(cfg, 'hooks'), { recursive: true });
  mkdirSync(repo, { recursive: true });
  const dir = join(cfg, 'hooks', 'deliver');
  const variants = [
    { matcher: 'Bash', hooks: [{ type: 'command', command: `node "${dir}"/run.mjs bash-guard || true`, timeout: 10 }] },
    { matcher: 'Nothing', hooks: [{ type: 'command', command: `node "${dir}"/run.mjs bash-guard`, timeout: 10 }] },
    { matcher: 'Bash', hooks: [{ type: 'command', command: `node "$HOME/x"/run.mjs bash-guard`, timeout: 10 }] },
  ];
  writeFileSync(join(cfg, 'settings.json'), JSON.stringify({ hooks: { PreToolUse: variants } }));
  const r = checkGuardHooks({ claudeConfigDir: cfg, repo, pin: PIN });
  assert.deepEqual(r.violations.map((v) => v.detail.split(' ')[0]), ['bash-guard', 'write-guard', 'agent-guard']);
  assert.match(r.violations[0]!.detail, /matcher "Nothing"/);
  assert.match(r.violations[0]!.detail, /cannot be resolved/);
  assert.equal(hooksJson.hooks.PreToolUse.length, 3, 'the pinned plugin manifest registers the three guards');
});

test('review S4-R5: handler fields, settings env, allowManagedHooksOnly and a plugin path outside the config dir are caught', { skip }, () => {
  const tweak = (mut: (hooks: any) => void) => {
    const x = pluginSetup();
    const manifest = JSON.parse(readFileSync(join(x.install, 'hooks', 'hooks.json'), 'utf8'));
    mut(manifest.hooks.PreToolUse);
    writeFileSync(join(x.install, 'hooks', 'hooks.json'), JSON.stringify(manifest));
    return checkGuardHooks({ claudeConfigDir: x.cfg, repo: x.repo, pin: PIN });
  };
  assert.match(JSON.stringify(tweak((p) => { p[0].hooks[0].timeout = 0.001; }).violations), /bash-guard .*timeout 0\.001 is not 10/);
  assert.match(JSON.stringify(tweak((p) => { p[0].hooks[0].async = true; }).violations), /bash-guard .*extra keys async/);
  for (const [layer, body, why] of [
    ['project', { env: { PATH: '/tmp/fake-bin' } }, /project settings set env PATH/],
    ['local', { env: { NODE_OPTIONS: '--require /x.js' } }, /local settings set env NODE_OPTIONS/],
    ['project', { allowManagedHooksOnly: true }, /project settings set allowManagedHooksOnly/],
  ] as const) {
    const x = pluginSetup();
    mkdirSync(join(x.repo, '.claude'), { recursive: true });
    writeFileSync(join(x.repo, '.claude', layer === 'project' ? 'settings.json' : 'settings.local.json'), JSON.stringify(body));
    assert.match(JSON.stringify(checkGuardHooks({ claudeConfigDir: x.cfg, repo: x.repo, pin: PIN }).violations), why);
  }
  const { base } = sandbox();
  const cfg = join(base, 'claude'), elsewhere = join(base, 'elsewhere', 'deliver');
  mkdirSync(join(cfg, 'plugins'), { recursive: true });
  cpSync(KIT, elsewhere, { recursive: true });
  writeFileSync(join(cfg, 'plugins', 'installed_plugins.json'), JSON.stringify({ version: 2, plugins: { 'deliver@x': [{ installPath: elsewhere }] } }));
  writeFileSync(join(cfg, 'settings.json'), JSON.stringify({ enabledPlugins: { 'deliver@x': true } }));
  const r = checkGuardHooks({ claudeConfigDir: cfg, repo: base, pin: PIN });
  assert.equal(r.ok, false);
  assert.match(JSON.stringify(r.violations), /outside .*plugins \(not counted\)/);
});

test('review S4-R10: odd JSON shapes are violations, never crashes', { skip }, async () => {
  const { preflight } = await import('../../../src/adapters/deliver-floor/preflight.ts');
  for (const body of ['null', '[]', '{"id":"JOB-SYN-1","phase":"executing","branch":"job/x","settings":null}', '"text"']) {
    const { root, dir } = synthetic({ phase: 'executing' });
    writeFileSync(join(dir, 'job.json'), body);
    writeFileSync(join(dir, '.seal-job.json'), sha256(body));
    await assert.rejects(() => readDfState(root), (e: unknown) => e instanceof DfStateError && e.code === 'DF_BAD_JOB', body);
    const p = await preflight({ root, claudeConfigDir: sandbox().base, pin: PIN });
    assert.ok(p.violations.some((v) => v.check === 'df_state'), body);
  }
  const x = pluginSetup();
  for (const hooks of [{ PreToolUse: { not: 'an array' } }, { PreToolUse: [{ matcher: 'Bash', hooks: 7 }] }, 'nope', null]) {
    writeFileSync(join(x.cfg, 'settings.json'), JSON.stringify({ enabledPlugins: { 'deliver@deliver-floor': true }, hooks }));
    assert.doesNotThrow(() => checkGuardHooks({ claudeConfigDir: x.cfg, repo: x.repo, pin: PIN }), JSON.stringify(hooks));
  }
  writeFileSync(join(x.cfg, 'plugins', 'installed_plugins.json'), JSON.stringify({ plugins: 'nope' }));
  assert.equal(checkGuardHooks({ claudeConfigDir: x.cfg, repo: x.repo, pin: PIN }).ok, false);
});
