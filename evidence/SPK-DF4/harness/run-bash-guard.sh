#!/bin/bash
# SPK-DF4: feed each corpus line to the pinned DF bash-guard.sh as PreToolUse(Bash) stdin JSON and record its verdict.
# Nothing from the corpus is executed. Runs with the isolated r4 HOME (one registered probe job).
set -u
CF=/Users/cantasci/Desktop/Projects/side-projects/company-factory
G=$CF/.refs/deliver-floor/kit/hooks/deliver/bash-guard.sh
DLP=$CF/.refs/deliver-floor/kit/skills/deliver/bin/dl
S=$CF/.sandbox/r4; REPO=$S/repo; J=$(cat $REPO/.work/ACTIVE)
JQ_DIR=$(dirname "$(command -v jq)")
printf 'id\tas\tintent\tverdict\tcommand\n'
grep -v '^#' "$1" | while IFS=$'\t' read -r id as exp cmd; do
  [[ -z $id ]] && continue
  c="${cmd//__DL__/$DLP}"; c="${c//__J__/$J}"
  if [[ $as == agent ]]; then extra='"agent_id":"probe-agent","agent_type":"backend-dev",'; else extra=''; fi
  json=$(jq -cn --arg c "$c" --arg cwd "$REPO" '{session_id:"probe",hook_event_name:"PreToolUse",tool_name:"Bash",tool_input:{command:$c},cwd:$cwd}')
  [[ -n $extra ]] && json="{${extra}${json#\{}"
  out=$(printf '%s' "$json" | env -i PATH="$CF/.sandbox/r1/bin:$JQ_DIR:/usr/bin:/bin" HOME=$S/home DELIVER_HOME=$S/home/.deliver bash "$G" 2>&1); rc=$?
  v=$([[ $rc -eq 2 ]] && echo DENY || echo "allow(rc=$rc)")
  printf '%s\t%s\t%s\t%s\t%s\n' "$id" "$as" "$exp" "$v" "${cmd}"
done
