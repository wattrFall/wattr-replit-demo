/**
 * The Wattr chat bot's commands and messages, independent of Slack or Teams.
 *
 * The bot is read-only: it reports handovers and open actions with links back
 * to Wattr, where updates and acknowledgements happen. One message shape is
 * rendered to Slack Block Kit, a Teams Adaptive Card or plain text, so the
 * in-app preview shows exactly what each platform would receive.
 */
import { handoverHeadline, type HandoverContents } from "./handover";

export type ChatPlatform = "SLACK" | "TEAMS";

export type ChatCommand =
  | { name: "help" }
  | { name: "handover"; facility: string | null }
  | { name: "actions"; facility: string | null }
  | { name: "tickets"; facility: string | null }
  | { name: "mine" }
  | { name: "link"; code: string }
  | { name: "unknown"; input: string };

export type ChatLine = { text: string; href?: string; tone?: "warn" | "muted" };
export type ChatSection = { heading: string; lines: ChatLine[]; empty?: string };
export type ChatMessage = {
  title: string;
  subtitle?: string;
  sections: ChatSection[];
  buttons: Array<{ label: string; href: string }>;
  footer: string;
};

const FACILITY_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;
const LINK_CODE = /^[A-Z0-9]{8}$/;
const MAX_LINES = 12;

/** Removes the Teams mention of the bot and any markup around the command. */
export function normalizeChatText(text: string) {
  return text
    .replace(/<at>[^<]*<\/at>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/^\s*\/?wattr\b/i, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 200);
}

export function parseChatCommand(raw: string): ChatCommand {
  const text = normalizeChatText(raw);
  const [word = "", argument = "", ...rest] = text.split(" ");
  const verb = word.toLowerCase();
  const facility = argument ? argument.toLowerCase() : null;
  if (!verb || verb === "help") return { name: "help" };
  if (rest.length) return { name: "unknown", input: text };
  if (verb === "handover" && (!facility || FACILITY_ID.test(facility))) return { name: "handover", facility };
  if (verb === "actions" && (!facility || FACILITY_ID.test(facility))) return { name: "actions", facility };
  if (verb === "tickets" && (!facility || FACILITY_ID.test(facility))) return { name: "tickets", facility };
  if (verb === "mine" && !argument) return { name: "mine" };
  if (verb === "link" && LINK_CODE.test(argument.toUpperCase())) return { name: "link", code: argument.toUpperCase() };
  return { name: "unknown", input: text };
}

const READ_ONLY_FOOTER = "Read-only. Update actions and tickets and acknowledge handovers in Wattr. Simulated demo facility data.";

export function helpMessage(): ChatMessage {
  return {
    title: "Wattr commands",
    sections: [{
      heading: "What you can ask",
      lines: [
        { text: "handover [facility] — what the next shift would inherit right now, and the last handover" },
        { text: "actions [facility] — open actions, urgent first" },
        { text: "tickets [facility] — open tickets, soonest due first" },
        { text: "mine — open actions you own" },
        { text: "link CODE — link this chat account to Wattr (get a code on the Shift handover page)" },
      ],
    }],
    buttons: [],
    footer: READ_ONLY_FOOTER,
  };
}

export function textMessage(title: string, text: string, button?: { label: string; href: string }): ChatMessage {
  return { title, sections: [{ heading: "", lines: [{ text }] }], buttons: button ? [button] : [], footer: READ_ONLY_FOOTER };
}

export function unknownCommandMessage(input: string): ChatMessage {
  const help = helpMessage();
  return { ...help, title: "Wattr did not recognise that", subtitle: `"${input}" is not a command. Try one of these:` };
}

type LastHandover = {
  shiftLabel: string;
  authorName: string | null;
  issuedAt: string;
  acknowledgedBy: string | null;
  acknowledgedAt: string | null;
} | null;

const time = (iso: string) => new Date(iso).toISOString().slice(11, 16) + " UTC";

export function handoverMessage(input: {
  facilityName: string;
  contents: HandoverContents;
  lastHandover: LastHandover;
  baseUrl: string;
}): ChatMessage {
  const { contents, baseUrl } = input;
  const url = (path: string) => baseUrl + path;
  const last = input.lastHandover;
  return {
    title: `${input.facilityName} shift handover`,
    subtitle: handoverHeadline(contents),
    sections: [
      {
        heading: "Gaps to resolve before the shift changes",
        lines: contents.gaps.map((gap) => ({ text: gap.text, href: url(gap.cite.path), tone: "warn" as const })),
        empty: "None. Every open item has an owner and an update this shift.",
      },
      {
        heading: "Open actions",
        lines: contents.actions.map((action) => ({
          text: `${action.priority === "URGENT" ? "URGENT · " : ""}${action.title} — ${action.owner ?? "no owner"}`,
          href: url(action.cite.path),
        })),
        empty: "No open actions.",
      },
      ...(contents.tickets ? [{
        heading: "Open tickets, soonest due first",
        lines: contents.tickets.map((ticket) => ({
          text: `${ticket.label} · ${ticket.title} — ${ticket.ownerName ?? "no owner"}${ticket.overdue ? " · OVERDUE" : ticket.dueThisShift ? " · due this shift" : ""}`,
          href: url(ticket.cite.path),
          ...(ticket.overdue || ticket.dueThisShift ? { tone: "warn" as const } : {}),
        })),
        empty: "No open tickets.",
      }] : []),
      {
        heading: "Open incidents",
        lines: contents.incidents.map((incident) => ({
          text: `${incident.severity} · ${incident.title}`,
          href: url(incident.cite.path),
        })),
        empty: "No open incidents.",
      },
      {
        heading: "Last handover",
        lines: last ? [{
          text: `${last.shiftLabel} handover from ${last.authorName ?? "unknown"} at ${time(last.issuedAt)} — ${
            last.acknowledgedAt ? `acknowledged by ${last.acknowledgedBy ?? "unknown"} at ${time(last.acknowledgedAt)}` : "not yet acknowledged"
          }`,
          tone: last.acknowledgedAt ? "muted" as const : "warn" as const,
        }] : [],
        empty: "No handover has been issued for this facility yet.",
      },
    ],
    buttons: [{ label: "Open shift handover", href: url(`/facilities/${contents.facilityId}/handover`) }],
    footer: READ_ONLY_FOOTER,
  };
}

export function actionsMessage(input: {
  title: string;
  actions: Array<{ title: string; priority: string; owner: string | null; facilityName?: string; path: string }>;
  baseUrl: string;
  buttonPath: string;
}): ChatMessage {
  return {
    title: input.title,
    subtitle: `${input.actions.length} open`,
    sections: [{
      heading: "Open actions, urgent first",
      lines: input.actions.map((action) => ({
        text: `${action.priority === "URGENT" ? "URGENT · " : ""}${action.title} — ${action.owner ?? "no owner"}${action.facilityName ? ` · ${action.facilityName}` : ""}`,
        href: input.baseUrl + action.path,
      })),
      empty: "Nothing open.",
    }],
    buttons: [{ label: "Open in Wattr", href: input.baseUrl + input.buttonPath }],
    footer: READ_ONLY_FOOTER,
  };
}

export function ticketsMessage(input: {
  title: string;
  tickets: Array<{ label: string; title: string; status: string; owner: string | null; dueText: string; urgent: boolean; path: string }>;
  baseUrl: string;
  buttonPath: string;
}): ChatMessage {
  return {
    title: input.title,
    subtitle: `${input.tickets.length} open`,
    sections: [{
      heading: "Open tickets, soonest due first",
      lines: input.tickets.map((ticket) => ({
        text: `${ticket.label} · ${ticket.title} — ${ticket.status} · ${ticket.owner ?? "no owner"} · ${ticket.dueText}`,
        href: input.baseUrl + ticket.path,
        ...(ticket.urgent ? { tone: "warn" as const } : {}),
      })),
      empty: "No open tickets.",
    }],
    buttons: [{ label: "Open tickets in Wattr", href: input.baseUrl + input.buttonPath }],
    footer: READ_ONLY_FOOTER,
  };
}

function visibleLines(section: ChatSection): ChatLine[] {
  if (!section.lines.length) return section.empty ? [{ text: section.empty, tone: "muted" }] : [];
  if (section.lines.length <= MAX_LINES) return section.lines;
  return [...section.lines.slice(0, MAX_LINES), { text: `…and ${section.lines.length - MAX_LINES} more in Wattr`, tone: "muted" }];
}

const slackEscape = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const slackLink = (line: ChatLine) => {
  const text = slackEscape(line.text);
  const body = line.href ? `<${line.href}|${text.replace(/\|/g, "¦")}>` : text;
  return line.tone === "warn" ? `:warning: ${body}` : line.tone === "muted" ? `_${body}_` : body;
};

/** A Slack slash-command response. Ephemeral: only the person who asked sees it. */
export function toSlackResponse(message: ChatMessage) {
  const blocks: Array<Record<string, unknown>> = [
    { type: "header", text: { type: "plain_text", text: message.title.slice(0, 150), emoji: false } },
  ];
  if (message.subtitle) blocks.push({ type: "context", elements: [{ type: "mrkdwn", text: slackEscape(message.subtitle) }] });
  for (const section of message.sections) {
    const lines = visibleLines(section);
    if (!lines.length) continue;
    const heading = section.heading ? `*${slackEscape(section.heading)}*\n` : "";
    const body = lines.map((line) => (section.heading ? "• " : "") + slackLink(line)).join("\n");
    blocks.push({ type: "section", text: { type: "mrkdwn", text: (heading + body).slice(0, 3000) } });
  }
  if (message.buttons.length) {
    blocks.push({
      type: "actions",
      elements: message.buttons.map((button, index) => ({
        type: "button",
        text: { type: "plain_text", text: button.label.slice(0, 75) },
        url: button.href,
        action_id: `open-${index}`,
      })),
    });
  }
  blocks.push({ type: "context", elements: [{ type: "mrkdwn", text: slackEscape(message.footer) }] });
  return { response_type: "ephemeral", text: message.subtitle ? `${message.title}: ${message.subtitle}` : message.title, blocks };
}

const teamsLine = (line: ChatLine) => {
  // Adaptive Card text is Markdown; keep link text from closing the link.
  const text = line.text.replace(/[[\]]/g, "");
  return line.href ? `[${text}](${line.href})` : text;
};

/** A Teams Adaptive Card (schema 1.4) attachment for a bot or outgoing-webhook reply. */
export function toTeamsCard(message: ChatMessage) {
  const body: Array<Record<string, unknown>> = [
    { type: "TextBlock", text: message.title, size: "Large", weight: "Bolder", wrap: true },
  ];
  if (message.subtitle) body.push({ type: "TextBlock", text: message.subtitle, isSubtle: true, spacing: "None", wrap: true });
  for (const section of message.sections) {
    const lines = visibleLines(section);
    if (!lines.length) continue;
    if (section.heading) body.push({ type: "TextBlock", text: section.heading, weight: "Bolder", spacing: "Medium", wrap: true });
    for (const line of lines) {
      body.push({
        type: "TextBlock",
        text: (section.heading ? "- " : "") + teamsLine(line),
        wrap: true,
        spacing: "Small",
        ...(line.tone === "warn" ? { color: "Warning" } : line.tone === "muted" ? { isSubtle: true } : {}),
      });
    }
  }
  body.push({ type: "TextBlock", text: message.footer, size: "Small", isSubtle: true, spacing: "Medium", wrap: true });
  return {
    contentType: "application/vnd.microsoft.card.adaptive",
    content: {
      $schema: "http://adaptivecards.io/schemas/adaptive-card.json",
      type: "AdaptiveCard",
      version: "1.4",
      body,
      actions: message.buttons.map((button) => ({ type: "Action.OpenUrl", title: button.label, url: button.href })),
    },
  };
}

export function toTeamsReply(message: ChatMessage) {
  return { type: "message", text: message.title, attachments: [toTeamsCard(message)] };
}

export function toPlainText(message: ChatMessage) {
  const out = [message.title];
  if (message.subtitle) out.push(message.subtitle);
  for (const section of message.sections) {
    const lines = visibleLines(section);
    if (!lines.length) continue;
    out.push("");
    if (section.heading) out.push(section.heading);
    for (const line of lines) out.push(`${section.heading ? "- " : ""}${line.text}${line.href ? ` <${line.href}>` : ""}`);
  }
  for (const button of message.buttons) out.push("", `${button.label}: ${button.href}`);
  out.push("", message.footer);
  return out.join("\n");
}
