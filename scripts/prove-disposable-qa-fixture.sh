#!/bin/sh
# Issue #8: bounded, real PostgreSQL smoke proof. Never reads DATABASE_URL,
# connects to an existing database, pulls images, or enables destructive app QA.
set -eu
if [ -n "${DOCKER_HOST:-}" ]; then
  echo "Refusing inherited DOCKER_HOST; use a local Docker context." >&2
  exit 1
fi
context="$(docker context show)"
endpoint="$(docker context inspect --format '{{.Endpoints.docker.Host}}' "$context")"
case "$endpoint" in
  unix:///*) ;;
  *) echo "Refusing a nonlocal Docker endpoint." >&2; exit 1 ;;
esac
local_docker() { docker --context "$context" "$@"; }
id="$(node -p "require('node:crypto').randomBytes(16).toString('hex')")"
name="wattr_qa_$id"
export POSTGRES_USER="$name" POSTGRES_DB="$name"
export POSTGRES_PASSWORD="$(node -p "require('node:crypto').randomBytes(32).toString('hex')")"
container=""
exact_container_query() {
  local_docker ps -aq --no-trunc --filter "id=$container"
}
cleanup() {
  status=$?
  trap - EXIT
  if [ -n "$container" ]; then
    if ! found="$(exact_container_query)"; then
      echo "Could not verify owned fixture presence; Docker query failed." >&2
      status=1
    elif [ -z "$found" ]; then
      echo "Owned fixture container already absent"
    elif [ "$found" != "$container" ]; then
      echo "Unexpected Docker ID query result; refusing cleanup." >&2
      status=1
    else
      if ! owner="$(local_docker inspect --format '{{.Id}} {{index .Config.Labels "org.wattr.qa.fixture"}}' "$container")"; then
        echo "Could not verify owned fixture label; refusing cleanup." >&2
        status=1
      elif [ "$owner" != "$container $id" ]; then
        echo "Fixture ownership did not match; refusing cleanup." >&2
        status=1
      elif ! local_docker stop -t 2 "$container" >/dev/null; then
        echo "Could not stop the owned fixture container; inspect its exact ID." >&2
        status=1
      else
        removed=0
        for attempt in $(seq 1 10); do
          if ! remaining="$(exact_container_query)"; then
            echo "Could not verify owned fixture removal; Docker query failed." >&2
            status=1
            break
          elif [ -z "$remaining" ]; then
            removed=1
            break
          elif [ "$remaining" != "$container" ]; then
            echo "Unexpected Docker ID while verifying removal; refusing to claim cleanup." >&2
            status=1
            break
          elif [ "$attempt" -lt 10 ]; then
            sleep 1
          fi
        done
        if [ "$removed" -eq 1 ]; then
          echo "Owned fixture container removed"
        elif [ "$status" -eq 0 ]; then
          echo "Owned fixture container remains after bounded removal wait: $container" >&2
          status=1
        fi
      fi
    fi
  fi
  exit "$status"
}
trap cleanup EXIT
# A fresh image instance, no bind mounts/volumes, no existing database, memory-only storage.
container="$(local_docker run --pull=never --rm -d --name "$name" --label "org.wattr.qa.fixture=$id" \
  --cpus=0.5 --memory=256m --tmpfs /var/lib/postgresql/data:rw,size=128m \
  -p 127.0.0.1::5432 -e POSTGRES_USER -e POSTGRES_DB -e POSTGRES_PASSWORD postgres:17-alpine)"
case "$container" in
  ""|*[!a-f0-9]*) echo "Docker did not return a canonical owned ID." >&2; exit 1 ;;
esac
test "${#container}" -eq 64
ready=0
for i in $(seq 1 20); do
  if local_docker exec "$container" pg_isready -h 127.0.0.1 -U "$name" -d "$name" >/dev/null 2>&1; then ready=1; break; fi
  sleep 1
done
test "$ready" -eq 1
port="$(local_docker port "$container" 5432/tcp | sed -n 's/^127\.0\.0\.1://p')"
test -n "$port"
echo "New synthetic DB ready on random loopback port (credentials redacted)"
# Every SQL command runs inside this exact newly owned container. No host PG variables.
psql_in_fixture() {
  local_docker exec -i "$container" sh -c 'PGPASSWORD="$POSTGRES_PASSWORD" exec psql "$@"' sh \
    -h 127.0.0.1 -U "$name" -d "$name" -v ON_ERROR_STOP=1 "$@"
}
test "$(psql_in_fixture -Atqc "SELECT current_setting('wattr.qa_fixture_id', true) IS NULL")" = t
psql_in_fixture -c "ALTER DATABASE $name SET wattr.qa_fixture_id TO '$id'" >/dev/null
# Identity proof and permitted synthetic mutation happen on the SAME client/transaction.
positive="$(psql_in_fixture -Atq <<SQL
BEGIN;
DO \$guard\$
BEGIN
 IF current_database() <> '$name' OR current_user <> '$name' OR current_setting('wattr.qa_fixture_id', true) IS DISTINCT FROM '$id' THEN
  RAISE EXCEPTION 'identity proof failed';
 END IF;
END
\$guard\$;
CREATE TEMP TABLE synthetic_marker (value integer);
INSERT INTO synthetic_marker VALUES (7);
SELECT value FROM synthetic_marker;
ROLLBACK;
SQL
)"
test "$positive" = 7
echo "Same-client proof and synthetic value 7 verified"
# Deliberately wrong proof blocks the following statement in the same transaction.
if negative="$(psql_in_fixture -v VERBOSITY=verbose 2>&1 <<SQL
BEGIN;
DO \$guard\$
BEGIN
 IF current_setting('wattr.qa_fixture_id', true) IS DISTINCT FROM 'wrong' THEN
  RAISE EXCEPTION USING ERRCODE = 'PQA01', MESSAGE = 'WATTR_QA_WRONG_MARKER_BLOCK';
 END IF;
END
\$guard\$;
CREATE TABLE should_never_exist (value integer);
COMMIT;
SQL
)"
then echo "ERROR invalid proof was accepted"; exit 1
else
  negative_status=$?
  # psql ON_ERROR_STOP uses status 3 for script errors. Connection error status 2,
  # arbitrary SQL errors, Docker failures and missing sentinel cannot pass.
  if [ "$negative_status" -ne 3 ] || ! printf '%s\n' "$negative" | grep -Fxq 'ERROR:  PQA01: WATTR_QA_WRONG_MARKER_BLOCK'; then
    echo "Wrong-marker check did not produce the exact expected SQLSTATE and exit status." >&2
    exit 1
  fi
  echo "Wrong-marker query blocked before mutation (PQA01, psql status 3)"
fi
# Verify a new connection never observes the forbidden persistent mutation.
test "$(psql_in_fixture -Atqc "SELECT to_regclass('public.should_never_exist') IS NULL")" = t
echo "Negative test confirmed no table created"
