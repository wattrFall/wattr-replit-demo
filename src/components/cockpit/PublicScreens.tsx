/**
 * The screens people see before, or instead of, a signed-in workspace: the
 * landing page and designed loading, error and signed-out states. They sit in
 * the cockpit's theme tokens and open in the appearance remembered in this
 * browser, light or dark.
 */
import { useEffect, type ReactNode } from "react";
import { AlertTriangle, Lock } from "lucide-react";
import { StatusMark } from "@/components/tickets/StatusMark";
import type { TicketStatus } from "@/lib/tickets/tickets";
import { navigate } from "./api";
import { ChatStory } from "./ChatStory";
import { applyTheme, Brand, storedTheme } from "./ui";

/** Clerk's sign-in card in the light appearance; the provider's defaults are the dark one. */
export const CLERK_LIGHT_APPEARANCE = {
  variables: {
    colorPrimary: "#087d88",
    colorForeground: "#142430",
    colorMutedForeground: "#526b79",
    colorBackground: "#ffffff",
    colorInput: "#ffffff",
    colorInputForeground: "#142430",
    colorNeutral: "#8da4b3",
    colorDanger: "#a52d26",
  },
};

/** A frame in the cockpit's theme tokens, in the appearance remembered in this browser. */
export function PublicFrame({ children, className = "" }: { children: ReactNode; className?: string }) {
  useEffect(() => {
    // A signed-in workspace applies the account's own preference instead.
    if (!document.documentElement.dataset.theme) applyTheme(storedTheme());
  }, []);
  return <div className={`cockpit public-screen min-h-[100dvh] ${className}`}>{children}</div>;
}

type StateKind = "loading" | "error" | "signed-out";

/** A full-page state: what is happening, or what went wrong and what to do next. */
export function StateScreen({ kind, title, body, actions }: { kind: StateKind; title: string; body: string; actions?: ReactNode }) {
  return <PublicFrame className="grid place-items-center p-5">
    <main className="panel state-card" aria-busy={kind === "loading"}>
      <Brand/>
      <div className={`state-icon ${kind}`} aria-hidden="true">
        {kind === "loading" ? <span className="state-spinner"/> : kind === "error" ? <AlertTriangle size={20}/> : <Lock size={20}/>}
      </div>
      <h1 className="mt-4 text-xl font-semibold text-slate-100">{title}</h1>
      <p className="copy" role={kind === "error" ? "alert" : kind === "loading" ? "status" : undefined}>{body}</p>
      {actions && <div className="mt-5 flex flex-wrap gap-2">{actions}</div>}
    </main>
  </PublicFrame>;
}

/** Sample tickets for the front page: status, title, detail, hours left. */
const SAMPLE_QUEUE: ReadonlyArray<readonly [TicketStatus, string, string, number]> = [
  ["IN_PROGRESS", "Water under CRAC-07", "Sev 1", -0.5],
  ["NEW", "Cross-connect to the meet-me room", "Interconnection", 3],
  ["WAITING_ON_CUSTOMER", "Check blanking panels, rack B02", "Needs customer permission", 9],
  ["IN_PROGRESS", "CDU-03 flow lags the GPU ramp", "Sev 2", 15],
  ["NEW", "Label the breaker on PDU-2", "Sev 3", 22],
];

/** The ticket queue as signed-in staff see it, drawn with the same parts. */
function QueuePreview() {
  return <ol className="queue-preview" aria-label="Sample ticket queue">
    {SAMPLE_QUEUE.map(([status, title, detail, hours]) => {
      const state = hours < 0 ? "overdue" : hours <= 4 ? "due_soon" : "on_track";
      return <li key={title}>
        <StatusMark status={status}/>
        <span className="min-w-0">
          <span className="ticket-row-title">{title}</span>
          <span className="ticket-row-meta"><span className={detail === "Sev 1" ? "sev-1" : ""}>{detail}</span></span>
        </span>
        <span className={`due-clock ${state}`}>{hours < 0 ? "30m late" : `${hours}h`}</span>
        <span className={`runway ${state}`} aria-hidden="true"><i style={{ width: `${Math.max(0, hours) / 24 * 100}%` }}/></span>
      </li>;
    })}
  </ol>;
}

export function Landing() {
  return <PublicFrame>
    <div className="landing">
      <header><Brand/><button type="button" className="button secondary" onClick={() => navigate("/sign-in")}>Sign in</button></header>
      <main>
        <div className="landing-hero">
          <h1>The remote hands request was in the group chat. Nobody picked it up.</h1>
          <p>Wattr is for data centre operations teams. It turns a chat message into a ticket with an owner, a deadline and the customer's permission, then carries it across shifts until it's done.</p>
        </div>
        <ChatStory/>
        <section className="landing-queue">
          <div>
            <h2>Every open job on site, by the time it has left.</h2>
            <p>Trouble tickets, remote hands and cross-connects in one queue. The shortest line is next, and red is already late.</p>
          </div>
          <QueuePreview/>
        </section>
      </main>
      <footer><span>Sample data throughout.</span><button type="button" className="text-link" onClick={() => navigate("/demo/sandbox")}>Try the cooling sandbox</button></footer>
    </div>
  </PublicFrame>;
}
