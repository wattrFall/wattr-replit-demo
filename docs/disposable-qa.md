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

## Standalone disposable PostgreSQL smoke proof

`npm run test:disposable-fixture-smoke` runs the bounded standalone shell proof and exits. It requires a **local Unix-socket Docker context** and an already present trusted `postgres:17-alpine` image (no pull), rejects inherited DOCKER_HOST, creates exact random container/role/database/credentials with memory-only storage, publishes one dynamic loopback port, checks actual identity and lease before synthetic mutation in the same psql transaction, rolls back, deliberately rejects a wrong lease, then verifies a new connection observes no forbidden table. It stops only the exact returned container ID. It never invokes app migrations, tests, deployment, or configured DATABASE_URL.

Implementation evidence (23 Dec 2026, macOS local Docker 28.0.4): exact committed shell script at `79f399f` executed successfully (exit 0), positive synthetic value 7, wrong marker raised exception before CREATE, subsequent check found no table. Cleanup confirmed exact container removed and no QA-labeled/name-prefix containers remained. This demonstrates actual standalone PostgreSQL behavior, not the app's driver, pool, migrations, or child-server connections. Those remain blocked until independently verified; npm destructive test and direct test module are still disabled. The broader issue #8 gate is not yet continuous CI.

### Independent review hardening

The standalone proof now fails unless the negative test returns **psql exit 3 and exact SQLSTATE PQA01 with sentinel WATTR_QA_WRONG_MARKER_BLOCK**. Unrelated SQL/connection failures cannot count as proof. The positive insert must output exactly 7. Cleanup verifies the exact returned full container ID and unique label before stopping it, then requires a successful exact-ID Docker query with empty result; a daemon/query error never means removed.

`npm run test:disposable-fixture-regressions` runs deterministic fake Docker subprocess tests without a real daemon/database. Five test groups cover expected success and false success for connection-refused (exit 2), wrong SQLSTATE/message/status, wrong positive value, daemon failure before or after stop, remaining ID and wrong ownership label. The exact corrected real shell script at `4f42e0f` also ran against one new isolated Mac PostgreSQL 17 container, exit 0 including exact PQA01/status 3 and verified removal. Destructive app tests stay blocked.
