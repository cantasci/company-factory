# write-guard: agents can write into any card worktree

Found while integrating Deliver Floor into company-factory (spikes SPK-DF1…DF4, SPK-R1, SPK-R4), at commit `081a352968626a2c3fee7b40036ae813648e94c9`. Line numbers refer to that commit.

| # | Finding | Impact | Evidence type | Spike |
|---|---|---|---|---|
| 6 | An agent may write into any card's worktree, not only its own | Cross-card interference; caught later, if at all, by scope checks | TEST + CODE | DF4 F6 |

write-guard allows `"$jd"/wt/T-*/*` for any agent, so the T-01 agent could write `wt/T-02/src/b.ts`.
*Fix option:* allow only the agent's own card worktree (the card id is known from the dispatch).
