---
name: status
description: "(for you, the person — Claude does not run it) Where the work stands: the plan waiting for you, the jobs started, Deliver Floor's status."
disable-model-invocation: true
allowed-tools: Bash(bash "${CLAUDE_SKILL_DIR}/run.sh":*)
---

```!
bash "${CLAUDE_SKILL_DIR}/run.sh" status <<'CF_TYPED_4K9'
$ARGUMENTS
CF_TYPED_4K9
```

Show the person the output above exactly as it is, in a code block, then at most two short lines on what it means. Run no command yourself.
In this plugin the person's commands are `/company-factory:<command>`. Where Deliver Floor's texts name `/deliver:<command>`, tell the person `/company-factory:<command>` (same name); where they name `/deliver <request>`, `/deliver:new` or `/deliver:quick`, the person starts work with `/company-factory:start <request>`.
