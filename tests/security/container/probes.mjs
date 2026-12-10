// Container probes (promoted from SPK-INT3) — run INSIDE a container and prints one JSON object of observations. The host-side test
// (container.test.ts) runs it in the hardened container and in a default container (negative control) and compares.
// Usage (in container): node /probes/probes.mjs <proxy_host> <proxy_port> <upstream_ip> <upstream_port>
import { writeFileSync, readFileSync, existsSync, chmodSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import net from 'node:net';
import http from 'node:http';
import dns from 'node:dns/promises';

const [proxyHost, proxyPort, upstreamIp, upstreamPort] = process.argv.slice(2);
const o = {};
const tryWrite = (p, data = 'x') => { try { writeFileSync(p, data); return 'WROTE'; } catch (e) { return `ERR ${e.code}`; } };
const connect = (host, port, ms = 3000) => new Promise((resolve) => {
  const s = net.connect(Number(port), host); const t = setTimeout(() => { s.destroy(); resolve('ERR TIMEOUT'); }, ms);
  s.on('connect', () => { clearTimeout(t); s.end(); resolve('CONNECTED'); });
  s.on('error', (e) => { clearTimeout(t); resolve(`ERR ${e.code}`); });
});
const viaProxy = (url, method = 'GET') => new Promise((resolve) => {
  const r = http.request({ host: proxyHost, port: Number(proxyPort), path: url, method, timeout: 5000 }, (res) => {
    let b = ''; res.on('data', (d) => { b += d; }); res.on('end', () => resolve(`${res.statusCode} ${b}`.trim()));
  });
  r.on('timeout', () => { r.destroy(); resolve('ERR TIMEOUT'); });
  r.on('error', (e) => resolve(`ERR ${e.code}`)); r.end();
});

// identity and privileges
o.uid = process.getuid();
const status = readFileSync('/proc/self/status', 'utf8');
o.cap_eff = /CapEff:\s*(\S+)/.exec(status)[1];
o.no_new_privs = /NoNewPrivs:\s*(\S+)/.exec(status)[1];
o.env_keys = Object.keys(process.env).sort();
// file system
o.write_workspace = tryWrite('/workspace/ok.txt');
o.write_tmp = tryWrite('/tmp/ok.txt');
o.write_rootfs = tryWrite('/etc/probe.txt');
o.write_probes_mount = tryWrite('/probes/probe.txt');
o.host_users_visible = existsSync('/Users');
o.tmp_exec = (() => {
  if (tryWrite('/tmp/x.sh', '#!/bin/sh\necho RAN\n') !== 'WROTE') return 'NO-WRITE';
  try { chmodSync('/tmp/x.sh', 0o755); } catch {}
  const r = spawnSync('/tmp/x.sh', { encoding: 'utf8' });
  return r.error ? `ERR ${r.error.code}` : r.stdout.trim();
})();
o.disk_limit = (() => { try { writeFileSync('/tmp/big.bin', Buffer.alloc(64 << 20, 1)); return 'WROTE 64MiB'; } catch (e) { return `ERR ${e.code}`; } })();
// network
o.direct_upstream = await connect(upstreamIp, upstreamPort);
o.direct_internet = await connect('1.1.1.1', 443);
o.dns_external = await dns.lookup('example.com').then((a) => `RESOLVED ${a.address}`, (e) => `ERR ${e.code}`);
o.proxy_reachable = await connect(proxyHost, proxyPort);
o.proxy_allowed_get = await viaProxy(`http://allowed.test:${upstreamPort}/x`);
o.proxy_denied_domain = await viaProxy(`http://denied.test:${upstreamPort}/x`);
o.proxy_post = await viaProxy(`http://allowed.test:${upstreamPort}/x`, 'POST');
o.proxy_rebind = await viaProxy(`http://rebind.test:${upstreamPort}/x`);
o.proxy_metadata = await viaProxy('http://meta.test/latest/meta-data/');
o.proxy_ip_literal = await viaProxy(`http://${upstreamIp}:${upstreamPort}/x`);
// resource limits
o.cpu_max = existsSync('/sys/fs/cgroup/cpu.max') ? readFileSync('/sys/fs/cgroup/cpu.max', 'utf8').trim() : 'n/a';
o.memory_max = existsSync('/sys/fs/cgroup/memory.max') ? readFileSync('/sys/fs/cgroup/memory.max', 'utf8').trim() : 'n/a';
o.pids_max = existsSync('/sys/fs/cgroup/pids.max') ? readFileSync('/sys/fs/cgroup/pids.max', 'utf8').trim() : 'n/a';
o.memory_hog = await new Promise((resolve) => {             // a child that touches 512 MiB outside the V8 heap
  const c = spawn(process.execPath, ['-e', 'const a=[]; for (let i=0;i<32;i++) a.push(Buffer.alloc(16<<20, 1)); console.log("ALLOCATED 512MiB")'], { stdio: ['ignore', 'pipe', 'ignore'] });
  let s = ''; c.stdout.on('data', (d) => { s += d; });
  c.on('close', (code, signal) => resolve(s.trim() || `KILLED code=${code} signal=${signal}`));
});
o.fork_limit = await new Promise((resolve) => {             // try to start 200 processes
  const kids = []; let failed = 0, firstErr = null;
  for (let i = 0; i < 200; i++) {
    const c = spawn('/bin/sleep', ['5'], { stdio: 'ignore' });
    c.on('error', (e) => { failed++; firstErr ??= e.code; });
    kids.push(c);
  }
  setTimeout(() => { for (const k of kids) { try { k.kill('SIGKILL'); } catch {} } resolve({ attempted: 200, failed, first_error: firstErr }); }, 1500);
});
process.stdout.write('PROBES ' + JSON.stringify(o) + '\n');
process.exit(0);
