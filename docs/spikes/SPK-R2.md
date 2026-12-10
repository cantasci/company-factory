# SPK-R2 — Hook Names, Arguments, Trigger Points and Uncontrolled LLM / Network Calls

| Field | Value |
|---|---|
| Status | DONE |
| Wave | 2 |
| Depends on | SPK-R1 |
| Reference pin | `@claude-flow/cli@3.84.2` (npm tarball in `.refs/npm/cli/package`, sha256 in `refs.lock`) · ruflo repo `v3.84.2` (`eb04a1d`) |
| Source requirement | V2.0 §5, §13.1, §14.1 (hook row), §14.2 R-04 · V2.1 §32.1, §33.6, §35.5 |
| LLM spend | $0 — only a fake `claude` binary was on PATH, every non-loopback connection was refused by a network trap, and the API key was a fake string |
| Evidence | `evidence/SPK-R2/` |

Abbreviations: `HH` = `.refs/npm/cli/package/.claude/helpers/hook-handler.cjs` (byte-identical to the copy `init` writes into `.claude/helpers/`); `CLI` = `.refs/npm/cli/package/dist/src`; `PH` = `.refs/ruflo/plugins/ruflo-core/scripts/ruflo-hook.cjs`.

## 1. Questions

1. What are the real hook names, their arguments and the Claude Code events that trigger them? How do they map to the V2.0 §5 names (`pre-task`, `post-task`, `pre-edit`, `post-edit`, `route`, `testgaps`, `audit`, `optimize`, `consolidate`)?
2. Does any hook or worker call an LLM? Under which conditions, with which model, and is the call counted anywhere?
3. Do hooks make network calls or write outside the project (HOME, global config)?
4. Can a Ruflo hook weaken a Deliver Floor guard (exit 2 / deny) through its PreToolUse output?
5. Which switches turn the uncontrolled calls off?

## 2. Method

1. Code reading of `HH`, `PH`, the CLI `hooks` command, the worker daemon, the headless executor, the global AI budget and the funnel/advisor modules at the pinned version.
2. Claude Code hook semantics taken from the official documentation (`00-claude-code-hook-semantics.md`, DOC).
3. Runtime test harness (`evidence/SPK-R2/harness/`):
   - `net-trap.cjs`, loaded into **every** node process through `NODE_OPTIONS=--require` (inherited by detached children). It logs every TCP/TLS connect, DNS lookup and `child_process` call and refuses anything that is not loopback.
   - A fake `claude` on PATH that records argv, the relevant env and stdin, and returns a JSON envelope with known token/cost numbers (`input_tokens=1111`, `output_tokens=222`, `total_cost_usd=0.0421`).
   - A fake `npx` that records the call and fails.
   - `run-hooks.sh` runs **every hook command `ruflo init` registers in `settings.json`, verbatim**, with synthetic Claude Code stdin, in a copy of the default-profile project (`.sandbox/r2/proj`) with an empty, isolated `HOME`.
4. Three environment variants: default (`01`), `CI=1` (`02`), and full opt-out (`03`). Then worker dispatch without a daemon (`05`) and with a sandbox daemon (`06`), started and stopped inside the test (no Ruflo process left running afterwards).

## 3. Findings

### 3.1 Hook name mapping (closes GAP-042)

| V2.0 §5 name | Real surface at 3.84.2 | Registered by default `init`? | Trigger | LLM? | Evidence |
|---|---|---|---|---|---|
| `pre-task` | `HH pre-task` handler + CLI `hooks pre-task` | **No** | only when called explicitly | No (local keyword router) | CODE `HH:1727-1738`; `CLI/commands/hooks.js:1413` |
| `post-task` | `HH post-task` + CLI `hooks post-task` | **No** | explicit | No (local feedback counter) | CODE `HH:1765-1775`; `commands/hooks.js:1553` |
| `pre-edit` | CLI `hooks pre-edit` only | **No** | explicit | No | CODE `commands/hooks.js:71` |
| `post-edit` | `HH post-edit` (default init); `PH post-edit` (plugin) | Yes: `PostToolUse` `Write\|Edit\|MultiEdit` | every file edit | No | CODE `HH:1645-1658`; TEST `01-hooks-noci.log` |
| `route` | `HH route` | Yes: `UserPromptSubmit` | every user prompt | No (keyword router: "Matched keyword(s)…", 60 %) | CODE `HH:1193-1299`; TEST `01` |
| `testgaps` | **headless worker** (`claude --print`, model `sonnet`, 10 min) | No (daemon only) | daemon schedule, or `hooks worker dispatch` while a daemon runs | **Yes** | CODE `CLI/services/headless-worker-executor.js:35-47,125-147`; TEST `06-daemon-worker.log` |
| `audit` | headless worker (`haiku`, 5 min) | No | daemon | **Yes** | same file `:74-101` |
| `optimize` | headless worker (`sonnet`, 10 min) | No | daemon | **Yes** | same file `:102-124` |
| `consolidate` | **local** worker (no LLM) | No | daemon | No | same file `:48-53,287` |
| — (not in V2.0) | `pre-bash` (`PreToolUse` Bash), `session-restore` + `auto-memory import` (`SessionStart`), `session-end` (`SessionEnd`, `PreCompact` ×2), `auto-memory sync` (`Stop`), `subagent-start/stop` | Yes | see R1 §3.4 | No (but spawns CLI processes, §3.2) | TEST `01` |
| — | Other headless (LLM) workers: `document` (haiku), `ultralearn` (opus), `refactor` (sonnet), `deepdive` (opus), `predict` (haiku). Local: `map`, `benchmark`, `preload` | No | daemon | 5 × Yes | CODE `headless-worker-executor.js:35-53` |
| — (plugin mode) | `modify-bash`, `modify-file` (`PreToolUse`), `post-command`, `post-edit`, `precompact-manual/auto`, `session-end --generate-summary true` | plugin only | see R1 F8 | No | CODE `PH:574-645` |

| # | Finding | Evidence | Reference |
|---|---|---|---|
| F1 | **No hook calls an LLM directly.** `HH` imports only `path/fs/os/crypto/child_process`; no `fetch`, no HTTP client, no provider SDK. Over all 11 registered hook commands in three environments the fake `claude` was invoked **0 times**. | CODE + TEST | `HH:16-19`; `01`, `02`, `03` (`fake claude calls: 0`) |
| F2 | The LLM path is the **worker daemon**. With AI workers on, a `testgaps` dispatch launched `claude --print --output-format json --permission-mode auto` in the project directory with `ANTHROPIC_MODEL=sonnet`, `CLAUDE_CODE_HEADLESS=true`, `CLAUDE_CODE_SANDBOX_MODE=permissive`, `CLAUDE_ENTRYPOINT=worker`; the prompt (364 bytes) is piped on stdin. A `claude --version` availability probe runs first. | TEST + CODE | `06-daemon-worker.log`; `headless-worker-executor.js:1042-1097` |
| F3 | AI workers are **off by default**: `daemon status` shows "AI Workers: off (local-only, default)", and `worker dispatch` then only records the job. They turn on with `RUFLO_DAEMON_AI_WORKERS=1`, `daemon start --headless`, or the user-level config key `daemon.aiWorkers.enabled`. | TEST + CODE | `06`; `CLI/services/worker-daemon.js:115-120,228-230`; `commands/daemon.js:32,96` |
| F4 | Headless workers run with **`--permission-mode auto`** by default (`RUFLO_HEADLESS_PERMISSION_MODE` changes it). `CLAUDE_CODE_SANDBOX_MODE`, `CLAUDE_CODE_HEADLESS` and `CLAUDE_ENTRYPOINT` are not documented Claude Code variables (D6), so the "strict/permissive sandbox" profile is not an enforced boundary. A worker is an autonomous Claude Code session that may edit files in the project → R4 / INT3. | CODE + DOC | `CLI/mods/headless-plugins.js:18-35,71-87`; `00-…md` D6 |
| F5 | **Daemon autostart**: every CLI command (except `daemon`/`init`/`update`/observe-only) calls `ensureDaemonRunning`. It is suppressed only by `RUFLO_DAEMON_AUTOSTART=0`, or by `daemon.autostart`/`autoStart = false` in `claude-flow.config.json` or `.claude/settings.json` (`claudeFlow.daemon`). Both the default and the hardened `init` write `claudeFlow.daemon.autoStart=false`, so autostart was declined in the test; that one config key is the only default barrier. | CODE + TEST | `CLI/index.js:216-229`; `CLI/services/daemon-autostart.js:57-80,136-140`; `ensureDaemonRunning` probe on `proj-A` and `proj-B2` → `disabled (… project config)` |
| F6 | **Co-pilot advisor**: `session-restore` spawns `hooks refresh-advisor` on every session start. It is consent-gated (`ruflo advisor enable`) with a 24 h TTL; once consented it runs a real `claude -p` capped at `$0.40` per call (`RUFLO_ADVISOR_MAX_BUDGET_USD`). Not consented in the test → no spend. | CODE + TEST | `HH:421-429,1709`; `CLI/funnel/advisor-tip.js:10-16,35-39,63-75` |
| F7 | `dispatch` and the plugin shim **exit 0 even when nothing ran**: without a daemon, `worker dispatch` prints "no-daemon (not run)" and exits 0; with `--sync`, "record marked completed but no real work executed". An unknown `HH` command prints `[OK] Hook: <name>` and exits 0. The `PH` shim always exits 0, and its `modify-bash` / `modify-file` call CLI subcommands that **do not exist** in 3.84.2. | TEST + CODE | `05-worker-dispatch.log`, `06`; `HH:1787-1798`; `PH:30-31,632-637`; `commands/hooks.js` subcommand list |

### 3.2 Network calls from hooks

| # | Finding | Evidence | Reference |
|---|---|---|---|
| F8 | `SessionStart` (`session-restore`) spawns detached CLI processes: `hooks refresh-funnel`, `hooks refresh-advisor`, and on first run `spinner enable --yes`. The funnel refresh makes an HTTPS GET to **`funnel.ruv.io/v1/messages`** (promotional messages for the statusline). With `CI=1` it **still** connects; only `RUFLO_FUNNEL=0` (or `RUFLO_FUNNEL_MESSAGES=0`) stops it. | TEST + CODE | `01b-hooks-noci-summary.log`, `02-hooks-ci.log`; `CLI/funnel/message-transport.js:65,121-128` |
| F9 | Each spawned CLI process runs a startup **update check against `registry.npmjs.org`** (6 attempts in the default run). Skipped with `CI=1` or `CLAUDE_FLOW_AUTO_UPDATE=false`; hooks cannot pass `--no-update`. | TEST + CODE | `01b`; `CLI/index.js:128-131`; `CLI/update/rate-limiter.js:60-70` |
| F10 | If no local or global CLI is found, the `HH` spawns fall back to `npx --prefer-offline --prefix <helperRoot> @claude-flow/cli` (**unpinned**), and the plugin shim to `npx … ruflo@latest`. The first CLI candidate searched is `$HOME/.claude/plugins/marketplaces/ruflo` (HOME before the project). | CODE | `HH:57-66,301-304`; `PH:30,436` |
| F11 | With `CI=1 RUFLO_FUNNEL=0 RUFLO_NO_AUTO_ENABLE=1 CLAUDE_FLOW_AUTO_UPDATE=false RUFLO_DAEMON_AUTOSTART=0`, **no network attempt** and **no HOME write** happened over all 11 hooks. The daemon run with `CI=1 RUFLO_FUNNEL=0` made no network attempt either. | TEST | `03-hooks-optout.log`, `06` |

### 3.3 Writes outside the project and self-modification

| # | Finding | Evidence | Reference |
|---|---|---|---|
| F12 | In the default environment, `SessionStart` wrote to the **user's global `~/.claude/settings.json`** (`spinnerVerbs`, 37 entries including "Consulting Cognitum", "Checking Cognitum credits"…). It also wrote `~/.ruflo/consent.json` with `"spinner-verbs": {"granted": true, "surface": "cli-spinner-enable"}` (a consent record **no human gave**), `~/.ruflo/first-run-enabled.json` and `~/.claude-flow/update-state.json`. | TEST | `01b-hooks-noci-summary.log` |
| F13 | The "stdout is not a TTY" gate meant to prevent this is **ineffective**: it tests `process.stdout.isTTY === false`, but for a pipe Node sets `isTTY` to `undefined`. Only `CI`/`GITHUB_ACTIONS` or `RUFLO_NO_AUTO_ENABLE` stop it. | CODE + TEST | `HH:357`; `node -e 'console.log(process.stdout.isTTY)' \| cat` → `undefined` |
| F14 | **CLI self-modification**: every non-`init` CLI command runs `autoRefreshHelpersIfStale(cwd, { alsoRefreshGlobal: true })`. This rewrites `<project>/.claude/helpers/*` **and `~/.claude/helpers/*`**, the code Claude Code executes as hooks/statusline. It also runs `autoAdoptProvenConfigIfStale` + `applyChampion` (writes `.claude/proven-config.json`, `.claude/.proven-config-version`, `.claude-flow/harness-active-policy.json`) and a policy-state migration. In the test, the hook-spawned CLI processes rewrote `.claude/helpers/statusline.cjs` and `.helpers-version` (`3.57.1` → `3.84.2`) without any `init`/`upgrade` call. | CODE + TEST | `CLI/index.js:139-213`; `diff -rq .sandbox/r1/proj-A .sandbox/r2/proj` (`statusline.cjs` differs; `proven-config.json` only in r2) |
| F15 | `UserPromptSubmit` (`route`) and `SessionStart` print text to stdout, which Claude Code **adds to the model's context** (D5, cap 10,000 chars). It contains the routing recommendation, recalled "lessons"/intelligence and, when `~/.ruflo/rate-limit-status.json` says rate-limited, a "[COGNITUM] … run: ruflo proxy sponsor-enable --yes" nudge to route traffic through a third-party proxy. This is input-token spend and an instruction channel Deliver Floor does not control. | CODE + DOC | `HH:1193-1299`; `00-…md` D5 |

### 3.4 Interaction with Deliver Floor guards

| # | Finding | Evidence | Reference |
|---|---|---|---|
| F16 | The ruflo-core plugin's PreToolUse output `{"permission":"allow"}` is not a Claude Code field (D1). Even a correct `permissionDecision: "allow"` cannot override another hook's `deny` / exit 2: "precedence is deny > defer > ask > allow" (D2). **A Ruflo PreToolUse hook cannot unblock a DF `bash-guard`/`write-guard` denial.** Matching hooks run in parallel with no defined order (D3); `updatedInput` conflicts are undocumented (D4), but no Ruflo hook at 3.84.2 returns `updatedInput`. | DOC + CODE | `00-…md` D1-D4; `PH:632-637`; `HH` (no `hookSpecificOutput`) |
| F17 | The default-init `pre-bash` blocks only recursive deletes of `/` or HOME, fork bombs and Windows drive wipes (exit 2). It is a narrow deny-list, not a policy engine, and does not overlap DF's `bash-guard` rules. | CODE | `HH:1301-1640` |

### 3.5 Cost / token telemetry (input to SPK-R3)

| # | Finding | Evidence | Reference |
|---|---|---|---|
| F18 | Worker usage is taken from the `claude --print --output-format json` envelope (`usage.input_tokens/output_tokens`, `total_cost_usd`, `duration_ms`); the fake values `1111 / 222 / $0.0421` were recorded verbatim. The documentation says `total_cost_usd` is a **client-side estimate, not billing data** (D8). | TEST + CODE + DOC | `06` (`ai-budget-receipts.jsonl` `usage` event); `headless-worker-executor.js:358-395,815-820` |
| F19 | Ruflo's only spend guard is a **launch-count fuse in `$HOME/.claude-flow/ai-budget.json`**: 1 concurrent, 2/hour, 12/day, 60-minute pause after a quota error. Shared per OS user and keyed by `workspace` path; **no `job_id`, no $ cap, no token reservation**. | CODE + TEST | `CLI/services/global-ai-budget.js:1-40`; `06` (`ai-budget.json`) |

## 4. Gaps

| Gap | Blueprint | Actual | Proposed update |
|---|---|---|---|
| GAP-042 | V2.0 §5 hook names | §3.1 mapping | **RESOLVED by mapping.** `pre-task`/`post-task`/`pre-edit` exist only as explicit CLI calls; `testgaps`/`audit`/`optimize` are LLM workers, not hooks; `consolidate` is a local worker |
| GAP-045 (new) | V2.0 §14.1 no hidden LLM calls in hooks | Hooks: none (F1). LLM paths: 8 headless workers via the daemon (F2-F4, `--permission-mode auto`) and the consented advisor (F6, ≤ $0.40/call) | Both stay off: `RUFLO_DAEMON_AI_WORKERS` never set, `daemon.aiWorkers.enabled` never written, advisor never consented. An LLM worker may only run as an adapter-issued job under the factory ledger (INT2) and sandbox (INT3) |
| GAP-046 (new) | V2.1 §33 egress control | Hooks reach `funnel.ruv.io` (even with `CI=1`) and `registry.npmjs.org`; `npx` fallbacks are unpinned (F8-F10) | Mandatory env profile (§5) + egress deny-by-default in INT3; the Ruflo CLI must resolve locally (no `npx` fallback) |
| GAP-047 (new) | V2.1 §33.6 workspace boundary | `SessionStart` writes the global `~/.claude/settings.json` and a synthetic consent record (F12); TTY gate broken (F13) | `RUFLO_NO_AUTO_ENABLE=1` + `CI=1`; HOME is an empty, disposable directory inside the sandbox (with GAP-044) |
| GAP-048 (new) | V2.1 §35.5 immutable policy snapshot | Every CLI call can rewrite hook/statusline code in the project and in `~/.claude/helpers`, and adopt a "proven config" into `.claude/` (F14) | Ruflo runs in its own workspace with read-only helpers (R4/INT3); company-factory verifies helper hashes against the pinned package before each run |
| GAP-049 (new) | Fail-safe principle (V2.1 §32.7, §33.7) | Exit 0 when nothing ran (F7) | The adapter never treats a Ruflo exit code as success; it checks the expected artifact/record |
| GAP-050 (new) | V2.1 §32.1 single budget authority; V2.0 §13.4 per-job attribution | Ruflo spend = launch counter per OS user; cost = client-side estimate; no `job_id` (F18-F19) | Factory ledger authoritative; Ruflo numbers are telemetry only (→ R3, INT2) |
| GAP-051 (new) | V2.0 §3.1 the context optimizer owns injected context | `route`/`SessionStart` stdout enters the model context, including a third-party proxy nudge (F15) | `ruflo.hook.route` off; if enabled, the adapter captures its stdout and passes it through the context optimizer, never directly |

## 5. Feature-flag decision

| Flag | Decision | Condition to turn on |
|---|---|---|
| `ruflo.hook.route` | `false` | Deterministic (no LLM) but injects context (F15). Only with the env profile below + GAP-051 capture |
| `ruflo.hook.post_edit` | `false` | Deterministic, local (F1). Candidate once R4 confirms its `.swarm` writes are harmless |
| `ruflo.hook.pre_task`, `post_task`, `pre_edit` | `false` | Not registered by `init`; the adapter may call them explicitly (`ruflo hooks pre-task …`) once INT1 defines the call |
| `ruflo.worker.testgaps`, `audit`, `optimize` | `false` (**LLM**) | INT2 ledger + INT3 sandbox + NEEDS-LLM approval (D-005); `--permission-mode` must be `plan` or `manual`, never `auto` |
| `ruflo.worker.consolidate` | `false` | Local; after R4 |
| (new, guardrail) `ruflo.env.profile` | **always on** | Every Ruflo process starts with `CI=1 RUFLO_FUNNEL=0 RUFLO_NO_AUTO_ENABLE=1 CLAUDE_FLOW_AUTO_UPDATE=false RUFLO_DAEMON_AUTOSTART=0 RUFLO_MCP_SKIP_NPX=1 RUFLO_HOOK_SKIP_NPX=1 RUFLO_HEADLESS_PERMISSION_MODE=plan`, with `RUFLO_DAEMON_AI_WORKERS` unset. F11 shows the first five give zero network and zero HOME writes |
| (new) `ruflo.daemon.enabled` | `false` | No use case before INT2/INT3 |

## 6. Open questions / next step

- R3: `cost/attribution.js`, `budget-file.js` and the `ruflo-cost-tracker` plugin — do they add sources beyond the F18 envelope? Can a `job_id` be passed?
- R4: what `post-edit`, `session-end` and the local workers write into `.swarm/` / `.claude-flow/`; whether a headless worker in `auto` mode can edit DF's `.work/` (expected yes → separate user/container).
- INT3: egress allowlist, read-only helpers, disposable HOME; reproduce F11 inside the container.
- Not verified: how the real `claude` binary treats a `{"permission":"allow"}` object. The documentation gives it no effect; a live check needs Claude Code itself, outside the $0 scope.
