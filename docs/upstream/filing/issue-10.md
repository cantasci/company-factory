# Design note: QA/Reviewer verdicts are not re-checked after merge

Found while integrating Deliver Floor into company-factory (spikes SPK-DF1…DF4, SPK-R1, SPK-R4), at commit `081a352968626a2c3fee7b40036ae813648e94c9`. Line numbers refer to that commit.

| # | Finding | Impact | Evidence type | Spike |
|---|---|---|---|---|
| 10 | After a merge only the suites rerun; QA and Reviewer verdicts stay bound to the card commit | Design note (V2.1 §34.3) | CODE | DF1 F12 |

After `integrate`, only the suites rerun; QA and Reviewer verdicts remain bound to the card commit. company-factory handles this on its side (D-021: Ruflo advice + Michael's decision, ask the human when unsure). Listed here as a design note, not a defect.
