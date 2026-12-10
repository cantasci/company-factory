#!/usr/bin/env bash
# SPK-INT2 Postgres run: starts a throw-away postgres:17-alpine container bound to 127.0.0.1, runs the ledger tests and the
# negative control against it, writes the logs next to this script, and removes the container. No data leaves the machine.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
name=cf-int2-pg
image=postgres:17-alpine
port=55432
export CF_PG_PASSWORD="$(openssl rand -hex 16)" CF_PG_PORT=$port CF_PG_DB=ledger

docker rm -f "$name" >/dev/null 2>&1 || true
trap 'docker rm -f "$name" >/dev/null 2>&1 || true' EXIT
docker run -d --name "$name" -e POSTGRES_PASSWORD="$CF_PG_PASSWORD" -e POSTGRES_DB=ledger -p 127.0.0.1:$port:5432 "$image" >/dev/null
for _ in $(seq 1 60); do docker exec "$name" pg_isready -U postgres -d ledger -h 127.0.0.1 >/dev/null 2>&1 && break; sleep 0.5; done

{
  echo "# SPK-INT2 ledger tests on Postgres — $(date -u +%Y-%m-%dT%H:%M:%SZ)"
  echo "# image: $(docker image inspect "$image" --format '{{index .RepoDigests 0}}')"
  echo "# server: $(docker exec "$name" postgres --version)"
  echo "# node: $(node --version); pg driver: $(node -p "require('$here/prototype/node_modules/pg/package.json').version")"
  echo "# command: node --no-warnings --test test/ledger-pg.test.mjs"
  (cd "$here/prototype" && node --no-warnings --test test/ledger-pg.test.mjs) 2>&1
} | tee "$here/02-ledger-postgres-tests.log"

{
  echo "# SPK-INT2 negative control on Postgres (check-then-write without a row lock) — $(date -u +%Y-%m-%dT%H:%M:%SZ)"
  (cd "$here/prototype" && node --no-warnings test/negative-control-pg.mjs 5) 2>&1
} | tee "$here/03-negative-control-postgres.log"
