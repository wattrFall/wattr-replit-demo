import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type FormEvent, type MouseEvent, type ReactNode } from "react";
import { ArrowRight, CheckCircle2, Clock3, Lock, MessagesSquare, Plus, ShieldCheck, Ticket, UserRound } from "lucide-react";
import { api, ApiError, describeError, navigate, post } from "@/components/cockpit/api";
import { Shell } from "@/components/cockpit/Shell";
import type { Facility, SessionData } from "@/components/cockpit/types";
import { BackButton, PageHead, Segmented, Status, shortName, useNarrow } from "@/components/cockpit/ui";
import {
  dueText,
  isOpen,
  needsPermissionByDefault,
  quoteMessages,
  STATUS_LABELS,
  TYPE_LABELS,
  type DueState,
  type TicketDetail,
  type TicketDraft,
  type TicketEvent,
  type TicketSeverity,
  type TicketStatus,
  type TicketSummary,
  type TicketType,
} from "@/lib/tickets/tickets";

type Person = { id: string; name: string; role: string };
type Asset = { id: string; name: string; kind: string };
type Incident = { id: string; title: string };
export type TicketOptions = {
  userId: string;
  canWrite: boolean;
  now: string;
  tickets: TicketSummary[];
  people: Person[];
  assets: Asset[];
  incidents: Incident[];
  targets: { TROUBLE: Record<TicketSeverity, number>; REMOTE_HANDS: number; INTERCONNECTION: number };
};
type View = "open" | "mine" | "due" | "closed";

const LIST_POLL_MS = 15_000;
const SECURITY_NOTE = "Descriptions and notes are encrypted at rest, like messages. Titles stay readable so lists and the chat bot can show them.";

const clock = (iso: string) => new Date(iso).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });

function useSearchParam(name: string) {
  const [value, setValue] = useState(() => new URLSearchParams(location.search).get(name));
  useEffect(() => {
    const onChange = () => setValue(new URLSearchParams(location.search).get(name));
    addEventListener("popstate", onChange);
    return () => removeEventListener("popstate", onChange);
  }, [name]);
  return value;
}

function setParams(changes: Record<string, string | null>) {
  const url = new URL(location.href);
  for (const [key, value] of Object.entries(changes)) {
    if (value === null) url.searchParams.delete(key); else url.searchParams.set(key, value);
  }
  navigate(url.pathname + url.search);
}

function follow(event: MouseEvent<HTMLAnchorElement>, href: string) {
  event.preventDefault();
  navigate(href);
}

function Link({ href, children, className = "text-link" }: { href: string; children: ReactNode; className?: string }) {
  return <a href={href} className={className} onClick={(event) => follow(event, href)}>{children}</a>;
}

const dueTone = (state: DueState): "good" | "warn" | "bad" => state === "OVERDUE" || state === "MISSED" ? "bad" : state === "DUE_SOON" ? "warn" : "good";

export function DueBadge({ ticket }: { ticket: Pick<TicketSummary, "dueAt" | "dueState" | "status"> }) {
  if (ticket.dueState === "NONE") return null;
  if (ticket.dueState === "MET") return <Status>Met due time</Status>;
  if (ticket.dueState === "MISSED") return <Status tone="bad">Missed due time</Status>;
  return <Status tone={dueTone(ticket.dueState)}>{dueText(ticket.dueAt, new Date())}</Status>;
}

export function typeLabel(ticket: { type: TicketType; severity: TicketSeverity | null }) {
  return ticket.type === "TROUBLE" ? `Trouble · Sev ${ticket.severity}` : TYPE_LABELS[ticket.type];
}

const statusTone = (status: TicketStatus): "good" | "warn" | "bad" =>
  status === "WAITING_ON_CUSTOMER" || status === "NEW" ? "warn" : status === "CANCELLED" ? "bad" : "good";

/** Where a ticket stands, as one small mark: empty, half, paused, done. */
export function StatusMark({ status, size = 16 }: { status: TicketStatus; size?: number }) {
  return <svg className={`status-mark ${status.toLowerCase()}`} width={size} height={size} viewBox="0 0 16 16" role="img" aria-label={STATUS_LABELS[status]}>
    <circle cx="8" cy="8" r="6.25"/>
    {status === "IN_PROGRESS" && <path className="fill" d="M8 4.25a3.75 3.75 0 0 1 0 7.5z"/>}
    {status === "WAITING_ON_CUSTOMER" && <path d="M6.4 6v4M9.6 6v4"/>}
    {(status === "RESOLVED" || status === "CLOSED") && <path d="m5.3 8.2 1.9 1.9 3.6-3.9"/>}
    {status === "CANCELLED" && <path d="m6 6 4 4m0-4-4 4"/>}
  </svg>;
}

const RUNWAY_HOURS = 24;

/** Time left, as words: "3h 57m", or "45m late". */
function DueClock({ ticket }: { ticket: TicketSummary }) {
  const words = ticket.dueState === "NONE" ? "" : ticket.dueState === "MET" ? "On time" : ticket.dueState === "MISSED" ? "Late"
    : dueText(ticket.dueAt, new Date()).replace(/^Due in /, "").replace(/^Overdue by (.*)$/, "$1 late");
  return <span className={`due-clock ${ticket.dueState.toLowerCase()}`}><span className="sr-only">{isOpen(ticket.status) ? "Due: " : ""}</span>{words}</span>;
}

/** How far off a ticket's due time is, drawn on the same 24 hours for every ticket, so the shortest line is the next to act on. */
function Runway({ ticket }: { ticket: TicketSummary }) {
  if (!isOpen(ticket.status)) return <span className="runway"/>;
  const hours = (Date.parse(ticket.dueAt) - Date.now()) / 3_600_000;
  const share = Math.max(0, Math.min(1, hours / RUNWAY_HOURS));
  return <span className={`runway ${ticket.dueState.toLowerCase()} ${hours > RUNWAY_HOURS ? "beyond" : ""}`} aria-hidden="true"><i style={{ width: `${share * 100}%` }}/></span>;
}

/** The path every ticket takes, with where this one is. */
function StepTrack({ ticket }: { ticket: TicketDetail }) {
  if (ticket.status === "CANCELLED") return null;
  const blocked = ticket.needsCustomerPermission && !ticket.permission;
  const settled = ticket.status === "RESOLVED" || ticket.status === "CLOSED";
  const steps = [
    { label: "Raised", done: true },
    ...(ticket.needsCustomerPermission ? [{ label: "Permission", done: !blocked }] : []),
    { label: ticket.status === "WAITING_ON_CUSTOMER" && !blocked ? "Waiting" : "Work", done: settled },
    { label: "Resolved", done: settled },
    { label: "Closed", done: ticket.status === "CLOSED" },
  ];
  // A new ticket nobody has started has no step under way until its permission is in.
  const current = steps.findIndex((step) => !step.done);
  return <ol className="step-track" aria-label="Progress">
    {steps.map((step, index) => <li key={step.label} className={step.done ? "done" : index === current ? (blocked || ticket.status === "WAITING_ON_CUSTOMER" ? "current held" : "current") : ""} aria-current={index === current ? "step" : undefined}>{step.label}</li>)}
  </ol>;
}

/** What a status button does, in the words of the person pressing it. */
function actionLabel(from: TicketStatus, to: TicketStatus) {
  if (to === "IN_PROGRESS") return from === "RESOLVED" ? "Reopen" : from === "WAITING_ON_CUSTOMER" ? "Resume work" : "Start work";
  if (to === "WAITING_ON_CUSTOMER") return "Wait on customer";
  if (to === "RESOLVED") return "Resolve";
  if (to === "CLOSED") return "Close ticket";
  if (to === "CANCELLED") return "Cancel ticket";
  return STATUS_LABELS[to];
}

/** The usual next step from each status, shown first and highlighted. */
const NEXT_STEP: Partial<Record<TicketStatus, TicketStatus>> = {
  NEW: "IN_PROGRESS",
  WAITING_ON_CUSTOMER: "IN_PROGRESS",
  IN_PROGRESS: "RESOLVED",
  RESOLVED: "CLOSED",
};

/**
 * Tickets for one facility: the queue on the left, the open ticket or a new one
 * on the right. On a phone, one or the other fills the screen.
 */
export function TicketsPage({ data, facility }: { data: SessionData; facility: Facility }) {
  const [options, setOptions] = useState<TicketOptions | null>(null);
  const [error, setError] = useState("");
  const [view, setView] = useState<View>("open");
  const [type, setType] = useState<TicketType | "ALL">("ALL");
  const selected = useSearchParam("t");
  const creating = useSearchParam("new");
  const incident = useSearchParam("incident");
  const narrow = useNarrow();
  const detailRef = useRef<HTMLDivElement>(null);
  const queueScroll = useRef(0);
  const lastOpened = useRef<string | null>(null);

  const load = useCallback(async () => {
    try {
      setOptions(await api<TicketOptions>(`/api/tickets/facilities/${facility.id}`));
      setError("");
    } catch (cause) {
      setError(describeError(cause));
    }
  }, [facility.id]);
  useEffect(() => { void load(); }, [load]);
  useEffect(() => {
    const timer = setInterval(() => { if (document.visibilityState === "visible") void load(); }, LIST_POLL_MS);
    return () => clearInterval(timer);
  }, [load]);
  // On a phone an opened ticket or form starts at its top, and going back finds
  // the queue where it was left, with focus on the ticket that was open.
  const showing = creating && options?.canWrite ? "new" : creating ? null : selected;
  const queueHidden = narrow && Boolean(showing);
  const wasHidden = useRef(false);
  useLayoutEffect(() => {
    if (queueHidden) {
      scrollTo(0, 0);
      detailRef.current?.focus({ preventScroll: true });
    } else if (wasHidden.current && narrow) {
      scrollTo(0, queueScroll.current);
      if (lastOpened.current) document.getElementById(`ticket-row-${lastOpened.current}`)?.focus({ preventScroll: true });
    }
    wasHidden.current = queueHidden;
    lastOpened.current = selected;
  }, [queueHidden, narrow, selected, showing]);
  const open = (changes: Record<string, string | null>) => {
    if (!queueHidden) queueScroll.current = scrollY;
    setParams(changes);
  };

  const counts = useMemo(() => {
    const tickets = options?.tickets ?? [];
    return {
      open: tickets.filter((ticket) => isOpen(ticket.status)).length,
      mine: tickets.filter((ticket) => isOpen(ticket.status) && ticket.owner?.userId === options?.userId).length,
      due: tickets.filter((ticket) => ticket.dueState === "OVERDUE" || ticket.dueState === "DUE_SOON").length,
      closed: tickets.filter((ticket) => !isOpen(ticket.status)).length,
    };
  }, [options]);
  const shown = useMemo(() => (options?.tickets ?? []).filter((ticket) => {
    if (type !== "ALL" && ticket.type !== type) return false;
    if (view === "open") return isOpen(ticket.status);
    if (view === "mine") return isOpen(ticket.status) && ticket.owner?.userId === options?.userId;
    if (view === "due") return ticket.dueState === "OVERDUE" || ticket.dueState === "DUE_SOON";
    return !isOpen(ticket.status);
  }), [options, view, type]);

  return <Shell data={data} facility={facility}>
    {queueHidden && <h1 className="sr-only">Tickets</h1>}
    {!queueHidden && <PageHead
      compact
      eyebrow="Operations workflow"
      title="Tickets"
      detail="Trouble, remote hands and interconnection work, each with a due time and its own discussion thread. Raise one here or straight from a message."
      action={options?.canWrite ? <button type="button" className="button primary" onClick={() => open({ new: "1", t: null })}><Plus size={15}/>New ticket</button> : undefined}
    />}
    {error && <section className="panel mb-4 p-4 text-sm text-red-300" role="alert">{error}</section>}
    <div className={showing ? "ticket-split" : ""}>
      {!queueHidden && <section className="ticket-queue" aria-labelledby="ticket-queue-title">
        <h2 id="ticket-queue-title" className="sr-only">Ticket queue</h2>
        <div className="queue-filters">
          <Segmented<View>
            label="Which tickets"
            value={view}
            onChange={setView}
            className="tabs"
            options={[
              { value: "open", label: <>Open <small>{counts.open}</small></> },
              { value: "mine", label: <>Mine <small>{counts.mine}</small></> },
              { value: "due", label: <>Due soon <small>{counts.due}</small></>, ariaLabel: `Overdue or due within four hours: ${counts.due}` },
              { value: "closed", label: "Done" },
            ]}
          />
          <select aria-label="Type" className="select quiet" value={type} onChange={(event) => setType(event.target.value as TicketType | "ALL")}>
            <option value="ALL">All types</option>
            {(Object.keys(TYPE_LABELS) as TicketType[]).map((value) => <option key={value} value={value}>{TYPE_LABELS[value]}</option>)}
          </select>
        </div>
        {!showing && <div className="runway-axis" aria-hidden="true"><span>Now</span><span>6h</span><span>12h</span><span>18h</span><span>24h</span></div>}
        {!options && !error && <p className="py-6 text-sm text-slate-500">Loading tickets…</p>}
        {options && <ol aria-label="Tickets" className="queue-list">
          {shown.map((ticket) => {
            const held = ticket.needsCustomerPermission && !ticket.permission && isOpen(ticket.status);
            return <li key={ticket.id}>
              <button
                id={`ticket-row-${ticket.id}`}
                type="button"
                aria-current={ticket.id === selected ? "true" : undefined}
                onClick={() => open({ t: ticket.id, new: null })}
                className="ticket-row"
              >
                <StatusMark status={ticket.status}/>
                <span className="ticket-row-main">
                  <span className="ticket-row-title">{ticket.title}</span>
                  <span className="ticket-row-meta">
                    <span className={ticket.severity === 1 ? "sev-1" : ""}>{ticket.type === "TROUBLE" ? `Sev ${ticket.severity}` : TYPE_LABELS[ticket.type]}</span>
                    {held && <span className="held">Needs customer permission</span>}
                    {!held && ticket.requester.kind === "GUEST" && <span>From a customer guest</span>}
                  </span>
                </span>
                <span className={`ticket-row-owner ${ticket.owner ? "" : "none"}`}>{ticket.owner ? shortName(ticket.owner.name) : "No owner"}</span>
                <Runway ticket={ticket}/>
                <DueClock ticket={ticket}/>
              </button>
            </li>;
          })}
          {!shown.length && <li className="py-10 text-center text-sm text-slate-500">{view === "mine" ? "You own no open tickets." : view === "due" ? "Nothing is overdue or due within four hours." : "No tickets here."}</li>}
        </ol>}
      </section>}
      {showing && <div ref={detailRef} tabIndex={-1} className="ticket-pane">
        {queueHidden && <BackButton onClick={() => setParams({ t: null, new: null, incident: null })}>All tickets</BackButton>}
        {creating && options?.canWrite
          ? <section aria-labelledby="new-ticket-title">
            <h2 id="new-ticket-title" className="text-lg font-semibold">New ticket</h2>
            <TicketForm
              facility={facility}
              options={options}
              initialIncidentId={incident}
              onCreated={(created) => { void load(); setParams({ t: created.id, new: null, incident: null }); }}
              onCancel={() => setParams({ new: null, incident: null })}
            />
          </section>
          : selected
            ? <TicketDetailView key={selected} ticketId={selected} options={options} onChanged={load}/>
            : null}
      </div>}
    </div>
  </Shell>;
}

/** Loads the people, assets and incidents a ticket form offers. */
export function useTicketOptions(facilityId: string) {
  const [options, setOptions] = useState<TicketOptions | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    api<TicketOptions>(`/api/tickets/facilities/${facilityId}`).then(setOptions).catch((cause) => setError(describeError(cause)));
  }, [facilityId]);
  return { options, error };
}

/**
 * Create a ticket. With a draft (from a message) the fields start filled in;
 * the person checks them before anything is saved.
 */
export function TicketForm({ facility, options, draft, initialIncidentId, onCreated, onCancel }: {
  facility: Pick<Facility, "id" | "name">;
  options: TicketOptions;
  draft?: TicketDraft;
  initialIncidentId?: string | null;
  onCreated: (created: { id: string; number: number; threadId: string }) => void;
  onCancel: () => void;
}) {
  const [type, setType] = useState<TicketType>(draft?.type ?? "TROUBLE");
  const [severity, setSeverity] = useState<TicketSeverity>(draft?.severity ?? 2);
  const [title, setTitle] = useState(draft?.title ?? "");
  const [withContext, setWithContext] = useState(false);
  const quoted = draft ? quoteMessages([...(withContext ? draft.context : []), { authorName: draft.source.authorName, createdAt: draft.source.createdAt, body: draft.source.body }]) : "";
  const [description, setDescription] = useState(quoted);
  const [descriptionTouched, setDescriptionTouched] = useState(false);
  const [ownerUserId, setOwnerUserId] = useState("");
  const [assetId, setAssetId] = useState(draft?.assetId ?? "");
  const incidentKnown = options.incidents.some((incident) => incident.id === initialIncidentId);
  const [incidentId, setIncidentId] = useState(incidentKnown ? initialIncidentId ?? "" : "");
  const assetKind = options.assets.find((asset) => asset.id === assetId)?.kind ?? null;
  const [permission, setPermission] = useState<boolean | null>(draft ? draft.needsCustomerPermission : null);
  const needsPermission = permission ?? needsPermissionByDefault(type, assetKind);
  const [addRequester, setAddRequester] = useState(Boolean(draft?.canAddRequesterToThread));
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  // Quoting earlier messages rewrites the description, unless it was edited.
  useEffect(() => { if (draft && !descriptionTouched) setDescription(quoted); }, [withContext]); // eslint-disable-line react-hooks/exhaustive-deps

  const target = type === "TROUBLE" ? options.targets.TROUBLE[severity] : options.targets[type];
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError("");
    try {
      const created = await post<{ id: string; number: number; threadId: string }>(`/api/tickets/facilities/${facility.id}`, {
        type,
        severity: type === "TROUBLE" ? severity : null,
        title,
        description,
        ownerUserId: ownerUserId || null,
        assetId: assetId || null,
        incidentId: incidentId || null,
        needsCustomerPermission: needsPermission,
        sourceMessageId: draft?.source.messageId ?? null,
        addRequesterToThread: addRequester,
      });
      onCreated(created);
    } catch (cause) {
      setError(describeError(cause));
    } finally {
      setBusy(false);
    }
  };

  return <form onSubmit={submit} aria-label="New ticket" className="mt-2">
    {draft && <div className="callout mt-2">
      <p className="text-xs text-slate-500">From a message by <b className="text-slate-300">{draft.source.authorName}</b>{draft.source.authorKind === "GUEST" && <span className="text-amber-300"> (guest)</span>} in {draft.source.label} · {clock(draft.source.createdAt)}</p>
      <p className="whitespace-pre-wrap break-words text-sm text-slate-200">{draft.source.body}</p>
      <p className="text-xs text-slate-500">Suggested as {typeLabel({ type: draft.type, severity: draft.severity })} because it {draft.typeReason}. Check before creating.</p>
    </div>}
    <div className="mt-4 flex flex-wrap items-end gap-4">
      <div className="w-full sm:w-auto">
        <span className="label block">Type</span>
        <Segmented<TicketType> label="Ticket type" value={type} onChange={setType} className="segmented-fill mt-1" options={[
          { value: "TROUBLE", label: "Trouble" },
          { value: "REMOTE_HANDS", label: "Remote hands" },
          { value: "INTERCONNECTION", label: "Interconnection" },
        ]}/>
      </div>
      {type === "TROUBLE" && <div className="w-full sm:w-auto">
        <span className="label block">Severity</span>
        <Segmented<TicketSeverity> label="Severity" value={severity} onChange={setSeverity} className="segmented-fill mt-1" options={[
          { value: 1, label: "Sev 1", ariaLabel: "Severity 1, most urgent" },
          { value: 2, label: "Sev 2" },
          { value: 3, label: "Sev 3" },
        ]}/>
      </div>}
    </div>
    <p className="mt-2 flex items-center gap-1.5 text-xs text-slate-500"><Clock3 size={12} aria-hidden="true"/>Due {target < 48 ? `${target} hours` : `${target / 24} days`} after it's created. {type === "TROUBLE" ? "Trouble targets are demonstration values for your site to set." : ""}</p>
    <label className="field">Title
      <input className="input mt-1" required maxLength={160} value={title} onChange={(event) => setTitle(event.target.value)} placeholder="What needs doing, and where"/>
    </label>
    <label className="field">Description
      <textarea className="textarea mt-1 min-h-[8rem]" maxLength={8000} value={description} onChange={(event) => { setDescription(event.target.value); setDescriptionTouched(true); }} placeholder="What was seen, what's been tried, and what the customer has agreed to"/>
    </label>
    {draft && draft.context.length > 0 && <label className="mt-2 flex items-center gap-2 text-xs text-slate-400">
      <input type="checkbox" checked={withContext} onChange={(event) => setWithContext(event.target.checked)}/>
      Also quote the {draft.context.length} message{draft.context.length === 1 ? "" : "s"} before it
    </label>}
    <div className="grid gap-x-4 sm:grid-cols-3">
      <label className="field">Owner
        <select className="select mt-1" value={ownerUserId} onChange={(event) => setOwnerUserId(event.target.value)}>
          <option value="">No owner yet</option>
          {options.people.map((person) => <option key={person.id} value={person.id}>{person.id === options.userId ? `${person.name} (you)` : person.name}</option>)}
        </select>
      </label>
      <label className="field">Asset
        <select className="select mt-1" value={assetId} onChange={(event) => setAssetId(event.target.value)}>
          <option value="">None</option>
          {options.assets.filter((asset) => asset.kind !== "SENSOR").map((asset) => <option key={asset.id} value={asset.id}>{asset.name}</option>)}
        </select>
      </label>
      <label className="field">Incident
        <select className="select mt-1" value={incidentId} onChange={(event) => setIncidentId(event.target.value)}>
          <option value="">None</option>
          {options.incidents.map((incident) => <option key={incident.id} value={incident.id}>{incident.id} · {incident.title}</option>)}
        </select>
      </label>
    </div>
    <label className="mt-4 flex items-start gap-2 text-sm text-slate-300">
      <input type="checkbox" className="mt-1" checked={needsPermission} onChange={(event) => setPermission(event.target.checked)}/>
      <span>Needs the customer's permission before work starts
        <small className="block text-xs text-slate-500">For work on a customer's rack or equipment. The ticket can't move to In progress until permission is recorded.</small>
      </span>
    </label>
    {draft?.requester.kind === "GUEST" && <label className="mt-3 flex items-start gap-2 text-sm text-slate-300">
      <input type="checkbox" className="mt-1" checked={addRequester} disabled={!draft.canAddRequesterToThread} onChange={(event) => setAddRequester(event.target.checked)}/>
      <span>Add {draft.requester.label} to the ticket's thread
        <small className="block text-xs text-slate-500">{draft.canAddRequesterToThread
          ? "They'll see this ticket's status and thread, and can give permission. They won't see other tickets."
          : "They're no longer in the conversation, so they can't be added."}</small>
      </span>
    </label>}
    <p className="mt-4 flex items-start gap-1.5 text-xs text-slate-500"><Lock size={12} className="mt-0.5 shrink-0" aria-hidden="true"/>Everyone with access to {facility.name} can see this ticket. {SECURITY_NOTE}</p>
    {error && <p role="alert" className="mt-3 text-sm text-red-300">{error}</p>}
    <div className="mt-4 flex flex-wrap gap-2">
      <button type="submit" className="button primary" disabled={busy || !title.trim()}><Ticket size={15}/>{busy ? "Creating…" : "Create ticket"}</button>
      <button type="button" className="button secondary" onClick={onCancel}>Cancel</button>
    </div>
  </form>;
}

function eventText(event: TicketEvent) {
  if (event.kind === "CREATED") return `Created${event.toOwnerName ? ` for ${event.toOwnerName}` : " with no owner"}`;
  if (event.kind === "STATUS") return `${STATUS_LABELS[event.fromStatus!]} → ${STATUS_LABELS[event.toStatus!]}`;
  if (event.kind === "ASSIGNED") return `Owner: ${event.fromOwnerName ?? "nobody"} → ${event.toOwnerName ?? "nobody"}`;
  if (event.kind === "PERMISSION") return "Customer permission recorded";
  return "Note";
}

function Description({ text }: { text: string }) {
  const lines = text.split("\n");
  return <div className="space-y-0.5 text-sm text-slate-200">
    {lines.map((line, index) => line.startsWith(">")
      ? <p key={index} className="whitespace-pre-wrap break-words border-l-2 border-slate-600 pl-3 text-slate-400">{line.replace(/^>\s?/, "") || " "}</p>
      : <p key={index} className="whitespace-pre-wrap break-words">{line || " "}</p>)}
  </div>;
}

/** One ticket: what it is, where it came from, what happened, and what can happen next. */
export function TicketDetailView({ ticketId, options, onChanged, mode = "staff" }: {
  ticketId: string; options: TicketOptions | null; onChanged: () => void; mode?: "staff" | "guest";
}) {
  const [ticket, setTicket] = useState<TicketDetail | null>(null);
  const [error, setError] = useState("");
  const load = useCallback(async () => {
    try {
      setTicket(await api<TicketDetail>(`/api/tickets/${ticketId}`));
      setError("");
    } catch (cause) {
      setError(describeError(cause));
    }
  }, [ticketId]);
  useEffect(() => { void load(); }, [load]);

  if (!ticket) {
    return <section className="panel p-6 text-sm" aria-live="polite">{error ? <p role="alert" className="text-red-300">{error}</p> : <p className="text-slate-500">Opening the ticket…</p>}</section>;
  }
  const changed = (next: TicketDetail) => { setTicket(next); onChanged(); };
  const thread = ticket.threadId ? (mode === "guest" ? `/guest?c=${ticket.threadId}` : `/facilities/${ticket.facilityId}/messages?c=${ticket.threadId}`) : null;
  const at = (path: string) => `/facilities/${ticket.facilityId}/${path}`;
  const quietFacts = [
    ["Requested by", <>{ticket.requester.label}{ticket.requester.kind === "GUEST" && <span className="text-slate-500"> (guest)</span>}</>],
    ["Due", <>{clock(ticket.dueAt)}</>],
    ...(ticket.needsCustomerPermission ? [["Permission", ticket.permission ? <>{ticket.permission.recordedBy}, {clock(ticket.permission.recordedAt)}</> : <span className="text-amber-300">Not yet given</span>] as const] : []),
    ...(mode === "staff" && ticket.assetId ? [["Asset", <Link href={at(`topology?focus=${ticket.assetId}`)}>{ticket.assetName ?? ticket.assetId}</Link>] as const] : []),
    ...(mode === "staff" && ticket.incidentId ? [["Incident", <Link href={at(`incidents/${ticket.incidentId}`)}>{ticket.incidentId}</Link>] as const] : []),
    ...(ticket.source ? [["Came from", <Link href={`/facilities/${ticket.facilityId}/messages?c=${ticket.source.conversationId}&m=${ticket.source.messageId}`}>{ticket.source.label}</Link>] as const] : []),
  ] as Array<readonly [string, ReactNode]>;
  return <section className="ticket-detail" aria-labelledby="ticket-title">
    <header>
      <p className="ticket-kicker"><StatusMark status={ticket.status}/><span>{ticket.label}</span><span className={ticket.severity === 1 ? "sev-1" : ""}>{typeLabel(ticket).replace(" · ", " ")}</span><DueClock ticket={ticket}/></p>
      <h2 id="ticket-title">{ticket.title}</h2>
      <StepTrack ticket={ticket}/>
    </header>
    {ticket.you.canRecordPermission && <PermissionForm ticket={ticket} onDone={changed}/>}
    <div className="ticket-body">
      <div className="ticket-main">
        {ticket.descriptionUnreadable
          ? <i className="text-sm text-slate-500">This description can't be decrypted with the current key.</i>
          : ticket.description ? <Description text={ticket.description}/> : <p className="text-sm text-slate-500">No description.</p>}
        {ticket.you.canWrite && <TicketActions ticket={ticket} onDone={changed}/>}
        {mode === "staff" && !ticket.you.canWrite && <p className="text-xs text-slate-500">Updating tickets needs an operator or engineer seat.</p>}
      </div>
      <aside className="ticket-facts" aria-label="Ticket details">
        <dl>
          <div><dt>Owner</dt><dd>{ticket.you.canWrite && ticket.status !== "CLOSED" && ticket.status !== "CANCELLED"
            ? <OwnerField ticket={ticket} options={options} onDone={changed}/>
            : ticket.owner?.name ?? "No owner"}</dd></div>
          {quietFacts.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}
        </dl>
        {thread && <Link href={thread} className="button secondary"><MessagesSquare size={15} aria-hidden="true"/>Open discussion</Link>}
      </aside>
    </div>
    <details className="ticket-history" open>
      <summary>History<small>{ticket.events.length}</small></summary>
      <ol aria-label="Ticket history">
        {ticket.events.map((event) => <li key={event.id}>
          <p>{eventText(event)}</p>
          {event.note && <p className="whitespace-pre-wrap break-words text-slate-400">{event.note}</p>}
          {event.noteUnreadable && <p className="text-xs italic text-slate-500">This note can't be decrypted with the current key.</p>}
          <p className="text-xs text-slate-500">{event.actorName}{event.actorKind === "GUEST" && " (guest)"}, {clock(event.createdAt)}</p>
        </li>)}
      </ol>
      <p className="text-xs text-slate-500">History can't be edited or deleted.{ticket.provenance === "SIMULATED" && " This is a simulated demo record."}</p>
    </details>
  </section>;
}

/** Who has the ticket. Choosing someone assigns it; one press takes it yourself. */
function OwnerField({ ticket, options, onDone }: { ticket: TicketDetail; options: TicketOptions | null; onDone: (next: TicketDetail) => void }) {
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const people = options?.people ?? [];
  const assign = async (ownerUserId: string | null) => {
    setBusy(true);
    setError("");
    try {
      onDone(await post<TicketDetail>(`/api/tickets/${ticket.id}/assign`, { ownerUserId, note: "" }));
    } catch (cause) {
      setError(describeError(cause));
    } finally {
      setBusy(false);
    }
  };
  return <>
    <select aria-label="Owner" className="select quiet" disabled={busy || !options} value={ticket.owner?.userId ?? ""} onChange={(event) => void assign(event.target.value || null)}>
      <option value="">No owner</option>
      {people.map((person) => <option key={person.id} value={person.id}>{person.id === options?.userId ? `${person.name} (you)` : person.name}</option>)}
      {ticket.owner && !people.some((person) => person.id === ticket.owner!.userId) && <option value={ticket.owner.userId}>{ticket.owner.name}</option>}
    </select>
    {options && !ticket.owner && <button type="button" className="button secondary" disabled={busy} onClick={() => void assign(options.userId)}><UserRound size={15} aria-hidden="true"/>Take it</button>}
    {error && <p role="alert" className="text-sm text-red-300">{error}</p>}
  </>;
}

function PermissionForm({ ticket, onDone }: { ticket: TicketDetail; onDone: (next: TicketDetail) => void }) {
  const [note, setNote] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const guest = ticket.you.as === "GUEST";
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError("");
    try {
      onDone(await post<TicketDetail>(`/api/tickets/${ticket.id}/permission`, { note }));
    } catch (cause) {
      setError(describeError(cause));
    } finally {
      setBusy(false);
    }
  };
  return <form className="permission-card" onSubmit={submit} aria-label="Customer permission">
    <p className="flex items-center gap-2 text-sm font-medium text-amber-200"><ShieldCheck size={15} aria-hidden="true"/>{guest ? "Your permission is needed before work starts" : "Waiting for the customer's permission"}</p>
    <p className="text-xs text-slate-400">{guest
      ? "Giving permission lets the site team open your rack or equipment for this ticket only. It's recorded with your name and the time."
      : "The customer can give it from the ticket thread, or record it here on their behalf and say how it was given."}</p>
    <label className="field mt-0">{guest ? "Anything the team should know (optional)" : "How the customer gave permission"}
      <input className="input mt-1" maxLength={2000} required={!guest} value={note} onChange={(event) => setNote(event.target.value)} placeholder={guest ? "For example: only between 09:00 and 17:00" : "For example: confirmed by phone with Ahmed at 10:05"}/>
    </label>
    {error && <p role="alert" className="text-sm text-red-300">{error}</p>}
    <div><button type="submit" className="button primary" disabled={busy || (!guest && !note.trim())}><CheckCircle2 size={15}/>{guest ? "Give permission" : "Record permission"}</button></div>
  </form>;
}

function TicketActions({ ticket, onDone }: { ticket: TicketDetail; onDone: (next: TicketDetail) => void }) {
  const [note, setNote] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  // The step that was pressed without the note it needs.
  const [wantsNote, setWantsNote] = useState<TicketStatus | null>(null);
  const noteRef = useRef<HTMLTextAreaElement>(null);
  const noteId = useId();
  const act = async (path: string, body: Record<string, unknown>) => {
    setBusy(true);
    setError("");
    try {
      onDone(await post<TicketDetail>(`/api/tickets/${ticket.id}/${path}`, body));
      setNote("");
      setWantsNote(null);
    } catch (cause) {
      setError(cause instanceof ApiError ? cause.message : describeError(cause));
    } finally {
      setBusy(false);
    }
  };
  const finished = ticket.status === "CLOSED" || ticket.status === "CANCELLED";
  const blocked = ticket.needsCustomerPermission && !ticket.permission;
  const nextStep = NEXT_STEP[ticket.status];
  const steps = [...ticket.nextStatuses].sort((a, b) => Number(b === nextStep) - Number(a === nextStep));
  const move = (status: TicketStatus) => {
    // Resolving and cancelling say why. Ask for it here rather than leaving a dead button.
    if ((status === "RESOLVED" || status === "CANCELLED") && !note.trim()) {
      setWantsNote(status);
      noteRef.current?.focus();
      return;
    }
    void act("status", { to: status, note });
  };
  const askForNote = wantsNote !== null && !note.trim();
  return <div className="ticket-actions">
    {!finished && <div>
      <label className="sr-only" htmlFor={`${noteId}-note`}>Note</label>
      <textarea ref={noteRef} id={`${noteId}-note`} className="textarea" rows={2} maxLength={2000} value={note} onChange={(event) => setNote(event.target.value)} placeholder="Add a note: what you did, found or agreed" aria-invalid={askForNote || undefined} aria-describedby={noteId}/>
      <p id={noteId} role="status" className={askForNote ? "mt-1 text-xs text-amber-300" : "sr-only"}>{askForNote
        ? wantsNote === "RESOLVED" ? "Say what fixed it, then press Resolve again." : "Say why it's being cancelled, then press Cancel ticket again."
        : "Saved with whatever you do next. Needed to resolve or cancel."}</p>
    </div>}
    <div className="action-buttons">
      {steps.map((status) => {
        const waiting = status === "IN_PROGRESS" && blocked;
        return <button
          key={status}
          type="button"
          className={`button ${status === nextStep && !waiting ? "primary" : status === "CANCELLED" ? "ghost" : "secondary"}`}
          disabled={busy || waiting}
          title={waiting ? "Record the customer's permission first" : undefined}
          onClick={() => move(status)}
        >{actionLabel(ticket.status, status)}</button>;
      })}
      {!finished && note.trim() && <button type="button" className="button secondary" disabled={busy} onClick={() => void act("notes", { note })}>Add note</button>}
    </div>
    {error && <p role="alert" className="text-sm text-red-300">{error}</p>}
  </div>;
}

/**
 * The ticket at the top of its own discussion thread: status, due time and
 * owner, and for the customer who asked, the permission they can give.
 */
export function TicketBanner({ ticketId, mode, refreshKey }: { ticketId: string; mode: "staff" | "guest"; refreshKey?: unknown }) {
  const [ticket, setTicket] = useState<TicketDetail | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    api<TicketDetail>(`/api/tickets/${ticketId}`).then((next) => { setTicket(next); setError(""); }).catch((cause) => setError(describeError(cause)));
  }, [ticketId, refreshKey]);
  if (error) return <p className="mt-2 text-xs text-slate-500">{error}</p>;
  if (!ticket) return null;
  // Staff who can update the ticket record permission on the ticket page.
  const showPermissionForm = ticket.you.canRecordPermission && (mode === "guest" || !ticket.you.canWrite);
  return <div className="subpanel mt-3">
    <div className="flex flex-wrap items-center gap-2 text-xs text-slate-500">
      <Ticket size={13} aria-hidden="true"/>
      <b className="text-slate-300">{ticket.label}</b>
      <span>{typeLabel(ticket)}</span>
      <Status tone={statusTone(ticket.status)}>{STATUS_LABELS[ticket.status]}</Status>
      <DueBadge ticket={ticket}/>
      <span>· {ticket.owner ? `Owner ${ticket.owner.name}` : "No owner yet"}</span>
      {mode === "staff" && <Link href={`/facilities/${ticket.facilityId}/tickets?t=${ticket.id}`} className="text-link ml-auto">Open ticket <ArrowRight size={13}/></Link>}
    </div>
    {ticket.needsCustomerPermission && (ticket.permission
      ? <p className="text-xs text-slate-500">Customer permission given by {ticket.permission.recordedBy}, {clock(ticket.permission.recordedAt)}.</p>
      : !showPermissionForm && isOpen(ticket.status) && <p className="text-xs text-amber-300">Waiting for the customer's permission before work starts.</p>)}
    {showPermissionForm && <PermissionForm ticket={ticket} onDone={setTicket}/>}
  </div>;
}

/**
 * Turns one message into a ticket: the draft comes from the server, which
 * checks the message can be read, and the person confirms it.
 */
export function TicketFromMessage({ facility, messageId, onCreated, onClose }: {
  facility: Pick<Facility, "id" | "name">;
  messageId: string;
  onCreated: (created: { id: string; number: number }) => void;
  onClose: () => void;
}) {
  const { options, error: optionsError } = useTicketOptions(facility.id);
  const [draft, setDraft] = useState<TicketDraft | null>(null);
  const [error, setError] = useState("");
  const panel = useRef<HTMLElement>(null);
  useEffect(() => {
    api<TicketDraft>(`/api/tickets/facilities/${facility.id}/draft?message=${encodeURIComponent(messageId)}`).then(setDraft).catch((cause) => setError(describeError(cause)));
  }, [facility.id, messageId]);
  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape") close.current(); };
    addEventListener("keydown", onKey);
    panel.current?.focus();
    return () => removeEventListener("keydown", onKey);
  }, []);
  const problem = error || optionsError;
  return <div className="fixed inset-0 z-50 flex justify-end bg-black/50" onClick={(event) => { if (event.target === event.currentTarget) onClose(); }}>
    <aside ref={panel} tabIndex={-1} role="dialog" aria-modal="true" aria-labelledby="ticket-from-message-title" className="panel h-full w-full max-w-xl overflow-y-auto rounded-none p-5 outline-none">
      <div className="flex items-center justify-between gap-3">
        <h2 id="ticket-from-message-title" className="text-lg font-semibold">Create a ticket from this message</h2>
        <button type="button" className="button secondary min-h-0 px-2.5 py-1.5 text-xs" onClick={onClose}>Close</button>
      </div>
      {problem && <p role="alert" className="mt-3 text-sm text-red-300">{problem}</p>}
      {!problem && (!draft || !options) && <p className="mt-3 text-sm text-slate-500">Reading the message…</p>}
      {draft?.existingTicket && <div className="callout mt-3">
        <p className="text-sm text-slate-300">This message already has a ticket, so a second one isn't needed.</p>
        <Link href={`/facilities/${facility.id}/tickets?t=${draft.existingTicket.id}`}>Open TKT-{String(draft.existingTicket.number).padStart(4, "0")} <ArrowRight size={13}/></Link>
      </div>}
      {draft && options && !draft.existingTicket && <TicketForm facility={facility} options={options} draft={draft} onCreated={onCreated} onCancel={onClose}/>}
    </aside>
  </div>;
}
