# copied-kit install: guard hooks in settings.json can be removed by other tools

Found while integrating Deliver Floor into company-factory (spikes SPK-DF1…DF4, SPK-R1, SPK-R4), at commit `081a352968626a2c3fee7b40036ae813648e94c9`. Line numbers refer to that commit.

| # | Finding | Impact | Evidence type | Spike |
|---|---|---|---|---|
| 8 | Copied-kit install: guard hooks live in `<repo>/.claude/settings.json`, where other tools can remove them | e.g. `ruflo init --drop-risky-settings` removes `bash-guard` / `write-guard` | TEST + CODE | R1 F11 |

In `install.sh --project` mode the hooks are written into `<repo>/.claude/settings.json`; `ruflo init --drop-risky-settings` removed `bash-guard` and `write-guard` there. Plugin mode is not affected (hooks ship inside the plugin).
*Fix options:* `dl` refuses to run state-changing commands when its guards are not registered; document plugin mode as the safe default.
