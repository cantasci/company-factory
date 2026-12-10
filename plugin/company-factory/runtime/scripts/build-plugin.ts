// Builds the combined company-factory plugin (D-037) for one host from this source tree (P1: Claude Code).
// Usage: node scripts/build-plugin.ts --host claude --out <empty or new directory>
// Output: <out>/.claude-plugin/marketplace.json and <out>/company-factory/ (the plugin). Refuses to write into a non-empty folder.
// Deliver Floor's kit is copied from git objects at the pinned commit (refs.lock), so nothing in the working tree, no filter
// and no export-ignore changes what goes in. Every file of the plugin is listed with its sha256 in company-factory.manifest.json.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gitDirOf, materializeCommit } from '../src/adapters/deliver-floor/git-tree.ts';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const arg = (k: string) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : undefined; };
const host = arg('--host'), out = arg('--out');
if (host !== 'claude' || !out) { console.error('usage: node scripts/build-plugin.ts --host claude --out <dir>   (other hosts: P2-P4)'); process.exit(2); }
if (existsSync(out) && readdirSync(out).length) { console.error(`refusing: ${out} is not empty`); process.exit(2); }

const refs = JSON.parse(readFileSync(join(ROOT, 'refs.lock'), 'utf8')).references;
const dfCommit: string = refs['deliver-floor'].commit;
const rufloVersion: string = refs['ruflo-npm'].package.split('@').pop();
const rufloTag: string = refs['ruflo-repo'].tag;
const version = (JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as { version?: string }).version ?? '0.0.0';
const plugin = join(out, 'company-factory');
mkdirSync(plugin, { recursive: true });

// 1. Deliver Floor at the pinned commit, from git objects.
const df = mkdtempSync(join(tmpdir(), 'cf-build-df-'));
await materializeCommit(gitDirOf(join(ROOT, '.refs/deliver-floor')), dfCommit, df);
for (const d of ['agents', 'skills', 'bin', 'hooks/deliver']) cpSync(join(df, 'kit', d), join(plugin, d), { recursive: true });
// One entry point (D-041): the person starts from company-factory. DF's entries that skip planning are not shipped; DF's
// commands with a company-factory counterpart are replaced by it (same names); DF's files themselves are not edited.
const DF_NOT_SHIPPED = ['new', 'quick'], DF_REPLACED = ['approve', 'reject', 'status'], CF_SKILLS = ['start', ...DF_REPLACED];
for (const s of [...DF_NOT_SHIPPED, ...DF_REPLACED]) rmSync(join(plugin, 'skills', s), { recursive: true });
for (const s of CF_SKILLS) cpSync(join(ROOT, 'plugin', 'claude', 'skills', s), join(plugin, 'skills', s), { recursive: true });
mkdirSync(join(plugin, 'licenses'), { recursive: true });
cpSync(join(df, 'LICENSE'), join(plugin, 'licenses', 'deliver-floor-LICENSE'));
const dfNotice = readFileSync(join(df, 'NOTICE'), 'utf8');

// 2. Hooks: Deliver Floor's entries unchanged, plus the MCP tool gate for every MCP tool.
const hooks = JSON.parse(readFileSync(join(df, 'kit', 'hooks', 'hooks.json'), 'utf8'));
hooks.hooks.PreToolUse.push({ matcher: 'mcp__.*', hooks: [{ type: 'command', command: 'node --no-warnings "${CLAUDE_PLUGIN_ROOT}/runtime/scripts/mcp-gate-hook.ts" claude', timeout: 10 }] });
writeFileSync(join(plugin, 'hooks', 'hooks.json'), JSON.stringify(hooks, null, 2) + '\n');

// 3. Ruflo's MCP server through the launcher (pinned install, environment profile, own workspace and HOME).
writeFileSync(join(plugin, '.mcp.json'), JSON.stringify({ mcpServers: { ruflo: { command: 'node', args: ['--no-warnings', '${CLAUDE_PLUGIN_ROOT}/runtime/scripts/ruflo-launch.ts'] } } }, null, 2) + '\n');

// 4. company-factory's runtime (no tests, evidence or docs).
for (const d of ['src', 'scripts', 'db', 'config', 'contracts']) cpSync(join(ROOT, d), join(plugin, 'runtime', d), { recursive: true });
for (const f of ['package.json', 'package-lock.json', 'tsconfig.json', 'refs.lock']) cpSync(join(ROOT, f), join(plugin, 'runtime', f));

// 5. Ruflo pinned by its lockfile; installed into the plugin's data folder by the setup step.
mkdirSync(join(plugin, 'vendor', 'ruflo'), { recursive: true });
const lock = readFileSync(join(ROOT, '.sandbox/r1/install/package-lock.json'), 'utf8');
const lockJson = JSON.parse(lock);
const locked = lockJson.packages['node_modules/ruflo']?.version;
if (locked !== rufloVersion) { console.error(`the lockfile pins ruflo ${locked}, refs.lock says ${rufloVersion}`); process.exit(1); }
writeFileSync(join(plugin, 'vendor', 'ruflo', 'package.json'), JSON.stringify({ private: true, dependencies: lockJson.packages[''].dependencies }, null, 2) + '\n');
writeFileSync(join(plugin, 'vendor', 'ruflo', 'package-lock.json'), lock);
writeFileSync(join(plugin, 'licenses', 'ruflo-LICENSE'), execFileSync('/usr/bin/git', ['-C', join(ROOT, '.refs/ruflo'), 'show', `${rufloTag}:LICENSE`]));

// 6. Manifests, notice, readme.
writeFileSync(join(plugin, 'NOTICE'), `company-factory\nThis plugin includes Deliver Floor (Apache-2.0) at commit ${dfCommit} and installs Ruflo ${rufloVersion} (MIT) from a pinned lockfile.\n\n--- Deliver Floor NOTICE ---\n${dfNotice}`);
writeFileSync(join(plugin, 'README.md'), `# company-factory\n\nOne plugin: company-factory ${version} + Deliver Floor (${dfCommit.slice(0, 7)}) + Ruflo ${rufloVersion}, installed and updated together.\n\n## Use\n\nIn the git repository the work is for:\n\n1. \`/company-factory:start <what you want done>\`: Ruflo advises, company-factory shows a signed plan.\n2. \`/company-factory:approve\` (or \`/company-factory:reject <why>\`): on approval Deliver Floor starts the job.\n3. When Deliver Floor's plan is ready, \`/company-factory:approve\` (or \`:reject <what to change>\`) again: the decision is bound to its plan files and its test command is pinned for company-factory's own test run.\n4. \`/company-factory:status\` at any time. Deliver Floor's own questions are answered with \`/company-factory:answer\`.\n\nSee runtime/ for the safety layer, NOTICE and licenses/ for the bundled projects.\n`);
mkdirSync(join(plugin, '.claude-plugin'), { recursive: true });
writeFileSync(join(plugin, '.claude-plugin', 'plugin.json'), JSON.stringify({
  name: 'company-factory', version,
  description: 'Deliver Floor and Ruflo in one plugin, behind company-factory\'s safety layer: tool gate, sandbox, independent tests, permanent records.',
  author: { name: 'cantasci' }, license: 'Apache-2.0',
}, null, 2) + '\n');
chmodSync(join(plugin, 'bin', 'dl'), 0o755);
const files: Record<string, string> = {};
const executables: string[] = [];
const walk = (d: string) => { for (const e of readdirSync(d)) { const p = join(d, e), st = statSync(p); if (st.isDirectory()) walk(p); else { files[relative(plugin, p)] = createHash('sha256').update(readFileSync(p)).digest('hex'); if (st.mode & 0o111) executables.push(relative(plugin, p)); } } };
walk(plugin);
writeFileSync(join(plugin, 'company-factory.manifest.json'), JSON.stringify({
  plugin: 'company-factory', version, host,
  deliver_floor: { commit: dfCommit, not_shipped: DF_NOT_SHIPPED.map((s) => `skills/${s}`), replaced_by_company_factory: DF_REPLACED.map((s) => `skills/${s}`), edited_files: [] },
  commands: CF_SKILLS.map((s) => `/company-factory:${s}`), ruflo: { version: rufloVersion, lockfile_sha256: createHash('sha256').update(lock).digest('hex') },
  files: Object.fromEntries(Object.entries(files).sort(([a], [b]) => a.localeCompare(b))),
  // a package or a copy may lose file modes (npm pack, D-044): the installer sets these to 0755 and every other file to 0644
  executables: executables.sort(),
}, null, 2) + '\n');
mkdirSync(join(out, '.claude-plugin'), { recursive: true });
writeFileSync(join(out, '.claude-plugin', 'marketplace.json'), JSON.stringify({ name: 'company-factory', owner: { name: 'cantasci' }, plugins: [{ name: 'company-factory', source: './company-factory', description: 'Deliver Floor + Ruflo behind company-factory\'s safety layer.' }] }, null, 2) + '\n');
rmSync(df, { recursive: true, force: true }); // the DF checkout made from git objects (it once was left behind on every build)
console.log(JSON.stringify({ out, version, deliver_floor: dfCommit, ruflo: rufloVersion, files: Object.keys(files).length }));
