// Starts Ruflo's MCP server for the combined plugin (.mcp.json → this file). Refuses to start unless the pinned install exists
// and matches (src/adapters/ruflo/install.ts): the installed ruflo version equals the plugin's lockfile pin and the installed
// lockfile is the plugin's own. Ruflo runs with the guardrail environment profile in its own workspace and HOME under the data
// folder (never in a project repository: even advice tools write files, GAP-069). Every tool call still passes the MCP tool gate hook.
// Data folder: $CF_DATA_DIR, default ~/.company-factory (set up by the plugin's setup step).
import { spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { RUFLO_ENV_PROFILE } from '../src/adapters/ruflo/client.ts';
import { verifyRufloInstall } from '../src/adapters/ruflo/install.ts';

const pluginRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const data = process.env.CF_DATA_DIR ?? join(homedir(), '.company-factory');
const install = verifyRufloInstall(join(pluginRoot, 'vendor', 'ruflo', 'package-lock.json'), join(data, 'ruflo'));
if (!install.ok) { process.stderr.write(`company-factory: Ruflo not started: ${install.reason}\n`); process.exit(1); }
for (const d of ['workspace', 'home']) mkdirSync(join(data, 'ruflo-run', d), { recursive: true });
const child = spawn(process.execPath, [install.cli, 'mcp', 'start'], {
  cwd: join(data, 'ruflo-run', 'workspace'),
  env: { ...RUFLO_ENV_PROFILE, PATH: `/usr/bin:/bin:${dirname(process.execPath)}`, HOME: join(data, 'ruflo-run', 'home'), LANG: 'C' },
  stdio: 'inherit',
});
child.on('exit', (code) => process.exit(code ?? 1));
for (const s of ['SIGTERM', 'SIGINT'] as const) process.on(s, () => child.kill(s));
