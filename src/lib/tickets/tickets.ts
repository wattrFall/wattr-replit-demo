/**
 * Ticket rules shared by the server, the pages and the chat bot.
 *
 * One workflow, the way colocation sites described running it: trouble
 * tickets by severity, remote hands, and interconnection. Troubleshooting
 * goes verify → confirm with the customer → get permission → work → resolve
 * or escalate, and opening a customer's rack without a ticket is a security
 * incident, so work on customer equipment waits for recorded permission.
 */

export const TICKET_TYPES = ["TROUBLE", "REMOTE_HANDS", "INTERCONNECTION"] as const;
export type TicketType = typeof TICKET_TYPES[number];
export const TICKET_STATUSES = ["NEW", "IN_PROGRESS", "WAITING_ON_CUSTOMER", "RESOLVED", "CLOSED", "CANCELLED"] as const;
export type TicketStatus = typeof TICKET_STATUSES[number];
export type TicketSeverity = 1 | 2 | 3;
export const OPEN_STATUSES: readonly TicketStatus[] = ["NEW", "IN_PROGRESS", "WAITING_ON_CUSTOMER"];

export const TYPE_LABELS: Record<TicketType, string> = {
  TROUBLE: "Trouble",
  REMOTE_HANDS: "Remote hands",
  INTERCONNECTION: "Interconnection",
};
export const STATUS_LABELS: Record<TicketStatus, string> = {
  NEW: "New",
  IN_PROGRESS: "In progress",
  WAITING_ON_CUSTOMER: "Waiting on customer",
  RESOLVED: "Resolved",
  CLOSED: "Closed",
  CANCELLED: "Cancelled",
};

/**
 * Hours from creation to due. Remote hands (about a day) and interconnection
 * (five days) follow what an operations engineer described; the trouble
 * ticket targets are demonstration values for a site to replace with its own.
 */
export const TARGET_HOURS = {
  TROUBLE: { 1: 4, 2: 24, 3: 72 } as Record<TicketSeverity, number>,
  REMOTE_HANDS: 24,
  INTERCONNECTION: 120,
};

export function targetHours(type: TicketType, severity: TicketSeverity | null) {
  if (type === "TROUBLE") return TARGET_HOURS.TROUBLE[severity ?? 3];
  return TARGET_HOURS[type];
}

export function dueAt(createdAt: Date, type: TicketType, severity: TicketSeverity | null) {
  return new Date(createdAt.getTime() + targetHours(type, severity) * 3_600_000);
}

const TRANSITIONS: Record<TicketStatus, readonly TicketStatus[]> = {
  NEW: ["IN_PROGRESS", "WAITING_ON_CUSTOMER", "RESOLVED", "CANCELLED"],
  IN_PROGRESS: ["WAITING_ON_CUSTOMER", "RESOLVED", "CANCELLED"],
  WAITING_ON_CUSTOMER: ["IN_PROGRESS", "RESOLVED", "CANCELLED"],
  RESOLVED: ["CLOSED", "IN_PROGRESS"],
  CLOSED: [],
  CANCELLED: [],
};

export function nextStatuses(status: TicketStatus) {
  return TRANSITIONS[status];
}

export type TransitionCheck = { ok: true } | { ok: false; reason: string };

export function checkTransition(ticket: {
  status: TicketStatus; needsCustomerPermission: boolean; permissionRecorded: boolean;
}, to: TicketStatus): TransitionCheck {
  if (!TRANSITIONS[ticket.status].includes(to)) {
    return { ok: false, reason: `A ${STATUS_LABELS[ticket.status].toLowerCase()} ticket can't move to ${STATUS_LABELS[to].toLowerCase()}` };
  }
  if (to === "IN_PROGRESS" && ticket.needsCustomerPermission && !ticket.permissionRecorded) {
    return { ok: false, reason: "Record the customer's permission before work starts on their equipment" };
  }
  return { ok: true };
}

export function isOpen(status: TicketStatus) {
  return OPEN_STATUSES.includes(status);
}

export type DueState = "ON_TRACK" | "DUE_SOON" | "OVERDUE" | "MET" | "MISSED" | "NONE";
export const DUE_SOON_HOURS = 4;

export function dueState(ticket: { status: TicketStatus; dueAt: string; resolvedAt: string | null }, now: Date): DueState {
  const due = Date.parse(ticket.dueAt);
  if (ticket.status === "CANCELLED") return "NONE";
  if (ticket.resolvedAt) return Date.parse(ticket.resolvedAt) <= due ? "MET" : "MISSED";
  if (now.getTime() > due) return "OVERDUE";
  if (due - now.getTime() <= DUE_SOON_HOURS * 3_600_000) return "DUE_SOON";
  return "ON_TRACK";
}

/** "Due in 3h 20m", "Due in 2d 4h", "Overdue by 45m". */
export function dueText(dueAtIso: string, now: Date) {
  const diff = Date.parse(dueAtIso) - now.getTime();
  const minutes = Math.round(Math.abs(diff) / 60_000);
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  const mins = minutes % 60;
  const span = days ? `${days}d ${hours}h` : hours ? `${hours}h ${mins}m` : `${mins}m`;
  return diff >= 0 ? `Due in ${span}` : `Overdue by ${span}`;
}

export const ticketNumber = (number: number | string) => `TKT-${String(number).padStart(4, "0")}`;

// ------------------------------------------------------------- from a message

export type TypeGuess = { type: TicketType; severity: TicketSeverity | null; reason: string };

const RULES: Array<{ pattern: RegExp; type: TicketType; severity?: TicketSeverity; reason: string }> = [
  { pattern: /\b(cross[- ]?connects?|interconnect(ion)?s?|meet[- ]?me|patch(ing)? (to|into)|carrier|fib(re|er) run)\b/i, type: "INTERCONNECTION", reason: "mentions a cross-connect or carrier" },
  { pattern: /\b(outage|down|fire|smoke|leak(ing)?|no power|loss of (power|cooling)|emergency)\b/i, type: "TROUBLE", severity: 1, reason: "describes an outage or a safety risk" },
  { pattern: /\b(remote hands|reseat|re-seat|power[- ]?cycle|reboot|swap|replace (a|the)|cable|label|blanking panels?|install|photo of|check (the )?(rack|panel|cabling))\b/i, type: "REMOTE_HANDS", reason: "asks for hands-on work in the data hall" },
  { pattern: /\b(alarm|fault|fail(ed|ing|ure)?|error|trip(ped|ping)?|lag(ged|ging)?|overheat(ing)?|hot spot|not expected|intermittent|degraded)\b/i, type: "TROUBLE", severity: 2, reason: "reports a fault" },
];

/** A first guess from keywords. The person creating the ticket confirms it. */
export function guessType(text: string): TypeGuess {
  for (const rule of RULES) {
    if (rule.pattern.test(text)) return { type: rule.type, severity: rule.type === "TROUBLE" ? rule.severity ?? 2 : null, reason: rule.reason };
  }
  return { type: "TROUBLE", severity: 3, reason: "no keywords matched, so it starts as a low-severity trouble ticket" };
}

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Assets named in the text, by id ("cdu-03") or name ("Rack A01", "Chiller-01"). */
export function detectAssets<T extends { id: string; name: string }>(text: string, assets: T[]): T[] {
  return assets.filter((asset) => [asset.id, asset.name].some((label) => {
    const flexible = label.split(/[-\s]+/).map(escape).join("[-\\s]?");
    return new RegExp(`(^|[^a-z0-9])${flexible}($|[^a-z0-9])`, "i").test(text);
  }));
}

/** The first line of a message, trimmed to fit a ticket title. */
export function titleFrom(text: string, max = 120) {
  const line = text.split(/\r?\n/).map((part) => part.trim()).find(Boolean) ?? "";
  const sentence = line.split(/(?<=[.?!])\s/)[0];
  const title = sentence.length >= 12 ? sentence : line;
  return title.length > max ? `${title.slice(0, max - 1).trimEnd()}…` : title;
}

export type QuotedMessage = { authorName: string; createdAt: string; body: string };

/** Messages quoted into a ticket description, oldest first. */
export function quoteMessages(messages: QuotedMessage[]) {
  return messages.map((message) => {
    const stamp = new Date(message.createdAt).toISOString().slice(0, 16).replace("T", " ");
    return [`> ${message.authorName} · ${stamp} UTC`, ...message.body.split(/\r?\n/).map((line) => `> ${line}`)].join("\n");
  }).join("\n>\n");
}

/** Customer equipment needs the customer's go-ahead before anyone touches it. */
export function needsPermissionByDefault(type: TicketType, assetKind: string | null) {
  return type !== "TROUBLE" || assetKind === "RACK";
}

// ------------------------------------------------------------------ API shapes

export type TicketSummary = {
  id: string;
  number: number;
  label: string;
  facilityId: string;
  facilityName: string;
  type: TicketType;
  severity: TicketSeverity | null;
  status: TicketStatus;
  title: string;
  requester: { kind: "STAFF" | "GUEST"; label: string; userId: string | null };
  owner: { userId: string; name: string } | null;
  assetId: string | null;
  assetName: string | null;
  incidentId: string | null;
  needsCustomerPermission: boolean;
  permission: { recordedAt: string; recordedBy: string } | null;
  dueAt: string;
  dueState: DueState;
  createdAt: string;
  updatedAt: string;
  resolvedAt: string | null;
  closedAt: string | null;
  threadId: string | null;
  fromMessage: boolean;
  provenance: "SIMULATED" | "CURATED";
};

export type TicketEvent = {
  id: string;
  kind: "CREATED" | "NOTE" | "ASSIGNED" | "STATUS" | "PERMISSION";
  actorName: string;
  actorKind: "STAFF" | "GUEST";
  fromStatus: TicketStatus | null;
  toStatus: TicketStatus | null;
  fromOwnerName: string | null;
  toOwnerName: string | null;
  note: string | null;
  noteUnreadable: boolean;
  createdAt: string;
};

export type TicketDetail = TicketSummary & {
  description: string | null;
  descriptionUnreadable: boolean;
  events: TicketEvent[];
  /** Where the ticket came from; null for guests, who see only the ticket thread. */
  source: { conversationId: string; messageId: string; label: string } | null;
  nextStatuses: TicketStatus[];
  you: { userId: string; as: "STAFF" | "GUEST"; canWrite: boolean; canRecordPermission: boolean };
};

export type TicketDraft = {
  facilityId: string;
  source: { messageId: string; conversationId: string; label: string; authorName: string; authorKind: "STAFF" | "GUEST"; createdAt: string; body: string };
  context: QuotedMessage[];
  title: string;
  type: TicketType;
  severity: TicketSeverity | null;
  typeReason: string;
  assetId: string | null;
  needsCustomerPermission: boolean;
  requester: { kind: "STAFF" | "GUEST"; label: string };
  canAddRequesterToThread: boolean;
  existingTicket: { id: string; number: number } | null;
};
