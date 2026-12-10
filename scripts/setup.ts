// The setup step's runtime half (D-044), run by the npx installer from the plugin's own runtime (never from node_modules,
// where Node does not strip types). Data folder: $CF_DATA_DIR (default ~/.company-factory).
//   node setup.ts migrate                              apply the database migrations (config.json's database)
//   node setup.ts doctor [--claude-config <dir>]       check the install; one JSON object per check on stdout; exit 1 if any fails
//   node setup.ts allow <tool> --by <person>           add an owner-approved tool rule (src/mcp/approved-tools.ts) to the
//   node setup.ts revoke <tool> --by <person>          production tool policy, or take it out: each a new audited version
// The doctor's checks: config and secret files; database reachable and every migration applied unchanged; Ruflo installed
// from the plugin's pinned lockfile; every plugin file equal to the manifest; Deliver Floor's guard hooks registered from
// this plugin with pinned files (D-022); and, as information only, which Ruflo tools the production tool policy allows.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { isDeepStrictEqual } from 'node:util';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPool, loadMigrations, migrate } from '../src/store/db.ts';
import { loadConfig, loadDbConfig } from '../src/factory/config.ts';
import { verifyRufloInstall } from '../src/adapters/ruflo/install.ts';
import { checkGuardHooks, type DfPin } from '../src/adapters/deliver-floor/pins.ts';
import { MCP_TOOL_POLICY, PolicyStore, type McpToolPolicy } from '../src/policy/store.ts';
import { APPROVED_TOOLS, approvedToolKey } from '../src/mcp/approved-tools.ts';

const plugin = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const data = process.env.CF_DATA_DIR ?? join(homedir(), '.company-factory');
const arg = (k: string) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : undefined; };
const say = (o: Record<string, unknown>) => process.stdout.write(JSON.stringify(o) + '\n');

/** Files of the plugin that differ from its manifest (runtime/node_modules is installed from the lockfile, not shipped). */
export function manifestProblems(root: string): string[] {
  const m = JSON.parse(readFileSync(join(root, 'company-factory.manifest.json'), 'utf8')) as { files: Record<string, string> };
  const problems: string[] = [];
  const seen = new Set<string>();
  const walk = (d: string) => {
    for (const e of readdirSync(d)) {
      const p = join(d, e), rel = relative(root, p);
      if (rel === 'company-factory.manifest.json' || rel === join('runtime', 'node_modules')) continue;
      if (statSync(p).isDirectory()) { walk(p); continue; }
      seen.add(rel);
      const want = m.files[rel];
      if (!want) problems.push(`${rel}: not in the manifest`);
      else if (createHash('sha256').update(readFileSync(p)).digest('hex') !== want) problems.push(`${rel}: differs from the manifest`);
    }
  };
  walk(root);
  for (const f of Object.keys(m.files)) if (!seen.has(f)) problems.push(`${f}: missing`);
  return problems;
}

async function doctor(): Promise<boolean> {
  let ok = true;
  const check = (name: string, pass: boolean, detail: string) => { ok &&= pass; say({ check: name, ok: pass, detail }); };
  try { loadConfig(data); check('config', true, join(data, 'config.json')); } catch (e) { check('config', false, (e as Error).message); }
  try {
    const db = loadDbConfig(data);
    const pool = createPool(db.conn, { schema: db.schema, max: 1 });
    // bounded: a database that accepts the connection but never answers must not keep the doctor waiting
    const limit = setTimeout(() => { check('database', false, 'no answer from the database within 20 s (is the Postgres container running? docker ps)'); process.exit(1); }, 20_000);
    limit.unref();
    try {
      const applied = new Map((await pool.query<{ id: string; checksum: string }>('SELECT id, checksum FROM schema_migrations')).rows.map((r) => [r.id, r.checksum]));
      const want = loadMigrations();
      const bad = want.filter((m) => applied.get(m.id) !== m.checksum).map((m) => m.id);
      check('database', bad.length === 0, bad.length ? `migrations not applied or changed: ${bad.join(', ')}` : `${want.length} migrations applied`);
      const policy = await new PolicyStore(pool).current<{ tools?: Record<string, unknown> }>(MCP_TOOL_POLICY);
      const tools = 'error' in policy ? [] : Object.keys(policy.value?.tools ?? {});
      say({ check: 'tool_policy', ok: true, info: true, detail: tools.length ? `allowed: ${tools.join(', ')}` : 'no Ruflo tool is allowed yet: /company-factory:start is refused until the person allows ruflo/guidance_recommend (D-041)' });
    } finally { clearTimeout(limit); await pool.end().catch(() => {}); }
  } catch (e) { check('database', false, (e as Error).message); }
  const ruflo = verifyRufloInstall(join(plugin, 'vendor', 'ruflo', 'package-lock.json'), join(data, 'ruflo'));
  check('ruflo', ruflo.ok, ruflo.ok ? `ruflo ${ruflo.version}` : ruflo.reason);
  const problems = manifestProblems(plugin);
  check('manifest', problems.length === 0, problems.length ? problems.slice(0, 20).join('; ') : `${plugin} matches its manifest`);
  const cfgDir = arg('--claude-config');
  if (cfgDir) {
    const pin = JSON.parse(readFileSync(join(plugin, 'runtime', 'config', 'df-pin.json'), 'utf8')) as DfPin;
    const g = checkGuardHooks({ claudeConfigDir: cfgDir, repo: data, pin: { ...pin, plugin_name: 'company-factory' } });
    check('guard_hooks', g.ok, g.ok ? `registered from the plugin: ${g.registrations.filter((r) => r.valid).map((r) => r.guard).join(', ')}` : g.violations.map((v) => v.detail).join('; '));
  }
  return ok;
}

const cmd = process.argv[2];
try {
  if (cmd === 'migrate') {
    if (!existsSync(join(data, 'config.json'))) throw new Error(`no ${join(data, 'config.json')}`);
    const db = loadDbConfig(data);
    const pool = createPool(db.conn, { schema: db.schema, max: 1 });
    try { say({ applied: await migrate(pool) }); } finally { await pool.end().catch(() => {}); }
  } else if (cmd === 'allow' || cmd === 'revoke') {
    const name = process.argv[3] ?? '', by = arg('--by');
    if (!by || !/^[A-Za-z0-9._@ -]{1,64}$/.test(by)) throw new Error('say who decides: --by <person>');
    const key = approvedToolKey(name);
    if (!key) throw new Error(`${JSON.stringify(name)} is not an approved tool; approved: ${Object.keys(APPROVED_TOOLS).join(', ')}`);
    const db = loadDbConfig(data);
    const pool = createPool(db.conn, { schema: db.schema, max: 1 });
    try {
      const store = new PolicyStore(pool);
      const cur = await store.current<McpToolPolicy>(MCP_TOOL_POLICY);
      const tools = { ...('error' in cur ? {} : cur.value.tools) };
      const has = key in tools && isDeepStrictEqual(tools[key], APPROVED_TOOLS[key]!.rule); // jsonb does not keep key order
      if ((cmd === 'allow' && has) || (cmd === 'revoke' && !(key in tools))) {
        say({ tool: key, changed: false, version: 'error' in cur ? null : cur.version, allowed: Object.keys(tools) });
      } else {
        if (cmd === 'allow') tools[key] = APPROVED_TOOLS[key]!.rule; else delete tools[key];
        const set = await store.set<McpToolPolicy>(MCP_TOOL_POLICY, { tools }, { changedBy: by, reason: cmd === 'allow' ? `allowed ${key} (${APPROVED_TOOLS[key]!.approval})` : `revoked ${key}` });
        if ('error' in set) throw new Error(set.error.message);
        say({ tool: key, changed: true, version: set.version, allowed: Object.keys(set.value.tools) });
      }
    } finally { await pool.end().catch(() => {}); }
  } else if (cmd === 'doctor') {
    process.exitCode = (await doctor()) ? 0 : 1;
  } else {
    process.stderr.write('usage: node setup.ts migrate | doctor [--claude-config <dir>] | allow <tool> --by <person> | revoke <tool> --by <person>\n');
    process.exitCode = 2;
  }
} catch (e) {
  process.stderr.write(`company-factory setup: ${(e as Error).message}\n`);
  process.exitCode = 1;
}
