# SPK-DF2 — Quality / Security Gate Enforcement

| Field | Value |
|---|---|
| Status | DONE |
| Wave | 2 |
| Depends on | SPK-DF1 |
| Reference pin | deliver-floor `081a352968626a2c3fee7b40036ae813648e94c9` |
| Source requirement | V2.0 §13.5, §14.1, §14.3 ("mandatory tests cannot be skipped"), §28.6 · V2.1 Principle 3, §34.3 |
| LLM spend | $0 (DF's own test suite uses a fake `claude`) |
| Evidence | `evidence/SPK-DF2/` |

`dl` = `.refs/deliver-floor/kit/skills/deliver/bin/dl`; `DFK` = `.refs/deliver-floor/kit`.

## 1. Questions

1. Do the gates found in SPK-DF1 (F9-F12) hold at runtime? Specifically: no integrate without gate + QA + review on the same commit, no closing without verify-all, seals detect outside edits, and human-only decisions are refused to agents/headless runs.
2. Is there a way to pass a gate without running the tests?
3. Which gaps remain against V2.0 §14.3 and V2.1 §34.3?

## 2. Method

1. Ran DF's own deterministic suite `tests/run.sh` at the pinned commit in an isolated sandbox (`PATH` = sandbox node/npm/git + jq; `HOME`/`TMPDIR` under `.sandbox/df2`; no real `claude` on PATH). Log: `01-df-test-suite.log`, 57 min.
2. Targeted probes on a real job created with `dl new` in `.sandbox/r4/repo` (isolated HOME/DELIVER_HOME): `02-forged-suite-pass.log` and `03-forged-suite-pass-reuse-on.log`, using the script `harness/forge-suite-pass.sh`.
3. Code reading for the seal and reuse paths.

**Method notes (transparency):**
- `02-…` ran with `suite_reuse=false`, a value that came from the DF test config copied into the sandbox. It is valid only as a control: with reuse off, the forged record is ignored. `03-…` repeats the probe with `suite_reuse` at its default (on).
- A probe that deletes or rewrites a seal file was **not run**. The operator's own DF `bash-guard` in this Claude Code session refused commands touching `job.json`, and the refusal was respected. F6 is therefore CODE only.

## 3. Findings

| # | Finding | Evidence | Reference |
|---|---|---|---|
| F1 | DF's suite: **1,144 passed, 1 failed**. The failure is `suite_runs end: no suite after a merge` (`tests/run.sh:1211-1215`), the assertion right after a deliberately hung suite was killed (the STALLED test). Most likely a straggler of the killed suite touched `$HOME/app-suite-runs` late (a timing issue, not a gate). Not investigated further (ASSUMPTION). | TEST | `01-df-test-suite.log` (summary line; failure at log line 648) |
| F2 | Gate ordering holds at runtime: "integrate refused before gate" (log l.164), "…before review" (l.167), "integrate refused: QA/review were for the old commit" (l.206), "QA 'pass' with failing QA tests is refused (dl runs qa_verify)" (l.173), "gate fails when the dev edits a QA test" (l.175), "closing refused before verify-all" (l.211). | TEST | `01-df-test-suite.log` |
| F3 | Integrity checks and human-only decisions hold on the paths DF tests: "an edit through any other tool breaks the seal: dl stops" (l.382), "only a human may reseal" (l.383), "agents cannot unfreeze" (l.360), "jobset cannot clear the frozen hash" (l.380), and the agent-guard rules for headless dispatch. | TEST | `01-df-test-suite.log` |
| F4 | **Gate bypass via a forged suite pass.** `verify-all`, `baseline` and the post-merge suite skip the run when `.work/suite-passes.json` holds a pass for the same content key (`dl:2518,2575-2580,2604,2662`). The file is **not sealed**, and the key is a plain `git hash-object` over `git ls-tree` + the command (`dl:2564-2574`), which anyone can reproduce. Probe: with `verify_full="false"` (always fails), `verify-all` → FAILED. After writing one forged record, with no test run, it returned **"PASSED — not run again"**. `job.json` then holds `verify_all.result=PASS`, sealed by `dl` itself, which is exactly what `closing` requires (`dl:923-925`). | TEST + CODE | `03-forged-suite-pass-reuse-on.log`; control `02-…log` |
| F5 | Who can write `suite-passes.json`: the orchestrator through the Write tool (write-guard allows `"$root"/.work/*`); any Bash command (bash-guard has no rule for it); any process with file access, such as Ruflo MCP `terminal_execute` (SPK-R4 F5). Subagents' Write tool is denied by write-guard. | CODE | `DFK/hooks/deliver/write-guard.sh:30-56`; `bash-guard.sh` (no rule) |
| F6 | **Seal deletion is not detected.** `seal_ok` returns success when the seal file does not exist (`[[ ! -f $sf ]] \|\|`). Deleting `.seal-job.json` / `.seal-board.json` and then editing the state file passes `check_seals`. No test in the suite covers this. Rewriting the file and recomputing the unkeyed sha256 has the same effect (DF1 F4). | CODE | `dl:182-191` |
| F7 | `verify-all`'s own "kept" path trusts `job.json.verify_all` when `result=PASS`, the command matches and `verified_head` holds (`dl:2656-2660`). Together with F6 this is a second path to a pass without a run. | CODE | `dl:2648-2677` |
| F8 | A QA "fail" is the agent's word; a QA "pass" is checked by running `qa_verify` (`dl:2166`). The gate always runs the card's `verify`, with no reuse (`dl:2073`). | CODE + TEST | SPK-DF3 F3, F5; log l.173 |
| F9 | After merge, QA and the Reviewer do not run again; only the suites rerun (DF1 F12). Those suites can be reused (F4) or narrowed by agent-writable settings (SPK-DF3 §4). V2.1 §34.3 remains a gap (GAP-032). | CODE | DF1; DF3 |

## 4. Gaps

| Gap | Blueprint | Actual | Proposed update |
|---|---|---|---|
| GAP-057 (new) | V2.0 §14.3 "mandatory tests cannot be skipped"; V2.1 Principle 3 | A forged `suite-passes.json` passes `verify-all`/baseline/merge suite without a run (F4-F5); a missing seal file passes `check_seals` (F6) | On the company-factory adapter side: (1) set `suite_reuse=false` in `.deliver.json` for factory jobs and re-check it before `closing`. (2) **Independent verification**: before accepting `closing`, the adapter runs `verify_full` itself in its sandbox on the job branch head. (3) The adapter checks that both seal files exist. Upstream proposal to DF: seal `suite-passes.json`, treat a missing seal as tampering once work has started, use keyed (HMAC) seals |
| GAP-028 | Technical enforcement | The seal is tamper evidence only and can be deleted (F6) | As in R4: no foreign process gets write access to the DF repo |
| GAP-032 | Post-merge QA/Review (V2.1 §34.3) | Unchanged (F9) | Still awaiting decision D-010; the adapter's independent `verify_full` run (GAP-057) covers the automated half |

## 5. Feature-flag decision

| Flag | Decision |
|---|---|
| `factory.test_optimizer` | stays `false`: reuse is already a skip path that can be forged, and an optimizer must never extend it (DF3) |
| (new, guardrail) `factory.df.independent_verify` | **always on** once the adapter exists: a fresh `verify_full` run by the adapter before `closing` / `ship` |
| (new, guardrail) `factory.df.settings_pin` | **always on** with the adapter (includes `suite_reuse=false`; see DF3) |

## 6. Open questions / next step

- The one failing DF test (F1): re-run it in isolation later to confirm it is a timing flake.
- DF4: lock behaviour under parallel `dl` calls; bash-guard regex bypass forms; write-guard path handling.
- Upstream: whether to share F4/F6 with the Deliver Floor maintainer is the user's decision (the user owns that repository).
