// The npx installer (D-044) end to end: the npm package is built and packed, then `npx --package=<tarball> company-factory
// install` runs with an isolated HOME, npm cache, data folder and Claude Code config — never the person's own. Postgres runs
// in a throw-away container and volume, removed afterwards. Ruflo installs from the spike's npm cache (cloned into
// .sandbox/npx/cache once); the runtime's three dependencies are fetched from the npm registry the first time.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tempDir } from '../support/tmp.ts';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const VERSION = (JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as { version: string }).version;
const V = VERSION.replace(/\./g, '\\.');
const SPIKE_CACHE = join(ROOT, '.sandbox/r1/npmcache'), CACHE = join(ROOT, '.sandbox/npx/cache');
const has = (bin: string, ...args: string[]) => spawnSync(bin, args, { stdio: 'ignore' }).status === 0;
const skip = !process.env.CF_NPX_TESTS ? 'CF_NPX_TESTS not set: scripts/test-full.sh runs these alone, after the other tests'
  : !has('docker', 'info') ? 'Docker is not running' : !has('claude', '--version') ? 'the claude CLI is missing'
  : !existsSync(SPIKE_CACHE) ? 'the spike npm cache (.sandbox/r1/npmcache) is missing' : false;

const id = randomBytes(3).toString('hex');
const pg = { container: `cf-npx-${id}-pg`, volume: `cf-npx-${id}-pgdata`, port: String(56000 + (parseInt(id, 16) % 900)) };
after(() => {
  if (skip) return;
  spawnSync('docker', ['rm', '-f', pg.container], { stdio: 'ignore' });
  spawnSync('docker', ['volume', 'rm', pg.volume], { stdio: 'ignore' });
});

test('npx company-factory install: installs, checks, repairs idempotently; refuses a changed package and a machine that lacks tools', { skip }, () => {
  if (!existsSync(CACHE)) { mkdirSync(dirname(CACHE), { recursive: true }); execFileSync('/bin/cp', ['-cR', SPIKE_CACHE, CACHE]); }
  const base = tempDir('cf-npx-');
  const pkg = join(base, 'pkg'), home = join(base, 'home'), data = join(base, 'data'), claude = join(base, 'claude');
  mkdirSync(home); mkdirSync(claude);
  execFileSync(process.execPath, ['--no-warnings', join(ROOT, 'scripts/build-npm.ts'), '--out', pkg], { cwd: ROOT, stdio: 'ignore' });
  const env = { ...process.env, HOME: home, npm_config_cache: CACHE, npm_config_update_notifier: 'false', npm_config_audit: 'false', npm_config_fund: 'false', CLAUDE_CONFIG_DIR: undefined, CF_DATA_DIR: undefined };
  execFileSync('npm', ['pack', '--pack-destination', base], { cwd: pkg, env, stdio: 'ignore' });
  const tgz = join(base, `company-factory-${VERSION}.tgz`);
  const opts = ['--data', data, '--claude-config', claude, '--pg-port', pg.port, '--pg-container', pg.container, '--pg-volume', pg.volume, '--npm-cache', CACHE, '--prefer-offline'];
  const npx = (...a: string[]) => spawnSync('npx', ['--yes', `--package=${tgz}`, '--', 'company-factory', ...a, ...opts], { env, encoding: 'utf8', timeout: 15 * 60_000 });

  const first = npx('install');
  assert.equal(first.status, 0, first.stdout + first.stderr);
  for (const s of ['[1/8]', '[2/8]', '[3/8]', '[4/8]', '[5/8]', '[6/8]', '[7/8]', '[8/8]']) assert.ok(first.stdout.includes(s), s);
  assert.match(first.stdout, new RegExp(`✓ company-factory ${V}: \\d+ files match the manifest`));
  assert.match(first.stdout, /✓ Ruflo 3\.84\.2 installed and verified against the pinned lockfile/);
  assert.match(first.stdout, /migrations applied: 001_ledger\.sql.*008_df_plan_gate\.sql; config\.json and planning key written/);
  assert.match(first.stdout, new RegExp(`✓ company-factory@company-factory ${V} installed and enabled \\(.*/plugins/cache/company-factory/company-factory/${V}\\)`));
  for (const c of ['config', 'database', 'ruflo', 'manifest', 'guard_hooks']) assert.match(first.stdout, new RegExp(`✓ ${c}: `), c);
  assert.match(first.stdout, /ℹ tool_policy: no Ruflo tool is allowed yet/, 'the installer allows no Ruflo tool (D-040, D-041)');
  for (const f of ['config.json', 'pg.password', 'keys/planner.key']) assert.equal(statSync(join(data, f)).mode & 0o777, 0o600, f);
  assert.equal(spawnSync('docker', ['port', pg.container, '5432/tcp'], { encoding: 'utf8' }).stdout.trim(), `127.0.0.1:${pg.port}`, 'Postgres only on 127.0.0.1');
  const log = readFileSync(join(data, 'install-log.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(log.map((l) => [l.step, l.ok]), [['machine', true], ['package', true], ['copy', true], ['runtime', true], ['ruflo', true], ['database', true], ['claude', true], ['doctor', true]]);

  const doctor = npx('doctor');
  assert.equal(doctor.status, 0, doctor.stdout + doctor.stderr);
  assert.match(doctor.stdout, /✓ manifest: .*matches its manifest/);

  // the owner's tool decision (D-046): only approved rules, audited, reversible
  const unknown = npx('allow', 'terminal_execute');
  assert.equal(unknown.status, 1);
  assert.match(unknown.stdout, /is not an approved tool; approved: ruflo\/guidance_recommend/);
  const allowed = npx('allow', 'guidance_recommend', '--by', 'owner');
  assert.equal(allowed.status, 0, allowed.stdout + allowed.stderr);
  assert.match(allowed.stdout, /✓ ruflo\/guidance_recommend allowed \(tool policy version \d+, by owner\); allowed now: ruflo\/guidance_recommend/);
  assert.match(npx('allow', 'guidance_recommend', '--by', 'owner').stdout, /allowed already — nothing changed/);
  assert.match(npx('doctor').stdout, /ℹ tool_policy: allowed: ruflo\/guidance_recommend/);
  const revoked = npx('revoke', 'guidance_recommend', '--by', 'owner');
  assert.match(revoked.stdout, /✓ ruflo\/guidance_recommend revoked \(tool policy version \d+, by owner\); allowed now: none/);
  assert.match(npx('doctor').stdout, /ℹ tool_policy: no Ruflo tool is allowed yet/);

  const again = npx('install');
  assert.equal(again.status, 0, again.stdout + again.stderr);
  assert.match(again.stdout, /✓ already there and unchanged/);
  assert.match(again.stdout, /✓ Ruflo 3\.84\.2 already installed from the pinned lockfile/);
  assert.match(again.stdout, /migrations already applied; config\.json kept/);

  // A package whose plugin was changed is refused before anything is installed.
  const bad = join(base, 'bad'), badData = join(base, 'bad-data');
  mkdirSync(bad);
  execFileSync('/usr/bin/tar', ['-xzf', tgz, '-C', bad]);
  appendFileSync(join(bad, 'package', 'plugin', 'company-factory', 'hooks', 'deliver', 'bash-guard.sh'), '\nexit 0\n');
  const refused = spawnSync(process.execPath, [join(bad, 'package', 'bin', 'company-factory.mjs'), 'install', '--data', badData, '--claude-config', join(base, 'bad-claude'),
    '--pg-container', `${pg.container}-bad`, '--pg-volume', `${pg.volume}-bad`], { env, encoding: 'utf8' });
  assert.equal(refused.status, 1);
  assert.match(refused.stdout, /does not match its manifest:\n {4}- hooks\/deliver\/bash-guard\.sh: differs from the manifest/);
  assert.equal(existsSync(join(badData, 'marketplace')), false);
  assert.equal(existsSync(join(badData, 'config.json')), false);
  assert.notEqual(spawnSync('docker', ['container', 'inspect', `${pg.container}-bad`], { stdio: 'ignore' }).status, 0, 'no container was started');

  // A machine without Docker or claude: everything missing is listed, nothing is changed.
  const bare = spawnSync(process.execPath, [join(bad, 'package', 'bin', 'company-factory.mjs'), 'install', '--data', join(base, 'bare-data')],
    { env: { ...env, PATH: `${dirname(process.execPath)}:/usr/bin:/bin` }, encoding: 'utf8' });
  assert.equal(bare.status, 1);
  assert.match(bare.stdout, /missing on this machine:/);
  for (const t of ['Docker', 'claude CLI']) assert.ok(bare.stdout.includes(t), t);
  assert.match(bare.stdout, /nothing was changed/);
  assert.equal(existsSync(join(base, 'bare-data', 'marketplace')), false);
});

// The GitHub route (D-045): a release commit on `release` + tag, fetched by npx through git, exactly as
// `npx github:cantasci/company-factory#v0.1.0` does — here from a throw-away bare repository instead of GitHub.
test('release: the tagged release commit holds only the package, is idempotent, and npx installs it through git', { skip: !process.env.CF_NPX_TESTS ? 'CF_NPX_TESTS not set: scripts/test-full.sh runs these alone, after the other tests' : !existsSync(SPIKE_CACHE) ? 'the spike npm cache is missing' : false }, () => {
  if (!existsSync(CACHE)) { mkdirSync(dirname(CACHE), { recursive: true }); execFileSync('/bin/cp', ['-cR', SPIKE_CACHE, CACHE]); }
  const base = tempDir('cf-rel-');
  const bare = join(base, 'origin.git'), home = join(base, 'home');
  mkdirSync(home);
  execFileSync('/usr/bin/git', ['init', '-q', '--bare', '-b', 'main', bare]);
  const who = { GIT_AUTHOR_NAME: 'release-test', GIT_AUTHOR_EMAIL: 'release-test@example.invalid', GIT_COMMITTER_NAME: 'release-test', GIT_COMMITTER_EMAIL: 'release-test@example.invalid' };
  const release = () => JSON.parse(execFileSync(process.execPath, ['--no-warnings', join(ROOT, 'scripts/release.ts'), '--into', bare, '--allow-dirty'], { cwd: ROOT, env: { ...process.env, ...who }, encoding: 'utf8' }).trim().split('\n').at(-1)!);
  // like GitHub: the default branch (main, the source) has commits; npm resolves refs against HEAD
  const empty = execFileSync('/usr/bin/git', ['--git-dir', bare, 'hash-object', '-t', 'tree', '-w', '--stdin'], { input: '', encoding: 'utf8' }).trim();
  const mainCommit = execFileSync('/usr/bin/git', ['--git-dir', bare, 'commit-tree', empty, '-m', 'source'], { env: { ...process.env, ...who }, encoding: 'utf8' }).trim();
  execFileSync('/usr/bin/git', ['--git-dir', bare, 'update-ref', 'refs/heads/main', mainCommit]);
  const first = release();
  assert.equal(first.tag, `v${VERSION}`);
  const g = (...a: string[]) => execFileSync('/usr/bin/git', ['--git-dir', bare, ...a], { encoding: 'utf8' }).trim();
  assert.equal(g('rev-parse', `refs/tags/v${VERSION}`), first.release);
  assert.equal(g('rev-parse', 'refs/heads/release'), first.release);
  assert.deepEqual(g('ls-tree', '--name-only', 'release').split('\n').sort(), ['LICENSE', 'README.md', 'bin', 'package.json', 'plugin']);
  assert.match(g('log', '-1', '--format=%B', 'release'), new RegExp(`Install: npx github:cantasci/company-factory#v${V} install`));
  assert.deepEqual(release(), { release: first.release, tag: `v${VERSION}`, unchanged: true }, 'the same content makes no second commit');

  const env = { ...process.env, HOME: home, npm_config_cache: CACHE, npm_config_update_notifier: 'false', npm_config_audit: 'false', npm_config_fund: 'false' };
  const npx = (...a: string[]) => spawnSync('npx', ['--yes', `--package=git+file://${bare}#v${VERSION}`, '--', 'company-factory', ...a], { env, encoding: 'utf8', timeout: 5 * 60_000 });
  const v = npx('--version');
  assert.equal(v.status, 0, v.stdout + v.stderr);
  assert.equal(v.stdout.trim(), VERSION);
  const verify = npx('verify');
  assert.equal(verify.status, 0, verify.stdout + verify.stderr);
  assert.match(verify.stdout, new RegExp(`^✓ company-factory ${V}: \\d+ plugin files match the manifest$`, 'm'));
});
