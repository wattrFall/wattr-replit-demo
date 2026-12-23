/**
 * The "How it works" walk-through: one request, from a line in the group chat
 * to a finished job. It plays on a loop until someone presses a step or a
 * button, then they drive it. It is a scripted sample that runs without an
 * account, drawn with the same parts as the app's own ticket and message screens.
 */
import { useEffect, useRef, useState, type CSSProperties } from "react";
import { Pause, Play, ShieldCheck, Ticket } from "lucide-react";
import { StatusMark } from "@/components/tickets/StatusMark";
import { STATUS_LABELS, type TicketStatus } from "@/lib/tickets/tickets";
import { navigate } from "./api";

type Step = { time: string; label: string; title: string; body: string };

const STEPS: readonly Step[] = [
  { time: "05:12", label: "Asked", title: "A customer asks for remote hands in the group chat.", body: "Uncovered rack slots cause hot spots. The chat has already moved on." },
  { time: "05:27", label: "Ticket", title: "One press makes it a ticket.", body: "Remote hands, due in 24 hours, filled in from the message. The chat shows it's being handled." },
  { time: "05:40", label: "Permission", title: "The customer says yes.", body: "It's Dana's rack, so work can't start without this. Who agreed, and when, stays on the record." },
  { time: "06:00", label: "Handover", title: "The night shift leaves. The job doesn't.", body: "The day lead takes it over at shift change, with everything that has happened so far." },
  { time: "07:05", label: "Done", title: "Finished, with nothing to chase.", body: "The customer sees it in the same chat where they asked." },
];
const LAST = STEPS.length - 1;
/** How long each step stays up while the walk-through plays by itself. */
const STEP_MS = 5000;

const CHAT = [
  { who: "Priya", role: "night lead", time: "05:06", text: "CDU-03 pump logs are saved for the vendor." },
  { who: "Dana", role: "customer", time: "05:12", text: "We've finished our install in rack B02. Can remote hands check the blanking panels?" },
  { who: "Tom", role: "technician", time: "05:19", text: "Has anyone got the spare badge for mantrap B?" },
  { who: "Priya", role: "night lead", time: "05:26", text: "Chiller-01 supply temperature is back to normal." },
] as const;

const RECORD = [
  { time: "05:27", text: "Priya made this from Dana's message", from: 1 },
  { time: "05:40", text: "Dana gave permission to open rack B02", from: 2 },
  { time: "06:00", text: "Handed over from Priya to Marcus, day lead", from: 3 },
  { time: "07:05", text: "Marcus fitted two missing blanking panels", from: 4 },
] as const;

const TICKET_STEPS = ["Raised", "Permission", "Work", "Resolved"] as const;
/** For each story step: the ticket's state, how many ticket steps are done, and the time left of its 24 hours. */
const TICKET: ReadonlyArray<{ status: TicketStatus; done: number; left: string }> = [
  { status: "NEW", done: 0, left: "" },
  { status: "WAITING_ON_CUSTOMER", done: 1, left: "Due in 24h" },
  { status: "IN_PROGRESS", done: 2, left: "Due in 23h 47m" },
  { status: "IN_PROGRESS", done: 2, left: "Due in 23h 27m" },
  { status: "RESOLVED", done: 4, left: "On time" },
];

export function ChatStory() {
  const [step, setStep] = useState(0);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const moved = useRef(false);
  // People who ask for less motion start on the first step and move it themselves.
  const [playing, setPlaying] = useState(() => !window.matchMedia("(prefers-reduced-motion: reduce)").matches);
  const go = (next: number) => { moved.current = next !== step; setPlaying(false); setStep(next); };
  useEffect(() => {
    if (!playing) return;
    const timer = window.setTimeout(() => { moved.current = false; setStep((current) => current === LAST ? 0 : current + 1); }, STEP_MS);
    return () => window.clearTimeout(timer);
  }, [playing, step]);
  // The pressed button is replaced by the next one, so focus follows the story instead of being lost.
  useEffect(() => { if (moved.current) headingRef.current?.focus({ preventScroll: true }); }, [step]);
  const now = STEPS[step];
  const ticket = TICKET[step];
  return <section className="story" data-step={step} data-playing={playing} style={{ "--step-ms": `${STEP_MS}ms` } as CSSProperties} aria-label="One request, from chat to done">
    <ol className="story-rail" aria-label="Steps">
      {STEPS.map((item, index) => <li key={item.label} className={index < step ? "past" : ""}>
        <button type="button" aria-current={index === step ? "step" : undefined} onClick={() => go(index)}><time>{item.time}</time>{item.label}</button>
      </li>)}
    </ol>
    <div className="story-caption">
      <div>
        <h2 ref={headingRef} tabIndex={-1}>{now.title}</h2>
        <p>{now.body}</p>
      </div>
      <button type="button" className="button ghost" onClick={() => setPlaying(!playing)}>
        {playing ? <Pause size={15} aria-hidden="true"/> : <Play size={15} aria-hidden="true"/>}{playing ? "Pause" : "Play"}
      </button>
    </div>
    <div className="story-stage">
      <div className="story-chat">
        <p className="story-label">SFO-01 customer group chat</p>
        <ol aria-label="Group chat">
          {CHAT.map((message) => {
            const request = message.who === "Dana";
            return <li key={message.time} className={`message ${request ? "request" : ""} ${message.time < "05:12" ? "earlier" : ""}`}>
              <span className="message-avatar" aria-hidden="true">{message.who.charAt(0)}</span>
              <div className="min-w-0 flex-1">
                <p className="message-head"><b>{message.who}</b><span className={request ? "guest-tag" : "story-role"}>{message.role}</span><time>{message.time}</time></p>
                <p className="message-body">{message.text}</p>
                {request && (step === 0
                  ? <button type="button" className="button primary" onClick={() => go(1)}><Ticket size={15} aria-hidden="true"/>Make it a ticket</button>
                  : <span className="ticket-chip"><StatusMark status={ticket.status}/><b>TKT-0042</b>{STATUS_LABELS[ticket.status]}</span>)}
              </div>
            </li>;
          })}
        </ol>
      </div>
      {step === 0 && <p className="story-empty">No ticket yet</p>}
      {step > 0 && <div className="story-ticket">
        <p className="ticket-kicker"><StatusMark status={ticket.status}/><span>TKT-0042</span><span>Remote hands</span><span className="due-clock">{ticket.left}</span></p>
        <h3>Check the blanking panels in rack B02</h3>
        <ol className="step-track" aria-label="Ticket progress">
          {TICKET_STEPS.map((label, index) => <li key={label} className={index < ticket.done ? "done" : index === ticket.done ? (step === 1 ? "current held" : "current") : ""}>{label}</li>)}
        </ol>
        <dl>
          <div><dt>Owner</dt><dd key={step >= 3 ? "day" : "night"} className={step === 3 ? "story-new" : ""}>{step >= 3 ? "Marcus, day lead" : "Priya, night lead"}</dd></div>
        </dl>
        <ol className="story-record" aria-label="What has happened">
          {RECORD.filter((entry) => entry.from <= step).map((entry) => <li key={entry.time} className={entry.from === step ? "story-new" : ""}><time>{entry.time}</time>{entry.text}</li>)}
        </ol>
        <div className="story-next">
          {step === 1 && <button type="button" className="button primary" onClick={() => go(2)}><ShieldCheck size={15} aria-hidden="true"/>Give permission as Dana</button>}
          {step === 2 && <button type="button" className="button primary" onClick={() => go(3)}>Hand over to the day shift</button>}
          {step === 3 && <button type="button" className="button primary" onClick={() => go(4)}>Resolve as Marcus</button>}
          {step === LAST && <button type="button" className="button primary" onClick={() => navigate("/sign-in")}>Sign in to the demo</button>}
        </div>
      </div>}
    </div>
  </section>;
}
