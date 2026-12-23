# Disposable QA database (first safety guard for issue #8)

The product-learning integration test modifies schema triggers and seeded rows. It must never run against an inherited development, staging, Neon or production database. The public npm script now verifies a local, uniquely named database and its explicit database-side lease **before** running migrations. The test's direct entry point independently verifies the same guard before opening its mutation-capable pool.

The guard is not an isolation system for the rest of `release:gates` yet: issue #8 tracks the complete CI/container runner and other destructive tests. **Do not run the full existing release gate against a real database.** No Cloudflare/Neon settings are changed here.

## Create a fresh synthetic fixture only

Use a dedicated local throwaway PostgreSQL 16 container, without mounting any persistent data, on an ephemeral loopback port. Do not use an existing container or PostgreSQL database. The following is an example for a developer machine with Docker and a trusted, locally available postgres:16 image; it is not run by the guard.

```sh
(
set -eu
# Never inherit a real connection string or PostgreSQL service/options.
unset DATABASE_URL WATTR_QA_FIXTURE_ID
# If other PG* connection variables are set, remove them explicitly before proceeding.
id="$(node -p "require('node:crypto').randomBytes(16).toString('hex')")"
export WATTR_QA_FIXTURE_ID="$id"
name="wattr_qa_$id"
export POSTGRES_USER="$name" POSTGRES_DB="$name"
export POSTGRES_PASSWORD="$(node -p "require('node:crypto').randomBytes(32).toString('hex')")"
# Only remove the exact fresh container created by this command if successful.
container="$(docker run --pull=never -d --rm --name "$name" \
  -p 127.0.0.1::5432 -e POSTGRES_USER -e POSTGRES_DB -e POSTGRES_PASSWORD postgres:16)"
trap 'docker stop "$container" >/dev/null' EXIT
ready=0
for i in $(seq 1 30); do
  if docker exec "$container" pg_isready -U "$name" -d "$name" >/dev/null 2>&1; then ready=1; break; fi
  sleep 1
done
test "$ready" -eq 1
port="$(docker port "$container" 5432/tcp | sed -n 's/^127\.0\.0\.1://p')"
test -n "$port"
# Marker is installed only in the fresh disposable database, never in an existing DB.
docker exec "$container" psql -U "$name" -d "$name" -v ON_ERROR_STOP=1 \
  -c "ALTER DATABASE $name SET wattr.qa_fixture_id TO '$id'"
export DATABASE_URL="postgresql://$name:$POSTGRES_PASSWORD@127.0.0.1:$port/$name"
npm run test:disposable-guard
npm run test:product-learning
)
```

The lease ID must be 32 lowercase hex characters; database and role must both be `wattr_qa_<lease>`; password must be 64 lowercase hex; URL is strict TCP IPv4 loopback without query/fragment; inherited PG* options are rejected. The database-side marker, actual current database, and actual role must all match. A missing/mismatched lease or failed proof blocks the test and does not log the connection string. This proof is deliberately additional to, not a substitute for, a new isolated container.

Run `npm run test:disposable-guard` to exercise the guard without any database. The broader PostgreSQL setup/fixture workflow and Docker example require a real disposable environment; verify them independently before merging or enabling CI.
