# Messages

Secure messaging between the people who run a facility, with a way to bring in the outside parties they depend on.

## Why

In discovery interviews, an Equinix operations engineer described customers pulling site engineers into WhatsApp groups to get around the ticket portal, and a gap in what operations and facilities staff can see of each other's work. Messages gives that traffic a home that is tied to the facility's records and controlled by the facility.

It is meant to sit alongside Teams and email, not replace them. Equinix project staff said Teams works for them and warned that moving all communication onto one platform makes it a single point of failure.

## What it does

Open **Messages** in a facility's sidebar.

| Conversation | Who can read and post |
| --- | --- |
| **Facility channel** (one per facility) | Everyone with a view grant on the facility, plus any invited guests |
| **Record threads**: one per incident, action, handover or ticket, started with **Discuss** on the incident page or on an action, or when a ticket is created | Everyone with a view grant, plus any invited guests |
| **Direct messages**: one per pair of people | Those two people only |
| **Groups**: up to 21 people, optionally named | Members only. Any member can add someone else who has access to the facility |

**Guests** are a customer's technical contact, a vendor or an OEM engineer:

- An Operator or Engineer creates an invitation link from **People** in a group, the channel or a record thread. Guests can't be invited into direct messages.
- The link works once and expires after 72 hours. The guest signs in, or creates an account, and lands on `/guest`.
- On `/guest` they see only the conversations they were invited into: no cockpit, no other conversations, no people directory. Their messages are labelled as coming from a guest.
- An Operator or Engineer can remove a guest at any time. Their access ends on their next request, and any unused invitations to that conversation stop working.

Operators and engineers can turn any message into a ticket with **Create ticket**; the message then links to it. See [tickets.md](tickets.md).

Inside a conversation, staff messages turn incident and recommendation IDs (`inc-204`, `rec-17`) into links. A record thread links back to its record. New messages appear within about 4 seconds, and the conversation list refreshes every 10 seconds.

## Security

- **Encrypted at rest.** Wattr encrypts each message body with AES-256-GCM before storing it, using a fresh random IV per message. The message ID and conversation ID are bound into the encryption, so a stored body copied onto another row fails to decrypt. Only ciphertext is stored in the database.
- **Not end-to-end encrypted.** The Wattr server holds the key and can read messages. That is what lets it check access on every request; the interface says so.
- **Access is checked on every request.** Conversations you can't reach return 404, the same as conversations that don't exist. Guest routes run before the staff-only middleware and confirm guest membership for each conversation.
- **Append-only history.** Messages can't be edited or deleted; database triggers reject any update, delete or truncate. Changes to who can read what are written to `messaging_audit_records`: conversation created, member added, guest invited, guest joined, guest removed.
- **Invitation tokens** are 24 random bytes. Only their SHA-256 hash is stored.
- **Rate limit:** 30 messages per person per minute.

### The key

| Environment | Key |
| --- | --- |
| Production | Set `MESSAGE_ENCRYPTION_KEY` to 32 random bytes in base64 (`openssl rand -base64 32`). Without it, messaging returns 503 and no demo conversations are seeded. |
| Development and tests | Derived from `SESSION_SECRET`, so local messages survive restarts. |

Messages written under one key can't be read with another. The interface shows those messages as unreadable rather than failing. Key rotation isn't built yet: changing the key makes earlier messages unreadable.

## Demo data

A clean install seeds two SFO-01 conversations:
- the **SFO-01 team** channel
- a thread on **inc-204**, with a cooling vendor ("Ahmed R., CoolFlow OEM (demo)") in it as a guest

To see the guest's view locally, sign in with the test identity `demo-oem-guest` and open `/guest`.

## Limits and next steps

- No attachments yet. Photos would matter for technicians.
- No push notifications. A link to Teams/Slack, so a new message in a record thread reaches the right people, would build on the existing chat bot.
- No search, and no key rotation.
- Guests can't be bound to a particular email address: anyone holding the link before it is used can accept it. Send links through a channel you trust.
- In the development preview, any signed-in account is admitted to the cockpit as a viewer (existing demo policy). Guest-only access applies in production.
