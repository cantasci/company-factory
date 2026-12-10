# Product Skeleton Plan

Started 2026-12-08, after the spikes (D-002) and the user's decisions D-019…D-025.

## Rules

1. Code enters the product only as **verified code**: a module is promoted from a spike prototype (or written new) together with its acceptance tests. The prototypes under `evidence/` stay as evidence and are not imported.
2. Every capability stays **off** behind its flag (`config/flags.json` = `docs/FEATURE-FLAGS.md`, kept in step by a test). A module flag can be turned on only after its registry entry is marked `verified`, and only while the master switch is on. Guardrails cannot be overridden.
3. Order: first the safety substrate that every later capability depends on (contract, ledger, runtime security, Deliver Floor adapter, Ruflo adapter, approvals), then the V2.0 optimization modules (context, tests, routing, retry), each behind its flag. This is V2.1 §38's hardening order applied before V2.0 Phases 1-7 are switched on, which D-019 (V2.1 wins) allows.
4. Runtime: TypeScript on Node ≥ 22.18 with built-in type stripping (no build step); `tsc --noEmit` for type checking; `node:test` for tests; Postgres in Docker for durable state (D-006).

## Layout (V2.0 §26, adapted)

V2.0 §26 says its layout is a target that may be adapted after the reference projects are inspected. The adaptation:

| V2.0 §26 | Here | Why |
|---|---|---|
| `contracts/` | `contracts/` | Same: JSON Schemas (execution plan now; telemetry event, checkpoint, approval later) |
| `adapters/deliver-floor/`, `adapters/ruflo/` | `src/adapters/deliver-floor/`, `src/adapters/ruflo/` | Same role; Deliver Floor is a CLI + files, not an API (GAP-020) |
| `optimization/{context,testing,routing,budget,retry,…}` | `src/budget/` now; `src/optimization/*` later | The ledger is substrate, not optimization; optimization modules come after the substrate |
| `execution/{state,checkpoint,worktree,locking,cancellation}` | `src/execution/` | Lease + fencing (SPK-INT2 F13), pause/cancel in the adapter (GAP-030) |
| `approvals/` | `src/approvals/` | Approval binding (SPK-INT1), approver table + keys (D-023) |
| `policies/` | `config/` (flags now; versioned policies later) | One place for operator configuration |
| `telemetry/` | `src/telemetry/` | Events + reconciliation against local usage records (D-024) |
| — | `src/flags/`, `src/contract/`, `src/security/` | Flag registry; plan contract and standard errors; sandbox, argv policy, egress, redaction, incident (SPK-INT3) |
| `tests/{contract,integration,security,concurrency,recovery,regression}` | `tests/<area>/` | Same idea; one folder per area |

## Slices

| Slice | Content | Source | Phase | Status |
|---|---|---|---|---|
| S1 | Repository base; flag registry with guardrails and a doc-sync test; JCS; plan hash/sign/verify; standard error | SPK-INT1, FEATURE-FLAGS | 8 | **done** 2026-12-08: 20/20 tests, `tsc` clean |
| S2 | Postgres store: migrations for ledger, plan registrations (replay), leases; ledger and replay store on Postgres | SPK-INT1 replay, SPK-INT2 (Postgres run) | 8-9 | **done** 2026-12-08: 40/40 on Postgres 17.12 (`evidence/SKELETON-S2/01-tests-postgres.log`), `tsc` clean |
| S3 | Runtime security: argv policy, container runner (`--entrypoint`), egress proxy, redaction, incident hold | SPK-INT3 (Seatbelt + container) | 10 | **done** 2026-12-08: 97/97 with Postgres + Docker (`evidence/SKELETON-S3/03-tests-full-after-review.log`), `tsc` clean; 13 prototype defects and 11 review findings fixed (SPK-INT3 §7) |
| S4 | Deliver Floor adapter: `dl` driver; preflight (guard hooks pin D-022, settings pin, seal presence); independent `verify_full`; lease + fencing around `dl` writes; post-merge decision protocol (D-021) | SPK-DF1…DF4, SPK-INT2 F13 | 11 | **done** 2026-12-08: 132/132 with Postgres + Docker (`evidence/SKELETON-S4/04-tests-full-after-review.log`), `tsc` clean; independent review R1-R12 fixed (S4 notes) |
| S5 | Ruflo adapter: pinned plugin install from a local marketplace + file-list check (D-020); env profile; **MCP tool gate** hook and its spike on plugin-mode tool names (GAP-055) | SPK-R1, R2, R4 | 10-11 | **done** 2026-12-08: 149/149 (`evidence/SKELETON-S5/04-tests-full.log`); attack scenarios in the S5 notes |
| S6 | Approvals: plan/action-hash binding, one-time use, revocation; `approvers` and `signing_keys` tables, Keychain-wrapped private keys (D-023) | SPK-INT1 | 12 | planned |
| S7 | Adapter API (V2.1 §31.5), telemetry, reconciliation (D-024), operations (SLO, backup/restore drills) | V2.1 §31.5, §36 | 13 | planned |
| S8+ | Optimization modules (context, test optimizer, model router, retry), each behind its flag; cache and memory efficiency with cache measurement (D-042) | V2.0 §3, Phases 1-7 | 1-7 | after S1-S7 |

## S8 scope: cache and memory efficiency (D-042, 2026-12-09)

Goal: the same work with fewer tokens written to the prompt cache. Never fewer QA, review or safety steps.

| Lever | What | Where it is changed |
|---|---|---|
| Stable prefix | agent definitions, role cards, tool lists byte-identical across calls; the changing part (card, diff) last | Deliver Floor files (together with the user, D-025) |
| Warm reuse | follow-up work on the same card continues the running agent instead of a cold spawn | Deliver Floor playbook (D-025) |
| Handoff from memory | a short structured handoff (card spec, decisions, files) instead of re-reading the repository | Deliver Floor playbook (D-025); company-factory supplies the plan context |
| Cache lifetime | compact before long breaks | the user's habit |
| Fixed session load | plugins and rules loaded per project | the user's own setup (company-factory never touches `~/.claude`) |
| Measurement | cache writes, cache reads and hit rate per execution, from the local usage records (D-024) | company-factory telemetry |

Acceptance: measured before and after on the same job type; the mandatory tests and the review steps unchanged.

## Commands

```bash
npm test                     # all tests; Postgres- and Docker-backed tests are skipped (not passed) without them
scripts/test-full.sh         # the same with a throw-away Postgres container and the Docker sandbox tests; optional log file argument
npm run typecheck            # tsc --noEmit
```

## S2 notes

- `db/migrations/NNN_*.sql` are applied in order under an advisory lock; each applied file's sha256 is recorded and a changed file is refused (`MIGRATION_CHANGED`). Applied migrations are never edited; changes go into a new file.
- Tests added beyond the spike vectors: concurrent registration of the same plan (exactly one non-idempotent), 10 plans racing for one `execution_id` (exactly one wins), 5 concurrent migration runners, lease release with a stale token, and `fenced_writes` as append-only.

## S3 notes

- `src/security/`: `argv.ts` (command policy, `definePolicy`), `workspace.ts` (path boundary), `git.ts` (read-only git: `-c` hardening, submodules ignored, fail-closed repository-config allowlist), `runner.ts` (`Runner`: flag check → incident gate → argv policy → network/git preflight → gate again → container or Seatbelt run with timeout, output limit, process-tree kill, cancellation; one command at a time per workspace), `egress.ts` (allowlist proxy), `redact.ts`, `incident.ts` (`SafetyStore` on Postgres, migration `003`).
- New setting `factory.sandbox.backend` (default `container`). `factory.sandbox.enforced` stays off and unverified: the last V2.1 §33.8 item ("prompt injection cannot bypass tool authorization") is the MCP tool gate, slice S5.
- Tests that need a capability the registry does not yet allow use `tests/support/flags.ts`, which marks named modules verified in memory only; a test checks that the real defaults refuse execution (`SANDBOX_DISABLED`).
- Promotion found 13 defects in the SPK-INT3 prototype (P1-P13) and an independent review found 11 more in the first product version (R1-R11); all are fixed with tests, several with negative controls that show the attack working outside the runner. Details: `docs/spikes/SPK-INT3.md` §7.
- Migration `003` was changed after its first test runs (review R7: the hold row refuses DELETE/TRUNCATE). It had been applied only to throw-away test schemas, never to a kept database; from here on it is frozen like `001`/`002`.
- Evidence: `evidence/SKELETON-S3/01-tests-full-first-run.log` (84/85, a wrong test; kept), `02-tests-full.log` (85/85), `03-tests-full-after-review.log` (97/97). One outbound TCP connection attempt happened during development (recorded in `evidence/README.md`).
- Open, recorded as gaps: GAP-063 (real repositories with keys outside the git config allowlist, e.g. Git LFS, are refused until S4 decides), GAP-064 (revocation list enforced by the credential broker, S6/S7), GAP-065 (clearance verifier, S6).

## S4 notes

- `src/adapters/deliver-floor/`: `state.ts` (read-only DF state: `.work/ACTIVE`, `job.json`, `board.json`, seals; a missing seal is tampering), `pins.ts` (settings pin; guard-hooks pin in plugin and copied-kit mode, D-022), `git-tree.ts` (trusted git reads; a commit copied from the object store — no checkout, filters, `export-ignore`, replace refs or lazy fetch), `simple-command.ts`, `job-pin.ts` (the branch and `verify_full` pinned in the adapter database at approval), `verify.ts` (independent `verify_full` through the S3 Runner; append-only results), `dl.ts` (the adapter's own `dl` calls: allowlist, pinned `dl` hash, headless, isolated env, 90 s timeout, lease + fencing, repository git config checked), `post-merge.ts` (D-021 decision table; bound to the head read from git), `preflight.ts` (all checks; any violation → SECURITY_HOLD). Migration `004` (`df_job_pins`, `df_verifications`, `post_merge_decisions`, all append-only). `config/df-pin.json` from `scripts/df-pin.ts` on the reference DF (081a352, 0.25.1).
- Tests use real DF jobs made by the pinned `dl` in an isolated sandbox (own `HOME`/`DELIVER_HOME`), changed only through `dl` commands. Tampered states are synthetic directories `dl` never touches: the operator's DF `bash-guard` refused a direct `job.json` edit during the S4 probes, and that refusal was respected (`evidence/README.md`).
- Each check with an attacker in mind has a negative control where the alternative is real: `git archive` drops `export-ignore` files, a checkout runs smudge filters, plain git honours replace refs, a DF `PASS` claim on a failing commit.
- "Unsure" in D-021 = confidence below 0.80, confirmed by the user (D-031) and held as a versioned, audited policy (`policy_versions`).
- Migration `004` was amended once after its first test runs (review R1: `df_job_pins`); it had been applied only to throw-away test schemas and is frozen from now on.
- Evidence: `evidence/SKELETON-S4/01-tests-full.log` (120/120, before the container verify test existed), `02-tests-full.log` (121/121), `03-tests-full-after-review-first-run.log` (131/132, a test-fixture mistake; kept), `04-tests-full-after-review.log` (132/132).

### Independent review of S4 (2026-12-08)

A separate reviewer (code and threat model only) found 12 items. Each was turned into a test first; "failed first" means the test failed or hung on the code before the fix.

| # | Finding | Before the fix | Fix |
|---|---|---|---|
| R1 | `verify_full` and the branch came from agent-writable `job.json`; DF's seal is unkeyed, so job.json + seal can be rewritten together and the verification pointed at an easy command or another branch | Reasoned; test added with the fix | `df_job_pins`: branch and `verify_full` pinned at approval; the verification uses the pin and refuses a job.json that differs (`VERIFY_PIN_MISMATCH`); preflight can check the pin too |
| R2 | A chain of in-tree symlinks (`d/l1 -> ..`, `l2 -> d/l1/..`) climbed out of the fresh copy | Failed first (reviewer also confirmed by running) | Every link resolved component by component after all links exist |
| R3 | The size limit counted each distinct blob once, but it is written once per path (disk bomb) | Failed first | Size counted per path |
| R4 | `refs/replace/*` changed what was copied; a missing object could trigger a lazy fetch through repository-configured transports | Failed first (replace refs) | `GIT_NO_REPLACE_OBJECTS`, `GIT_NO_LAZY_FETCH`, `protocol.allow=never` |
| R5 | A guard registration counted with a tiny `timeout` or `async`; settings `env` (PATH, NODE_OPTIONS …) could defeat the guards; `allowManagedHooksOnly` ignored; a plugin `installPath` anywhere counted | Failed first (fixtures with the new rules) | Exact handler object (type, command, timeout 10); env keys that change how the guards run are violations; `allowManagedHooksOnly` is a violation; installPath must be inside the Claude config's `plugins/` |
| R6 | A timed-out `dl` whose detached child held the pipes made the call hang forever | Hung first | Pipes closed from this side after a 2 s grace on exit/timeout |
| R7 | `dl` runs git in the agent-writable repository with its config and hooks | Reasoned; test added | Repository git config checked against the S3 allowlist before every `dl` write; `dl`'s git with hooks and fsmonitor off, no global/system config |
| R8 | Fencing was checked before the `dl` call only | Failed first | Lease re-checked after the call; a lost lease is reported (`LEASE_LOST_DURING_DL`) |
| R9 | `PostMergeStore.record` compared two caller-supplied strings | Reasoned; test updated | `record` reads the head from `refs/heads/<branch>` itself |
| R10 | `null`/odd JSON shapes crashed (`TypeError`) instead of failing closed; `gitDirOf` threw past the error contract | Failed first | Shape checks; preflight turns any unexpected error into a violation; `VERIFY_HEAD_UNKNOWN` |
| R11 | `lstat` then `read` could be raced with a symlink swap | Reasoned | `O_NOFOLLOW` open, checked on the descriptor; the hashed bytes are the parsed bytes |
| R12 | Case-collision key not Unicode-normalised | Reasoned (failed closed already) | NFC + lower case |

Not changed, stated: DF's seal stays unkeyed (an upstream matter, GAP-028); `dl` itself runs on the host as the pinned trusted tool (GAP-068); the preflight result is a point in time, so the flow (S7) re-runs it right before verify and ship.

## After S4: user decisions D-031…D-035

- D-031: the post-merge threshold is a versioned policy (`src/policy/store.ts`, migration 005); decisions record the policy version.
- D-032 / GAP-067: the pinned Deliver Floor is to be installed (`scripts/df-install-pinned.sh`, dry run by default; `--apply` after the user's go). Before-install evidence: `evidence/GAP-067/01-before-install.json` (installed 0.25.0: guard hooks equal the pin, `dl` differs).
- D-033 / GAP-066: lockfile-bound dependency install in the independent verification (npm). Full run 140/140: `evidence/SKELETON-S4/05-tests-full-d031-gap066.log`.
- D-034 / GAP-068: S7 blocker; no production sandbox claim before S7.

## S5 acceptance conditions (D-035)

1. Ruflo version and commit pinned (refs.lock: v3.84.2 / `eb04a1d`, npm `ruflo@3.84.2`, `@claude-flow/cli@3.84.2`).
2. Every Ruflo feature company-factory uses is proven by a real test (no feature taken from documentation alone).
3. The MCP tool gate is an allowlist: an unknown tool is refused by default.
4. Every tool call is bound to the execution plan, the approval scope and the capability policy.
5. MCP arguments are untrusted input (validated per tool; never interpreted as instructions or shell).
6. Timeout, cancellation, retry and audit behaviour are tested.
7. Signing stays with company-factory (Ed25519, SPK-INT1) unless Ruflo's support is proven.
8. The report shows the attack scenarios the gate refused: unauthorised tool call, altered approval, replay, argument manipulation, policy change.

## Slice order after D-036 (2026-12-08)

S5 (Ruflo adapter + MCP tool gate) → S7 (adapter API, telemetry, operations, `dl` in the sandbox) → S8+ (optimization modules) → S6 (approvals). Until S6: job pins are written by the operator, and lifting a security hold needs an interim operator clearance procedure that is still to be agreed (GAP-065).

## Delivered as one plugin (D-037…D-039, 2026-12-08)

company-factory becomes a single plugin that carries pinned Deliver Floor and Ruflo and is installed and updated as one unit, on several hosts (Claude Code → Codex → Grok Build → Gemini CLI), with the same safety level everywhere.

Consequences for the design:
- **The MCP tool gate is host-neutral.** Its decision core is company-factory code; each host gets a thin pre-tool hook shim (payload and answer formats differ per host). company-factory's own MCP server is the gateway to Ruflo's tools, so a host never needs Ruflo's server registered directly.
- **One version manifest** pins company-factory, Deliver Floor (commit) and Ruflo (npm version + lockfile integrity); install and update verify it before first use.
- **Per-host packages** are generated from one source tree: manifests, hook files and MCP configuration per host; skills in the portable SKILL.md format.

Proposed slice order (replaces the D-036 line): S5 (Ruflo adapter + host-neutral MCP tool gate) → **P1 (Claude Code plugin: one install, one update, integrity check)** → S7 (API, telemetry, operations, dl in the sandbox) → **P2 Codex → P3 Grok Build → P4 Gemini CLI** → S8+ (optimization modules) → S6 (approvals).

## S5 notes (2026-12-08)

- `src/mcp/gate.ts` — host-neutral MCP tool gate; `src/mcp/hook.ts` + `scripts/mcp-gate-hook.ts` — pre-tool hook shim for Claude Code, Codex and Grok Build (exit 2 blocks; Gemini CLI refused until P4); `src/adapters/ruflo/client.ts` — the adapter's own Ruflo calls through the same gate; `src/policy/store.ts` gains the versioned `mcp.tool_policy` (v1 = no tools); migration `006`.
- Acceptance conditions (D-035): (1) Ruflo pinned — the client refuses a server that is not 3.84.2; (2) features proven by real tests — real server in `.sandbox/`, 400 tools listed, two advice tools called (and found NOT read-only: GAP-069); (3) allowlist, unknown tools and servers refused; (4) every call bound to a signed plan, its capabilities and the policy version pinned at bind time; approval-requiring plans are not bound before S6; (5) arguments validated per tool, only their hash stored; (6) timeout, cancellation (MCP notifications/cancelled), retry (retry-safe tools only, within the plan's max_retries) and audit tested; (7) only company-factory keys sign plans.
- Attack scenarios refused (tests/mcp/gate.test.ts): unauthorised calls (no execution; unknown tool; unknown server; capability not granted; unbound execution; unsupported host); altered plan or approval (changed after signing; foreign key; approval required; forged approval reference); replay (same call id; second bind; calls after the end; finished plan re-bound; expired plan); argument manipulation (extra keys, wrong types, missing fields, oversize, `__proto__`/`constructor`, nested objects, >16 KB, arrays); policy change (widening does not reach a running execution; no change without who and why; invalid rules; database tampering). Also: incident hold, database unavailable, unreadable payload → blocked.
- Evidence: `evidence/SKELETON-S5/00-ruflo-tools-list.json`, `01-advice-tools-side-effects.log`, `02-tests-full.log` (147/147), `03-tests-full-first-run.log` (148/149, kept), `04-tests-full.log` (149/149).
- Open: registering the hook in each host's plugin package is P1-P4; the gate's production policy stays empty until tools are approved one by one; the Ruflo server runs on the host (GAP-068, S7).

## P1 — the Claude Code plugin (design, 2026-12-08)

Built by `scripts/build-plugin.ts --host claude` from one source tree into `dist/claude/` (a marketplace with one plugin, `company-factory`). Nothing in `dist/` is edited by hand.

| Path in the plugin | Content | Source |
|---|---|---|
| `.claude-plugin/plugin.json` | name `company-factory`, one version | generated |
| `agents/`, `skills/`, `bin/`, `hooks/deliver/` | Deliver Floor's kit, byte for byte at the pinned commit (same layout, so DF's own paths and the guard-hook pin hold) | `.refs/deliver-floor` @ refs.lock, copied from git objects |
| `hooks/hooks.json` | DF's hook entries unchanged + the MCP tool gate (`PreToolUse`, matcher `mcp__.*`) | generated |
| `.mcp.json` | Ruflo's MCP server, started by a launcher that verifies the pinned install and applies the environment profile; tool names become `mcp__plugin_company-factory_ruflo__<tool>` | generated |
| `runtime/` | company-factory (src, scripts, migrations, config, package.json + lockfile) | this repository |
| `vendor/ruflo/` | `package.json` (exact `ruflo` 3.84.2) + the pinned lockfile (741 entries, integrity hashes) | `.sandbox/r1/install` |
| `company-factory.manifest.json` | versions (company-factory, DF commit, Ruflo) + sha256 of every file in the plugin | generated |
| `NOTICE`, `licenses/` | DF NOTICE + Apache-2.0, Ruflo MIT | upstream |

Install and update: the plugin is installed from the marketplace; a setup step installs `runtime/` and `vendor/ruflo/` from their lockfiles into the plugin's data folder and verifies the manifest; Claude Code then needs a restart. An update replaces the whole plugin (all three move together).
Known effects to check in P1: DF's commands are namespaced by the plugin name, so `/deliver:…` becomes `/company-factory:…` (DF's own texts still say `/deliver:…`); DF lists optional cross-marketplace dependencies (`ecc`, `bmad-method`); the guard-hook pin's `plugin_name` becomes `company-factory`.
Acceptance for P1: `claude plugin validate` passes; the manifest verifies; the built plugin passes company-factory's own guard-hooks check (D-022) and the MCP gate hook is registered; a real install in an isolated Claude config directory works (no change to the user's own setup without their go).

### P1 entry flow (D-041, 2026-12-08)

The person never types a Deliver Floor command to start work. Steps and who does what:

| Step | Command | What happens | Owner |
|---|---|---|---|
| 1 | `/company-factory:start <request>` | a short planning execution (read-only, signed, bound to the MCP gate) asks Ruflo for advice; company-factory builds the delivery Execution Plan (stages = DF's roles, mandatory tests, approval required), signs it and registers it AWAITING_APPROVAL; the plan and Ruflo's advice are shown | company-factory + Ruflo (advice only) |
| 2 | `/company-factory:approve` or `:reject <why>` | the decision is recorded once, bound to the plan hash; the plan is verified again (signature, expiry, repository head); on approval the adapter starts the DF job (`dl new`, headless, leased, pinned) and applies the settings pin | person; company-factory |
| 3 | (none) | Claude follows DF's playbook for that job (Michael and the roles); human decisions inside DF are written to QUESTIONS.md / APPROVAL.md | Deliver Floor |
| 4 | `:answer`, `:approve` / `:reject` (DF's plan gate), `:status`, `:abort` | DF's plan approval is recorded bound to the sha256 of plan.md and board.json and the job pin (branch, verify_full, install) is written at that moment (built, D-043); `answer` and `abort` are DF's own | person; company-factory → `dl` |

Not shipped from DF: `new`, `quick` (they skip planning). Replaced: `approve`, `reject`, `status`. Kept as DF wrote them: the other human commands (`answer`, `abort`, `board`, … — already `/company-factory:<command>` in the combined plugin).
Build order: (a) core `src/factory/flow.ts` + migration 007 + tests (Postgres, real pinned Ruflo, real pinned dl); (b) the command script and skills, build changes, build test; (c) setup step; (d) a live Claude session (needs the user's LLM spend approval).

### P1 progress (2026-12-08)

- Built: `scripts/build-plugin.ts --host claude --out <dir>` (DF kit from git objects at the pin; hooks = DF's + MCP gate `mcp__.*`; `.mcp.json` → `scripts/ruflo-launch.ts`; runtime; Ruflo lockfile; NOTICE + licences; manifest with the sha256 of every file); `scripts/ruflo-launch.ts` (refuses a missing/foreign install, version or lockfile mismatch; own workspace and HOME under `$CF_DATA_DIR`).
- `claude plugin validate` passes for the plugin and the marketplace (warnings: no icon, no install line in the README, no marketplace description).
- `tests/plugin/build.test.ts` 3/3: manifest integrity; DF guard files and the dl CLI equal the pin (note: the kit has two `dl` files — `kit/bin/dl` is a wrapper, the CLI is `skills/deliver/bin/dl`); installed in a synthetic Claude config, the plugin passes the guard-hooks check with `plugin_name` company-factory and registers the gate; the launcher starts the real pinned Ruflo 3.84.2.
- Next in P1: the setup step (lockfile installs into the data folder, verified; offline test from the spike's npm cache), a real `claude plugin install` into an ISOLATED config directory (never the user's own), README install line, icon, marketplace description; then the user's own install with their go.
- Real install (2026-12-08): the built plugin installed with `claude plugin marketplace add` + `claude plugin install` into an ISOLATED config directory (`CLAUDE_CONFIG_DIR`, checked first to really isolate: only the built-in marketplace visible); `claude plugin list` shows company-factory 0.1.0 enabled; company-factory's guard-hooks check against that real install: ok, plugin mode, all three DF guards valid. Evidence: `evidence/SKELETON-S5/05-p1-isolated-install.log`. The user's own Claude setup was not touched.
- Entry flow (D-041, 2026-12-09): `src/factory/flow.ts` (propose: a read-only planning execution bound to the MCP gate asks Ruflo's `guidance_recommend`, then the delivery plan is signed and registered AWAITING_APPROVAL; decide: approval/rejection once per plan hash, plan verified again, then `dl new` + settings pin under the lease), migration `007` (append-only `factory_proposals`, `factory_decisions`, `factory_job_starts`), `src/factory/config.ts` (data-folder config; secrets only from 0600 files), `scripts/cf.ts` + `plugin/claude/skills/{start,approve,reject,status}` (the person's commands; `!` blocks, `disable-model-invocation`), `src/adapters/ruflo/install.ts` (install check shared with the launcher), `DlDriver.newJob` / `status` (the person's typed request is the only free text sent to dl; validated, argv). Build: DF `new`/`quick` not shipped, `approve`/`reject`/`status` replaced, `start` added, recorded in the manifest (`deliver_floor.not_shipped`, `replaced_by_company_factory`, `edited_files: []`); README has a usage section. `claude plugin validate` passes (one advice: no marketplace install line).
- Tests: `tests/factory/flow.test.ts` (real Ruflo + real dl: one gated advice call, nothing reaches DF before approval, approval used once, tables append-only; production policy (no tools) → no plan; rejection, expiry, moved head, held lease, bad requests approve nothing), `tests/plugin/commands.test.ts` (the built plugin's `run.sh` → `cf.ts` → real Ruflo → approval → real DF job → status), `tests/plugin/build.test.ts` (skills, manifest, DF skills unchanged against git objects). Full run 157/157: `evidence/P1/01-tests-full-entry-flow.log`.
- DF plan gate (D-041 step 4, D-043, 2026-12-09): `src/factory/df-gate.ts` + migration `008` (append-only `df_plan_decisions`, `df_plan_decision_results`); `gates.plan=true` in the settings pin; `cf.ts` approve/reject route to it when no company-factory plan waits; `validatePin` shared with `JobPinStore`. Tests: `tests/factory/df-gate.test.ts` (real dl; the job reaches its plan gate through dl commands only — support.ts `toPlanGate`; approval bound to the plan files and used once, DF records it, pin written; rejection; no approval for an unpinnable test command, a foreign job, settings drift, a tampered job (synthetic copy), a conflicting pin, a held lease; DF refusing or the plan changing in between leaves no pin), `tests/plugin/commands.test.ts` extended (the built plugin: start → approve → DF job → DF plan gate → approve through DF's slash.sh → pin). Full run 162/162: `evidence/P1/02-tests-full-df-plan-gate.log`.
- npx installer (D-044, 2026-12-09): `installer/company-factory.mjs` (plain JavaScript: `install`, `doctor`), `scripts/build-npm.ts` (the package: installer + built plugin, no dependencies), `scripts/setup.ts` in the runtime (`migrate`, `doctor`), `loadDbConfig` (the MCP gate hook now reads the data folder's config when no `CF_PG_*` is set), file modes recorded in the plugin manifest (`executables`). Claude Code copies the plugin into its own cache (`plugins/cache/company-factory/company-factory/<version>`), runtime `node_modules` included; the doctor checks that copy. Test: `tests/npx/install.test.ts` (packed tarball through real `npx`, isolated HOME, npm cache, data folder and Claude config; throw-away Postgres container and volume: install → doctor → second run reuses everything → a changed package is refused before anything is installed → a machine without Docker or claude is told what is missing and nothing changes). Full run 163/163: `evidence/P1/04-tests-full-npx-installer.log`.
- GitHub release route (D-045, 2026-12-09): `scripts/release.ts` (package committed on `release`, tagged `v<version>`; never pushes), installer `verify`, `LICENSE` (Apache-2.0); test: a throw-away bare repository receives the release, `npx --package=git+file://…#v0.1.0` fetches it through git and verifies it. Full run 164/164: `evidence/P1/06-tests-full-github-release.log` (after the disk-full run and the temp-folder fix). Release v0.1.0: commit `fdf2080` on `release`, built from source `8796652`; fetched through git by npx and verified (158 plugin files).
- Published (2026-12-10): github.com/cantasci/company-factory — `main` pushed by the owner (the owner's DF bash-guard refuses pushes to main from Claude; respected), `release` and tag `v0.1.0` pushed with the owner's go; `npx github:cantasci/company-factory#v0.1.0 verify` from GitHub, isolated: 158 plugin files match. Commits carry only the owner's name and repository-local noreply e-mail.
- Tool approval (D-046, 2026-12-10): `src/mcp/approved-tools.ts`, `setup.ts allow|revoke`, installer `allow|revoke`; version 0.1.1. `scripts/test-full.sh` now runs the npx installer tests alone after the others (CF_NPX_TESTS=1); the doctor's database check is bounded (20 s); two timing-dependent tests fixed (lease concurrency vs expiry; one DF job for state and pin). Full run 162/162 + npx 2/2: `evidence/P1/10-tests-full-v0.1.1.log` (runs 07-09 failed on the machine's process limit and load; kept, see evidence/README.md).
- Still open in P1: release v0.1.1 (owner pushes `main`, then `release` + tag); a live Claude session needs LLM spend approval; the user's own install with their go.
