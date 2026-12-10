# Spike Index

Status values: `NOT STARTED` · `IN PROGRESS` · `BLOCKED` · `DONE`. A spike is `DONE` when every finding has an evidence type, its gaps are in `GAP-REGISTER.md` and its flag decision is in `FEATURE-FLAGS.md` (see `_TEMPLATE.md`).

## Wave plan

```text
Wave 1 (independent, discovery)   SPK-R1 ─────────────┐        SPK-DF1 ─────────────┐
                                                      v                             v
Wave 2 (in depth)                 SPK-R2  SPK-R3  SPK-R4        SPK-DF2  SPK-DF3  SPK-DF4
                                      \      |      /                \      |      /
Wave 3 (integration)                   SPK-INT1 (R4, DF1, DF2)   SPK-INT2 (R3, DF1)   SPK-INT3 (R2, DF4)
```

## Status and traceability

| Spike | Title | Wave | Depends on | Status | V2.0 source | V2.1 source | Go-live item (V2.0 §14.3) |
|---|---|---|---|---|---|---|---|
| [SPK-R1](SPK-R1.md) | Version and installation surface | 1 | — | DONE | §5, §13.1, §14.2 R-05 | — | "adapter contract tests pass on the target versions" |
| [SPK-R2](SPK-R2.md) | Hook names, arguments, trigger points | 2 | R1 | DONE | §5, §13.1, §14.1 (hook row), R-04 | — | "hook and worker costs are measured with separate labels" |
| [SPK-R3](SPK-R3.md) | Source of cost / token reporting | 2 | R1 | DONE | §6 (last paragraph), §13.3–13.4, §18.3 | §32.1, §32.6 | "the central budget controller aggregates under one job_id" |
| [SPK-R4](SPK-R4.md) | State ownership and side effects | 2 | R1 | DONE | §2.1, §13.5, §14.1 R-01 | Principle 3 | "Ruflo's direct state mutation is blocked" |
| [SPK-DF1](SPK-DF1.md) | Task lifecycle and state transitions | 1 | — | DONE (runtime confirmed in DF2) | §13.2, §17.1, §17.3, §22 | §34.3 | "task state, worktree and gate ownership are enforced" |
| [SPK-DF2](SPK-DF2.md) | Quality / security gate enforcement | 2 | DF1 | DONE | §13.5, §14.1, §28.6 | §34.3 (post-merge) | "mandatory tests cannot be skipped" |
| [SPK-DF3](SPK-DF3.md) | Test generation vs test execution | 2 | DF1 | DONE | §3.2, §4.3, §21 | — | — (input to Phase 3) |
| [SPK-DF4](SPK-DF4.md) | Parallel execution, worktrees, permission model | 2 | DF1 | DONE | §16.4, §17 | §33.4, §34 | — (input to Phases 5 / 11) |
| [SPK-INT1](SPK-INT1.md) | Adapter API, signatures, idempotency | 3 | R4, DF1, DF2 | DONE | §15, §22, §24 | §31, §35 | "payloads are advisory only" |
| [SPK-INT2](SPK-INT2.md) | Atomic budget ledger, durable store | 3 | R3, DF1 | DONE (SQLite 2026-12-07; Postgres 2026-12-08) | §6, §18 | §32 | "fail-safe pause on meter/telemetry outage" |
| [SPK-INT3](SPK-INT3.md) | Sandbox, secret redaction, telemetry fail-safe | 3 | R2, DF4 | DONE (macOS Seatbelt 2026-12-07; container 2026-12-08) | §16, §23.3 | §33 | — (input to Phase 10) |

## Evidence rules

- Every reference is to the pinned commit in `refs.lock`; paths are written `.refs/<repo>/…:line`.
- Every command run and its output is kept as `evidence/<SPK-ID>/NN-<name>.log`; the spike report links to the log.
- Ruflo is installed/run only under `.sandbox/` with an isolated `HOME` (D-006).
- Steps marked `NEEDS-LLM` are not run without approval (D-005).

## Summary (2026-12-07)

All 11 spikes are `DONE`. The two runs that waited on Docker were done on 2026-12-08 after the user started it: the INT2 ledger on Postgres (17/17, one design defect fixed: TRUNCATE bypassed the append-only triggers) and the INT3 sandbox in a container (8/8, one runner defect fixed: the image's shell entrypoint). GAP-061 and GAP-062 are resolved. The prototypes under `evidence/SPK-INT*/prototype/` are disposable spike code, not the product (D-002).
