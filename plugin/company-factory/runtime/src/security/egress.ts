// Egress allowlist proxy (V2.1 §33.3). Promoted from SPK-INT3 (egress-proxy.mjs; Seatbelt and container runs). The sandbox
// can reach only this proxy (Seatbelt rule / internal Docker network); the proxy enforces the domain allowlist, methods and
// ports, blocks private, special and metadata addresses, and connects to the address it checked (DNS pinning: a rebind
// between check and connect cannot swap it). Every decision is logged.
// Fixes found while promoting (S3 notes): address classification missed IPv4-mapped IPv6 in hex form, '::', NAT64,
// 172.16/12 and 100.64/10 behind '::ffff:', 198.18/15, multicast and broadcast — it is now a BlockList over the IANA special
// ranges, and IPv6 is allowed only inside global unicast 2000::/3; a client socket error crashed the proxy (no listener);
// bytes sent right after CONNECT were dropped; non-http schemes and any port were forwarded; hop-by-hop and Proxy-*
// headers were forwarded; allowlist entries were not validated ('.' or '' would match far too much); a client that left
// during the check still caused an upstream connection, and close() left tunnels open.
// Fixes from the independent review (S3 notes, R5/R6/R11): an upstream reply with an invalid status line (e.g. 099) threw
// inside the response callback and killed the proxy; a destroyed upstream (timeout, RST, close()) did not end the client
// side of a CONNECT tunnel; tunnels had no idle timeout and the proxy no connection cap; pooled upstream sockets collected
// listeners. Every handler now catches its own errors.
// Stated limit: a suffix entry ('.example.org') admits unlimited subdomains, which can carry data out in DNS names;
// prefer exact entries.
import http from 'node:http';
import net from 'node:net';
import dns from 'node:dns/promises';
import type { Duplex } from 'node:stream';

const V4_BLOCKED: readonly [string, number][] = [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
  ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
];
const V6_BLOCKED_INSIDE_GLOBAL: readonly [string, number][] = [['2001::', 32], ['2001:10::', 28], ['2001:20::', 28], ['2001:db8::', 32], ['2002::', 16]];
const v4Blocked = new net.BlockList();
for (const [a, p] of V4_BLOCKED) v4Blocked.addSubnet(a, p, 'ipv4');
const v6Global = new net.BlockList();
v6Global.addSubnet('2000::', 3, 'ipv6');
const v6Blocked = new net.BlockList();
for (const [a, p] of V6_BLOCKED_INSIDE_GLOBAL) v6Blocked.addSubnet(a, p, 'ipv6');

/** True unless ip is a public unicast address. Anything unparsable counts as blocked. */
export function isBlockedAddress(ip: string): boolean {
  const family = net.isIP(ip);
  if (family === 4) return v4Blocked.check(ip, 'ipv4');
  if (family === 6) return !v6Global.check(ip, 'ipv6') || v6Blocked.check(ip, 'ipv6');
  return true;
}

export interface EgressDecision {
  at: string;
  decision: 'allow' | 'deny';
  reason?: string;
  method: string;
  host: string;
  port?: number;
  /** path without the query string (queries can carry tokens) */
  path?: string;
}
export interface EgressOptions {
  /** 'registry.npmjs.org' (exact) or '.example.org' (any subdomain, not the bare domain) */
  allow: readonly string[];
  methods?: readonly string[];
  httpPorts?: readonly number[];
  connectPorts?: readonly number[];
  resolver?: (host: string) => Promise<string[]>;
  /** Test fixtures only: blocked addresses that may still be reached (a local stand-in upstream). */
  exemptAddresses?: readonly string[];
  log?: (d: EgressDecision) => void;
  host?: string;
  port?: number;
  upstreamTimeoutMs?: number;
  /** An established CONNECT tunnel with no traffic for this long is closed (default 5 min). */
  tunnelIdleMs?: number;
  /** Client connections above this number are dropped (default 256). */
  maxConnections?: number;
}
export interface EgressProxy { server: http.Server; port: number; close(): Promise<void> }

const LABEL = '[a-z0-9]([a-z0-9-]*[a-z0-9])?';
const EXACT = new RegExp(`^(${LABEL}\\.)*${LABEL}$`);
const SUFFIX = new RegExp(`^\\.(${LABEL}\\.)+${LABEL}$`); // at least two labels after the dot: '.com' alone is refused
const HOP_BY_HOP = new Set(['connection', 'keep-alive', 'proxy-authorization', 'proxy-authenticate', 'proxy-connection', 'te', 'trailer', 'transfer-encoding', 'upgrade']);

function forwardHeaders(h: http.IncomingHttpHeaders): Record<string, string | string[]> {
  const listed = new Set(String(h.connection ?? '').toLowerCase().split(',').map((s) => s.trim()).filter(Boolean));
  const out: Record<string, string | string[]> = {};
  for (const [k, v] of Object.entries(h)) if (v !== undefined && !HOP_BY_HOP.has(k) && !listed.has(k) && !k.startsWith('proxy-')) out[k] = v;
  return out;
}

export async function startEgressProxy(o: EgressOptions): Promise<EgressProxy> {
  for (const d of o.allow) if (!(EXACT.test(d) || SUFFIX.test(d))) throw new Error(`invalid allowlist entry: ${JSON.stringify(d)}`);
  const methods = o.methods ?? ['GET', 'HEAD'], httpPorts = o.httpPorts ?? [80], connectPorts = o.connectPorts ?? [443];
  const resolver = o.resolver ?? (async (h: string) => (await dns.lookup(h, { all: true, verbatim: true })).map((a) => a.address));
  const exempt = new Set(o.exemptAddresses ?? []);
  const timeout = o.upstreamTimeoutMs ?? 30_000;
  const log = (d: Omit<EgressDecision, 'at'>) => { try { o.log?.({ at: new Date().toISOString(), ...d }); } catch { /* a logger must not break the proxy */ } };
  const allowedHost = (h: string) => o.allow.some((d) => (d.startsWith('.') ? h.endsWith(d) : h === d));
  const tunnelIdleMs = o.tunnelIdleMs ?? 300_000;
  const sockets = new Set<net.Socket>();             // client and upstream sockets, so close() can end everything
  const track = (s: net.Socket) => { sockets.add(s); s.once('close', () => sockets.delete(s)); return s; };

  async function check(host: string): Promise<{ ok: true; ip: string } | { ok: false; reason: string }> {
    if (net.isIP(host) || host.startsWith('[')) return { ok: false, reason: 'IP literals are not allowed' };
    if (!allowedHost(host)) return { ok: false, reason: `domain not allowlisted: ${host}` };
    let addrs: string[];
    try { addrs = await resolver(host); } catch { return { ok: false, reason: 'dns failure' }; }
    const bad = addrs.filter((a) => isBlockedAddress(a) && !exempt.has(a));
    if (!addrs.length || bad.length) return { ok: false, reason: `resolves to a private/metadata address: ${bad.join(',')}` };
    return { ok: true, ip: addrs[0]! };
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch(() => { if (!res.headersSent) res.writeHead(502).end('proxy error'); else res.destroy(); });
  });
  async function handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const method = req.method ?? '';
    let url: URL;
    try { url = new URL(req.url ?? ''); } catch { res.writeHead(400).end('absolute-form only'); return; }
    const host = url.hostname, port = Number(url.port || 80), path = url.pathname;
    const denyWith = (status: number, reason: string) => { log({ decision: 'deny', reason, method, host, port, path }); res.writeHead(status).end(reason); };
    if (url.protocol !== 'http:') return denyWith(400, 'only http:// requests are proxied; use CONNECT for https');
    if (!methods.includes(method)) return denyWith(405, 'method not allowed');
    if (!httpPorts.includes(port)) return denyWith(403, `port not allowed: ${port}`);
    const c = await check(host);
    if (req.socket.destroyed) return; // the client left during the check: open nothing upstream
    if (!c.ok) return denyWith(403, c.reason);
    log({ decision: 'allow', method, host, port, path });
    const up = http.request({ host: c.ip, port, path: url.pathname + url.search, method, headers: { ...forwardHeaders(req.headers), host: url.host }, timeout, agent: false }, (r) => {
      r.on('error', () => res.destroy());
      const status = r.statusCode ?? 0;
      try {
        if (status < 100 || status > 999) throw new Error(`invalid upstream status ${status}`);
        res.writeHead(status, forwardHeaders(r.headers));
      } catch {
        r.destroy();
        if (!res.headersSent) res.writeHead(502).end('invalid upstream response'); else res.destroy();
        return;
      }
      r.pipe(res);
    });
    up.once('socket', (s) => track(s));
    up.on('timeout', () => up.destroy(new Error('upstream timeout')));
    up.on('error', () => { if (!res.headersSent) res.writeHead(502).end('upstream error'); else res.destroy(); });
    req.on('error', () => up.destroy());
    res.on('close', () => { if (!res.writableFinished) up.destroy(); });   // the client went away: stop the upstream too
    req.pipe(up);
  }

  server.on('connect', (req: http.IncomingMessage, socket: Duplex, head: Buffer) => {
    tunnel(req, socket, head).catch(() => socket.destroy());
  });
  async function tunnel(req: http.IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
    socket.on('error', () => socket.destroy());
    let host = '', port = 0;
    try { const u = new URL(`http://${req.url ?? ''}`); host = u.hostname; port = Number(u.port); } catch { /* refused below */ }
    const deny = (reason: string) => { log({ decision: 'deny', reason, method: 'CONNECT', host, port }); socket.end('HTTP/1.1 403 Forbidden\r\n\r\n'); };
    if (!host || !connectPorts.includes(port)) return deny(`port not allowed: ${port}`);
    const c = await check(host);
    if (socket.destroyed) return; // the client left during the check: open nothing upstream
    if (!c.ok) return deny(c.reason);
    log({ decision: 'allow', method: 'CONNECT', host, port });
    const up = track(net.connect({ host: c.ip, port, timeout }));
    let established = false;
    up.on('timeout', () => { if (!established) socket.end('HTTP/1.1 504 Gateway Timeout\r\n\r\n'); up.destroy(); });
    up.on('error', () => socket.destroy());
    up.on('close', () => socket.destroy());              // a destroyed upstream emits no 'end': end the client side explicitly
    socket.on('close', () => up.destroy());
    up.on('connect', () => {
      established = true;
      up.setTimeout(0);
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length) up.write(head);
      if (socket instanceof net.Socket) socket.setTimeout(tunnelIdleMs, () => { socket.destroy(); up.destroy(); });
      up.pipe(socket); socket.pipe(up);
    });
  }
  server.maxConnections = o.maxConnections ?? 256;
  server.on('connection', (s: net.Socket) => track(s));
  server.on('clientError', (_e, socket) => { if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\n\r\n'); else socket.destroy(); });

  await new Promise<void>((resolve) => server.listen(o.port ?? 0, o.host ?? '127.0.0.1', resolve));
  const addr = server.address() as net.AddressInfo;
  return {
    server, port: addr.port,
    close: () => new Promise<void>((resolve) => {
      for (const s of sockets) s.destroy();
      server.closeAllConnections();
      server.close(() => resolve());
    }),
  };
}
