export const INGEST_TICKET_PATH: "/api/ingest/agents/tickets";
export function parseIngestOrdering(value: unknown): "legacy" | "ticket-v1";
export function isIngestTicket(value: unknown): value is string;
