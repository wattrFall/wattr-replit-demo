# Shift handover and the Teams/Slack bot

## Why

In discovery interviews, people kept pointing at what happens between shifts rather than at monitoring itself:

- An Oracle data-centre manager said the key is handing over ongoing issues and outstanding actions.
- An Equinix operations engineer said handover is mostly verbal.
- A Schneider DCE site had already fixed alarm reach, so routing alerts is not where Wattr adds value.
- Equinix project staff do their coordination in Microsoft Teams. They warned that putting every system into one platform makes it a single point of failure.

So this feature keeps the record of what carries over between shifts and surfaces it in the chat tools teams already use. It does not replace the site's own handover procedure or its monitoring.

## What it does

**Shift handover page** (`/facilities/:id/handover`, **Shift handover** in the sidebar):

- **Open actions**: work that must survive the shift change. Each action can have an owner, a priority, and a link to an incident, a recommendation or an asset. Every note, reassignment, close or reopen is appended to the action's history, which the database keeps immutable. Closing an action requires a note saying how it ended.
- **Next handover**: what the next shift would inherit right now. Every line links to its source record. **Gaps** flags what most often gets lost:
  - an open incident with no follow-up action
  - a deferred recommendation with no follow-up action
  - an action with no owner
  - an action nobody updated this shift
- **Issue handover**: freezes that list as it stands. The incoming engineer acknowledges it once, optionally with a note. The author cannot acknowledge their own handover, and if the handover names an incoming engineer, only that person can. Apart from that single acknowledgement, the database rejects any edit or delete.
- **Incidents** have an "Add follow-up action" button that opens a new action already linked to the incident.

Reading needs a view grant on the facility. Changing anything needs an Operator or Engineer seat.

**Chat bot** (read-only):

| Command | Reply |
| --- | --- |
| `handover [facility]` | Gaps, open actions, open incidents and the status of the last handover |
| `actions [facility]` | Open actions, urgent first |
| `mine` | Open actions you own, across your facilities |
| `link CODE` | Links this chat account to your Wattr account |
| `help` | The command list |

The bot answers as the Wattr user the chat account is linked to, and that user's facility access is checked again on every message. It has no commands that change anything. Updates and acknowledgements happen in Wattr, which the bot links back to. Slack replies are ephemeral, so only the person who asked sees them. The **Teams and Slack** panel on the page runs the same commands as you and shows the exact payload each platform would receive, so you can demo the bot without connecting either one.

## Connecting Slack

1. Create a Slack app and add a slash command `/wattr` with the request URL `https://<your-wattr-host>/api/integrations/slack/commands`.
2. Set `SLACK_SIGNING_SECRET` to the app's signing secret. Requests are verified with Slack's v0 signature and rejected if they are more than five minutes old.
3. Set `PUBLIC_APP_URL` (for example `https://wattr.example.com`) so links in replies point at the right host.
4. Each person gets a code from **Shift handover → Link a chat account** and sends `/wattr link CODE` within ten minutes. A code works once, and only its hash is stored.

## Connecting Microsoft Teams

1. In the team, add an outgoing webhook named `Wattr` with the callback URL `https://<your-wattr-host>/api/integrations/teams/messages`.
2. Set `TEAMS_OUTGOING_WEBHOOK_SECRET` to the security token Teams shows. Requests are verified with Teams' HMAC signature.
3. People mention the bot: `@Wattr handover`, then `@Wattr link CODE` to link their account.

An outgoing webhook replies in the channel, so everyone in that channel sees the answer. To get private replies and proactive posts (for example, posting the handover when it is issued), move to a registered Teams bot (Azure Bot Service). The message format (`toTeamsCard` in `src/lib/handover/chat.ts`) stays the same.

## Demo data

A clean install seeds a night-shift handover for SFO-01 from "Priya N. (night lead, demo)". It has three open actions that between them show the gap types; the demo labels them as demo records. Any Operator can acknowledge it. To make it available to acknowledge again before the next demo:

```sh
npm run demo:reset-handover
```

This removes only the seeded demo records. Handovers and actions people entered are kept.

## Limits

- Deferred recommendations are found from operator decisions. Open incidents use their stored status, not the replay clock.
- Without an earlier handover, "this shift" means the last twelve hours.
- Names fall back to `User xxxx` for anyone who still has the default "Wattr User" display name.
- There are no push notifications yet: the bot only answers when asked.
