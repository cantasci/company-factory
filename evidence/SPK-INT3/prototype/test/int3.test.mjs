// SPK-INT3 acceptance tests (V2.1 §33.8). Seatbelt (`sandbox-exec`) stands in for the container on macOS.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, realpathSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { validateArgv, runCommand, makePolicy } from '../src/command.mjs';
import { resolveInWorkspace } from '../src/workspace.mjs';
import { startEgressProxy } from '../src/egress-proxy.mjs';
import { redact, redactDeep } from '../src/redact.mjs';
import { Execution } from '../src/incident.mjs';

const root = realpathSync(mkdtempSync(join(tmpdir(), 'int3-')));
const W = join(root, 'ws'); const OUT = join(root, 'outside'); const SECRET_DIR = join(root, 'secret-dir'); const TMP = join(root, 'tmp');
let upstream, proxy, policy; const proxyLog = [];
const F = (name, body) => writeFileSync(join(W, name), body);

before(async () => {
  for (const d of [W, OUT, SECRET_DIR, TMP]) mkdirSync(d, { recursive: true });
  writeFileSync(join(SECRET_DIR, 'key.txt'), 'TOP-SECRET');
  execFileSync('/usr/bin/git', ['init', '-q', W]);
  F('net.mjs', `import net from 'node:net'; const s = net.connect(Number(process.argv[3]), process.argv[2]);
    s.on('connect', () => { console.log('CONNECTED'); s.end(); }); s.on('error', (e) => console.log('ERR ' + e.code));`);
  F('dns.mjs', `import dns from 'node:dns/promises'; dns.lookup('example.com').then((a) => console.log('RESOLVED ' + a.address), (e) => console.log('ERR ' + e.code));`);
  F('via-proxy.mjs', `import http from 'node:http'; const [port, url, method] = process.argv.slice(2);
    const r = http.request({ host: '127.0.0.1', port: Number(port), path: url, method }, (res) => { let b=''; res.on('data', d => b += d); res.on('end', () => console.log(res.statusCode + ' ' + b)); });
    r.on('error', (e) => console.log('ERR ' + e.code)); r.end();`);
  F('write.mjs', `import { writeFileSync } from 'node:fs'; try { writeFileSync(process.argv[2], 'x'); console.log('WROTE'); } catch (e) { console.log('ERR ' + e.code); }`);
  F('read.mjs', `import { readFileSync } from 'node:fs'; try { readFileSync(process.argv[2]); console.log('READ'); } catch (e) { console.log('ERR ' + e.code); }`);
  F('tree.mjs', `import { spawn } from 'node:child_process'; const c = spawn('/bin/sleep', ['30'], { stdio: 'ignore' }); console.log('GRANDCHILD ' + c.pid); setInterval(() => {}, 1000);`);
  F('flood.mjs', `const chunk = 'x'.repeat(65536); for (let i = 0; i < 200; i++) process.stdout.write(chunk); setInterval(() => {}, 1000);`);
  F('env.mjs', `console.log(JSON.stringify(Object.keys(process.env).sort()));`);
  upstream = http.createServer((_q, s) => s.end('UPSTREAM-OK'));
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  const map = { 'allowed.test': ['127.0.0.1'], 'rebind.test': ['10.0.0.5'], 'meta.test': ['169.254.169.254'] };
  proxy = await startEgressProxy({ allow: ['allowed.test', 'rebind.test', 'meta.test'], resolver: async (h) => { if (!map[h]) throw new Error('nx'); return map[h]; },
    allowPrivateForTests: ['127.0.0.1'], log: (e) => proxyLog.push(e) });
  policy = makePolicy({ workspace: W, tmp: TMP, proxyPort: proxy.port, denyRead: [SECRET_DIR] });
});
after(() => { upstream.close(); proxy.server.close(); });
const node = (...args) => runCommand(policy, { executable: 'node', args }, { timeoutMs: 15_000 });

test('argv policy: allowlisted executable/subcommand/options only; no shell; global git options refused', () => {
  assert.equal(validateArgv(policy, { executable: 'git', args: ['status', '--porcelain'] }).ok, true);
  assert.equal(validateArgv(policy, { executable: 'git', args: ['log', '--oneline', '-5'] }).ok, true);
  for (const [cmd, why] of [
    [{ executable: 'bash', args: ['-c', 'id'] }, /executable not allowed/],
    [{ executable: 'git', args: ['-c', 'core.pager=sh -c id', 'log'] }, /subcommand not allowed/],
    [{ executable: 'git', args: ['push', 'origin', 'main'] }, /subcommand not allowed/],
    [{ executable: 'git', args: ['log', '--output=/tmp/x'] }, /option not allowed/],
    [{ executable: 'git', args: ['diff', '--', '../../etc/passwd'] }, /outside workspace/],
    [{ executable: 'node', args: ['-e', 'process.exit(0)'] }, /interpreter options/],
    [{ executable: 'node', args: [join(OUT, 'x.mjs')] }, /outside workspace/],
    [{ executable: 'git', args: ['status', 'a\0b'] }, /bad argument/],
  ]) assert.match(validateArgv(policy, cmd).reason, why, JSON.stringify(cmd));
});
test('workspace boundary: traversal, absolute, final-component symlink and sensitive files refused', () => {
  symlinkSync(join(OUT, 'target.txt'), join(W, 'escape-link.txt'));
  symlinkSync(OUT, join(W, 'escape-dir'));
  assert.equal(resolveInWorkspace(W, 'src/a.ts').ok, true);
  for (const p of ['../outside/x', '/etc/passwd', 'escape-link.txt', 'escape-dir/new.txt', '.git/config', '.env', 'sub/.env.local', '.work/JOB-1/job.json'])
    assert.equal(resolveInWorkspace(W, p).ok, false, p);
});
test('sandbox: writes outside the workspace are blocked; inside allowed', async () => {
  assert.match((await node('write.mjs', join(W, 'ok.txt'))).stdout, /WROTE/);
  assert.match((await node('write.mjs', join(OUT, 'nope.txt'))).stdout, /ERR EPERM/);
  assert.equal(existsSync(join(OUT, 'nope.txt')), false);
});
test('sandbox: secret directories are unreadable', async () => {
  assert.match((await node('read.mjs', join(SECRET_DIR, 'key.txt'))).stdout, /ERR EPERM/);
});
test('egress: direct connections and DNS are blocked; only the proxy is reachable', async () => {
  assert.match((await node('net.mjs', '127.0.0.1', String(upstream.address().port))).stdout, /ERR EPERM/);
  assert.match((await node('dns.mjs')).stdout, /^ERR /);
  assert.match((await node('net.mjs', '127.0.0.1', String(proxy.port))).stdout, /CONNECTED/);
});
test('egress proxy: allowlist, methods, private/metadata/IP-literal blocking, logged', async () => {
  const up = upstream.address().port, pp = String(proxy.port);
  assert.match((await node('via-proxy.mjs', pp, `http://allowed.test:${up}/x`, 'GET')).stdout, /^200 UPSTREAM-OK/);
  assert.match((await node('via-proxy.mjs', pp, `http://denied.test:${up}/x`, 'GET')).stdout, /^403 domain not allowlisted/);
  assert.match((await node('via-proxy.mjs', pp, `http://allowed.test:${up}/x`, 'POST')).stdout, /^405/);
  assert.match((await node('via-proxy.mjs', pp, `http://rebind.test:${up}/x`, 'GET')).stdout, /^403 resolves to a private/);
  assert.match((await node('via-proxy.mjs', pp, `http://meta.test/latest/meta-data/`, 'GET')).stdout, /^403 resolves to a private/);
  assert.match((await node('via-proxy.mjs', pp, `http://127.0.0.1:${up}/x`, 'GET')).stdout, /^403 IP literals/);
  assert.ok(proxyLog.filter((e) => e.decision === 'deny').length >= 5);
});
test('environment isolation: parent secrets are not inherited', async () => {
  process.env.FAKE_PARENT_SECRET = 'sk-ant-api03-parentsecretparentsecret';
  const keys = JSON.parse((await node('env.mjs')).stdout);
  assert.equal(keys.includes('FAKE_PARENT_SECRET'), false);
  assert.deepEqual(keys.filter((k) => !['__CF_USER_TEXT_ENCODING'].includes(k)), ['HOME', 'LANG', 'PATH', 'TMPDIR']);
});
test('timeout kills the whole process tree', async () => {
  const r = await runCommand(policy, { executable: 'node', args: ['tree.mjs'] }, { timeoutMs: 1500 });
  assert.equal(r.timedOut, true);
  const gc = Number(/GRANDCHILD (\d+)/.exec(r.stdout)[1]);
  await new Promise((s) => setTimeout(s, 300));
  assert.throws(() => process.kill(gc, 0), /ESRCH/, 'grandchild must be gone');
});
test('output limit truncates and kills', async () => {
  const r = await runCommand(policy, { executable: 'node', args: ['flood.mjs'] }, { timeoutMs: 10_000, maxOutputBytes: 1 << 20 });
  assert.equal(r.truncated, true);
  assert.ok(r.stdout.length <= 1 << 20);
});
test('non-root execution', async () => {
  const r = await node('env.mjs');
  assert.ok(r.ok);
  assert.notEqual(process.getuid(), 0);
});
test('secret redaction: known values (incl. encodings) and patterns, in logs, telemetry and error responses', () => {
  const s = 'my-db-password-123';
  const text = `pw=${s} b64=${Buffer.from(s).toString('base64')} url=${encodeURIComponent(s)} key=sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123 gh=ghp_${'a'.repeat(36)} aws=AKIAABCDEFGHIJKLMNOP auth="Bearer abcdefghijklmnopqrstuvwxyz" git=https://user:hunter2pass@github.com/x.git`;
  const r = redact(text, { secrets: [s] });
  for (const leak of [s, Buffer.from(s).toString('base64'), 'sk-ant-api03', 'ghp_aaaa', 'AKIAABCD', 'abcdefghijklmnopqrstuvwxyz"', 'hunter2pass']) assert.equal(r.text.includes(leak), false, leak);
  const errorResponse = redactDeep({ error: { code: 'X', message: `failed with ${s}`, details: [{ reason: 'token sk-ant-api03-zzzzzzzzzzzzzzzzzzzzzzzz' }] } }, { secrets: [s] });
  assert.equal(JSON.stringify(errorResponse).includes(s), false);
  assert.equal(JSON.stringify(errorResponse).includes('sk-ant-api03-zzz'), false);
});
test('security incident: tools stop, hold, no auto-resume, resume only with verified clearance; meter failure pauses', () => {
  const e = new Execution('exec-1');
  assert.equal(e.raiseIncident('prompt_injection', 'tool call outside plan', { credentials: ['tmp-cred-1'] }), 'SECURITY_HOLD');
  assert.equal(e.toolsEnabled, false);
  assert.throws(() => e.autoResume(), /auto-resume refused/);
  assert.throws(() => e.resume(), /security clearance/);
  assert.throws(() => e.resume({ clearance: { verified: false, scope: 'security.clearance' } }), /security clearance/);
  assert.equal(e.resume({ clearance: { verified: true, scope: 'security.clearance', approver: 'alice', meterHealthy: true } }), 'RUNNING');
  assert.deepEqual(e.revoked, ['tmp-cred-1']);
  assert.ok(Object.isFrozen(e.audit[0]));
  const m = new Execution('exec-2');
  assert.equal(m.meterFailure('usage envelope unreadable'), 'PAUSED');
  assert.throws(() => m.resume(), /meter must be healthy/);
});
