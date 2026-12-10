import { execFile, execFileSync as runProcess } from "node:child_process";
import { chmod, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";

import { describe, expect, it } from "vitest";

import {
  fetchOpenClawSessions,
  getIngestEndpoint,
  postSnapshot,
  requestIngestTicket,
  runCollector,
} from "./push-pixel-agents.mjs";

describe("ordered collector", () => {
  const fixtureTicket = "a".repeat(32);
  const fixtureBearer = "synthetic-ordered-collector";
  const env = {
    PIXEL_AGENTS_URL: "https://agents.example.com/base/?discard=query#discard",
    PIXEL_INGEST_TOKEN: fixtureBearer,
    PIXEL_INGEST_ORDERING: "ticket-v1",
    OPENCLAW_BIN: "/opt/openclaw/bin/openclaw",
  };

  it.each(["applied", "stale", "duplicate"])("collects between the ticket and snapshot requests and reports %s", async (outcome) => {
    const events = [];
    const output = [];
    await runCollector({
      argv: [], env, now: () => new Date("2026-01-01T00:00:00Z"),
      execFile: () => {
        events.push("read");
        return JSON.stringify({ sessions: [] });
      },
      fetchImpl: async (url, opts) => {
        expect(opts.method).toBe("POST");
        expect(opts.redirect).toBe("error");
        expect(opts.headers.authorization).toBe(`Bearer ${fixtureBearer}`);
        if (url.pathname.endsWith("/tickets")) {
          events.push("ticket");
          expect(url.href).toBe("https://agents.example.com/base/api/ingest/agents/tickets");
          expect(opts.body).toBeUndefined();
          return Response.json({ ticket: fixtureTicket }, { status: 201 });
        }
        events.push("submit");
        expect(url.href).toBe("https://agents.example.com/base/api/ingest/agents");
        expect(JSON.parse(opts.body)).toEqual({ sessions: [], generatedAt: "2026-01-01T00:00:00.000Z", ticket: fixtureTicket });
        return Response.json(outcome === "applied" ? { ok: true, outcome, agents: 8, received: 0 } : { ok: true, outcome });
      },
      stdout: (message) => output.push(message), stderr: () => {},
    });
    expect(events).toEqual(["ticket", "read", "submit"]);
    expect(output).toEqual([outcome === "applied" ? "Pixel agents ingest OK: 8 agents from 0 sessions" : `Pixel agents ingest skipped: ${outcome} snapshot`]);
  });

  it("keeps ordered dry runs network-free", async () => {
    let reads = 0;
    await runCollector({
      argv: ["--dry-run"], env,
      execFile: () => { reads++; return '{"sessions":[]}'; },
      fetchImpl: () => { throw Error("unexpected network call"); },
      stdout: () => {}, stderr: () => {},
    });
    expect(reads).toBe(1);
  });

  it("reports a safe CLI error during an ordered dry run without contacting the office", async () => {
    let requests = 0;
    await expect(runCollector({
      argv: ["--dry-run"], env,
      execFile: () => { throw Object.assign(Error("private executable path"), { code: "ENOENT" }); },
      fetchImpl: () => { requests++; throw Error("unexpected network call"); },
      stderr: () => {},
    })).rejects.toThrow(Error("OpenClaw session collection failed (ENOENT)"));
    expect(requests).toBe(0);
  });

  it("rejects a mistyped mode before collecting or posting", async () => {
    await expect(runCollector({
      argv: [], env: { ...env, PIXEL_INGEST_ORDERING: "false" },
      execFile: () => { throw Error("unexpected read"); },
      fetchImpl: () => { throw Error("unexpected post"); },
      stderr: () => {},
    })).rejects.toThrow(/legacy or ticket-v1/);
  });

  it.each([
    [409, { error: "peer private error" }, /ticket request failed \(409\)/],
    [201, { ticket: fixtureTicket + "\n" }, /invalid ingest ticket response/i],
    [200, { ticket: fixtureTicket }, /ticket request failed \(200\)/],
  ])("does not read or fall back after an invalid ticket exchange (%s)", async (status, body, reason) => {
    let requests = 0;
    await expect(runCollector({
      argv: [], env,
      execFile: () => { throw Error("unexpected read"); },
      fetchImpl: async () => { requests++; return Response.json(body, { status }); },
      stderr: () => {},
    })).rejects.toThrow(reason);
    expect(requests).toBe(1);
  });

  it.each([
    [409, { error: "peer private error", ticket: fixtureTicket }, /snapshot request failed \(409\)/],
    [200, { ok: true, agents: 8, received: 0 }, /invalid ordered ingest response/i],
  ])("reports a safe error without replay after a failed or legacy snapshot reply (%s)", async (status, body, reason) => {
    let requests = 0;
    const failure = await runCollector({
      argv: [], env,
      execFile: () => '{"sessions":[]}',
      fetchImpl: async () => ++requests === 1
        ? Response.json({ ticket: fixtureTicket }, { status: 201 })
        : Response.json(body, { status }),
      stdout: () => { throw Error("unexpected success"); }, stderr: () => {},
    }).catch(error => error);
    expect(failure.message).toMatch(reason);
    expect(failure.message).not.toContain("peer private error");
    expect(failure.message).not.toContain(fixtureTicket);
    expect(requests).toBe(2);
  });

  it.each([
    ["ticket", "redirect"], ["ticket", "stalled-body"],
    ["snapshot", "redirect"], ["snapshot", "stalled-body"],
  ])("rejects ordered %s %s without following a redirect or waiting for the peer", async (phase, kind) => {
    let redirected = false;
    const server = createServer((req, res) => {
      if (req.url === "/redirected") { redirected = true; res.end(); return; }
      if (kind === "redirect") { res.writeHead(307, { location: "/redirected" }).end(); return; }
      res.writeHead(phase === "ticket" ? 201 : 200, { "content-type": "application/json" }).write("{");
    });
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    try {
      const endpoint = new URL(`http://127.0.0.1:${server.address().port}/api/ingest/agents${phase === "ticket" ? "/tickets" : ""}`);
      const options = { endpoint, ingestToken: fixtureBearer, timeoutMs: kind === "redirect" ? 500 : 100 };
      const result = phase === "ticket" ? requestIngestTicket(options)
        : postSnapshot({ ...options, payload: { ticket: fixtureTicket, sessions: [] } });
      await expect(result).rejects.toThrow(new RegExp(`${phase} request ${kind === "redirect" ? "failed" : "timed out"}`, "i"));
      expect(redirected).toBe(false);
    } finally {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    }
  });

  it.each([
    ["ticket", 409, "ordering-disabled"],
    ["ticket", 503, "ticket-capacity"],
    ["snapshot", 400, "malformed-ticket"],
    ["snapshot", 409, "invalid-ticket"],
    ["snapshot", 409, "ticket-payload-conflict"],
  ])("reports only a known peer code for %s %s (%s)", async (phase, status, code) => {
    const options = {
      endpoint: new URL("https://agents.example.com"), ingestToken: fixtureBearer,
      fetchImpl: async () => Response.json({ code, error: "fixture-private-error", ticket: fixtureTicket }, { status }),
    };
    const result = phase === "ticket" ? requestIngestTicket(options)
      : postSnapshot({ ...options, payload: { ticket: fixtureTicket, sessions: [] } });
    await expect(result).rejects.toThrow(Error(`Ingest ${phase} request failed (${status}): ${code}`));
  });

  it.each([
    [409, { code: "fixture-private-error" }],
    [500, { code: "invalid-ticket" }],
    [409, { code: "invalid-ticket", padding: "x".repeat(4096) }],
  ])("keeps an unrecognized or oversized error reply at HTTP %s status-only", async (status, reply) => {
    await expect(postSnapshot({
      endpoint: new URL("https://agents.example.com"), ingestToken: fixtureBearer,
      payload: { ticket: fixtureTicket, sessions: [] },
      fetchImpl: async () => Response.json(reply, { status }),
    })).rejects.toThrow(Error(`Ingest snapshot request failed (${status})`));
  });

  it.each([["ECONNREFUSED", " (ECONNREFUSED)"], ["fixture-private-error", ""]])(
    "reports only allowlisted transport diagnostics (%s)", async (code, detail) => {
      await expect(requestIngestTicket({
        endpoint: new URL("https://agents.example.com"), ingestToken: fixtureBearer,
        fetchImpl: async () => { throw Error("fixture-private-message", { cause: { code } }); },
      })).rejects.toThrow(Error(`Ingest ticket request failed${detail}`));
    },
  );

  it.each([
    [{}, ""],
    [{ code: "fixture-private-code" }, ""],
    [{ code: "ETIMEDOUT", signal: "SIGKILL" }, " (ETIMEDOUT)"],
    [{ signal: "SIGTERM" }, " (SIGTERM)"],
  ])("logs only a safe CLI diagnosis for %o and does not submit", async (fields, detail) => {
    let requests = 0;
    await expect(runCollector({
      argv: [], env,
      execFile: () => { throw Object.assign(Error("private CLI details"), fields); },
      fetchImpl: async () => { requests++; return Response.json({ ticket: fixtureTicket }, { status: 201 }); },
      stderr: () => {},
    })).rejects.toThrow(Error(`OpenClaw session collection failed${detail}`));
    expect(requests).toBe(1);
  });

  it.each([
    ["invalid-output", "fixture-private-session-output"],
    ["missing-sessions", '{"detail":"fixture-private-session-output"}'],
  ])("diagnoses %s from the CLI without exposing its output or posting a snapshot", async (detail, raw) => {
    let requests = 0;
    await expect(runCollector({
      argv: [], env,
      execFile: () => raw,
      fetchImpl: async () => { requests++; return Response.json({ ticket: fixtureTicket }, { status: 201 }); },
      stderr: () => {},
    })).rejects.toMatchObject({ message: `OpenClaw session collection failed (${detail})` });
    expect(requests).toBe(1);
  });

  it.skipIf(process.platform === "win32").each([0, 1])("keeps real child stderr out of collector logs (CLI status %s)", async code => {
    const dir = await mkdtemp(join(tmpdir(), "pixel-ordered-stderr-"));
    const cli = join(dir, "synthetic-cli");
    const marker = "fixture-private-cli-stderr";
    await writeFile(cli, `#!${process.execPath}\nprocess.stderr.write(${JSON.stringify(marker)});\nconsole.log('{"sessions":[]}');\nprocess.exitCode = ${code};\n`, { mode: 0o700 });
    const hits = [];
    const server = createServer((req, res) => {
      hits.push(req.url);
      res.setHeader("Content-Type", "application/json");
      if (req.url.endsWith("/tickets")) {
        res.statusCode = 201;
        res.end(JSON.stringify({ ticket: fixtureTicket }));
      } else {
        res.end('{"ok":true,"outcome":"applied","agents":8,"received":0}');
      }
    });
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    try {
      const result = await promisify(execFile)(process.execPath, [resolve("collector/push-pixel-agents.mjs")], {
        env: { ...env, OPENCLAW_BIN: cli, PIXEL_AGENTS_URL: `http://127.0.0.1:${server.address().port}` },
        timeout: 4000,
      }).then(value => ({ ...value, code: 0, signal: null }), error => error);
      expect(result.signal).toBeNull();
      expect(result.code).toBe(code);
      expect(result.stderr).not.toContain(marker);
      if (code === 1) expect(result.stderr).toContain("OpenClaw session collection failed (exit 1)");
      expect(hits).toEqual(code === 0 ? ["/api/ingest/agents/tickets", "/api/ingest/agents"] : ["/api/ingest/agents/tickets"]);
    } finally {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
      await rm(dir, { recursive: true, force: true });
    }
  });

  it.each(["ticket", "snapshot"])("bounds streamed %s response bytes without a Content-Length", async phase => {
    const suffix = JSON.stringify({ padding: "x".repeat(4096), ticket: fixtureTicket, ok: true, outcome: "stale" });
    const oversized = () => new Response(new ReadableStream({
      start(controller) {
        const bytes = new TextEncoder().encode(suffix);
        controller.enqueue(bytes.subarray(0, 2048));
        controller.enqueue(bytes.subarray(2048));
        controller.close();
      },
    }), { status: phase === "ticket" ? 201 : 200 });
    const options = { endpoint: new URL("http://127.0.0.1:9"), ingestToken: fixtureBearer, fetchImpl: oversized };
    const result = phase === "ticket" ? requestIngestTicket(options)
      : postSnapshot({ ...options, payload: { ticket: fixtureTicket, sessions: [] } });
    await expect(result).rejects.toThrow(new RegExp(`${phase} response exceeds 4096 bytes`, "i"));
  });
});

describe("collector URL policy (issue #99)", () => {
  it.each([
    ["https://agents.example.com", "https://agents.example.com/api/ingest/agents"],
    ["https://agents.example.com/base/", "https://agents.example.com/base/api/ingest/agents"],
    ["https://agents.example.com/base//office///", "https://agents.example.com/base//office/api/ingest/agents"],
    ["http://localhost:3000", "http://localhost:3000/api/ingest/agents"],
    ["http://127.42.0.7:3000", "http://127.42.0.7:3000/api/ingest/agents"],
    ["http://[::1]:3000", "http://[::1]:3000/api/ingest/agents"],
  ])("accepts secure or explicit loopback endpoint %s", (input, expected) => {
    expect(getIngestEndpoint(input).href).toBe(expected);
  });

  it.each([
    "http://agents.example.com",
    "http://10.0.0.5:3000",
    "http://127.0.0.1.example.com",
    "ftp://agents.example.com",
  ])("rejects unsafe endpoint %s", (input) => {
    expect(() => getIngestEndpoint(input)).toThrow(/must use HTTPS/);
  });

  it("rejects credentials embedded in the collector URL", () => {
    expect(() => getIngestEndpoint("https://user:secret@agents.example.com"))
      .toThrow(/must not contain credentials/);
  });

  it("rejects redirects without replaying the snapshot to the target", async () => {
    let targetRequests = 0;
    const target = createServer((_request, response) => {
      targetRequests += 1;
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ agents: 1, received: 1 }));
    });
    await new Promise((resolve) => target.listen(0, "127.0.0.1", resolve));
    const targetAddress = target.address();

    const redirector = createServer((_request, response) => {
      response.writeHead(307, {
        location: `http://127.0.0.1:${targetAddress.port}/outside-policy`,
      });
      response.end();
    });
    await new Promise((resolve) => redirector.listen(0, "127.0.0.1", resolve));
    const redirectorAddress = redirector.address();

    try {
      await expect(postSnapshot({
        endpoint: new URL(`http://127.0.0.1:${redirectorAddress.port}/api/ingest/agents`),
        ingestToken: "test-token",
        payload: { sessions: [{ sessionId: "sensitive-session" }] },
        timeoutMs: 500,
      })).rejects.toThrow();
      expect(targetRequests).toBe(0);
    } finally {
      redirector.closeAllConnections();
      target.closeAllConnections();
      await Promise.all([
        new Promise((resolve, reject) => redirector.close((error) => error ? reject(error) : resolve())),
        new Promise((resolve, reject) => target.close((error) => error ? reject(error) : resolve())),
      ]);
    }
  });
});

describe("collector execution bounds (issue #99)", () => {
  it("terminates a sleeping OpenClaw executable at the child timeout", async () => {
    const directory = await mkdtemp(join(tmpdir(), "pixel-collector-"));
    const executable = join(directory, "openclaw-sleep");

    try {
      await writeFile(executable, "#!/usr/bin/env node\nsetTimeout(() => {}, 1_000);\n");
      await chmod(executable, 0o755);

      let failure;
      try {
        fetchOpenClawSessions({
          openclawBin: executable,
          activeMinutes: "30",
          timeoutMs: 50,
        });
      } catch (error) {
        failure = error;
      }

      expect(failure).toMatchObject({ code: "ETIMEDOUT" });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("aborts a non-responsive ingest endpoint at the HTTP timeout", async () => {
    const server = createServer(() => {});
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    let watchdogTimer;

    try {
      const address = server.address();
      const endpoint = new URL(`http://127.0.0.1:${address.port}/api/ingest/agents`);

      const request = postSnapshot({
        endpoint,
        ingestToken: "test-token",
        payload: { sessions: [], generatedAt: "2026-08-02T00:00:00.000Z" },
        timeoutMs: 50,
      });
      const watchdog = new Promise((_, reject) => {
        watchdogTimer = setTimeout(
          () => reject(new Error("HTTP timeout regression watchdog fired")),
          2_000,
        );
      });

      await expect(Promise.race([request, watchdog]))
        .rejects.toMatchObject({ name: "TimeoutError" });
    } finally {
      clearTimeout(watchdogTimer);
      server.closeAllConnections();
      await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });

  it("propagates a timeout while reading a successful response body", async () => {
    const server = createServer((_request, response) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.write('{"agents":');
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    let watchdogTimer;

    try {
      const address = server.address();
      const request = postSnapshot({
        endpoint: new URL(`http://127.0.0.1:${address.port}/api/ingest/agents`),
        ingestToken: "test-token",
        payload: { sessions: [] },
        timeoutMs: 50,
      });
      const watchdog = new Promise((_, reject) => {
        watchdogTimer = setTimeout(
          () => reject(new Error("response-body timeout regression watchdog fired")),
          2_000,
        );
      });

      await expect(Promise.race([request, watchdog]))
        .rejects.toMatchObject({ name: "TimeoutError" });
    } finally {
      clearTimeout(watchdogTimer);
      server.closeAllConnections();
      await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });

  it("rejects malformed JSON from a successful response", async () => {
    const server = createServer((_request, response) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end("not-json");
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));

    try {
      const address = server.address();
      await expect(postSnapshot({
        endpoint: new URL(`http://127.0.0.1:${address.port}/api/ingest/agents`),
        ingestToken: "test-token",
        payload: { sessions: [] },
        timeoutMs: 500,
      })).rejects.toBeInstanceOf(SyntaxError);
    } finally {
      server.closeAllConnections();
      await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });

  it("passes the reviewed absolute CLI path and timeout to execFileSync", async () => {
    const calls = [];
    const collectorEnv = {
      PIXEL_AGENTS_URL: "http://localhost:3000",
      PIXEL_INGEST_TOKEN: "test-token",
      OPENCLAW_BIN: "/opt/openclaw/bin/openclaw",
      PATH: "/usr/bin:/bin",
    };
    await runCollector({
      argv: ["--dry-run"],
      env: collectorEnv,
      execFile: (...args) => {
        calls.push(args);
        return JSON.stringify({ sessions: [] });
      },
      stdout: () => {},
      stderr: () => {},
    });

    expect(calls).toEqual([[
      "/opt/openclaw/bin/openclaw",
      ["sessions", "--all-agents", "--json", "--active", "30"],
      expect.objectContaining({
        timeout: 10_000,
        maxBuffer: 10 * 1024 * 1024,
        killSignal: "SIGKILL",
      }),
    ]]);
    expect(calls[0][2].env).toEqual({
      PIXEL_AGENTS_URL: "http://localhost:3000",
      OPENCLAW_BIN: "/opt/openclaw/bin/openclaw",
      PATH: "/usr/bin:/bin",
    });
  });

  it("runs through a symlinked entrypoint instead of exiting successfully as a no-op", async () => {
    const directory = await mkdtemp(join(tmpdir(), "pixel-collector-entrypoint-"));
    const linkedCollector = join(directory, "collector-link.mjs");
    const fakeOpenClaw = join(directory, "openclaw-fixture");

    try {
      await symlink(resolve(process.cwd(), "collector/push-pixel-agents.mjs"), linkedCollector);
      await writeFile(
        fakeOpenClaw,
        "#!/usr/bin/env node\nprocess.stdout.write(JSON.stringify({ sessions: [] }));\n",
      );
      await chmod(fakeOpenClaw, 0o755);
      const env = {
        ...process.env,
        PIXEL_AGENTS_URL: "http://localhost:3000",
        PIXEL_INGEST_TOKEN: "test-token",
        OPENCLAW_BIN: fakeOpenClaw,
      };

      const directOutput = runProcess(
        process.execPath,
        [resolve(process.cwd(), "collector/push-pixel-agents.mjs"), "--dry-run"],
        { encoding: "utf8", env },
      );
      const symlinkOutput = runProcess(
        process.execPath,
        [linkedCollector, "--dry-run"],
        { encoding: "utf8", env },
      );

      expect(directOutput).toContain("[dry-run] Payload sessions: 0");
      expect(symlinkOutput).toBe(directOutput);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("keeps session metadata out of dry-run output", async () => {
    const output = [];
    await runCollector({
      argv: ["--dry-run"],
      env: {
        PIXEL_AGENTS_URL: "http://localhost:3000",
        PIXEL_INGEST_TOKEN: "test-token",
        OPENCLAW_BIN: "/opt/openclaw/bin/openclaw",
      },
      execFile: () => JSON.stringify({
        sessions: [{ sessionId: "private-session-metadata" }],
      }),
      fetchImpl: () => {
        throw new Error("dry-run must not send an HTTP request");
      },
      stdout: (...parts) => output.push(parts.join(" ")),
      stderr: () => {},
    });

    expect(output).toEqual([
      "[dry-run] Would POST to: http://localhost:3000/api/ingest/agents",
      "[dry-run] Payload sessions: 1",
    ]);
    expect(JSON.stringify(output)).not.toContain("private-session-metadata");
  });

  it("rejects a PATH-resolved OpenClaw executable", async () => {
    await expect(runCollector({
      argv: ["--dry-run"],
      env: {
        PIXEL_AGENTS_URL: "http://localhost:3000",
        PIXEL_INGEST_TOKEN: "test-token",
        OPENCLAW_BIN: "openclaw",
      },
    })).rejects.toThrow(/must be an absolute path/);
  });

  it.each([
    ["an object without sessions", "{}"],
    ["a top-level array", "[]"],
  ])("rejects %s instead of clearing the current snapshot", (_label, raw) => {
    expect(() => fetchOpenClawSessions({
      openclawBin: "/opt/openclaw/bin/openclaw",
      activeMinutes: "30",
      execFile: () => raw,
    })).toThrow(/sessions array/);
  });

  it("accepts an explicitly empty sessions array", () => {
    expect(fetchOpenClawSessions({
      openclawBin: "/opt/openclaw/bin/openclaw",
      activeMinutes: "30",
      execFile: () => JSON.stringify({ sessions: [] }),
    })).toEqual([]);
  });
});

describe("collector systemd boundary (issue #99)", () => {
  it("leaves ordered collection startup headroom and bounds full-control-group termination to 35 seconds", async () => {
    const unit = await readFile(
      resolve(process.cwd(), "collector/systemd/openclaw-pixel-collector.service"),
      "utf8",
    );

    expect(unit).toContain("TimeoutStartSec=30s");
    expect(unit).toContain("TimeoutStopSec=5s");
    expect(unit).toContain("KillMode=control-group");
    expect(unit).toContain("SendSIGKILL=true");
  });

  it("aligns the first PATH directory with the reviewed ExecStart Node", async () => {
    const unit = await readFile(
      resolve(process.cwd(), "collector/systemd/openclaw-pixel-collector.service"),
      "utf8",
    );

    const execStartNode = unit.match(/^ExecStart=(\S+)/m)?.[1];
    const servicePath = unit.match(/^Environment=PATH=(.+)$/m)?.[1];

    expect(execStartNode).toBeTruthy();
    expect(servicePath).toBeTruthy();
    expect(servicePath.split(":")[0]).toBe(dirname(execStartNode));
    expect(unit).not.toContain(".npm-global");
  });
});
