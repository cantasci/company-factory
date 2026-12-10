// PreToolUse hook entry point for the MCP tool gate. Registered by each host's plugin package with a matcher for MCP tools.
// Usage: node mcp-gate-hook.ts <claude|codex|grok>   (payload on stdin; execution from CF_EXECUTION_ID)
// Database: CF_PG_* when CF_PG_PASSWORD is set (tests, operators), otherwise the data folder's config.json ($CF_DATA_DIR,
// default ~/.company-factory, written by the installer, D-044).
// Fail closed: no decision within 8 s, or any error, blocks the call (exit 2).
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { loadDbConfig } from '../src/factory/config.ts';
import { createPool } from '../src/store/db.ts';
import { SafetyStore } from '../src/security/incident.ts';
import { McpGate } from '../src/mcp/gate.ts';
import { runGateHook } from '../src/mcp/hook.ts';

const block = (why: string) => { process.stderr.write(`company-factory MCP gate: ${why}\n`); process.exit(2); };
setTimeout(() => block('no decision within 8 s'), 8000).unref();
try {
  const stdin = readFileSync(0, 'utf8');
  const db = process.env.CF_PG_PASSWORD
    ? { conn: { host: process.env.CF_PG_HOST ?? '127.0.0.1', port: Number(process.env.CF_PG_PORT ?? 5432), user: process.env.CF_PG_USER ?? 'postgres',
        password: process.env.CF_PG_PASSWORD, database: process.env.CF_PG_DB ?? 'factory' }, schema: process.env.CF_PG_SCHEMA ?? 'public' }
    : loadDbConfig(process.env.CF_DATA_DIR ?? join(homedir(), '.company-factory'));
  const pool = createPool(db.conn, { schema: db.schema, max: 1 });
  const answer = await runGateHook(process.argv[2] ?? '', stdin, process.env.CF_EXECUTION_ID, new McpGate(pool, new SafetyStore(pool)));
  await pool.end().catch(() => {});
  if (answer.stderr) process.stderr.write(answer.stderr + '\n');
  process.exit(answer.exitCode);
} catch (e) {
  block(`gate error: ${(e as Error).message}`);
}
