---
name: reject
description: "(for you, the person — Claude does not run it) Reject the plan that is waiting (company-factory's plan, or Deliver Floor's own plan gate), saying why."
disable-model-invocation: true
argument-hint: "<why>"
allowed-tools: Bash(bash "${CLAUDE_SKILL_DIR}/run.sh":*)
---

```!
bash "${CLAUDE_SKILL_DIR}/run.sh" reject <<'CF_TYPED_4K9'
$ARGUMENTS
CF_TYPED_4K9
```

Show the person the output above exactly as it is, in a code block.
If it contains `DF PLAN REJECTED <id>`: Deliver Floor revises its plan per the person's words. Read `${CLAUDE_SKILL_DIR}/../deliver/SKILL.md` and follow it with the argument `resume` for that job.
Otherwise add one short line: done, or what the refusal asks for. Run no command yourself: this decision is the person's and has been made.
In this plugin the person's commands are `/company-factory:<command>`. Where Deliver Floor's texts name `/deliver:<command>`, tell the person `/company-factory:<command>` (same name); where they name `/deliver <request>`, `/deliver:new` or `/deliver:quick`, the person starts work with `/company-factory:start <request>`.
