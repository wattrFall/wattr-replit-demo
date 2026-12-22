import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent, type ReactNode } from "react";
import { ArrowRight, Copy, Hash, Lock, MessagesSquare, Plus, Send, Ticket, UserPlus, Users, UserX } from "lucide-react";
import { api, describeError, navigate, post } from "@/components/cockpit/api";
import { Shell } from "@/components/cockpit/Shell";
import { PublicFrame, StateScreen } from "@/components/cockpit/PublicScreens";
import type { Facility, SessionData } from "@/components/cockpit/types";
import { BackButton, Brand, PageHead, Status, mono, useNarrow } from "@/components/cockpit/ui";
import { TicketBanner, TicketFromMessage } from "@/components/tickets/TicketsPage";
import { STATUS_LABELS, ticketNumber, type TicketStatus } from "@/lib/tickets/tickets";

type Kind = "CHANNEL" | "RECORD" | "DIRECT" | "GROUP";
type Summary = {
  id: string; facilityId: string; facilityName: string; kind: Kind; title: string;
  recordKind: "INCIDENT" | "ACTION" | "HANDOVER" | "TICKET" | null; recordId: string | null;
  unread: number; guests: number; lastMessageAt: string | null;
  lastMessage: { author: string; preview: string } | null;
};
type Member = { userId: string; kind: "STAFF" | "GUEST"; name: string };
type Message = { id: string; authorId: string; authorName: string; authorKind: "STAFF" | "GUEST"; body: string | null; unreadable: boolean; createdAt: string };
type Thread = {
  conversation: { id: string; facilityId: string; facilityName: string; kind: Kind; title: string; recordKind: Summary["recordKind"]; recordId: string | null };
  you: { userId: string; as: "STAFF" | "GUEST"; canManage: boolean; canCreateTickets: boolean };
  audience: string | null;
  members: Member[];
  messages: Message[];
  /** Tickets raised from messages here, by message. */
  tickets: Array<{ messageId: string; id: string; number: number; status: TicketStatus; threadId: string | null }>;
};
type Person = { id: string; name: string; role: string };
type Mode = "staff" | "guest";

const MESSAGE_POLL_MS = 4_000;
const LIST_POLL_MS = 10_000;
const SECURITY_NOTE = "Encrypted at rest. Every read is checked against this conversation's access. Wattr can read messages to enforce that, so they are not end-to-end encrypted.";

const time = (iso: string) => new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
const day = (iso: string) => new Date(iso).toLocaleDateString([], { weekday: "short", month: "short", day: "numeric" });
const kindLabel: Record<Kind, string> = { CHANNEL: "Facility channel", RECORD: "Record thread", DIRECT: "Direct message", GROUP: "Group" };

/** Polls while the tab is visible, and once more when it comes back. */
function usePoll(callback: () => void, ms: number) {
  const saved = useRef(callback);
  saved.current = callback;
  useEffect(() => {
    const tick = () => { if (document.visibilityState === "visible") saved.current(); };
    const timer = setInterval(tick, ms);
    document.addEventListener("visibilitychange", tick);
    return () => { clearInterval(timer); document.removeEventListener("visibilitychange", tick); };
  }, [ms]);
}

function useSearchParam(name: string) {
  const [value, setValue] = useState(() => new URLSearchParams(location.search).get(name));
  useEffect(() => {
    const onChange = () => setValue(new URLSearchParams(location.search).get(name));
    addEventListener("popstate", onChange);
    return () => removeEventListener("popstate", onChange);
  }, [name]);
  return value;
}

function selectConversation(id: string) {
  const url = new URL(location.href);
  url.searchParams.set("c", id);
  url.searchParams.delete("record");
  url.searchParams.delete("m");
  navigate(url.pathname + url.search);
}

/** Back to the list of conversations, on screens that show one at a time. */
function closeConversation() {
  const url = new URL(location.href);
  for (const name of ["c", "record", "m"]) url.searchParams.delete(name);
  navigate(url.pathname + url.search);
}

/** Staff messaging for one facility: channel, record threads, direct messages and groups. */
export function MessagesPage({ data, facility }: { data: SessionData; facility: Facility }) {
  const [list, setList] = useState<Summary[] | null>(null);
  const [error, setError] = useState("");
  const [composing, setComposing] = useState(false);
  const selected = useSearchParam("c");
  const record = useSearchParam("record");

  const load = useCallback(async () => {
    try {
      setList(await api<Summary[]>(`/api/messages/facilities/${facility.id}/conversations`));
      setError("");
    } catch (cause) {
      setError(describeError(cause));
    }
  }, [facility.id]);
  useEffect(() => { void load(); }, [load]);
  usePoll(() => { void load(); }, LIST_POLL_MS);

  // ?record=INCIDENT:inc-204 opens (or starts) the thread on that record.
  useEffect(() => {
    if (!record) return;
    const [recordKind, recordId] = record.split(":");
    post<{ id: string }>(`/api/messages/facilities/${facility.id}/record-threads`, { recordKind, recordId })
      .then((thread) => { selectConversation(thread.id); void load(); })
      .catch((cause) => setError(describeError(cause)));
  }, [record, facility.id, load]);

  // On a phone the list comes first. Opening a conversation there, not just
  // landing on the page, is what marks it read.
  const narrow = useNarrow();
  const current = selected ?? (record || narrow ? null : list?.[0]?.id ?? null);
  const reading = narrow && Boolean(selected);
  return <Shell data={data} facility={facility}>
    {reading && <h1 className="sr-only">Messages</h1>}
    {!reading && <PageHead
      compact
      eyebrow="Secure messages"
      title="Messages"
      detail="Reach the people on this facility, keep discussion with the incident or action it's about, and bring a customer's contact or a vendor into one conversation as a guest."
    />}
    {error && <section className="panel mb-4 p-4 text-sm text-red-300" role="alert">{error}</section>}
    <div className="grid gap-4 lg:grid-cols-[320px_minmax(0,1fr)]">
      {!reading && <section className="panel overflow-hidden lg:self-start" aria-labelledby="conversations-title">
        <div className="flex items-center justify-between gap-2 border-b border-slate-800 p-4">
          <h2 id="conversations-title" className="font-semibold">Conversations</h2>
          <button type="button" className="button secondary min-h-0 px-2.5 py-1.5 text-xs" onClick={() => setComposing((open) => !open)}><Plus size={14}/>New message</button>
        </div>
        {composing && <NewConversation facility={facility} onDone={(id) => { setComposing(false); selectConversation(id); void load(); }} onCancel={() => setComposing(false)}/>}
        {list ? <ConversationList list={list} selected={current} mode="staff"/> : !error && <p className="p-4 text-sm text-slate-500">Loading…</p>}
      </section>}
      {current
        ? <div className={reading ? "phone-thread" : "contents"}>
          {reading && <BackButton onClick={closeConversation}>All conversations</BackButton>}
          <ConversationView key={current} conversationId={current} mode="staff" onActivity={load}/>
        </div>
        : !narrow && <section className="panel grid place-items-center p-10 text-sm text-slate-500">Choose a conversation.</section>}
    </div>
  </Shell>;
}

function ConversationList({ list, selected, mode }: { list: Summary[]; selected: string | null; mode: Mode }) {
  const groups: Array<[string, Summary[]]> = mode === "guest"
    ? [["Your conversations", list]]
    : [
      ["Facility", list.filter((item) => item.kind === "CHANNEL")],
      ["On records", list.filter((item) => item.kind === "RECORD")],
      ["Direct and groups", list.filter((item) => item.kind === "DIRECT" || item.kind === "GROUP")],
    ];
  return <nav aria-label="Conversations">
    {groups.map(([label, items]) => <Fragment key={label}>
      <p className="eyebrow px-4 pb-1 pt-3">{label}</p>
      {items.map((item) => <button
        key={item.id}
        type="button"
        aria-current={item.id === selected ? "true" : undefined}
        onClick={() => selectConversation(item.id)}
        className={`flex w-full items-start gap-3 border-b border-slate-800/70 px-4 py-3 text-left ${item.id === selected ? "bg-cyan-400/5" : "hover:bg-slate-800/30"}`}
      >
        <span className="mt-0.5 text-slate-500" aria-hidden="true">{item.kind === "CHANNEL" ? <Hash size={15}/> : item.kind === "GROUP" ? <Users size={15}/> : item.recordKind === "TICKET" ? <Ticket size={15}/> : item.kind === "RECORD" ? <ArrowRight size={15}/> : <MessagesSquare size={15}/>}</span>
        <span className="min-w-0 flex-1">
          <span className="flex items-center gap-2">
            <b className={`truncate text-sm ${item.unread ? "text-slate-100" : "text-slate-300"}`}>{item.title}</b>
            {item.guests > 0 && mode === "staff" && <Status tone="warn">Guest</Status>}
          </span>
          {mode === "guest" && <small className="block text-xs text-slate-500">{item.facilityName}</small>}
          <small className="mt-0.5 block truncate text-xs text-slate-500">
            {item.lastMessage ? `${item.lastMessage.author}: ${item.lastMessage.preview}` : "No messages yet"}
          </small>
        </span>
        {item.unread > 0 && <span className="status" aria-label={`${item.unread} unread`}>{item.unread > 99 ? "99+" : item.unread}</span>}
      </button>)}
      {!items.length && <p className="px-4 pb-3 text-xs text-slate-600">{label === "On records" ? "Use Discuss on an incident or action, or create a ticket, to start one." : "None yet."}</p>}
    </Fragment>)}
  </nav>;
}

function NewConversation({ facility, onDone, onCancel }: { facility: Facility; onDone: (id: string) => void; onCancel: () => void }) {
  const [people, setPeople] = useState<Person[] | null>(null);
  const [chosen, setChosen] = useState<string[]>([]);
  const [title, setTitle] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    api<Person[]>(`/api/messages/facilities/${facility.id}/people`).then(setPeople).catch((cause) => setError(describeError(cause)));
  }, [facility.id]);
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError("");
    try {
      const created = await post<{ id: string }>(`/api/messages/facilities/${facility.id}/conversations`, { memberIds: chosen, title });
      onDone(created.id);
    } catch (cause) {
      setError(describeError(cause));
    } finally {
      setBusy(false);
    }
  };
  return <form className="border-b border-slate-800 p-4" onSubmit={submit} aria-label="New message">
    <fieldset>
      <legend className="label">Who to message</legend>
      <div className="mt-2 max-h-48 space-y-1 overflow-y-auto">
        {people?.map((person) => <label key={person.id} className="flex items-center gap-2 text-sm text-slate-300">
          <input type="checkbox" checked={chosen.includes(person.id)} onChange={(event) => setChosen((current) => event.target.checked ? [...current, person.id] : current.filter((id) => id !== person.id))}/>
          {person.name} <span className="text-xs text-slate-500">{person.role.replace(/_/g, " ").toLowerCase()}</span>
        </label>)}
        {people && !people.length && <p className="text-xs text-slate-500">Nobody else has access to this facility yet.</p>}
        {!people && !error && <p className="text-xs text-slate-500">Loading people…</p>}
      </div>
    </fieldset>
    {chosen.length > 1 && <label className="field">Group name (optional)
      <input className="input mt-1" maxLength={120} value={title} onChange={(event) => setTitle(event.target.value)}/>
    </label>}
    <p className="mt-2 text-xs text-slate-500">Guests are invited from inside a group, the channel or a record thread.</p>
    {error && <p role="alert" className="mt-2 text-sm text-red-300">{error}</p>}
    <div className="mt-3 flex gap-2">
      <button type="submit" className="button primary" disabled={busy || !chosen.length}>{chosen.length > 1 ? "Start group" : "Start conversation"}</button>
      <button type="button" className="button secondary" onClick={onCancel}>Cancel</button>
    </div>
  </form>;
}

/** Turns incident and recommendation ids in a staff message into links. */
function MessageBody({ text, facilityId, linkRecords }: { text: string; facilityId: string; linkRecords: boolean }) {
  if (!linkRecords) return <>{text}</>;
  const parts = text.split(/\b((?:inc|rec)-\d+)\b/);
  return <>{parts.map((part, index) => index % 2 === 1
    ? <a key={index} className="text-link" href={`/facilities/${facilityId}/${part.startsWith("inc") ? "incidents" : "recommendations"}/${part}`} onClick={(event) => { event.preventDefault(); navigate(`/facilities/${facilityId}/${part.startsWith("inc") ? "incidents" : "recommendations"}/${part}`); }}>{part}</a>
    : <Fragment key={index}>{part}</Fragment>)}</>;
}

function recordPath(thread: Thread["conversation"]) {
  if (!thread.recordId) return null;
  if (thread.recordKind === "INCIDENT") return `/facilities/${thread.facilityId}/incidents/${thread.recordId}`;
  if (thread.recordKind === "ACTION") return `/facilities/${thread.facilityId}/handover?action=${thread.recordId}`;
  if (thread.recordKind === "TICKET") return `/facilities/${thread.facilityId}/tickets?t=${thread.recordId}`;
  return `/facilities/${thread.facilityId}/handover`;
}

function ConversationView({ conversationId, mode, onActivity }: { conversationId: string; mode: Mode; onActivity: () => void }) {
  const [thread, setThread] = useState<Thread | null>(null);
  const [messages, setMessages] = useState<Message[]>([]);
  const [error, setError] = useState("");
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const [showMembers, setShowMembers] = useState(false);
  const [ticketFrom, setTicketFrom] = useState<string | null>(null);
  const [created, setCreated] = useState<{ id: string; number: number } | null>(null);
  const focusMessage = useSearchParam("m");
  const bottom = useRef<HTMLLIElement>(null);
  const lastAt = messages.length ? messages[messages.length - 1].createdAt : null;

  const merge = useCallback((incoming: Message[]) => {
    if (!incoming.length) return;
    setMessages((current) => {
      const seen = new Set(current.map((message) => message.id));
      const added = incoming.filter((message) => !seen.has(message.id));
      return added.length ? [...current, ...added] : current;
    });
  }, []);

  const refresh = useCallback(async (after: string | null) => {
    try {
      const next = await api<Thread>(`/api/messages/conversations/${conversationId}${after ? `?after=${encodeURIComponent(after)}` : ""}`);
      setThread(next);
      if (after) merge(next.messages); else setMessages(next.messages);
      setError("");
    } catch (cause) {
      setError(describeError(cause));
    }
  }, [conversationId, merge]);
  useEffect(() => { void refresh(null).then(onActivity); }, [refresh]); // eslint-disable-line react-hooks/exhaustive-deps
  usePoll(() => { void refresh(lastAt); }, MESSAGE_POLL_MS);
  const focused = useRef(false);
  useEffect(() => {
    // A link to one message (from a ticket) scrolls to it once, instead of the end.
    const target = focusMessage && !focused.current ? document.getElementById(`message-${focusMessage}`) : null;
    if (target) {
      focused.current = true;
      target.scrollIntoView({ block: "center" });
    } else if (!focusMessage || focused.current) {
      bottom.current?.scrollIntoView({ block: "end" });
    }
  }, [messages.length, focusMessage]);

  const send = async (event?: FormEvent) => {
    event?.preventDefault();
    const body = draft.trim();
    if (!body || sending) return;
    setSending(true);
    try {
      await post(`/api/messages/conversations/${conversationId}/messages`, { body });
      setDraft("");
      await refresh(lastAt);
      onActivity();
    } catch (cause) {
      setError(describeError(cause));
    } finally {
      setSending(false);
    }
  };
  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      void send();
    }
  };

  if (!thread) {
    return <section className="panel p-6 text-sm" aria-live="polite">{error ? <p role="alert" className="text-red-300">{error}</p> : <p className="text-slate-500">Opening the conversation…</p>}</section>;
  }
  const { conversation, you } = thread;
  const guests = thread.members.filter((member) => member.kind === "GUEST");
  const ticketByMessage = new Map(thread.tickets.map((ticket) => [ticket.messageId, ticket]));
  const link = mode === "staff" ? recordPath(conversation) : null;
  let previousDay = "";
  return <section className="panel conversation flex min-h-[560px] flex-col overflow-hidden" aria-labelledby="conversation-title">
    <header className="border-b border-slate-800 p-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="eyebrow">{kindLabel[conversation.kind]}{mode === "guest" ? ` · ${conversation.facilityName}` : ""}</p>
          <h2 id="conversation-title" className="mt-1 truncate text-lg font-semibold">{conversation.title}</h2>
          <p className="mt-1 text-xs text-slate-500">
            {thread.audience ?? `${thread.members.length} ${thread.members.length === 1 ? "person" : "people"}`}
            {guests.length > 0 && <span className="text-amber-300"> · {guests.length} guest{guests.length === 1 ? "" : "s"}: {guests.map((guest) => guest.name).join(", ")}</span>}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {link && <a className="text-link text-xs" href={link} onClick={(event) => { event.preventDefault(); navigate(link); }}>Open record <ArrowRight size={13}/></a>}
          <button type="button" className="button secondary min-h-0 px-2.5 py-1.5 text-xs" aria-expanded={showMembers} onClick={() => setShowMembers((open) => !open)}><Users size={14}/>People</button>
        </div>
      </div>
      <p className={`mt-2 items-start gap-1.5 text-xs text-slate-500 ${mode === "guest" || showMembers ? "flex" : "flex max-sm:hidden"}`}><Lock size={12} className="mt-0.5 shrink-0" aria-hidden="true"/>{SECURITY_NOTE}</p>
      {mode === "guest" && <p className="mt-1 text-xs text-amber-300">You are a guest. You see only conversations you were invited into, and the facility can remove your access.</p>}
      {showMembers && <MembersPanel thread={thread} onChanged={() => refresh(lastAt)}/>}
      {conversation.recordKind === "TICKET" && conversation.recordId && <TicketBanner ticketId={conversation.recordId} mode={mode} refreshKey={messages.length}/>}
      {created && <p className="mt-3 text-sm text-emerald-300" role="status">
        {ticketNumber(created.number)} created.{" "}
        <a className="text-link" href={`/facilities/${conversation.facilityId}/tickets?t=${created.id}`} onClick={(event) => { event.preventDefault(); navigate(`/facilities/${conversation.facilityId}/tickets?t=${created.id}`); }}>Open ticket <ArrowRight size={13}/></a>
      </p>}
    </header>
    <ol className="flex-1 space-y-3 overflow-y-auto p-4" aria-label="Messages" aria-live="polite">
      {messages.map((message) => {
        const messageDay = day(message.createdAt);
        const divider = messageDay !== previousDay;
        previousDay = messageDay;
        const own = message.authorId === you.userId;
        const ticket = ticketByMessage.get(message.id);
        const ticketHref = ticket ? (mode === "staff" ? `/facilities/${conversation.facilityId}/tickets?t=${ticket.id}` : ticket.threadId ? `/guest?c=${ticket.threadId}` : null) : null;
        return <Fragment key={message.id}>
          {divider && <li className="py-1 text-center text-xs text-slate-600" aria-hidden="true">{messageDay}</li>}
          <li id={`message-${message.id}`} className={`group max-w-[85%] scroll-mt-4 ${own ? "ml-auto" : ""}`}>
            <p className={`flex flex-wrap items-center gap-x-1 text-xs ${own ? "justify-end" : ""} text-slate-500`}>
              <b className="font-medium text-slate-300">{own ? "You" : message.authorName}</b>
              {message.authorKind === "GUEST" && <span className="text-amber-300">guest</span>}
              <span>· {time(message.createdAt)}</span>
              {you.canCreateTickets && !ticket && !message.unreadable && <button
                type="button"
                className="text-link ml-2 text-xs max-sm:hidden sm:opacity-0 sm:focus:opacity-100 sm:group-hover:opacity-100"
                onClick={() => setTicketFrom(message.id)}
                aria-label={`Create a ticket from ${own ? "your" : `${message.authorName}'s`} message at ${time(message.createdAt)}`}
              ><Ticket size={12}/>Create ticket</button>}
            </p>
            <div className={`mt-1 whitespace-pre-wrap break-words rounded-md px-3 py-2 text-sm ${own ? "bg-cyan-400/10 text-cyan-50" : "bg-slate-800/60 text-slate-200"} ${message.id === focusMessage ? "ring-1 ring-cyan-400/60" : ""}`}>
              {message.unreadable
                ? <i className="text-slate-500">This message cannot be decrypted with the current key.</i>
                : <MessageBody text={message.body ?? ""} facilityId={conversation.facilityId} linkRecords={mode === "staff"}/>}
            </div>
            {/* On a phone there is no hover, so the button has its own line, where the ticket's link will be. */}
            {you.canCreateTickets && !ticket && !message.unreadable && <p className={`tap-links sm:hidden ${own ? "text-right" : ""}`}>
              <button type="button" className="text-link text-xs" onClick={() => setTicketFrom(message.id)} aria-label={`Create a ticket from ${own ? "your" : `${message.authorName}'s`} message at ${time(message.createdAt)}`}><Ticket size={13} aria-hidden="true"/>Create ticket</button>
            </p>}
            {ticket && <p className={`tap-links mt-1 text-xs ${own ? "text-right" : ""}`}>
              {ticketHref
                ? <a className="text-link" href={ticketHref} onClick={(event) => { event.preventDefault(); navigate(ticketHref); }}><Ticket size={12}/>{ticketNumber(ticket.number)} · {STATUS_LABELS[ticket.status]}</a>
                : <span className="text-slate-500"><Ticket size={12} className="inline"/> {ticketNumber(ticket.number)} · {STATUS_LABELS[ticket.status]}</span>}
            </p>}
          </li>
        </Fragment>;
      })}
      {!messages.length && <li className="py-10 text-center text-sm text-slate-500">No messages yet. Say what's needed and who should act.</li>}
      <li ref={bottom} aria-hidden="true"/>
    </ol>
    <form className="border-t border-slate-800 p-3" onSubmit={send} aria-label="Send a message">
      {error && <p role="alert" className="mb-2 text-sm text-red-300">{error}</p>}
      <div className="flex items-end gap-2">
        <label className="sr-only" htmlFor={`draft-${conversationId}`}>Message</label>
        <textarea
          id={`draft-${conversationId}`} className="textarea max-h-40 min-h-[2.5rem] flex-1" rows={1} maxLength={4000}
          value={draft} onChange={(event) => setDraft(event.target.value)} onKeyDown={onKeyDown}
          placeholder={`Message ${conversation.title}`}
        />
        <button type="submit" className="button primary" disabled={sending || !draft.trim()}><Send size={15}/>Send</button>
      </div>
      <p className="mt-1 text-[11px] text-slate-600 max-sm:hidden">Enter sends · Shift+Enter for a new line · messages can't be edited or deleted once sent</p>
    </form>
    {ticketFrom && <TicketFromMessage
      facility={{ id: conversation.facilityId, name: conversation.facilityName }}
      messageId={ticketFrom}
      onClose={() => setTicketFrom(null)}
      onCreated={(ticket) => { setTicketFrom(null); setCreated(ticket); void refresh(null); onActivity(); }}
    />}
  </section>;
}

function MembersPanel({ thread, onChanged }: { thread: Thread; onChanged: () => Promise<void> }) {
  const { conversation, you } = thread;
  const [guestLabel, setGuestLabel] = useState("");
  const [invite, setInvite] = useState<{ url: string; expiresAt: string; guestLabel: string } | null>(null);
  const [people, setPeople] = useState<Person[]>([]);
  const [adding, setAdding] = useState("");
  const [error, setError] = useState("");
  const [copied, setCopied] = useState(false);
  const isGroup = conversation.kind === "GROUP" && you.as === "STAFF";
  useEffect(() => {
    if (!isGroup) return;
    api<Person[]>(`/api/messages/facilities/${conversation.facilityId}/people`).then(setPeople).catch(() => {});
  }, [isGroup, conversation.facilityId]);
  const memberIds = useMemo(() => new Set(thread.members.map((member) => member.userId)), [thread.members]);

  const act = async (work: () => Promise<unknown>) => {
    setError("");
    try {
      await work();
      await onChanged();
    } catch (cause) {
      setError(describeError(cause));
    }
  };
  const createInvite = (event: FormEvent) => {
    event.preventDefault();
    void act(async () => {
      setInvite(await post(`/api/messages/conversations/${conversation.id}/invites`, { guestLabel }));
      setGuestLabel("");
      setCopied(false);
    });
  };
  return <div className="subpanel mt-3">
    {thread.audience && <p className="text-xs text-slate-400">{thread.audience}, plus anyone listed here.</p>}
    <ul className="space-y-1 text-sm">
      {thread.members.map((member) => <li key={member.userId} className="flex items-center justify-between gap-2">
        <span className="text-slate-300">{member.userId === you.userId ? "You" : member.name}{member.kind === "GUEST" && <span className="ml-1 text-xs text-amber-300">guest</span>}</span>
        {member.kind === "GUEST" && you.canManage && <button type="button" className="text-link text-xs" onClick={() => void act(() => post(`/api/messages/conversations/${conversation.id}/members/${encodeURIComponent(member.userId)}/remove`, {}))}><UserX size={13}/>Remove</button>}
      </li>)}
    </ul>
    {isGroup && <form className="mt-2 flex flex-wrap items-end gap-2" onSubmit={(event) => { event.preventDefault(); void act(() => post(`/api/messages/conversations/${conversation.id}/members`, { userId: adding })).then(() => setAdding("")); }}>
      <label className="field mt-0 min-w-[200px] flex-1">Add someone from this facility
        <select className="select mt-1" value={adding} onChange={(event) => setAdding(event.target.value)}>
          <option value="">Choose a person</option>
          {people.filter((person) => !memberIds.has(person.id)).map((person) => <option key={person.id} value={person.id}>{person.name}</option>)}
        </select>
      </label>
      <button type="submit" className="button secondary" disabled={!adding}><UserPlus size={15}/>Add</button>
    </form>}
    {you.canManage && <form className="mt-3" onSubmit={createInvite} aria-label="Invite a guest">
      <label className="field mt-0">Invite a guest into this conversation only
        <input className="input mt-1" maxLength={80} required value={guestLabel} onChange={(event) => setGuestLabel(event.target.value)} placeholder="Name and company, for example: Ahmed R., CoolFlow OEM"/>
      </label>
      <button type="submit" className="button secondary mt-2" disabled={!guestLabel.trim()}><UserPlus size={15}/>Create invitation link</button>
    </form>}
    {invite && <div className="callout mt-3 border-amber-400/50">
      <p className="text-sm text-slate-300">Send this link to {invite.guestLabel} through a channel you trust. It works once and expires {new Date(invite.expiresAt).toLocaleString([], { weekday: "short", hour: "2-digit", minute: "2-digit" })}. They sign in, then see only this conversation.</p>
      <div className="flex items-center gap-2">
        <code className={`min-w-0 flex-1 truncate rounded bg-black/30 px-2 py-1 text-xs ${mono}`}>{invite.url}</code>
        <button type="button" className="button secondary min-h-0 px-2.5 py-1.5 text-xs" onClick={() => { void navigator.clipboard?.writeText(invite.url).then(() => setCopied(true)); }}><Copy size={13}/>{copied ? "Copied" : "Copy"}</button>
      </div>
    </div>}
    {!you.canManage && you.as === "STAFF" && conversation.kind !== "DIRECT" && <p className="mt-2 text-xs text-slate-500">Inviting and removing guests needs an operator or engineer seat.</p>}
    {error && <p role="alert" className="mt-2 text-sm text-red-300">{error}</p>}
  </div>;
}

// --------------------------------------------------------------- guest pages

function GuestFrame({ children }: { children: ReactNode }) {
  return <PublicFrame className="p-4 sm:p-6">
    <div className="mx-auto max-w-6xl">
      <header className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <Brand/>
        <Status tone="warn">Guest access</Status>
      </header>
      {children}
    </div>
  </PublicFrame>;
}

/** Accepts an invitation, then opens the guest's conversations. */
export function GuestInvite({ token }: { token: string }) {
  const [error, setError] = useState("");
  useEffect(() => {
    post<{ conversationId: string }>("/api/messages/invites/accept", { token })
      .then((accepted) => navigate(`/guest?c=${accepted.conversationId}`))
      .catch((cause) => setError(describeError(cause)));
  }, [token]);
  if (error) return <StateScreen kind="error" title="This invitation can't be used" body={error} actions={<button type="button" className="button secondary" onClick={() => navigate("/guest")}>Open your conversations</button>}/>;
  return <StateScreen kind="loading" title="Joining the conversation" body="Checking your invitation."/>;
}

/** Everything a guest can see: the conversations they were invited into. */
export function GuestMessages() {
  const [me, setMe] = useState<{ kind: "STAFF" | "GUEST"; name?: string } | null>(null);
  const [list, setList] = useState<Summary[] | null>(null);
  const [error, setError] = useState("");
  const selected = useSearchParam("c");
  const narrow = useNarrow();
  const load = useCallback(async () => {
    try {
      setList(await api<Summary[]>("/api/messages/guest/conversations"));
    } catch (cause) {
      setError(describeError(cause));
    }
  }, []);
  useEffect(() => {
    api<{ kind: "STAFF" | "GUEST"; name?: string }>("/api/messages/me")
      .then((who) => { setMe(who); if (who.kind === "GUEST") void load(); })
      .catch((cause) => setError(describeError(cause)));
  }, [load]);
  usePoll(() => { if (me?.kind === "GUEST") void load(); }, LIST_POLL_MS);

  if (error && !me) return <StateScreen kind="error" title="No conversations to show" body={error}/>;
  if (!me) return <StateScreen kind="loading" title="Opening your conversations" body="Checking which conversations you were invited into."/>;
  if (me.kind === "STAFF") {
    return <StateScreen kind="signed-out" title="You have staff access" body="Your account works in the Wattr cockpit, where Messages lists every conversation you can reach." actions={<button type="button" className="button primary" onClick={() => navigate("/portfolio")}>Open Wattr</button>}/>;
  }
  // A guest with one conversation goes straight to it; with more, a phone lists them first.
  const several = (list?.length ?? 0) > 1;
  const current = selected ?? (narrow && several ? null : list?.[0]?.id ?? null);
  const reading = narrow && Boolean(current);
  return <GuestFrame>
    <h1 className="text-2xl font-semibold text-slate-100">Messages</h1>
    <p className="copy">Signed in as {me.name}. You see only the conversations a facility invited you into.</p>
    <div className="mt-4 grid gap-4 lg:grid-cols-[300px_minmax(0,1fr)]">
      {!reading && <section className="panel overflow-hidden">{list ? <ConversationList list={list} selected={current} mode="guest"/> : <p className="p-4 text-sm text-slate-500">Loading…</p>}</section>}
      {current
        ? <div className="min-w-0">
          {reading && several && <BackButton onClick={closeConversation}>All conversations</BackButton>}
          <ConversationView key={current} conversationId={current} mode="guest" onActivity={load}/>
        </div>
        : !(narrow && several) && <section className="panel grid place-items-center p-10 text-sm text-slate-500">{list ? "Your access to these conversations has ended." : "Loading…"}</section>}
    </div>
  </GuestFrame>;
}
