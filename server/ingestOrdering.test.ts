import { describe, expect, it } from "vitest";
import { isIngestTicket, parseIngestOrdering } from "../shared/ingestOrdering.cjs";
import { createIngestOrdering } from "./ingestOrdering";

const older = [{ key: "agent:main:main", agentId: "main", model: "old" }];
const newer = [{ key: "agent:main:main", agentId: "main", model: "new" }];
const mustNotApply = () => { throw new Error("unexpected snapshot application"); };

describe("ingest ticket ordering", () => {
  it("uses explicit modes and canonical ticket syntax", () => {
    expect(parseIngestOrdering(undefined)).toBe("legacy");
    expect(parseIngestOrdering("legacy")).toBe("legacy");
    expect(parseIngestOrdering("ticket-v1")).toBe("ticket-v1");
    for (const bad of ["", "Ticket-V1", " ticket-v1", null]) {
      expect(() => parseIngestOrdering(bad)).toThrow();
    }
    const ticket = createIngestOrdering().issue();
    expect(ticket).toMatch(/^[0-9a-f]{32}$/);
    expect(isIngestTicket(ticket)).toBe(true);
    expect(isIngestTicket("0".repeat(32) + "\n")).toBe(false);
    expect(isIngestTicket("E".repeat(32))).toBe(false);
  });

  it("fences a delayed older snapshot after the newer attempt applies", () => {
    const ordering = createIngestOrdering();
    const first = ordering.issue()!;
    const second = ordering.issue()!;
    expect(first).not.toBe(second);
    expect(ordering.submit(second, newer, () => "new roster")).toEqual({ outcome: "applied", value: "new roster" });
    expect(ordering.submit(first, older, mustNotApply)).toEqual({ outcome: "stale" });
  });

  it("allows earlier work to apply while a newer ticket is pending or fails to apply", () => {
    const ordering = createIngestOrdering();
    const first = ordering.issue()!;
    const second = ordering.issue()!;
    expect(() => ordering.submit(second, newer, () => { throw Error("mapping failed"); })).toThrow("mapping failed");
    expect(ordering.submit(first, older, () => 1)).toEqual({ outcome: "applied", value: 1 });
    expect(ordering.submit(second, newer, () => 2)).toEqual({ outcome: "applied", value: 2 });
  });

  it("does not rewind the applied ordinal on duplicate, conflicting, or stale deliveries", () => {
    const ordering = createIngestOrdering();
    const first = ordering.issue()!;
    const pending = ordering.issue()!;
    const intermediate = ordering.issue()!;
    const latest = ordering.issue()!;
    ordering.submit(first, older, () => {});
    ordering.submit(latest, newer, () => {});
    expect(ordering.submit(first, [{ ...older[0]! }], mustNotApply)).toEqual({ outcome: "duplicate" });
    expect(ordering.submit(pending, older, mustNotApply)).toEqual({ outcome: "stale" });
    expect(ordering.submit(intermediate, older, mustNotApply)).toEqual({ outcome: "stale" });
    expect(ordering.submit(first, newer, mustNotApply)).toEqual({ outcome: "ticket-payload-conflict" });
    expect(ordering.submit(pending, older, mustNotApply)).toEqual({ outcome: "stale" });
    expect(ordering.submit(intermediate, older, mustNotApply)).toEqual({ outcome: "stale" });
    expect(ordering.submit(latest, newer, mustNotApply)).toEqual({ outcome: "duplicate" });
  });

  it("does not evict live tickets at capacity and accepts new attempts after exact expiry", () => {
    let elapsed = 0;
    const ordering = createIngestOrdering(() => elapsed);
    const tickets = Array.from({ length: 64 }, () => ordering.issue());
    expect(new Set(tickets).size).toBe(64);
    expect(tickets.every(isIngestTicket)).toBe(true);
    expect(ordering.issue()).toBeNull();
    elapsed = 59_999;
    expect(ordering.submit(tickets[0]!, [], () => undefined).outcome).toBe("applied");
    expect(ordering.issue()).toBeNull();
    elapsed = 60_000;
    const next = ordering.issue()!;
    expect(isIngestTicket(next)).toBe(true);
    expect(ordering.submit(next, [], () => undefined).outcome).toBe("applied");
  });

  it("rejects an expired submission without waiting for another issuance", () => {
    let elapsed = 0;
    const ordering = createIngestOrdering(() => elapsed);
    const ticket = ordering.issue()!;
    elapsed = 60_000;
    expect(ordering.submit(ticket, [], mustNotApply)).toEqual({ outcome: "invalid-ticket" });
  });

  it("rejects a previous-process ticket before accepting a fresh one", () => {
    const oldTicket = createIngestOrdering(() => 0).issue()!;
    const restarted = createIngestOrdering(() => 0);
    expect(restarted.submit(oldTicket, older, mustNotApply)).toEqual({ outcome: "invalid-ticket" });
    expect(restarted.submit(restarted.issue()!, newer, () => undefined).outcome).toBe("applied");
  });
});
