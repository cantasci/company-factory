// Container test — the PRODUCT egress proxy (src/security/egress.ts, mounted read-only at /src) as its own container. It joins
// the sandbox network and the upstream network; the sandbox reaches the outside only through it. The resolver maps test
// domains: allowed.test → the upstream container (stand-in for an allowlisted registry), rebind.test → a private address,
// meta.test → the metadata address. Node in the image (22.23) strips the TypeScript types itself.
import dns from 'node:dns/promises';
import { startEgressProxy } from '/src/egress.ts';

const upstreamIp = (await dns.lookup('upstream')).address;
const map = { 'allowed.test': [upstreamIp], 'rebind.test': ['10.0.0.5'], 'meta.test': ['169.254.169.254'] };
await startEgressProxy({
  host: '0.0.0.0', port: 3128, httpPorts: [80, 8080],
  allow: ['allowed.test', 'rebind.test', 'meta.test'],
  resolver: async (h) => { if (!map[h]) throw new Error('nx'); return map[h]; },
  exemptAddresses: [upstreamIp],                       // Docker addresses are private; only the upstream is exempt
  log: (e) => process.stdout.write('PROXY ' + JSON.stringify(e) + '\n'),
});
process.stdout.write(`PROXY READY upstream=${upstreamIp}\n`);
