---
name: approve
description: "(for you, the person — Claude does not run it) Approve the plan that is waiting: company-factory's plan (the job then starts in Deliver Floor) or Deliver Floor's own plan gate."
disable-model-invocation: true
argument-hint: "[note]"
allowed-tools: Bash(bash "${CLAUDE_SKILL_DIR}/run.sh":*)
---

```!
bash "${CLAUDE_SKILL_DIR}/run.sh" approve <<'CF_TYPED_4K9'
$ARGUMENTS
CF_TYPED_4K9
```

Show the person the output above exactly as it is, in a code block.
If it contains `DF JOB STARTED <id>` (Deliver Floor's job is created) or `DF PLAN APPROVED <id>` (Deliver Floor's plan is approved and pinned): read `${CLAUDE_SKILL_DIR}/../deliver/SKILL.md` and follow it with the argument `resume` for that job.
Otherwise add one short line: done, or what the refusal asks for. Run no command yourself: this decision is the person's and has been made.
In this plugin the person's commands are `/company-factory:<command>`. Where Deliver Floor's texts name `/deliver:<command>`, tell the person `/company-factory:<command>` (same name); where they name `/deliver <request>`, `/deliver:new` or `/deliver:quick`, the person starts work with `/company-factory:start <request>`.
