#!/usr/bin/env bash
# This command's entry (its own file: a permission rule cannot name a path with ".."). Runs company-factory's command script.
exec node --no-warnings "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/../../runtime/scripts/cf.ts" "$@"
