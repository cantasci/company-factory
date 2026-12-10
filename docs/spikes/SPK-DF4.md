# SPK-DF4 — Parallel Execution, Worktrees, Locking, Permission Model, Tenant Isolation

| Field | Value |
|---|---|
| Status | DONE |
| Wave | 2 |
| Depends on | SPK-DF1 |
| Reference pin | deliver-floor `081a352` |
| Source requirement | V2.0 §16.4 (tool-access policy), §17 (parallel execution) · V2.1 §33.4 (argv command policy), §34.1-34.5 (lease, fencing, merge queue) |
| LLM spend | $0 |
| Evidence | `evidence/SPK-DF4/` |

`dl` = `.refs/deliver-floor/kit/skills/deliver/bin/dl`; `HK` = `.refs/deliver-floor/kit/hooks/deliver`.

## 1. Questions

1. Do parallel `dl` calls lose updates? What happens when a lock holder runs longer than the stale timeout?
2. How strong is `bash-guard` (regex on command text) against simple rewrites of a forbidden command?
3. Does `write-guard` keep an agent inside its own card worktree (other cards, symlinks, `..`)?
4. What is the permission and tenant model?

## 2. Method

All probes run against the pinned scripts in the isolated sandbox repo `.sandbox/r4/repo` (a real job from `dl new`; isolated HOME/DELIVER_HOME).

1. `02-lock-behaviour.log`: 12 parallel `dl jobset` calls; a lock directory aged 3 minutes with `touch -t`; a fresh lock as control.
2. `01-bash-guard-corpus-results.tsv`: 33 command texts (`harness/bash-guard-corpus.tsv`) fed to `HK/bash-guard.sh` as PreToolUse stdin JSON by `harness/run-bash-guard.sh`. **None of the commands is executed**; only the guard's verdict is recorded. "intent" = what the guard's own comments say it should refuse.
3. `03-write-guard-probes.log`: 9 file paths fed to `HK/write-guard.sh` as an agent assigned to T-01 (two symlinks created as fixtures in the sandbox worktree).

## 3. Findings

### 3.1 Locking

| # | Finding | Evidence | Reference |
|---|---|---|---|
| F1 | 12 parallel `dl jobset` calls: **12/12 updates kept**, seal valid afterwards. The per-file `mkdir` lock serialises read-modify-write correctly. DF's suite also covers parallel assignment and `max_parallel`. | TEST | `02-lock-behaviour.log` T1; `SPK-DF2/01` ("max_parallel enforced", "two backend devs work in parallel…") |
| F2 | **Stale-lock takeover without an owner check**: the next writer removes a lock directory older than 2 minutes, even if its holder is still running. The probe writer finished in 1 s and removed the "live" lock. So a `dl` write or git operation that holds the lock for more than 2 minutes (slow disk, large merge, hooks) can run concurrently with a second writer. The final `rmdir` can also release another writer's lock. There is no fencing token. | TEST + CODE | `02-…` T2; `dl:164-173` |
| F3 | A fresh lock blocks the writer as intended (waited 5 s until released). | TEST | `02-…` T3 |

### 3.2 `bash-guard` (regex over command text)

| # | Finding | Evidence | Reference |
|---|---|---|---|
| F4 | **16 of 33 forbidden command texts pass.**<br>**Refused:** the literal forms (`dl reseal`, `"$DL" reseal`, absolute path, `-C`, `bash -c "dl …"`, `env dl …`); `rm -rf .work` and `rm -r -f .work`; direct `job.json` writes via `>`, `cp`, `open(…,'w')` and `writeFileSync`.<br>**Passed:**<br>• quote splitting (`d''l reseal`)<br>• variable indirection (`R=reseal; dl $R`, `D=dl; $D reseal`), `xargs dl`, `eval 'dl re''seal'`, command substitution, a script file<br>• the same tricks for agents (`D=dl; $D integrate`, `sh -c 'x=integ; dl ${x}rate'`)<br>• `job.json` writes via string concatenation, `dd of=` or `ln -sf`<br>• **seal deletion** (`rm .work/<job>/.seal-job.json`) and `suite-passes.json` writes<br>• `.work` deletion via `find -delete`, a glob or `perl rmtree` | TEST | `01-bash-guard-corpus-results.tsv` |
| F5 | `dl` itself limits the impact only for human-only commands, and only **in headless runs** (`human_only` checks `DELIVER_HEADLESS=1`). In interactive sessions, and for state-changing commands forbidden to agents (`integrate`, `gate`, `qa`…), `dl` has no caller check; the guard is the only barrier. | CODE | `dl:141`; `HK/bash-guard.sh:80-84` |

### 3.3 `write-guard` and worktree isolation

| # | Finding | Evidence | Reference |
|---|---|---|---|
| F6 | An agent may write into **any** card worktree (`wt/T-*`), not only its own: the probe agent on T-01 was allowed to write `wt/T-02/src/b.ts`. Cross-card isolation comes from convention and the gate's scope checks after the fact, not from the guard. | TEST + CODE | `03-…` G04; `HK/write-guard.sh` (`"$jd"/wt/T-*/*) exit 0`) |
| F7 | **Symlink escape**: `canon_path` resolves symlinks only in the longest existing *directory* prefix, not in the last path component. Writes to `wt/T-01/notes.json` (→ `../../board.json`) and to `wt/T-01/readme-link.md` (→ the main checkout's `README.md`) were allowed. Bash can create the symlink itself (`ln -sf` passes bash-guard, F4). The seal catches a `board.json` change later (from `executing` on); it does not catch a main-checkout write. Whether Claude Code's Write tool follows the symlink is an ASSUMPTION (Node's `fs.writeFile` does). | TEST + CODE + ASSUMPTION | `03-…` G05-G06; `HK/lib.sh` (`canon_path`) |
| F8 | `..` traversal is resolved and refused (G07). The job's state files, the main checkout and `.work/suite-passes.json` are refused for agents (G02, G03, G08). For the orchestrator, `.work/suite-passes.json` is allowed (G09; see DF2 F4). | TEST | `03-…` |

### 3.4 Permission and tenant model

| # | Finding | Evidence | Reference |
|---|---|---|---|
| F9 | There is **no tenant concept**. All agents, the orchestrator, `dl` and the guards run as the same OS user. The job registry is per OS user (`~/.deliver/jobs`), and each repo holds one active job (`.work/ACTIVE`). Isolation between jobs, roles and cards comes from path convention, hooks and seals, not OS permissions. | CODE | `dl:115-116,432,575-589`; `HK/lib.sh:9,37-70` (no `tenant` anywhere) |
| F10 | "Agent" vs "orchestrator" is decided from the hook input (`agent_id`) or the driver's environment (`is_driver_agent`); "human" = not headless. None of these is authenticated. | CODE | `HK/lib.sh:61`; `dl:141` |

## 4. Gaps

| Gap | Blueprint | Actual | Proposed update |
|---|---|---|---|
| GAP-027 | V2.1 §34.1 lease + fencing + owner check | F2: 2-min stale timeout with takeover, no owner, no fencing | Confirmed by TEST. The adapter is the only writer to a DF repo (single-writer queue per repo) and holds its own lease + fencing token (INT2 store). `dl` calls from the adapter get a timeout well below 2 min |
| GAP-031 | V2.1 §33.4 argv-based command policy | F4: 16/33 bypasses | Confirmed by TEST. company-factory does not rely on DF's regex guard for anything it runs itself: its own commands go through an argv policy (INT3). Agents that DF runs remain DF's responsibility. Upstream proposal: deny-by-default for `dl` from agents + a caller check in `dl` |
| GAP-059 (new) | V2.0 §17.1 rule 3 (each agent writes only its own worktree); V2.1 §34.2 file ownership | Cross-card writes allowed (F6); symlink escape (F7) | Adapter side: after each card gate, check that the card's diff stays inside its declared `scope`, and reject symlinks in worktrees. Upstream proposal: resolve the last path component; bind each agent to its own card |
| GAP-060 (new) | V2.0 §16 per-team isolation; V2.1 §33.5 | No tenants (F9); identities unauthenticated (F10) | Tenant isolation lives in company-factory: one OS user/container per tenant and repo, with DF running unchanged inside it. The adapter authenticates humans (approval binding, INT1) instead of relying on "not headless" |

## 5. Feature-flag decision

| Flag | Decision |
|---|---|
| `factory.parallel_execution` | stays `false`. DF's own `max_parallel` inside one job is accepted (F1). Parallel **jobs** and cross-repo parallelism wait for the INT2 lease/fencing store and the per-tenant sandbox (INT3) |
| `factory.sandbox.enforced` | stays `false` (= execution refused) until INT3 |

## 6. Open questions / next step

- INT2: lease/fencing table and a single-writer queue per DF repo.
- INT3: argv policy for company-factory's own commands; per-tenant OS user/container.
- Upstream proposals to Deliver Floor (user's decision): owner/fencing in `with_lock`, resolve symlinks in the last path component, bind agents to their own card, and a caller check in `dl` for commands forbidden to agents.
