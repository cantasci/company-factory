# SPK-R1 — Version and Installation Surface

| Field | Value |
|---|---|
| Status | DONE |
| Wave | 1 |
| Depends on | — |
| Reference pin | `ruflo@3.84.2` (sha256 `5cf5c776…`), `@claude-flow/cli@3.84.2` (sha256 `b21a15fc…`), repo tag `v3.84.2` (`eb04a1d`) |
| Source requirement | V2.0 §5, §13.1, §14.2 R-05 · V2.1 §35.5 (immutable policy snapshot) |
| LLM spend | $0 — in no run were `claude` / `codex` on PATH, and no API key was set |
| Evidence | `evidence/SPK-R1/` |

## 1. Questions

1. Which Ruflo version is used, and how is it pinned?
2. What are the installation surfaces (CLI `init`, MCP server, plugins), and which files/state does each produce?
3. Does `init` have side effects outside the project (HOME, global config, network); can they be turned off?
4. Do `ruflo-core`, `ruflo-console`, `ruflo-mods` really exist?
5. Is there a conflict with Deliver Floor's existing guards?

## 2. Method

1. The npm tarballs were downloaded and pinned by sha256 in `refs.lock`; the repo tag `v3.84.2` was read.
2. `ruflo@3.84.2` was installed into an isolated sandbox (`01-install.log`).
3. `init` was run with different flags, each in an empty git repo with an empty `HOME`; before/after file lists were compared.
4. The "risky settings" gate was tested with a `settings.json` containing non-ruflo hooks that imitate Deliver Floor's guards.

**Methodology error (for transparency):** the first "hardened" run was invalid because of zsh word-splitting; details in `evidence/README.md`. The findings below rely only on valid runs.

## 3. Findings

### 3.1 Package and version

| # | Finding | Evidence | Reference |
|---|---|---|---|
| F1 | `ruflo` is a thin wrapper; the real code is `@claude-flow/cli` (same version, exact pin). In MCP mode it delegates to `cli.js`. | CODE | `.refs/npm/ruflo/package/bin/ruflo.js:1-80`, `package.json` |
| F2 | The install adds 618 packages, does native builds (node-gyp), and requires `engines.node >= 20`. The only thing it writes to `HOME` is the node-gyp cache. | TEST | `01-install.log` |
| F3 | `postinstall` patches files inside another package's (`agentdb`) `node_modules` and its `package.json` `exports` field; no network or HOME access. | CODE | `.refs/npm/cli/package/scripts/postinstall.cjs:1-30,100-135` |
| F4 | The `.mcp.json` written by CLI `init` starts the MCP server **with a fixed version**: `npx -y ruflo@3.84.2 mcp start` (`--channel pinned` is the default). | TEST | `proj-A/.mcp.json` (see §3.4) |
| F5 | **Plugin mode is not pinned**: marketplace plugins have `version: null` and come from the source repo HEAD; `ruflo-core`'s MCP launcher falls back to `npx -y @claude-flow/cli@latest` when it finds no local CLI (`RUFLO_MCP_SKIP_NPX=1` forbids this). `init` output: "Each teammate's first trusted interactive Claude Code start clones github.com/ruvnet/ruflo". | CODE + TEST | `16-static-checks.log`, `04-A-init.log` |

### 3.2 What `init` produces (inside the project)

| Mode | Project files | Main content | Evidence |
|---|---|---|---|
| Default | 253 | `.claude/` (148 commands, 45 helpers, 22 skills, 18 agents), `settings.json` (+ backup), `.mcp.json`, `CLAUDE.md`, `.gitignore`, `.agents/skills/ruflo/SKILL.md`, `.claude-flow/` (config, metrics, security, mods, install-manifest), `.swarm/` (**SQLite `memory.db`, `agentdb-memory.db`, ruvector**) | `04-A-init.log`, `05-A-proj-after.txt` |
| `--minimal` | 17 | settings, 6 skills, config, `.mcp.json`, `CLAUDE.md` | `07-flag-isolation.log` |
| Hardened (flags in §3.3 below) | 14 | `.claude/settings.json` (**no hooks**), 6 skills, `.claude-flow/{config.yaml,CAPABILITIES.md,install-manifest.json,.gitignore}`, `.gitignore`, `.mcp.json`, `CLAUDE.md` | `12-B2-init.log`, `13-B2-proj-after.txt` |
| `--skip-claude` | 7 | runtime only | `07-flag-isolation.log` |

**State:** Ruflo's durable state lives in the project under `.swarm/*.db` (SQLite / agentdb / ruvector) and `.claude-flow/`; `init` writes nothing into Deliver Floor's `.work/` directory (`05-A-proj-after.txt` — no `.work`).

### 3.3 Side effects outside the project and the flags that turn them off

| Side effect (default) | Turned off by | Verified in isolation | Evidence |
|---|---|---|---|
| Writes a "Ruflo Integration" block into `~/.claude/CLAUDE.md` (**global, affects every project**) | `--no-global` | ✔ | `07-flag-isolation.log` |
| Adds `enabledPlugins` (ruflo-mods/swarm/console/protector), `extraKnownMarketplaces.ruflo`, `CLAUDE_CODE_ENABLE_FUNCTION_HOOKS=1` to `.claude/settings.json` | `--no-mods` | ✔ | `07-flag-isolation.log`, `04-A-init.log` |
| Runs `claude plugin install …` (marketplace clone, network) | `--no-plugin-install`; skipped in the test because of `CI=1` | ~ (via CI) | `04-A-init.log`: "claude plugin step skipped (CI set)" |
| `npx skills add ruvnet/ruflo` / `.agents/skills/ruflo` | `--no-skills-sh` or `RUFLO_NO_SKILLS_SH=1` | ✔ | `07-flag-isolation.log` |
| Detects and configures the Codex CLI | `--no-codex-detect` | Codex absent in the test | — |
| Signup and telemetry prompts | `--no-signup`, `--no-telemetry-prompt` | no prompt with stdin closed | `04-A-init.log` |
| Update check at start-up (network) | `--no-update` (global flag) | code reading | CODE `dist/src/index.js:128-131` |

With all flags given together (correct argv), **no file** was written to `HOME` and no hook was registered (`12-B2-init.log`, `13-B2-home-after.txt`).

| # | Finding | Evidence | Reference |
|---|---|---|---|
| F6 | **Unknown flags are silently accepted**: `init --no-globl` (typo) exited 0 without a warning and wrote the global `~/.claude/CLAUDE.md`. A typo in a hardening flag **silently disables the protection** (fail-open). | TEST | `14-typo-flag.log` |

### 3.4 Registered hooks (default `init`)

`settings.json` gets `.claude/helpers/hook-handler.cjs` calls for 9 events: `PreToolUse → pre-bash`, `PostToolUse → post-edit`, `UserPromptSubmit → route`, `SessionStart → session-restore` + `auto-memory-hook import`, `SessionEnd → session-end`, `Stop → auto-memory-hook sync`, `PreCompact → session-end` (×2), `SubagentStart`, `SubagentStop` (`proj-A/.claude/settings.json`). Also `env.CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS=1` (written in hardened mode too).

| # | Finding | Evidence |
|---|---|---|
| F7 | If the project helper is missing, the hook command **falls back to `$HOME/.claude/helpers/hook-handler.cjs`** (`[ -f "$D/…" ] \|\| D="${HOME}"`): a helper deleted from the project redirects to code in the user's HOME. Handed to INT3. | TEST (`proj-A/.claude/settings.json`) |
| F8 | The V2.0 §5 names `pre-task`, `post-task`, `pre-edit` do **not** appear in `settings.json`; the real names are `pre-bash`, `post-edit`, `route`, `session-*`, `subagent-*`. The ruflo-core plugin registers `modify-bash`, `modify-file` (PreToolUse), `post-command`, `post-edit`, `precompact-*`, `session-end --generate-summary true`. → SPK-R2. | TEST + CODE (`plugins/ruflo-core/hooks/hooks.json`) |
| F9 | `ruflo-core`'s PreToolUse hooks are named `modify-bash` / `modify-file`: they can probably **modify the tool input**. Their order relative to Deliver Floor's `bash-guard` and whether a modification can bypass the guard → SPK-R4 / DF2. | CODE (name) + ASSUMPTION (behaviour) |

### 3.5 Interaction with Deliver Floor's guards (the "risky settings" gate)

On a `settings.json` with two non-ruflo `PreToolUse` hooks (imitating `bash-guard`, `write-guard`) (`15-risky-settings.log`):

| Mode | Result | Guard hooks |
|---|---|---|
| default | **Stops**, writes nothing, exit 1 | 2 → 2 |
| `--keep-risky-settings` | Writes, keeps the guards | 2 → 2 |
| `--drop-risky-settings` | Writes, **deletes the guards** | 2 → **0** |

| # | Finding | Evidence | Reference |
|---|---|---|---|
| F10 | In **plugin mode**, Deliver Floor carries its hooks inside the plugin and writes only env/attribution to `settings.json` → ruflo `init` cannot touch these hooks. | CODE | `.refs/deliver-floor/scripts/install.sh:8,63` |
| F11 | In `install.sh --project` (copied-kit) mode, Deliver Floor writes its hooks into `<repo>/.claude/settings.json` → in this mode `ruflo init --drop-risky-settings` **removes** DF's `bash-guard`/`write-guard` protection (violates V2.1 Principle 3: gate bypass). | CODE + TEST | `install.sh:13,60`, `15-risky-settings.log` |

### 3.6 Plugins

| Plugin | Exists | Version @v3.84.2 | Note |
|---|---|---|---|
| `ruflo-core` | ✔ | 0.2.16 | MCP server (300+ tools) + hooks on 5 events |
| `ruflo-console` | ✔ | 0.52.1 | requires function hooks (`CLAUDE_CODE_ENABLE_FUNCTION_HOOKS`) |
| `ruflo-mods` | ✔ | 0.17.8 | "tighten-only tool checks", cost-tracker integration (description) |
| `ruflo-cost-tracker` | ✔ | 0.31.5 | → SPK-R3 |
| `ruflo-loop-workers` | ✔ | 0.3.7 | background workers → SPK-R2/R3 |

The repository has 49 plugins in total (`git ls-tree v3.84.2 plugins/`).

| # | Finding | Evidence |
|---|---|---|
| F12 | Ed25519 (`@noble/ed25519`) is used only for the plugin trust policy, transfer/store publishing, federation and the `verify` command; **no use resembling Execution Plan signing** was found. | CODE (`16-static-checks.log`) |

## 4. Gaps

| Gap | Change |
|---|---|
| GAP-023 | Stays RESOLVED; in addition plugin mode is floating (F5) → **GAP-040** |
| GAP-024 | Confirmed (F2): Node ≥ 20 |
| GAP-025 | ASSUMPTION → partial CODE (F12): no signing capability for plans; final decision in R4 |
| GAP-026 | **RESOLVED**: all three plugins exist (§3.6) |
| GAP-040 (new) | V2.1 §35.5 immutable snapshot ↔ plugin mode does not pin versions (F5). Proposal: plugin mode is not used **or** the marketplace is pinned to a specific commit + `RUFLO_MCP_SKIP_NPX=1` |
| GAP-041 (new) | Unknown flag fail-open (F6). Proposal: company-factory calls `init` from its own wrapper with a fixed argv list and **compares the resulting file list with the expected list** after the run (a write to HOME = failure) |
| GAP-042 (new) | V2.0 §5 hook names do not match the real names (F8) → SPK-R2 |
| GAP-043 (new) | In DF copied-kit mode `--drop-risky-settings` deletes the guards (F11). Proposal: (a) DF is supported only in plugin mode; (b) `--drop-risky-settings` is a **forbidden argument** in company-factory policy |
| GAP-044 (new) | Hooks falling back to HOME (F7) → INT3 |

## 5. Feature-flag decision

| Flag | Decision |
|---|---|
| `ruflo.install.mode` (new) | `cli-pinned` (default); `plugin` mode **off** until GAP-040 is closed |
| `ruflo.init.profile` (new) | Hardened profile only: `--minimal --no-global --no-skills-sh --no-signup --no-telemetry-prompt --no-mods --no-plugin-install --no-codex-detect --no-update`; `--drop-risky-settings` forbidden |
| `ruflo.hook.*` | All stay `false`; the hardened profile writes no hooks anyway (selectively enabled after R2) |

## 6. Proposed installation contract (awaiting approval → D-009)

1. Ruflo is installed **not** in the repository Deliver Floor manages but in company-factory's own working directory, under a separate OS user/container (INT3); it has no write access to the DF repository (R4 tests this).
2. Version: `ruflo@3.84.2` CLI, `npm ci` + lockfile; `init` with the hardened profile; `RUFLO_MCP_SKIP_NPX=1`.
3. After installation, the produced file list is compared with the expected 14-file list; any difference fails the installation.

## 7. Open questions / next step

- R2: whether the hooks really call an LLM — read `hook-handler.cjs` and the `ruflo-core` hook scripts, then run them against a fake provider.
- R3: where do `ruflo-cost-tracker` and `cost/attribution.js` get their token data?
- R4: the `modify-bash` / `modify-file` hooks and `.swarm/` state; does Ruflo have a write path into DF's `.work/` directory?
