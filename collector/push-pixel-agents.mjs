#!/usr/bin/env node

/**
 * Collector script for openclaw-pixel-agents.
 *
 * Runs on the OpenClaw host, calls `openclaw sessions --all-agents --json`
 * to get live agent session data, then pushes it to the pixel-agents server's
 * ingest endpoint via token-authenticated POST.
 *
 * Intended to run via systemd timer (see collector/systemd/).
 *
 * Usage:
 *   set -a; source .env.collector; set +a
 *   node collector/push-pixel-agents.mjs
 *
 * Required env vars:
 *   PIXEL_AGENTS_URL   — HTTPS server URL, or loopback HTTP for local testing
 *   PIXEL_INGEST_TOKEN — shared secret matching the server's INGEST_API_TOKEN
 *   OPENCLAW_BIN       — absolute path to the reviewed OpenClaw executable
 *
 * Optional:
 *   ACTIVE_MINUTES     — --active threshold (default 30)
 *   PIXEL_INGEST_ORDERING — legacy (default) or ticket-v1
 */

import { execFileSync } from "node:child_process";
import { isIP } from "node:net";
import { isAbsolute } from "node:path";
import { INGEST_TICKET_PATH, isIngestTicket, parseIngestOrdering } from "../shared/ingestOrdering.cjs";

export const OPENCLAW_TIMEOUT_MS = 10_000;
export const INGEST_TIMEOUT_MS = 10_000;
const TICKET_TIMEOUT_MS = 4_000;
const ORDERED_REPLY_MAX_BYTES = 4_096;
const ORDERED_ERROR_CODES = new Map([
  ["ticket:409", ["ordering-disabled"]],
  ["ticket:503", ["ticket-capacity"]],
  ["snapshot:400", ["malformed-ticket"]],
  ["snapshot:409", ["ordering-disabled", "invalid-ticket", "ticket-payload-conflict"]],
]);
const TRANSPORT_FAILURE_CODES = new Set([
  "ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "UND_ERR_CONNECT_TIMEOUT",
  "CERT_HAS_EXPIRED", "ERR_TLS_CERT_ALTNAME_INVALID", "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "DEPTH_ZERO_SELF_SIGNED_CERT", "SELF_SIGNED_CERT_IN_CHAIN",
]);
const CLI_FAILURE_CODES = new Set(["ENOENT", "EACCES", "EPERM", "ENOTDIR", "ENOEXEC", "ETIMEDOUT", "ENOBUFS"]);
const CLI_FAILURE_SIGNALS = new Set(["SIGKILL", "SIGTERM", "SIGINT", "SIGABRT", "SIGSEGV"]);

function parseArgs(argv) {
  const args = { dryRun: false };
  for (const arg of argv) {
    if (arg === "--dry-run") args.dryRun = true;
  }
  return args;
}

function isLoopbackHostname(hostname) {
  const normalized = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (normalized === "localhost" || normalized === "::1") return true;
  return isIP(normalized) === 4 && Number(normalized.split(".", 1)[0]) === 127;
}

export function getIngestEndpoint(pixelUrl, path = "/api/ingest/agents") {
  let endpoint;
  try {
    endpoint = new URL(pixelUrl);
  } catch {
    throw new Error("PIXEL_AGENTS_URL must be a valid absolute URL");
  }

  if (endpoint.username || endpoint.password) {
    throw new Error("PIXEL_AGENTS_URL must not contain credentials");
  }

  const loopbackHttp = endpoint.protocol === "http:" && isLoopbackHostname(endpoint.hostname);
  if (endpoint.protocol !== "https:" && !loopbackHttp) {
    throw new Error("PIXEL_AGENTS_URL must use HTTPS; HTTP is allowed only for localhost, 127.0.0.0/8, or ::1");
  }

  const { pathname } = endpoint;
  let end = pathname.length;
  while (end > 0 && pathname[end - 1] === "/") end--;
  endpoint.pathname = pathname.slice(0, end) + path;
  endpoint.search = "";
  endpoint.hash = "";
  return endpoint;
}

class MissingSessionsError extends Error {}

export function fetchOpenClawSessions({
  openclawBin,
  activeMinutes,
  env = process.env,
  execFile = execFileSync,
  timeoutMs = OPENCLAW_TIMEOUT_MS,
  quietStderr = false,
}) {
  const childEnv = { ...env };
  delete childEnv.PIXEL_INGEST_TOKEN;

  const raw = execFile(openclawBin, [
    "sessions",
    "--all-agents",
    "--json",
    "--active", activeMinutes,
  ], {
    encoding: "utf8",
    // Keep aligned with server/dataSource.ts OPENCLAW_SESSIONS_EXEC_OPTIONS.
    maxBuffer: 10 * 1024 * 1024,
    timeout: timeoutMs,
    killSignal: "SIGKILL",
    env: childEnv,
    // With default stdio, execFileSync forwards the child's stderr even on success.
    ...(quietStderr && { stdio: ["pipe", "pipe", "ignore"] }),
  });

  const data = JSON.parse(raw);
  if (!Array.isArray(data?.sessions)) {
    throw new MissingSessionsError("OpenClaw sessions JSON must contain a sessions array");
  }
  return data.sessions;
}

async function readBoundedOrderedJson(response, phase, failure) {
  const reader = response.body?.getReader();
  if (!reader) throw failure();
  const body = new Uint8Array(ORDERED_REPLY_MAX_BYTES);
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read().catch(() => { throw failure(); });
      if (done) break;
      if (length + value.byteLength > body.length) {
        void reader.cancel().catch(() => {});
        throw new Error(`Ingest ${phase} response exceeds ${body.length} bytes`);
      }
      body.set(value, length);
      length += value.byteLength;
    }
    try {
      return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body.subarray(0, length)));
    } catch {
      throw failure();
    }
  } finally {
    reader.releaseLock();
  }
}

async function requestOrderedJson({ endpoint, ingestToken, fetchImpl, timeoutMs, phase, expectedStatus, payload }) {
  const signal = AbortSignal.timeout(timeoutMs);
  const failure = (code) => new Error(signal.aborted
    ? `Ingest ${phase} request timed out`
    : `Ingest ${phase} request failed${TRANSPORT_FAILURE_CODES.has(code) ? ` (${code})` : ""}`);
  let response;
  try {
    response = await fetchImpl(endpoint, {
      method: "POST",
      headers: {
        authorization: `Bearer ${ingestToken}`,
        ...(payload !== undefined && { "content-type": "application/json" }),
      },
      ...(payload !== undefined && { body: JSON.stringify(payload) }),
      signal,
      redirect: "error",
    });
  } catch (error) {
    throw failure(error?.cause?.code);
  }
  if (response.status !== expectedStatus) {
    const knownCodes = ORDERED_ERROR_CODES.get(`${phase}:${response.status}`);
    let detail = "";
    if (knownCodes) {
      // Error replies get the same deadline and byte cap as successful replies.
      // Never pass through peer text or unknown codes, even on a known status.
      const reply = await readBoundedOrderedJson(response, phase, failure).catch(() => null);
      if (knownCodes.includes(reply?.code)) detail = `: ${reply.code}`;
    } else {
      void response.body?.cancel().catch(() => {});
    }
    throw new Error(`Ingest ${phase} request failed (${response.status})${detail}`);
  }
  return readBoundedOrderedJson(response, phase, failure);
}

function collectionFailureDetail(error) {
  // JSON.parse errors can include the child's stdout; emit only a fixed label.
  if (error instanceof SyntaxError) return "invalid-output";
  if (error instanceof MissingSessionsError) return "missing-sessions";
  if (CLI_FAILURE_CODES.has(error?.code)) return error.code;
  const status = error?.status;
  if (Number.isInteger(status) && status > 0 && status <= 255) return `exit ${status}`;
  return CLI_FAILURE_SIGNALS.has(error?.signal) ? error.signal : "";
}

export async function requestIngestTicket({ endpoint, ingestToken, fetchImpl = fetch, timeoutMs = TICKET_TIMEOUT_MS }) {
  const result = await requestOrderedJson({ endpoint, ingestToken, fetchImpl, timeoutMs, phase: "ticket", expectedStatus: 201 });
  if (!isIngestTicket(result?.ticket)) throw new Error("Invalid ingest ticket response");
  return result.ticket;
}

export async function postSnapshot({
  endpoint,
  ingestToken,
  payload,
  fetchImpl = fetch,
  timeoutMs = INGEST_TIMEOUT_MS,
}) {
  if (payload.ticket !== undefined) {
    const result = await requestOrderedJson({
      endpoint, ingestToken, fetchImpl, timeoutMs, phase: "snapshot", expectedStatus: 200, payload,
    });
    if (result?.ok === true) {
      if (result.outcome === "stale" || result.outcome === "duplicate") return result;
      if (result.outcome === "applied" && [result.agents, result.received].every(count => Number.isSafeInteger(count) && count >= 0)) {
        return result;
      }
    }
    throw new Error("Invalid ordered ingest response");
  }

  const response = await fetchImpl(endpoint, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${ingestToken}`,
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(timeoutMs),
    redirect: "error",
  });

  let result;
  try {
    result = await response.json();
  } catch (error) {
    if (response.ok) throw error;
    result = {};
  }
  if (!response.ok) {
    throw new Error(`Ingest failed (${response.status}): ${JSON.stringify(result)}`);
  }

  return result;
}

export async function runCollector({
  argv = process.argv.slice(2),
  env = process.env,
  execFile = execFileSync,
  fetchImpl = fetch,
  now = () => new Date(),
  stdout = console.log,
  stderr = console.error,
} = {}) {
  const { dryRun } = parseArgs(argv);

  const pixelUrl = env.PIXEL_AGENTS_URL;
  const ingestToken = env.PIXEL_INGEST_TOKEN;
  const openclawBin = env.OPENCLAW_BIN;
  const activeMinutes = env.ACTIVE_MINUTES || "30";

  if (!pixelUrl) throw new Error("Missing PIXEL_AGENTS_URL env var");
  if (!ingestToken) throw new Error("Missing PIXEL_INGEST_TOKEN env var");
  if (!openclawBin) throw new Error("Missing OPENCLAW_BIN env var");
  if (!isAbsolute(openclawBin)) throw new Error("OPENCLAW_BIN must be an absolute path");

  const ingestEndpoint = getIngestEndpoint(pixelUrl);
  const ordered = parseIngestOrdering(env.PIXEL_INGEST_ORDERING) === "ticket-v1";
  const ticket = ordered && !dryRun
    ? await requestIngestTicket({ endpoint: getIngestEndpoint(pixelUrl, INGEST_TICKET_PATH), ingestToken, fetchImpl })
    : undefined;

  // Fetch live session data from OpenClaw
  stderr("Fetching OpenClaw sessions...");
  let sessions;
  try {
    sessions = fetchOpenClawSessions({ openclawBin, activeMinutes, env, execFile, quietStderr: ordered });
  } catch (error) {
    if (!ordered) throw error;
    const detail = collectionFailureDetail(error);
    throw new Error(`OpenClaw session collection failed${detail ? ` (${detail})` : ""}`);
  }

  stderr(`Found ${sessions.length} active sessions`);

  const payload = {
    sessions,
    generatedAt: now().toISOString(),
    ...(ticket !== undefined && { ticket }),
  };

  if (dryRun) {
    stdout("[dry-run] Would POST to:", ingestEndpoint.href);
    stdout("[dry-run] Payload sessions:", sessions.length);
    return;
  }

  const result = await postSnapshot({
    endpoint: ingestEndpoint,
    ingestToken,
    payload,
    fetchImpl,
  });

  if (ordered && (result.outcome === "stale" || result.outcome === "duplicate")) {
    stdout(`Pixel agents ingest skipped: ${result.outcome} snapshot`);
  } else {
    stdout(`Pixel agents ingest OK: ${result.agents} agents from ${result.received} sessions`);
  }
}

if (import.meta.main) {
  runCollector().catch((error) => {
    console.error("Pixel agents collector failed:", error.message);
    process.exitCode = 1;
  });
}
