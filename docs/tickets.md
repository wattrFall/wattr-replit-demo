# Tickets

One operations workflow, raised in Wattr or straight from a message, with a due time, the customer's permission where it's needed, and its own discussion thread.

## Why

In discovery interviews:

- An Equinix operations engineer described three ticket types: **interconnection** (at least 5 days), **remote hands** (about 1 day) and **trouble tickets** at three severity levels. His troubleshooting runs: verify on site → confirm with the customer → get permission → test, clean or reseat → escalate or close. Opening a customer's rack without a ticket counts as a security incident.
- The same engineer said customers add site engineers to group chats to get around the ticket portal, so requests live in chat and get lost. The portal is hard to use on a phone and shows one ticket at a time.
- An adviser agreed that fragmented ticketing is a real gap, but warned against a generic "Jira for data centres": start from one workflow and one permissions model.

So this covers those three ticket types and nothing broader. The most useful part is turning a message into a ticket in one step, so a request made in chat becomes a tracked piece of work.

## What it does

Open **Tickets** in a facility's sidebar.

- **Queue:** filter by Open, Mine, Due soon (overdue or due within 4 hours) and Done, and by type. Each row shows the owner, whether the request came from a guest, whether customer permission is still needed, and the time left. On a wide screen the queue and the open ticket sit side by side; on a phone, the ticket fills the screen and **All tickets** goes back to the same place in the queue.
- **Ticket:** requester, owner, due time, customer permission, linked asset and incident, the description, and a history that can't be edited. Operators and engineers can change the status, assign it (or "Take it"), add notes, and record permission.
- **Statuses:** New → In progress ⇄ Waiting on customer → Resolved → Closed, or Cancelled. A resolved ticket can be reopened. Resolving or cancelling needs a note saying why.
- **Due times** are set when the ticket is created:

| Type | Due |
| --- | --- |
| Trouble, severity 1 / 2 / 3 | 4 hours / 24 hours / 3 days |
| Remote hands | 24 hours |
| Interconnection | 5 days |

Remote hands and interconnection follow what the operations engineer described. The trouble ticket targets are demonstration values; set your site's own in `TARGET_HOURS` in [src/lib/tickets/tickets.ts](../src/lib/tickets/tickets.ts).

- **Customer permission:** a ticket marked "Needs the customer's permission" can't move to In progress until permission is recorded. The database enforces this as well. The default is on for remote hands, interconnection and anything on a rack. The guest who asked can give permission from the ticket thread. Otherwise an operator or engineer records it and says how it was given (for example, "confirmed by phone at 10:05").
- **Discussion:** every ticket gets a record thread in Messages, with a ticket banner showing status, due time and owner.

### From a message

Hover over a message (on a phone the button is always visible) and choose **Create ticket**. A panel opens with:

- **Title:** the message's first sentence.
- **Description:** the message quoted, with an option to also quote the 3 messages before it.
- **Requester:** the message's author. A guest is shown by the label staff gave them.
- **Asset:** picked up from IDs or names in the text (`CDU-03`, `Rack A01`, `chiller 01`).
- **Type and severity:** guessed from keywords, with the reason shown. "cross-connect" suggests interconnection; "reseat", "power cycle" or "blanking panels" suggest remote hands; "smoke", "leak" or "outage" suggest a severity 1 trouble ticket; "alarm", "fault" or "tripped" suggest severity 2. The rules are fixed keyword matches, not AI.
- **Add the guest to the ticket's thread:** offered when the author is a guest still in the conversation, so they can follow progress and give permission.

Nothing is created until the person checks the fields and clicks **Create ticket**. The message then shows a `TKT-0042 · status` link, and the ticket links back to the message. One message can become only one ticket.

### Elsewhere

- **Shift handover** lists open tickets, soonest due first, and adds gaps for tickets that are overdue, due before the next shift ends (12 hours), or have no owner.
- **Incident page:** **Create ticket** opens a new ticket linked to that incident.
- **Teams/Slack bot:** `tickets [facility]` lists open tickets, read-only, with links back.

## Who can do what

| | Create, assign, change status, add notes | Record permission | See the ticket |
| --- | --- | --- | --- |
| Operator or Engineer on the facility | Yes | Yes, saying how it was given | Every ticket on the facility |
| Viewer | No | No | Every ticket on the facility |
| Guest who asked (their message became the ticket) | No | Yes, their own ticket | That ticket only, while they're in its thread |
| Anyone else | No | No | No (404) |

- A message becomes a ticket only if the person creating it can read that conversation. Someone outside a direct message can't turn it into a ticket, even with its ID.
- The requester comes from the message on the server, never from the request.
- A ticket is visible to everyone on the facility, including one made from a direct message. The form says so before anything is created.
- Guests never see where their ticket came from (another conversation's name or link).
- Removing a guest from the ticket's thread ends their view of the ticket at once.

## Security

- **Encrypted at rest.** Descriptions and notes are encrypted with the same key and scheme as messages (AES-256-GCM, bound to the ticket and field). Titles stay readable so the queue, handover and chat bot can show them. Don't put anything in a title you wouldn't put in a chat bot reply.
- **Append-only history.** `ticket_events` rejects updates, deletes and truncation. Adding a guest to a ticket thread is written to `messaging_audit_records` as `GUEST_ADDED`.
- **Rate limit:** 20 tickets per person per minute.
- `external_ref` is reserved for a ServiceNow or Jira Service Management reference. Nothing is synced yet.

## Demo data

A clean install seeds three SFO-01 tickets:
- **Trouble, sev 2:** from the CoolFlow guest's message on inc-204, in progress, with the guest following it.
- **Remote hands:** from the night lead's Row 14 message, with no owner, waiting on the customer's permission.
- **Interconnection:** raised directly, due within the next shift.

Sign in as `demo-oem-guest` and open `/guest` to see the guest's view.

## Limits and next steps

- No sync with ServiceNow or Jira Service Management yet.
- The due time doesn't pause while a ticket waits on the customer.
- Guests can't request tickets themselves; staff turn their messages into tickets.
- No attachments or photos, and no turning voice notes into tickets.
- Open actions (shift handover) and tickets overlap for internal follow-ups. Decide which is the record for work that has no customer.
