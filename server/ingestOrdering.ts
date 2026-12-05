import { createHash, randomBytes } from "node:crypto";
import { performance } from "node:perf_hooks";
import type { CliSession } from "./ingestSessions";

const TICKET_LIFETIME_MS = 60_000;
const TICKET_CAPACITY = 64;

interface TicketRecord {
  ordinal: bigint;
  expiresAt: number;
  appliedDigest?: string;
}

type SubmitResult<T> =
  | { outcome: "applied"; value: T }
  | { outcome: "duplicate" | "stale" | "invalid-ticket" | "ticket-payload-conflict" };

export function createIngestOrdering(now: () => number = () => performance.now()) {
  const tickets = new Map<string, TicketRecord>();
  let issued = 0n;
  let lastApplied = 0n;

  function prune(at: number): void {
    for (const [ticket, record] of tickets) {
      if (record.expiresAt <= at) tickets.delete(ticket);
    }
  }

  return {
    issue(): string | null {
      const at = now();
      prune(at);
      if (tickets.size >= TICKET_CAPACITY) return null;
      const ticket = randomBytes(16).toString("hex");
      if (tickets.has(ticket)) return null;
      tickets.set(ticket, { ordinal: ++issued, expiresAt: at + TICKET_LIFETIME_MS });
      return ticket;
    },

    // Caller supplies the normalized session list and a synchronous roster replacement.
    submit<T>(ticket: string, sessions: readonly CliSession[], apply: () => T): SubmitResult<T> {
      prune(now());
      const record = tickets.get(ticket);
      if (!record) return { outcome: "invalid-ticket" };
      if (record.appliedDigest === undefined && record.ordinal <= lastApplied) return { outcome: "stale" };
      const digest = createHash("sha256").update(JSON.stringify(sessions)).digest("hex");
      if (record.appliedDigest !== undefined) {
        return { outcome: record.appliedDigest === digest ? "duplicate" : "ticket-payload-conflict" };
      }
      const value = apply();
      record.appliedDigest = digest;
      lastApplied = record.ordinal;
      return { outcome: "applied", value };
    },
  };
}
