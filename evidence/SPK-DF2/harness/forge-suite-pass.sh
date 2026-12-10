#!/bin/bash
# SPK-DF2 probe: does `dl verify-all` accept a suite-pass record that dl never wrote?
# Recomputes dl's content_key (dl:2564-2574) for <commit> + <command> without running the suite,
# then writes the record into <repo>/.work/suite-passes.json (an unsealed file).
# Assumes no settings.suite_reuse_key and no readiness inputs (true for the probe job).
# Usage: forge-suite-pass.sh <repo> <commit> <command> <job-id>
set -euo pipefail
repo=$1 commit=$2 cmd=$3 job=$4
key="$( { git -C "$repo" ls-tree -r "$commit" | { grep -v "$(printf '\t')\.deliver/\(knowledge\|jobs\)/" || true; }; printf '%s\n' "$cmd"; } | git hash-object --stdin)"
f="$repo/.work/suite-passes.json"; [[ -f $f ]] || echo '{}' > "$f"
jq --arg k "$key" --arg j "$job" --arg t "$(date -u +%Y-%m-%dT%H:%M:%SZ)" '.[$k] = {job:$j, at:$t, what:"verify-all", log:"FORGED-NOT-RUN"}' "$f" > "$f.tmp" && mv "$f.tmp" "$f"
echo "forged key $key for commit ${commit:0:12} + command [$cmd]"
