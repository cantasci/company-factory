#!/usr/bin/env bash
# D-032 (GAP-067): install the pinned Deliver Floor (refs.lock: 081a352, 0.25.1) as the user's Claude Code plugin.
# Default is a DRY RUN: it only prints what it would do. With --apply it changes the user's global Claude Code plugin setup:
#   1. a pinned checkout at $DF_PINNED_DIR (default ~/.deliver-pinned/deliver-floor-081a352), verified against refs.lock;
#   2. the marketplace "deliver-floor" is pointed at that checkout (the GitHub source is removed, so updates stay pinned);
#   3. deliver@deliver-floor is (re)installed from it; Claude Code must be restarted to load it;
#   4. scripts/df-verify-install.ts runs and its report goes to evidence/GAP-067/.
# Rollback: claude plugin marketplace remove deliver-floor; claude plugin marketplace add cantasci/deliver-floor;
#           claude plugin install deliver@deliver-floor
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
commit="$(jq -r '.references["deliver-floor"].commit' "$root/refs.lock")"
dest="${DF_PINNED_DIR:-$HOME/.deliver-pinned/deliver-floor-${commit:0:7}}"
apply=0; [[ ${1:-} == --apply ]] && apply=1
run() { if [[ $apply -eq 1 ]]; then echo "+ $*"; "$@"; else echo "DRY: $*"; fi; }

echo "pinned commit: $commit (refs.lock)"
echo "pinned checkout: $dest"
if [[ ! -d $dest/.git ]]; then run git clone --quiet --no-checkout "$root/.refs/deliver-floor" "$dest"; fi
run git -C "$dest" -c advice.detachedHead=false checkout --quiet --detach "$commit"
if [[ $apply -eq 1 ]]; then
  [[ "$(git -C "$dest" rev-parse HEAD)" == "$commit" ]] || { echo "pinned checkout is not at $commit" >&2; exit 1; }
  [[ -z "$(git -C "$dest" status --porcelain)" ]] || { echo "pinned checkout has local changes" >&2; exit 1; }
  ver="$(jq -r .version "$dest/kit/.claude-plugin/plugin.json")"; echo "plugin.json version: $ver"
fi
run claude plugin marketplace remove deliver-floor
run claude plugin marketplace add "$dest"
run claude plugin install deliver@deliver-floor
if [[ $apply -eq 1 ]]; then
  mkdir -p "$root/evidence/GAP-067"
  node --no-warnings "$root/scripts/df-verify-install.ts" > "$root/evidence/GAP-067/02-after-install.json" && echo "verification: OK (evidence/GAP-067/02-after-install.json)" \
    || { echo "verification FAILED — see evidence/GAP-067/02-after-install.json" >&2; exit 1; }
  echo "Restart Claude Code to load the pinned plugin, then run: node scripts/df-verify-install.ts"
fi
