// @vitest-environment node
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import request from "supertest";
import { afterEach, describe, expect, it, vi } from "vitest";

const snapshotPath = "/api/ingest/agents";
const ticketPath = "/api/ingest/agents/tickets";
const auth = "Bearer synthetic-ingest-fixture-342";
const sessions = (model: string) => [{ key: "agent:main:main", agentId: "main", model, modelProvider: "fixture" }];
const instances: (typeof import("./index"))[] = [];
const directories: string[] = [];

async function office(options: { ordering?: "legacy" | "ticket-v1"; source?: "ingest" | "cli"; budget?: string; preAuth?: string; configured?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "pixel-ingest-order-"));
  directories.push(dir);
  vi.stubEnv("DATA_DIR", dir);
  vi.stubEnv("DATA_SOURCE", options.source ?? "ingest");
  vi.stubEnv("INGEST_ORDERING", options.ordering ?? "ticket-v1");
  vi.stubEnv("INGEST_API_TOKEN", options.configured === false ? "" : auth.slice(7));
  vi.stubEnv("RATE_LIMIT_MAX", options.budget);
  vi.stubEnv("PRE_AUTH_RATE_LIMIT_MAX", options.preAuth ?? "5");
  vi.stubEnv("NODE_ENV", "production");
  vi.stubEnv("CORS_ORIGIN", "https://pixel.test");
  vi.stubEnv("OPENCLAW_GATEWAY_URL", undefined);
  vi.resetModules();
  const instance = await import("./index");
  instances.push(instance);
  const http = request(instance.app);
  const issue = async (): Promise<string> => {
    const response = await http.post(ticketPath).set("Authorization", auth)
      .expect(201).expect("Cache-Control", "no-store");
    expect(response.body.ticket).toMatch(/^[0-9a-f]{32}$/);
    return response.body.ticket;
  };
  const submit = (body: object) => http.post(snapshotPath).set("Authorization", auth).send(body);
  return { http, issue, submit, io: instance.io };
}

afterEach(async () => {
  vi.restoreAllMocks();
  for (const instance of instances.splice(0)) await instance.io.close();
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true });
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe("server-ordered ingest", () => {
  it("preserves the newer public roster, ingest time and broadcast count on late delivery and retry", async () => {
    const { http, issue, submit, io } = await office();
    const { logger } = await import("./logger");
    const info = vi.spyOn(logger, "info");
    const warn = vi.spyOn(logger, "warn");
    const broadcasts = vi.spyOn(io, "emit");
    const earlier = await issue();
    const later = await issue();
    const clock = vi.spyOn(Date, "now").mockReturnValue(1_800_000_000_000);
    await submit({ ticket: later, sessions: sessions("new"), generatedAt: "2000-01-01T00:00:00Z" })
      .expect(200).expect(({ body }) => expect(body).toMatchObject({ ok: true, outcome: "applied", received: 1 }));
    const appliedRoster = (await http.get("/api/agents").expect(200)).body;
    expect(appliedRoster.agents).toEqual(expect.arrayContaining([expect.objectContaining({ id: "main", model: "fixture/new" })]));
    clock.mockReturnValue(1_800_000_001_000);
    await submit({ ticket: earlier, sessions: sessions("old"), generatedAt: "9999-01-01T00:00:00Z" })
      .expect(200).expect({ ok: true, outcome: "stale" });
    await submit({ ticket: later, sessions: [{ model: "new", modelProvider: "fixture", agentId: "main", key: "agent:main:main" }] })
      .expect(200).expect({ ok: true, outcome: "duplicate" });
    await submit({ ticket: later, sessions: sessions("changed") })
      .expect(409).expect(({ body }) => expect(body.code).toBe("ticket-payload-conflict"));
    await http.get("/api/agents").expect(200).expect(appliedRoster);
    await http.get("/api/status").expect(200).expect(({ body }) => expect(body.lastIngestAt).toBe(1_800_000_000_000));
    expect(broadcasts.mock.calls.filter(([event]) => event === "agents:update")).toHaveLength(1);
    expect(info).toHaveBeenCalledWith({ subsystem: "ingest", outcome: "stale" }, "ingest snapshot skipped");
    expect(info).toHaveBeenCalledWith({ subsystem: "ingest", outcome: "duplicate" }, "ingest snapshot skipped");
    expect(warn).toHaveBeenCalledWith({ subsystem: "ingest", outcome: "ticket-payload-conflict" }, "ingest snapshot rejected");
  });

  it("keeps tickets usable after invalid payloads and applies an explicitly empty snapshot", async () => {
    const { http, issue, submit } = await office();
    const earlier = await issue();
    const later = await issue();
    await submit({ ticket: later, sessions: [{ agentId: "bad" }] }).expect(400);
    await submit({ ticket: earlier, sessions: sessions("present") }).expect(200);
    await submit({ ticket: later, sessions: [] }).expect(200)
      .expect(({ body }) => expect(body).toMatchObject({ outcome: "applied", received: 0 }));
    await http.get("/api/agents").expect(200)
      .expect(({ body }) => expect(body.agents.find((agent: { id: string }) => agent.id === "main")?.model).not.toBe("fixture/present"));
  });

  it("rejects missing, malformed and unknown tickets without changing the last good snapshot", async () => {
    const { http, issue, submit, io } = await office();
    const broadcasts = vi.spyOn(io, "emit");
    const ticket = await issue();
    const appliedAt = 1_800_000_000_000;
    const clock = vi.spyOn(Date, "now").mockReturnValue(appliedAt);
    await submit({ ticket, sessions: sessions("present") }).expect(200);
    const roster = (await http.get("/api/agents").expect(200)).body;
    expect(roster.agents).toEqual(expect.arrayContaining([expect.objectContaining({ id: "main", model: "fixture/present" })]));
    clock.mockReturnValue(appliedAt + 1_000);
    for (const [rejectedTicket, status, code] of [
      [undefined, 400, "malformed-ticket"],
      ["0".repeat(32) + "\n", 400, "malformed-ticket"],
      ["0".repeat(32), 409, "invalid-ticket"],
    ] as const) {
      await submit({ sessions: [], ticket: rejectedTicket }).expect(status)
        .expect(({ body }) => expect(body.code).toBe(code));
      await http.get("/api/agents").expect(200).expect(roster);
      await http.get("/api/status").expect(200).expect(({ body }) => expect(body.lastIngestAt).toBe(appliedAt));
      expect(broadcasts.mock.calls.filter(([event]) => event === "agents:update")).toHaveLength(1);
    }
  });

  it("keeps legacy acceptance and rejects ticket issuance and delayed ordered deliveries after rollback", async () => {
    const original = await office();
    const ticket = await original.issue();
    const { http, submit } = await office({ ordering: "legacy" });
    await http.post(ticketPath).set("Authorization", auth).expect(409)
      .expect(({ body }) => expect(body.code).toBe("ordering-disabled"));
    await submit({ sessions: [], ticket }).expect(409)
      .expect(({ body }) => expect(body.code).toBe("ordering-disabled"));
    await submit({ sessions: [] }).expect(200)
      .expect(({ body }) => expect(body).toEqual({ ok: true, received: 0, agents: expect.any(Number) }));
  });

  it("rejects a prior-process ticket and accepts a fresh collection", async () => {
    const oldTicket = await (await office()).issue();
    const { http, issue, submit } = await office();
    await submit({ ticket: oldTicket, sessions: [] }).expect(409)
      .expect(({ body }) => expect(body.code).toBe("invalid-ticket"));
    await http.get("/api/status").expect(200).expect(({ body }) => expect(body.lastIngestAt).toBeNull());
    await submit({ ticket: await issue(), sessions: [] }).expect(200);
  });

  it("authenticates and enforces CLI ownership on the ticket route", async () => {
    const { http, submit } = await office({ source: "cli" });
    await http.post(ticketPath).expect(401);
    await http.post(ticketPath).set("Authorization", auth).expect(409)
      .expect({ error: "Ingest unavailable while CLI polling is active" });
    await submit({ sessions: [] }).expect(409);
  });

  it("preserves the no-token response before parsing the ticket request", async () => {
    const { http } = await office({ configured: false });
    await http.post(ticketPath).type("json").send("{").expect(501);
    await http.post(ticketPath + "/other").expect(403);
  });

  it("shares the pre-auth budget and does not exempt unrelated paths from Origin checks", async () => {
    const { http } = await office({ preAuth: "1" });
    await http.post(snapshotPath).expect(401);
    await http.post(ticketPath).type("json").send("{").expect(429);
    await http.post(ticketPath + "/other").set("Authorization", auth).expect(403);
  });

  it.each([false, true])("keeps unrelated routes out of the ingest budget (authenticated: %s)", async (authenticated) => {
    const { http } = await office({ preAuth: "1", budget: "1" });
    const unrelated = http.post(ticketPath + "/other");
    if (authenticated) unrelated.set("Authorization", auth);
    await unrelated.expect(403);
    const ticketRequest = http.post(ticketPath);
    if (authenticated) ticketRequest.set("Authorization", auth);
    await ticketRequest.expect(authenticated ? 201 : 401);
  });

  it("shares the authenticated budget across ticket issuance and snapshot parsing", async () => {
    const { http, issue, submit } = await office({ budget: "2" });
    const ticket = await issue();
    await submit({ ticket, sessions: [] }).expect(200);
    await http.post(ticketPath).set("Authorization", auth).type("json").send("{").expect(429);
    await http.post(snapshotPath).set("Authorization", auth).type("json").send("{").expect(429);
  });

  it.each([snapshotPath, ticketPath])("keeps the normal Origin requirement for non-POST writes at %s", async (path) => {
    const { http } = await office();
    await http.put(path).expect(403);
    await http.patch(path).expect(403);
    await http.delete(path).expect(403);
  });

  it("uses the same collector admission for Express path aliases", async () => {
    const { http } = await office({ budget: "2" });
    const { body: { ticket } } = await http.post(ticketPath.toUpperCase()).set("Authorization", auth).expect(201);
    await http.post(`${snapshotPath}/`).set("Authorization", auth)
      .send({ ticket, sessions: [] }).expect(200).expect(({ body }) => expect(body.outcome).toBe("applied"));
    await http.post(ticketPath).set("Authorization", auth).expect(429);
  });

  it("keeps a rolling shared budget without counting rejected requests again", async () => {
    const { http, issue, submit } = await office({ budget: "2" });
    const start = 1_800_000_000_000;
    const clock = vi.spyOn(Date, "now").mockReturnValue(start);
    const ticket = await issue();
    clock.mockReturnValue(start + 10_000);
    await submit({ ticket, sessions: [] }).expect(200);
    const nextTicket = () => http.post(ticketPath).set("Authorization", auth);

    clock.mockReturnValue(start + 20_000);
    await nextTicket().expect(429).expect("Retry-After", "40")
      .expect("X-RateLimit-Limit", "2").expect("X-RateLimit-Remaining", "0");
    clock.mockReturnValue(start + 60_000);
    await nextTicket().expect(201);
    await nextTicket().expect(429).expect("Retry-After", "10");
    clock.mockReturnValue(start + 70_000);
    await nextTicket().expect(201);
  });

  it("fits a window of four normal collector cycles within the default shared limit", async () => {
    const { issue, submit } = await office();
    for (let cycle = 0; cycle < 4; cycle++) {
      await submit({ ticket: await issue(), sessions: [] }).expect(200);
    }
  });
});
