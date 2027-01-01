import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// Every subprocess 'docker' command goes to this fake CLI (including context checks).
// No database, network, real Docker daemon or credentials are used.
const fake = `#!/bin/sh
set -eu
cid=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
if [ "$1" = context ]; then
  case "$2" in show) echo fake-local;; inspect) echo unix:///tmp/fake-unused.sock;; *) exit 77;; esac
  exit 0
fi
test "$1" = --context
test "$2" = fake-local
shift 2
case "$1" in
 run)
  while [ "$#" -gt 0 ]; do
    if [ "$1" = --label ]; then shift; printf '%s' "$1" | sed 's/^org.wattr.qa.fixture=//' > "$FAKE_STATE/lease"; fi
    shift
  done
  echo "$cid";;
 port) echo 127.0.0.1:54321;;
 exec)
  case "$*" in
   *pg_isready*)
    if [ "$FAKE_SCENARIO" = socket-ready-before-tcp ]; then
      case "$*" in
        *"-h 127.0.0.1"*)
          if [ -e "$FAKE_STATE/tcp-ready" ]; then exit 0; fi
          if [ -e "$FAKE_STATE/tcp-probe-seen" ]; then : > "$FAKE_STATE/tcp-ready"; exit 0; fi
          : > "$FAKE_STATE/tcp-probe-seen"; exit 1;;
        *) : > "$FAKE_STATE/socket-probe-seen"; exit 0;;
      esac
    fi;;
   *"current_setting"*"IS NULL"*)
    if [ "$FAKE_SCENARIO" = socket-ready-before-tcp ] && [ ! -e "$FAKE_STATE/tcp-probe-seen" ]; then
      echo "psql: connection refused" >&2; exit 2
    fi
    echo t;;
   *"ALTER DATABASE"*) ;;
   *"to_regclass"*) echo t;;
   *)
    query="$(cat)"
    case "$query" in
      *WATTR_QA_WRONG_MARKER_BLOCK*)
        case "$FAKE_SCENARIO" in
          connection-refused) echo "psql: connection refused" >&2; exit 2;;
          unrelated-sql) echo "ERROR:  42601: syntax error" >&2; exit 3;;
          wrong-message) echo "ERROR:  PQA01: unrelated" >&2; exit 3;;
          fake-sentinel-wrong-status) echo "ERROR:  PQA01: WATTR_QA_WRONG_MARKER_BLOCK" >&2; exit 2;;
          *) echo "ERROR:  PQA01: WATTR_QA_WRONG_MARKER_BLOCK" >&2; exit 3;;
        esac;;
      *synthetic_marker*) if [ "$FAKE_SCENARIO" = wrong-value ]; then echo 8; else echo 7; fi;;
      *) exit 78;;
    esac;;
  esac;;
 ps)
  case "$FAKE_SCENARIO" in
    daemon-before-stop) echo "Docker daemon unavailable" >&2; exit 1;;
    daemon-after-stop) if [ -e "$FAKE_STATE/stopped" ]; then echo "Docker daemon unavailable" >&2; exit 1; fi;;
    poll-query-failure) if [ -e "$FAKE_STATE/stopped" ]; then echo "Docker daemon unavailable while polling" >&2; exit 1; fi;;
  esac
  case "$*" in *"id=$cid"*) ;; *) exit 79;; esac
  if [ "$FAKE_SCENARIO" = wrong-id-before-stop ] && [ ! -e "$FAKE_STATE/stopped" ]; then echo bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb
  elif [ "$FAKE_SCENARIO" = wrong-id-after-stop ] && [ -e "$FAKE_STATE/stopped" ]; then echo bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb
  elif [ ! -e "$FAKE_STATE/stopped" ] || [ "$FAKE_SCENARIO" = still-present ]; then echo "$cid"
  elif [ "$FAKE_SCENARIO" = delayed-remove ]; then
    count=0
    if [ -f "$FAKE_STATE/poll-count" ]; then count="$(cat "$FAKE_STATE/poll-count")"; fi
    count=$((count + 1)); printf '%s' "$count" > "$FAKE_STATE/poll-count"
    if [ "$count" -le 2 ]; then echo "$cid"; fi
  fi;;
 inspect)
  test "$4" = "$cid"
  if [ "$FAKE_SCENARIO" = wrong-owner ]; then echo "$cid wrong"; else echo "$cid $(cat "$FAKE_STATE/lease")"; fi;;
 stop)
  test "$4" = "$cid"
  printf '%s' "$4" > "$FAKE_STATE/stopped"
  echo "$cid";;
 *) echo "unexpected fake Docker command" >&2; exit 80;;
esac
`;
const script = fileURLToPath(new URL("./prove-disposable-qa-fixture.sh", import.meta.url));
function run(scenario) {
  const dir = mkdtempSync(join(tmpdir(), "wattr-fixture-shell-test-"));
  try {
    const docker = join(dir, "docker");
    writeFileSync(docker, fake, { mode: 0o700 });
    const result = spawnSync("/bin/sh", [script], {
      encoding: "utf8", timeout: 10000,
      env: { ...process.env, DOCKER_HOST: "", PATH: dir + ":" + process.env.PATH, FAKE_STATE: dir, FAKE_SCENARIO: scenario },
    });
    let stopped = null;
    try { stopped = readFileSync(join(dir, "stopped"), "utf8"); } catch {}
    return { ...result, output: result.stdout + result.stderr, stopped };
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
test("exact wrong-marker SQLSTATE exit is accepted and owned removal verified", () => {
  const r = run("normal");
  assert.equal(r.status, 0, r.output);
  assert.match(r.output, /Same-client proof and synthetic value 7 verified/);
  assert.match(r.output, /PQA01, psql status 3/);
  assert.match(r.output, /Negative test confirmed no table created/);
  assert.match(r.output, /Owned fixture container removed/);
  assert.equal(r.stopped, "a".repeat(64));
});
test("socket-only initialization readiness cannot be mistaken for the TCP psql endpoint", () => {
  const r = run("socket-ready-before-tcp");
  assert.equal(r.status, 0, r.output);
  assert.match(r.output, /Same-client proof and synthetic value 7 verified/);
  assert.match(r.output, /Owned fixture container removed/);
  assert.equal(r.stopped, "a".repeat(64));
});
test("connection failure, unrelated SQL failure, wrong message, and wrong status are never proof", () => {
  for (const scenario of ["connection-refused", "unrelated-sql", "wrong-message", "fake-sentinel-wrong-status"]) {
    const r = run(scenario);
    assert.notEqual(r.status, 0, scenario);
    assert.match(r.output, /did not produce the exact expected SQLSTATE and exit status/, scenario);
    assert.doesNotMatch(r.output, /Negative test confirmed no table created/, scenario);
    assert.equal(r.stopped, "a".repeat(64));
  }
});
test("unrelated value cannot pass the positive proof", () => {
  const r = run("wrong-value");
  assert.notEqual(r.status, 0);
  assert.doesNotMatch(r.output, /Same-client proof and synthetic value 7 verified/);
});
test("daemon failure after stop or remaining ID cannot be reported as removal", () => {
  for (const scenario of ["daemon-after-stop", "still-present"]) {
    const r = run(scenario);
    assert.notEqual(r.status, 0, scenario);
    assert.doesNotMatch(r.output, /Owned fixture container removed/, scenario);
    assert.match(r.output, /Could not verify owned fixture removal|Owned fixture container remains/, scenario);
    assert.equal(r.stopped, "a".repeat(64));
  }
});
test("delayed exact-ID removal is accepted after bounded polling", () => {
  const r = run("delayed-remove");
  assert.equal(r.status, 0, r.output);
  assert.match(r.output, /Owned fixture container removed/);
  assert.equal(r.stopped, "a".repeat(64));
});
test("persistent IDs, poll errors, and unexpected IDs fail closed", () => {
  for (const scenario of ["still-present", "poll-query-failure", "wrong-id-after-stop", "wrong-id-before-stop"]) {
    const r = run(scenario);
    assert.notEqual(r.status, 0, scenario);
    assert.doesNotMatch(r.output, /Owned fixture container removed/, scenario);
    assert.equal(r.stopped, scenario === "wrong-id-before-stop" ? null : "a".repeat(64), scenario);
    if (scenario === "still-present") assert.match(r.output, /remains after bounded removal wait/);
    if (scenario === "poll-query-failure") assert.match(r.output, /Docker query failed/);
    if (scenario === "wrong-id-after-stop") assert.match(r.output, /Unexpected Docker ID while verifying removal/);
    if (scenario === "wrong-id-before-stop") assert.match(r.output, /Unexpected Docker ID query result/);
  }
});
test("unsafe presence-query failure or wrong owner cannot stop an unrelated resource", () => {
  for (const scenario of ["daemon-before-stop", "wrong-owner"]) {
    const r = run(scenario);
    assert.notEqual(r.status, 0, scenario);
    assert.equal(r.stopped, null, scenario);
    assert.doesNotMatch(r.output, /Owned fixture container removed/, scenario);
    assert.match(r.output, /Could not verify owned fixture presence|Fixture ownership did not match/, scenario);
  }
});
