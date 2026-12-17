/**
 * Database reads for tickets. Callers authorize first; nothing here checks
 * permissions. Descriptions and notes are decrypted here, so only call these
 * for someone allowed to read the ticket.
 */
import type pg from "pg";
import {
  dueState,
  ticketNumber,
  type TicketEvent,
  type TicketSeverity,
  type TicketStatus,
  type TicketSummary,
  type TicketType,
} from "../src/lib/tickets/tickets";
import { decryptText } from "./message-crypto";
import { personName } from "./handover-data";

export type Db = Pick<pg.Pool, "query"> | pg.PoolClient;

export const descriptionLabel = (ticketId: string) => `wattr-ticket:v1:${ticketId}:description`;
export const eventNoteLabel = (ticketId: string, eventId: string) => `wattr-ticket:v1:${ticketId}:event:${eventId}`;

export type TicketRow = {
  id: string; number: string; facility_id: string; facility_name: string; type: TicketType; severity: TicketSeverity | null;
  status: TicketStatus; title: string;
  description_ciphertext: Buffer; description_iv: Buffer; description_tag: Buffer; key_id: string;
  requester_kind: "STAFF" | "GUEST"; requester_user_id: string | null; requester_label: string;
  owner_user_id: string | null; owner_name: string | null; asset_id: string | null; asset_name: string | null; asset_kind: string | null;
  incident_id: string | null; needs_customer_permission: boolean;
  permission_recorded_at: string | null; permission_recorded_by: string | null; permission_by_name: string | null;
  due_at: string; source_message_id: string | null; source_conversation_id: string | null;
  provenance: "SIMULATED" | "CURATED"; created_by: string;
  created_at: string; updated_at: string; resolved_at: string | null; closed_at: string | null;
  thread_id: string | null;
};

export const ticketSelect = () => `
  SELECT t.id, t.number, t.facility_id, f.name AS facility_name, t.type, t.severity, t.status, t.title,
         t.description_ciphertext, t.description_iv, t.description_tag, t.key_id,
         t.requester_kind, t.requester_user_id, t.requester_label,
         t.owner_user_id, ${personName("o")} AS owner_name, t.asset_id, a.name AS asset_name, a.kind AS asset_kind,
         t.incident_id, t.needs_customer_permission, t.permission_recorded_at, t.permission_recorded_by,
         COALESCE(pm.display_label, ${personName("pr")}) AS permission_by_name,
         t.due_at, t.source_message_id, t.source_conversation_id, t.provenance, t.created_by,
         t.created_at, t.updated_at, t.resolved_at, t.closed_at, th.id AS thread_id
  FROM tickets t
  JOIN facilities f ON f.id = t.facility_id
  LEFT JOIN users o ON o.id = t.owner_user_id
  LEFT JOIN users pr ON pr.id = t.permission_recorded_by
  LEFT JOIN assets a ON a.id = t.asset_id AND a.facility_id = t.facility_id
  LEFT JOIN conversations th ON th.facility_id = t.facility_id AND th.kind = 'RECORD'
    AND th.record_kind = 'TICKET' AND th.record_id = t.id::text
  LEFT JOIN conversation_members pm ON pm.conversation_id = th.id AND pm.user_id = t.permission_recorded_by AND pm.member_kind = 'GUEST'`;

const iso = (value: unknown) => value === null || value === undefined ? null : new Date(value as string).toISOString();

export function toSummary(row: TicketRow, now: Date): TicketSummary {
  const resolvedAt = iso(row.resolved_at);
  const dueAt = iso(row.due_at)!;
  return {
    id: row.id,
    number: Number(row.number),
    label: ticketNumber(row.number),
    facilityId: row.facility_id,
    facilityName: row.facility_name,
    type: row.type,
    severity: row.severity === null ? null : Number(row.severity) as TicketSeverity,
    status: row.status,
    title: row.title,
    requester: { kind: row.requester_kind, label: row.requester_label, userId: row.requester_user_id },
    owner: row.owner_user_id ? { userId: row.owner_user_id, name: row.owner_name ?? "Unknown" } : null,
    assetId: row.asset_id,
    assetName: row.asset_name,
    incidentId: row.incident_id,
    needsCustomerPermission: row.needs_customer_permission,
    permission: row.permission_recorded_at ? { recordedAt: iso(row.permission_recorded_at)!, recordedBy: row.permission_by_name ?? "Unknown" } : null,
    dueAt,
    dueState: dueState({ status: row.status, dueAt, resolvedAt }, now),
    createdAt: iso(row.created_at)!,
    updatedAt: iso(row.updated_at)!,
    resolvedAt,
    closedAt: iso(row.closed_at),
    threadId: row.thread_id,
    fromMessage: Boolean(row.source_message_id),
    provenance: row.provenance,
  };
}

export async function dbNow(db: Db) {
  return new Date((await db.query("SELECT now() AS now")).rows[0].now);
}

export async function listTickets(db: Db, facilityId: string, options: { openOnly?: boolean; limit?: number } = {}) {
  const result = await db.query(
    `${ticketSelect()}
     WHERE t.facility_id = $1 AND (NOT $2 OR t.status IN ('NEW','IN_PROGRESS','WAITING_ON_CUSTOMER'))
     ORDER BY (t.status IN ('NEW','IN_PROGRESS','WAITING_ON_CUSTOMER')) DESC, t.due_at, t.number
     LIMIT $3`,
    [facilityId, Boolean(options.openOnly), options.limit ?? 300],
  );
  return result.rows as TicketRow[];
}

export async function getTicketRow(db: Db, organizationId: string, ticketId: string) {
  const result = await db.query(`${ticketSelect()} WHERE t.id = $1 AND f.organization_id = $2`, [ticketId, organizationId]);
  return result.rows[0] as TicketRow | undefined;
}

/** Tickets a guest asked for, while they are still in the ticket's thread. */
export async function guestTickets(db: Db, organizationId: string, userId: string) {
  const result = await db.query(
    `${ticketSelect()}
     JOIN conversation_members g ON g.conversation_id = th.id AND g.user_id = $2 AND g.member_kind = 'GUEST' AND g.removed_at IS NULL
     WHERE f.organization_id = $1 AND t.requester_kind = 'GUEST' AND t.requester_user_id = $2
     ORDER BY (t.status IN ('NEW','IN_PROGRESS','WAITING_ON_CUSTOMER')) DESC, t.updated_at DESC
     LIMIT 100`,
    [organizationId, userId],
  );
  return result.rows as TicketRow[];
}

export async function ticketEvents(db: Db, ticketId: string): Promise<TicketEvent[]> {
  const result = await db.query(
    `SELECT e.id, e.kind, e.actor_kind, e.from_status, e.to_status, e.note_ciphertext, e.note_iv, e.note_tag, e.key_id, e.created_at,
            COALESCE(gm.display_label, ${personName("a")}) AS actor_name,
            ${personName("fo")} AS from_owner_name, ${personName("tw")} AS to_owner_name
     FROM ticket_events e
     JOIN tickets t ON t.id = e.ticket_id
     LEFT JOIN users a ON a.id = e.actor_user_id
     LEFT JOIN users fo ON fo.id = e.from_owner_user_id
     LEFT JOIN users tw ON tw.id = e.to_owner_user_id
     LEFT JOIN conversations th ON th.facility_id = t.facility_id AND th.kind = 'RECORD' AND th.record_kind = 'TICKET' AND th.record_id = t.id::text
     LEFT JOIN conversation_members gm ON gm.conversation_id = th.id AND gm.user_id = e.actor_user_id AND e.actor_kind = 'GUEST'
     WHERE e.ticket_id = $1
     ORDER BY e.created_at, e.id`,
    [ticketId],
  );
  return result.rows.map((row) => {
    const note = row.note_ciphertext
      ? decryptText({ ciphertext: row.note_ciphertext, iv: row.note_iv, tag: row.note_tag, keyId: row.key_id }, eventNoteLabel(ticketId, row.id))
      : null;
    return {
      id: row.id,
      kind: row.kind,
      actorName: row.actor_name ?? "Unknown",
      actorKind: row.actor_kind,
      fromStatus: row.from_status,
      toStatus: row.to_status,
      fromOwnerName: row.from_owner_name,
      toOwnerName: row.to_owner_name,
      note,
      noteUnreadable: Boolean(row.note_ciphertext) && note === null,
      createdAt: iso(row.created_at)!,
    };
  });
}

export function ticketDescription(row: TicketRow) {
  return decryptText(
    { ciphertext: row.description_ciphertext, iv: row.description_iv, tag: row.description_tag, keyId: row.key_id },
    descriptionLabel(row.id),
  );
}
