# Feature Flag Register

Rule (V2.0 §14.3, §30.9 · V2.1 §39.16 · D-008): **every unverified capability starts off**; while off, the system runs the deterministic Deliver Floor flow. A flag may be turned on only when the spikes in its "condition" column are `DONE` **and** the listed acceptance tests pass.

**Not flags (always-on guardrails):** Deliver Floor quality/security gates, mandatory tests, permission/allowlist checks, and the budget hard stop while the optimization layer is on. No flag is defined that turns these off (V2.0 §14, §30.4).

## Master switch

| Flag | Default | Condition to turn on |
|---|---|---|
| `factory.optimization_layer.enabled` | `false` | The whole V2.0 §14.3 go-live checklist + V2.1 §40 |

## Module flags

| Flag | Default | Component | Condition (spikes) | Condition (tests) | Status |
|---|---|---|---|---|---|
| `factory.execution_plan_adapter` | `false` | Adapter + signature verification | INT1 ✔, R4 ✔, DF1 ✔, DF2 ✔ | V2.1 §37.1 on the product adapter | Contract verified by prototype; product adapter not built |
| `factory.budget.ledger` | `false` | Atomic ledger | INT2 ✔ (SQLite + Postgres), R3 ✔ | V2.1 §32.8 on Postgres ✔ (2026-12-08); adapter wraps every call | Store verified on SQLite and Postgres; product adapter not built |
| `factory.budget.reconciliation` | `false` | Ledger ↔ local usage records (no admin key) | R3 ✔, INT2 | Local usage source verified (D-024) | Not verified |
| `factory.context_optimizer` | `false` | V2.0 §3.1 | DF1, R4 | V2.0 §19 tests | Not verified |
| `factory.test_optimizer` | `false` | V2.0 §3.2, §21 | DF2, DF3 | V2.0 §27.2 #13 | Not verified |
| `factory.model_router` | `false` | V2.0 §3.3, §20 | R3, DF1 | V2.0 §27.2 #14 | Not verified |
| `factory.retry_intelligence` | `false` | V2.0 §3.4 | DF1, DF2 | V2.0 §27.2 #15 | Not verified |
| `factory.parallel_execution` | `false` | V2.1 §34 lease/fencing/merge queue | DF4, INT2 | V2.1 §34.5 | Not verified |
| `factory.sandbox.enforced` | `false` (= execution refused, not "open") | V2.1 §33 | INT3 ✔ (Seatbelt + container), DF4 ✔ | V2.1 §33.8 in a container ✔ (2026-12-08); product runtime ✔ (S3: `src/security/runner.ts`, container suite through the product `Runner`); §33.8 "prompt injection cannot bypass tool authorization" needs the MCP tool gate (S5) | Product runtime built and tested (S3); not marked verified until S5 closes the last §33.8 item |
| `factory.telemetry.learning` | `false` | V2.0 §8, §23 | R3, INT2 | V2.0 §23.3 | Not verified |
| `factory.df.pause_via_adapter` | `false` | Pause implemented in the adapter (GAP-030) | DF1 ✔, INT1 | V2.0 §27.2 #9 | SPK-DF1: DF has no pause |

## Ruflo hook / worker flags (V2.0 §5)

Real names verified in SPK-R2 §3.1 (GAP-042 resolved). **LLM** = the flag starts a `claude --print` process.

| Flag | V2.0 proposal | Default (before spike) | Note |
|---|---|---|---|
| `ruflo.hook.pre_task` | On | `false` | Not registered by `init`; explicit CLI call `hooks pre-task` only; no LLM (R2 F1) |
| `ruflo.hook.post_task` | On | `false` | Same as `pre_task` |
| `ruflo.hook.pre_edit` | Selective | `false` | CLI `hooks pre-edit` only; no LLM |
| `ruflo.hook.post_edit` | Off / deterministic | `false` | Registered `PostToolUse`; local, no LLM, no network (R2 F1, F11); candidate after R4 |
| `ruflo.hook.route` | On | `false` | Local keyword router, no LLM; its stdout enters model context (GAP-051) |
| `ruflo.worker.testgaps` | Scheduled | `false` | **LLM** (sonnet, `--permission-mode auto`); daemon only; needs INT2 + INT3 + NEEDS-LLM approval |
| `ruflo.worker.audit` | Risk-based | `false` | **LLM** (haiku); same conditions |
| `ruflo.worker.optimize` | Scheduled | `false` | **LLM** (sonnet); same conditions |
| `ruflo.worker.consolidate` | Scheduled | `false` | Local worker, no LLM; after R4 (writes `.swarm`) |

## Ruflo installation flags (SPK-R1)

| Flag | Value | Note |
|---|---|---|
| `ruflo.install.mode` | `plugin-pinned` | Complete Claude Code plugin install (D-020): local marketplace on the pinned checkout `eb04a1d` + matching CLI from the lockfile; never the source HEAD or `@latest` (GAP-040) |
| `ruflo.init.profile` | `full-project-scoped` | Every Ruflo component is installed into the project (D-020: nothing stripped; `--minimal` and `--no-plugin-install` dropped). Kept are only the arguments that stop side effects outside the project, which are not capabilities: `--no-global --no-signup --no-telemetry-prompt --no-update`. The argv is validated against the CLI's own option list and the installed file list is compared with the expected list (GAP-041). Expected list to be re-recorded for this profile in the skeleton's install spike |
| `ruflo.init.allow_drop_risky_settings` | `false` (**immutable**) | Removes DF guards (GAP-043) — a guardrail, not a flag |
| `ruflo.mcp.allow_npx_latest` | `false` | `RUFLO_MCP_SKIP_NPX=1` (GAP-040) |
| `ruflo.env.profile` | **always on** (guardrail) | Every Ruflo process: `CI=1 RUFLO_FUNNEL=0 RUFLO_NO_AUTO_ENABLE=1 CLAUDE_FLOW_AUTO_UPDATE=false RUFLO_DAEMON_AUTOSTART=0 RUFLO_MCP_SKIP_NPX=1 RUFLO_HOOK_SKIP_NPX=1 RUFLO_HEADLESS_PERMISSION_MODE=plan`; `RUFLO_DAEMON_AI_WORKERS` unset (SPK-R2 F11; GAP-045-047) |
| `ruflo.daemon.enabled` | `false` | Daemon is the only LLM path (SPK-R2 F2-F5) |
| `ruflo.advisor.consent` | `false` (**never granted**) | Advisor runs `claude -p` ≤ $0.40/call once consented (SPK-R2 F6) |
| `ruflo.mcp.in_df_session` | `true`, **gated** (D-020) | Ruflo's MCP server is installed with the plugin; every call passes company-factory's MCP tool gate (below). Superseded value: `false` (immutable) |
| `factory.mcp.gate` | **always on** (guardrail, immutable) | PreToolUse hook on Ruflo's MCP tool names; denies any tool outside `ruflo.mcp.tool_allowlist`; deny overrides `permissions.allow` (SPK-R2 §0). Missing gate → execution refused. Effectiveness on plugin-mode tool names: to be tested (GAP-055) |
| `ruflo.mcp.tool_allowlist` | read-only advisory tools only | Tool groups open one by one as their spikes pass. `terminal_*`, `github_*`, `hooks_fast-apply`, `hooks_codemod` and all write/exec tools stay installed but denied by the gate (SPK-R4 F9) |
| `ruflo.cost_tracker.plugin` | `false` | `npx …@latest` fallback, OpenRouter key copy (SPK-R3 F4-F5) |

## Deliver Floor guardrails (adapter-side, always on)

| Guardrail | Value | Source |
|---|---|---|
| `factory.df.independent_verify` | adapter runs `verify_full` itself before `closing` / `ship` | SPK-DF2 F4, GAP-057 |
| `factory.df.settings_pin` | `suite_runs=card`, `merge_verify=true`, `qa_verify_full=true`, `suite_reuse=false`, `gates.plan=true` (D-041 step 4); drift → `SECURITY_HOLD` | SPK-DF3 §4, GAP-058, D-041 |
| `factory.df.seal_presence_check` | both `.seal-*` files must exist once work has started | SPK-DF2 F6 |
| `factory.df.guard_hooks_pin` | DF's `bash-guard` / `write-guard` / `agent-guard` hooks must be present and unchanged in the effective settings, in **every** DF install mode; checked before each execution and after each Ruflo install/update; missing → fail closed | D-022, SPK-R1 F11, GAP-043 |
| `factory.post_merge.review_decision` | suite always reruns on the merge SHA; extra QA/Review round decided by Ruflo (advice + confidence) and Michael (DF PM); unsure or disagreeing → human approval | D-021, GAP-032 |

| `factory.command.shell_allowed` | `false` (**immutable**): executable + argv only | SPK-INT3 F1, V2.1 §33.4 |
| `factory.egress.default_action` | `deny` (**immutable**); allowlist via the egress proxy | SPK-INT3 F4-F5, V2.1 §33.3 |
| `factory.budget.allow_unreserved_requests` | `false` (**immutable**): no provider call without an ACTIVE reservation | SPK-INT2, V2.1 §32.5 |

## Runtime settings

| Flag | Value | Note |
|---|---|---|
| `factory.sandbox.backend` | `container` (allowed: `container`, `seatbelt`) | Container (Docker) is the product backend: read-only root, no capabilities, non-root, cgroup CPU/memory/pids limits, internal network (SPK-INT3 F11-F15). `seatbelt` is the macOS stand-in without Docker; it has no CPU/memory/pids limits (SPK-INT3 L2). Either way commands run only while `factory.sandbox.enforced` is on |

## Change log

| Date | Flag | Old → New | Reason / evidence | Approved by |
|---|---|---|---|---|
| 2026-12-07 | (all) | — → `false` | Initial entry; nothing verified yet | D-008 |
| 2026-12-07 | `factory.df.pause_via_adapter`, `ruflo.install.mode`, `ruflo.init.profile`, `ruflo.init.allow_drop_risky_settings`, `ruflo.mcp.allow_npx_latest` | — → values above | SPK-DF1, SPK-R1 | D-009 → superseded by D-020 |
| 2026-12-07 | `ruflo.hook.*`, `ruflo.worker.*` notes; new `ruflo.env.profile`, `ruflo.daemon.enabled`, `ruflo.advisor.consent` | — → values above (all off; env profile always on) | SPK-R2 | D-008 / D-009 → D-020 |
| 2026-12-07 | new `ruflo.mcp.in_df_session`, `ruflo.mcp.tool_allowlist`, `ruflo.cost_tracker.plugin`; DF guardrails | — → values above | SPK-R3, SPK-R4, SPK-DF2, SPK-DF3 | D-009 / D-011 → D-020 / D-022 |
| 2026-12-07 | `factory.budget.allow_unreserved_requests` | — → `false` (immutable) | SPK-INT2 | D-008 |
| 2026-12-07 | `factory.command.shell_allowed`, `factory.egress.default_action` | — → `false` / `deny` (immutable) | SPK-INT3 | D-008 |
| 2026-12-08 | `ruflo.install.mode`, `ruflo.init.profile`, `ruflo.mcp.in_df_session`; new `factory.mcp.gate` | `cli-pinned` → `plugin-pinned`; `hardened` → `full-project-scoped`; `false` (immutable) → `true`, gated | User: Ruflo complete as a plugin | D-020 |
| 2026-12-08 | new `factory.df.guard_hooks_pin`, `factory.post_merge.review_decision`, `factory.budget.reconciliation` | — → values above | User decisions | D-021, D-022, D-024 |
| 2026-12-08 | new `factory.sandbox.backend` | — → `container` | Slice S3 (runtime security in the product) | D-019 (V2.1 §33.2 container isolation) |
| 2026-12-08 | `factory.sandbox.enforced` | stays `false`, unverified | Product runtime built (S3); last §33.8 item is the MCP gate (S5) | D-008 |
| 2026-12-08 | `factory.df.independent_verify`, `factory.df.settings_pin`, `factory.df.seal_presence_check`, `factory.df.guard_hooks_pin`, `factory.post_merge.review_decision` | values unchanged; now implemented | Slice S4 (`src/adapters/deliver-floor/`, 132/132) | D-030 |
