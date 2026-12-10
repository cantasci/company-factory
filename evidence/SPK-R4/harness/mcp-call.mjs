// SPK-R4: minimal MCP stdio client. Starts `node <cli.js> mcp start` in the given cwd,
// performs initialize, optionally lists tools, then executes the tools/call requests
// given as a JSON array file. Prints every response. No network is needed.
// Usage: node mcp-call.mjs <cli.js> <cwd> <calls.json>
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
const [cli, cwd, callsFile] = process.argv.slice(2);
const calls = JSON.parse(readFileSync(callsFile, 'utf8'));
const child = spawn(process.execPath, [cli, 'mcp', 'start'], { cwd, env: process.env, stdio: ['pipe', 'pipe', 'pipe'] });
let buf = ''; const pending = new Map(); let nextId = 1;
child.stdout.on('data', (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
    if (!line.startsWith('{')) continue;
    let msg; try { msg = JSON.parse(line); } catch { continue; }
    if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
  }
});
let stderr = ''; child.stderr.on('data', (d) => { stderr += d; });
const rpc = (method, params) => new Promise((res, rej) => {
  const id = nextId++; pending.set(id, res);
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  setTimeout(() => { if (pending.has(id)) { pending.delete(id); rej(new Error('timeout ' + method)); } }, 60000);
});
try {
  const init = await rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'spk-r4-probe', version: '0' } });
  console.log('initialize ->', JSON.stringify(init.result?.serverInfo ?? init.error));
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  const list = await rpc('tools/list', {});
  const names = (list.result?.tools ?? []).map((t) => t.name);
  console.log('tools/list -> count', names.length);
  for (const c of calls) {
    console.log('\n>>> tools/call', c.name, JSON.stringify(c.arguments));
    console.log('    exposed:', names.includes(c.name));
    const r = await rpc('tools/call', { name: c.name, arguments: c.arguments });
    const text = r.result?.content?.map((x) => x.text).join('\n') ?? JSON.stringify(r.error);
    console.log('<<<', text.slice(0, 1500));
  }
} catch (e) { console.log('ERROR', e.message); }
child.kill('SIGTERM');
setTimeout(() => { if (stderr.trim()) console.log('\n[server stderr tail]\n' + stderr.trim().split('\n').slice(-8).join('\n')); process.exit(0); }, 500);
