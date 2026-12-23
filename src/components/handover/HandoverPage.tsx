import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type MouseEvent, type ReactNode } from "react";
import { AlertTriangle, ArrowRight, CheckCircle2, ClipboardList, Link2, MessageSquareText, Plus, Send } from "lucide-react";
import { api, describeError, navigate, post } from "@/components/cockpit/api";
import { Shell } from "@/components/cockpit/Shell";
import type { Facility, SessionData } from "@/components/cockpit/types";
import { PageHead, Segmented, Status, mono } from "@/components/cockpit/ui";
import { handoverHeadline, type ActionPriority, type HandoverContents } from "@/lib/handover/handover";
import type { ChatMessage } from "@/lib/handover/chat";
import { TESTER_MODE } from "@/lib/testerMode";

type Person = { id: string; name: string; role: string };
type Action = {
  id: string; title: string; detail: string; status: "OPEN" | "DONE" | "CANCELLED"; priority: ActionPriority;
  owner_user_id: string | null; owner_name: string | null; incident_id: string | null; recommendation_id: string | null;
  asset_id: string | null; created_by_name: string | null; provenance: "SIMULATED" | "CURATED";
  created_at: string; updated_at: string; last_note: string | null; last_actor_name: string | null;
};
type HistoryEntry = {
  id: string; kind: "CREATED" | "NOTE" | "REASSIGNED" | "STATUS"; note: string; from_status: string | null; to_status: string | null;
  created_at: string; actor_name: string | null; from_owner_name: string | null; to_owner_name: string | null;
};
type Handover = {
  id: string; shift_label: string; summary: string; author_user_id: string; author_name: string | null;
  incoming_user_id: string | null; incoming_name: string | null; contents: HandoverContents; provenance: "SIMULATED" | "CURATED";
  issued_at: string; acknowledged_by_name: string | null; acknowledged_at: string | null; acknowledgement_note: string;
};
type HandoverPayload = {
  current: HandoverContents; handovers: Handover[]; people: Person[]; canWrite: boolean; userId: string; awaitingYou: Handover | null;
};

const WRITE_HINT = "Updating handover records needs an operator or engineer seat. Take one from the account menu.";

const clock = (iso: string) => new Date(iso).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
function ago(iso: string) {
  const minutes = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 60_000));
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  return hours < 48 ? `${hours} h ago` : `${Math.round(hours / 24)} days ago`;
}
/** Day shift by local clock, so the label is usually right without typing. */
const defaultShiftLabel = () => { const hour = new Date().getHours(); return hour >= 7 && hour < 19 ? "Day" : "Night"; };

/** Opens an in-app link without a full page load. */
function followLink(event: MouseEvent<HTMLAnchorElement>, href: string) {
  try {
    const url = new URL(href, location.origin);
    if (url.origin !== location.origin) return;
    event.preventDefault();
    navigate(url.pathname + url.search);
  } catch {
    // Leave anything unparseable to the browser.
  }
}

function InAppLink({ href, children, className = "text-link" }: { href: string; children: ReactNode; className?: string }) {
  return <a href={href} className={className} onClick={(event) => followLink(event, href)}>{children}</a>;
}

/** Open actions, the next handover and the record of past ones, for one facility. */
export function HandoverPage({ data, facility }: { data: SessionData; facility: Facility }) {
  const [payload, setPayload] = useState<HandoverPayload | null>(null);
  const [actions, setActions] = useState<Action[]>([]);
  const [error, setError] = useState("");
  // The router follows the path only, so follow ?action= links on this page here.
  const [search, setSearch] = useState(location.search);
  useEffect(() => {
    const onChange = () => setSearch(location.search);
    addEventListener("popstate", onChange);
    return () => removeEventListener("popstate", onChange);
  }, []);
  const params = new URLSearchParams(search);
  const focusAction = params.get("action");
  const prefillIncident = params.get("incident");

  const load = useCallback(async () => {
    try {
      const [next, open] = await Promise.all([
        api<HandoverPayload>(`/api/facilities/${facility.id}/handover`),
        api<Action[]>(`/api/facilities/${facility.id}/actions`),
      ]);
      setPayload(next);
      setActions(open);
      setError("");
    } catch (cause) {
      setError(describeError(cause));
    }
  }, [facility.id]);
  useEffect(() => { void load(); }, [load]);

  return <Shell data={data} facility={facility}>
    <div className="handover-page">
    <PageHead
      compact
      eyebrow="Open actions and shift change"
      title="Shift handover"
      detail="What the next shift inherits: open actions, open incidents and anything nobody owns. Your site's own handover procedure still applies; Wattr keeps the record and never changes equipment."
    />
    {error && <section className="panel mb-4 p-4 text-sm text-red-300" role="alert">{error}</section>}
    {!payload && !error && <section className="panel p-6 text-sm text-slate-500">Loading the handover…</section>}
    {payload && <>
      {payload.awaitingYou && <AwaitingHandover facility={facility} handover={payload.awaitingYou} canWrite={payload.canWrite} onDone={load}/>}
      <div className="handover-columns">
        <OpenActions
          facility={facility} actions={actions} payload={payload} focusAction={focusAction}
          prefillIncident={prefillIncident} onChanged={load}
        />
        <NextHandover facility={facility} payload={payload} onIssued={load}/>
      </div>
      <PastHandovers handovers={payload.handovers} userId={payload.userId}/>
      {!TESTER_MODE && <details className="page-section">
        <summary>Use it from Teams or Slack</summary>
        <ChatBotPanel facility={facility} refreshKey={payload}/>
      </details>}
    </>}
    </div>
  </Shell>;
}

function AwaitingHandover({ facility, handover, canWrite, onDone }: { facility: Facility; handover: Handover; canWrite: boolean; onDone: () => Promise<void> }) {
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const acknowledge = async () => {
    setBusy(true);
    setError("");
    try {
      await post(`/api/facilities/${facility.id}/handovers/${handover.id}/acknowledge`, { note });
      await onDone();
    } catch (cause) {
      setError(describeError(cause));
    } finally {
      setBusy(false);
    }
  };
  return <section className="callout mb-4 border-amber-400/60" aria-labelledby="awaiting-handover-title">
    <div className="flex flex-wrap items-center gap-2">
      <AlertTriangle size={16} className="text-amber-300" aria-hidden="true"/>
      <h2 id="awaiting-handover-title" className="font-semibold">
        {handover.shift_label} handover from {handover.author_name ?? "the outgoing engineer"} is waiting for you
      </h2>
      {handover.provenance === "SIMULATED" && <Status tone="warn">Demo record</Status>}
    </div>
    <p className="text-sm text-slate-400">Issued {clock(handover.issued_at)} ({ago(handover.issued_at)}). {handoverHeadline(handover.contents)}.</p>
    {handover.summary && <blockquote className="border-l-2 border-slate-700 pl-3 text-sm text-slate-300">{handover.summary}</blockquote>}
    {handover.contents.gaps.length > 0 && <ul className="space-y-1 text-sm">
      {handover.contents.gaps.map((gap) => <li key={gap.code + gap.cite.id}><InAppLink href={gap.cite.path} className="text-amber-200 hover:underline">{gap.text}</InAppLink></li>)}
    </ul>}
    <label className="field mt-1">Note for the record (optional)
      <textarea className="textarea mt-1 w-full" rows={2} maxLength={1000} value={note} onChange={(event) => setNote(event.target.value)} placeholder="For example: taking CDU-03; Row 14 walk at 09:00"/>
    </label>
    <div className="flex flex-wrap items-center gap-3">
      <button type="button" className="button primary" disabled={!canWrite || busy} onClick={acknowledge}>
        <CheckCircle2 size={15}/>{busy ? "Acknowledging…" : "Acknowledge handover"}
      </button>
      {!canWrite && <span className="text-xs text-slate-500">{WRITE_HINT}</span>}
    </div>
    {error && <p role="alert" className="text-sm text-red-300">{error}</p>}
  </section>;
}

function OpenActions({ facility, actions, payload, focusAction, prefillIncident, onChanged }: {
  facility: Facility; actions: Action[]; payload: HandoverPayload; focusAction: string | null;
  prefillIncident: string | null; onChanged: () => Promise<void>;
}) {
  const [creating, setCreating] = useState(Boolean(prefillIncident));
  const lines = useMemo(() => new Map(payload.current.actions.map((line) => [line.id, line])), [payload.current.actions]);
  return <section className="panel overflow-hidden" aria-labelledby="open-actions-title">
    <div className="flex flex-wrap items-start justify-between gap-3 border-b border-slate-800 p-5">
      <div>
        <div className="flex items-center gap-2"><ClipboardList size={16} className="text-slate-500" aria-hidden="true"/><h2 id="open-actions-title" className="font-semibold">Open actions</h2><Status tone={actions.length ? "warn" : "good"}>{actions.length} open</Status></div>
        
      </div>
      {payload.canWrite && !creating && <button type="button" className="button secondary" onClick={() => setCreating(true)}><Plus size={15}/>New action</button>}
    </div>
    {creating && <NewActionForm facility={facility} payload={payload} prefillIncident={prefillIncident} onCancel={() => setCreating(false)} onCreated={async () => { setCreating(false); await onChanged(); }}/>}
    {actions.map((action) => <ActionItem
      key={action.id} facility={facility} action={action} payload={payload}
      updatedThisShift={lines.get(action.id)?.updatedThisShift ?? true}
      initiallyOpen={action.id === focusAction} onChanged={onChanged}
    />)}
    {!actions.length && <p className="p-6 text-sm text-slate-500">No open actions. Add one when something needs to carry over to the next shift.</p>}
    {!payload.canWrite && <p className="border-t border-slate-800 p-4 text-xs text-slate-500">{WRITE_HINT}</p>}
  </section>;
}

function NewActionForm({ facility, payload, prefillIncident, onCancel, onCreated }: {
  facility: Facility; payload: HandoverPayload; prefillIncident: string | null; onCancel: () => void; onCreated: () => Promise<void>;
}) {
  const [title, setTitle] = useState("");
  const [detail, setDetail] = useState("");
  const [priority, setPriority] = useState<ActionPriority>("ROUTINE");
  const [owner, setOwner] = useState(payload.userId);
  const [incidentId, setIncidentId] = useState(prefillIncident ?? "");
  const [assetId, setAssetId] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError("");
    try {
      await post(`/api/facilities/${facility.id}/actions`, {
        title, detail, priority, ownerUserId: owner || null, incidentId: incidentId || null, assetId: assetId.trim() || null,
      });
      await onCreated();
    } catch (cause) {
      setError(describeError(cause));
    } finally {
      setBusy(false);
    }
  };
  return <form className="border-b border-slate-800 p-5" onSubmit={submit} aria-label="New action">
    <label className="field mt-0">What needs doing
      <input className="input mt-1" required maxLength={160} value={title} onChange={(event) => setTitle(event.target.value)} placeholder="For example: confirm CDU-03 pump logs reached the vendor"/>
    </label>
    <label className="field">Detail the next engineer needs
      <textarea className="textarea mt-1 w-full" rows={2} maxLength={2000} value={detail} onChange={(event) => setDetail(event.target.value)}/>
    </label>
    <div className="mt-4 flex flex-wrap items-end gap-4">
      <div><span className="label mb-1 block">Priority</span><Segmented label="Priority" value={priority} onChange={setPriority} options={[{ value: "ROUTINE", label: "Routine" }, { value: "URGENT", label: "Urgent" }]}/></div>
      <label className="field mt-0 min-w-[180px] flex-1">Owner
        <select className="select mt-1" value={owner} onChange={(event) => setOwner(event.target.value)}>
          <option value="">No owner yet</option>
          {payload.people.map((person) => <option key={person.id} value={person.id}>{person.id === payload.userId ? `${person.name} (you)` : person.name}</option>)}
        </select>
      </label>
      <label className="field mt-0 min-w-[180px] flex-1">Incident
        <select className="select mt-1" value={incidentId} onChange={(event) => setIncidentId(event.target.value)}>
          <option value="">None</option>
          {payload.current.incidents.map((incident) => <option key={incident.id} value={incident.id}>{incident.id} · {incident.title}</option>)}
        </select>
      </label>
      <label className="field mt-0 w-[150px]">Asset id (optional)
        <input className={`input mt-1 ${mono}`} maxLength={64} value={assetId} onChange={(event) => setAssetId(event.target.value.toLowerCase())} placeholder="cdu-03"/>
      </label>
    </div>
    {error && <p role="alert" className="mt-3 text-sm text-red-300">{error}</p>}
    <div className="mt-4 flex gap-2">
      <button type="submit" className="button primary" disabled={busy || !title.trim()}>{busy ? "Adding…" : "Add action"}</button>
      <button type="button" className="button secondary" onClick={onCancel}>Cancel</button>
    </div>
  </form>;
}

type UpdateMode = "NOTE" | "REASSIGNED" | "DONE" | "CANCELLED";

function ActionItem({ facility, action, payload, updatedThisShift, initiallyOpen, onChanged }: {
  facility: Facility; action: Action; payload: HandoverPayload; updatedThisShift: boolean; initiallyOpen: boolean; onChanged: () => Promise<void>;
}) {
  const [open, setOpen] = useState(initiallyOpen);
  const [history, setHistory] = useState<HistoryEntry[] | null>(null);
  const [mode, setMode] = useState<UpdateMode>("NOTE");
  const [note, setNote] = useState("");
  const [owner, setOwner] = useState(action.owner_user_id ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    if (!open || history) return;
    api<{ history: HistoryEntry[] }>(`/api/facilities/${facility.id}/actions/${action.id}`)
      .then((response) => setHistory(response.history))
      .catch((cause) => setError(describeError(cause)));
  }, [open, history, facility.id, action.id]);
  useEffect(() => {
    if (!initiallyOpen) return;
    setOpen(true);
    document.getElementById(`action-${action.id}`)?.scrollIntoView({ block: "center" });
  }, [initiallyOpen, action.id]);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError("");
    try {
      const body = mode === "NOTE" ? { kind: "NOTE", note }
        : mode === "REASSIGNED" ? { kind: "REASSIGNED", note, ownerUserId: owner || null }
          : { kind: "STATUS", status: mode, note };
      const response = await post<{ history: HistoryEntry[] }>(`/api/facilities/${facility.id}/actions/${action.id}/updates`, body);
      setHistory(response.history);
      setNote("");
      await onChanged();
    } catch (cause) {
      setError(describeError(cause));
    } finally {
      setBusy(false);
    }
  };

  const at = (path: string) => `/facilities/${facility.id}/${path}`;
  return <details id={`action-${action.id}`} className="disclosure border-x-0 border-t-0" open={open} onToggle={(event) => setOpen(event.currentTarget.open)}>
    <summary>
      <span className="min-w-0">
        <span className="flex flex-wrap items-center gap-2">
          {action.priority === "URGENT" && <Status tone="bad">Urgent</Status>}
          <b className="text-slate-200">{action.title}</b>
        </span>
        <small className="mt-1 block text-slate-500">
          {action.owner_name ? `Owner ${action.owner_user_id === payload.userId ? "you" : action.owner_name}` : <span className="text-amber-300">No owner</span>}
          {" · "}updated {ago(action.updated_at)}
          {!updatedThisShift && action.owner_user_id && <span className="text-amber-300"> · no update this shift</span>}
        </small>
      </span>
    </summary>
    <div className="disclosure-content">
      {action.detail && <p className="text-slate-300">{action.detail}</p>}
      <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1">
        {action.incident_id && <InAppLink href={at(`incidents/${action.incident_id}`)}>Incident {action.incident_id} <ArrowRight size={13}/></InAppLink>}
        {action.recommendation_id && <InAppLink href={at(`recommendations/${action.recommendation_id}`)}>Recommendation {action.recommendation_id} <ArrowRight size={13}/></InAppLink>}
        {action.asset_id && <InAppLink href={at(`intelligence?view=telemetry&assetId=${encodeURIComponent(action.asset_id)}`)}>Asset {action.asset_id} <ArrowRight size={13}/></InAppLink>}
        <InAppLink href={at(`messages?record=${encodeURIComponent(`ACTION:${action.id}`)}`)}>Discuss <ArrowRight size={13}/></InAppLink>
      </div>
      <div className="subpanel mt-3">
        <span className="eyebrow">History</span>
        {!history && <p className="text-xs text-slate-500">Loading…</p>}
        <ol className="space-y-2">
          {history?.map((entry) => <li key={entry.id} className="text-xs">
            <span className="text-slate-500">{clock(entry.created_at)} · {entry.actor_name ?? "Unknown"} · </span>
            <span className="text-slate-300">{describeHistory(entry)}</span>
            {entry.note && entry.kind !== "CREATED" && <span className="block text-slate-400">{entry.note}</span>}
          </li>)}
        </ol>
      </div>
      {payload.canWrite && <form className="subpanel mt-3" onSubmit={submit} aria-label={`Update ${action.title}`}>
        <Segmented label="Update" value={mode} onChange={setMode} options={[
          { value: "NOTE", label: "Add note" }, { value: "REASSIGNED", label: "Reassign" },
          { value: "DONE", label: "Mark done" }, { value: "CANCELLED", label: "Cancel action" },
        ]}/>
        {mode === "REASSIGNED" && <label className="field mt-2">New owner
          <select className="select mt-1" value={owner} onChange={(event) => setOwner(event.target.value)}>
            <option value="">No owner</option>
            {payload.people.map((person) => <option key={person.id} value={person.id}>{person.id === payload.userId ? `${person.name} (you)` : person.name}</option>)}
          </select>
        </label>}
        <label className="field mt-2">{mode === "DONE" ? "How it was resolved (required)" : mode === "CANCELLED" ? "Why it is no longer needed (required)" : mode === "NOTE" ? "Note" : "Note (optional)"}
          <textarea className="textarea mt-1 w-full" rows={2} maxLength={2000} value={note} onChange={(event) => setNote(event.target.value)}/>
        </label>
        {error && <p role="alert" className="text-sm text-red-300">{error}</p>}
        <div><button type="submit" className="button secondary" disabled={busy || (mode !== "REASSIGNED" && !note.trim())}>{busy ? "Saving…" : "Save update"}</button></div>
      </form>}
      {!payload.canWrite && error && <p role="alert" className="mt-2 text-sm text-red-300">{error}</p>}
    </div>
  </details>;
}

function describeHistory(entry: HistoryEntry) {
  if (entry.kind === "CREATED") return `Created${entry.to_owner_name ? ` for ${entry.to_owner_name}` : " with no owner"}`;
  if (entry.kind === "NOTE") return "Note";
  if (entry.kind === "REASSIGNED") return `Reassigned from ${entry.from_owner_name ?? "no owner"} to ${entry.to_owner_name ?? "no owner"}`;
  return entry.to_status === "OPEN" ? "Reopened" : entry.to_status === "DONE" ? "Marked done" : "Cancelled";
}

/** Gaps come worst first, so the first few are the ones to act on. */
const FIRST_GAPS = 4;

function GapLine({ gap }: { gap: HandoverPayload["current"]["gaps"][number] }) {
  return <li className="flex gap-2">
    <AlertTriangle size={14} className="mt-1 shrink-0 text-amber-300" aria-hidden="true"/>
    <InAppLink href={gap.cite.path} className="hover:underline">{gap.text}</InAppLink>
  </li>;
}

function NextHandover({ facility, payload, onIssued }: { facility: Facility; payload: HandoverPayload; onIssued: () => Promise<void> }) {
  const { current } = payload;
  const [shiftLabel, setShiftLabel] = useState(defaultShiftLabel);
  const [incoming, setIncoming] = useState("");
  const [summary, setSummary] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [issued, setIssued] = useState("");
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError("");
    setIssued("");
    try {
      await post(`/api/facilities/${facility.id}/handovers`, { shiftLabel, summary, incomingUserId: incoming || null });
      setSummary("");
      setIssued("Handover issued. It is frozen as it stands and waits for the incoming engineer to acknowledge it.");
      await onIssued();
    } catch (cause) {
      setError(describeError(cause));
    } finally {
      setBusy(false);
    }
  };
  const others = payload.people.filter((person) => person.id !== payload.userId);
  return <section className="panel overflow-hidden" aria-labelledby="next-handover-title">
    <div className="border-b border-slate-800 p-5">
      <div className="flex items-center gap-2"><Send size={16} className="text-slate-500" aria-hidden="true"/><h2 id="next-handover-title" className="font-semibold">Next handover</h2></div>
      <p className="mt-2 text-xs text-slate-500">{handoverHeadline(current)}. {current.since ? `Changes counted since the last handover, ${clock(current.since)}.` : "No handover has been issued yet."}</p>
    </div>
    <div className="p-5">
      <span className="eyebrow">Gaps to resolve before you hand over</span>
      {current.gaps.length ? <>
        <ul className="mt-2 space-y-2 text-sm">{current.gaps.slice(0, FIRST_GAPS).map((gap) => <GapLine key={gap.code + gap.cite.id} gap={gap}/>)}</ul>
        {current.gaps.length > FIRST_GAPS && <details className="mt-3 text-sm">
          <summary className="cursor-pointer text-slate-400">{current.gaps.length - FIRST_GAPS} more</summary>
          <ul className="mt-2 space-y-2">{current.gaps.slice(FIRST_GAPS).map((gap) => <GapLine key={gap.code + gap.cite.id} gap={gap}/>)}</ul>
        </details>}
      </> : <p className="mt-2 text-sm text-slate-400">None. Every open item has an owner and an update this shift.</p>}

      {current.tickets && <div className="subpanel mt-4">
        <span className="eyebrow">Open tickets, soonest due first</span>
        {current.tickets.map((ticket) => <p key={ticket.id} className="text-sm">
          <InAppLink href={ticket.cite.path}>{ticket.label} · {ticket.title}</InAppLink>
          <span className={`block text-xs ${ticket.overdue ? "text-red-300" : ticket.dueThisShift ? "text-amber-300" : "text-slate-500"}`}>
            {ticket.ownerName ?? "No owner"} · due {clock(ticket.dueAt)}{ticket.overdue ? " · overdue" : ticket.dueThisShift ? " · due this shift" : ""}
          </span>
        </p>)}
        {!current.tickets.length && <p className="text-sm text-slate-400">No open tickets.</p>}
      </div>}

      <div className="subpanel mt-4">
        <span className="eyebrow">Open incidents</span>
        {current.incidents.map((incident) => <p key={incident.id} className="text-sm">
          <InAppLink href={incident.cite.path}>{incident.severity} · {incident.title}</InAppLink>
          <span className="block text-xs text-slate-500">{incident.followUpActionIds.length ? `${incident.followUpActionIds.length} follow-up action${incident.followUpActionIds.length === 1 ? "" : "s"}` : "No follow-up action"}</span>
        </p>)}
        {!current.incidents.length && <p className="text-sm text-slate-400">No open incidents.</p>}
      </div>

      <div className="subpanel mt-4">
        <span className="eyebrow">Recommendation decisions this shift</span>
        {current.decisions.map((decision) => <p key={decision.id} className="text-sm">
          <InAppLink href={decision.cite.path}>{decision.recommendationId}: {decision.decision.replace(/_/g, " ").toLowerCase()}</InAppLink>
          <span className="block text-xs text-slate-500">{decision.actorName ?? "Unknown"} · {clock(decision.createdAt)}</span>
        </p>)}
        {!current.decisions.length && <p className="text-sm text-slate-400">None recorded.</p>}
      </div>

      {payload.canWrite ? <form className="subpanel mt-4" onSubmit={submit} aria-label="Issue handover">
        <div className="flex flex-wrap gap-3">
          <label className="field mt-0 w-[130px]">Shift
            <input className="input mt-1" required maxLength={40} value={shiftLabel} onChange={(event) => setShiftLabel(event.target.value)}/>
          </label>
          <label className="field mt-0 min-w-[180px] flex-1">Incoming engineer
            <select className="select mt-1" value={incoming} onChange={(event) => setIncoming(event.target.value)}>
              <option value="">Whoever takes the next shift</option>
              {others.map((person) => <option key={person.id} value={person.id}>{person.name}</option>)}
            </select>
          </label>
        </div>
        <label className="field mt-2">Summary in your words
          <textarea className="textarea mt-1 w-full" rows={3} maxLength={2000} value={summary} onChange={(event) => setSummary(event.target.value)} placeholder="What the next shift should watch first"/>
        </label>
        {error && <p role="alert" className="text-sm text-red-300">{error}</p>}
        {issued && <p role="status" className="text-sm text-emerald-300">{issued}</p>}
        <div className="flex flex-wrap items-center gap-3">
          <button type="submit" className="button primary" disabled={busy || !shiftLabel.trim()}><Send size={15}/>{busy ? "Issuing…" : "Issue handover"}</button>
          {current.gaps.length > 0 && <span className="text-xs text-amber-300">You can issue with gaps; they are recorded in the handover.</span>}
        </div>
      </form> : <p className="mt-4 text-xs text-slate-500">{WRITE_HINT}</p>}
    </div>
  </section>;
}

function PastHandovers({ handovers, userId }: { handovers: Handover[]; userId: string }) {
  return <section className="panel mt-4 overflow-hidden" aria-labelledby="past-handovers-title">
    <div className="border-b border-slate-800 p-5">
      <h2 id="past-handovers-title" className="font-semibold">Recent handovers</h2>
      <p className="mt-2 text-xs text-slate-500">Each handover is kept exactly as issued. Only its acknowledgement is added later.</p>
    </div>
    {handovers.map((handover) => <details key={handover.id} className="disclosure border-x-0 border-t-0">
      <summary>
        <span><b className="text-slate-200">{handover.shift_label} · {handover.author_user_id === userId ? "you" : handover.author_name}</b>
          <small className="mt-1 block text-slate-500">Issued {clock(handover.issued_at)} · {handoverHeadline(handover.contents)}{handover.provenance === "SIMULATED" ? " · demo record" : ""}</small></span>
        {handover.acknowledged_at ? <Status>Acknowledged</Status> : <Status tone="warn">Awaiting acknowledgement</Status>}
      </summary>
      <div className="disclosure-content">
        {handover.summary && <p className="text-slate-300">{handover.summary}</p>}
        <p className="mt-2 text-xs text-slate-500">{handover.acknowledged_at
          ? `Acknowledged by ${handover.acknowledged_by_name ?? "unknown"} at ${clock(handover.acknowledged_at)}.${handover.acknowledgement_note ? ` "${handover.acknowledgement_note}"` : ""}`
          : handover.incoming_name ? `Addressed to ${handover.incoming_name}.` : "Addressed to whoever takes the next shift."}</p>
        <div className="subpanel mt-3"><span className="eyebrow">Handed over</span>
          {handover.contents.actions.map((line) => <p key={line.id} className="text-xs"><InAppLink href={line.cite.path}>{line.priority === "URGENT" ? "Urgent · " : ""}{line.title}</InAppLink> <span className="text-slate-500">— {line.owner ?? "no owner"}</span></p>)}
          {handover.contents.tickets?.map((line) => <p key={line.id} className="text-xs"><InAppLink href={line.cite.path}>{line.label} · {line.title}</InAppLink> <span className="text-slate-500">— {line.ownerName ?? "no owner"}</span></p>)}
          {handover.contents.gaps.map((gap) => <p key={gap.code + gap.cite.id} className="text-xs text-amber-300">{gap.text}</p>)}
          {!handover.contents.actions.length && !handover.contents.gaps.length && <p className="text-xs text-slate-500">Nothing open at the time.</p>}
        </div>
      </div>
    </details>)}
    {!handovers.length && <p className="p-6 text-sm text-slate-500">No handovers yet.</p>}
  </section>;
}

type Platform = "TEAMS" | "SLACK";
type PreviewResponse = { message: ChatMessage; slack: unknown; teams: unknown; plain: string };
type ChatStatus = { slackConfigured: boolean; teamsConfigured: boolean; endpoints: { slack: string; teams: string }; linkedAccounts: Array<{ platform: Platform; linkedAt: string }> };

/**
 * Shows what the Teams or Slack bot replies, from the same commands, as you.
 * The last command is asked again whenever the page's records change, so the
 * reply never shows a handover state the page has moved past.
 */
function ChatBotPanel({ facility, refreshKey }: { facility: Facility; refreshKey: unknown }) {
  const [platform, setPlatform] = useState<Platform>("TEAMS");
  const [command, setCommand] = useState(`handover ${facility.id}`);
  const [asked, setAsked] = useState("");
  const [reply, setReply] = useState<PreviewResponse | null>(null);
  const [status, setStatus] = useState<ChatStatus | null>(null);
  const [linkCode, setLinkCode] = useState<{ code: string; expiresAt: string } | null>(null);
  const [error, setError] = useState("");
  const lastAsked = useRef(`handover ${facility.id}`);
  const send = useCallback(async (text: string) => {
    setError("");
    setAsked(text);
    lastAsked.current = text;
    try {
      setReply(await post<PreviewResponse>("/api/integrations/chat/preview", { text }));
    } catch (cause) {
      setError(describeError(cause));
    }
  }, []);
  useEffect(() => {
    void send(lastAsked.current);
  }, [refreshKey, send]);
  useEffect(() => {
    api<ChatStatus>("/api/integrations/chat/status").then(setStatus).catch(() => {});
  }, [facility.id]);
  const getCode = async () => {
    try {
      setLinkCode(await post<{ code: string; expiresAt: string }>("/api/integrations/chat/link-codes", {}));
    } catch (cause) {
      setError(describeError(cause));
    }
  };
  const prefix = platform === "TEAMS" ? "@Wattr" : "/wattr";
  const configured = platform === "TEAMS" ? status?.teamsConfigured : status?.slackConfigured;
  return <section className="panel mt-4 overflow-hidden" aria-labelledby="chat-bot-title">
    <div className="flex flex-wrap items-start justify-between gap-3 border-b border-slate-800 p-5">
      <div>
        <div className="flex items-center gap-2"><MessageSquareText size={16} className="text-slate-500" aria-hidden="true"/><h2 id="chat-bot-title" className="font-semibold">Teams and Slack</h2></div>
        <p className="mt-2 max-w-2xl text-xs text-slate-500">Ask from the chat your team already uses. The bot only reads: it answers with your own access and links back here to update or acknowledge. This preview runs the same commands as you.</p>
      </div>
      <Segmented label="Chat platform" value={platform} onChange={setPlatform} options={[{ value: "TEAMS", label: "Microsoft Teams" }, { value: "SLACK", label: "Slack" }]}/>
    </div>
    <div className="grid gap-0 lg:grid-cols-[minmax(0,1.2fr)_minmax(280px,.8fr)]">
      <div className="p-5">
        <form className="flex flex-wrap gap-2" onSubmit={(event) => { event.preventDefault(); void send(command); }} aria-label="Send a bot command">
          <label className="sr-only" htmlFor="chat-command">Command</label>
          <span className={`self-center text-sm text-slate-500 ${mono}`}>{prefix}</span>
          <input id="chat-command" className={`input min-w-[200px] flex-1 ${mono}`} maxLength={200} value={command} onChange={(event) => setCommand(event.target.value)}/>
          <button type="submit" className="button primary"><Send size={15}/>Send</button>
        </form>
        <div className="mt-2 flex flex-wrap gap-2">
          {["handover", "actions", "tickets", "mine", "help"].map((example) => <button key={example} type="button" className="button secondary min-h-0 px-2.5 py-1 text-xs" onClick={() => { const text = example === "handover" || example === "actions" || example === "tickets" ? `${example} ${facility.id}` : example; setCommand(text); void send(text); }}>{example}</button>)}
        </div>
        {error && <p role="alert" className="mt-3 text-sm text-red-300">{error}</p>}
        {reply && <div className="mt-4 space-y-3" aria-live="polite">
          <p className="text-right"><span className={`inline-block rounded-md bg-cyan-400/10 px-3 py-1.5 text-sm text-cyan-100 ${mono}`}>{prefix} {asked}</span></p>
          <ChatReply message={reply.message} platform={platform}/>
          <details className="disclosure engineering">
            <summary>Payload sent to {platform === "TEAMS" ? "Teams (Adaptive Card 1.4)" : "Slack (Block Kit, ephemeral)"}</summary>
            <pre className="disclosure-content max-h-72 overflow-auto text-xs">{JSON.stringify(platform === "TEAMS" ? reply.teams : reply.slack, null, 2)}</pre>
          </details>
        </div>}
      </div>
      <div className="border-t border-slate-800 p-5 lg:border-l lg:border-t-0">
        <span className="eyebrow">Link a chat account</span>
        <p className="copy text-sm">The bot answers a chat account only after its owner links it to Wattr with a one-time code.</p>
        <button type="button" className="button secondary mt-3" onClick={getCode}><Link2 size={15}/>Get a link code</button>
        {linkCode && <p className="mt-3 text-sm text-slate-300">Send <code className={`rounded bg-black/30 px-1.5 py-0.5 ${mono}`}>{prefix} link {linkCode.code}</code> within ten minutes. It works once.</p>}
        {status && <ul className="mt-4 space-y-1 text-xs text-slate-500">
          <li>{platform === "TEAMS" ? "Teams" : "Slack"} {configured ? "is configured for this environment." : `is not configured here yet. Set ${platform === "TEAMS" ? "TEAMS_OUTGOING_WEBHOOK_SECRET" : "SLACK_SIGNING_SECRET"} and point the app at ${platform === "TEAMS" ? status.endpoints.teams : status.endpoints.slack}.`}</li>
          <li>{status.linkedAccounts.length ? `Linked: ${status.linkedAccounts.map((account) => account.platform === "TEAMS" ? "Teams" : "Slack").join(", ")}.` : "No chat account linked to you yet."}</li>
        </ul>}
      </div>
    </div>
  </section>;
}

/** A platform-neutral rendering of the bot's reply. */
function ChatReply({ message, platform }: { message: ChatMessage; platform: Platform }) {
  return <article className="rounded-md border border-slate-700/70 bg-black/10 p-4" aria-label="Bot reply">
    <p className="text-xs text-slate-500">Wattr · {platform === "TEAMS" ? "Microsoft Teams" : "Slack, visible only to you"}</p>
    <h3 className="mt-1 font-semibold text-slate-100">{message.title}</h3>
    {message.subtitle && <p className="text-xs text-slate-400">{message.subtitle}</p>}
    {message.sections.map((section, index) => {
      const lines = section.lines.length ? section.lines : section.empty ? [{ text: section.empty, tone: "muted" as const }] : [];
      if (!lines.length) return null;
      return <div key={index} className="mt-3">
        {section.heading && <p className="text-sm font-medium text-slate-200">{section.heading}</p>}
        <ul className="mt-1 space-y-1 text-sm">
          {lines.map((line, lineIndex) => <li key={lineIndex} className={line.tone === "warn" ? "text-amber-200" : line.tone === "muted" ? "text-slate-500" : "text-slate-300"}>
            {"href" in line && line.href ? <a href={line.href} className="hover:underline" onClick={(event) => followLink(event, line.href!)}>{line.text}</a> : line.text}
          </li>)}
        </ul>
      </div>;
    })}
    {message.buttons.length > 0 && <div className="mt-3 flex flex-wrap gap-2">{message.buttons.map((button) => <a key={button.href} href={button.href} className="button secondary" onClick={(event) => followLink(event, button.href)}>{button.label}</a>)}</div>}
    <p className="mt-3 text-xs text-slate-500">{message.footer}</p>
  </article>;
}
