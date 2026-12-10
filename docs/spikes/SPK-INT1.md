# SPK-INT1 — Adapter API, Plan Signature, Idempotency, Control Mapping

| Field | Value |
|---|---|
| Status | DONE (prototype + tests; the HTTP layer is design only) |
| Wave | 3 |
| Depends on | SPK-R4, SPK-DF1, SPK-DF2 |
| Reference pin | deliver-floor `081a352` · ruflo `v3.84.2` |
| Source requirement | V2.0 §15, §22, §24 · V2.1 §31 (all), §35, §37.1, §37.5 |
| LLM spend | $0 |
| Evidence | `evidence/SPK-INT1/prototype/` (spike prototype, disposable — not product code, D-002), `evidence/SPK-INT1/01-prototype-tests.log` |

## 1. Questions

1. Which Execution Plan schema covers every V2.0 + V2.1 field while keeping `stages` at `minItems: 1` (D-003)?
2. Which canonical JSON is used, which bytes are hashed and signed, and who holds the key (GAP-004, GAP-025)?
3. How are replay and idempotency enforced (V2.1 §31.4)?
4. How is an approval bound to a plan and an action, for one use only (V2.1 §35)?
5. How do the V2.1 §31.5 endpoints map onto Deliver Floor, which has no API (GAP-012, GAP-020, GAP-029, GAP-030)?

## 2. Method

- A spike prototype in Node 22: `node:crypto` (Ed25519), `node:sqlite`, and `ajv` 8.17.1 for JSON Schema 2020-12, installed with an isolated npm cache.
- 17 `node:test` acceptance tests derived from V2.1 §37.1 and §35.6.
- The control mapping comes from `dl` and `run.mjs` (CODE) and from the DF1/DF2 findings.

## 3. Findings and decisions

### 3.1 Schema (`prototype/contracts/execution-plan.schema.json`)

| # | Finding / decision | Evidence |
|---|---|---|
| F1 | One schema covers both blueprints. It holds the V2.1 §31.1 fields plus the V2.0 fields `context_version`, `idempotency_key`, `complexity`, `test_plan` and `budget`. Changes from V2.0:<br>• `approval` → `approval_requirement` (renamed so it is not confused with an approval record)<br>• `agent_plan` → moved into each stage as `role`, `model_tier`, `assigned_scope` (GAP-007, V2.1 §34.2)<br>• `created_at` → `issued_at` (GAP-010)<br>`additionalProperties: false` applies everywhere, and `$schema`/`$id` are plain URIs (GAP-003). | CODE (schema) + TEST 3-5 |
| F2 | `stages` keeps `minItems: 1`. The V2.1 §31.1 example with `stages: []` is rejected with `minItems` (GAP-002). `examples/plan.unsigned.json` is that example made valid. | TEST 4 |
| F3 | **A plan carries no commands.** `test_plan` holds test *identifiers* that Deliver Floor resolves (card `verify`, `qa_verify`, `verify_full`). `assigned_scope` holds only repo-relative paths/globs: no absolute paths, no `..`. This makes V2.1 §31.1 ("not a directly executable command") enforceable by the schema. | TEST 13 |
| F4 | V2.1 §32.5 needs a USD limit, so `budget.max_cost_usd` is required and must be > 0 (V2.0 allowed `null`). `max_requests` and `max_retries` were added. | CODE (schema) |
| F5 | Code enforces the rules a schema cannot express:<br>• stage dependencies must exist, with no self-dependency and no cycle<br>• `excluded_tests` may not name a mandatory suite (SPK-DF3 F9) or a required/optional test<br>• a `risk_level` of high/critical requires `approval_requirement.required = true` and gives `AWAITING_APPROVAL` | TEST 11, 12, 14 |
| F6 | ajv strict mode caught a schema authoring error on the first compile (`minItems` without `type`), which was fixed. Strict mode stays on, so schema defects fail at start-up. | TEST (first run) |

### 3.2 Integrity and signature

| # | Finding / decision | Evidence |
|---|---|---|
| F7 | Canonical form = **RFC 8785 (JCS)**. The prototype passes the RFC's sample vector and rejects NaN/Infinity and lone surrogates. | TEST 1-2 |
| F8 | `plan_hash` = `sha256:` + hex(SHA-256(JCS(plan without `plan_hash` and `signature`))); both fields are excluded (GAP-004). | CODE `src/plan.mjs` `computePlanHash` |
| F9 | Signature = Ed25519 over `"company-factory/execution-plan/v1\n" + plan_hash`. The prefix separates domains: approvals use their own prefix, so a plan signature can never be replayed as an approval signature. | CODE + TEST 6-7 |
| F10 | Verification order: schema → key known / issuer match / not revoked / validity window → hash recompute → signature → time window → target binding → base commit / policy / context version → semantics. Every failure uses the V2.1 §31.6 error contract with a specific code (`PLAN_HASH_MISMATCH`, `PLAN_SIGNATURE_INVALID`, `PLAN_KEY_REVOKED`, `BASE_COMMIT_MISMATCH` …). | TEST 6-10 |
| F11 | **Key custody (GAP-025):** `issuer` stays `"ruflo"` (a V2.1 `const`), but the signing key belongs to the company-factory **planner shim**. The shim runs outside the Ruflo sandbox and turns Ruflo's advice into a plan (SPK-R4 F12: Ruflo has no plan signing). Ruflo never sees the private key. The adapter's key registry lists the `cf-planner-shim-*` keys with validity windows and revocation. | Design + TEST 8 |
| F12 | GAP-005 values proposed and tested: clock skew 120 s, maximum plan lifetime 15 min (as in the V2.1 example). | TEST 9 |

### 3.3 Replay and idempotency

| # | Finding / decision | Evidence |
|---|---|---|
| F13 | The store has UNIQUE constraints on `(issuer, plan_id)`, `plan_hash`, `execution_id` and `idempotency_key`, and is written in one `BEGIN IMMEDIATE` transaction. Outcomes:<br>• identical resubmission → the existing result (idempotent)<br>• the same hash for another execution, or a reused `plan_id`/`idempotency_key` with other content → `PLAN_CONFLICT`<br>• resubmission for a finished execution → `PLAN_REPLAY` | TEST 15 |
| F14 | SQLite in the prototype; production uses the INT2 Postgres store with the same constraints. | Design |

### 3.4 Approval binding (V2.1 §35)

| # | Finding / decision | Evidence |
|---|---|---|
| F15 | The approval record has the 16 V2.1 §35.1 fields plus an Ed25519 signature by the approver's key over the JCS of those fields. `requested_action_hash` = SHA-256(JCS({action_type, execution_id, plan_hash, parameters})). | CODE `src/approval.mjs` |
| F16 | Validation follows V2.1 §35.2. Each approval can be consumed once: a UNIQUE nonce plus approval id is inserted only after every check passes. The tests reject: replay, a changed plan, a different action, expiry, revocation, an unknown approver, a missing scope, and a tampered field. | TEST 16-17 |
| F17 | V2.0 §24.2 adds `reason` and `requested_by`; they belong to the request record, not to the signed approval (GAP-014). The key registry authenticates the approver's identity; which identity provider (OIDC) backs it is still open (GAP-006). | Design |

### 3.5 Endpoint → Deliver Floor mapping

DF has no API, so the adapter calls `dl -C <repo>` as a subprocess inside the tenant sandbox.

| V2.1 endpoint | Adapter action | Deliver Floor command(s) | Evidence |
|---|---|---|---|
| `POST /api/v1/execution-plans/validate` | `verifyPlan` (no side effects) | `git rev-parse` for `base_commit_sha` only | prototype |
| `POST /api/v1/execution-plans` | verify + register (replay store) → `VALIDATED` / `AWAITING_APPROVAL` | — | prototype |
| `POST /api/v1/executions` | approval check (if required) → budget reservation (INT2) → settings pin (DF3) → start | `dl new` (or attach to an existing job) → planning by DF → `dl run` (code driver) in the sandbox | `dl:2936`, `dl:2940`; `run.mjs:1-20` (CODE) |
| `GET /api/v1/executions/{id}` | adapter state machine (V2.0 §17.3 + `AWAITING_APPROVAL`, `SECURITY_HOLD`, `PAUSED`) + DF view | `dl status`, `board.json` read | DF1 §4.1 |
| `POST …/{id}/pause` | stop launching (`dl run` exits at its next step boundary; no new `wt add`), wait for running cards, then checkpoint | `dl checkpoint` (only when nothing is running or in review) | `dl:388-405`; GAP-030 |
| `POST …/{id}/resume` | V2.0 §22.3 checks (base SHA, policy/context version, budget, worktree integrity, seals) → a new plan if anything changed | `dl status`, seal check, `dl run` | GAP-029 |
| `POST …/{id}/cancel` | stop launching, kill the sandbox's agent processes, release reservations; **aborting the job stays human-only** (an approval-bound action `job.abort` → a human runs `/deliver:abort`) | `dl checkpoint`; `dl abort` only by a human | `dl:2921-2930` (`human_only`) |
| `GET …/{id}/checkpoint` | the adapter's V2.0 §22.4 checkpoint + DF's `{phase, merged, events}` | `dl checkpoint` record | GAP-029 |
| (V2.0 only) `POST /approvals/{id}/decision` | approval intake → signed record | — | GAP-012 |
| (V2.0 only) `GET /jobs/{id}/telemetry` | ledger + DF events | `events.log` usage lines | SPK-R3 F15 |

| # | Finding | Evidence |
|---|---|---|
| F18 | DF cannot interrupt a running agent. The finest pause unit is "finish the running cards, then checkpoint". So V2.0 §22.1 ("active operations are stopped safely") is met only at card boundaries, unless the sandbox kills the process. | CODE `dl:388-405`; `run.mjs` exit codes |
| F19 | `dl run` exit codes map directly to adapter states:<br>• 0 → executing finished<br>• 10 → an orchestrator decision is needed (adapter: `AWAITING_DECISION`, resolved by a human or a new plan)<br>• 3 → provider usage limit (retryable)<br>• 4 → DF budget used up (adapter: `BUDGET_EXHAUSTED`)<br>• 1 → error | CODE `run.mjs:15-18` |

## 4. Gaps

| Gap | Change |
|---|---|
| GAP-001, 002 | Resolution confirmed by TEST (F1-F2) |
| GAP-003 | **RESOLVED**: plain URIs in the prototype schema |
| GAP-004 | **RESOLVED (proposal)**: RFC 8785; `plan_hash` and `signature` excluded (F7-F8) |
| GAP-005 | Plan values proposed and tested (F12); the budget reservation TTL and lock TTL are left to INT2 |
| GAP-006 | Partly addressed: approver key registry + scopes tested (F16); the IdP/OIDC binding is open (user decision) |
| GAP-007 | **RESOLVED (proposal)**: each stage gets `role`, `model_tier`, `assigned_scope` (F1) |
| GAP-010, 011, 014 | **RESOLVED (proposal)**: `issued_at`; schema union; the approval record holds the V2.1 fields and the request record holds the V2.0 extras (F17) |
| GAP-012 | **RESOLVED (proposal)**: mapping table in §3.5 |
| GAP-018 | **RESOLVED (proposal)**: adapter states add `AWAITING_APPROVAL`, `AWAITING_DECISION`, `SECURITY_HOLD`, `PAUSED`, `BUDGET_EXHAUSTED` |
| GAP-025 | **RESOLVED (proposal)**: the planner shim holds the key (F11) |
| GAP-029, 030 | **PROPOSED**: pause/checkpoint at card boundaries (F18) |

## 5. Feature-flag decision

| Flag | Decision |
|---|---|
| `factory.execution_plan_adapter` | stays `false`. The prototype verifies the contract; turning it on needs the product adapter (Phase 8), the INT2 store and the INT3 sandbox |
| `factory.df.pause_via_adapter` | stays `false`; its semantics are now fixed (F18), but it needs the product adapter |

## 6. Open questions / next step

- **User decision:** the identity provider for approvers (OIDC / SSO), and where the planner shim's private key lives (KMS / HSM / OS keychain). The prototype uses in-memory keys.
- **User decision:** D-010 (post-merge QA/Review) is still open. The adapter's independent `verify_full` run (DF2) covers only the automated half.
- Product implementation (Phase 8) after all spikes. The HTTP layer (auth, rate limit, size limit, correlation id, audit log) is design only here.
