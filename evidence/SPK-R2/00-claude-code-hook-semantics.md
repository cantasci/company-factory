# Claude Code hook semantics (DOC evidence for SPK-R2 / R4)

Source: official Claude Code docs, fetched 2026-12-07 by a docs-lookup sub-agent (paraphrase-level quotes;
re-check exact wording on the live page before citing formally).

- Hooks reference: https://code.claude.com/docs/en/hooks.md
- Headless mode: https://code.claude.com/docs/en/headless.md
- Cost tracking: https://code.claude.com/docs/en/agent-sdk/cost-tracking.md
- Env vars: https://code.claude.com/docs/en/env-vars.md

| # | Question | Documented answer |
|---|---|---|
| D1 | Top-level `{"permission":"allow"}` from a PreToolUse hook | Not a documented field. The decision lives in `hookSpecificOutput.permissionDecision` (`allow/deny/ask/defer`). Unknown-key handling not documented → no documented effect. |
| D2 | Can `allow` override another hook's `deny` / exit 2? | No. "When multiple PreToolUse hooks return different decisions, precedence is deny > defer > ask > allow." Exit 2 blocks and routes like deny; "a PreToolUse call stays blocked even if you return allow". Deny/ask permission rules are still evaluated. |
| D3 | Order of matching hooks | "its matching hooks run in parallel"; order not documented. |
| D4 | `updatedInput` | A PreToolUse hook can replace the tool input; behaviour when two hooks both return `updatedInput` is not documented. |
| D5 | Stdout of UserPromptSubmit / SessionStart | "Claude Code adds plain-text stdout as context that Claude can see and act on"; capped at 10,000 characters. |
| D6 | `CLAUDE_CODE_SANDBOX_MODE`, `CLAUDE_ENTRYPOINT`, `CLAUDE_CODE_HEADLESS`, `CLAUDE_CODE_ENABLE_FUNCTION_HOOKS` | Not documented (absence not fully confirmed for the first two). |
| D7 | `--bare` | In bare mode hooks from user settings and plugin manifests do not run. |
| D8 | `claude -p --output-format json` cost | Payload includes `total_cost_usd` and usage; "`total_cost_usd` and `costUSD` are client-side estimates, not authoritative billing data", computed from a bundled price table. |
