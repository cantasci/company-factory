#!/usr/bin/env bash
# Runs the whole test suite with everything it needs: a throw-away Postgres container (bound to 127.0.0.1, random password,
# removed on exit) and the Docker-backed sandbox tests (CF_DOCKER_TESTS=1). Without this script those tests are skipped, not passed.
# Two phases: every test file in parallel (npm test), then the npx installer tests alone (CF_NPX_TESTS=1): they install
# Ruflo (about 1 GB) and run Postgres and Claude Code's CLI, and under the parallel load of the other Docker tests they
# slowed down past their time limits (evidence/P1/08-tests-full-v0.1.1.log); alone they take about 5 minutes.
# Usage: scripts/test-full.sh [log-file]
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
name="cf-test-pg-$$"
image='postgres:17-alpine@sha256:f9cf3e1f0066f0eb0c48707d864f0ac5941e9ff454a072077d97a4d278d07d73'
export CF_PG_PASSWORD="$(openssl rand -hex 16)" CF_PG_PORT="${CF_PG_PORT:-55433}" CF_PG_DB=factory CF_DOCKER_TESTS=1
trap 'docker rm -f "$name" >/dev/null 2>&1 || true' EXIT
docker run -d --name "$name" -e POSTGRES_PASSWORD="$CF_PG_PASSWORD" -e POSTGRES_DB=factory -p "127.0.0.1:$CF_PG_PORT:5432" "$image" >/dev/null
for _ in $(seq 1 60); do docker exec "$name" pg_isready -U postgres -d factory -h 127.0.0.1 >/dev/null 2>&1 && break; sleep 0.5; done
cd "$root"
if [ -n "${1:-}" ]; then
  { echo "# company-factory tests — $(date -u +%Y-%m-%dT%H:%M:%SZ); node $(node --version); $(docker exec "$name" postgres --version); docker $(docker version --format '{{.Server.Version}}'); $(uname -sr)"
    echo "# command: scripts/test-full.sh (npm test with CF_PG_* and CF_DOCKER_TESTS=1, then the npx installer tests alone with CF_NPX_TESTS=1)"
    rc=0; npm test 2>&1 || rc=$?
    echo "# phase 2: the npx installer tests alone"
    CF_NPX_TESTS=1 node --no-warnings --test tests/npx/install.test.ts 2>&1 || rc=$?
    echo "# leftover test containers: $(docker ps -a --format '{{.Names}}' | grep -c -E '^cf-(s3|run)-' || true); leftover test networks: $(docker network ls --format '{{.Name}}' | grep -c '^cf-s3-' || true)"
    exit "$rc"; } | tee "$1"
else
  rc=0; npm test || rc=$?
  CF_NPX_TESTS=1 node --no-warnings --test tests/npx/install.test.ts || rc=$?
  exit "$rc"
fi
