# Test-strength settings are agent-writable via dl jobset

Found while integrating Deliver Floor into company-factory (spikes SPK-DF1…DF4, SPK-R1, SPK-R4), at commit `081a352968626a2c3fee7b40036ae813648e94c9`. Line numbers refer to that commit.

| # | Finding | Impact | Evidence type | Spike |
|---|---|---|---|---|
| 9 | Test-strength settings (`suite_runs`, `merge_verify`, `qa_verify_full`, `suite_reuse`, `verify_full`) are agent-writable via `dl jobset` | Mandatory tests can be narrowed | CODE | DF3 §4 |

`dl jobset` can change `suite_runs`, `merge_verify`, `qa_verify_full`, `suite_reuse`, `verify_full`, and the card verify command; these decide how much is tested.
*Fix option:* make these human-only after `frozen`, like the frozen hash.
