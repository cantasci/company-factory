# SPK-R4 — State Ownership, Side Effects and Gate Bypass

| Field | Value |
|---|---|
| Status | DONE |
| Wave | 2 |
| Depends on | SPK-R1, SPK-R2 |
| Reference pin | `@claude-flow/cli@3.84.2` · ruflo `v3.84.2` (`eb04a1d`) · deliver-floor `081a352` |
| Source requirement | V2.0 §2.1, §13.5, §14.1 R-01, §14.3 ("Ruflo's direct state mutation is blocked") · V2.1 Principle 3, §31.3, §33.4-33.6 |
| LLM spend | $0 |
| Evidence | `evidence/SPK-R4/`, plus `evidence/SPK-R2/` (hook side effects) |

`CLI` = `.refs/npm/cli/package/dist/src`; `DFK` = `.refs/deliver-floor/kit`; `PH` = `.refs/ruflo/plugins/ruflo-core/scripts/ruflo-hook.cjs`.

## 1. Questions

1. Which state does Ruflo own, and where does it write (project, HOME, DF's `.work/`, git)?
2. Can Ruflo change Deliver Floor state or bypass a DF gate — through hooks, CLI, MCP tools or workers?
3. Do the `modify-bash` / `modify-file` hooks change tool input?
4. Does Ruflo sign Execution Plans (GAP-025)?

## 2. Method

1. Code reading: MCP tool modules that execute processes or write files; `init/settings-generator.js`; DF guard matchers (`DFK/hooks/hooks.json`, `DFK/settings.hooks.json`).
2. Runtime probe (`evidence/SPK-R4/harness/mcp-call.mjs`): a **real Deliver Floor job** was created with `dl new` in an isolated sandbox repo (`.sandbox/r4/repo`, isolated HOME/DELIVER_HOME). The Ruflo MCP server (`ruflo mcp start`, pinned CLI) was started in that repo with the `ruflo.env.profile` env, `DELIVER_HEADLESS=1` and the network trap. MCP `tools/call` requests went over stdio.
3. Hook/CLI side effects come from SPK-R2 (`diff -rq` of the project before/after; HOME listing).

**Scope limit (transparency):** a runtime write to `job.json` with a recomputed seal was **not run**. The operator's own Deliver Floor `bash-guard` in this Claude Code session refused the command (a registered active job exists on this machine), and the guard was respected, not worked around. That finding rests on code (unkeyed sha256, `dl:182-183`) plus the runtime proof that the same tool writes to `.work/` (F5).

## 3. Findings

### 3.1 State Ruflo owns and writes

| # | Finding | Evidence | Reference |
|---|---|---|---|
| F1 | Ruflo's durable state: `.swarm/*.db` (SQLite / AgentDB / ruvector), `.claude-flow/**` (config, data, sessions, metrics, policy, neural, logs, terminals), and per OS user `~/.claude-flow/` (AI budget, daemon queue, leases) and `~/.ruflo/` (consent, funnel caches). | TEST | `SPK-R2/01b`, `06`; `02-mcp-side-effects-in-df-repo.log` |
| F2 | Ruflo also writes files **it does not own**: the project's `.claude/helpers/*`, `.claude/proven-config.json`, `.claude/settings.json` (init); the global `~/.claude/settings.json` and `~/.claude/helpers/*` (SessionStart / CLI startup). | TEST + CODE | SPK-R2 F12, F14 |
| F3 | Hooks, CLI calls and the daemon wrote **nothing under DF's `.work/`** in any R2 run (no `.work` difference in `diff -rq`). The CLI has no code that refers to DF's `job.json` / `board.json` / `.work/` job state. | TEST + CODE | SPK-R2 §3.3 diff; search of `CLI` for DF paths → none |
| F4 | Starting the MCP server in a repo creates `.claude-flow/{terminals/store.json, policy/state.json, policy/ledger-anchors.json}` there (untracked, not in `.gitignore`). `terminals/store.json` keeps each `terminal_execute` **command and its full output**, so a secret printed by a command persists on disk. | TEST | `02-mcp-side-effects-in-df-repo.log` |

### 3.2 Paths that can mutate DF state or bypass a gate

| # | Finding | Evidence | Reference |
|---|---|---|---|
| F5 | MCP `terminal_execute` runs **any shell command** (`execSync`) in the project directory. The only input check is text length. In the probe it listed `.work/<job>/`, appended lines to `.work/<job>/events.log` and `plan.md`, and created a git commit. `dl status` showed nothing unusual (`events.log` and `plan.md` are not sealed). | TEST + CODE | `01-mcp-terminal-df-workdir.log`; `CLI/mcp-tools/terminal-tools.js:114-200` (`execSync` at 187) |
| F6 | `ruflo init` (default **and hardened**) writes `permissions.allow: ["mcp__claude-flow__*", "Bash(npx @claude-flow*)", "Bash(npx claude-flow*)"]`. That auto-approves all 400 Ruflo MCP tools in a Claude Code session. | TEST + CODE | `proj-A` and `proj-B2/.claude/settings.json`; `CLI/init/settings-generator.js:30`; `01-…log` (`tools/list -> count 400`) |
| F7 | Deliver Floor's guards match only `Bash`, `Edit\|Write\|MultiEdit\|NotebookEdit` and `Agent\|Task`. **MCP tool calls (`mcp__claude-flow__terminal_execute`, `…hooks_fast-apply`, `…github_pr_manage`) are not matched**, so `bash-guard`/`write-guard` never see them. With F6 they are not even prompted. So in a session that has both DF and the Ruflo MCP server, an agent can run `dl` human-only commands, write `job.json` and recompute its unkeyed seal, or forge a suite pass (SPK-DF2 F4) **without any DF guard firing**. | CODE + DOC + TEST (write path) | `DFK/hooks/hooks.json` matchers; F5; R2 D3 (hooks match by tool name) |
| F8 | `human_only` relies on `DELIVER_HEADLESS=1` being in the environment of the process that runs `dl`. The MCP server inherits the env it was started with: started from an interactive session (no `DELIVER_HEADLESS`), every MCP-run `dl` command counts as "human". | CODE | `dl:141`; F5 |
| F9 | Other mutating MCP tools: `github_pr_manage` (`merge`/`close` via `gh`), `hooks_fast-apply` (writes any existing file inside the project root, symlink-checked), memory/swarm/hive-mind stores (`.swarm`, `.claude-flow`). 27 MCP modules execute processes or write files. | CODE | `CLI/mcp-tools/github-tools.js:224-350`; `fast-apply-tools.js:22-80`; survey in §2 |
| F10 | Headless workers are autonomous `claude --print --permission-mode auto` sessions in the project directory (R2 F2-F4). Whether DF's plugin hooks load in such a worker depends on the user's plugin setup; the worker passes `--plugin-dir` for `ruflo-mods` only. Not tested (needs a real model). | CODE + ASSUMPTION | R2 F4; `CLI/mods/headless-plugins.js` |

### 3.3 `modify-bash` / `modify-file`

| # | Finding | Evidence | Reference |
|---|---|---|---|
| F11 | They do **not** modify tool input. The plugin shim calls `ruflo hooks modify-bash\|modify-file`, which are subcommands that do not exist in 3.84.2; the shim swallows the error and exits 0. It then prints `{"permission":"allow"}`, which has no documented effect and cannot override a deny (R2 F16). No Ruflo hook returns `updatedInput`. | CODE + DOC | `PH:632-637`; `CLI/commands/hooks.js` subcommand list; R2 D1-D4 |

### 3.4 Plan signing (GAP-025)

| # | Finding | Evidence | Reference |
|---|---|---|---|
| F12 | The CLI has no Execution Plan concept, no `plan_hash` and no plan signing. Ed25519 is used only for plugin trust, store publishing, federation and `verify` (R1 F12). The V2.1 §31.3 issuer `ruflo` cannot be Ruflo itself. | CODE (searched `plan_hash\|planHash\|signPlan\|execution[-_ ]?plan` → none) | `CLI/**` |

## 4. Gaps

| Gap | Blueprint | Actual | Proposed update |
|---|---|---|---|
| GAP-025 | Issuer `ruflo` signs plans with Ed25519 | Ruflo has no plan signing (F12) | **RESOLVED (proposal)**: company-factory's "planner shim" turns Ruflo's advice into a plan and signs it with a company-factory key held outside the Ruflo sandbox; `issuer` = `ruflo-advisor@company-factory` (INT1) |
| GAP-028 | Ruflo cannot mutate DF state (technical enforcement) | Guards are bypassable through MCP tools (F5-F8); the seal is unkeyed | Confirmed and widened. Required controls: (1) **Ruflo never runs in a DF session or with write access to a DF repo**: separate OS user/container and own workspace (D-009, INT3). (2) The Ruflo MCP server is never registered in a Claude Code session that runs DF. (3) Upstream proposal to DF: HMAC seal + a `PreToolUse` matcher for `mcp__.*` in its guards |
| GAP-055 (new) | V2.1 Principle 3 / §33.4 | `init` auto-approves `mcp__claude-flow__*` (F6); DF guards ignore MCP tools (F7) | company-factory's init wrapper removes these `permissions.allow` entries after `init` (part of the GAP-041 file check). DF-side proposal: a guard matcher for MCP tools |
| GAP-056 (new) | V2.1 §33.6 secret handling | `terminals/store.json` persists command output (F4); `.claude-flow/` appears untracked in the DF repo | Separate Ruflo workspace (no `.claude-flow/` in DF repos); `terminal_*` tools not exposed (INT3 tool allowlist); redaction scan over Ruflo state before any export |

## 5. Feature-flag decision

| Flag | Decision |
|---|---|
| (new, guardrail) `ruflo.mcp.in_df_session` | `false` (**immutable**): the Ruflo MCP server is never registered where DF runs |
| (new) `ruflo.mcp.tool_allowlist` | Only read-only advisory tools (e.g. `hooks_route`, `memory_search`) when the adapter calls Ruflo; `terminal_*`, `github_*`, `hooks_fast-apply`, `hooks_codemod` and every write/exec tool are denied |
| `factory.execution_plan_adapter` | stays `false`; plan signing lives in company-factory (GAP-025) |

## 6. Open questions / next step

- INT1: the signing shim (key custody, `issuer`) and a "Ruflo advice in, signed plan out" boundary where Ruflo's output is data, never commands.
- INT3: a separate OS user/container for Ruflo with read-only access to a snapshot of the repo; prove that `terminal_execute` there cannot reach the DF repo.
- Upstream proposals to Deliver Floor (optional): keyed seal, guard matcher for `mcp__*` tools, a sealed `suite-passes.json` (SPK-DF2).
