// SPK-INT3 — egress allowlist proxy (V2.1 §33.3). The sandbox may connect ONLY to this proxy (Seatbelt rule);
// the proxy enforces the domain allowlist, method limits for plain HTTP, private/metadata IP blocking and
// DNS pinning (it connects to the address it resolved and checked, so a DNS rebind cannot swap it).
import http from 'node:http';
import net from 'node:net';
import dns from 'node:dns/promises';

const PRIVATE = [/^127\./, /^10\./, /^192\.168\./, /^172\.(1[6-9]|2[0-9]|3[01])\./, /^169\.254\./, /^0\./, /^100\.(6[4-9]|[7-9][0-9]|1[01][0-9]|12[0-7])\./,
  /^::1$/, /^fc/i, /^fd/i, /^fe80:/i, /^::ffff:(127|10|192\.168|169\.254)\./i];
export const isPrivate = (ip) => PRIVATE.some((re) => re.test(ip));

export function startEgressProxy({ allow = [], methods = ['GET', 'HEAD'], resolver = async (h) => (await dns.lookup(h, { all: true })).map((a) => a.address),
  allowPrivateForTests = [], log = () => {}, host = '127.0.0.1', port = 0 } = {}) {
  const allowedHost = (h) => allow.some((d) => (d.startsWith('.') ? h.endsWith(d) : h === d));
  async function check(host) {
    if (net.isIP(host)) return { ok: false, reason: 'IP literals are not allowed' };
    if (!allowedHost(host)) return { ok: false, reason: `domain not allowlisted: ${host}` };
    let addrs;
    try { addrs = await resolver(host); } catch { return { ok: false, reason: 'dns failure' }; }
    const bad = addrs.filter((a) => isPrivate(a) && !allowPrivateForTests.includes(a));
    if (!addrs.length || bad.length) return { ok: false, reason: `resolves to a private/metadata address: ${bad.join(',')}` };
    return { ok: true, ip: addrs[0] };
  }
  const server = http.createServer(async (req, res) => {
    let url; try { url = new URL(req.url); } catch { res.writeHead(400).end('absolute-form only'); return; }
    if (!methods.includes(req.method)) { log({ decision: 'deny', reason: 'method', method: req.method, host: url.hostname }); res.writeHead(405).end('method not allowed'); return; }
    const c = await check(url.hostname);
    log({ decision: c.ok ? 'allow' : 'deny', reason: c.reason, method: req.method, host: url.hostname, path: url.pathname });
    if (!c.ok) { res.writeHead(403).end(c.reason); return; }
    const up = http.request({ host: c.ip, port: url.port || 80, path: url.pathname + url.search, method: req.method, headers: { ...req.headers, host: url.host } }, (r) => {
      res.writeHead(r.statusCode, r.headers); r.pipe(res);
    });
    up.on('error', () => res.writeHead(502).end('upstream error'));
    req.pipe(up);
  });
  server.on('connect', async (req, socket) => {             // TLS tunnel: only host + port are visible (no method control)
    const [host, port] = req.url.split(':');
    const c = await check(host);
    const okPort = port === '443';
    log({ decision: c.ok && okPort ? 'allow' : 'deny', reason: c.reason ?? (okPort ? undefined : 'port'), method: 'CONNECT', host });
    if (!c.ok || !okPort) { socket.end('HTTP/1.1 403 Forbidden\r\n\r\n'); return; }
    const up = net.connect(Number(port), c.ip, () => { socket.write('HTTP/1.1 200 Connection Established\r\n\r\n'); up.pipe(socket); socket.pipe(up); });
    up.on('error', () => socket.end());
  });
  return new Promise((resolve) => server.listen(port, host, () => resolve({ server, port: server.address().port })));
}
