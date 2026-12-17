/**
 * Demonstration conversations for SFO-01: the facility channel and a thread on
 * incident inc-204 that a cooling vendor has been invited into as a guest.
 * Seeded once, only when the facility has no conversations, and skipped when
 * no message key is available (production without MESSAGE_ENCRYPTION_KEY).
 */
import type pg from "pg";
import { randomUUID } from "node:crypto";
import { encryptMessage, resolveMessageKey } from "./message-crypto";
import { DEMO_FACILITIES_TECH, DEMO_NIGHT_LEAD } from "./handover-seed";

const FACILITY_ID = "sfo-01";
export const DEMO_OEM_GUEST = "demo-oem-guest";
export const DEMO_OEM_GUEST_LABEL = "Ahmed R., CoolFlow OEM (demo)";

export async function seedDemoMessaging(client: pg.PoolClient, now = new Date()) {
  const key = resolveMessageKey();
  if (!key) return false;
  const facility = await client.query("SELECT name FROM facilities WHERE id = $1", [FACILITY_ID]);
  if (!facility.rowCount) return false;
  const existing = await client.query("SELECT 1 FROM conversations WHERE facility_id = $1 LIMIT 1", [FACILITY_ID]);
  if (existing.rowCount) return false;

  await client.query(
    `INSERT INTO users (id, display_name) VALUES
       ($1, 'Priya N. (night lead, demo)'), ($2, 'Marcus T. (facilities, demo)'), ($3, 'Ahmed R. (demo guest)')
     ON CONFLICT (id) DO NOTHING`,
    [DEMO_NIGHT_LEAD, DEMO_FACILITIES_TECH, DEMO_OEM_GUEST],
  );
  const minutesAgo = (minutes: number) => new Date(now.getTime() - minutes * 60_000).toISOString();

  const channelId = randomUUID();
  const threadId = randomUUID();
  await client.query(
    `INSERT INTO conversations (id, facility_id, kind, title, created_at) VALUES ($1, $2, 'CHANNEL', $3, $4)`,
    [channelId, FACILITY_ID, `${facility.rows[0].name} team`, minutesAgo(2000)],
  );
  await client.query(
    `INSERT INTO conversations (id, facility_id, kind, title, record_kind, record_id, created_by, created_at)
     SELECT $1, $2, 'RECORD', i.id || ' · ' || i.title, 'INCIDENT', i.id, $3, $4 FROM incidents i WHERE i.id = 'inc-204'`,
    [threadId, FACILITY_ID, DEMO_NIGHT_LEAD, minutesAgo(130)],
  );
  const hasThread = (await client.query("SELECT 1 FROM conversations WHERE id = $1", [threadId])).rowCount;

  await client.query(
    `INSERT INTO conversation_members (conversation_id, user_id, member_kind, added_at, last_read_at) VALUES
       ($1, $2, 'STAFF', $4, $5), ($1, $3, 'STAFF', $4, $5)`,
    [channelId, DEMO_NIGHT_LEAD, DEMO_FACILITIES_TECH, minutesAgo(2000), minutesAgo(1)],
  );
  if (hasThread) {
    await client.query(
      `INSERT INTO conversation_members (conversation_id, user_id, member_kind, display_label, added_by, added_at, last_read_at) VALUES
         ($1, $2, 'STAFF', NULL, NULL, $5, $6),
         ($1, $3, 'GUEST', $4, $2, $5, $6)`,
      [threadId, DEMO_NIGHT_LEAD, DEMO_OEM_GUEST, DEMO_OEM_GUEST_LABEL, minutesAgo(125), minutesAgo(1)],
    );
    await client.query(
      `INSERT INTO messaging_audit_records (facility_id, conversation_id, actor_user_id, action, target_user_id, detail, created_at)
       VALUES ($1, $2, $3, 'GUEST_JOINED', $3, '{"seeded":true}'::jsonb, $4)`,
      [FACILITY_ID, threadId, DEMO_OEM_GUEST, minutesAgo(124)],
    );
  }

  const messages: Array<[string, string, number, string]> = [
    [channelId, DEMO_FACILITIES_TECH, 1440, "Chiller-01 PM: OEM offered two dates next week. Waiting on the customer notice template before I confirm."],
    [channelId, DEMO_NIGHT_LEAD, 420, "Customer on Row 14 finished their install around 03:10. Nobody has checked the blanking panels yet, it's on the handover."],
    [channelId, DEMO_NIGHT_LEAD, 25, "Handover is issued. CDU-03 is the one to watch when the training ramp starts."],
  ];
  if (hasThread) {
    messages.push(
      [threadId, DEMO_NIGHT_LEAD, 120, "Ahmed, CDU-03 flow response lagged the workload ramp at 05:40 by roughly 12 s. Is that within what you'd expect on this firmware?"],
      [threadId, DEMO_OEM_GUEST, 104, "Not expected. Can you send the pump logs from 05:30 to 06:00? If the lag repeats I can have a technician on site within 4 hours."],
      [threadId, DEMO_NIGHT_LEAD, 96, "Will do. Logs are on the handover for the day shift to send, as the export needs the BMS workstation."],
    );
  }
  for (const [conversationId, author, ago, body] of messages) {
    const id = randomUUID();
    const encrypted = encryptMessage(body, { messageId: id, conversationId }, key);
    await client.query(
      `INSERT INTO messages (id, conversation_id, author_user_id, body_ciphertext, body_iv, body_tag, key_id, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [id, conversationId, author, encrypted.ciphertext, encrypted.iv, encrypted.tag, encrypted.keyId, minutesAgo(ago)],
    );
  }
  await client.query(
    `UPDATE conversations c SET last_message_at = (SELECT max(created_at) FROM messages m WHERE m.conversation_id = c.id)
     WHERE c.facility_id = $1`,
    [FACILITY_ID],
  );
  return true;
}
