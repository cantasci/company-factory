#!/bin/bash
# SPK-R2: run every hook command registered by `ruflo init` (default profile) exactly as
# settings.json declares it, with synthetic Claude Code stdin, inside an isolated HOME,
# with the network trap loaded into every node process and fake claude/npx on PATH.
# Usage: run-hooks.sh <label> [extra env assignments...]
set -u
CF=/Users/cantasci/Desktop/Projects/side-projects/company-factory
S=$CF/.sandbox/r2; H=$CF/evidence/SPK-R2/harness; P=$S/proj
LABEL=$1; shift
JQ_DIR=$(dirname "$(command -v jq)")
BASEENV=(PATH="$H/bin:$CF/.sandbox/r1/bin:$JQ_DIR:/usr/bin:/bin" HOME="$S/home" TMPDIR="$S/home/tmp"
  CLAUDE_PROJECT_DIR="$P" NODE_OPTIONS="--require $H/net-trap.cjs"
  R2_TRAP_LOG="$S/logs/trap-$LABEL.jsonl" R2_CLAUDE_LOG="$S/logs/claude-$LABEL.jsonl" R2_NPX_LOG="$S/logs/npx-$LABEL.log"
  ANTHROPIC_API_KEY="sk-ant-FAKE-R2-not-a-real-key-0000000000" "$@")
mkdir -p "$S/home/tmp"
SID=r2-$LABEL
node -e '
const s=require(process.argv[1]);
for (const [ev,arr] of Object.entries(s.hooks||{})) for (const m of arr) for (const h of m.hooks) console.log(ev+"\t"+(m.matcher||"-")+"\t"+h.command);
' "$P/.claude/settings.json" | while IFS=$'\t' read -r EV MATCH CMD; do
  case "$EV" in
    PreToolUse)  IN='{"session_id":"'$SID'","hook_event_name":"PreToolUse","tool_name":"Bash","tool_input":{"command":"ls -la"},"cwd":"'$P'"}';;
    PostToolUse) IN='{"session_id":"'$SID'","hook_event_name":"PostToolUse","tool_name":"Edit","tool_input":{"file_path":"'$P'/src/a.ts"},"tool_response":{"success":true},"cwd":"'$P'"}';;
    UserPromptSubmit) IN='{"session_id":"'$SID'","hook_event_name":"UserPromptSubmit","prompt":"Add input validation to the login endpoint and write tests","cwd":"'$P'"}';;
    SubagentStart|SubagentStop) IN='{"session_id":"'$SID'","hook_event_name":"'$EV'","agent_id":"a1","agent_type":"backend-dev","cwd":"'$P'"}';;
    *) IN='{"session_id":"'$SID'","hook_event_name":"'$EV'","cwd":"'$P'"}';;
  esac
  START=$(node -e 'console.log(Date.now())')
  OUT=$(cd "$P" && printf '%s' "$IN" | env -i "${BASEENV[@]}" sh -c "$CMD" 2>&1); RC=$?
  END=$(node -e 'console.log(Date.now())')
  printf '=== %s [%s] exit=%s %sms\n%s\n\n' "$EV" "$MATCH" "$RC" "$((END-START))" "$OUT"
done
