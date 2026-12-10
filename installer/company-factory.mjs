#!/usr/bin/env node
// company-factory installer (D-044): `npx company-factory install` sets up everything the plugin needs on this machine.
// Plain JavaScript on purpose: npx runs it from node_modules, where Node does not strip TypeScript types.
//
//   npx company-factory install [options]   install or repair; a second run reuses what is already correct
//   npx company-factory doctor  [options]   check an install (the plugin copy Claude Code uses, the database, Ruflo, hooks)
//   npx company-factory verify              check this package's files against the plugin manifest; changes nothing
//   npx company-factory allow <tool>        allow an owner-approved Ruflo tool in the production tool policy (audited)
//   npx company-factory revoke <tool>       take it out again
//
// Options: --data <dir> (default ~/.company-factory) · --claude-config <dir> (default $CLAUDE_CONFIG_DIR or ~/.claude) ·
// --pg-port <port> (default 55432) · --pg-container <name> · --pg-volume <name> · --npm-cache <dir> (default <data>/npm-cache)
// · --prefer-offline · --offline
//
// What install does, in order; a failing step stops the install and says what to do:
//   1 checks the machine (Node >= 22.18, npm, git, jq, bash, Docker running, the claude CLI) and lists everything missing
//   2 verifies every file of the plugin in this package against its manifest (sha256)
//   3 copies the plugin to <data>/marketplace (npx's own folder is temporary) and sets file modes from the manifest
//   4 installs company-factory's runtime dependencies from its lockfile (npm ci, no install scripts)
//   5 installs Ruflo from the plugin's pinned lockfile into <data>/ruflo (npm ci; Ruflo's install scripts run, D-020)
//   6 starts Postgres in Docker (pinned image, 127.0.0.1 only, named volume, password in a 0600 file), writes the planning
//     key (0600) and config.json, applies the migrations
//   7 adds the local marketplace to Claude Code and installs (or updates) the plugin
//   8 runs the doctor on the copy Claude Code uses
// It never allows a Ruflo tool in the production tool policy: that is the person's decision (D-040, D-041).
// Every step is appended to <data>/install-log.jsonl.
import { spawnSync } from 'node:child_process';
import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PKG = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const PKG_MARKET = path.join(PKG, 'plugin');
const NAME = 'company-factory';
const PLUGIN_ID = `${NAME}@${NAME}`;
const PG_IMAGE = 'postgres:17-alpine@sha256:f9cf3e1f0066f0eb0c48707d864f0ac5941e9ff454a072077d97a4d278d07d73';
const MIN_NODE = [22, 18];

// ---------- options ----------
const argv = process.argv.slice(2);
const cmd = argv[0];
const opt = (k, d) => { const i = argv.indexOf(k); return i > 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : d; };
const flag = (k) => argv.includes(k);
const data = path.resolve(opt('--data', process.env.CF_DATA_DIR ?? path.join(os.homedir(), '.company-factory')));
const claudeConfig = path.resolve(opt('--claude-config', process.env.CLAUDE_CONFIG_DIR ?? path.join(os.homedir(), '.claude')));
const pgContainer = opt('--pg-container', `${NAME}-pg`);
const pgVolume = opt('--pg-volume', `${NAME}-pgdata`);
const npmCache = path.resolve(opt('--npm-cache', path.join(data, 'npm-cache')));
const npmNet = flag('--offline') ? ['--offline'] : flag('--prefer-offline') ? ['--prefer-offline'] : [];
const market = path.join(data, 'marketplace');
const marketPlugin = path.join(market, NAME);

// ---------- output and log ----------
class Stop extends Error {}
const say = (s) => process.stdout.write(s + '\n');
function log(step, ok, detail) {
  try { fs.mkdirSync(data, { recursive: true, mode: 0o700 }); fs.appendFileSync(path.join(data, 'install-log.jsonl'), JSON.stringify({ at: new Date().toISOString(), cmd, step, ok, detail }) + '\n'); } catch { /* the log never stops the install */ }
}
function fail(step, what, todo) { log(step, false, what); say(`\n✗ ${what}${todo ? `\n  → ${todo}` : ''}`); throw new Stop(); }
function done(step, what) { log(step, true, what); say(`  ✓ ${what}`); }

/** Run a program without a shell; env adds to (or with null, removes from) this process's environment. */
function run(file, args, o = {}) {
  const env = { ...process.env };
  for (const [k, v] of Object.entries(o.env ?? {})) { if (v === null) delete env[k]; else env[k] = v; }
  const r = spawnSync(file, args, { cwd: o.cwd, env, encoding: 'utf8', input: o.input, maxBuffer: 64 * 1024 * 1024, timeout: o.timeout ?? 30 * 60_000 });
  return { ok: r.status === 0, status: r.status, out: (r.stdout ?? '').trim(), err: (r.stderr ?? '').trim() || (r.error ? r.error.message : '') };
}
const tail = (s, n = 15) => s.split('\n').slice(-n).join('\n');
const sha = (p) => createHash('sha256').update(fs.readFileSync(p)).digest('hex');
const readJson = (p) => JSON.parse(fs.readFileSync(p, 'utf8'));
const claudeEnv = { CLAUDE_CONFIG_DIR: claudeConfig };

// ---------- 1. machine ----------
function checkMachine() {
  say('[1/8] checking this machine');
  const missing = [];
  const [maj, min] = process.versions.node.split('.').map(Number);
  if (maj < MIN_NODE[0] || (maj === MIN_NODE[0] && min < MIN_NODE[1])) missing.push(`Node ${MIN_NODE.join('.')} or newer (this is ${process.versions.node}): company-factory runs TypeScript with Node's type stripping`);
  for (const [bin, args, why] of [
    ['npm', ['--version'], 'npm (installs the runtime and Ruflo from their lockfiles)'],
    ['git', ['--version'], 'git'], ['jq', ['--version'], 'jq (Deliver Floor uses it)'], ['bash', ['--version'], 'bash'],
    ['docker', ['info', '--format', '{{.ServerVersion}}'], 'Docker, running (Postgres runs in a container)'],
    ['claude', ['--version'], 'the claude CLI (Claude Code)'],
  ]) if (!run(bin, args, { timeout: 60_000 }).ok) missing.push(why);
  if (missing.length) fail('machine', `missing on this machine:\n    - ${missing.join('\n    - ')}`, 'install or start these, then run the same command again; nothing was changed');
  done('machine', `Node ${process.versions.node}, npm, git, jq, bash, Docker and claude are available`);
}

// ---------- 2-3. plugin files ----------
/** Files under root that differ from root's manifest (runtime/node_modules is installed, not shipped). */
function manifestProblems(root) {
  const mf = path.join(root, 'company-factory.manifest.json');
  if (!fs.existsSync(mf)) return ['company-factory.manifest.json is missing'];
  const m = readJson(mf), problems = [], seen = new Set();
  const walk = (d) => {
    for (const e of fs.readdirSync(d)) {
      const p = path.join(d, e), rel = path.relative(root, p);
      if (rel === 'company-factory.manifest.json' || rel === path.join('runtime', 'node_modules')) continue;
      const st = fs.lstatSync(p);
      if (st.isSymbolicLink()) { problems.push(`${rel}: is a symlink`); continue; }
      if (st.isDirectory()) { walk(p); continue; }
      seen.add(rel);
      if (!m.files[rel]) problems.push(`${rel}: not in the manifest`);
      else if (sha(p) !== m.files[rel]) problems.push(`${rel}: differs from the manifest`);
    }
  };
  walk(root);
  for (const f of Object.keys(m.files)) if (!seen.has(f)) problems.push(`${f}: missing`);
  return problems;
}

function verifyPackage() {
  say('[2/8] verifying the plugin in this package');
  const problems = manifestProblems(path.join(PKG_MARKET, NAME));
  if (problems.length) fail('package', `the package's plugin does not match its manifest:\n    - ${problems.slice(0, 10).join('\n    - ')}`, 'the package is damaged or was changed: do not install it; download it again');
  const m = readJson(path.join(PKG_MARKET, NAME, 'company-factory.manifest.json'));
  done('package', `company-factory ${m.version}: ${Object.keys(m.files).length} files match the manifest (Deliver Floor ${m.deliver_floor.commit.slice(0, 7)}, Ruflo ${m.ruflo.version})`);
  return m;
}

function setModes(root, m) {
  const exec = new Set(m.executables ?? []);
  for (const f of Object.keys(m.files)) fs.chmodSync(path.join(root, f), exec.has(f) ? 0o755 : 0o644);
}

function copyPlugin(m) {
  say(`[3/8] copying the plugin to ${market}`);
  const current = path.join(marketPlugin, 'company-factory.manifest.json');
  if (fs.existsSync(current) && sha(current) === sha(path.join(PKG_MARKET, NAME, 'company-factory.manifest.json')) && manifestProblems(marketPlugin).length === 0) {
    setModes(marketPlugin, m);
    return done('copy', `already there and unchanged (${market})`);
  }
  const next = `${market}.new-${process.pid}`;
  fs.rmSync(next, { recursive: true, force: true });
  fs.cpSync(PKG_MARKET, next, { recursive: true });
  setModes(path.join(next, NAME), m);
  const problems = manifestProblems(path.join(next, NAME));
  if (problems.length) { fs.rmSync(next, { recursive: true, force: true }); fail('copy', `the copy does not match the manifest: ${problems.slice(0, 5).join('; ')}`, 'check free disk space and run the command again'); }
  if (fs.existsSync(market)) {
    const kept = path.join(data, 'previous', `marketplace-${new Date().toISOString().replace(/[:.]/g, '-')}`);
    fs.mkdirSync(path.dirname(kept), { recursive: true });
    fs.renameSync(market, kept);
    say(`    the earlier copy was kept at ${kept}`);
  }
  fs.renameSync(next, market);
  done('copy', `plugin copied and verified (${market})`);
}

// ---------- 4-5. lockfile installs ----------
function npmCi(dir, extra, env, step) {
  const r = run('npm', ['ci', '--no-audit', '--no-fund', ...npmNet, ...extra], { cwd: dir, env: { npm_config_cache: npmCache, npm_config_update_notifier: 'false', ...env } });
  if (!r.ok) fail(step, `npm ci failed in ${dir}:\n${tail(r.err || r.out)}`, npmNet.includes('--offline') ? 'the offline cache lacks a package: run without --offline' : 'check the network or the npm registry settings, then run the command again');
}

function installRuntime() {
  say('[4/8] installing company-factory\'s runtime dependencies (lockfile, no install scripts)');
  const dir = path.join(marketPlugin, 'runtime');
  npmCi(dir, ['--omit=dev', '--ignore-scripts'], {}, 'runtime');
  const deps = Object.keys(readJson(path.join(dir, 'package.json')).dependencies ?? {});
  const absent = deps.filter((d) => !fs.existsSync(path.join(dir, 'node_modules', d, 'package.json')));
  if (absent.length) fail('runtime', `not installed: ${absent.join(', ')}`, 'run the command again');
  done('runtime', `${deps.join(', ')} installed from runtime/package-lock.json`);
}

function rufloState() {
  const lock = path.join(marketPlugin, 'vendor', 'ruflo', 'package-lock.json'), dir = path.join(data, 'ruflo');
  const pinned = readJson(lock).packages?.['node_modules/ruflo']?.version;
  if (!fs.existsSync(path.join(dir, 'package-lock.json')) || sha(path.join(dir, 'package-lock.json')) !== sha(lock)) return { ok: false, pinned, why: 'not installed from the pinned lockfile' };
  const pkg = path.join(dir, 'node_modules', 'ruflo', 'package.json');
  const version = fs.existsSync(pkg) ? readJson(pkg).version : null;
  if (version !== pinned) return { ok: false, pinned, why: `installed ruflo is ${version}` };
  if (!fs.existsSync(path.join(dir, 'node_modules', '@claude-flow', 'cli', 'bin', 'cli.js'))) return { ok: false, pinned, why: 'the Ruflo CLI is missing' };
  return { ok: true, pinned };
}

function installRuflo() {
  const before = rufloState();
  say(`[5/8] installing Ruflo ${before.pinned} from the pinned lockfile into ${path.join(data, 'ruflo')}`);
  if (before.ok) return done('ruflo', `Ruflo ${before.pinned} already installed from the pinned lockfile`);
  const dir = path.join(data, 'ruflo'), home = path.join(data, 'ruflo-run', 'home');
  fs.mkdirSync(dir, { recursive: true }); fs.mkdirSync(home, { recursive: true });
  for (const f of ['package.json', 'package-lock.json']) fs.copyFileSync(path.join(marketPlugin, 'vendor', 'ruflo', f), path.join(dir, f));
  const userNpmrc = path.join(os.homedir(), '.npmrc');
  // Ruflo's install scripts run with their own HOME (D-006: Ruflo never writes into the person's home); the person's npm
  // settings (registry, proxy) are still read.
  npmCi(dir, [], { HOME: home, ...(fs.existsSync(userNpmrc) ? { npm_config_userconfig: userNpmrc } : {}) }, 'ruflo');
  const after = rufloState();
  if (!after.ok) fail('ruflo', `Ruflo is not installed as pinned: ${after.why}`, 'run the command again');
  done('ruflo', `Ruflo ${after.pinned} installed and verified against the pinned lockfile`);
}

// ---------- 6. database, key, config ----------
function writePrivate(p, content) { fs.writeFileSync(p, content, { mode: 0o600 }); fs.chmodSync(p, 0o600); }

function docker(args, env) { return run('docker', args, { env, timeout: 10 * 60_000 }); }

function setupDatabase() {
  say('[6/8] database (Postgres in Docker), planning key and config');
  fs.mkdirSync(data, { recursive: true, mode: 0o700 });
  const configPath = path.join(data, 'config.json'), pwFile = path.join(data, 'pg.password');
  const config = fs.existsSync(configPath) ? readJson(configPath) : null;
  const port = Number(config?.pg?.port ?? opt('--pg-port', '55432'));
  if (!Number.isInteger(port) || port < 1024 || port > 65535) fail('database', `invalid Postgres port ${port}`, 'use --pg-port <1024-65535>');

  const exists = docker(['container', 'inspect', '--format', '{{.State.Running}} {{.Config.Image}}', pgContainer]);
  const volumeExists = docker(['volume', 'inspect', pgVolume]).ok;
  if (!fs.existsSync(pwFile)) {
    if (exists.ok || volumeExists) fail('database', `the Postgres container ${pgContainer} or volume ${pgVolume} exists, but ${pwFile} does not`, `if they are from an earlier company-factory install that you no longer need, remove them yourself (docker rm -f ${pgContainer}; docker volume rm ${pgVolume}) — this deletes that database — or restore ${pwFile}`);
    writePrivate(pwFile, randomBytes(24).toString('hex') + '\n');
  }
  const password = fs.readFileSync(pwFile, 'utf8').trim();
  if (exists.ok) {
    const [running, image] = exists.out.split(' ');
    if (image !== PG_IMAGE) fail('database', `the container ${pgContainer} runs ${image}, not the pinned ${PG_IMAGE}`, `use another name (--pg-container) or remove that container yourself`);
    if (running !== 'true' && !docker(['start', pgContainer]).ok) fail('database', `could not start the container ${pgContainer}`, `docker logs ${pgContainer}`);
    const bound = docker(['port', pgContainer, '5432/tcp']);
    if (bound.out.split('\n').some((l) => l.trim() !== `127.0.0.1:${port}`))
      fail('database', `the container ${pgContainer} is published on ${bound.out.replace(/\n/g, ', ')}, expected only 127.0.0.1:${port}`, 'remove that container yourself, or use --pg-container');
  } else {
    // The password reaches Docker through the environment (by name only in the arguments), never on the command line.
    const r = docker(['run', '-d', '--name', pgContainer, '--restart', 'unless-stopped', '-e', 'POSTGRES_PASSWORD', '-e', 'POSTGRES_DB=factory',
      '-p', `127.0.0.1:${port}:5432`, '-v', `${pgVolume}:/var/lib/postgresql/data`, PG_IMAGE], { POSTGRES_PASSWORD: password });
    if (!r.ok) fail('database', `could not start Postgres:\n${tail(r.err)}`, `if port ${port} is taken, run again with --pg-port <another port>`);
  }
  let ready = false;
  for (let i = 0; i < 120 && !ready; i++) {
    ready = docker(['exec', pgContainer, 'pg_isready', '-U', 'postgres', '-d', 'factory', '-h', '127.0.0.1']).ok;
    if (!ready) spawnSync('sleep', ['0.5']);
  }
  if (!ready) fail('database', `Postgres in ${pgContainer} did not become ready`, `docker logs ${pgContainer}`);

  const keys = path.join(data, 'keys');
  fs.mkdirSync(keys, { recursive: true, mode: 0o700 });
  const priv = path.join(keys, 'planner.key'), pub = path.join(keys, 'planner.pub');
  if (!config) {
    if (!fs.existsSync(priv)) {
      const k = generateKeyPairSync('ed25519');
      writePrivate(priv, k.privateKey.export({ type: 'pkcs8', format: 'pem' }));
      fs.writeFileSync(pub, k.publicKey.export({ type: 'spki', format: 'pem' }), { mode: 0o644 });
    }
    const now = new Date(), until = new Date(now); until.setFullYear(until.getFullYear() + 1);
    writePrivate(configPath, JSON.stringify({
      pg: { host: '127.0.0.1', port, user: 'postgres', database: 'factory', password_file: pwFile },
      signer: { key_id: `cf-planner-${now.toISOString().slice(0, 10).replace(/-/g, '')}-${randomBytes(2).toString('hex')}`, private_key_file: priv, public_key_file: pub, not_before: now.toISOString(), not_after: until.toISOString() },
      organization_id: 'local', project_id: 'local', policy_version: '2.1', context_version: 'ctx-1',
      mandatory_tests: ['verify_full', 'gate_verify'],
      budget: { max_cost_usd: 5, max_tokens: 2000000, max_requests: 500, max_duration_seconds: 14400 },
    }, null, 2) + '\n');
  }
  const mig = run(process.execPath, ['--no-warnings', path.join(marketPlugin, 'runtime', 'scripts', 'setup.ts'), 'migrate'], { env: { CF_DATA_DIR: data }, timeout: 120_000 });
  if (!mig.ok) fail('database', `the migrations failed:\n${tail(mig.err || mig.out)}`, 'run the command again; if it fails again, keep the output and ask');
  const applied = JSON.parse(mig.out.split('\n').at(-1)).applied;
  done('database', `Postgres ${pgContainer} on 127.0.0.1:${port} (volume ${pgVolume}); ${applied.length ? `migrations applied: ${applied.join(', ')}` : 'migrations already applied'}; ${config ? 'config.json kept' : 'config.json and planning key written'}`);
}

// ---------- 7. Claude Code ----------
function claude(args, step) {
  const r = run('claude', args, { env: claudeEnv, timeout: 5 * 60_000 });
  if (!r.ok) fail(step, `claude ${args.join(' ')} failed:\n${tail(r.err || r.out)}`, 'run the command again; Claude Code may need to be updated');
  return r.out;
}

function installInClaude(m) {
  say(`[7/8] installing the plugin into Claude Code (${claudeConfig})`);
  const markets = JSON.parse(claude(['plugin', 'marketplace', 'list', '--json'], 'claude'));
  const ours = markets.find((x) => x.name === NAME);
  if (ours && path.resolve(ours.path ?? '') !== market)
    fail('claude', `Claude Code already has a marketplace named ${NAME} at ${ours.path ?? ours.installLocation}`, `remove it yourself (claude plugin marketplace remove ${NAME}) and run this again`);
  if (ours) claude(['plugin', 'marketplace', 'update', NAME], 'claude'); else claude(['plugin', 'marketplace', 'add', market], 'claude');
  const plugins = JSON.parse(claude(['plugin', 'list', '--json'], 'claude'));
  const installed = plugins.find((p) => p.id === PLUGIN_ID);
  if (installed) claude(['plugin', 'update', PLUGIN_ID], 'claude'); else claude(['plugin', 'install', PLUGIN_ID, '--scope', 'user'], 'claude');
  const now = JSON.parse(claude(['plugin', 'list', '--json'], 'claude'));
  const p = now.find((x) => x.id === PLUGIN_ID);
  if (!p || !p.enabled) fail('claude', `${PLUGIN_ID} is not installed and enabled after the install`, `claude plugin list; then: claude plugin enable ${PLUGIN_ID}`);
  if (p.version !== m.version) fail('claude', `Claude Code has ${PLUGIN_ID} ${p.version}, this package is ${m.version}`, 'run the command again');
  const df = now.find((x) => /^deliver@/.test(x.id) && x.enabled);
  if (df) say(`    note: ${df.id} is also enabled. Deliver Floor would then be loaded twice (its commands and hooks); company-factory carries its own pinned copy. Disable it if you like: claude plugin disable ${df.id}`);
  done('claude', `${PLUGIN_ID} ${p.version} installed and enabled (${p.installPath})`);
  return p.installPath;
}

// ---------- 8. doctor ----------
function doctor(pluginRoot) {
  const r = run(process.execPath, ['--no-warnings', path.join(pluginRoot, 'runtime', 'scripts', 'setup.ts'), 'doctor', '--claude-config', claudeConfig], { env: { CF_DATA_DIR: data }, timeout: 120_000 });
  const checks = r.out.split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return { check: 'output', ok: false, detail: l }; } });
  for (const c of checks) say(`  ${c.info ? 'ℹ' : c.ok ? '✓' : '✗'} ${c.check}: ${c.detail}`);
  if (!r.ok || checks.length === 0 || checks.some((c) => !c.ok)) fail('doctor', `the install check failed${r.err ? `:\n${tail(r.err)}` : ''}`, 'run npx company-factory install again; if it fails again, keep the output and ask');
  log('doctor', true, checks);
}

function installedPath() {
  const r = run('claude', ['plugin', 'list', '--json'], { env: claudeEnv });
  if (!r.ok) return null;
  return JSON.parse(r.out).find((x) => x.id === PLUGIN_ID)?.installPath ?? null;
}

// ---------- main ----------
const HELP = `usage: npx company-factory install|doctor|verify|allow <tool>|revoke <tool> [--data <dir>] [--claude-config <dir>] [--pg-port <port>] [--pg-container <name>] [--pg-volume <name>] [--npm-cache <dir>] [--prefer-offline|--offline]`;
try {
  if (cmd === 'install') {
    say(`company-factory install → data folder ${data}`);
    checkMachine();
    const m = verifyPackage();
    copyPlugin(m);
    installRuntime();
    installRuflo();
    setupDatabase();
    const where = installInClaude(m);
    say('[8/8] checking the install');
    doctor(where);
    say(`\ncompany-factory ${m.version} is installed. Restart Claude Code, then in the repository the work is for: /company-factory:start <what you want done>`);
  } else if (cmd === 'doctor') {
    const where = installedPath();
    if (!where) fail('doctor', `${PLUGIN_ID} is not installed in ${claudeConfig}`, 'npx company-factory install');
    doctor(where);
  } else if (cmd === 'allow' || cmd === 'revoke') {
    const tool = argv[1] && !argv[1].startsWith('--') ? argv[1] : '';
    if (!tool) fail(cmd, `which tool? npx company-factory ${cmd} <tool>`, 'for example: guidance_recommend');
    const where = installedPath();
    if (!where) fail(cmd, `${PLUGIN_ID} is not installed in ${claudeConfig}`, 'npx company-factory install');
    const by = opt('--by', os.userInfo().username);
    const r = run(process.execPath, ['--no-warnings', path.join(where, 'runtime', 'scripts', 'setup.ts'), cmd, tool, '--by', by], { env: { CF_DATA_DIR: data }, timeout: 60_000 });
    if (!r.ok) fail(cmd, r.err || r.out, 'run npx company-factory doctor');
    const res = JSON.parse(r.out.split('\n').at(-1));
    log(cmd, true, res);
    say(`✓ ${res.tool} ${cmd === 'allow' ? 'allowed' : 'revoked'}${res.changed ? ` (tool policy version ${res.version}, by ${by})` : ' already — nothing changed'}; allowed now: ${res.allowed.length ? res.allowed.join(', ') : 'none'}`);
  } else if (cmd === 'verify') {
    const problems = manifestProblems(path.join(PKG_MARKET, NAME));
    if (problems.length) { say(`✗ the package's plugin does not match its manifest:\n    - ${problems.slice(0, 20).join('\n    - ')}`); process.exitCode = 1; }
    else { const m = readJson(path.join(PKG_MARKET, NAME, 'company-factory.manifest.json')); say(`✓ company-factory ${m.version}: ${Object.keys(m.files).length} plugin files match the manifest`); }
  } else if (cmd === '--version' || cmd === '-v') {
    say(readJson(path.join(PKG, 'package.json')).version);
  } else {
    say(HELP);
    process.exitCode = cmd ? 2 : 0;
  }
} catch (e) {
  if (!(e instanceof Stop)) { log('error', false, String(e?.stack ?? e)); say(`\n✗ unexpected error: ${e?.message ?? e}`); }
  process.exitCode = 1;
}
