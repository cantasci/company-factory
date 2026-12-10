// SPK-R2 network trap. Loaded via NODE_OPTIONS=--require into every node process
// (inherited by detached children). Logs every outbound TCP/TLS/DNS attempt and
// refuses anything that is not loopback. No real network leaves the sandbox.
'use strict';
const fs = require('fs');
const net = require('net');
const dns = require('dns');
const LOG = process.env.R2_TRAP_LOG;
function log(kind, detail) {
  if (!LOG) return;
  const rec = { t: new Date().toISOString(), pid: process.pid, ppid: process.ppid,
    argv: process.argv.slice(1).join(' ').slice(0, 300), kind, ...detail };
  try { fs.appendFileSync(LOG, JSON.stringify(rec) + '\n'); } catch (_) {}
}
const isLoop = (h) => !h || h === 'localhost' || h === '::1' || /^127\./.test(h) || h.startsWith('/');
const origConnect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  let o = args[0];
  if (Array.isArray(o)) o = o[0];
  const opts = (o && typeof o === 'object') ? o : { port: args[0], host: typeof args[1] === 'string' ? args[1] : undefined };
  const host = opts.host || opts.servername || opts.path || 'localhost';
  const allowed = isLoop(host);
  log('connect', { host, port: opts.port, allowed });
  if (!allowed) {
    process.nextTick(() => this.destroy(new Error('R2-TRAP: outbound connection refused to ' + host)));
    return this;
  }
  return origConnect.apply(this, args);
};
const origLookup = dns.lookup;
dns.lookup = function (host, ...rest) {
  log('dns', { host, allowed: isLoop(host) });
  if (!isLoop(host)) {
    const cb = rest[rest.length - 1];
    const err = Object.assign(new Error('R2-TRAP: dns refused ' + host), { code: 'ENOTFOUND' });
    if (typeof cb === 'function') return process.nextTick(() => cb(err));
  }
  return origLookup.call(this, host, ...rest);
};
const cp = require('child_process');
for (const fn of ['spawn', 'spawnSync', 'execFile', 'execFileSync', 'exec', 'execSync']) {
  const orig = cp[fn];
  cp[fn] = function (file, args, ...rest) {
    log('child_process.' + fn, { file: String(file).slice(0, 200), args: Array.isArray(args) ? args.join(' ').slice(0, 300) : undefined });
    return orig.call(this, file, args, ...rest);
  };
}
