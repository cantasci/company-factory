# SPK-R3 — Source of Cost / Token Reporting

| Field | Value |
|---|---|
| Status | DONE (code reading + R2 runtime evidence) |
| Wave | 2 |
| Depends on | SPK-R1, SPK-R2 |
| Reference pin | ruflo `v3.84.2` (`eb04a1d`) · `@claude-flow/cli@3.84.2` · deliver-floor `081a352` |
| Source requirement | V2.0 §6 (last paragraph), §13.3-13.4, §14.3 ("hook and worker costs are measured with separate labels"), §18.3 · V2.1 §32.1-32.8 |
| LLM spend | $0 |
| Evidence | Code references below; runtime evidence in `evidence/SPK-R2/06-daemon-worker.log`, docs in `evidence/SPK-R2/00-claude-code-hook-semantics.md` |

Path bases: `RF` = `.refs/ruflo/plugins` · `CLI` = `.refs/npm/cli/package/dist/src` · `DFK` = `.refs/deliver-floor/kit`.

**Method note (transparency):** a read-only sub-agent did the code reading; the main session spot-checked it. During the reading, `.refs/ruflo` was checked out 4 commits past the tag (`5af3913`). Those commits do not touch `plugins/` (`git diff --quiet v3.84.2 HEAD -- plugins/` → identical). The checkout was moved back to the pinned `eb04a1d`, and the line references below are valid for it.

## 1. Questions

1. Where do Ruflo's token and $ figures come from: provider response, transcript or estimate?
2. Where is the Ruflo ledger, what are its keys, and can a `job_id` be attached?
3. Are hook/worker costs labelled separately from the main agent?
4. Is there a per-call limit (max $ / max tokens)?
5. Where does Deliver Floor's `dl budget` get its numbers, and what does it enforce?
6. What conflicts with V2.1 §32 (single atomic ledger, reservations, hard limits, fail-safe)?

## 2. Method

Code reading of `RF/ruflo-cost-tracker`, `RF/ruflo-mods/hooks/cost`, `CLI/cost`, `CLI/services/{global-ai-budget,headless-worker-executor}.js`, `DFK/skills/deliver/bin/{dl,usage.mjs,run.mjs}` and `DFK/hooks/deliver/*`. The worker path was confirmed at runtime in SPK-R2 (fake `claude` envelope recorded verbatim).

## 3. Findings

### 3.1 Ruflo

| # | Finding | Evidence | Reference |
|---|---|---|---|
| F1 | `ruflo-cost-tracker` reads **Claude Code transcript JSONL** `message.usage` (assistant lines, `<synthetic>` skipped, deduplicated by `message.id\|requestId`). It also reads Codex rollouts and Grok `usage.json`. Tokens are what Claude Code logged from the API; nothing is estimated from character counts. | CODE | `RF/ruflo-cost-tracker/scripts/_ledger.mjs:62-87,95-238`; `scripts/track.mjs:45-92` |
| F2 | The tracker itself prints that the transcript "can under-count streamed output; /usage is authoritative". | CODE | `scripts/ledger.mjs:68` |
| F3 | $ = tokens × a **bundled, dated price table** (`data/prices.json`, `asOf` 2026-11-28; override `COST_PRICES`). It is not fetched; unknown models show as "unpriced". | CODE | `scripts/_pricebook.mjs:18-22,50-70`; `_prices.mjs:20-31` |
| F4 | Network only in opt-in scripts: `openrouter.mjs --yes` (openrouter.ai), `export.mjs --webhook`, `bench.mjs` (Anthropic/Gemini APIs). Every memory read/write falls back to `npx -y @claude-flow/cli@latest` when there is no local CLI (unpinned, registry). | CODE | `openrouter.mjs:16,32-44`; `export.mjs:114`; `bench.mjs:271,364`; `_npx.mjs:8-22`; `_ruflo-cli.mjs:8-12` |
| F5 | Plugin hooks: `SessionStart` copies the `openrouterApiKey` secret into `OPENROUTER_API_KEY`; `Stop` spawns `track.mjs` (always exit 0, 30 s timeout). No LLM call. | CODE | `ruflo-cost-tracker/hooks/hooks.json`; `scripts/ruflo-hook.cjs:53-75` |
| F6 | Ledger: one record per **session** in AgentDB namespace `cost-tracking`, key `session-<sessionId>`, under the project (`CLAUDE_FLOW_CWD`/cwd). Fields: `sessionId, cwd, startedAt, endedAt, byModel, byTier, total_cost_usd`. Only the newest top-level `*.jsonl` is read, so subagent transcripts in sub-directories are not summed (inference from the non-recursive read). | CODE | `track.mjs:37-43,94-127` |
| F7 | **No `job_id` or agent key exists anywhere** in the tracker. The only external knobs are `TRACK_NAMESPACE`, `TRACK_SESSION`, `TRACK_CWD`; a per-job namespace would be a workaround. | CODE | `track.mjs:8-14` |
| F8 | `ruflo-mods` cost ladder: 50/75/90/100 % → INFO/WARNING/CRITICAL/HARD_STOP toasts. Input = Claude Code's live session estimate (`session.measure` `e.cost.usd`), per session, reset on `/clear`. Its only enforcement is denying `agent.spawn` at HARD_STOP, and only if `costHardStop`/`hardStop` is set (manifest default `false`). It never blocks tool calls or turns and never changes the model. | CODE | `RF/ruflo-mods/hooks/cost/budget.ts:10-21`; `index.ts:30-31,47-61,76-95`; `RF/ruflo-mods/.claude-plugin/plugin.json:51-56` |
| F9 | `budget.json` lives in `.claude-flow/cost/` in the project and is documented as "project-writable, so … untrusted". An invalid file **turns the ladder off** (fail-open). The CLI writes it atomically (temp + rename). | CODE | `file.ts:6-13`; `CLI/cost/budget-file.js:6-12,105-111` |
| F10 | `attribution.jsonl` splits each turn's cost delta between `main` and subagent types, and per tool, **in equal shares** ("an estimate"). It is appended by read-then-rewrite with no lock, so lines can be lost under concurrency. No session id, worker flag or job id. | CODE | `attribution.ts:4-15,91-125`; `index.ts:133-137`; `RF/ruflo-mods/hooks/state.ts:109-121` |
| F11 | Worker usage (headless `claude --print`) is the `--output-format json` envelope: `usage.*` + `total_cost_usd`, a **client-side estimate** per the Claude Code docs. It is recorded in `~/.claude-flow/ai-budget-receipts.jsonl` labelled `workerType/model/permitId`. | TEST + CODE + DOC | `SPK-R2/06-daemon-worker.log`; `CLI/services/headless-worker-executor.js:358-395,815-822`; `global-ai-budget.js:17,275-278`; D8 |
| F12 | The worker launch fuse (1 concurrent, 2/h, 12/day) is the only **locked reserve/release** in Ruflo, and it counts launches, not $ or tokens. | CODE | `global-ai-budget.js:1-40,140-160` |
| F13 | Headless workers are spawned **without `--max-budget-usd` / `--max-turns`**. Callers that do pass `--max-budget-usd`: FableHarness (the advisor, $0.40 default), testgen `tdd-repair`, ruflo-console mission tools. No max-tokens parameter on any Claude call. | CODE | `headless-worker-executor.js:1095-1097`; `CLI/services/fable-harness.js:246-254`; `CLI/mcp-tools/testgen-tools.js:131,149-150`; `RF/ruflo-console/hooks/mission-guidance.ts:81` |
| F14 | There is **no "hook" cost label** anywhere. Hooks make no LLM call (R2 F1); their cost is the context they inject (R2 F15), which lands unlabelled in the main session's usage. | CODE (searched, not found) | — |

### 3.2 Deliver Floor

| # | Finding | Evidence | Reference |
|---|---|---|---|
| F15 | Subagent spend: the `SubagentStop` hook reads each subagent's own transcript (`agent_transcript_path`) and appends a `usage` line to `.work/<job>/events.log`. Claude Code helper forks without `agent_type` are skipped. | CODE | `DFK/hooks/deliver/subagent-log.sh:12-14,24-30` |
| F16 | Orchestrator spend: main transcript, sidechain lines excluded, only messages since `job.created`, written to `michael-usage.json`. | CODE | `DFK/skills/deliver/bin/usage.mjs:22-41,151-156` |
| F17 | $ = tokens × `settings.prices` (2× for fast mode). Under the code driver (`dl run`), `total_cost_usd` from `claude -p` JSON is used (`src=cc`). | CODE | `usage.mjs:44-67`; `bin/run.mjs:94-98`; `DFK/skills/deliver/config.json:85-97` |
| F18 | Scope is per DF job; role/card are parsed from the agent prompt by regex. "Owns the job" = the session transcript mentions the job id; without an owner, SubagentStop falls back to the first active job. | CODE | `usage.mjs:72-76`; `DFK/hooks/deliver/lib.sh:50-54,64-70`; `subagent-log.sh:8` |
| F19 | `dl budget` exits 1 (≥ 75 %), 2 (≥ 90 %), 3 (used up). Enforcement exists **only at "used up"**: `agent-guard` exits 2 on Agent dispatch, and the driver stops with exit 4. `dl next`/`stop-guard` only advise. Raising the budget is human-only. | CODE | `usage.mjs:115-118,166-171`; `agent-guard.sh:22-26`; `run.mjs:76-78,293-295,337`; `bash-guard.sh:88-89` |
| F20 | Fail-open: an unreadable transcript counts as 0 spend; `agent-guard` blocks only on rc == 3, so a crash returning 1/2 passes (and collides with the 75/90 % codes). `michael-usage.json` is read-modify-written without a lock. No `--max-budget-usd` is passed to role sessions. | CODE | `usage.mjs:23,154-156,171`; `run.mjs:73` |

## 4. Gaps

| Gap | Blueprint | Actual | Proposed update |
|---|---|---|---|
| GAP-022 | Factory Budget Controller is the single source (V2.1 §32.1) | Two more budgets: DF `dl budget` (per job, transcript estimate, enforces only at 100 %) and Ruflo's ladders (per session / per OS user) | **PROPOSED**: the factory ledger (INT2) is authoritative. DF's `dl budget` stays as an inner fuse that the adapter never raises; Ruflo's numbers are telemetry only. The adapter sets `settings.budget` below the factory reservation |
| GAP-050 | Single authority, per-job attribution | Ruflo: no `job_id`; launch counter; estimates (F6-F13) | Confirmed; the adapter attaches `job_id`/`execution_id` itself (`TRACK_NAMESPACE=job-<id>` only as a stop-gap label) |
| GAP-052 (new) | V2.1 §32.2-32.3 provider-reported, reconciled usage | Every available number is a **client-side estimate** (transcript usage × local price table, or `total_cost_usd`); the only billed source (OpenRouter) is manual | The ledger records `estimate` and `billed` separately; reconciliation against the provider's usage/billing API is a later phase (needs an admin key) |
| GAP-053 (new) | V2.0 §14.3 "hook and worker costs measured with separate labels" | Worker receipts are labelled (`workerType`) but kept in HOME, apart from session ledgers; hook cost = injected context, unlabelled; ruflo-mods attribution = equal-share estimate | The adapter measures: (a) each worker run as its own `execution_id` with `--max-budget-usd`; (b) hook context size (chars → token estimate) if `ruflo.hook.route` is ever enabled |
| GAP-054 (new) | V2.1 §32.5 USD / token / request / retry hard limits per call | No `--max-budget-usd` on workers or DF role sessions; no max-tokens anywhere | The adapter passes `--max-budget-usd` (and a turn limit) on every `claude -p` it starts; the reservation equals that cap |

## 5. Feature-flag decision

| Flag | Decision |
|---|---|
| `factory.budget.ledger` | stays `false` until INT2 |
| `factory.telemetry.learning` | stays `false`; Ruflo cost data may be read as telemetry only, never as the budget source |
| (new) `ruflo.cost_tracker.plugin` | `false`: plugin mode is off anyway (GAP-040); its `npx …@latest` fallback and its OpenRouter key copy are further reasons |

## 6. Open questions / next step

- INT2: ledger schema with `estimate_usd` / `billed_usd`, per-call reservation = `--max-budget-usd`, and a fail-safe pause when the meter (transcript or envelope) is unreadable (on the adapter side this fixes F20's "0 spend" behaviour).
- **Decision for the user:** is the provider billing API (Anthropic Admin usage/cost report) in scope for reconciliation? It needs an admin key and is outside the $0 phase.
