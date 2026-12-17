/**
 * Messaging: encryption at rest, per-conversation access for staff, guests
 * confined to the conversation they were invited into, single-use invites,
 * guest removal, and append-only message and audit history.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { decryptMessage, encryptMessage, resolveMessageKey } from "../server/message-crypto";
import { availableTestPort } from "./test-port";

// ------------------------------------------------------------- encryption
{
  const key = resolveMessageKey({ NODE_ENV: "test", SESSION_SECRET: "one" })!;
  const other = resolveMessageKey({ NODE_ENV: "test", SESSION_SECRET: "two" })!;
  assert.notEqual(key.keyId, other.keyId);
  assert.equal(resolveMessageKey({ NODE_ENV: "production" }), null, "production refuses to run messaging without a key");
  assert.throws(() => resolveMessageKey({ MESSAGE_ENCRYPTION_KEY: Buffer.alloc(16).toString("base64") }), /32 bytes/);
  const configured = resolveMessageKey({ NODE_ENV: "production", MESSAGE_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64") })!;
  assert.equal(configured.source, "configured");

  const ids = { messageId: randomUUID(), conversationId: randomUUID() };
  const sealed = encryptMessage("CDU-03 pump logs attached", ids, key);
  const row = { body_ciphertext: sealed.ciphertext, body_iv: sealed.iv, body_tag: sealed.tag, key_id: sealed.keyId };
  assert.equal(decryptMessage(row, ids, key), "CDU-03 pump logs attached");
  assert(!sealed.ciphertext.toString("utf8").includes("CDU-03"));
  assert.equal(decryptMessage(row, { ...ids, conversationId: randomUUID() }, key), null, "a body moved to another conversation does not decrypt");
  assert.equal(decryptMessage(row, { ...ids, messageId: randomUUID() }, key), null, "a body moved to another message does not decrypt");
  assert.equal(decryptMessage(row, ids, other), null, "another key cannot read it");
  const flipped = Buffer.from(sealed.ciphertext);
  flipped[0] ^= 1;
  assert.equal(decryptMessage({ ...row, body_ciphertext: flipped }, ids, key), null, "tampering is detected");
  assert.notDeepEqual(encryptMessage("same", ids, key).iv, encryptMessage("same", ids, key).iv, "every message gets a fresh IV");
}

// ------------------------------------------------------------------ API
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required");
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
const suffix = randomUUID().slice(0, 8);
const alice = `msg-alice-${suffix}`;
const bob = `msg-bob-${suffix}`;
const val = `msg-val-${suffix}`;
const guest = `msg-guest-${suffix}`;
const outsider = `msg-outsider-${suffix}`;
const users = [alice, bob, val, guest, outsider];
const port = await availableTestPort();
const baseUrl = `http://127.0.0.1:${port}`;

async function call(userId: string, path: string, body?: unknown) {
  const response = await fetch(`${baseUrl}${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { "x-test-user-id": userId, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: response.status, body: await response.json().catch(() => null) as any };
}

const seededState = () => pool.query(
  `SELECT c.id, c.kind, c.last_message_at,
          (SELECT count(*)::int FROM messages m WHERE m.conversation_id = c.id) AS messages,
          (SELECT count(*)::int FROM conversation_members m WHERE m.conversation_id = c.id) AS members
   FROM conversations c WHERE c.created_by IS NULL OR NOT (c.created_by = ANY($1::text[])) ORDER BY c.id`,
  [users],
).then((result) => result.rows);

async function cleanup() {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("ALTER TABLE messages DISABLE TRIGGER messages_immutable");
    await client.query("ALTER TABLE messaging_audit_records DISABLE TRIGGER messaging_audit_immutable");
    await client.query(
      "DELETE FROM messages WHERE author_user_id = ANY($1::text[]) OR conversation_id IN (SELECT id FROM conversations WHERE created_by = ANY($1::text[]))",
      [users],
    );
    await client.query(
      "DELETE FROM messaging_audit_records WHERE actor_user_id = ANY($1::text[]) OR target_user_id = ANY($1::text[]) OR conversation_id IN (SELECT id FROM conversations WHERE created_by = ANY($1::text[]))",
      [users],
    );
    await client.query("ALTER TABLE messaging_audit_records ENABLE TRIGGER messaging_audit_immutable");
    await client.query("ALTER TABLE messages ENABLE TRIGGER messages_immutable");
    await client.query("DELETE FROM conversation_invites WHERE created_by = ANY($1::text[])", [users]);
    await client.query("DELETE FROM conversations WHERE created_by = ANY($1::text[])", [users]);
    await client.query("DELETE FROM conversation_members WHERE user_id = ANY($1::text[])", [users]);
    await client.query(
      "UPDATE conversations c SET last_message_at = (SELECT max(created_at) FROM messages m WHERE m.conversation_id = c.id)",
    );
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
const before = await seededState();
for (const [id, role, operate] of [[alice, "OPERATOR", true], [bob, "OPERATOR", true], [val, "VIEWER", false]] as const) {
  await pool.query("INSERT INTO users (id, display_name) VALUES ($1, $2)", [id, `${id.split("-")[1]} (test)`]);
  await pool.query("INSERT INTO memberships (user_id, organization_id, role) VALUES ($1, 'wattr-demo', $2)", [id, role]);
  await pool.query(
    "INSERT INTO facility_permissions (user_id, facility_id, can_view, can_operate, can_edit_model) VALUES ($1, 'sfo-01', true, $2, false)",
    [id, operate],
  );
}

const server = spawn("node_modules/.bin/tsx", ["server/index.ts"], {
  env: { ...process.env, NODE_ENV: "test", PORT: String(port), PUBLIC_APP_URL: "https://wattr.example" },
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

  // Staff reach the facility channel through their grant; nobody else does.
  const list = await call(alice, "/api/messages/facilities/sfo-01/conversations");
  assert.equal(list.status, 200);
  const channel = list.body.find((item: any) => item.kind === "CHANNEL");
  assert(channel, "the facility channel exists");
  assert.equal((await call(outsider, "/api/messages/facilities/sfo-01/conversations")).status, 404);
  assert.equal((await call(outsider, `/api/messages/conversations/${channel.id}`)).status, 404);
  assert.equal((await call(alice, "/api/messages/facilities/lon-02/conversations")).status, 404);

  const plaintext = `Row 15 walk done ${suffix}`;
  assert.equal((await call(alice, `/api/messages/conversations/${channel.id}/messages`, { body: plaintext })).status, 201);
  assert.equal((await call(alice, `/api/messages/conversations/${channel.id}/messages`, { body: "   " })).status, 400);
  assert.equal((await call(alice, `/api/messages/conversations/${channel.id}/messages`, { body: "x".repeat(4001) })).status, 400);
  const stored = await pool.query("SELECT body_ciphertext, key_id FROM messages WHERE author_user_id = $1", [alice]);
  assert.equal(stored.rowCount, 1);
  assert(!stored.rows[0].body_ciphertext.toString("latin1").includes(suffix), "the database holds ciphertext, not the message");
  const valView = await call(val, `/api/messages/conversations/${channel.id}`);
  assert.equal(valView.status, 200, "viewers read the facility channel");
  assert(valView.body.messages.some((message: any) => message.body === plaintext));
  assert.equal(valView.body.audience, "Everyone with access to SFO-01");

  // Polling with ?after returns only what is new (the boundary message may repeat).
  const lastAt = valView.body.messages.at(-1).createdAt;
  const polled = await call(val, `/api/messages/conversations/${channel.id}?after=${encodeURIComponent(lastAt)}`);
  assert(polled.body.messages.length <= 1);

  // Direct messages: one per pair, members only.
  const direct = await call(alice, "/api/messages/facilities/sfo-01/conversations", { memberIds: [bob] });
  assert.equal(direct.status, 201);
  const again = await call(bob, "/api/messages/facilities/sfo-01/conversations", { memberIds: [alice] });
  assert.equal(again.status, 200);
  assert.equal(again.body.id, direct.body.id, "two people share one direct conversation");
  assert.equal((await call(val, `/api/messages/conversations/${direct.body.id}`)).status, 404, "a direct message is private to its two members");
  assert.equal((await call(alice, "/api/messages/facilities/sfo-01/conversations", { memberIds: [outsider] })).status, 400);
  assert.equal((await call(alice, `/api/messages/conversations/${direct.body.id}/invites`, { guestLabel: "Nope" })).status, 403, "no guests in direct messages");

  // Groups: named, and only people with access can be added.
  const group = await call(alice, "/api/messages/facilities/sfo-01/conversations", { memberIds: [bob, val], title: "Row 14 install" });
  assert.equal(group.status, 201);
  const groupView = await call(val, `/api/messages/conversations/${group.body.id}`);
  assert.equal(groupView.body.conversation.title, "Row 14 install");
  assert.equal((await call(val, `/api/messages/conversations/${group.body.id}/members`, { userId: outsider })).status, 400);

  // Record threads: one per record, and only for records in this facility.
  const thread = await call(alice, "/api/messages/facilities/sfo-01/record-threads", { recordKind: "INCIDENT", recordId: "inc-204" });
  assert([200, 201].includes(thread.status));
  const sameThread = await call(bob, "/api/messages/facilities/sfo-01/record-threads", { recordKind: "INCIDENT", recordId: "inc-204" });
  assert.equal(sameThread.body.id, thread.body.id);
  assert.equal((await call(alice, "/api/messages/facilities/sfo-01/record-threads", { recordKind: "INCIDENT", recordId: "inc-999" })).status, 404);
  assert.equal((await call(alice, "/api/messages/facilities/sfo-01/record-threads", { recordKind: "ACTION", recordId: randomUUID() })).status, 404);
  assert.equal((await call(alice, "/api/messages/facilities/sfo-01/record-threads", { recordKind: "TICKET", recordId: randomUUID() })).status, 404);
  assert.equal((await call(alice, "/api/messages/facilities/sfo-01/record-threads", { recordKind: "ASSET", recordId: "cdu-03" })).status, 400);

  // Inviting a guest needs an operator or engineer seat.
  assert.equal((await call(val, `/api/messages/conversations/${thread.body.id}/invites`, { guestLabel: "Vendor" })).status, 403);
  assert.equal((await call(alice, `/api/messages/conversations/${thread.body.id}/invites`, { guestLabel: "" })).status, 400);
  const invite = await call(alice, `/api/messages/conversations/${thread.body.id}/invites`, { guestLabel: `Sam K., ChillCo ${suffix}` });
  assert.equal(invite.status, 201);
  assert.match(invite.body.url, /^https:\/\/wattr\.example\/guest\/invite\/[A-Za-z0-9_-]{32}$/);
  const token = invite.body.url.split("/").pop();
  const storedInvite = await pool.query("SELECT token_hash FROM conversation_invites WHERE guest_label = $1", [`Sam K., ChillCo ${suffix}`]);
  assert.notEqual(storedInvite.rows[0].token_hash, token, "only the token's hash is stored");

  // Before accepting, a guest has nothing.
  assert.equal((await call(guest, "/api/messages/me")).status, 403);
  assert.equal((await call(guest, "/api/messages/invites/accept", { token: "not-a-real-token-but-long-enough" })).status, 404);
  const accepted = await call(guest, "/api/messages/invites/accept", { token });
  assert.equal(accepted.status, 200);
  assert.equal(accepted.body.conversationId, thread.body.id);
  assert.equal((await call(outsider, "/api/messages/invites/accept", { token })).status, 404, "an invitation works once");

  // A guest sees exactly the conversation they joined, and nothing of the cockpit.
  const me = await call(guest, "/api/messages/me");
  assert.deepEqual([me.body.kind, me.body.name], ["GUEST", `Sam K., ChillCo ${suffix}`]);
  const guestList = await call(guest, "/api/messages/guest/conversations");
  assert.deepEqual(guestList.body.map((item: any) => item.id), [thread.body.id]);
  assert.equal((await call(guest, `/api/messages/conversations/${channel.id}`)).status, 404);
  assert.equal((await call(guest, `/api/messages/conversations/${direct.body.id}`)).status, 404);
  assert.equal((await call(guest, `/api/messages/conversations/${group.body.id}`)).status, 404);
  assert.equal((await call(guest, "/api/messages/facilities/sfo-01/conversations")).status, 404);
  assert.equal((await call(guest, "/api/messages/facilities/sfo-01/people")).status, 404);
  assert.equal((await call(guest, "/api/messages/facilities/sfo-01/conversations", { memberIds: [alice] })).status, 404);
  assert.equal((await call(guest, "/api/facilities")).status, 403, "guests have no cockpit access");
  const guestThread = await call(guest, `/api/messages/conversations/${thread.body.id}`);
  assert.equal(guestThread.body.you.as, "GUEST");
  assert.equal(guestThread.body.you.canManage, false);
  assert.equal((await call(guest, `/api/messages/conversations/${thread.body.id}/invites`, { guestLabel: "Friend" })).status, 403, "guests cannot invite others");
  assert.equal((await call(guest, `/api/messages/conversations/${thread.body.id}/messages`, { body: "Technician can be there by 14:00." })).status, 201);
  const staffSeesGuest = await call(bob, `/api/messages/conversations/${thread.body.id}`);
  const guestMessage = staffSeesGuest.body.messages.find((message: any) => message.authorId === guest);
  assert.equal(guestMessage.authorKind, "GUEST");
  assert.equal(guestMessage.authorName, `Sam K., ChillCo ${suffix}`);

  // Staff don't accept guest invitations.
  const staffInvite = await call(alice, `/api/messages/conversations/${thread.body.id}/invites`, { guestLabel: "Bob as guest" });
  assert.equal((await call(bob, "/api/messages/invites/accept", { token: staffInvite.body.url.split("/").pop() })).status, 409);

  // Removing a guest ends their access at once and voids unused invitations.
  const pending = await call(alice, `/api/messages/conversations/${thread.body.id}/invites`, { guestLabel: "Second guest" });
  assert.equal((await call(val, `/api/messages/conversations/${thread.body.id}/members/${guest}/remove`, {})).status, 403);
  assert.equal((await call(bob, `/api/messages/conversations/${thread.body.id}/members/${guest}/remove`, {})).status, 200);
  assert.equal((await call(guest, `/api/messages/conversations/${thread.body.id}`)).status, 404);
  assert.equal((await call(guest, `/api/messages/conversations/${thread.body.id}/messages`, { body: "still here?" })).status, 404);
  assert.equal((await call(guest, "/api/messages/me")).status, 403);
  assert.equal((await call(outsider, "/api/messages/invites/accept", { token: pending.body.url.split("/").pop() })).status, 404, "removal voids pending invitations");

  // History is append-only.
  const auditActions = await pool.query(
    "SELECT action FROM messaging_audit_records WHERE conversation_id = $1 AND (actor_user_id = ANY($2::text[]) OR target_user_id = ANY($2::text[])) ORDER BY id",
    [thread.body.id, users],
  );
  for (const action of ["GUEST_INVITED", "GUEST_JOINED", "GUEST_REMOVED"]) {
    assert(auditActions.rows.some((row) => row.action === action), `${action} is audited`);
  }
  await assert.rejects(pool.query("UPDATE messages SET key_id = '0000000000000000' WHERE author_user_id = $1", [alice]), /immutable/);
  await assert.rejects(pool.query("DELETE FROM messages WHERE author_user_id = $1", [alice]), /immutable/);
  await assert.rejects(pool.query("DELETE FROM messaging_audit_records WHERE actor_user_id = $1", [alice]), /immutable/);

  console.log("Messaging encryption, staff and guest access, single-use invites, guest removal, and append-only history tests passed.");
} finally {
  server.kill("SIGTERM");
  await Promise.race([once(server, "exit"), new Promise((resolve) => setTimeout(resolve, 5_000))]);
  await cleanup();
  assert.deepEqual(await seededState(), before, "seeded conversations are left as they were");
  await pool.end();
}
