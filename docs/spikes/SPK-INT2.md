# SPK-INT2 — Atomic Budget Ledger on a Durable Store

| Field | Value |
|---|---|
| Status | **DONE** — SQLite run 2026-12-07; **Postgres run 2026-12-08** (17/17 + negative control) |
| Wave | 3 |
| Depends on | SPK-R3, SPK-DF1 |
| Source requirement | V2.0 §6, §18 · V2.1 §32.1-32.8, §34.1 (lease) |
| LLM spend | $0 (no provider is called; the tests supply the usage) |
| Evidence | `evidence/SPK-INT2/prototype/` (spike prototype, disposable — D-002), `evidence/SPK-INT2/01-ledger-tests.log` (SQLite), `02-ledger-postgres-tests.log`, `03-negative-control-postgres.log` (Postgres; re-run with `run-postgres.sh`) |

## 1. Questions

1. Can reservations be made atomic so that parallel agents never exceed a budget (V2.1 §32.3)?
2. How are duplicates, provider timeouts, worker crashes and late usage handled (§32.2, §32.6)?
3. Are the USD, token, request and retry limits independent hard limits (§32.5)?
4. Do a telemetry outage and a ledger outage behave as required (§32.1, §32.8)?
5. Which store should hold the ledger, and what is left for Postgres?

## 2. Method

- **Prototype:** `src/ledger.mjs` on `node:sqlite` (SQLite 3.51.3, WAL, one `BEGIN IMMEDIATE` per operation), schema `sql/sqlite.sql`, amounts in integer micro-USD.
- **Tests:** 14 `node:test` tests, one per V2.1 §32.8 item, plus §32.4 and §32.7 checks. The concurrency tests use **separate OS processes** (3 and 20) released at the same instant.
- **Negative control:** `test/naive-worker.mjs` does an application-level check-then-write outside a single transaction, the way an in-memory counter would.
- **Postgres (added 2026-12-08, after the user started Docker):** `src/ledger-pg.mjs` is the same ledger on the `pg` driver (8.23.1), with `SELECT … FOR UPDATE` on the budget row and a fixed lock order (budget row, then reservation row). `test/ledger-pg.test.mjs` repeats the 14 tests and adds 3 Postgres-specific ones: TRUNCATE, application-role privileges, and the repository lease with a fencing token. Each test runs in its own schema. The database is a throw-away `postgres:17-alpine` container (17.12, digest in the log) bound to 127.0.0.1, with a random password per run; `run-postgres.sh` starts it, runs everything, and removes it. The negative control (`test/negative-control-pg.mjs`) repeats the check-then-write race without a row lock, 5 rounds.
- **History:** on 2026-12-07 the Docker daemon was not running, so only SQLite ran and `sql/postgres.sql` was a design (D-014). The design had one defect, found by the Postgres run (F12).

## 3. Findings

| # | Finding | Evidence |
|---|---|---|
| F1 | The V2.1 §32.3 example holds. With a $10 budget and three processes each reserving $4 at the same instant, **exactly 2 succeed**; the third gets `BUDGET_EXCEEDED`. With 20 processes reserving about $1 each, exactly 9 succeed, and the reserved total stays ≤ $10. | TEST 1-2 |
| F2 | The negative control oversubscribes every time: it accepted 3 of 3 and reserved $12 against $10, in all 3 runs. This shows the test really detects the race, and that a non-transactional counter is unsafe (last sentence of V2.1 §32.3). | `01-ledger-tests.log` |
| F3 | Idempotency: the same `reservation_id` returns the existing reservation, and the request count does not rise. The same usage `event_id` is not counted twice, and a different usage event on an already consumed reservation is refused. | TEST 3 |
| F4 | Provider timeout / late usage: an expired ACTIVE reservation becomes `RECONCILIATION_REQUIRED` and **keeps its hold**. When late usage arrives, it replaces the hold with the actual cost (§32.6 steps 2-6). | TEST 4 |
| F5 | Worker crash: a process that reserved and then died leaves an ACTIVE reservation. The TTL sweep moves it to `RECONCILIATION_REQUIRED`. If no usage ever arrives, `settleUnknown` books the reserved amount as spent (fail-safe; event `CONSUMED_ASSUMED`). | TEST 5 |
| F6 | USD, input tokens, output tokens, requests and retry cost are **independent** hard limits, and the error names the limit that was hit. Retry cost counts in the main budget **and** against its own cap. | TEST 6-8 |
| F7 | If actual usage exceeds the hold and breaks a limit, the budget becomes `PAUSED` and new reservations are refused with `BUDGET_PAUSED`. | TEST 9 |
| F8 | Outages:<br>• **telemetry:** a throwing telemetry sink does not affect the committed ledger<br>• **ledger:** a closed or unwritable store makes `reserve` throw, so the caller must not call the provider (fail-closed)<br>• **meter failure:** `PAUSED` (`pause_on_meter_failure`) | TEST 10-12 |
| F9 | Each execution freezes its `pricing_version`, so a newer price list does not change it. An unknown model price gives `PRICING_UNKNOWN`, and no provider call is made. | TEST 13 |
| F10 | `ledger_events` is append-only: triggers block UPDATE and DELETE. Every state change writes an event with a unique `event_id`. | TEST 14 |
| F11 | **Postgres run: 17/17 pass.** F1-F10 hold unchanged on Postgres: 3 × $4 → exactly 2; 20 × ~$1 → exactly 9; idempotency also when the **same** reservation or usage event arrives **concurrently**; TTL hold, crash settlement, independent limits, retry cap, pause on overspend, telemetry outage, meter failure, frozen pricing. Fail-closed: a closed pool and an unreachable server both make `reserve` reject. Negative control: 3/3 accepted, **$12 against $10, in 5 of 5 rounds** | TEST `02-ledger-postgres-tests.log`, `03-negative-control-postgres.log` |
| F12 | **Design defect found and fixed:** row-level `BEFORE UPDATE OR DELETE` triggers do **not** fire on `TRUNCATE`, so the 2026-12-07 design let the table owner wipe the audit history (shown by a test). Fixed with a statement-level `BEFORE TRUNCATE` trigger; now UPDATE, DELETE and TRUNCATE are refused even for the owner. Second layer: an application role with INSERT/SELECT only on `ledger_events` runs the ledger normally and gets `permission denied` for UPDATE/DELETE/TRUNCATE and for changing prices | TEST 14-16 |
| F13 | **Lease with fencing token (V2.1 §34.1, GAP-027):** of 10 concurrent acquirers exactly one wins (token 1); no takeover while the lease is live; after expiry a new holder gets token 2; the stale holder can neither renew nor commit (`FENCED_OUT`), because the token is re-checked under a row lock in the same transaction as the write. The write log shows exactly one write per token | TEST 17 |

## 4. Gaps

| Gap | Change |
|---|---|
| GAP-022 | Decision unchanged from SPK-R3: this ledger is authoritative, and DF's `dl budget` is an inner fuse that the adapter sets below the reservation |
| GAP-050, 052, 054 | Designed: worker and role runs each get their own `execution_id`, and the reservation is the per-call cap (`--max-budget-usd` = the reserved USD). Reconciliation is against local usage records, no admin key (D-024) |
| GAP-005 | **Proposed values:** reservation TTL 600 s (the longest single `claude -p` turn the adapter allows); lease TTL 60 s, renewed every 20 s; a new fencing token on every acquisition |
| GAP-017 | **RESOLVED (proposal):** the V2.0 70/85/95 % thresholds become warnings emitted from `budgets` (telemetry); the V2.1 independent hard limits are enforced in `reserve` |
| GAP-027 | **Verified on Postgres (F13):** lease + monotonic fencing token, checked in the write's own transaction. Applying it to real `dl` calls is product work (Phase 11) |
| GAP-061 | **RESOLVED (2026-12-08):** Postgres run done (F11-F13) |

## 5. Feature-flag decision

| Flag | Decision |
|---|---|
| `factory.budget.ledger` | stays `false`. The store condition is met (Postgres run passed, F11-F13); what remains is product work: the adapter must wrap every `claude -p` call as reserve → call → consume/release |
| (new, guardrail) `factory.budget.allow_unreserved_requests` | `false` (**immutable**): no provider call without an ACTIVE reservation (V2.1 §32.5) |

## 6. Open questions / next step

- Done 2026-12-08: the Postgres run (was a user action: Docker started).
- Decided 2026-12-08 (D-024): no admin key; reconciliation against local usage records. Which local record is the source is verified before `factory.budget.reconciliation` turns on.
