# Disposable QA database safety (issue #8)

The product-learning integration test disables immutable triggers, changes schema and rewrites seeded rows. It must never run against an inherited database. **This draft intentionally disables the destructive test through both the npm entry point and the direct test module.** No database connection, migrations, cleanup or child test server can be started by either entry point, including when a syntactically valid fixture descriptor is present.

The initial proposal checked an environment descriptor and issued a read-only identity query but then closed the verified pool before spawning migrations. Its cleanup and child server could also obtain new, unverified clients. That was not a sufficient isolation proof. The independent check therefore returned HOLD; this revision fails closed until an actual disposable runner can be implemented and independently tested. Do not treat the pure guard test as approval to run destructive database tests.

## What is implemented and tested
- Strict canonical `postgresql://` or `postgres://` loopback TCP descriptor; no whitespace, tabs, empty query/fragment, alternate DNS, port normalization, credentials overrides, or inherited PG* variables.
- Explicit lease ID, unique-shaped database/role name, password shape validation.
- A future read-only proof helper comparing actual database, role and database-side lease marker; tested only with a deterministic stub. The destructive entry points intentionally do not use it to open a live connection.
- `npm run test:disposable-guard` runs database-free unit tests. The npm destructiveness gate and direct module remain disabled independently, even for valid descriptor.

## Before enabling #8 destructive QA
1. Implement a new private ephemeral local Postgres container/network per job with random fixture role/database/credential and non-public connection endpoint; do not reuse a running database/container, inherited DATABASE_URL, local development DB, Neon or staging. No persistent volume or existing customer data.
2. Verify exact DB identity and marker on the **same connected client(s)** used for migration and each destructive test/cleanup operation, not just a preliminary connection. Prove the child server uses the private fixture only and cannot fall back, reconnect to a real target, or change connection options. Separate container and least-privilege access are additional safeguards; a string-shaped lease is not proof by itself.
3. Independently exercise positive fixture, invalid target, wrong marker/role/DB, reconnect, cleanup failure, and child server attempts on a true disposable PostgreSQL environment; prove the original database remains unchanged and teardown only removes owned resources. Only then unblock the npm and direct test paths.
4. Do not run the existing broader `release:gates` against a real database: its other migration/setup/test scripts are still unguarded. A separate #8 packet must isolate the entire runner. No Cloudflare/Neon/deployment settings or credentials are altered by this draft.
