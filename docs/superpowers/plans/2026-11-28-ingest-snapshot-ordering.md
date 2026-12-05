# Server-Ordered Collector Snapshots Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan locally, task by task. Steps use checkbox syntax for tracking.

**Goal:** Prevent stale or duplicate collector deliveries from replacing or refreshing one office's authoritative roster.

**Architecture:** A process-local ticket store orders collection admissions and remembers bounded applied digests. The Express ingest boundary owns authentication, source ownership, validation and publication. The paired collector obtains an opaque ticket before its CLI read in explicitly configured ordered mode.

**Tech Stack:** Node.js, TypeScript, Express, Socket.IO, native fetch, Vitest and Supertest.

**Spec:** [Approved ingest ordering design](../specs/2026-11-28-ingest-snapshot-ordering-design.md).

**Execution:** All three tasks implemented and verified locally. The independent review added regressions for raw child stderr and oversized ordered replies; both failed before the fixes and passed after. Final gates: 2,979 tests, coverage, typecheck, build, installed-package ordered ingest smoke and both dependency audits. No live configuration or deployment changed.

## Global constraints

- `INGEST_ORDERING` and `PIXEL_INGEST_ORDERING`: unset means `legacy`; only explicit `legacy` or `ticket-v1` is accepted. No automatic fallback.
- 128-bit opaque tickets, 60-second monotonic lifetime, 64 records, no process-restart recovery for tickets. Ordering is office-issued attempt order, never wall time or cross-source truth.
- Preserve timing-safe ingest auth, existing pre-parser budgets, 100 KiB / 50 sessions limits, canonical roster validation, CLI ownership and data/socket formats. Neither a no-op nor a rejected submission changes freshness or broadcasts.
- Keep collector snapshot and CLI deadlines at ten seconds each and the ticket request at four seconds. The revised systemd template starts termination after 30 seconds, leaving six seconds of headroom; never retry with a new ticket on old bytes.
- Use an isolated local worktree at `dd0c242`. No push, merge, publish, switch to ordered production mode, or changes to the live office, collector, Gateway or credentials.

## Review focus

- A newer invalid, expired or abandoned attempt must not supersede a valid older attempt.
- An applied-ticket retry after an even newer apply must not refresh state; changed normalized bytes must conflict rather than masquerade as a duplicate.
- Legacy rollback must reject a previously ticketed body, and a restart must reject an old ticket without affecting the new process.
- The new route must share both existing budgets without introducing a broader browser-origin exemption.
- One default timer window must fit the doubled request count; collector timeouts, redirects, mismatched peer responses and dry runs must not cause replay or premature source reads.

### Task 1: Ticket contract and state machine

**Files:** Create `shared/ingestOrdering.cjs`, its `.d.cts` declaration, `server/ingestOrdering.ts` and `server/ingestOrdering.test.ts`. Include the shared CommonJS file in `tsconfig.server.json` so it is copied to the compiled runtime.

**Interfaces:** CommonJS contract exports `INGEST_TICKET_PATH`, `parseIngestOrdering(value)` and `isIngestTicket(value)`. `createIngestOrdering(now?: () => number)` returns `issue(): string | null` and `submit<T>(ticket: string, sessions: readonly CliSession[], apply: () => T)`. Submit returns `{ outcome: "applied", value: T }` or `{ outcome: "duplicate" | "stale" | "invalid-ticket" | "ticket-payload-conflict" }`.

- [ ] Write tests showing A then B issued, B applied then A stale; A can apply while B is pending; repeated applied content is a duplicate, changed content conflicts, and either no-op leaves the application callback untouched.
- [ ] Add tests for exact expiry at 60,000 ms, refusal of live record 65, recovery after expiry, latest-ordinal persistence after older records prune, restart invalidation and an apply callback that throws without consuming the ticket. Pin strict mode and ticket format.
- [ ] Run `npm test -- server/ingestOrdering.test.ts`. Expected RED: ordering module or behavior missing.
- [ ] Implement the bounded store using an injected monotonic clock, cryptographic random tickets, internal issuance ordinals and SHA-256 of the validated session list. Keep claim and application synchronous.
- [ ] Rerun the focused command. Expected GREEN: all ticket tests pass. Commit `feat: add bounded ingest ticket ordering`.

### Task 2: Protected server routes

**Files:** Modify `server/index.ts`; create `server/ingestOrdering.http.test.ts`.

**Interfaces:** `POST /api/ingest/agents/tickets` returns 201 with `{ ticket }` and no-store; `POST /api/ingest/agents` accepts `ticket` only in ticket-v1 mode and emits the spec's applied, stale, duplicate and conflict JSON.

- [ ] Write an HTTP race test: newer valid snapshot applied, delayed old and duplicate return 200 no-ops; assert roster, freshness and exactly one `agents:update`. Exercise empty replacement, invalid-then-corrected payload, unchanged legacy success, mode mismatches and pre-restart ticket rejection.
- [ ] Add real HTTP checks for auth, CLI ownership, shared pre-parser counters across the two routes, and eight authenticated calls under the normal ten-call budget. Assert an unrelated mutation still enforces Origin.
- [ ] Run `npm test -- server/ingestOrdering.http.test.ts`. Expected RED: ordered route missing or server accepts legacy in ordered mode.
- [ ] Wire ticket issuance behind the same auth/rate/ownership boundary. Validate before applying; publish and update freshness only after a new accepted snapshot. Reject ticket-bearing legacy requests; preserve existing legacy response.
- [ ] Run `npm test -- server/ingestOrdering.http.test.ts server/dataSource.http.test.ts server/rateLimit.test.ts server/ingestSessions.test.ts`. Expected GREEN. Commit `feat: enforce opt-in snapshot ordering at ingest`.

### Task 3: Collector and operator rollout

**Files:** Modify `collector/push-pixel-agents.mjs`, `collector/push-pixel-agents.test.mjs`, `collector/.env.collector.example`, `collector/README.md`, `.env.example`, `docs/configuration.md` and `package.json` if needed to ship the shared contract. Extend `scripts/smoke-package.mjs` with a synthetic paired ordered flow.

**Interfaces:** Keep `runCollector` and legacy defaults. Ordered calls use the shared ticket path and validate both new responses; `postSnapshot` uses the existing path, optional ticket in the body, and existing deadline.

- [ ] Add collector tests that observe ticket-before-CLI-before-snapshot, no transport in ordered dry run, no CLI on bad ticket, sanitized rejection, no fallback on HTTP error or wrong response shape, and correct skip output. Cover prefix paths, redirect refusal and both HTTP deadlines.
- [ ] Run `npm test -- collector/push-pixel-agents.test.mjs`. Expected RED: ordered mode omits the ticket exchange.
- [ ] Implement bounded ticket acquisition, strict mode and response checks, and outcome-specific output. Document rollout, rollback, default and custom budget considerations, and the one-authoritative-source limit. Package both server and collector dependencies.
- [ ] Run `npm test -- collector/push-pixel-agents.test.mjs`, then `npm run build && npm run test:package`. Expected GREEN: paired installed ordered flow applies one snapshot and safely skips a late one.
- [ ] Run `npm run typecheck`, `npm test`, `npm run test:coverage`, both repository audit gates, and `git diff --check`. Expected GREEN. Commit `feat: collect and submit ordered ingest snapshots`.
