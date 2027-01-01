/**
 * The screens people see before, or instead of, a signed-in workspace: the
 * landing page and designed loading, error and signed-out states. They sit in
 * the cockpit's theme tokens and open in the appearance remembered in this
 * browser, light or dark.
 */
import { useEffect, type ReactNode } from "react";
import { AlertTriangle, Lock } from "lucide-react";
import { StatusMark } from "@/components/tickets/StatusMark";
import { CONSOLE_PATH, TESTER_MODE } from "@/lib/testerMode";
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
  ["WAITING_ON_CUSTOMER", "Remote hands: check blanking panels, rack B02", "Needs customer permission", 9],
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

/** The invite-only copy signs people in at Cloudflare, so there it is a link to a page behind that gate. */
function LogIn() {
  if (TESTER_MODE) return <a className="button primary" href={CONSOLE_PATH}>Log in</a>;
  return <button type="button" className="button primary" onClick={() => navigate("/sign-in")}>Sign in to the demo</button>;
}

export function Landing() {
  return <PublicFrame>
    <div className="landing">
      <header><Brand/></header>
      <main>
        <div>
          <h1>Every open job, and how long it has left.</h1>
          <p>For data centre teams. Wattr turns a message into a ticket, gets the customer's permission, and hands it all over at shift change.</p>
          <div className="landing-actions">
            <LogIn/>
            <button type="button" className="text-link" onClick={() => navigate("/how-it-works")}>See how it works</button>
          </div>
        </div>
        <QueuePreview/>
      </main>
      <footer>Demo with sample data.{!TESTER_MODE && <> <button type="button" className="text-link" onClick={() => navigate("/demo/sandbox")}>Try the cooling sandbox</button></>}</footer>
    </div>
  </PublicFrame>;
}

/** One request played from chat to done, for anyone who wants more than the front page. `inApp` when a signed-in tester opened it from the app. */
export function HowItWorks({ inApp = false }: { inApp?: boolean }) {
  return <PublicFrame>
    <div className="landing how-it-works">
      <header><Brand/><button type="button" className="text-link" onClick={() => navigate("/")}>{inApp ? "Back to the app" : "Back to the front page"}</button></header>
      <main>
        <h1>How a chat message becomes a finished job</h1>
        <ChatStory next={inApp ? <button type="button" className="button primary" onClick={() => navigate("/")}>Back to the app</button> : <LogIn/>}/>
      </main>
      <footer>The people and the job are sample data.</footer>
    </div>
  </PublicFrame>;
}
