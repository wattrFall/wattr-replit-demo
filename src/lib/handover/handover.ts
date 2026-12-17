/**
 * Shift handover contents.
 *
 * A handover is built from records Wattr already holds: open actions, open
 * incidents and operator decisions since the previous handover. Every line
 * cites the record it came from, so the incoming engineer can open it. The
 * gaps are what most often gets lost at shift change: work nobody owns, work
 * nobody touched this shift, incidents or deferred recommendations with no
 * follow-up at all, and tickets that fall due before the next shift ends.
 */
import { ticketNumber, type TicketSeverity, type TicketStatus, type TicketType } from "../tickets/tickets";

export const ACTION_STATUSES = ["OPEN", "DONE", "CANCELLED"] as const;
export type ActionStatus = typeof ACTION_STATUSES[number];
export const ACTION_PRIORITIES = ["ROUTINE", "URGENT"] as const;
export type ActionPriority = typeof ACTION_PRIORITIES[number];
export type ActionUpdateKind = "CREATED" | "NOTE" | "REASSIGNED" | "STATUS";

export type Citation = {
  kind: "open_action" | "incident" | "decision" | "recommendation" | "ticket";
  id: string;
  /** App path, relative to the site root. */
  path: string;
};

export type OpenActionInput = {
  id: string;
  title: string;
  priority: ActionPriority;
  ownerUserId: string | null;
  ownerName: string | null;
  incidentId: string | null;
  recommendationId: string | null;
  assetId: string | null;
  createdAt: string;
  updatedAt: string;
  lastNote: string | null;
  lastActorName: string | null;
};

export type IncidentInput = { id: string; title: string; severity: "WATCH" | "HIGH" };

export type DecisionInput = {
  id: string;
  recommendationId: string;
  decision: "APPROVE" | "REJECT" | "DEFER" | "REQUEST_ALTERNATIVE" | "ACKNOWLEDGE";
  actorName: string | null;
  createdAt: string;
};

export type TicketInput = {
  id: string;
  number: number;
  title: string;
  type: TicketType;
  severity: TicketSeverity | null;
  status: TicketStatus;
  ownerUserId: string | null;
  ownerName: string | null;
  dueAt: string;
};

export type HandoverTicketLine = TicketInput & { label: string; overdue: boolean; dueThisShift: boolean; cite: Citation };

/** How far ahead "before the next shift ends" looks: one twelve-hour shift. */
export const NEXT_SHIFT_HOURS = 12;

export type HandoverGapCode =
  | "TICKET_OVERDUE"
  | "TICKET_DUE_NEXT_SHIFT"
  | "UNOWNED_TICKET"
  | "UNOWNED_ACTION"
  | "NO_UPDATE_THIS_SHIFT"
  | "INCIDENT_WITHOUT_ACTION"
  | "DEFERRED_WITHOUT_ACTION";

export type HandoverGap = { code: HandoverGapCode; text: string; cite: Citation };

export type HandoverActionLine = {
  id: string;
  title: string;
  priority: ActionPriority;
  owner: string | null;
  ownerUserId: string | null;
  lastUpdate: string | null;
  updatedAt: string;
  updatedThisShift: boolean;
  links: Citation[];
  cite: Citation;
};

export type HandoverContents = {
  version: 1;
  facilityId: string;
  generatedAt: string;
  /** Issue time of the previous handover; null when this is the first. */
  since: string | null;
  actions: HandoverActionLine[];
  incidents: Array<IncidentInput & { followUpActionIds: string[]; cite: Citation }>;
  decisions: Array<DecisionInput & { cite: Citation }>;
  /** Open tickets, soonest due first. Absent from handovers issued before tickets existed. */
  tickets?: HandoverTicketLine[];
  gaps: HandoverGap[];
};

const GAP_ORDER: Record<HandoverGapCode, number> = {
  INCIDENT_WITHOUT_ACTION: 0,
  TICKET_OVERDUE: 1,
  TICKET_DUE_NEXT_SHIFT: 2,
  DEFERRED_WITHOUT_ACTION: 3,
  UNOWNED_ACTION: 4,
  UNOWNED_TICKET: 5,
  NO_UPDATE_THIS_SHIFT: 6,
};

const FOLLOW_UP_DECISIONS = new Set<DecisionInput["decision"]>(["DEFER", "REQUEST_ALTERNATIVE"]);

export function actionPath(facilityId: string, actionId: string) {
  return `/facilities/${facilityId}/handover?action=${encodeURIComponent(actionId)}`;
}

export function ticketPath(facilityId: string, ticketId: string) {
  return `/facilities/${facilityId}/tickets?t=${encodeURIComponent(ticketId)}`;
}

export function buildHandoverContents(input: {
  facilityId: string;
  generatedAt: string;
  since: string | null;
  actions: OpenActionInput[];
  incidents: IncidentInput[];
  decisions: DecisionInput[];
  tickets?: TicketInput[];
}): HandoverContents {
  const { facilityId, since } = input;
  const sinceMs = since ? Date.parse(since) : null;
  const at = (path: string) => `/facilities/${facilityId}/${path}`;

  const actions = [...input.actions]
    .sort((a, b) =>
      Number(b.priority === "URGENT") - Number(a.priority === "URGENT") ||
      Date.parse(a.createdAt) - Date.parse(b.createdAt) ||
      a.id.localeCompare(b.id))
    .map((action): HandoverActionLine => {
      const links: Citation[] = [];
      if (action.incidentId) links.push({ kind: "incident", id: action.incidentId, path: at(`incidents/${action.incidentId}`) });
      if (action.recommendationId) {
        links.push({ kind: "recommendation", id: action.recommendationId, path: at(`recommendations/${action.recommendationId}`) });
      }
      return {
        id: action.id,
        title: action.title,
        priority: action.priority,
        owner: action.ownerName,
        ownerUserId: action.ownerUserId,
        lastUpdate: action.lastNote
          ? `${action.lastActorName ?? "Someone"}: ${action.lastNote}`
          : null,
        updatedAt: action.updatedAt,
        updatedThisShift: sinceMs === null || Date.parse(action.updatedAt) > sinceMs,
        links,
        cite: { kind: "open_action", id: action.id, path: actionPath(facilityId, action.id) },
      };
    });

  const incidents = [...input.incidents]
    .sort((a, b) => Number(b.severity === "HIGH") - Number(a.severity === "HIGH") || a.id.localeCompare(b.id))
    .map((incident) => ({
      ...incident,
      followUpActionIds: input.actions.filter((a) => a.incidentId === incident.id).map((a) => a.id),
      cite: { kind: "incident" as const, id: incident.id, path: at(`incidents/${incident.id}`) },
    }));

  const decisions = [...input.decisions]
    .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt) || a.id.localeCompare(b.id))
    .map((decision) => ({
      ...decision,
      cite: { kind: "decision" as const, id: decision.id, path: at(`recommendations/${decision.recommendationId}`) },
    }));

  const gaps: HandoverGap[] = [];
  for (const incident of incidents) {
    if (!incident.followUpActionIds.length) {
      gaps.push({
        code: "INCIDENT_WITHOUT_ACTION",
        text: `${incident.title} (${incident.id}) is open with no follow-up action.`,
        cite: incident.cite,
      });
    }
  }
  // Only the latest disposition of a recommendation matters: a deferral that
  // was later approved needs no follow-up.
  const latestByRecommendation = new Map<string, (typeof decisions)[number]>();
  for (const decision of decisions) latestByRecommendation.set(decision.recommendationId, decision);
  for (const decision of latestByRecommendation.values()) {
    if (!FOLLOW_UP_DECISIONS.has(decision.decision)) continue;
    if (input.actions.some((a) => a.recommendationId === decision.recommendationId)) continue;
    gaps.push({
      code: "DEFERRED_WITHOUT_ACTION",
      text: `${decision.recommendationId} was ${decision.decision === "DEFER" ? "deferred" : "sent back for an alternative"} with no follow-up action.`,
      cite: decision.cite,
    });
  }
  for (const action of actions) {
    if (!action.ownerUserId) {
      gaps.push({ code: "UNOWNED_ACTION", text: `"${action.title}" has no owner.`, cite: action.cite });
    } else if (!action.updatedThisShift) {
      gaps.push({ code: "NO_UPDATE_THIS_SHIFT", text: `"${action.title}" has not been updated this shift.`, cite: action.cite });
    }
  }
  const generatedMs = Date.parse(input.generatedAt);
  const shiftEndMs = generatedMs + NEXT_SHIFT_HOURS * 3_600_000;
  const tickets = input.tickets ? [...input.tickets]
    .sort((a, b) => Date.parse(a.dueAt) - Date.parse(b.dueAt) || a.number - b.number)
    .map((ticket): HandoverTicketLine => {
      const due = Date.parse(ticket.dueAt);
      return {
        ...ticket,
        label: ticketNumber(ticket.number),
        overdue: due < generatedMs,
        dueThisShift: due >= generatedMs && due <= shiftEndMs,
        cite: { kind: "ticket", id: ticket.id, path: ticketPath(facilityId, ticket.id) },
      };
    }) : undefined;
  const dueTime = (iso: string) => new Date(iso).toISOString().slice(11, 16) + " UTC";
  for (const ticket of tickets ?? []) {
    const name = `${ticket.label} "${ticket.title}"`;
    if (ticket.overdue) {
      gaps.push({ code: "TICKET_OVERDUE", text: `${name} is past its due time (${dueTime(ticket.dueAt)}).`, cite: ticket.cite });
    } else if (ticket.dueThisShift) {
      gaps.push({ code: "TICKET_DUE_NEXT_SHIFT", text: `${name} is due at ${dueTime(ticket.dueAt)}, before the next shift ends.`, cite: ticket.cite });
    }
    if (!ticket.ownerUserId) gaps.push({ code: "UNOWNED_TICKET", text: `${name} has no owner.`, cite: ticket.cite });
  }
  gaps.sort((a, b) => GAP_ORDER[a.code] - GAP_ORDER[b.code]);

  return {
    version: 1, facilityId, generatedAt: input.generatedAt, since, actions, incidents, decisions,
    ...(tickets ? { tickets } : {}),
    gaps,
  };
}

/** One line a person can read aloud at the shift change. */
export function handoverHeadline(contents: Pick<HandoverContents, "actions" | "incidents" | "gaps" | "tickets">) {
  const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;
  const urgent = contents.actions.filter((a) => a.priority === "URGENT").length;
  return [
    plural(contents.actions.length, "open action") + (urgent ? ` (${urgent} urgent)` : ""),
    plural(contents.incidents.length, "open incident"),
    ...(contents.tickets ? [plural(contents.tickets.length, "open ticket")] : []),
    contents.gaps.length ? plural(contents.gaps.length, "gap") + " to resolve" : "no gaps",
  ].join(" · ");
}
