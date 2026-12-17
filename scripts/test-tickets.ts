/**
 * Tickets: the workflow rules, creating a ticket from a message only when the
 * message can be read, requesters taken from the message itself, guests
 * confined to the ticket they asked for, customer permission before work,
 * encrypted descriptions and notes, append-only history, and the handover
 * and chat bot views of open tickets.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { buildHandoverContents } from "../src/lib/handover/handover";
import { parseChatCommand } from "../src/lib/handover/chat";
import {
  checkTransition,
  detectAssets,
  dueAt,
  dueState,
  dueText,
  guessType,
  needsPermissionByDefault,
  quoteMessages,
  ticketNumber,
  titleFrom,
} from "../src/lib/tickets/tickets";
import { decryptText, encryptText, resolveMessageKey } from "../server/message-crypto";
import { availableTestPort } from "./test-port";

// ------------------------------------------------------------------- rules
{
  const created = new Date("2026-12-17T00:00:00Z");
  assert.equal(dueAt(created, "TROUBLE", 1).toISOString(), "2026-12-17T04:00:00.000Z");
  assert.equal(dueAt(created, "TROUBLE", 3).toISOString(), "2026-12-20T00:00:00.000Z");
  assert.equal(dueAt(created, "REMOTE_HANDS", null).toISOString(), "2026-12-18T00:00:00.000Z");
  assert.equal(dueAt(created, "INTERCONNECTION", null).toISOString(), "2026-12-22T00:00:00.000Z");

  const open = { status: "NEW" as const, needsCustomerPermission: true, permissionRecorded: false };
  assert.equal(checkTransition(open, "CLOSED").ok, false, "a new ticket is resolved before it is closed");
  assert.match((checkTransition(open, "IN_PROGRESS") as { reason: string }).reason, /permission/);
  assert.equal(checkTransition({ ...open, permissionRecorded: true }, "IN_PROGRESS").ok, true);
  assert.equal(checkTransition({ ...open, status: "WAITING_ON_CUSTOMER" }, "RESOLVED").ok, true, "resolving needs no permission");
  assert.equal(checkTransition({ status: "RESOLVED", needsCustomerPermission: false, permissionRecorded: false }, "IN_PROGRESS").ok, true, "resolved tickets reopen");
  assert.equal(checkTransition({ status: "CLOSED", needsCustomerPermission: false, permissionRecorded: false }, "IN_PROGRESS").ok, false);

  assert.equal(guessType("Please run a cross-connect to the meet-me room").type, "INTERCONNECTION");
  assert.equal(guessType("Can you reseat the PSU in Rack A01?").type, "REMOTE_HANDS");
  assert.deepEqual([guessType("CDU-03 alarm again at 05:40").type, guessType("CDU-03 alarm again at 05:40").severity], ["TROUBLE", 2]);
  assert.equal(guessType("Smoke smell near PDU-2").severity, 1);
  assert.equal(guessType("Hello, quick question").severity, 3);

  const assets = [{ id: "cdu-03", name: "CDU-03" }, { id: "rack-a01", name: "Rack A01" }, { id: "chiller-01", name: "Chiller-01" }];
  assert.deepEqual(detectAssets("CDU-03 flow lagged", assets).map((a) => a.id), ["cdu-03"]);
  assert.deepEqual(detectAssets("check rack a01 and chiller 01", assets).map((a) => a.id), ["rack-a01", "chiller-01"]);
  assert.deepEqual(detectAssets("rack-a012 is fine", assets), [], "ids match whole words only");

  assert.equal(titleFrom("CDU-03 lagged the ramp. Logs attached.\nMore detail"), "CDU-03 lagged the ramp.");
  assert.equal(titleFrom("x".repeat(200)).length, 120);
  assert.equal(ticketNumber(42), "TKT-0042");
  assert.match(quoteMessages([{ authorName: "Ahmed", createdAt: "2026-12-17T10:02:00Z", body: "Line one\nLine two" }]), /^> Ahmed · 2026-12-17 10:02 UTC\n> Line one\n> Line two$/);
  assert.equal(needsPermissionByDefault("TROUBLE", "RACK"), true);
  assert.equal(needsPermissionByDefault("TROUBLE", "CDU"), false);
  assert.equal(needsPermissionByDefault("REMOTE_HANDS", null), true);

  const now = new Date("2026-12-17T12:00:00Z");
  assert.equal(dueState({ status: "NEW", dueAt: "2026-12-17T11:00:00Z", resolvedAt: null }, now), "OVERDUE");
  assert.equal(dueState({ status: "NEW", dueAt: "2026-12-17T15:00:00Z", resolvedAt: null }, now), "DUE_SOON");
  assert.equal(dueState({ status: "RESOLVED", dueAt: "2026-12-17T11:00:00Z", resolvedAt: "2026-12-17T10:00:00Z" }, now), "MET");
  assert.equal(dueText("2026-12-17T15:20:00Z", now), "Due in 3h 20m");
  assert.equal(dueText("2026-12-17T11:15:00Z", now), "Overdue by 45m");

  const key = resolveMessageKey({ NODE_ENV: "test", SESSION_SECRET: "one" })!;
  const sealed = encryptText("Rack A01 PSU", "wattr-ticket:v1:a:description", key);
  assert.equal(decryptText(sealed, "wattr-ticket:v1:a:description", key), "Rack A01 PSU");
  assert.equal(decryptText(sealed, "wattr-ticket:v1:b:description", key), null, "a description moved to another ticket does not decrypt");

  const contents = buildHandoverContents({
    facilityId: "sfo-01", generatedAt: now.toISOString(), since: null, actions: [], incidents: [], decisions: [],
    tickets: [
      { id: "t1", number: 1, title: "Overdue", type: "TROUBLE", severity: 2, status: "NEW", ownerUserId: "u", ownerName: "U", dueAt: "2026-12-17T11:00:00Z" },
      { id: "t2", number: 2, title: "Soon", type: "REMOTE_HANDS", severity: null, status: "NEW", ownerUserId: null, ownerName: null, dueAt: "2026-12-17T20:00:00Z" },
      { id: "t3", number: 3, title: "Later", type: "INTERCONNECTION", severity: null, status: "NEW", ownerUserId: "u", ownerName: "U", dueAt: "2026-12-19T12:00:00Z" },
    ],
  });
  assert.deepEqual(contents.gaps.map((gap) => `${gap.code}:${gap.cite.id}`), ["TICKET_OVERDUE:t1", "TICKET_DUE_NEXT_SHIFT:t2", "UNOWNED_TICKET:t2"]);
  assert.deepEqual(contents.tickets?.map((ticket) => ticket.label), ["TKT-0001", "TKT-0002", "TKT-0003"]);
  assert.equal(contents.gaps[0].cite.path, "/facilities/sfo-01/tickets?t=t1");
  assert.equal(buildHandoverContents({ facilityId: "sfo-01", generatedAt: now.toISOString(), since: null, actions: [], incidents: [], decisions: [] }).tickets, undefined,
    "handovers built without tickets keep their old shape");
  assert.deepEqual(parseChatCommand("tickets sfo-01"), { name: "tickets", facility: "sfo-01" });
}

// --------------------------------------------------------------------- API
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required");
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
const suffix = randomUUID().slice(0, 8);
const alice = `tkt-alice-${suffix}`;
const bob = `tkt-bob-${suffix}`;
const carol = `tkt-carol-${suffix}`;
const val = `tkt-val-${suffix}`;
const guest = `tkt-guest-${suffix}`;
const outsider = `tkt-outsider-${suffix}`;
const users = [alice, bob, carol, val, guest, outsider];
const guestLabel = `Lena W., customer tech ${suffix}`;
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
  `SELECT t.id, t.status, t.owner_user_id, t.updated_at,
          (SELECT count(*)::int FROM ticket_events e WHERE e.ticket_id = t.id) AS events
   FROM tickets t WHERE NOT (t.created_by = ANY($1::text[])) ORDER BY t.id`,
  [users],
).then((result) => result.rows);

async function cleanup() {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const tickets = "SELECT id FROM tickets WHERE created_by = ANY($1::text[])";
    const threads = "SELECT id FROM conversations WHERE created_by = ANY($1::text[]) OR (record_kind = 'TICKET' AND record_id IN (SELECT id::text FROM tickets WHERE created_by = ANY($1::text[])))";
    await client.query("ALTER TABLE ticket_events DISABLE TRIGGER ticket_events_immutable");
    await client.query("ALTER TABLE messages DISABLE TRIGGER messages_immutable");
    await client.query("ALTER TABLE messaging_audit_records DISABLE TRIGGER messaging_audit_immutable");
    await client.query(`DELETE FROM ticket_events WHERE ticket_id IN (${tickets}) OR actor_user_id = ANY($1::text[])`, [users]);
    const ticketThreads = await client.query(
      "SELECT id FROM conversations WHERE record_kind = 'TICKET' AND record_id IN (SELECT id::text FROM tickets WHERE created_by = ANY($1::text[]))",
      [users],
    );
    await client.query("DELETE FROM tickets WHERE created_by = ANY($1::text[])", [users]);
    await client.query(`DELETE FROM messages WHERE author_user_id = ANY($1::text[]) OR conversation_id IN (${threads})`, [users]);
    await client.query(
      `DELETE FROM messaging_audit_records WHERE actor_user_id = ANY($1::text[]) OR target_user_id = ANY($1::text[]) OR conversation_id IN (${threads})`,
      [users],
    );
    await client.query("ALTER TABLE messaging_audit_records ENABLE TRIGGER messaging_audit_immutable");
    await client.query("ALTER TABLE messages ENABLE TRIGGER messages_immutable");
    await client.query("ALTER TABLE ticket_events ENABLE TRIGGER ticket_events_immutable");
    await client.query("DELETE FROM conversation_invites WHERE created_by = ANY($1::text[])", [users]);
    await client.query("DELETE FROM conversations WHERE id = ANY($1::uuid[])", [ticketThreads.rows.map((row) => row.id)]);
    await client.query("DELETE FROM conversations WHERE created_by = ANY($1::text[])", [users]);
    await client.query("DELETE FROM conversation_members WHERE user_id = ANY($1::text[])", [users]);
    await client.query("UPDATE conversations c SET last_message_at = (SELECT max(created_at) FROM messages m WHERE m.conversation_id = c.id)");
    await client.query("DELETE FROM chat_link_codes WHERE user_id = ANY($1::text[])", [users]).catch(() => undefined);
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
for (const [id, role, operate] of [[alice, "OPERATOR", true], [bob, "OPERATOR", true], [carol, "OPERATOR", true], [val, "VIEWER", false]] as const) {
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

  // A record thread with a guest in it, and a direct message carol is not part of.
  const thread = (await call(alice, "/api/messages/facilities/sfo-01/record-threads", { recordKind: "INCIDENT", recordId: "inc-204" })).body.id;
  assert.equal((await call(alice, `/api/messages/conversations/${thread}/messages`, { body: `Lena, is Rack A01 still tripping? ${suffix}` })).status, 201);
  const invite = await call(alice, `/api/messages/conversations/${thread}/invites`, { guestLabel });
  assert.equal((await call(guest, "/api/messages/invites/accept", { token: invite.body.url.split("/").pop() })).status, 200);
  const request = `Yes. Can you reseat the PSU in Rack A01? It tripped twice overnight. ${suffix}`;
  assert.equal((await call(guest, `/api/messages/conversations/${thread}/messages`, { body: request })).status, 201);
  const threadView = await call(alice, `/api/messages/conversations/${thread}`);
  const guestMessage = threadView.body.messages.find((message: any) => message.authorId === guest);
  assert.equal(threadView.body.you.canCreateTickets, true);
  assert.equal((await call(val, `/api/messages/conversations/${thread}`)).body.you.canCreateTickets, false, "viewers can't create tickets");

  const direct = (await call(alice, "/api/messages/facilities/sfo-01/conversations", { memberIds: [bob] })).body.id;
  assert.equal((await call(bob, `/api/messages/conversations/${direct}/messages`, { body: `Private: swap the fan tray in CDU-03 ${suffix}` })).status, 201);
  const privateMessage = (await call(alice, `/api/messages/conversations/${direct}`)).body.messages[0];

  // Drafts: writers only, and only from a message they can read.
  const draftPath = (messageId: string) => `/api/tickets/facilities/sfo-01/draft?message=${messageId}`;
  assert.equal((await call(val, draftPath(guestMessage.id))).status, 403);
  assert.equal((await call(outsider, draftPath(guestMessage.id))).status, 404);
  assert.equal((await call(guest, draftPath(guestMessage.id))).status, 404);
  assert.equal((await call(carol, draftPath(privateMessage.id))).status, 404, "a direct message can't become someone else's ticket");
  assert.equal((await call(alice, "/api/tickets/facilities/lon-02/draft?message=" + guestMessage.id)).status, 404);
  assert.equal((await call(alice, draftPath(randomUUID()))).status, 404);
  const draft = await call(alice, draftPath(guestMessage.id));
  assert.equal(draft.status, 200);
  assert.equal(draft.body.source.body, request);
  assert.deepEqual(draft.body.requester, { kind: "GUEST", label: guestLabel });
  assert.equal(draft.body.type, "REMOTE_HANDS");
  assert.equal(draft.body.assetId, "rack-a01");
  assert.equal(draft.body.needsCustomerPermission, true);
  assert.equal(draft.body.canAddRequesterToThread, true);
  assert(draft.body.context.some((message: any) => message.body.includes("still tripping")), "the messages before it are offered as context");
  assert.equal(draft.body.existingTicket, null);

  // Creating from a message: same checks, and the requester comes from the message.
  const fields = { type: "REMOTE_HANDS", title: "Reseat the PSU in Rack A01", description: `> ${request}`, assetId: "rack-a01", needsCustomerPermission: true };
  assert.equal((await call(val, "/api/tickets/facilities/sfo-01", { ...fields, sourceMessageId: guestMessage.id })).status, 403);
  assert.equal((await call(carol, "/api/tickets/facilities/sfo-01", { ...fields, sourceMessageId: privateMessage.id })).status, 404);
  assert.equal((await call(alice, "/api/tickets/facilities/sfo-01", { ...fields, title: "" })).status, 400);
  assert.equal((await call(alice, "/api/tickets/facilities/sfo-01", { ...fields, type: "TROUBLE" })).status, 400, "trouble tickets need a severity");
  assert.equal((await call(alice, "/api/tickets/facilities/sfo-01", { ...fields, assetId: "rack-zz9" })).status, 400);
  assert.equal((await call(alice, "/api/tickets/facilities/sfo-01", { ...fields, ownerUserId: outsider })).status, 400);
  const created = await call(alice, "/api/tickets/facilities/sfo-01", {
    ...fields, sourceMessageId: guestMessage.id, addRequesterToThread: true, requesterLabel: "Someone else", requester: { kind: "STAFF" },
  });
  assert.equal(created.status, 201);
  const ticketId = created.body.id;
  assert.equal((await call(bob, "/api/tickets/facilities/sfo-01", { ...fields, sourceMessageId: guestMessage.id })).status, 409, "one ticket per message");
  assert.equal((await call(bob, draftPath(guestMessage.id))).body.existingTicket.id, ticketId);

  const stored = await pool.query("SELECT requester_kind, requester_user_id, requester_label, description_ciphertext, due_at - created_at AS target FROM tickets WHERE id = $1", [ticketId]);
  assert.deepEqual([stored.rows[0].requester_kind, stored.rows[0].requester_user_id, stored.rows[0].requester_label], ["GUEST", guest, guestLabel]);
  assert(!stored.rows[0].description_ciphertext.toString("latin1").includes(suffix), "the database holds the description encrypted");
  assert.equal(stored.rows[0].target.hours ?? stored.rows[0].target.days * 24, 24, "remote hands is due in a day");
  const added = await pool.query(
    "SELECT 1 FROM messaging_audit_records WHERE action = 'GUEST_ADDED' AND target_user_id = $1 AND conversation_id = $2",
    [guest, created.body.threadId],
  );
  assert.equal(added.rowCount, 1, "adding the guest to the ticket thread is audited");

  // Staff see every ticket; the message shows its ticket.
  const valList = await call(val, "/api/tickets/facilities/sfo-01");
  assert.equal(valList.status, 200);
  assert(valList.body.tickets.some((ticket: any) => ticket.id === ticketId));
  assert.equal(valList.body.canWrite, false);
  assert.equal((await call(outsider, "/api/tickets/facilities/sfo-01")).status, 404);
  assert.equal((await call(outsider, `/api/tickets/${ticketId}`)).status, 404);
  assert.equal((await call(alice, "/api/tickets/not-a-uuid")).status, 404);
  const chip = (await call(val, `/api/messages/conversations/${thread}`)).body.tickets.find((item: any) => item.messageId === guestMessage.id);
  assert.equal(chip.id, ticketId);
  const staffDetail = await call(val, `/api/tickets/${ticketId}`);
  assert.equal(staffDetail.body.description, `> ${request}`);
  assert.equal(staffDetail.body.source.conversationId, thread);
  assert.deepEqual(staffDetail.body.nextStatuses, [], "viewers get no actions");

  // The guest sees this ticket, in its thread, and nothing else of the facility's tickets.
  const guestDetail = await call(guest, `/api/tickets/${ticketId}`);
  assert.equal(guestDetail.status, 200);
  assert.equal(guestDetail.body.you.as, "GUEST");
  assert.equal(guestDetail.body.source, null, "guests aren't shown where the ticket came from");
  assert.equal(guestDetail.body.you.canRecordPermission, true);
  assert.deepEqual((await call(guest, "/api/tickets/guest")).body.map((ticket: any) => ticket.id), [ticketId]);
  assert.equal((await call(guest, "/api/tickets/facilities/sfo-01")).status, 404);
  assert((await call(guest, "/api/messages/guest/conversations")).body.some((item: any) => item.id === created.body.threadId), "the ticket thread is in the guest's list");
  assert.equal((await call(guest, `/api/messages/conversations/${thread}`)).body.tickets[0].id, ticketId);
  assert.equal((await call(guest, `/api/tickets/${ticketId}/status`, { to: "CANCELLED", note: "no" })).status, 403);
  assert.equal((await call(guest, `/api/tickets/${ticketId}/notes`, { note: "hi" })).status, 403);
  assert.equal((await call(guest, `/api/tickets/${ticketId}/assign`, { ownerUserId: guest })).status, 403);

  // Work on the customer's rack waits for their permission, which the guest can give.
  assert.equal((await call(val, `/api/tickets/${ticketId}/status`, { to: "IN_PROGRESS" })).status, 403);
  const blocked = await call(alice, `/api/tickets/${ticketId}/status`, { to: "IN_PROGRESS" });
  assert.equal(blocked.status, 409);
  assert.match(blocked.body.error, /permission/);
  await assert.rejects(pool.query("UPDATE tickets SET status = 'IN_PROGRESS' WHERE id = $1", [ticketId]), /check constraint/, "the database enforces it too");
  assert.equal((await call(val, `/api/tickets/${ticketId}/permission`, { note: "said yes" })).status, 403);
  assert.equal((await call(alice, `/api/tickets/${ticketId}/permission`, {})).status, 400, "staff say how permission was given");
  const given = await call(guest, `/api/tickets/${ticketId}/permission`, { note: "Go ahead after 09:00" });
  assert.equal(given.status, 200);
  assert.equal(given.body.permission.recordedBy, guestLabel);
  assert.equal((await call(guest, `/api/tickets/${ticketId}/permission`, {})).status, 409);
  assert.equal((await call(alice, `/api/tickets/${ticketId}/status`, { to: "IN_PROGRESS", note: "On my way" })).status, 200);

  // Assigning, notes, resolving and closing.
  assert.equal((await call(alice, `/api/tickets/${ticketId}/assign`, { ownerUserId: outsider })).status, 400);
  assert.equal((await call(alice, `/api/tickets/${ticketId}/assign`, { ownerUserId: bob, note: "Bob is on the floor" })).status, 200);
  assert.equal((await call(alice, `/api/tickets/${ticketId}/assign`, { ownerUserId: bob })).status, 409);
  assert.equal((await call(bob, `/api/tickets/${ticketId}/notes`, { note: "" })).status, 400);
  assert.equal((await call(bob, `/api/tickets/${ticketId}/notes`, { note: `PSU reseated, LEDs green ${suffix}` })).status, 201);
  assert.equal((await call(bob, `/api/tickets/${ticketId}/status`, { to: "RESOLVED" })).status, 400, "resolving says what resolved it");
  const resolved = await call(bob, `/api/tickets/${ticketId}/status`, { to: "RESOLVED", note: "Reseated; monitored 30 minutes, no trips" });
  assert.equal(resolved.status, 200);
  assert.equal(resolved.body.dueState, "MET");
  assert.deepEqual(resolved.body.nextStatuses, ["CLOSED", "IN_PROGRESS"]);
  assert.equal((await call(bob, `/api/tickets/${ticketId}/status`, { to: "CLOSED" })).status, 200);
  assert.equal((await call(bob, `/api/tickets/${ticketId}/status`, { to: "IN_PROGRESS" })).status, 409, "closed is final");
  const history = (await call(alice, `/api/tickets/${ticketId}`)).body.events;
  assert.deepEqual(history.map((event: any) => event.kind), ["CREATED", "PERMISSION", "STATUS", "ASSIGNED", "NOTE", "STATUS", "STATUS"]);
  assert.equal(history[1].actorKind, "GUEST");
  assert(history.some((event: any) => event.note === `PSU reseated, LEDs green ${suffix}`));
  const notes = await pool.query("SELECT note_ciphertext FROM ticket_events WHERE ticket_id = $1 AND note_ciphertext IS NOT NULL", [ticketId]);
  assert(notes.rows.every((row) => !row.note_ciphertext.toString("latin1").includes(suffix)), "notes are encrypted");

  // Removing the guest from the ticket thread ends their view of the ticket.
  assert.equal((await call(alice, `/api/messages/conversations/${created.body.threadId}/members/${guest}/remove`, {})).status, 200);
  assert.equal((await call(guest, `/api/tickets/${ticketId}`)).status, 404);
  assert.deepEqual((await call(guest, "/api/tickets/guest")).body, []);
  assert.deepEqual((await call(guest, `/api/messages/conversations/${thread}`)).body.tickets, [], "nor see it on their message");

  // A ticket raised without a message: the creator asks, and with no owner it's a handover gap.
  const direct2 = await call(carol, "/api/tickets/facilities/sfo-01", { type: "TROUBLE", severity: 1, title: `PDU-2 breaker trip ${suffix}`, description: "" });
  assert.equal(direct2.status, 201);
  const carolTicket = await call(carol, `/api/tickets/${direct2.body.id}`);
  assert.deepEqual([carolTicket.body.requester.kind, carolTicket.body.requester.userId], ["STAFF", carol]);
  assert.equal(carolTicket.body.needsCustomerPermission, false);
  const handover = await call(alice, "/api/facilities/sfo-01/handover");
  assert.equal(handover.status, 200);
  assert(handover.body.current.tickets.some((ticket: any) => ticket.id === direct2.body.id && ticket.dueThisShift));
  assert(handover.body.current.gaps.some((gap: any) => gap.code === "UNOWNED_TICKET" && gap.cite.id === direct2.body.id));
  assert(handover.body.current.gaps.some((gap: any) => gap.code === "TICKET_DUE_NEXT_SHIFT" && gap.cite.id === direct2.body.id), "a sev 1 is due within the shift");
  assert(!handover.body.current.tickets.some((ticket: any) => ticket.id === ticketId), "closed tickets leave the handover");

  // The chat bot lists open tickets, read-only, with links back.
  const bot = await call(alice, "/api/integrations/chat/preview", { text: "tickets sfo-01" });
  assert.equal(bot.status, 200);
  assert.equal(bot.body.message.title, "SFO-01 open tickets");
  assert(bot.body.plain.includes(`https://wattr.example/facilities/sfo-01/tickets?t=${direct2.body.id}`));
  assert(!bot.body.plain.includes(ticketId), "closed tickets aren't listed");

  // History is append-only.
  await assert.rejects(pool.query("UPDATE ticket_events SET kind = 'NOTE' WHERE ticket_id = $1", [ticketId]), /immutable/);
  await assert.rejects(pool.query("DELETE FROM ticket_events WHERE ticket_id = $1", [ticketId]), /immutable/);
  await assert.rejects(pool.query("TRUNCATE ticket_events CASCADE"), /immutable/);
  await assert.rejects(pool.query("DELETE FROM messages WHERE id = $1", [guestMessage.id]), /immutable/);

  console.log("Ticket rules, create-from-message access, guest requesters, customer permission, encryption, append-only history, handover and bot tests passed.");
} finally {
  server.kill("SIGTERM");
  await Promise.race([once(server, "exit"), new Promise((resolve) => setTimeout(resolve, 5_000))]);
  await cleanup();
  assert.deepEqual(await seededState(), before, "seeded tickets are left as they were");
  await pool.end();
}
