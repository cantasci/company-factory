# SPK-DF1 — Task Lifecycle and State Transition Points

| Field | Value |
|---|---|
| Status | DONE (code reading); runtime verification in DF2 |
| Wave | 1 |
| Depends on | — |
| Reference pin | deliver-floor `081a352968626a2c3fee7b40036ae813648e94c9` |
| Source requirement | V2.0 §13.2, §14.1 (R-01), §17.1, §17.3, §22 · V2.1 Principle 1, §34.3 |
| LLM spend | $0 |

Abbreviation: `dl` = `.refs/deliver-floor/kit/skills/deliver/bin/dl` (2,998 lines, bash).

## 1. Questions

1. Where is task/job state kept in Deliver Floor, and who can write it?
2. Which states exist, and in which functions and under which conditions are transitions guarded?
3. When is a worktree created, and when is it removed?
4. Which commands move the BA → Lead → Developer → QA → Reviewer flow forward?
5. How do the V2.0 §17.3 execution states and §22 pause/cancel/resume/checkpoint map onto it?

## 2. Method

At the pinned commit, `dl`, `run.mjs`, `kit/settings.hooks.json` and `kit/hooks/deliver/{write,bash}-guard.sh` were read. Nothing was run here (runtime verification with the existing `tests/` suite happens in DF2).

## 3. Findings

### 3.1 State store and ownership

| # | Finding | Evidence | Reference |
|---|---|---|---|
| F1 | Durable state lives in **local files**: `<repo>/.work/<JOB>/job.json`, `board.json`, `events.log`; active job in `<repo>/.work/ACTIVE`; machine registry `~/.deliver/jobs/<id>` (repo path). No DB, no HTTP API, no service process. | CODE | `dl:115-116`, `dl:195-211`, `dl:432`, `dl:575-589` |
| F2 | `dl` describes itself as the "deterministic half": board, phase transitions, worktrees, gate, review and merge live in this script, not in the LLM. | CODE | `dl:2-5` |
| F3 | Concurrency: `with_lock` = `mkdir`-based directory lock (`.work/.lock-<name>`), 0.1 s polling; **a lock older than 2 min is treated as stale and removed**; no owner check, no fencing token. | CODE | `dl:164-173` |
| F4 | Integrity: after every write, an **unkeyed sha256** `.seal-*` file is written for `job.json` / `board.json`; every `dl` command checks it, exits 7 on mismatch, and only a human can accept the change with `dl reseal`. This is *tamper evidence*, not *tamper prevention*: a process that can write to the file system can rewrite the file and the seal together. | CODE | `dl:180-191`, `dl:2880` |
| F5 | Additional protection through Claude Code hooks: `write-guard` refuses agent writes to `job.json` / `board.json` / `.work/<job>/*`; `bash-guard` refuses `dl reseal\|unfreeze\|abort\|budget raise\|tracker switch` and deleting `.work`. These hooks run **only inside a Claude Code session**; they do not apply to an external process such as Ruflo. | CODE | `kit/settings.hooks.json`, `write-guard.sh:35-50`, `bash-guard.sh:59-62,86-109` |
| F6 | `bash-guard` decides with **regex over the command text** (e.g. `grep -Eq "${dl_re}(unfreeze\|reseal…)"`). V2.1 §33.4 says this is not enough → handed to DF4/INT3. | CODE | `bash-guard.sh:88-89` |
| F7 | `jobset` can change only the keys `stack, roles, assumptions, areas, settings`; `phase`, gates, frozen hashes and PR state change only through their own guarded commands. | CODE | `dl:957-990` |
| F8 | Human decisions (`abort`, `phase --force`, `reseal`, `unfreeze`, `retry`…) are refused by `human_only` when `DELIVER_HEADLESS=1`. There is no authentication; "human" = a non-headless session + bash-guard. | CODE | `dl:141`, `dl:2922` |

### 3.2 Job phases (12) — `cmd_phase` guards

`PHASES="intake shaping readiness awaiting_clarification planning awaiting_plan_approval executing integrating closing awaiting_pr_merge done aborted"` (`dl:157`). All transitions are in `cmd_phase` (`dl:857-955`):

| Target phase | Precondition (code) | Reference |
|---|---|---|
| `shaping` | from `intake`/`awaiting_clarification`; BMad enabled | `dl:866-872` |
| `readiness` | shaping finished; roles valid | `dl:873-878` |
| `planning` | roles valid; human inputs present/deferred; `readiness.mjs check` = 0; architecture written; **baseline suite green**; on entry `readiness.json` is **frozen** by sha256 | `dl:887-904`, `dl:934-939` |
| `executing` | after planning; human approval if `gates.plan` is on; `validate.mjs` board valid; board sealed on entry | `dl:908-915`, `dl:932` |
| `integrating` | all cards merged/archived; no merge-check or stack-test debt | `dl:916-922` |
| `closing` | `verify_all.result == PASS` **and** job branch head is the verified head | `dl:923-925` |
| `awaiting_pr_merge` | only via `dl ship` | `dl:926` |
| `done` | `shipped == true` | `dl:927` |
| `aborted` | only via `dl abort` (human_only); card worktrees + ACTIVE cleaned up, branches kept | `dl:2921-2930` |

`--force` is human-only (`dl:860`).

### 3.3 Card states (6) — allowed transitions

`STATES="ready running review merged blocked archived"` (`dl:156`). `dl card <id> state` allows only: `running→review`, `ready→blocked`, `running→blocked`, `review→blocked`, `blocked→ready`, `ready→archived`, `blocked→archived` (`dl:1864-1868`).

| Transition | Sole authorised command | Condition | Reference |
|---|---|---|---|
| `ready → running` | `dl wt add` | phase `executing`; dependencies merged; BA spec exists; `attempts < max_attempts`; `running < max_parallel`; role seat free — **all atomic under the `assign` lock** | `dl:1628-1662` |
| `running → review` | `dl gate` (or `dl card state review`) | gate log written | `dl:2091` |
| `review → merged` | `dl integrate` | gate PASS + QA pass + every reviewer's approve **on the same commit SHA**; integration worktree clean; `--no-ff` merge; conflict → exit 3 | `dl:2441-2472` |
| `blocked → ready` | `dl card state ready` / `dl card retry` (human) | — | `dl:1864`, bash-guard |

### 3.4 Binding evidence to a commit (directly relevant to V2.1 §34.3)

| # | Finding | Evidence | Reference |
|---|---|---|---|
| F9 | `gate_holds`: a gate stays valid only at the HEAD where it passed, or later if **only `qa_scope` files** changed since. | CODE | `dl:228-234` |
| F10 | `dl qa` requires the gate to hold at the current commit; `dl review` requires gate + QA pass at the **same head**; `dl integrate` requires all three at the same head. When code changes, old evidence is invalid. | CODE | `dl:2124-2125`, `dl:2246-2248`, `dl:2449-2456` |
| F11 | After merge, the card's component suite reruns on the job branch (`run_merge_suite`); on the last card the full suite runs (`verify_full`). For `closing`, `verify-all` must PASS at the job branch's current head. | CODE | `dl:2473-2511`, `dl:2512`, `dl:923-925` |
| F12 | After merge **QA and Reviewer do not rerun**; only the automated suite reruns. V2.1 §34.3 says "after merge QA re-evaluates and the Reviewer inspects the final diff" → GAP-032. | CODE | `dl:2441-2511` |

### 3.5 Worktree lifecycle

| Event | Where | Reference |
|---|---|---|
| On job creation: branch `job/<id>` + worktree `.work/<id>/wt/_integration` | `cmd_new` | `dl:575-577` |
| On card assignment: `.work/<id>/wt/<T-xx>` + branch `job/<id>--T-xx` (assignment under the lock, worktree outside it; assignment rolled back on failure) | `cmd_wt add` | `dl:1664-1703` |
| QA's separate worktree `wt/<T-xx>-qa` (`settings.qa_early`) | `cmd_wt qa` | `dl:1704-1717` |
| After merge, card worktree removed, **branch kept** | `cmd_integrate` | `dl:2471` |
| `dl wt rm`, `dl cleanup [--all]`, `dl abort` | | `dl:1718-1724`, `dl:2803`, `dl:2928` |

This satisfies V2.0 §17.1 rules 1-3 and 6 (code evidence); rule 5 (conflict detection) is met at merge time with exit 3.

### 3.6 Role flow

| Stage | Role (kit agent) | Command that advances it | Note |
|---|---|---|---|
| intake → readiness | BA (`business-analyst`) | `dl readiness`, `dl clarify` (human) | Questions are asked only at the start |
| planning | Lead (`lead`) cuts the cards; BA writes `specs/T-xx.md` per card | `dl card add`, `dl validate`, `dl phase executing` | `wt add` refuses without a spec (`dl:1643-1645`) |
| executing | Dev (`backend/frontend/database/mobile-dev`) | `dl wt add` → `dl gate` | Past `max_attempts` only a human `retry` |
| executing | QA (`qa-tester`) | `dl wt qa`, `dl qa-join`, `dl qa pass\|fail` | Gate FAILs if the dev changes `qa_scope` files |
| executing | Reviewer (`reviewer`, + specialist / blind) | `dl review approve\|changes --by` | All of a card's `reviewers` must approve the same head |
| integrating → done | Michael (orchestrator) | `dl integrate`, `dl verify-all`, `dl ship`, `dl pr` | |

`dl run` (`run.mjs`) executes the decision-free steps of the executing phase in code instead of the LLM orchestrator; the stated rationale is that on large jobs 60 % of tokens were spent in the orchestrator (`run.mjs:3-5`, DOC).

## 4. V2.0 / V2.1 mapping

### 4.1 V2.0 §17.3 execution states ↔ Deliver Floor

| V2.0 | Deliver Floor equivalent | Match |
|---|---|---|
| `QUEUED` | card `ready` | ✔ |
| `VALIDATING` | none (no plan validation; `validate.mjs` validates the board) | ✘ in adapter |
| `RESERVED` | none (no budget reservation) | ✘ in adapter |
| `RUNNING` | card `running` / `review` | ✔ |
| `PAUSING` / `PAUSED` / `RESUMING` | **none**. Closest: `dl checkpoint` (session boundary) and card `blocked` | ✘ GAP-030 |
| `COMPLETED` | card `merged`, job `done` | ✔ |
| `FAILED` | card `blocked` (attempts exhausted) | ~ |
| `CANCELLED` | job `aborted` (human); card `archived` | ~ |

V2.0 §17.3 says "execution states must be kept separate from the Deliver Floor task lifecycle" → this separate state machine belongs in the **company-factory adapter**; it is reflected into DF only through `dl` commands.

### 4.2 Checkpoint difference

`dl checkpoint` can be taken only when no card is `running`/`review` and records `{phase, merged, events, at}`; its purpose is to end a headless session at a safe point (`dl:388-405`). It is **not** the V2.0 §22.4 checkpoint (`execution_id`, `base_commit_sha`, `context_version`, `completed_stages`, `budget_consumed`…) → GAP-029.

## 5. Gaps

| Gap | Blueprint | Actual | Proposed update |
|---|---|---|---|
| GAP-020 | DF API / state machine | F1, F2 | **Confirmed** (PRELIMINARY → CODE). The adapter touches DF only through a `dl -C <repo> …` subprocess |
| GAP-021 | Card states | §3.3 | **Confirmed**; mapping in §4.1 |
| GAP-015 | Roles | §3.6 | Role mapping: V2.0 Developer → 4 stack devs; add Lead to the V2.0 policies; Researcher/Architect/Summarizer/Test Optimizer do not exist in DF → Ruflo side |
| GAP-027 (new) | V2.1 §34.1 lease + fencing token + owner check | F3: mkdir lock, 2-min stale, no owner/fencing | The DF lock is enough for a single local machine; distributed lease/fencing in the adapter layer, DF calls behind a single-writer queue |
| GAP-028 (new) | V2.1 Principle 3 "Ruflo cannot mutate state" (technical enforcement) | F4-F5: unkeyed seal; hooks only inside Claude Code | The Ruflo process must run as a separate user/sandbox without write access to `.work/` (R4, INT3). An HMAC seal can be proposed to DF |
| GAP-029 (new) | V2.0 §22.4 checkpoint schema | §4.2 | Execution checkpoint in the adapter; the DF checkpoint is only a "safe point" signal |
| GAP-030 (new) | V2.0 §22.1 pause / §22.3 resume | DF has no pause | Pause = adapter stops new `wt add` / agent launches + `dl checkpoint` once running cards finish. Interrupting a running agent does not exist in DF |
| GAP-031 (new) | V2.1 §33.4 argv-based policy | F6: bash-guard regex | DF4 / INT3 |
| GAP-032 (new) | V2.1 §34.3 QA + Reviewer again after merge | F11-F12: only the suite reruns | At card level the rule is already "same commit"; for the **job branch's final diff** the adapter either adds an extra QA/Review step before `closing` or the gap is accepted (decision needed) |
| GAP-018 | Missing execution states | §4.1 | `AWAITING_APPROVAL`, `SECURITY_HOLD`, `PAUSED` in the adapter state machine |

## 6. Feature-flag decision

| Flag | Decision | Rationale |
|---|---|---|
| `factory.execution_plan_adapter` | stays `false` | No adapter yet; DF has no plan concept |
| `factory.parallel_execution` | stays `false` | DF's own `max_parallel` + role-seat check suffices; no V2.1 lease/fencing (GAP-027) |
| (new) `factory.df.pause_via_adapter` | `false` | Until GAP-030 is resolved |

**Deterministic default flow** = DF's own `dl` flow (with the guards above) — even with company-factory disabled, gates stay bound to the same commit.

## 7. Open questions / next step

- **Decision needed (GAP-032):** is a separate post-merge QA/Review round on the job branch's final diff mandatory?
- DF2: verify by **running** `tests/run.sh` and the fake `claude` (`tests/fake-claude.mjs`) that F9-F12 really cannot be skipped.
- DF4: behaviour of the F3 lock under parallel `dl` calls; `bash-guard` regex bypass attempts.
- R4: whether Ruflo writes any file under `.work/` or `.git`.
