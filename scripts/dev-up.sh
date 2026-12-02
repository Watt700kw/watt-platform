#!/usr/bin/env bash
#
# Bring a fresh container to the point where `npm test` can run.
#
# The test suites expect `DATABASE_URL=postgresql://watt:watt@localhost:5432/watt`. This
# script provides that database.
#
# What a fresh container is missing:
#
#   1. `node_modules`: `npm ci`, a few seconds.
#   2. A running PostgreSQL. The cluster exists in the image; it is not started.
#   3. A role and a database to connect as.
#
# There is no migration step. `DATABASE_URL` is a base URL: `src/db/schema.test.ts` and
# the harness create throwaway databases from it (`watt_migrated_$$`) and run `migrate()`
# against those. The database this script makes is a connection target and stays empty,
# which is why the role needs `CREATEDB` and little else.
#
# Idempotent. Run it as often as you like.
#
#     bash scripts/dev-up.sh
#     export DATABASE_URL=postgresql://watt:watt@localhost:5432/watt
#     npm test
#
# The password is `watt`, on `localhost` in a container that is thrown away, and it also
# appears in `.github/workflows/ci.yml`. It is configuration, not a credential.
set -euo pipefail

cd "$(dirname "$0")/.."

ROLE=watt
PASSWORD=watt
DB=watt
PORT=5432
URL="postgresql://${ROLE}:${PASSWORD}@localhost:${PORT}/${DB}"

say() { printf '  %s\n' "$*"; }

# 1. Dependencies.
if [ -f node_modules/.package-lock.json ]; then
  say "node_modules: present"
else
  say "node_modules: installing"
  npm ci --no-audit --no-fund >/dev/null
  say "node_modules: installed"
fi

# 2. The server. The image ships a cluster; it does not start one.
if pg_isready -q -p "$PORT" 2>/dev/null; then
  say "postgres: already accepting connections on ${PORT}"
else
  if ! command -v pg_ctlcluster >/dev/null 2>&1; then
    say "postgres: pg_ctlcluster is not on PATH."
    say "          This script only knows how to start a Debian/Ubuntu cluster."
    say "          Start a PostgreSQL 16 yourself and set DATABASE_URL at it."
    exit 1
  fi
  version="$(pg_lsclusters -h 2>/dev/null | awk 'NR==1 {print $1}')"
  if [ -z "$version" ]; then
    say "postgres: no cluster exists in this image. Nothing to start."
    exit 1
  fi
  say "postgres: starting cluster ${version}/main"
  pg_ctlcluster "$version" main start
  for _ in $(seq 1 30); do
    pg_isready -q -p "$PORT" 2>/dev/null && break
    sleep 1
  done
  pg_isready -p "$PORT"
fi

# 3. The role and the database. `su postgres` needs root.
as_postgres() { su postgres -c "$1"; }

if [ "$(id -u)" -ne 0 ] && ! psql "$URL" -qc 'select 1' >/dev/null 2>&1; then
  say "role/db: not root and ${URL} does not connect. Create the role and database by hand."
  exit 1
fi

if [ "$(as_postgres "psql -tAc \"select 1 from pg_roles where rolname='${ROLE}'\"")" = "1" ]; then
  say "role ${ROLE}: present"
else
  as_postgres "psql -qc \"CREATE ROLE ${ROLE} LOGIN PASSWORD '${PASSWORD}' CREATEDB\""
  say "role ${ROLE}: created, with CREATEDB — the suite clones databases from this one"
fi

if [ "$(as_postgres "psql -tAc \"select 1 from pg_database where datname='${DB}'\"")" = "1" ]; then
  say "database ${DB}: present"
else
  as_postgres "createdb -O ${ROLE} ${DB}"
  say "database ${DB}: created, and it stays empty on purpose"
fi

# 4. Say it connects, rather than assuming the three steps above add up to that.
psql "$URL" -qtc 'select 1' >/dev/null
say "connected as ${ROLE} to ${DB}"

cat <<EOF

Ready. The suite needs DATABASE_URL in the environment:

  export DATABASE_URL=${URL}
  npm test

Without it the schema tests skip, and under CI a skip is a failure
(test/harness/environment.ts).
EOF
