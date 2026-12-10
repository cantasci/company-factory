---
name: start
description: "(for you, the person — Claude does not run it) Start work: Ruflo advises, company-factory makes a signed plan, and you approve or reject it."
disable-model-invocation: true
argument-hint: "<what you want done>"
allowed-tools: Bash(bash "${CLAUDE_SKILL_DIR}/run.sh":*)
---

```!
bash "${CLAUDE_SKILL_DIR}/run.sh" start <<'CF_TYPED_4K9'
$ARGUMENTS
CF_TYPED_4K9
```

Show the person the output above exactly as it is, in a code block, then one short line on what it asks of them. Run no command yourself: the decision is the person's.
