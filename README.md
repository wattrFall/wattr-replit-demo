# Wattr Operator Cockpit

An operator-grade synthetic decision cockpit for AI/HPC thermal operations. It connects workload intent, electrical power, heat, cooling response, forecast risk, safety-checked advisory review, and an immutable operator audit record.

The original interactive cooling sandbox remains available at `/demo/sandbox`. All operating values and outcomes are illustrative and must not be presented as measured facility performance or closed-loop control.

## Start coding

```sh
npm ci
npm run dev
```

The development server exposes the React application and authenticated API on port 5000.

## Checks

```sh
npm run check
npm run demo:validate
npm run build
```

## Shift handover and chat

Open actions, frozen shift handovers with a once-only acknowledgement, and a read-only Teams/Slack bot. See [docs/shift-handover.md](docs/shift-handover.md) for setup (`SLACK_SIGNING_SECRET`, `TEAMS_OUTGOING_WEBHOOK_SECRET`, `PUBLIC_APP_URL`) and `npm run demo:reset-handover`.

## Messages

Facility channel, threads on incidents and actions, direct messages and groups, plus guests (customer contacts, vendors) invited into one conversation. Encrypted at rest; set `MESSAGE_ENCRYPTION_KEY` in production. See [docs/messaging.md](docs/messaging.md).

## Tickets

Trouble (severity 1–3), remote hands and interconnection tickets with due times, customer permission before work on customer equipment, and a discussion thread each. Any message can become a ticket in one step, and the guest who asked can follow it. See [docs/tickets.md](docs/tickets.md).

## Tester environment

An invite-only, sample-data copy runs on Cloudflare behind an emailed sign-in code. See [deploy/cloudflare/README.md](deploy/cloudflare/README.md).

## Runtime foundations

- Clerk provides the operator session.
- PostgreSQL persists app-level roles, facility permissions, model versions, preferences, and audit records.
- `database/schema.sql` documents the development schema applied through Replit's managed database workflow.
