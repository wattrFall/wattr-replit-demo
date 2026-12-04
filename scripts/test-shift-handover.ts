/**
 * Shift handover and chat bot: gap detection, write permissions, frozen and
 * once-only acknowledged handovers, append-only action history, signed Slack
 * and Teams webhooks, and one-time account linking.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import pg from "pg";
import { buildHandoverContents } from "../src/lib/handover/handover";
import { normalizeChatText, parseChatCommand, toSlackResponse, toTeamsCard, actionsMessage } from "../src/lib/handover/chat";
import { verifySlackSignature, verifyTeamsSignature } from "../server/chat-routes";
import { availableTestPort } from "./test-port";

// ---------------------------------------------------------------- pure logic
{
  const at = "2026-11-29T08:00:00.000Z";
  const contents = buildHandoverContents({
    facilityId: "sfo-01",
    generatedAt: at,
    since: "2026-11-29T00:00:00.000Z",
    actions: [
      { id: "a-owned-stale", title: "Stale", priority: "ROUTINE", ownerUserId: "u1", ownerName: "U1", incidentId: null, recommendationId: null, assetId: null, createdAt: "2026-11-28T10:00:00.000Z", updatedAt: "2026-11-28T23:00:00.000Z", lastNote: null, lastActorName: null },
      { id: "a-unowned", title: "Unowned", priority: "URGENT", ownerUserId: null, ownerName: null, incidentId: "inc-1", recommendationId: null, assetId: null, createdAt: "2026-11-29T01:00:00.000Z", updatedAt: "2026-11-29T01:00:00.000Z", lastNote: "Seen", lastActorName: "U2" },
    ],
    incidents: [{ id: "inc-1", title: "Covered", severity: "HIGH" }, { id: "inc-2", title: "Uncovered", severity: "WATCH" }],
    decisions: [
      { id: "d1", recommendationId: "rec-a", decision: "DEFER", actorName: "U1", createdAt: "2026-11-29T02:00:00.000Z" },
      { id: "d2", recommendationId: "rec-b", decision: "DEFER", actorName: "U1", createdAt: "2026-11-29T02:00:00.000Z" },
      { id: "d3", recommendationId: "rec-b", decision: "APPROVE", actorName: "U1", createdAt: "2026-11-29T03:00:00.000Z" },
    ],
  });
  assert.deepEqual(contents.actions.map((a) => a.id), ["a-unowned", "a-owned-stale"], "urgent actions come first");
  assert.deepEqual(contents.gaps.map((g) => `${g.code}:${g.cite.id}`), [
    "INCIDENT_WITHOUT_ACTION:inc-2",
    "DEFERRED_WITHOUT_ACTION:d1",
    "UNOWNED_ACTION:a-unowned",
    "NO_UPDATE_THIS_SHIFT:a-owned-stale",
  ], "a deferral later approved needs no follow-up; every other gap is reported once");
  assert.equal(contents.actions[0].lastUpdate, "U2: Seen");
  assert(contents.gaps.every((gap) => gap.cite.path.startsWith("/facilities/sfo-01/")));

  const first = buildHandoverContents({ facilityId: "sfo-01", generatedAt: at, since: null, actions: contents.actions.length ? [] : [], incidents: [], decisions: [] });
  assert.deepEqual(first.gaps, [], "an empty facility has no gaps");

  assert.equal(normalizeChatText("<at>Wattr</at>&nbsp; handover   sfo-01 "), "handover sfo-01");
  assert.equal(normalizeChatText("/wattr actions"), "actions");
  assert.deepEqual(parseChatCommand("<at>Wattr</at> handover SFO-01"), { name: "handover", facility: "sfo-01" });
  assert.deepEqual(parseChatCommand(""), { name: "help" });
  assert.deepEqual(parseChatCommand("link abcd2345"), { name: "link", code: "ABCD2345" });
  assert.equal(parseChatCommand("link short").name, "unknown");
  assert.equal(parseChatCommand("handover sfo-01 now").name, "unknown");
  assert.equal(parseChatCommand("handover ../etc").name, "unknown");
  assert.equal(parseChatCommand("approve rec-17").name, "unknown", "the bot has no write commands");

  const many = actionsMessage({
    title: "<b>Injected</b> & title",
    actions: Array.from({ length: 20 }, (_, i) => ({ title: `Task <${i}> | x`, priority: "ROUTINE", owner: null, path: `/p/${i}` })),
    baseUrl: "https://wattr.test",
    buttonPath: "/x",
  });
  const slack = toSlackResponse(many);
  assert.equal(slack.response_type, "ephemeral", "Slack replies are visible only to the person who asked");
  const sectionText = (slack.blocks.find((b) => b.type === "section") as any).text.text as string;
  assert(!sectionText.includes("<0>") && sectionText.includes("&lt;0&gt;"), "Slack text is escaped");
  assert(sectionText.includes("…and 8 more in Wattr"), "long lists are truncated");
  const card = toTeamsCard(many);
  assert.equal(card.content.version, "1.4");
  assert.equal(card.content.actions[0].type, "Action.OpenUrl");

  const body = Buffer.from("token=x&text=handover");
  const nowS = 1_800_000_000;
  const signature = "v0=" + createHmac("sha256", "secret").update(`v0:${nowS}:`).update(body).digest("hex");
  assert(verifySlackSignature({ rawBody: body, timestamp: String(nowS), signature, signingSecret: "secret", nowS }));
  assert(!verifySlackSignature({ rawBody: body, timestamp: String(nowS), signature, signingSecret: "other", nowS }));
  assert(!verifySlackSignature({ rawBody: Buffer.from("tampered"), timestamp: String(nowS), signature, signingSecret: "secret", nowS }));
  assert(!verifySlackSignature({ rawBody: body, timestamp: String(nowS), signature, signingSecret: "secret", nowS: nowS + 301 }), "replays are rejected");
  const teamsKey = randomBytes(32).toString("base64");
  const teamsAuth = "HMAC " + createHmac("sha256", Buffer.from(teamsKey, "base64")).update(body).digest("base64");
  assert(verifyTeamsSignature({ rawBody: body, authorization: teamsAuth, securityToken: teamsKey }));
  assert(!verifyTeamsSignature({ rawBody: body, authorization: "Bearer x", securityToken: teamsKey }));
  assert(!verifyTeamsSignature({ rawBody: Buffer.from("x"), authorization: teamsAuth, securityToken: teamsKey }));
}

// ------------------------------------------------------------------ API flow
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required");
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
const suffix = randomUUID().slice(0, 8);
const alice = `handover-alice-${suffix}`;
const bob = `handover-bob-${suffix}`;
const viewer = `handover-viewer-${suffix}`;
const outsider = `handover-outsider-${suffix}`;
const users = [alice, bob, viewer, outsider];
const slackSecret = randomBytes(16).toString("hex");
const teamsSecret = randomBytes(32).toString("base64");
const slackTeam = `T-${suffix}`;
const teamsTenant = `tenant-${suffix}`;
const port = await availableTestPort();
const baseUrl = `http://127.0.0.1:${port}`;

async function request(userId: string, path: string, init: RequestInit = {}) {
  const response = await fetch(`${baseUrl}${path}`, {
    ...init,
    headers: { "x-test-user-id": userId, "content-type": "application/json", ...(init.headers ?? {}) },
  });
  return { status: response.status, body: await response.json().catch(() => null) as any };
}
const postAs = (userId: string, path: string, body: unknown) => request(userId, path, { method: "POST", body: JSON.stringify(body) });

async function slackCommand(userId: string, text: string, secret = slackSecret) {
  const body = new URLSearchParams({ team_id: slackTeam, user_id: userId, command: "/wattr", text }).toString();
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = "v0=" + createHmac("sha256", secret).update(`v0:${timestamp}:${body}`).digest("hex");
  const response = await fetch(`${baseUrl}/api/integrations/slack/commands`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", "x-slack-request-timestamp": timestamp, "x-slack-signature": signature },
    body,
  });
  return { status: response.status, body: await response.json().catch(() => null) as any };
}

async function cleanup() {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("ALTER TABLE open_action_updates DISABLE TRIGGER open_action_updates_immutable");
    await client.query("ALTER TABLE shift_handovers DISABLE TRIGGER shift_handovers_guard");
    await client.query(
      `DELETE FROM open_action_updates WHERE actor_user_id = ANY($1::text[])
         OR action_id IN (SELECT id FROM open_actions WHERE created_by = ANY($1::text[]))`,
      [users],
    );
    await client.query("DELETE FROM open_actions WHERE created_by = ANY($1::text[])", [users]);
    // Seeded demo actions may have been reassigned or closed by the test.
    await client.query("UPDATE open_actions SET owner_user_id = NULL WHERE owner_user_id = ANY($1::text[])", [users]);
    await client.query(
      "DELETE FROM shift_handovers WHERE author_user_id = ANY($1::text[]) OR incoming_user_id = ANY($1::text[])",
      [users],
    );
    await client.query(
      `UPDATE shift_handovers SET acknowledged_by = NULL, acknowledged_at = NULL, acknowledgement_note = ''
       WHERE acknowledged_by = ANY($1::text[])`,
      [users],
    );
    await client.query("ALTER TABLE shift_handovers ENABLE TRIGGER shift_handovers_guard");
    await client.query("ALTER TABLE open_action_updates ENABLE TRIGGER open_action_updates_immutable");
    await client.query("DELETE FROM chat_identities WHERE user_id = ANY($1::text[])", [users]);
    await client.query("DELETE FROM chat_link_codes WHERE user_id = ANY($1::text[])", [users]);
    await client.query("DELETE FROM product_learning_errors WHERE user_id = ANY($1::text[])", [users]);
    await client.query("DELETE FROM users WHERE id = ANY($1::text[])", [users]);
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

await cleanup();
const seededBefore = (await pool.query(
  "SELECT id, acknowledged_at, (SELECT count(*)::int FROM open_actions WHERE provenance = 'SIMULATED' AND status = 'OPEN') AS open FROM shift_handovers WHERE provenance = 'SIMULATED'",
)).rows;
for (const [id, name, role, operate] of [
  [alice, "Alice (test)", "OPERATOR", true],
  [bob, "Bob (test)", "OPERATOR", true],
  [viewer, "Val (test)", "VIEWER", false],
] as const) {
  await pool.query("INSERT INTO users (id, display_name) VALUES ($1, $2)", [id, name]);
  await pool.query("INSERT INTO memberships (user_id, organization_id, role) VALUES ($1, 'wattr-demo', $2)", [id, role]);
  await pool.query(
    "INSERT INTO facility_permissions (user_id, facility_id, can_view, can_operate, can_edit_model) VALUES ($1, 'sfo-01', true, $2, false)",
    [id, operate],
  );
}
await pool.query("INSERT INTO users (id, display_name) VALUES ($1, 'Outsider (test)')", [outsider]);

const server = spawn("node_modules/.bin/tsx", ["server/index.ts"], {
  env: {
    ...process.env, NODE_ENV: "test", PORT: String(port),
    SLACK_SIGNING_SECRET: slackSecret, TEAMS_OUTGOING_WEBHOOK_SECRET: teamsSecret, PUBLIC_APP_URL: "https://wattr.example",
  },
  stdio: ["ignore", "pipe", "pipe"],
});
let stderr = "";
server.stderr.on("data", (chunk) => { stderr += String(chunk); });

try {
  const deadline = Date.now() + 30_000;
  let healthy = false;
  while (Date.now() < deadline) {
    try { if ((await fetch(`${baseUrl}/api/health`)).ok) { healthy = true; break; } } catch {}
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  if (!healthy) throw new Error(`Test server did not start on ${port}: ${stderr}`);

  // Reading needs a view grant; writing needs an operator or engineer seat.
  const viewed = await request(viewer, "/api/facilities/sfo-01/handover");
  assert.equal(viewed.status, 200);
  assert.equal(viewed.body.canWrite, false);
  assert.equal((await postAs(viewer, "/api/facilities/sfo-01/actions", { title: "Nope" })).status, 403);
  assert.equal((await request(outsider, "/api/facilities/sfo-01/handover")).status, 403, "no organization membership, no handover");

  // Creating actions validates every reference against this facility.
  assert.equal((await postAs(alice, "/api/facilities/sfo-01/actions", { title: "  " })).status, 400);
  assert.equal((await postAs(alice, "/api/facilities/sfo-01/actions", { title: "x", incidentId: "inc-999" })).status, 400);
  assert.equal((await postAs(alice, "/api/facilities/sfo-01/actions", { title: "x", ownerUserId: outsider })).status, 400);
  assert.equal((await postAs(alice, "/api/facilities/sfo-01/actions", { title: "x", assetId: "../etc" })).status, 400);
  assert.equal((await postAs(alice, "/api/facilities/sfo-01/actions", { title: "x", priority: "PANIC" })).status, 400);
  const created = await postAs(alice, "/api/facilities/sfo-01/actions", {
    title: "Send CDU-03 pump logs to the vendor", detail: "Logs from 05:30–06:00", priority: "URGENT",
    ownerUserId: bob, incidentId: "inc-204", assetId: "cdu-03",
  });
  assert.equal(created.status, 201);
  assert.equal(created.body.owner_user_id, bob);
  assert.equal(created.body.provenance, "CURATED");
  const actionId = created.body.id as string;
  const unowned = await postAs(alice, "/api/facilities/sfo-01/actions", { title: "Walk Row 15" });
  assert.equal(unowned.status, 201);

  const current = (await request(bob, "/api/facilities/sfo-01/handover")).body.current;
  assert(current.gaps.some((gap: any) => gap.code === "UNOWNED_ACTION" && gap.cite.id === unowned.body.id));
  assert(current.incidents.find((incident: any) => incident.id === "inc-204").followUpActionIds.includes(actionId));

  // Updates append to history; closing needs a reason.
  const updates = `/api/facilities/sfo-01/actions/${actionId}/updates`;
  assert.equal((await postAs(alice, updates, { kind: "NOTE", note: "" })).status, 400);
  assert.equal((await postAs(alice, updates, { kind: "STATUS", status: "DONE" })).status, 400);
  assert.equal((await postAs(alice, updates, { kind: "REASSIGNED", ownerUserId: bob })).status, 409);
  assert.equal((await postAs(viewer, updates, { kind: "NOTE", note: "hi" })).status, 403);
  assert.equal((await postAs(alice, "/api/facilities/sfo-01/actions/not-a-uuid/updates", { kind: "NOTE", note: "x" })).status, 404);
  assert.equal((await postAs(alice, updates, { kind: "NOTE", note: "Vendor portal down; emailed instead" })).status, 200);
  const reassigned = await postAs(alice, updates, { kind: "REASSIGNED", ownerUserId: alice, note: "Taking it" });
  assert.equal(reassigned.status, 200);
  assert.equal(reassigned.body.action.owner_user_id, alice);
  const done = await postAs(alice, updates, { kind: "STATUS", status: "DONE", note: "Vendor confirmed receipt" });
  assert.equal(done.body.action.status, "DONE");
  assert.equal((await postAs(alice, updates, { kind: "REASSIGNED", ownerUserId: bob })).status, 409, "closed actions are reopened before reassigning");
  assert.deepEqual(done.body.history.map((entry: any) => entry.kind), ["CREATED", "NOTE", "REASSIGNED", "STATUS"]);
  const reopened = await postAs(alice, updates, { kind: "STATUS", status: "OPEN", note: "Vendor asked for more" });
  assert.equal(reopened.body.action.status, "OPEN");
  assert.equal(reopened.body.action.closed_at, null);
  await assert.rejects(pool.query("UPDATE open_action_updates SET note = 'edited' WHERE action_id = $1", [actionId]), /immutable/);
  await assert.rejects(pool.query("DELETE FROM open_action_updates WHERE action_id = $1", [actionId]), /immutable/);

  // Issuing freezes the handover; only someone else acknowledges it, once.
  assert.equal((await postAs(alice, "/api/facilities/sfo-01/handovers", { shiftLabel: "" })).status, 400);
  assert.equal((await postAs(alice, "/api/facilities/sfo-01/handovers", { shiftLabel: "Day", incomingUserId: alice })).status, 400);
  const issued = await postAs(alice, "/api/facilities/sfo-01/handovers", { shiftLabel: "Day", summary: "Watch CDU-03", incomingUserId: bob });
  assert.equal(issued.status, 201);
  const handoverId = issued.body.id as string;
  assert(issued.body.contents.actions.some((line: any) => line.id === actionId));
  assert.equal(issued.body.incoming_user_id, bob);

  const bobView = (await request(bob, "/api/facilities/sfo-01/handover")).body;
  assert.equal(bobView.awaitingYou?.id, handoverId, "the incoming engineer sees the handover waiting");
  assert.equal((await request(alice, "/api/facilities/sfo-01/handover")).body.awaitingYou, null, "the author is not asked to acknowledge");
  assert.equal(bobView.current.since, issued.body.issued_at, "the next handover counts from this one");

  const acknowledge = `/api/facilities/sfo-01/handovers/${handoverId}/acknowledge`;
  assert.equal((await postAs(alice, acknowledge, {})).status, 409, "the author cannot acknowledge");
  assert.equal((await postAs(viewer, acknowledge, {})).status, 403);
  const acked = await postAs(bob, acknowledge, { note: "Got it" });
  assert.equal(acked.status, 200);
  assert.equal(acked.body.acknowledged_by, bob);
  assert.equal(acked.body.acknowledgement_note, "Got it");
  assert.equal((await postAs(bob, acknowledge, {})).status, 409, "acknowledged once only");
  await assert.rejects(pool.query("UPDATE shift_handovers SET summary = 'edited' WHERE id = $1", [handoverId]), /immutable|already acknowledged/);
  await assert.rejects(pool.query("DELETE FROM shift_handovers WHERE id = $1", [handoverId]), /immutable/);
  await assert.rejects(pool.query("TRUNCATE shift_handovers"), /immutable/);

  // A handover addressed to someone is acknowledged by that person only.
  const addressed = await postAs(alice, "/api/facilities/sfo-01/handovers", { shiftLabel: "Night", incomingUserId: bob });
  assert.equal(addressed.status, 201);
  await pool.query("UPDATE facility_permissions SET can_operate = true WHERE user_id = $1", [viewer]);
  await pool.query("UPDATE memberships SET role = 'OPERATOR' WHERE user_id = $1", [viewer]);
  assert.equal((await postAs(viewer, `/api/facilities/sfo-01/handovers/${addressed.body.id}/acknowledge`, {})).status, 409);
  await pool.query("UPDATE memberships SET role = 'VIEWER' WHERE user_id = $1", [viewer]);
  await pool.query("UPDATE facility_permissions SET can_operate = false WHERE user_id = $1", [viewer]);

  // The in-app preview runs the bot's commands as the signed-in user.
  const preview = await postAs(alice, "/api/integrations/chat/preview", { text: "handover sfo-01" });
  assert.equal(preview.status, 200);
  assert.equal(preview.body.message.title, "SFO-01 shift handover");
  assert(preview.body.plain.includes("https://wattr.example/facilities/sfo-01/handover"), "links use the public address");
  assert.equal(preview.body.slack.response_type, "ephemeral");
  assert.equal(preview.body.teams.attachments[0].contentType, "application/vnd.microsoft.card.adaptive");
  const elsewhere = await postAs(alice, "/api/integrations/chat/preview", { text: "handover lon-02" });
  assert.equal(elsewhere.body.message.title, "Facility unavailable");
  const mine = await postAs(alice, "/api/integrations/chat/preview", { text: "mine" });
  assert(mine.body.message.sections[0].lines.some((line: any) => line.text.includes("Send CDU-03 pump logs")));

  // Webhooks reject bad signatures, and answer nobody until an account is linked.
  assert.equal((await slackCommand("U1", "handover", "wrong-secret")).status, 401);
  const unlinked = await slackCommand(`U-${suffix}`, "handover");
  assert.equal(unlinked.status, 200);
  assert.equal(unlinked.body.blocks[0].text.text, "Link your chat account first");
  const code = await postAs(alice, "/api/integrations/chat/link-codes", {});
  assert.equal(code.status, 201);
  assert.match(code.body.code, /^[A-Z0-9]{8}$/);
  const stored = await pool.query("SELECT code_hash FROM chat_link_codes WHERE user_id = $1", [alice]);
  assert(stored.rows.every((row) => row.code_hash !== code.body.code), "only a hash of the code is stored");
  const linked = await slackCommand(`U-${suffix}`, `link ${code.body.code.toLowerCase()}`);
  assert.equal(linked.body.blocks[0].text.text, "Linked to Wattr");
  const reused = await slackCommand(`U-other-${suffix}`, `link ${code.body.code}`);
  assert.equal(reused.body.blocks[0].text.text, "That link code did not work", "codes work once");
  const slackActions = await slackCommand(`U-${suffix}`, "actions sfo-01");
  assert.equal(slackActions.body.blocks[0].text.text, "SFO-01 open actions");
  assert(JSON.stringify(slackActions.body).includes("Send CDU-03 pump logs"));

  // Removing the Wattr membership cuts the chat account off too.
  await pool.query("DELETE FROM facility_permissions WHERE user_id = $1", [alice]);
  const revoked = await slackCommand(`U-${suffix}`, "handover sfo-01");
  assert.equal(revoked.body.blocks[0].text.text, "Facility unavailable");
  await pool.query(
    "INSERT INTO facility_permissions (user_id, facility_id, can_view, can_operate, can_edit_model) VALUES ($1, 'sfo-01', true, true, false)",
    [alice],
  );

  const teamsCode = (await postAs(bob, "/api/integrations/chat/link-codes", {})).body.code;
  const teamsSend = async (text: string, key = teamsSecret) => {
    const raw = JSON.stringify({ type: "message", text, from: { id: "29:x", aadObjectId: `aad-${suffix}` }, channelData: { tenant: { id: teamsTenant } } });
    const auth = "HMAC " + createHmac("sha256", Buffer.from(key, "base64")).update(raw).digest("base64");
    const response = await fetch(`${baseUrl}/api/integrations/teams/messages`, {
      method: "POST", headers: { "content-type": "application/json", authorization: auth }, body: raw,
    });
    return { status: response.status, body: await response.json().catch(() => null) as any };
  };
  assert.equal((await teamsSend("<at>Wattr</at> help", randomBytes(32).toString("base64"))).status, 401);
  assert.equal((await teamsSend(`<at>Wattr</at> link ${teamsCode}`)).body.attachments[0].content.body[0].text, "Linked to Wattr");
  const teamsHandover = await teamsSend("<at>Wattr</at> handover");
  assert.equal(teamsHandover.status, 200);
  assert.equal(teamsHandover.body.attachments[0].content.body[0].text, "SFO-01 shift handover");

  const status = await request(alice, "/api/integrations/chat/status");
  assert.deepEqual(status.body.linkedAccounts.map((account: any) => account.platform), ["SLACK"]);
  assert.equal(status.body.slackConfigured, true);

  console.log("Shift handover gaps, permissions, history, frozen acknowledgement, and signed Slack/Teams bot tests passed.");
} finally {
  server.kill("SIGTERM");
  await Promise.race([once(server, "exit"), new Promise((resolve) => setTimeout(resolve, 5_000))]);
  await cleanup();
  const seededAfter = (await pool.query(
    "SELECT id, acknowledged_at, (SELECT count(*)::int FROM open_actions WHERE provenance = 'SIMULATED' AND status = 'OPEN') AS open FROM shift_handovers WHERE provenance = 'SIMULATED'",
  )).rows;
  assert.deepEqual(seededAfter, seededBefore, "the demo handover is left as it was");
  await pool.end();
}
