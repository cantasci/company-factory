# Gate bypasses in Deliver Floor (findings 1-5)

Found while integrating Deliver Floor into company-factory (spikes SPK-DF1…DF4, SPK-R1, SPK-R4), at commit `081a352968626a2c3fee7b40036ae813648e94c9`. Line numbers refer to that commit.

## Summary

| # | Finding | Impact | Evidence type | Spike |
|---|---|---|---|---|
| 1 | Forged suite pass: an unsealed `.work/suite-passes.json` record makes `verify-all` report PASS without running the suite | Mandatory tests skipped; result sealed as PASS | TEST + CODE | DF2 F4-F5 |
| 2 | A missing seal file passes `check_seals` | Seal-protected state can be edited after deleting the seal | CODE | DF2 F6-F7 |
| 3 | Guards match only Bash / Edit / Write / Agent tools; MCP tool calls are not checked | Any MCP server that runs commands (e.g. Ruflo `terminal_execute`) bypasses every DF guard | TEST + CODE | R4 F5-F8 |
| 4 | `bash-guard` is regex-based: 16 of 33 forbidden command texts pass | Human-only and agent-forbidden `dl` commands reachable | TEST | DF4 F4-F5 |
| 5 | `write-guard` does not resolve a symlink in the last path component | Writes escape the worktree (e.g. to `board.json` or the main checkout) | TEST + CODE | DF4 F7 |

## Details

### 1. Forged suite pass
`verify-all`, `baseline` and the post-merge suite skip the run when `.work/suite-passes.json` holds a pass for the same content key (`dl:2518, 2575-2580, 2604, 2662`). The file is not sealed, and the key is a plain `git hash-object` over `git ls-tree` plus the command (`dl:2564-2574`), so anyone can recompute it. Probe: with a verify command that always fails, `verify-all` → FAILED; after writing one forged record (no test run) it returned "PASSED — not run again", and `job.json` then held `verify_all.result=PASS`, sealed by `dl` itself. Writers: the orchestrator's Write tool (write-guard allows `"$root"/.work/*`), any Bash command (no rule), any process with file access. With `suite_reuse=false` the record is ignored (control run).
*Fix options:* seal or MAC the ledger; key the record with a secret the agents cannot read; or drop reuse for `verify-all`/post-merge.

### 2. Missing seal passes
`seal_ok` returns success when the seal file does not exist (`[[ ! -f $sf ]] ||`, `dl:182-191`). Delete `.seal-job.json` / `.seal-board.json`, edit the state file, and `check_seals` passes. `verify-all`'s "kept" path (`dl:2656-2660`) then trusts `job.json.verify_all`. The seal is also an unkeyed sha256, so rewriting the file and recomputing it has the same effect (DF1 F4).
*Fix options:* a missing seal after work has started = failure; a keyed seal (HMAC with a key outside the agents' reach).

### 3. MCP tools are not matched by the guards
`hooks.json` matchers cover `Bash`, `Edit|Write|MultiEdit|NotebookEdit` and `Agent|Task` only. In a session with an MCP server that runs commands, the agent can run `dl` human-only commands, write `job.json`, recompute the seal or forge a suite pass without a guard firing. Shown with Ruflo's `terminal_execute`: it wrote under `.work/<job>/` and made a git commit, and `dl status` showed nothing unusual. Because `human_only` checks `DELIVER_HEADLESS`, an MCP server started from an interactive session makes every `dl` call it runs count as "human" (`dl:141`).
*Fix options:* a PreToolUse matcher for `mcp__.*` that denies by default with an allowlist; a caller check in `dl` that does not depend on the environment.

### 4. bash-guard bypasses
Refused: literal forms, `bash -c "dl …"`, `env dl …`, `rm -rf .work`, direct `job.json` writes via `>`, `cp`, `open(…,'w')`, `writeFileSync`. Passed: quote splitting (`d''l reseal`), variable indirection, `xargs dl`, `eval`, command substitution, a script file; the same for agent-forbidden commands; `job.json` writes via string concatenation; `find .work -delete`; `ln -sf`. Full corpus: `evidence/SPK-DF4/01-bash-guard-corpus-results.tsv` (texts were passed to the guard as hook input and never executed). `dl` itself enforces only human-only commands, and only in headless runs (DF4 F5).
*Fix options:* enforcement inside `dl` (caller identity) rather than command-text matching; treat the guard as a second line only.

### 5. Symlink escape in write-guard
`canon_path` resolves symlinks only in the longest existing directory prefix. Writes to `wt/T-01/notes.json` (→ `../../board.json`) and `wt/T-01/readme-link.md` (→ the main checkout's `README.md`) were allowed; `ln -sf` passes bash-guard. The seal catches a `board.json` change later; a main-checkout write is not caught. (Whether Claude Code's Write tool follows the link is an assumption; Node's `fs.writeFile` does.)
*Fix option:* resolve the final component too (refuse if it is a link that leaves the worktree, or refuse links altogether).

Fixes to be agreed with the maintainer before implementation.
