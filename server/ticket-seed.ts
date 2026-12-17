/**
 * Demonstration tickets for SFO-01, seeded once after the demo conversations:
 *  - a trouble ticket raised from the CoolFlow guest's message on inc-204,
 *    with the guest following it in the ticket thread;
 *  - a remote-hands ticket from the night lead's Row 14 message, with no
 *    owner yet and waiting on the customer's permission;
 *  - an interconnection ticket raised directly, due before the next shift ends.
 * Skipped when the facility already has tickets or no message key is available.
 */
import type pg from "pg";
import { randomUUID } from "node:crypto";
import { targetHours, type TicketSeverity, type TicketType } from "../src/lib/tickets/tickets";
import { encryptMessage, encryptText, resolveMessageKey } from "./message-crypto";
import { DEMO_FACILITIES_TECH, DEMO_NIGHT_LEAD } from "./handover-seed";
import { DEMO_OEM_GUEST, DEMO_OEM_GUEST_LABEL } from "./messaging-seed";
import { descriptionLabel, eventNoteLabel } from "./ticket-data";

const FACILITY_ID = "sfo-01";

export async function seedDemoTickets(client: pg.PoolClient, now = new Date()) {
  const key = resolveMessageKey();
  if (!key) return false;
  const existing = await client.query("SELECT 1 FROM tickets WHERE facility_id = $1 LIMIT 1", [FACILITY_ID]);
  if (existing.rowCount) return false;
  const guestMessage = await client.query(
    `SELECT x.id, x.conversation_id, x.created_at FROM messages x JOIN conversations c ON c.id = x.conversation_id
     WHERE c.facility_id = $1 AND c.record_kind = 'INCIDENT' AND x.author_user_id = $2
     ORDER BY x.created_at LIMIT 1`,
    [FACILITY_ID, DEMO_OEM_GUEST],
  );
  const rowMessage = await client.query(
    `SELECT x.id, x.conversation_id, x.created_at FROM messages x JOIN conversations c ON c.id = x.conversation_id
     WHERE c.facility_id = $1 AND c.kind = 'CHANNEL' AND x.author_user_id = $2
     ORDER BY x.created_at LIMIT 1`,
    [FACILITY_ID, DEMO_NIGHT_LEAD],
  );
  if (!guestMessage.rowCount || !rowMessage.rowCount) return false;

  const minutesAgo = (minutes: number) => new Date(now.getTime() - minutes * 60_000);
  const after = (value: string | Date, minutes: number) => new Date(new Date(value).getTime() + minutes * 60_000);

  type Seed = {
    type: TicketType; severity: TicketSeverity | null; status: string; title: string; description: string;
    requester: { kind: "STAFF" | "GUEST"; userId: string; label: string }; owner: string | null; assetId: string | null;
    incidentId: string | null; needsPermission: boolean; permission: { by: string; at: Date; note: string } | null;
    createdAt: Date; source: { id: string; conversationId: string } | null;
    events: Array<{ kind: "ASSIGNED" | "STATUS" | "NOTE"; actor: string; at: Date; from?: string; to?: string; toOwner?: string; note?: string }>;
    thread?: { guest: boolean; message: { author: string; at: Date; body: string } };
  };

  // Tickets follow their message, but no earlier than a set time before now,
  // so due times read sensibly however long ago the conversations were seeded.
  const notBefore = (value: string, minutes: number) => new Date(Math.max(new Date(value).getTime(), minutesAgo(minutes).getTime()));
  const guestAt = notBefore(guestMessage.rows[0].created_at, 106);
  const rowAt = notBefore(rowMessage.rows[0].created_at, 420);
  const seeds: Seed[] = [
    {
      type: "TROUBLE", severity: 2, status: "IN_PROGRESS",
      title: "CDU-03 flow response lags the workload ramp; OEM needs pump logs 05:30–06:00",
      description: [
        "> Ahmed R., CoolFlow OEM (demo)",
        "> Not expected. Can you send the pump logs from 05:30 to 06:00? If the lag repeats I can have a technician on site within 4 hours.",
        "",
        "Export the pump logs from the BMS workstation and send them to the OEM. Watch the next ramp for a repeat.",
      ].join("\n"),
      requester: { kind: "GUEST", userId: DEMO_OEM_GUEST, label: DEMO_OEM_GUEST_LABEL },
      owner: DEMO_FACILITIES_TECH, assetId: "cdu-03", incidentId: "inc-204", needsPermission: false, permission: null,
      createdAt: after(guestAt, 6), source: { id: guestMessage.rows[0].id, conversationId: guestMessage.rows[0].conversation_id },
      events: [
        { kind: "STATUS", actor: DEMO_FACILITIES_TECH, at: after(guestAt, 40), from: "NEW", to: "IN_PROGRESS", note: "Taking this on the day shift. BMS workstation is free after 08:00." },
      ],
      thread: { guest: true, message: { author: DEMO_FACILITIES_TECH, at: after(guestAt, 45), body: "Ahmed, I'll export the 05:30–06:00 pump logs once the BMS workstation is free and post here when they're sent." } },
    },
    {
      type: "REMOTE_HANDS", severity: null, status: "WAITING_ON_CUSTOMER",
      title: "Check blanking panels on Row 14 after the customer's install",
      description: [
        "> Priya N. (night lead, demo)",
        "> Customer on Row 14 finished their install around 03:10. Nobody has checked the blanking panels yet, it's on the handover.",
        "",
        "Fit blanking panels in any empty positions. The racks are the customer's, so wait for their go-ahead before opening them.",
      ].join("\n"),
      requester: { kind: "STAFF", userId: DEMO_NIGHT_LEAD, label: "Priya N. (night lead, demo)" },
      owner: null, assetId: "rack-b02", incidentId: null, needsPermission: true, permission: null,
      createdAt: after(rowAt, 10), source: { id: rowMessage.rows[0].id, conversationId: rowMessage.rows[0].conversation_id },
      events: [
        { kind: "STATUS", actor: DEMO_NIGHT_LEAD, at: after(rowAt, 15), from: "NEW", to: "WAITING_ON_CUSTOMER", note: "Emailed the customer's ordering contact for permission to open the racks." },
      ],
    },
    {
      type: "INTERCONNECTION", severity: null, status: "NEW",
      title: "Cross-connect from cage 3 to the carrier meet-me room, port MMR-2/14",
      description: "Single-mode fibre, LC–LC. Customer order received by email; letter of authorisation is attached to the order.",
      requester: { kind: "STAFF", userId: DEMO_FACILITIES_TECH, label: "Marcus T. (facilities, demo)" },
      owner: DEMO_NIGHT_LEAD, assetId: null, incidentId: null, needsPermission: true,
      permission: { by: DEMO_FACILITIES_TECH, at: minutesAgo(6500), note: "Letter of authorisation from the customer is on the order." },
      // Due ten hours from now, inside the next shift.
      createdAt: minutesAgo(targetHours("INTERCONNECTION", null) * 60 - 600), source: null,
      events: [],
    },
  ];

  for (const seed of seeds) {
    const id = randomUUID();
    const sealed = encryptText(seed.description, descriptionLabel(id), key);
    const due = new Date(seed.createdAt.getTime() + targetHours(seed.type, seed.severity) * 3_600_000);
    const last = seed.events.length ? seed.events[seed.events.length - 1].at : seed.createdAt;
    await client.query(
      `INSERT INTO tickets (id, facility_id, type, severity, status, title, description_ciphertext, description_iv, description_tag, key_id,
                            requester_kind, requester_user_id, requester_label, owner_user_id, asset_id, incident_id,
                            needs_customer_permission, permission_recorded_at, permission_recorded_by, due_at,
                            source_message_id, source_conversation_id, provenance, created_by, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, 'SIMULATED', $23, $24, $25)`,
      [id, FACILITY_ID, seed.type, seed.severity, seed.status, seed.title, sealed.ciphertext, sealed.iv, sealed.tag, sealed.keyId,
        seed.requester.kind, seed.requester.userId, seed.requester.label, seed.owner, seed.assetId, seed.incidentId,
        seed.needsPermission, seed.permission?.at.toISOString() ?? null, seed.permission?.by ?? null, due.toISOString(),
        seed.source?.id ?? null, seed.source?.conversationId ?? null, DEMO_NIGHT_LEAD, seed.createdAt.toISOString(), last.toISOString()],
    );
    const event = async (entry: { kind: string; actor: string; at: Date; from?: string | null; to?: string | null; toOwner?: string | null; note?: string; actorKind?: string }) => {
      const eventId = randomUUID();
      const note = entry.note ? encryptText(entry.note, eventNoteLabel(id, eventId), key) : null;
      await client.query(
        `INSERT INTO ticket_events (id, ticket_id, facility_id, actor_user_id, actor_kind, kind, from_status, to_status, to_owner_user_id,
                                    note_ciphertext, note_iv, note_tag, key_id, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`,
        [eventId, id, FACILITY_ID, entry.actor, entry.actorKind ?? "STAFF", entry.kind, entry.from ?? null, entry.to ?? null, entry.toOwner ?? null,
          note?.ciphertext ?? null, note?.iv ?? null, note?.tag ?? null, note?.keyId ?? null, entry.at.toISOString()],
      );
    };
    await event({ kind: "CREATED", actor: DEMO_NIGHT_LEAD, at: seed.createdAt, to: "NEW", toOwner: seed.owner });
    if (seed.permission) await event({ kind: "PERMISSION", actor: seed.permission.by, at: seed.permission.at, note: seed.permission.note });
    for (const entry of seed.events) await event({ kind: entry.kind, actor: entry.actor, at: entry.at, from: entry.from, to: entry.to, note: entry.note });

    // The discussion thread every ticket has.
    const threadId = randomUUID();
    await client.query(
      `INSERT INTO conversations (id, facility_id, kind, title, record_kind, record_id, created_by, created_at)
       SELECT $1, $2, 'RECORD', 'TKT-' || lpad(number::text, 4, '0') || ' · ' || left(title, 100), 'TICKET', id::text, $3, $4
       FROM tickets WHERE id = $5`,
      [threadId, FACILITY_ID, DEMO_NIGHT_LEAD, seed.createdAt.toISOString(), id],
    );
    if (seed.thread?.guest) {
      await client.query(
        `INSERT INTO conversation_members (conversation_id, user_id, member_kind, display_label, added_by, added_at)
         VALUES ($1, $2, 'GUEST', $3, $4, $5)`,
        [threadId, seed.requester.userId, seed.requester.label, DEMO_NIGHT_LEAD, seed.createdAt.toISOString()],
      );
      await client.query(
        `INSERT INTO messaging_audit_records (facility_id, conversation_id, actor_user_id, action, target_user_id, detail, created_at)
         VALUES ($1, $2, $3, 'GUEST_ADDED', $4, $5::jsonb, $6)`,
        [FACILITY_ID, threadId, DEMO_NIGHT_LEAD, seed.requester.userId, JSON.stringify({ seeded: true, ticketId: id }), seed.createdAt.toISOString()],
      );
    }
    if (seed.thread) {
      const messageId = randomUUID();
      const body = encryptMessage(seed.thread.message.body, { messageId, conversationId: threadId }, key);
      await client.query(
        `INSERT INTO messages (id, conversation_id, author_user_id, body_ciphertext, body_iv, body_tag, key_id, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [messageId, threadId, seed.thread.message.author, body.ciphertext, body.iv, body.tag, body.keyId, seed.thread.message.at.toISOString()],
      );
      await client.query("UPDATE conversations SET last_message_at = $2 WHERE id = $1", [threadId, seed.thread.message.at.toISOString()]);
    }
  }
  return true;
}
