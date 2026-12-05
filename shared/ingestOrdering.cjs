"use strict";

const INGEST_TICKET_PATH = "/api/ingest/agents/tickets";

function parseIngestOrdering(value) {
  if (value === undefined || value === "legacy") return "legacy";
  if (value === "ticket-v1") return value;
  throw new Error("Ingest ordering must be legacy or ticket-v1");
}

function isIngestTicket(value) {
  return typeof value === "string" && value.length === 32 && /^[0-9a-f]+$/.test(value);
}

module.exports = { INGEST_TICKET_PATH, parseIngestOrdering, isIngestTicket };
