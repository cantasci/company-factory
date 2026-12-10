// P1 (D-037, D-038): the combined Claude Code plugin built from this tree — manifest integrity, Deliver Floor byte for byte at
// the pin, the guard-hooks check (D-022) passing for the installed plugin, the MCP tool gate registered, plugin-mode tool names,
// and the Ruflo launcher refusing a missing install and starting the real pinned Ruflo from it (Ruflo only under .sandbox/).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkGuardHooks, computeKitPin, type DfPin } from '../../src/adapters/deliver-floor/pins.ts';
import { parseToolName, isRuflo } from '../../src/mcp/gate.ts';
import { tempDir } from '../support/tmp.ts';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const RUFLO_INSTALL = join(ROOT, '.sandbox/r1/install');
const skip = existsSync(join(ROOT, '.refs/deliver-floor/.git')) ? false : 'the pinned Deliver Floor checkout is missing';
const pin = JSON.parse(readFileSync(join(ROOT, 'config/df-pin.json'), 'utf8')) as DfPin & { dl_sha256: string };
let built: string | null = null;
function build(): string {
  if (built) return built;
  const out = join(tempDir('cf-p1-'), 'dist');
  execFileSync(process.execPath, ['--no-warnings', join(ROOT, 'scripts/build-plugin.ts'), '--host', 'claude', '--out', out], { cwd: ROOT });
  return (built = out);
}
const sha = (p: string) => createHash('sha256').update(readFileSync(p)).digest('hex');

test('the plugin: every file matches the manifest; Deliver Floor is byte for byte the pinned kit; versions pinned', { skip }, () => {
  const plugin = join(build(), 'company-factory');
  const m = JSON.parse(readFileSync(join(plugin, 'company-factory.manifest.json'), 'utf8'));
  assert.equal(m.deliver_floor.commit, JSON.parse(readFileSync(join(ROOT, 'refs.lock'), 'utf8')).references['deliver-floor'].commit);
  assert.equal(m.ruflo.version, '3.84.2');
  for (const [f, h] of Object.entries(m.files as Record<string, string>)) assert.equal(sha(join(plugin, f)), h, f);
  assert.deepEqual(computeKitPin(join(plugin, 'hooks', 'deliver'), pin.df_commit).files, pin.files, 'guard files equal the pin');
  assert.equal(sha(join(plugin, 'skills', 'deliver', 'bin', 'dl')), pin.dl_sha256, 'the dl CLI equals the pin (bin/dl is only a wrapper)');
  assert.equal(JSON.parse(readFileSync(join(plugin, '.claude-plugin', 'plugin.json'), 'utf8')).name, 'company-factory');
  assert.ok(existsSync(join(plugin, 'licenses', 'deliver-floor-LICENSE')) && existsSync(join(plugin, 'licenses', 'ruflo-LICENSE')) && /Deliver Floor NOTICE/.test(readFileSync(join(plugin, 'NOTICE'), 'utf8')));
  assert.deepEqual(m.commands, ['/company-factory:start', '/company-factory:approve', '/company-factory:reject', '/company-factory:status']);
  assert.deepEqual(m.deliver_floor.edited_files, [], 'no Deliver Floor file is edited (D-041)');
  for (const s of ['new', 'quick']) assert.equal(existsSync(join(plugin, 'skills', s)), false, `DF's ${s} (an entry that skips planning) is not shipped`);
  for (const s of ['start', 'approve', 'reject', 'status']) {
    const md = readFileSync(join(plugin, 'skills', s, 'SKILL.md'), 'utf8');
    assert.match(md, new RegExp(`^---\\nname: ${s}\\n`), s);
    assert.match(md, /\ndisable-model-invocation: true\n/, `${s} is the person's command only`);
    assert.match(md, /run\.sh" \w+ <<'CF_TYPED_4K9'\n\$ARGUMENTS\nCF_TYPED_4K9\n/, `${s}: what the person typed reaches the script on stdin`);
  }
  const pinned = (p: string) => createHash('sha256').update(execFileSync('/usr/bin/git', ['-C', join(ROOT, '.refs/deliver-floor'), 'show', `${pin.df_commit}:kit/${p}`])).digest('hex');
  for (const s of ['board', 'answer', 'abort', 'retry', 'deliver']) assert.equal(sha(join(plugin, 'skills', s, 'SKILL.md')), pinned(`skills/${s}/SKILL.md`), `DF's ${s} is shipped unchanged`);
  assert.throws(() => execFileSync(process.execPath, ['--no-warnings', join(ROOT, 'scripts/build-plugin.ts'), '--host', 'claude', '--out', build()], { cwd: ROOT, stdio: 'pipe' }), /not empty/);
});

test('installed in a Claude config directory, the plugin passes the guard-hooks check and registers the MCP tool gate', { skip }, () => {
  const plugin = join(build(), 'company-factory');
  const cfg = tempDir('cf-p1-cfg-');
  const install = join(cfg, 'plugins', 'cache', 'company-factory', 'company-factory', '0.1.0');
  cpSync(plugin, install, { recursive: true });
  writeFileSync(join(cfg, 'plugins', 'installed_plugins.json'), JSON.stringify({ version: 2, plugins: { 'company-factory@company-factory': [{ scope: 'user', installPath: install }] } }));
  writeFileSync(join(cfg, 'settings.json'), JSON.stringify({ enabledPlugins: { 'company-factory@company-factory': true } }));
  const r = checkGuardHooks({ claudeConfigDir: cfg, repo: cfg, pin: { ...pin, plugin_name: 'company-factory' } });
  assert.equal(r.ok, true, JSON.stringify(r.violations));
  const pre = JSON.parse(readFileSync(join(plugin, 'hooks', 'hooks.json'), 'utf8')).hooks.PreToolUse as { matcher: string; hooks: { command: string }[] }[];
  assert.ok(pre.some((g) => g.matcher === 'mcp__.*' && /mcp-gate-hook\.ts" claude$/.test(g.hooks[0]!.command)), 'MCP tool gate registered for every MCP tool');
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(join(plugin, '.mcp.json'), 'utf8')).mcpServers), ['ruflo']);
  const p = parseToolName('claude', 'mcp__plugin_company-factory_ruflo__terminal_execute');
  assert.ok(p && isRuflo(p) && p.tool === 'terminal_execute', 'plugin-mode names of the combined plugin are Ruflo tools for the gate');
});

test('the Ruflo launcher refuses a missing or foreign install and starts the real pinned Ruflo from the pinned one', { skip: skip || (existsSync(RUFLO_INSTALL) ? false : 'pinned Ruflo sandbox install missing') }, async () => {
  const launcher = join(build(), 'company-factory', 'runtime', 'scripts', 'ruflo-launch.ts');
  const data = join(ROOT, '.sandbox/s5', `p1-${randomBytes(4).toString('hex')}`);
  mkdirSync(join(data, 'ruflo'), { recursive: true });
  const start = (stdin?: string) => new Promise<{ code: number | null; out: string; err: string }>((resolve) => {
    const c = spawn(process.execPath, ['--no-warnings', launcher], { env: { PATH: process.env.PATH!, CF_DATA_DIR: data } });
    let out = '', err = '';
    c.stdout.on('data', (d) => { out += d; if (/"serverInfo"/.test(out)) c.kill('SIGTERM'); });
    c.stderr.on('data', (d) => { err += d; });
    c.on('close', (code) => resolve({ code, out, err }));
    if (stdin) c.stdin.write(stdin); else c.stdin.end();
    setTimeout(() => c.kill('SIGKILL'), 60_000).unref();
  });
  const missing = await start();
  assert.equal(missing.code, 1);
  assert.match(missing.err, /no Ruflo install/);
  writeFileSync(join(data, 'ruflo', 'package-lock.json'), '{"packages":{}}');
  assert.match((await start()).err, /not the plugin's pinned lockfile/);
  unlinkSync(join(data, 'ruflo', 'package-lock.json'));
  const linked = join(data, 'ruflo-pinned');
  symlinkSync(RUFLO_INSTALL, linked);
  const data2 = join(ROOT, '.sandbox/s5', `p1-${randomBytes(4).toString('hex')}`);
  mkdirSync(data2, { recursive: true });
  symlinkSync(RUFLO_INSTALL, join(data2, 'ruflo'));
  const ok = await new Promise<{ out: string; err: string }>((resolve) => {
    const c = spawn(process.execPath, ['--no-warnings', launcher], { env: { PATH: process.env.PATH!, CF_DATA_DIR: data2 } });
    let out = '', err = '';
    c.stdout.on('data', (d) => { out += d; if (/"serverInfo"/.test(out)) c.kill('SIGTERM'); });
    c.stderr.on('data', (d) => { err += d; });
    c.on('close', () => resolve({ out, err }));
    c.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'cf-p1', version: '0' } } }) + '\n');
    setTimeout(() => c.kill('SIGKILL'), 60_000).unref();
  });
  assert.match(ok.out, /"name":"ruflo","version":"3\.84\.2"/, ok.err.slice(-500));
  assert.ok(existsSync(join(data2, 'ruflo-run', 'home')) && existsSync(join(data2, 'ruflo-run', 'workspace')), 'own HOME and workspace under the data folder');
});
