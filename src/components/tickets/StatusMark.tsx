import { STATUS_LABELS, type TicketStatus } from "@/lib/tickets/tickets";

/** Where a ticket stands, as one small mark: empty, half, paused, done. */
export function StatusMark({ status, size = 16 }: { status: TicketStatus; size?: number }) {
  return <svg className={`status-mark ${status.toLowerCase()}`} width={size} height={size} viewBox="0 0 16 16" role="img" aria-label={STATUS_LABELS[status]}>
    <circle cx="8" cy="8" r="6.25"/>
    {status === "IN_PROGRESS" && <path className="fill" d="M8 4.25a3.75 3.75 0 0 1 0 7.5z"/>}
    {status === "WAITING_ON_CUSTOMER" && <path d="M6.4 6v4M9.6 6v4"/>}
    {(status === "RESOLVED" || status === "CLOSED") && <path d="m5.3 8.2 1.9 1.9 3.6-3.9"/>}
    {status === "CANCELLED" && <path d="m6 6 4 4m0-4-4 4"/>}
  </svg>;
}
