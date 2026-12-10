# Deliver Floor — findings from the company-factory spikes (draft upstream report)

| Field | Value |
|---|---|
| Status | **READY TO FILE** — the user files it (D-028); paste-ready texts in `filing/`. Fixes are decided together with the maintainer. |
| Target | github.com/cantasci/deliver-floor (public repository) |
| Pinned commit | `081a352968626a2c3fee7b40036ae813648e94c9` (`refs.lock`) |
| Found by | company-factory spikes SPK-DF1…DF4, SPK-R1, SPK-R4 (2026-12-07) |
| Evidence | `docs/spikes/SPK-*.md` and `evidence/SPK-*/` in the company-factory repository |

## Filing channel (to decide)

The repository is public. Findings 1-5 describe ways to pass Deliver Floor's gates without doing the work, so a public issue discloses them before a fix exists. Options:

1. **Private security advisory** (GitHub → Security → Advisories → *New draft advisory*): visible to maintainers only until published. Recommended for findings 1-5.
2. **Public issues**: fine for findings 6-10 (hardening and design notes).
3. Both: one private advisory for 1-5, public issues for 6-10.

Filing needs the GitHub CLI or the web UI: `gh` is not installed on this machine (`brew install gh`, then `gh auth login`).

## Summary

| # | Finding | Impact | Evidence type | Spike |
|---|---|---|---|---|
| 1 | Forged suite pass: an unsealed `.work/suite-passes.json` record makes `verify-all` report PASS without running the suite | Mandatory tests skipped; result sealed as PASS | TEST + CODE | DF2 F4-F5 |
| 2 | A missing seal file passes `check_seals` | Seal-protected state can be edited after deleting the seal | CODE | DF2 F6-F7 |
| 3 | Guards match only Bash / Edit / Write / Agent tools; MCP tool calls are not checked | Any MCP server that runs commands (e.g. Ruflo `terminal_execute`) bypasses every DF guard | TEST + CODE | R4 F5-F8 |
| 4 | `bash-guard` is regex-based: 16 of 33 forbidden command texts pass | Human-only and agent-forbidden `dl` commands reachable | TEST | DF4 F4-F5 |
| 5 | `write-guard` does not resolve a symlink in the last path component | Writes escape the worktree (e.g. to `board.json` or the main checkout) | TEST + CODE | DF4 F7 |
| 6 | An agent may write into any card's worktree, not only its own | Cross-card interference; caught later, if at all, by scope checks | TEST + CODE | DF4 F6 |
| 7 | The `mkdir` lock is taken over after 2 minutes without an owner check or fencing | Two writers can run at once on a slow operation | TEST + CODE | DF4 F2 |
| 8 | Copied-kit install: guard hooks live in `<repo>/.claude/settings.json`, where other tools can remove them | e.g. `ruflo init --drop-risky-settings` removes `bash-guard` / `write-guard` | TEST + CODE | R1 F11 |
| 9 | Test-strength settings (`suite_runs`, `merge_verify`, `qa_verify_full`, `suite_reuse`, `verify_full`) are agent-writable via `dl jobset` | Mandatory tests can be narrowed | CODE | DF3 §4 |
| 10 | After a merge only the suites rerun; QA and Reviewer verdicts stay bound to the card commit | Design note (V2.1 §34.3) | CODE | DF1 F12 |
| — | DF's own suite: 1,144 passed, 1 failed (`tests/run.sh:1211-1215`, right after the STALLED test) | Probably timing (a killed suite's straggler); not investigated | TEST | DF2 F1 |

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

### 6. Cross-card worktree writes
write-guard allows `"$jd"/wt/T-*/*` for any agent, so the T-01 agent could write `wt/T-02/src/b.ts`.
*Fix option:* allow only the agent's own card worktree (the card id is known from the dispatch).

### 7. Stale-lock takeover
A lock directory older than 2 minutes is removed by the next writer even if its holder still runs; the final `rmdir` can release another writer's lock; no fencing (`dl:164-173`). 12 parallel `jobset` calls were serialised correctly (12/12), so the issue is only with operations longer than 2 minutes.
*Fix options:* an owner file (pid + start time) checked before takeover; a fencing counter checked at commit.

### 8. Copied-kit guard hooks are removable
In `install.sh --project` mode the hooks are written into `<repo>/.claude/settings.json`; `ruflo init --drop-risky-settings` removed `bash-guard` and `write-guard` there. Plugin mode is not affected (hooks ship inside the plugin).
*Fix options:* `dl` refuses to run state-changing commands when its guards are not registered; document plugin mode as the safe default.

### 9. Agent-writable test knobs
`dl jobset` can change `suite_runs`, `merge_verify`, `qa_verify_full`, `suite_reuse`, `verify_full`, and the card verify command; these decide how much is tested.
*Fix option:* make these human-only after `frozen`, like the frozen hash.

### 10. Post-merge QA / Review
After `integrate`, only the suites rerun; QA and Reviewer verdicts remain bound to the card commit. company-factory handles this on its side (D-021: Ruflo advice + Michael's decision, ask the human when unsure). Listed here as a design note, not a defect.
