# dl lock: stale-lock takeover without owner check or fencing

Found while integrating Deliver Floor into company-factory (spikes SPK-DF1…DF4, SPK-R1, SPK-R4), at commit `081a352968626a2c3fee7b40036ae813648e94c9`. Line numbers refer to that commit.

| # | Finding | Impact | Evidence type | Spike |
|---|---|---|---|---|
| 7 | The `mkdir` lock is taken over after 2 minutes without an owner check or fencing | Two writers can run at once on a slow operation | TEST + CODE | DF4 F2 |

A lock directory older than 2 minutes is removed by the next writer even if its holder still runs; the final `rmdir` can release another writer's lock; no fencing (`dl:164-173`). 12 parallel `jobset` calls were serialised correctly (12/12), so the issue is only with operations longer than 2 minutes.
*Fix options:* an owner file (pid + start time) checked before takeover; a fencing counter checked at commit.
