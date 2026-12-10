// Egress proxy (V2.1 §33.3) without a sandbox: decisions, address classification, header hygiene, tunnelling, robustness.
// The sandboxed path (only the proxy is reachable) is in sandbox.test.ts (Seatbelt) and container.test.ts (Docker).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { isBlockedAddress, startEgressProxy, type EgressDecision, type EgressProxy } from '../../src/security/egress.ts';

let upstream: http.Server, echo: net.Server, proxy: EgressProxy, upPort: number, echoPort: number;
const decisions: EgressDecision[] = [];
let lastHeaders: http.IncomingHttpHeaders = {};
const map: Record<string, string[]> = { 'allowed.test': ['127.0.0.1'], 'rebind.test': ['10.0.0.5'], 'meta.test': ['169.254.169.254'], 'mapped.test': ['::ffff:7f00:1'],
  'mixed.test': ['93.184.216.34', '10.1.2.3'], 'v6local.test': ['::1'] };

function viaProxy(target: string, method = 'GET', headers: Record<string, string> = {}): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port: proxy.port, path: target, method, headers }, (res) => {
      let b = ''; res.on('data', (d) => { b += d; }); res.on('end', () => resolve({ status: res.statusCode!, body: b }));
    });
    r.on('error', reject); r.end();
  });
}
function connect(authority: string, firstBytes = ''): Promise<string> {
  return new Promise((resolve) => {
    const s = net.connect(proxy.port, '127.0.0.1', () => s.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n\r\n${firstBytes}`));
    let b = ''; s.on('data', (d) => { b += d; if (b.includes('ECHO:') || b.includes('403')) { s.end(); } });
    s.on('close', () => resolve(b)); s.on('error', () => resolve(b));
    setTimeout(() => s.destroy(), 2000);
  });
}

before(async () => {
  upstream = http.createServer((q, s) => { lastHeaders = q.headers; s.setHeader('Connection', 'close'); s.end('UPSTREAM-OK'); });
  await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', r));
  upPort = (upstream.address() as net.AddressInfo).port;
  echo = net.createServer((c) => c.once('data', (d) => c.end('ECHO:' + d.toString())));
  await new Promise<void>((r) => echo.listen(0, '127.0.0.1', r));
  echoPort = (echo.address() as net.AddressInfo).port;
  proxy = await startEgressProxy({
    allow: ['allowed.test', 'rebind.test', 'meta.test', 'mapped.test', 'mixed.test', 'v6local.test'],
    httpPorts: [upPort], connectPorts: [echoPort],
    resolver: async (h) => { const a = map[h]; if (!a) throw new Error('nx'); return a; },
    exemptAddresses: ['127.0.0.1'], log: (d) => decisions.push(d),
  });
});
after(async () => { await proxy.close(); upstream.close(); echo.close(); });

test('address classification: IANA special ranges blocked, IPv6 only inside global unicast; promotion finding 4 vectors', () => {
  for (const ip of ['127.0.0.1', '10.0.0.5', '172.16.0.1', '172.31.255.255', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '198.18.0.1', '224.0.0.1',
    '255.255.255.255', '192.0.2.1', '::', '::1', '0:0:0:0:0:0:0:1', 'fe80::1', 'fc00::1', 'fd00:ec2::254', 'ff02::1', '::ffff:127.0.0.1', '::ffff:7f00:1',
    '::ffff:172.16.0.1', '::ffff:100.64.0.1', '64:ff9b::a00:1', '2001:db8::1', '2002:a00:1::1', '2001:0:a00:1::1', '[::1]', 'localhost', ''])
    assert.equal(isBlockedAddress(ip), true, ip);
  for (const ip of ['93.184.216.34', '1.1.1.1', '8.8.8.8', '172.32.0.1', '2606:4700:4700::1111', '2a00:1450:4001:80b::200e']) assert.equal(isBlockedAddress(ip), false, ip);
});

test('HTTP: allowlisted GET passes; domain, method, scheme, port, IP literal, rebind, metadata, mapped IPv6, mixed answers refused', async () => {
  assert.deepEqual(await viaProxy(`http://allowed.test:${upPort}/x`), { status: 200, body: 'UPSTREAM-OK' });
  assert.equal((await viaProxy(`http://allowed.test:${upPort}/x`, 'HEAD')).status, 200);
  const refused: [string, string, number, RegExp][] = [
    [`http://denied.test:${upPort}/x`, 'GET', 403, /domain not allowlisted/],
    [`http://sub.allowed.test:${upPort}/x`, 'GET', 403, /domain not allowlisted/],
    [`http://allowed.test:${upPort}/x`, 'POST', 405, /method/],
    [`ftp://allowed.test:${upPort}/x`, 'GET', 400, /only http/],
    [`http://allowed.test:1/x`, 'GET', 403, /port not allowed/],
    [`http://127.0.0.1:${upPort}/x`, 'GET', 403, /IP literals/],
    [`http://[::1]:${upPort}/x`, 'GET', 403, /IP literals/],
    [`http://rebind.test:${upPort}/x`, 'GET', 403, /private/],
    [`http://meta.test:${upPort}/latest/meta-data/`, 'GET', 403, /private/],
    [`http://mapped.test:${upPort}/x`, 'GET', 403, /private/],
    [`http://mixed.test:${upPort}/x`, 'GET', 403, /private/],
    [`http://v6local.test:${upPort}/x`, 'GET', 403, /private/],
    ['/relative', 'GET', 400, /absolute-form/],
  ];
  for (const [url, method, status, body] of refused) {
    const r = await viaProxy(url, method);
    assert.equal(r.status, status, `${method} ${url}`);
    if (method !== 'HEAD') assert.match(r.body, body, `${method} ${url}`);
  }
});

test('promotion finding 5: Proxy-* and hop-by-hop headers are not forwarded; queries are not logged', async () => {
  decisions.length = 0;
  await viaProxy(`http://allowed.test:${upPort}/p?token=abc123`, 'GET', { 'Proxy-Authorization': 'Basic c2VjcmV0', 'X-Keep': '1', Connection: 'X-Drop', 'X-Drop': '1', 'Keep-Alive': 'timeout=5' });
  assert.equal(lastHeaders['proxy-authorization'], undefined);
  assert.equal(lastHeaders['x-drop'], undefined, 'a header named in Connection is hop-by-hop');
  assert.equal(lastHeaders['keep-alive'], undefined);
  assert.equal(lastHeaders['x-keep'], '1');
  assert.equal(lastHeaders.host, `allowed.test:${upPort}`);
  assert.equal(JSON.stringify(decisions).includes('abc123'), false);
  assert.deepEqual(decisions.map((d) => [d.decision, d.path]), [['allow', '/p']]);
});

test('CONNECT: allowed host and port tunnel, including bytes sent with the request (promotion finding 6); others refused', async () => {
  assert.match(await connect(`allowed.test:${echoPort}`, 'HELLO'), /200 Connection Established[\s\S]*ECHO:HELLO/);
  assert.match(await connect(`allowed.test:${upPort}`), /403/, 'port not in connectPorts');
  assert.match(await connect(`denied.test:${echoPort}`), /403/);
  assert.match(await connect(`127.0.0.1:${echoPort}`), /403/);
  assert.match(await connect(`rebind.test:${echoPort}`), /403/);
  assert.match(await connect('allowed.test'), /403/, 'no port');
});

test('promotion finding 7: a client that resets during the check neither crashes the proxy (the prototype exited with ECONNRESET) nor opens an upstream connection', async () => {
  let upstreamHits = 0;
  const target = net.createServer((c) => { upstreamHits++; c.destroy(); });
  await new Promise<void>((r) => target.listen(0, '127.0.0.1', r));
  const tPort = (target.address() as net.AddressInfo).port;
  const slow = await startEgressProxy({ allow: ['slow.test'], connectPorts: [tPort], exemptAddresses: ['127.0.0.1'],
    resolver: () => new Promise((r) => setTimeout(() => r(['127.0.0.1']), 200)) });
  try {
    await new Promise<void>((resolve) => {
      const s = net.connect(slow.port, '127.0.0.1', () => { s.write(`CONNECT slow.test:${tPort} HTTP/1.1\r\nHost: slow.test:${tPort}\r\n\r\n`); setTimeout(() => s.resetAndDestroy(), 30); });
      s.on('error', () => {}); s.on('close', () => resolve());
    });
    await new Promise((r) => setTimeout(r, 400));
    const s2 = net.connect(slow.port, '127.0.0.1');
    await new Promise<void>((resolve, reject) => { s2.on('connect', () => { s2.end(); resolve(); }); s2.on('error', reject); });
    assert.equal(upstreamHits, 0, 'no upstream connection for a client that already left');
  } finally { await slow.close(); target.close(); }
});

test('allowlist entries are validated (promotion finding 8): wildcards, bare TLD suffixes, empty and dot are refused', async () => {
  for (const bad of ['', '.', '.com', '*.example.com', 'exa mple.com', 'example.com.', 'EXAMPLE.com', 'http://example.com'])
    await assert.rejects(() => startEgressProxy({ allow: [bad] }), /invalid allowlist entry/, JSON.stringify(bad));
  const ok = await startEgressProxy({ allow: ['registry.npmjs.org', '.githubusercontent.com'] });
  await ok.close();
});

test('review R5: an upstream reply with an invalid status line does not crash the proxy (502 instead)', async () => {
  const bad = net.createServer((c) => c.once('data', () => c.end('HTTP/1.1 099 x\r\nContent-Length: 0\r\n\r\n')));
  await new Promise<void>((r) => bad.listen(0, '127.0.0.1', r));
  const bPort = (bad.address() as net.AddressInfo).port;
  const p = await startEgressProxy({ allow: ['bad.test'], httpPorts: [bPort], exemptAddresses: ['127.0.0.1'], resolver: async () => ['127.0.0.1'] });
  try {
    const status = await new Promise<number>((resolve, reject) => {
      const r = http.request({ host: '127.0.0.1', port: p.port, path: `http://bad.test:${bPort}/`, agent: false }, (res) => { res.resume(); resolve(res.statusCode!); });
      r.on('error', reject); r.end();
    });
    assert.equal(status, 502);
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(p.server.listening, true, 'proxy still serving');
  } finally { await p.close(); bad.close(); }
});

test('review R6: tunnels end with their upstream, on close(), and when idle; connections are capped', async () => {
  const sockets: net.Socket[] = [];
  const hold = net.createServer((c) => { sockets.push(c); c.on('error', () => {}); });   // accepts and keeps the connection open
  await new Promise<void>((r) => hold.listen(0, '127.0.0.1', r));
  const hPort = (hold.address() as net.AddressInfo).port;
  const p = await startEgressProxy({ allow: ['hold.test'], connectPorts: [hPort], exemptAddresses: ['127.0.0.1'], resolver: async () => ['127.0.0.1'], tunnelIdleMs: 600, maxConnections: 3 });
  const open = () => new Promise<{ s: net.Socket; closed: Promise<void> }>((resolve) => {
    const s = net.connect(p.port, '127.0.0.1', () => s.write(`CONNECT hold.test:${hPort} HTTP/1.1\r\n\r\n`));
    const closed = new Promise<void>((r) => s.on('close', () => r()));
    s.on('error', () => {});
    s.once('data', () => resolve({ s, closed }));
  });
  const within = (pr: Promise<void>, ms: number) => Promise.race([pr.then(() => true), new Promise<boolean>((r) => setTimeout(() => r(false), ms))]);
  try {
    const a = await open();
    await new Promise((r) => setTimeout(r, 50));
    sockets.at(-1)!.destroy();                                   // the upstream goes away without a FIN
    assert.equal(await within(a.closed, 1000), true, 'client tunnel closed when the upstream was destroyed');
    const b = await open();
    assert.equal(await within(b.closed, 2000), true, 'idle tunnel closed by the idle timeout');
    const c = await open();
    c.s.write('keep');                                           // activity resets the idle timer, then close() must end it
    const closing = p.close();
    assert.equal(await within(c.closed, 1000), true, 'close() ends established tunnels');
    assert.equal(await within(closing, 1000), true, 'close() resolves');
  } finally { await p.close().catch(() => {}); hold.close(); for (const s of sockets) s.destroy(); }
  const capped = await startEgressProxy({ allow: ['x.test'], maxConnections: 1 });
  try {
    const first = net.connect(capped.port, '127.0.0.1');
    await new Promise((r) => first.on('connect', r));
    const second = net.connect(capped.port, '127.0.0.1');
    second.on('error', () => {});
    assert.equal(await within(new Promise<void>((r) => second.on('close', () => r())), 1000), true, 'connections above the cap are dropped');
    first.destroy();
  } finally { await capped.close(); }
});
