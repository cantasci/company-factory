#!/usr/bin/env bash
# SPK-INT3 container run (GAP-062): runs container/container.test.mjs against the local Docker daemon and writes the log.
# Creates two internal networks and three containers with random suffixes; the test removes them at the end.
# Network note: only the NEGATIVE CONTROL container has a route out; it opens one TCP connection to 1.1.1.1:443 (no data)
# and resolves example.com. The hardened container has no route out at all.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
image='node@sha256:4e5e4d771c83a7427bf92fa7706b43a3bb0e0374ff2583319a4af2e46e05e694'
{
  echo "# SPK-INT3 container run — $(date -u +%Y-%m-%dT%H:%M:%SZ)"
  echo "# docker: $(docker version --format '{{.Server.Version}} {{.Server.Os}}/{{.Server.Arch}}'); image: $image (node:22-alpine)"
  echo "# hardened flags: --read-only --tmpfs /tmp:size=16m,noexec,nosuid,nodev --user 1000:1000 --cap-drop ALL --security-opt no-new-privileges"
  echo "#                 --pids-limit 64 --memory 128m --memory-swap 128m --cpus 0.5 --network <internal, proxy only> --entrypoint <executable>"
  echo "# transparency: the first run on 2026-12-08 failed 1/8 (environment test): the image's shell entrypoint"
  echo "#   (docker-entrypoint.sh) added PWD/SHLVL. containerRunArgv now sets --entrypoint to the executable; the expectation was not relaxed."
  echo "# command: node --no-warnings --test container/container.test.mjs"
  (cd "$here/prototype" && node --no-warnings --test container/container.test.mjs) 2>&1
  echo "# leftover containers: $(docker ps -a --format '{{.Names}}' | grep -c cf-int3 || true); leftover networks: $(docker network ls --format '{{.Name}}' | grep -c cf-int3 || true)"
} | tee "$here/02-container-tests.log"
