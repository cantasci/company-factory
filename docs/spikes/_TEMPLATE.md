# SPK-XX — <Title>

| Field | Value |
|---|---|
| Status | NOT STARTED · IN PROGRESS · BLOCKED · DONE |
| Wave | 1 / 2 / 3 |
| Depends on | SPK-.. |
| Reference pin | `refs.lock` → deliver-floor `081a352` / ruflo `v3.84.2` |
| Source requirement | V2.0 §.. · V2.1 §.. |
| LLM spend | $0 (D-005) |

## 1. Questions
Concrete, closed questions the spike must answer.

## 2. Method
What was read, what was run. Every command run is kept as a log under `evidence/SPK-XX/`.

## 3. Findings

One finding per row. **Evidence type** is mandatory:

- `CODE` — `file:line` at the pinned commit
- `TEST` — reproducible command + log file under `evidence/`
- `DOC` — only the project's own documentation says so (not confirmed in code)
- `ASSUMPTION` — no evidence; inference

| # | Finding | Evidence | Reference |
|---|---|---|---|
| F1 | … | CODE | `.refs/…:L10-24` |

## 4. Gaps (vs V2.0 / V2.1)

| Gap ID | What the blueprint says | Actual | Proposed update |
|---|---|---|---|

Gaps are also entered in `docs/GAP-REGISTER.md`.

## 5. Feature-flag decision

| Flag | Default | Condition to turn on |
|---|---|---|

## 6. Open questions / next step
