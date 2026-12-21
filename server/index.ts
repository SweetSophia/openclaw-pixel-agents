/**
 * OpenClaw Pixel Agents — Backend Server
 *
 * Polls the OpenClaw Gateway for agent states via the CLI and exposes them via REST + WebSocket.
 * Uses `openclaw sessions --all-agents --json` as the data source — simpler and more stable
 * than implementing the full Gateway WebSocket protocol.
 */

import { execFile } from "node:child_process";
import { isIP } from "node:net";
import express, { type Response } from "express";
import { ipKeyGenerator, rateLimit, type RateLimitInfo } from "express-rate-limit";
import helmet from "helmet";
import { createServer } from "http";
import { Server as SocketIOServer } from "socket.io";
import { readFileSync, writeFileSync, existsSync, mkdirSync, readdirSync, opendirSync, unlinkSync, createReadStream } from "node:fs";
import { open as openAsync, stat as statAsync, type FileHandle } from "node:fs/promises";
import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { basename, dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { applyAgentSnapshot } from "./agentSnapshots";
import { serializeAgentPreferences, updateAgentPreferences, type PreferenceSaveResult } from "./agentPreferences";
import { createAgentRegistry, loadAgentRoster } from "./agentRoster";
import { parseAgentId } from "../shared/agentRoster.cjs";
import { INGEST_TICKET_PATH, isIngestTicket, parseIngestOrdering } from "../shared/ingestOrdering.cjs";
import { correlationMiddleware, httpRequestLogMiddleware } from "./correlation";
import { createCorsConfig, isOriginAllowed } from "./cors";
import {
  applyCliFailure,
  classifyCliExecError,
  createInitialDataSourceState,
  INITIAL_CLI_POLL_HEALTH,
  isCliPollingActive,
  isIngestWritesActive,
  OPENCLAW_SESSIONS_EXEC_OPTIONS,
  updateCliPollHealth,
  type CliFailureKind,
  type CliPollHealth,
  type ConfiguredDataSource,
} from "./dataSource";
import { apiErrorHandler, registerProcessErrorHandlers, toError } from "./errors";
import {
  isTranscriptPathContained,
  parseIngestSessions,
  resolveTranscriptPath,
  type CliSession,
} from "./ingestSessions";
import { createIngestOrdering } from "./ingestOrdering";
import { isDefaultLayoutFile, isValidLayoutId, layoutFilename } from "./layouts";
import { logger } from "./logger";
import { atomicWriteFileSync } from "./persistence";
import { assetCacheHeaders } from "./staticAssets";
import { FURNITURE_TYPES } from "../shared/furniture";
import { loadControlConfig } from "./control/config";
import { createControlGateway, createScheduleGateway, createAgentDocumentGateway } from "./control/gatewayClient";
import { loadAgentDocumentConfig } from "./control/agentDocumentConfig";
import { createAgentDocumentService } from "./control/agentDocumentService";
import { loadScheduleConfig } from "./control/scheduleConfig";
import { createScheduleService } from "./control/scheduleService";
import { createTaskService } from "./control/taskService";
import { createSendService } from "./control/sendService";
import { createConversationService, mountControlNamespace } from "./control/conversation";
import { createControlRouter } from "./control/routes";
import { isAttachmentPreparationRequest } from "./control/attachmentIngress";
import { createAttachmentAdmission } from "./control/attachmentAdmission";
import { createAttachmentService } from "./control/attachmentService";
import { createArtifactService } from "./control/artifactService";
import { createRunHistoryService } from "./control/runHistoryService";
import { createRunControlService } from "./control/runControlService";
import { createApprovalService } from "./control/approvalService";
import { createModelService } from "./control/modelService";
import { createWorkspaceService } from "./control/workspaceService";
import { createUsageService } from "./control/usageService";
import { parseLayoutMutationBody, parseOfficeLayoutDoc, parsePersistedPrefs, parseRecipe, parseSpriteBody, parseTagsBody, parseToggleBody, type OfficeLayoutDoc, type PersistedPrefs } from "./validation";
import { ALL_TAGS, TAG_COLORS, DEFAULT_ROOMS, resolveRoomByTags, type AgentState, type AgentActivity, type SubAgentInfo, type TickerMessage, type Room } from "../shared/types";
const app = express();
const server = createServer(app);
const corsConfig = createCorsConfig();

/**
 * Reverse-proxy trust contract (issue #125 review, P1).
 *
 * Default: no proxy trust — `req.ip` is the direct socket peer, the safe
 * default for direct exposure. Without trust, every browser behind one
 * reverse proxy would share a single public-GET rate bucket, letting one
 * noisy client deny the dashboard to all others.
 *
 * `TRUST_PROXY` opts in explicitly for documented reverse-proxy deployments
 * (see README "Reverse-proxy deployments"):
 *   - unset / "false" / "0"   -> trust nobody (default)
 *   - integer string ("1", …) -> trust that many proxy hops (Express
 *     `trust proxy <n>` semantics); use the exact hop count of the deployed
 *     proxy chain so the client IP is read from the correct
 *     X-Forwarded-For position
 *   - comma-separated IPs/CIDRs or presets ("10.0.0.0/8,127.0.0.1",
 *     "loopback", "linklocal", "uniquelocal") -> trust those proxy
 *     addresses only
 *
 * "true"/unrestricted trust is deliberately NOT accepted: with no proxy in
 * front, clients could spoof X-Forwarded-For and each forged value would
 * get its own rate bucket, defeating the limiter entirely. Only enable
 * this when the front proxy overwrites client-supplied forwarding headers.
 *
 * Malformed values fail fast at startup with a descriptive error naming
 * the accepted forms — never as an opaque TypeError from deep inside
 * Express, and never by silently falling back to no trust (which would
 * reintroduce the all-users-share-one-bucket collapse).
 */
const TRUST_PROXY_PRESETS = new Set(["loopback", "linklocal", "uniquelocal"]);

// Shared suffix for both TRUST_PROXY error throws. Kept in one place so
// the accepted-forms / rationale text can't drift between the "empty
// entries" path and the per-entry validation path: two copies of an
// error string is two places to keep in sync, and an operator who
// reads one and not the other gets a misleading picture.
const TRUST_PROXY_ERROR_TAIL =
  `Accepted forms: unset/"false"/"0" (no proxy trust, default), ` +
  `a positive integer (trusted proxy hop count, e.g. "1"), or a comma-separated list of proxy ` +
  `IPs/CIDRs (prefix length 1-32 for IPv4, 1-128 for IPv6) or the presets loopback/linklocal/uniquelocal ` +
  `(e.g. "10.0.0.0/8,127.0.0.1"). ` +
  `Unrestricted "true" is deliberately rejected: without a controlled proxy that overwrites ` +
  `X-Forwarded-For, clients could forge forwarding headers and defeat per-client rate limiting. ` +
  `See README "Reverse-proxy deployments".`;

/** One TRUST_PROXY list entry: a bare IP, an IP/prefix-length CIDR, or a
 * documented preset. Deliberately stricter than proxy-addr: no DNS
 * hostnames, no wildcard octets — operators state exact addresses. */
function isTrustProxyEntry(entry: string): boolean {
  if (TRUST_PROXY_PRESETS.has(entry)) return true;
  const slash = entry.indexOf("/");
  if (slash === -1) return isIP(entry) !== 0;
  const addr = entry.slice(0, slash);
  const prefix = entry.slice(slash + 1);
  if (!/^\d{1,3}$/.test(prefix)) return false;
  const bits = Number(prefix);
  const family = isIP(addr);
  // Prefix length 0 ("0.0.0.0/0", "::/0") matches every address of the
  // family — semantically unrestricted trust, which this contract rejects
  // — and proxy-addr's compile() additionally throws an opaque
  // "invalid range on address" TypeError on /0 CIDRs (review repro).
  if (bits < 1) return false;
  if (family === 6) return bits <= 128;
  return family === 4 && bits <= 32;
}

export function parseTrustProxy(raw: string | undefined): number | string[] | undefined {
  if (!raw) return undefined;
  const value = raw.trim();
  if (!value || value === "false" || value === "0") return undefined;
  const hops = Number(value);
  if (Number.isInteger(hops) && hops > 0 && String(hops) === value) return hops;
  // Issue #170: split first and reject any *raw* segment that is empty or
  // whitespace-only BEFORE trimming. The previous implementation called
  // `.filter(Boolean)` after trimming, which silently dropped stray
  // commas (e.g. "10.0.0.0/8,,127.0.0.1" became ["10.0.0.0/8","127.0.0.1"]).
  // That silently narrowed the trust list at startup — exactly the
  // shared-bucket failure mode the rest of the contract exists to prevent.
  const segments = value.split(",");
  if (segments.some((s) => !s.trim())) {
    throw new Error(
      `Invalid TRUST_PROXY value: "${raw}" — empty entries are not allowed in the comma-separated list. ` +
      TRUST_PROXY_ERROR_TAIL,
    );
  }
  const entries = segments.map((s) => s.trim());
  if (!entries.every(isTrustProxyEntry)) {
    throw new Error(
      `Invalid TRUST_PROXY value: "${raw}". ` + TRUST_PROXY_ERROR_TAIL,
    );
  }
  return entries;
}
const trustProxy = parseTrustProxy(process.env.TRUST_PROXY);
if (trustProxy !== undefined) {
  app.set("trust proxy", trustProxy);
  logger.info({ trustProxy, subsystem: "server" }, "Reverse-proxy trust configured");
}

const io = new SocketIOServer(server, {
  cors: {
    origin: corsConfig.socketOrigin,
  },
});

// WebSocket origin validation
io.engine.on("initial_headers", (_headers, req: any) => {
  if (!isOriginAllowed(req.headers.origin, corsConfig)) {
    // Send explicit 403 before destroying to avoid noisy engine.io error logs
    req.socket?.write("HTTP/1.1 403 Forbidden\r\n\r\n");
    req.socket?.destroy();
  }
});

// Security headers (OWASP A05:2021, CWE-693)
const CSP_DIRECTIVES = {
  defaultSrc: ["'self'"],
  scriptSrc: ["'self'"],
  // 'unsafe-inline' needed for React-emitted inline styles; nonce migration
  // tracked for future hardening. Google Fonts CSS is loaded via <link> in index.html.
  styleSrc: ["'self'", "'unsafe-inline'", "https://fonts.googleapis.com"],
  fontSrc: ["'self'", "https://fonts.gstatic.com"],
  imgSrc: ["'self'", "data:", "blob:"],
  // WebSocket scheme-source. Per CSP3, the ws scheme-source token covers both
  // plain and TLS WebSocket connections; the standalone secure variant is
  // technically redundant but kept for defensive clarity and CSP-linter
  // compatibility (Sourcery flags a scheme-source-only directive as ambiguous).
  connectSrc: ["'self'", "ws:", "wss:"],
  // Defense-in-depth: lock down <base>, <object>, and <form> targets against
  // any future XSS vector even though no such sinks exist today.
  baseUri: ["'self'"],
  objectSrc: ["'none'"],
  formAction: ["'self'"],
  frameAncestors: ["'none'"],
};

const isProd = process.env.NODE_ENV === "production";

// Helmet owns every security header it supports. The explicit configuration
// preserves the application's pre-Helmet policy instead of accepting Helmet's
// broader defaults:
//   - CSP keeps the tested Google Fonts and WebSocket allowances, while
//     useDefaults:false avoids adding upgrade-insecure-requests in local dev.
//   - HSTS remains production-only with the existing two-year max age.
//   - X-Frame-Options stays DENY and Referrer-Policy retains its exact value.
// COEP (require-corp) stays off: it would gate every subresource on
// third-party CORP responses (Google Fonts CSS/woff2), which cannot be
// verified from CI — the strict CSP already binds loadable sources.
app.use(
  helmet({
    contentSecurityPolicy: {
      useDefaults: false,
      directives: CSP_DIRECTIVES,
    },
    strictTransportSecurity: isProd
      ? { maxAge: 63072000, includeSubDomains: true }
      : false,
    xFrameOptions: { action: "deny" },
    referrerPolicy: { policy: "strict-origin-when-cross-origin" },
    crossOriginEmbedderPolicy: false,
  }),
);
app.use((_req, res, next) => {
  // Helmet does not provide Permissions-Policy middleware.
  res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
  next();
});

app.use(correlationMiddleware);
app.use(httpRequestLogMiddleware);
// Private errors can exit at the Origin guard or ordinary parser before routing.
app.use("/api/control", (_req, res, next) => { res.setHeader("Cache-Control", "no-store"); next(); });
// Reject and throttle mutating API traffic before express.json() performs
// bounded-but-still-expensive body buffering/parsing. Ingest has its own
// pre-auth budget; all other writes retain the existing Origin boundary and
// then enter their per-IP write budget.
const RATE_LIMIT_WINDOW_MS = 60_000;
const INGEST_SNAPSHOT_PATH = "/api/ingest/agents";
// Match only the two ingest POST routes, not other paths under the same prefix.
app.post([INGEST_SNAPSHOT_PATH, INGEST_TICKET_PATH], requireConfiguredIngest, rateLimit({
  windowMs: RATE_LIMIT_WINDOW_MS,
  keyGenerator: (req, res) => {
    const authenticated = authenticateIngest(req, res);
    res.locals.ingestRateLimit = authenticated ? RATE_LIMIT_MAX : PRE_AUTH_RATE_LIMIT_MAX;
    return authenticated
      ? ingestPostAuthRateKey(req)
      : `preauth:${ipKeyGenerator(req.ip || "unknown", false)}`;
  },
  limit: (_req, res) => res.locals.ingestRateLimit,
  // Keep the existing in-process sliding windows. The middleware enforces
  // their admission result before either request body is parsed.
  store: {
    localKeys: true,
    increment(key) {
      const authenticated = key.startsWith("ingest:");
      const limit = authenticated ? RATE_LIMIT_MAX : PRE_AUTH_RATE_LIMIT_MAX;
      const now = Date.now();
      const decision = takeRateLimit(authenticated ? ingestRateBuckets : ingestPreAuthBuckets, key, limit, now);
      return decision.allowed
        ? { totalHits: limit - decision.remaining, resetTime: undefined }
        : { totalHits: limit + 1, resetTime: new Date(now + decision.retryAfterSeconds * 1000) };
    },
    decrement() { /* Admitted attempts aren't refunded based on the response. */ },
    resetKey(key) {
      ingestRateBuckets.delete(key);
      ingestPreAuthBuckets.delete(key);
    },
  },
  legacyHeaders: false,
  standardHeaders: false,
  handler: (req, res) => {
    // express-rate-limit sets the default request property before calling this handler.
    const { limit, resetTime } = (req as express.Request & { rateLimit: RateLimitInfo }).rateLimit;
    const retryAfterSeconds = resetTime ? Math.max(1, Math.ceil((resetTime.getTime() - Date.now()) / 1000)) : 1;
    sendRateLimitResponse(res, { allowed: false, limit, remaining: 0, retryAfterSeconds });
  },
}), (_req, res, next) => {
  res.locals.ingestPostAdmitted = true;
  next();
});
// codeql[js/missing-rate-limiting]
app.use("/api", apiMutationGuard);
const ordinaryJson = express.json({ limit: "100kb" });
app.use((req, res, next) => isAttachmentPreparationRequest(req) ? next() : ordinaryJson(req, res, next));

// Serve built frontend in production (Vite output is in dist/client, server is compiled to dist/server/index.js).
// FRONTEND_DIR is env-overridable for HTTP-level tests (issue #125).
const FRONTEND_DIR = process.env.FRONTEND_DIR || resolve(__dirname, "..", "..", "client");
// Throttle unauthenticated GET/HEAD traffic before both the static middleware
// and the unconditional SPA fallback. The limiter self-skips /api and the
// Engine.IO path prefix /socket.io/; availability must not depend on the
// frontend directory already existing at boot (issue #156).
app.use(publicGetRateLimiter);
if (existsSync(FRONTEND_DIR)) {
  app.use(express.static(FRONTEND_DIR, {
    setHeaders: assetCacheHeaders(join(FRONTEND_DIR, "assets")),
  }));
}

// ---- Configuration ----

const POLL_INTERVAL = parseInt(process.env.POLL_INTERVAL || "3000", 10);
const ACTIVE_THRESHOLD_MIN = parseInt(process.env.ACTIVE_MINUTES || "30", 10);
const OPENCLAW_BIN = process.env.OPENCLAW_BIN || "openclaw";
const DATA_DIR = process.env.DATA_DIR || join(__dirname, "data");
const PERSIST_PATH = join(DATA_DIR, "agent-prefs.json");
const INGEST_TOKEN = process.env.INGEST_API_TOKEN || "";
const ingestOrdering = parseIngestOrdering(process.env.INGEST_ORDERING) === "ticket-v1"
  ? createIngestOrdering()
  : null;
/** Base directory for OpenClaw agent session transcripts */
const AGENTS_DIR = process.env.OPENCLAW_AGENTS_DIR || join(process.env.HOME || "/root", ".openclaw", "agents");

/**
 * Data source mode:
 *   "auto"    — try CLI polling; on operator-action-required failure with an ingest token, use ingest-only
 *   "cli"     — always poll via local openclaw CLI (original behavior)
 *   "ingest"  — only accept pushed data via the ingest API (no local CLI needed)
 */
const configuredDataSource = (process.env.DATA_SOURCE || "auto").toLowerCase();
// Unknown values fail safe to auto, which keeps CLI as the initial writer.
const DATA_SOURCE: ConfiguredDataSource = configuredDataSource === "cli"
  || configuredDataSource === "ingest"
  ? configuredDataSource
  : "auto";
let dataSourceState = createInitialDataSourceState(DATA_SOURCE, !!INGEST_TOKEN);
let cliPollHealth: CliPollHealth = INITIAL_CLI_POLL_HEALTH;

// ---- Known agents from config ----

/** Load persisted agent preferences (pixelEnabled, spriteId, tags, recipe) from disk */
function loadPersistedPrefs(): Map<string, PersistedPrefs> {
  try {
    if (!existsSync(PERSIST_PATH)) return new Map();
    const raw = readFileSync(PERSIST_PATH, "utf-8");
    const data = JSON.parse(raw);
    const map = new Map<string, PersistedPrefs>();
    let invalidAgentIdCount = 0;

    for (const [k, v] of Object.entries(data)) {
      try { parseAgentId(k); }
      catch {
        invalidAgentIdCount++;
        continue;
      }
      const prefs = parsePersistedPrefs(v);
      if (prefs) {
        map.set(k, prefs);
      } else {
        logger.warn({ agentId: k, subsystem: "prefs" }, "skipping invalid persisted prefs");
      }
    }
    if (invalidAgentIdCount > 0) logger.warn({ subsystem: "prefs", invalidAgentIdCount }, "skipping persisted prefs with invalid agent IDs");
    return map;
  } catch (err) {
    logger.warn({ err, subsystem: "prefs" }, "failed to load persisted prefs");
    return new Map();
  }
}

/** Save agent preferences to disk */
function savePersistedPrefs(onReplaced: () => void) {
  mkdirSync(DATA_DIR, { recursive: true });
  atomicWriteFileSync(
    dirname(PERSIST_PATH),
    basename(PERSIST_PATH),
    serializeAgentPreferences(AGENT_REGISTRY, savedPrefs),
    { onReplaced },
  );
}

function finishPreferenceSave(res: Response, result: PreferenceSaveResult, body: Record<string, unknown>): void {
  if (!result.saved) {
    logger.error({ err: toError(result.error, "Unconfirmed preference durability"), subsystem: "persist" }, "preference replacement completed but durability could not be confirmed");
    res.status(503).json({ error: "Preferences applied, but durable saving could not be confirmed. Retry saving." });
    return;
  }
  res.json(body);
}

// An explicit roster is authoritative and must validate before runtime startup.
const configuredRoster = loadAgentRoster(process.env.AGENT_ROSTER_PATH);
const savedPrefs = loadPersistedPrefs();
const AGENT_REGISTRY = createAgentRegistry(configuredRoster, savedPrefs);

// ---- Rooms ----

const rooms: Room[] = [...DEFAULT_ROOMS];

/** Determine which room an agent should be in based on their first tag.
 *  Shared helper — see shared/types.ts for the implementation. */
const resolveRoom = resolveRoomByTags;

// ---- State ----

const agentStates = new Map<string, AgentState>();
/** Transcript paths discovered from CLI session data, keyed by agentId */
const agentTranscriptPaths = new Map<string, string>();

// ---- CLI data source ----

interface CliSessionsResult {
  sessions: CliSession[];
  count: number;
  sourceError?: boolean;
  cliFailureKind?: CliFailureKind;
  error?: unknown;
}

/**
 * Poll OpenClaw sessions via CLI.
 *
 * Uses `openclaw sessions --all-agents --json --active <minutes>` to get
 * recently-active sessions, then maps them to agent states.
 */
export function pollSessions(runExecFile: typeof execFile = execFile): Promise<CliSessionsResult> {
  return new Promise((resolve) => {
    const args = [
      "sessions",
      "--all-agents",
      "--json",
      "--active", String(ACTIVE_THRESHOLD_MIN),
    ];

    // Environment keys are case-insensitive on Windows. Filtering entries
    // avoids leaking a differently-cased spelling after spreading process.env
    // into an ordinary case-sensitive object.
    const childEnv = Object.fromEntries(
      Object.entries(process.env).filter(
        ([key]) => key.toUpperCase() !== "INGEST_API_TOKEN",
      ),
    );

    runExecFile(OPENCLAW_BIN, args, { ...OPENCLAW_SESSIONS_EXEC_OPTIONS, env: childEnv }, (err, stdout, stderr) => {
      if (err) {
        const cliFailureKind = classifyCliExecError(err);
        resolve({ sessions: [], count: 0, sourceError: true, cliFailureKind, error: err });
        return;
      }

      try {
        const data = JSON.parse(stdout);
        if (!Array.isArray(data?.sessions)) {
          throw new TypeError("OpenClaw sessions JSON must contain a sessions array");
        }
        resolve({
          sessions: data.sessions,
          count: data.count || 0,
        });
      } catch (parseErr) {
        resolve({
          sessions: [],
          count: 0,
          sourceError: true,
          cliFailureKind: "transient",
          error: parseErr,
        });
      }
    });
  });
}

/**
 * Determine agent activity from session data.
 *
 * Heuristics:
 * - recently updated + high output tokens → typing/running
 * - recently updated + high input tokens → reading
 * - moderate staleness → thinking
 * - stale → idle/sleeping
 */
function inferActivity(session: CliSession): AgentActivity {
  const updatedAt = session.updatedAt;
  if (!updatedAt) return "idle";

  const ageMs = Date.now() - updatedAt;
  const ageMin = ageMs / 60000;

  // Very stale → sleeping
  if (ageMin > ACTIVE_THRESHOLD_MIN) return "sleeping";
  // Quite stale → idle
  if (ageMin > 10) return "idle";

  // Active session — infer from token patterns
  const hasOutput = (session.outputTokens ?? 0) > 100;
  const hasInput = (session.inputTokens ?? 0) > 500;

  if (ageMin < 2 && hasOutput) return "typing";
  if (ageMin < 2 && hasInput) return "reading";

  if (ageMin < 5) return "thinking";

  return "idle";
}

/**
 * Map CLI session data to agent states.
 *
 * Aggregates sessions by agentId — picks the most recently updated session
 * to determine the agent's current activity.
 */
function mapToAgentStates(cliSessions: CliSession[]): Map<string, AgentState> {
  // Group sessions by agentId
  const byAgent = new Map<string, CliSession[]>();
  for (const s of cliSessions) {
    const agentId = s.agentId;
    if (!agentId) continue;
    const list = byAgent.get(agentId) || [];
    list.push(s);
    byAgent.set(agentId, list);
  }

  const results = new Map<string, AgentState>();

  // Process all registered agents (including those without active sessions)
  for (const [agentId, known] of AGENT_REGISTRY) {
    const sessions = byAgent.get(agentId);
    const sorted = sessions ? [...sessions].sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0)) : [];
    const latestSession = sorted[0];
    agentTranscriptPaths.delete(agentId);

    if (latestSession) {
      const activity = inferActivity(latestSession);
      const model = latestSession.model
        ? `${latestSession.modelProvider}/${latestSession.model}`
        : "unknown";

      // Capture transcript path for message ticker polling
      if (latestSession.sessionId) {
        const transcriptPath = resolveTranscriptPath(
          AGENTS_DIR,
          agentId,
          latestSession.sessionId,
        );
        if (transcriptPath) agentTranscriptPaths.set(agentId, transcriptPath);
      }

      results.set(agentId, {
        id: agentId,
        name: known.name,
        activity,
        model,
        sessionKey: latestSession.key,
        active: true,
        lastActivity: latestSession.updatedAt ?? Date.now(),
        tokens: latestSession.totalTokens
          ? {
            used: latestSession.totalTokens,
            limit: latestSession.contextTokens ?? 100000,
            inputTokens: latestSession.inputTokens,
            outputTokens: latestSession.outputTokens,
          }
          : undefined,
        characterSpriteId: known.characterSpriteId,
        pixelEnabled: known.pixelEnabled,
        tags: known.tags,
        recipe: known.recipe,
        roomId: resolveRoom(known.tags),
        subAgents: sessions
          ?.filter((s) => s.kind === "subagent")
          .map((s) => ({
            id: s.key,
            name: s.key.split("/").pop() || s.key,
            task: undefined,
            spawnedAt: s.updatedAt ?? Date.now(),
            status: s.status === "completed" ? "completed" as const : s.abortedLastRun ? "failed" as const : "running" as const,
          })),
        sessionUptime: latestSession.updatedAt ? (Date.now() - latestSession.updatedAt) / 1000 : undefined,
      });
    } else {
      // No active session — agent is sleeping
      results.set(agentId, {
        id: agentId,
        name: known.name,
        activity: "sleeping",
        model: "unknown",
        sessionKey: "",
        active: false,
        lastActivity: 0,
        characterSpriteId: known.characterSpriteId,
        pixelEnabled: known.pixelEnabled,
        tags: known.tags,
        recipe: known.recipe,
        roomId: resolveRoom(known.tags),
      });
    }
  }

  return results;
}

// ---- Message Ticker ----

/** Maximum messages to keep in the rolling buffer */
const TICKER_BUFFER_SIZE = 30;
/** Maximum characters per ticker message */
const TICKER_MAX_CHARS = 150;
/** Maximum characters accepted from an untrusted transcript message ID */
const TICKER_MAX_ID_CHARS = 128;

/**
 * Compute the bounded ticker-message id for a transcript line. Both the
 * raw `__openclaw.id` path and the synthetic `${agentId}-${digest32}`
 * path are bounded by `TICKER_MAX_ID_CHARS`. The clamp truncates the
 * agentId prefix only — slicing the entire candidate would strip the
 * digest and collapse every message for that agent to the same id
 * (suppressed by `seenIds`).
 *
 * Exported for unit testing — `tailTranscript` only calls it with
 * already-validated inputs, but the synthetic-id length depends only
 * on `agentId` and `digest32` (no path/IO), so it can be exercised
 * with arbitrary-length agentIds.
 */
export function boundTickerMessageId(
  rawId: string | null,
  agentId: string,
  digest32: string,
): string {
  const syntheticAgentMax = Math.max(0, TICKER_MAX_ID_CHARS - 1 - digest32.length);
  const syntheticId = `${agentId.slice(0, syntheticAgentMax)}-${digest32}`;
  const candidate = typeof rawId === "string"
    && rawId.length > 0
    && rawId.length <= TICKER_MAX_ID_CHARS
    ? rawId
    : syntheticId;
  return candidate.length > TICKER_MAX_ID_CHARS
    ? candidate.slice(0, TICKER_MAX_ID_CHARS)
    : candidate;
}
/** Maximum JSONL record size parsed into memory; oversized records are skipped */
const TICKER_MAX_RECORD_BYTES = 1024 * 1024;
/** How far back to look for messages (ms) */
const TICKER_MAX_AGE = 5 * 60 * 1000; // 5 minutes

const tickerMessages: TickerMessage[] = [];
/**
 * Track the byte offset of the last read position per transcript so we only
 * read newly-appended lines on each poll cycle instead of the whole file.
 */
interface TranscriptReadCursor {
  offset: number;
  device: number;
  inode: number;
  modifiedMs: number;
  digest: string;
  seenIds: string[];
}

const lastReadCursor = new Map<string, TranscriptReadCursor>();

const EMPTY_TRANSCRIPT_DIGEST = "0".repeat(64);

function advanceTranscriptDigest(
  digest: string,
  recordDigest: Buffer,
): string {
  return createHash("sha256")
    .update(Buffer.from(digest, "hex"))
    .update(recordDigest)
    .digest("hex");
}

/**
 * Read and digest the committed prefix of a transcript from offset 0 to
 * `length`. O(n) over `length` — issue #217 tracks moving this to
 * an incremental digest state in the cursor so append-only polls
 * don't rehash the full prefix.
 */
async function readTranscriptDigest(
  fileHandle: FileHandle,
  length: number,
): Promise<string | null> {
  let digest = EMPTY_TRANSCRIPT_DIGEST;
  let recordHash = createHash("sha256");
  let recordLength = 0;
  const buffer = Buffer.alloc(Math.min(64 * 1024, Math.max(length, 1)));
  let bytesRemaining = length;
  let position = 0;

  while (bytesRemaining > 0) {
    const readLength = Math.min(buffer.length, bytesRemaining);
    const { bytesRead } = await fileHandle.read(
      buffer,
      0,
      readLength,
      position,
    );
    if (bytesRead !== readLength) return null;

    let chunkOffset = 0;
    while (chunkOffset < bytesRead) {
      const newlineIndex = buffer.indexOf(0x0a, chunkOffset);
      const segmentEnd = newlineIndex === -1 || newlineIndex >= bytesRead
        ? bytesRead
        : newlineIndex + 1;
      const segment = buffer.subarray(chunkOffset, segmentEnd);
      recordHash.update(segment);
      recordLength += segment.length;
      if (newlineIndex === -1 || newlineIndex >= bytesRead) break;
      digest = advanceTranscriptDigest(digest, recordHash.digest());
      recordHash = createHash("sha256");
      recordLength = 0;
      chunkOffset = segmentEnd;
    }

    bytesRemaining -= bytesRead;
    position += bytesRead;
  }
  return recordLength === 0 ? digest : null;
}

/**
 * Extract displayable text from a message content block.
 * Returns the first text content found, truncated.
 */
function extractText(content: unknown): string {
  if (typeof content === "string") {
    return content.slice(0, TICKER_MAX_CHARS);
  }
  if (Array.isArray(content)) {
    for (const block of content) {
      if (!block || typeof block !== "object") continue;
      const b = block as Record<string, unknown>;
      // Skip non-text content blocks (thinking, tool calls, tool results)
      if (b.type === "thinking" || b.type === "tool_use" || b.type === "tool_result") continue;
      if (b.type === "text" && typeof b.text === "string") {
        return b.text.slice(0, TICKER_MAX_CHARS);
      }
    }
  }
  return "";
}

/**
 * Tail the transcript JSONL for a given session and extract new messages.
 * Uses a byte-offset to seek directly to the end of what was already read,
 * so each poll cycle reads only the newly-appended lines.
 */
export async function tailTranscript(
  agentId: string,
  agentName: string,
  transcriptPath: string | undefined,
  options: { afterInitialStat?: () => void | Promise<void> } = {},
): Promise<TickerMessage[]> {
  if (
    !transcriptPath
    || !isTranscriptPathContained(AGENTS_DIR, agentId, transcriptPath)
  ) {
    return [];
  }

  const key = `${agentId}:${transcriptPath}`;

  // Open first, then inspect and stream through the same descriptor. A path
  // lookup followed by a separate open can cross a rotation boundary and pair
  // one inode's identity with another inode's bytes.
  let fileHandle: FileHandle | undefined;
  try {
    fileHandle = await openAsync(transcriptPath, "r");
  } catch {
    // File doesn't exist or is unreadable — skip silently
    return [];
  }

  let fileSize: number;
  let device: number;
  let inode: number;
  let modifiedMs: number;
  let offset = 0;
  let digest = EMPTY_TRANSCRIPT_DIGEST;
  const previousCursor = lastReadCursor.get(key);
  const baselineSeenIds = new Set(previousCursor?.seenIds ?? []);
  let seenIds = new Set(baselineSeenIds);
  try {
    const fileStat = await fileHandle.stat();
    fileSize = fileStat.size;
    device = fileStat.dev;
    inode = fileStat.ino;
    modifiedMs = fileStat.mtimeMs;

    const sameFile = previousCursor?.device === device
      && previousCursor.inode === inode;
    if (sameFile && fileSize >= previousCursor.offset) {
      const metadataUnchanged = fileSize === previousCursor.offset
        && modifiedMs === previousCursor.modifiedMs;
      const prefixDigest = metadataUnchanged
        ? previousCursor.digest
        : await readTranscriptDigest(fileHandle, previousCursor.offset);
      if (prefixDigest === previousCursor.digest) {
        offset = previousCursor.offset;
        digest = previousCursor.digest;
      }
    }
  } catch {
    await fileHandle.close().catch(() => {});
    return [];
  }

  try {
    await options.afterInitialStat?.();
  } catch {
    await fileHandle.close().catch(() => {});
    return [];
  }

  const newMessages: TickerMessage[] = [];
  const processLine = (
    rawLine: Buffer,
    recordDigest: Buffer,
    messages: TickerMessage[],
    knownIds: Set<string>,
  ) => {
      const content = rawLine[rawLine.length - 1] === 0x0d
        ? rawLine.subarray(0, -1)
        : rawLine;
      const line = content.toString("utf-8");

      if (!line.trim()) return;
      try {
        const msg = JSON.parse(line);

        // Only extract assistant and user messages with text
        const role = msg.role;
        if (role !== "assistant" && role !== "user") return;

        const text = extractText(msg.content);
        if (!text || text.length < 5) return;

        // Skip heartbeat messages
        if (text.startsWith("HEARTBEAT_OK") || text.includes("HEARTBEAT.md")) return;

        const rawId = msg.__openclaw?.id;
        const id = boundTickerMessageId(
          typeof rawId === "string" && rawId.length > 0 ? rawId : null,
          agentId,
          recordDigest.toString("hex").slice(0, 32),
        );
        const timestamp = msg.timestamp ?? msg.__openclaw?.ts ?? Date.now();
        if (typeof timestamp !== "number" || !Number.isFinite(timestamp)) return;

        // Age check
        if (Date.now() - timestamp > TICKER_MAX_AGE) return;

        if (knownIds.has(id)) return;
        knownIds.add(id);
        messages.push({ id, agentId, agentName, role, text, timestamp });
      } catch {
        // Skip malformed lines
      }
    };

  let committedOffset = offset;
  let baselineOffset = offset;
  let baselineModifiedMs = modifiedMs;

  try {
    // Drain to the descriptor's current EOF, then fstat and repeat if a writer
    // appended while the read was in flight. The path may already have been
    // rotated; the open descriptor still owns those final old-file records.
    for (let pass = 0; pass < 3; pass++) {
      const readStart = committedOffset;
      let physicalBytesRead = 0;
      let bytesCommitted = 0;
      let recordLength = 0;
      let recordHash = createHash("sha256");
      // Accumulate content segments in an array and `Buffer.concat` once per
      // record (at the newline terminator), not once per chunk. The
      // previous `pending = Buffer.concat([pending, contentSegment])` was
      // O(n^2) for an n-byte record split across many chunks.
      let pendingLength = 0;
      const pendingSegments: Buffer[] = [];
      let recordTooLarge = false;
      const passMessages: TickerMessage[] = [];
      const passSeenIds = new Set(seenIds);
      const stream = fileHandle.createReadStream({
        start: readStart,
        autoClose: false,
      });

      for await (const rawChunk of stream) {
        const chunk = rawChunk as Buffer;
        physicalBytesRead += chunk.length;
        let chunkOffset = 0;
        while (chunkOffset < chunk.length) {
          const newlineIndex = chunk.indexOf(0x0a, chunkOffset);
          const segmentEnd = newlineIndex === -1
            ? chunk.length
            : newlineIndex + 1;
          const segment = chunk.subarray(chunkOffset, segmentEnd);
          recordHash.update(segment);
          recordLength += segment.length;

          if (!recordTooLarge) {
            const contentSegment = newlineIndex === -1
              ? segment
              : segment.subarray(0, -1);
            if (pendingLength + contentSegment.length <= TICKER_MAX_RECORD_BYTES) {
              pendingSegments.push(contentSegment);
              pendingLength += contentSegment.length;
            } else {
              pendingSegments.length = 0;
              pendingLength = 0;
              recordTooLarge = true;
            }
          }

          if (newlineIndex === -1) break;
          bytesCommitted += recordLength;
          const recordDigest = recordHash.digest();
          if (!recordTooLarge) {
            const pending = pendingLength === 0
              ? Buffer.alloc(0)
              : Buffer.concat(pendingSegments, pendingLength);
            processLine(pending, recordDigest, passMessages, passSeenIds);
          }
          digest = advanceTranscriptDigest(digest, recordDigest);
          recordLength = 0;
          recordHash = createHash("sha256");
          pendingSegments.length = 0;
          pendingLength = 0;
          recordTooLarge = false;
          chunkOffset = segmentEnd;
        }
      }

      committedOffset = readStart + bytesCommitted;
      const finalStat = await fileHandle.stat();
      // Rehash whenever the committed prefix or mtime changed. A real
      // perf fix for issue #217 needs incremental digest state in the cursor.
      const needsVerification = committedOffset !== baselineOffset
        || finalStat.mtimeMs !== baselineModifiedMs;
      const verifiedDigest = needsVerification
        ? await readTranscriptDigest(fileHandle, committedOffset)
        : digest;
      if (finalStat.size < committedOffset || verifiedDigest !== digest) {
        // The inode was truncated or rewritten while it was being consumed.
        // Discard observations from the unstable generation and retry from 0.
        newMessages.length = 0;
        committedOffset = 0;
        baselineOffset = 0;
        digest = EMPTY_TRANSCRIPT_DIGEST;
        seenIds = new Set(baselineSeenIds);
        baselineModifiedMs = finalStat.mtimeMs;
        continue;
      }

      seenIds = passSeenIds;
      newMessages.push(...passMessages);
      modifiedMs = finalStat.mtimeMs;
      baselineOffset = committedOffset;
      baselineModifiedMs = finalStat.mtimeMs;
      const physicalEnd = readStart + physicalBytesRead;
      if (finalStat.size <= physicalEnd) break;
    }

    // Avoid re-hashing a stable prefix on quiet polls. Any size or mtime
    // change triggers full-prefix verification on the next call.
    lastReadCursor.set(key, {
      offset: committedOffset,
      device,
      inode,
      modifiedMs,
      digest,
      seenIds: Array.from(seenIds).slice(-256),
    });
    return newMessages;
  } catch {
    // A failed stream must not advance the cursor or emit a partial batch.
    return [];
  } finally {
    await fileHandle.close().catch(() => {});
  }
}

/**
 * Prune read offsets for agents that are no longer active
 */
function pruneReadOffsets(activeAgentIds: Set<string>): void {
  for (const key of lastReadCursor.keys()) {
    const agentId = key.split(':')[0];
    if (!activeAgentIds.has(agentId)) {
      lastReadCursor.delete(key);
    }
  }
}

/**
 * Poll messages from all active agent transcripts.
 */
async function pollMessages(): Promise<void> {
  const promises: Promise<TickerMessage[]>[] = [];

  // Collect active agent IDs for pruning
  const activeAgentIds = new Set<string>();

  for (const [agentId, state] of agentStates) {
    if (!state.active) continue;
    activeAgentIds.add(agentId);

    const known = AGENT_REGISTRY.get(agentId);
    if (!known) continue;

    const transcriptPath = agentTranscriptPaths.get(agentId);
    if (transcriptPath) {
      promises.push(tailTranscript(agentId, known.name, transcriptPath));
    }
  }

  // Prune read offsets for inactive agents
  pruneReadOffsets(activeAgentIds);

  const results = await Promise.all(promises);
  const newMsgs = results.flat();

  // Prune messages older than TICKER_MAX_AGE from the rolling buffer
  const cutoff = Date.now() - TICKER_MAX_AGE;
  let i = 0;
  while (i < tickerMessages.length && tickerMessages[i].timestamp < cutoff) i++;
  const pruned = i > 0;
  if (pruned) tickerMessages.splice(0, i);

  if (newMsgs.length > 0) {
    // Insert each new message in sorted order (binary search)
    // Use <= so equal-timestamp messages insert after existing ones (stable order)
    for (const msg of newMsgs) {
      let lo = 0;
      let hi = tickerMessages.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (tickerMessages[mid].timestamp <= msg.timestamp) lo = mid + 1;
        else hi = mid;
      }
      tickerMessages.splice(lo, 0, msg);
    }

    // Trim to buffer size
    while (tickerMessages.length > TICKER_BUFFER_SIZE) {
      tickerMessages.shift();
    }
  }

  // Broadcast whenever the snapshot changed (new messages OR pruning)
  if (newMsgs.length > 0 || pruned) {
    io.emit("ticker:messages", tickerMessages);
  }
}

// ---- Polling loop ----

/**
 * Guard against overlapping poll cycles: if a previous invocation is still
 * awaiting the CLI or transcript reads, skip the next tick rather than
 * running concurrently and racing on shared state.
 */
let isPolling = false;

async function pollAndBroadcast(): Promise<void> {
  if (!isCliPollingActive(dataSourceState) || isPolling) return;
  isPolling = true;
  const cycleLog = logger.child({ cycleId: randomUUID(), subsystem: "poll" });
  try {
    const { sessions, sourceError, cliFailureKind, error } = await pollSessions();
    if (sourceError && cliFailureKind) {
      const nextState = applyCliFailure(dataSourceState, cliFailureKind);
      if (nextState !== dataSourceState) {
        dataSourceState = nextState;
        if (pollTimer) {
          clearInterval(pollTimer);
          pollTimer = undefined;
        }
        cycleLog.warn({
          err: error,
          configured: dataSourceState.configured,
          effective: dataSourceState.effective,
          failureKind: cliFailureKind,
        }, "CLI unavailable without operator action; transitioned permanently to ingest-only");
        return;
      }

      const healthUpdate = updateCliPollHealth(cliPollHealth, cliFailureKind);
      cliPollHealth = healthUpdate.health;
      if (healthUpdate.action === "incident") {
        cycleLog.error({
          err: error,
          failureKind: cliFailureKind,
          count: cliPollHealth.consecutiveFailures,
        }, "cli error");
      } else if (healthUpdate.action === "reminder") {
        cycleLog.warn({
          failureKind: cliFailureKind,
          count: cliPollHealth.consecutiveFailures,
        }, "cli error (ongoing)");
      }
    } else if (!sourceError) {
      const priorHealth = cliPollHealth;
      const healthUpdate = updateCliPollHealth(cliPollHealth, null);
      cliPollHealth = healthUpdate.health;
      if (healthUpdate.action === "recovered") {
        cycleLog.info({
          failureKind: priorHealth.lastFailureKind,
          count: priorHealth.consecutiveFailures,
        }, "cli polling recovered");
      }
    }
    const agentMap = sourceError ? undefined : mapToAgentStates(sessions);
    const { applied, snapshot } = applyAgentSnapshot(agentStates, agentMap, { sourceError });

    if (applied) {
      // Every accepted CLI snapshot refreshes clients, including unchanged data.
      io.emit("agents:update", snapshot);
    }

    // Poll messages from transcripts
    await pollMessages();
  } catch (err) {
    cycleLog.error({ err }, "poll cycle failed");
  } finally {
    isPolling = false;
  }
}

// ---- Ingest API (receives data from OpenClaw host collector) ----

export type IngestTokenCrypto = Readonly<{
  digestToken: (token: string) => Buffer;
  compareDigests: (configured: Buffer, provided: Buffer) => boolean;
}>;

export const INGEST_TOKEN_DIGEST_CONTEXT =
  "openclaw-pixel-agents:ingest-token:v1";

export const defaultIngestTokenCrypto = Object.freeze<IngestTokenCrypto>({
  // HMAC treats each bearer token as cryptographic key material and produces
  // a fixed 32-byte value without misclassifying the token as a stored user
  // password. Node encodes both string token sources as UTF-8.
  digestToken: (token) =>
    createHmac("sha256", token)
      .update(INGEST_TOKEN_DIGEST_CONTEXT)
      .digest(),
  compareDigests: timingSafeEqual,
});

export function createIngestAuthenticator(
  ingestToken: string,
  crypto: IngestTokenCrypto = defaultIngestTokenCrypto,
): (req: express.Request, res: express.Response) => boolean {
  // Pre-compute a fixed-length HMAC-SHA-256 digest so the comparison never
  // leaks the configured token length via timing (CWE-208). Both sides are
  // always 32 bytes regardless of token length.
  const configuredDigest = ingestToken
    ? crypto.digestToken(ingestToken)
    : Buffer.alloc(32);

  return (req: express.Request, _res: express.Response): boolean => {
    if (!ingestToken) return false;
    const auth = req.headers.authorization;
    if (!auth || !auth.startsWith("Bearer ")) return false;
    const providedDigest = crypto.digestToken(auth.slice(7));
    return crypto.compareDigests(configuredDigest, providedDigest);
  };
}

export const authenticateIngest = createIngestAuthenticator(INGEST_TOKEN);

/**
 * Reset ingest rate-limit buckets. Exported for test isolation only —
 * production code should never call this.
 */
export function _resetRateLimitBuckets(): void {
  ingestRateBuckets.clear();
  ingestPreAuthBuckets.clear();
  publicGetRateBuckets.clear();
  apiWriteRateBuckets.clear();
}

/** @deprecated Use _resetRateLimitBuckets — alias kept for import compatibility. */
export const _resetIngestRateBuckets = _resetRateLimitBuckets;

/**
 * POST /api/ingest/agents
 *
 * Accepts agent session data pushed from the OpenClaw host via the collector script.
 * Payload: { sessions: CliSession[], generatedAt: string }
 *
 * When valid ingest data arrives, it replaces the CLI-poll result and broadcasts.
 */

// In-process rate limiters:
// - PRE_AUTH: throttles unauthenticated/failed-token attempts per IP (CWE-770)
// - POST_AUTH: caps authenticated push frequency per token digest
// - PUBLIC_GET: app-wide throttle for unauthenticated GET traffic (SPA + static)
// - PREFS_WRITE: caps agent preference persistence/broadcasts per IP
// - LAYOUT_WRITE: caps layout filesystem mutations/broadcasts per IP
function parseRateLimitMax(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  if (!/^\d+$/.test(raw)) {
    throw new Error(`Invalid ${name} value: "${raw}". Expected a positive integer.`);
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`Invalid ${name} value: "${raw}". Expected a positive integer.`);
  }
  return value;
}

const RATE_LIMIT_MAX = parseRateLimitMax("RATE_LIMIT_MAX", 10);
const PRE_AUTH_RATE_LIMIT_MAX = parseRateLimitMax("PRE_AUTH_RATE_LIMIT_MAX", 5);
// A cold office loads roughly 80 static assets; allow several browsers sharing one IP.
const PUBLIC_GET_RATE_LIMIT_MAX = parseRateLimitMax("PUBLIC_GET_RATE_LIMIT_MAX", 512);
const PREFS_WRITE_RATE_LIMIT_MAX = parseRateLimitMax("PREFS_WRITE_RATE_LIMIT_MAX", 60);
// The editor can autosave every two seconds (30/minute) and this bucket also
// covers create/delete/keepalive writes, so keep 3x headroom for normal use.
const LAYOUT_WRITE_RATE_LIMIT_MAX = parseRateLimitMax("LAYOUT_WRITE_RATE_LIMIT_MAX", 90);
const ingestRateBuckets = new Map<string, number[]>();
const ingestPreAuthBuckets = new Map<string, number[]>();
const publicGetRateBuckets = new Map<string, number[]>();
const apiWriteRateBuckets = new Map<string, number[]>();

type RateLimitDecision =
  | Readonly<{ allowed: true; limit: number; remaining: number }>
  | Readonly<{ allowed: false; limit: number; remaining: 0; retryAfterSeconds: number }>;

function takeRateLimit(
  buckets: Map<string, number[]>,
  key: string,
  limit: number,
  now = Date.now(),
): RateLimitDecision {
  const windowStart = now - RATE_LIMIT_WINDOW_MS;
  const recent = (buckets.get(key) || []).filter(timestamp => timestamp > windowStart);

  if (recent.length >= limit) {
    // Keep the filtered bucket so entries that expired between prune ticks do
    // not inflate the next Retry-After calculation.
    buckets.set(key, recent);
    return {
      allowed: false,
      limit,
      remaining: 0,
      retryAfterSeconds: Math.max(1, Math.ceil((recent[0] + RATE_LIMIT_WINDOW_MS - now) / 1000)),
    };
  }

  recent.push(now);
  buckets.set(key, recent);
  return { allowed: true, limit, remaining: limit - recent.length };
}

function sendRateLimitResponse(
  res: express.Response,
  decision: Extract<RateLimitDecision, { allowed: false }>,
): void {
  res.setHeader("X-RateLimit-Limit", String(decision.limit));
  res.setHeader("X-RateLimit-Remaining", String(decision.remaining));
  res.setHeader("Retry-After", String(decision.retryAfterSeconds));
  res.status(429).json({ error: "Too many requests" });
}

/**
 * Middleware: applies the public rate limit and returns 429 when exceeded.
 * Scope contract (issues #125 and #156): only GET and HEAD requests outside
 * the API namespace and the Engine.IO path prefix ("/socket.io/") are counted.
 * HEAD is included because express.static and the SPA sendFile fallback
 * perform the same filesystem work for HEAD as for GET — leaving it uncounted
 * would let clients bypass the bound. Exemptions use exact namespace
 * boundaries so sibling public paths (for example, "/apiary" or
 * "/socket.io-client") stay rate-limited. Bare "/socket.io" is not consumed
 * by Engine.IO and remains in the public SPA/static bucket.
 */
function publicGetRateLimiter(req: express.Request, res: express.Response, next: express.NextFunction): void {
  if (req.method !== "GET" && req.method !== "HEAD") { next(); return; }
  if (req.path === "/api" || req.path.startsWith("/api/")) { next(); return; }
  // Engine.IO intercepts "/socket.io/*" on the HTTP server. Bare "/socket.io"
  // falls through to the SPA fallback and must still consume this budget.
  if (req.path.startsWith("/socket.io/")) { next(); return; }
  const ip = req.ip || "unknown";
  const decision = takeRateLimit(publicGetRateBuckets, `get:${ip}`, PUBLIC_GET_RATE_LIMIT_MAX);
  if (!decision.allowed) {
    sendRateLimitResponse(res, decision);
    return;
  }
  next();
}

// Prune every bucket map on the same interval to prevent memory leaks.
const ingestPruneTimer = setInterval(() => {
  const cutoff = Date.now() - RATE_LIMIT_WINDOW_MS;
  for (const [key, timestamps] of ingestRateBuckets) {
    const pruned = timestamps.filter(t => t > cutoff);
    if (pruned.length === 0) ingestRateBuckets.delete(key);
    else ingestRateBuckets.set(key, pruned);
  }
  for (const [key, timestamps] of ingestPreAuthBuckets) {
    const pruned = timestamps.filter(t => t > cutoff);
    if (pruned.length === 0) ingestPreAuthBuckets.delete(key);
    else ingestPreAuthBuckets.set(key, pruned);
  }
  for (const [key, timestamps] of publicGetRateBuckets) {
    const pruned = timestamps.filter(t => t > cutoff);
    if (pruned.length === 0) publicGetRateBuckets.delete(key);
    else publicGetRateBuckets.set(key, pruned);
  }
  for (const [key, timestamps] of apiWriteRateBuckets) {
    const pruned = timestamps.filter(t => t > cutoff);
    if (pruned.length === 0) apiWriteRateBuckets.delete(key);
    else apiWriteRateBuckets.set(key, pruned);
  }
}, RATE_LIMIT_WINDOW_MS);
ingestPruneTimer.unref?.();

function ingestPostAuthRateKey(req: express.Request): string {
  const rawKey = req.headers.authorization || req.ip || "unknown";
  let hash = 0;
  for (let i = 0; i < rawKey.length; i++) {
    hash = ((hash << 5) - hash + rawKey.charCodeAt(i)) | 0;
  }
  return `ingest:${hash}`;
}

function requireConfiguredIngest(
  _req: express.Request,
  res: express.Response,
  next: express.NextFunction,
): void {
  // Preserve the existing 501 contract while rejecting before JSON parsing.
  if (!INGEST_TOKEN) {
    res.status(501).json({ error: "Ingest not configured (no INGEST_API_TOKEN)" });
    return;
  }
  next();
}

function requireActiveIngest(req: express.Request, res: Response, next: express.NextFunction): void {
  if (!authenticateIngest(req, res)) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }

  // Single-writer principle: authenticated pushes cannot race CLI snapshots.
  if (!isIngestWritesActive(dataSourceState)) {
    res.status(409).json({ error: "Ingest unavailable while CLI polling is active" });
    return;
  }
  next();
}

// Both routes share the ingest limiter before JSON parsing.
app.post(INGEST_TICKET_PATH, requireActiveIngest, (_req, res) => {
  if (!ingestOrdering) {
    res.status(409).json({ code: "ordering-disabled", error: "Ordered ingest is disabled" });
    return;
  }
  const ticket = ingestOrdering.issue();
  if (ticket === null) {
    res.status(503).json({ code: "ticket-capacity", error: "Ingest ticket capacity reached" });
    return;
  }
  res.set("Cache-Control", "no-store").status(201).json({ ticket });
});

app.post(INGEST_SNAPSHOT_PATH, requireActiveIngest, (req, res) => {
  const ticket: unknown = req.body?.ticket;
  if (!ingestOrdering && Object.prototype.hasOwnProperty.call(req.body ?? {}, "ticket")) {
    res.status(409).json({ code: "ordering-disabled", error: "Ordered ingest is disabled" });
    return;
  }
  if (ingestOrdering && !isIngestTicket(ticket)) {
    res.status(400).json({ code: "malformed-ticket", error: "Missing or invalid ingest ticket" });
    return;
  }
  const sessions = req.body?.sessions;
  if (!Array.isArray(sessions)) {
    res.status(400).json({ error: "Missing or invalid 'sessions' array" });
    return;
  }
  if (sessions.length > 50) {
    res.status(413).json({ error: "Payload too large: maximum 50 sessions allowed" });
    return;
  }

  const parsedSessionsResult = parseIngestSessions(
    sessions,
    new Set(AGENT_REGISTRY.keys()),
  );
  if (!parsedSessionsResult.ok) {
    logger.warn({
      subsystem: "ingest",
      validationCode: parsedSessionsResult.error.code,
      sessionIndex: parsedSessionsResult.error.sessionIndex,
      field: parsedSessionsResult.error.field,
    }, "ingest payload rejected");
    res.status(400).json({ error: "Invalid sessions payload" });
    return;
  }

  const parsed = parsedSessionsResult.sessions;
  const apply = () => applyAgentSnapshot(agentStates, mapToAgentStates(parsed)).snapshot;
  const result = ingestOrdering && isIngestTicket(ticket)
    ? ingestOrdering.submit(ticket, parsed, apply)
    : null;
  if (result && result.outcome !== "applied") {
    const context = { subsystem: "ingest", outcome: result.outcome };
    if (result.outcome === "stale" || result.outcome === "duplicate") {
      logger.info(context, "ingest snapshot skipped");
      res.json({ ok: true, outcome: result.outcome });
    } else {
      logger.warn(context, "ingest snapshot rejected");
      const error = result.outcome === "invalid-ticket" ? "Ingest ticket is no longer valid" : "Ingest ticket was used with different sessions";
      res.status(409).json({ code: result.outcome, error });
    }
    return;
  }
  const snapshot = result ? result.value : apply();

  lastIngestAt = Date.now();
  logger.info({ sessionCount: sessions.length, agentCount: snapshot.length, subsystem: "ingest" }, "ingest applied");
  io.emit("agents:update", snapshot);
  res.json({ ok: true, agents: snapshot.length, received: sessions.length, ...(result && { outcome: result.outcome }) });
});

let lastIngestAt = 0;

// ---- REST API ----

const MUTATING_API_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

function apiMutationGuard(req: express.Request, res: express.Response, next: express.NextFunction): void {
  if (!MUTATING_API_METHODS.has(req.method)) return next();
  // Only POSTs admitted by the collector limiter above use the ingest-specific boundary.
  if (res.locals.ingestPostAdmitted === true) return next();
  if (!isOriginAllowed(req.headers.origin, corsConfig)) {
    res.status(403).json({ error: "Forbidden origin" });
    return;
  }

  // Private control endpoints retain origin validation and own their access/read/send budgets.
  if (req.path === "/control" || req.path.startsWith("/control/")) return next();

  const ip = req.ip || "unknown";
  const isLayoutWrite = req.path === "/layouts" || req.path.startsWith("/layouts/");
  const scope = isLayoutWrite ? "layouts" : "prefs";
  const limit = isLayoutWrite ? LAYOUT_WRITE_RATE_LIMIT_MAX : PREFS_WRITE_RATE_LIMIT_MAX;
  const decision = takeRateLimit(apiWriteRateBuckets, `write:${scope}:${ip}`, limit);
  if (!decision.allowed) {
    sendRateLimitResponse(res, decision);
    return;
  }
  next();
}

app.get("/api/agents", (_req, res) => {
  res.json({ agents: Array.from(agentStates.values()) });
});

app.get("/api/status", (_req, res) => {
  const agents = Array.from(agentStates.values());
  const cliPolling = isCliPollingActive(dataSourceState);
  res.json({
    connected: true,
    agentCount: agents.length,
    activeCount: agents.filter((a) => a.active).length,
    uptime: process.uptime(),
    dataSource: cliPolling ? "cli-poll" : "ingest",
    dataSourceConfig: dataSourceState.configured,
    dataSourceEffective: dataSourceState.effective,
    dataSourceTransitioned: dataSourceState.transitioned,
    lastIngestAt: lastIngestAt || null,
    cliPolling,
  });
});

app.get("/api/messages", (_req, res) => {
  res.json({ messages: tickerMessages });
});

app.post("/api/agents/:id/toggle", (req, res) => {
  const { id } = req.params;
  const enabled = parseToggleBody(req.body);
  if (enabled === null) {
    return res.status(400).json({ error: "enabled must be a boolean" });
  }

  const known = AGENT_REGISTRY.get(id);
  if (known) {
    const saved = updateAgentPreferences(known, agentStates.get(id), { pixelEnabled: enabled }, savePersistedPrefs);
    // Broadcast the change
    io.emit("agents:update", Array.from(agentStates.values()));
    finishPreferenceSave(res, saved, { success: true, enabled });
  } else {
    res.status(404).json({ error: "Agent not found" });
  }
});

app.post("/api/agents/:id/sprite", (req, res) => {
  const { id } = req.params;
  const spriteId = parseSpriteBody(req.body);
  if (spriteId === null) {
    return res.status(400).json({ error: "spriteId must be a safe string" });
  }

  const known = AGENT_REGISTRY.get(id);
  if (known) {
    const saved = updateAgentPreferences(known, agentStates.get(id), { characterSpriteId: spriteId }, savePersistedPrefs);
    // Broadcast sprite change so other connected clients see the new sprite
    io.emit("agents:update", Array.from(agentStates.values()));
    finishPreferenceSave(res, saved, { success: true });
  } else {
    res.status(404).json({ error: "Agent not found" });
  }
});

// ---- Character recipe (paperdoll) ----

app.put("/api/agents/:id/recipe", (req, res) => {
  const { id } = req.params;
  const recipe = parseRecipe(req.body);
  if (!recipe) {
    return res.status(400).json({ error: "bodyIndex, hairIndex, outfitIndex must be valid recipe indices" });
  }

  const known = AGENT_REGISTRY.get(id);
  if (!known) {
    res.status(404).json({ error: "Agent not found" });
    return;
  }

  const saved = updateAgentPreferences(known, agentStates.get(id), { recipe }, savePersistedPrefs);

  // Broadcast recipe change to connected Socket.IO clients
  io.emit("recipe-update", { agentId: id, recipe: known.recipe });

  finishPreferenceSave(res, saved, { success: true, recipe: known.recipe });
});

/** Get available recipe options (body/hair/outfit counts) */
app.get("/api/recipes/options", (_req, res) => {
  res.json({
    bodies: 6,   // 6 skin tone / body type rows
    hairs: 8,    // 8 hairstyle rows in Hairs.png
    outfits: 6,  // 6 outfit sheets
  });
});

// ---- Tag management ----

/** Get all available tags */
app.get("/api/tags", (_req, res) => {
  res.json({ tags: ALL_TAGS, colors: TAG_COLORS });
});

/** Update tags for an agent */
app.put("/api/agents/:id/tags", (req, res) => {
  const { id } = req.params;
  const tags = parseTagsBody(req.body);
  if (!tags) {
    return res.status(400).json({ error: `tags must be an array of up to 3 valid tags: ${ALL_TAGS.join(", ")}` });
  }

  const known = AGENT_REGISTRY.get(id);
  if (!known) {
    return res.status(404).json({ error: "Agent not found" });
  }

  const state = agentStates.get(id);
  const saved = updateAgentPreferences(known, state, { tags }, savePersistedPrefs);
  if (state) state.roomId = resolveRoom(tags);

  // Broadcast updated agent states
  io.emit("agents:update", Array.from(agentStates.values()));
  finishPreferenceSave(res, saved, { success: true, tags, roomId: resolveRoom(tags) });
});

// ---- Room management ----

/** Get all rooms */
app.get("/api/rooms", (_req, res) => {
  // Single-pass: build room stats from agentStates once
  const stats = new Map<string, { agentCount: number; activeCount: number }>();
  for (const a of agentStates.values()) {
    if (!a.pixelEnabled) continue;
    const rid = a.roomId ?? "office";
    const s = stats.get(rid) ?? { agentCount: 0, activeCount: 0 };
    s.agentCount++;
    if (a.active) s.activeCount++;
    stats.set(rid, s);
  }
  const roomsWithCounts = rooms.map(room => ({
    ...room,
    agentCount: stats.get(room.id)?.agentCount ?? 0,
    activeCount: stats.get(room.id)?.activeCount ?? 0,
  }));
  res.json({ rooms: roomsWithCounts });
});

// ---- Layout persistence ----

const LAYOUTS_DIR = join(DATA_DIR, "layouts");
const MAX_LAYOUT_FILES = 100;

function respondLayoutCapacityExceeded(res: Response) {
  return res.status(507).json({ error: `Layout limit reached (${MAX_LAYOUT_FILES})` });
}

function ensureLayoutsDir() {
  mkdirSync(LAYOUTS_DIR, { recursive: true });
}

function readLayoutDirectory(limit: number): { files: string[]; entryCount: number } {
  ensureLayoutsDir();
  const directory = opendirSync(LAYOUTS_DIR);
  const files: string[] = [];
  let entryCount = 0;
  try {
    while (entryCount < limit) {
      const entry = directory.readSync();
      if (!entry) break;
      entryCount += 1;
      // Every directory entry consumes capacity. JSON entries are collected
      // without inspecting their type so malformed/non-regular entries retain
      // the same resource-budget impact as persisted layout files.
      if (entry.name.endsWith(".json")) files.push(entry.name);
    }
    return { files, entryCount };
  } finally {
    directory.closeSync();
  }
}

function countLayoutEntries(): number {
  return readLayoutDirectory(MAX_LAYOUT_FILES).entryCount;
}

function listLayouts(): { layouts: OfficeLayoutDoc[]; overCapacity: boolean } {
  ensureLayoutsDir();
  try {
    const { files, entryCount } = readLayoutDirectory(MAX_LAYOUT_FILES + 1);
    const overCapacity = entryCount > MAX_LAYOUT_FILES;
    const layouts: OfficeLayoutDoc[] = [];
    for (const file of files.slice(0, MAX_LAYOUT_FILES)) {
      try {
        const raw = readFileSync(join(LAYOUTS_DIR, file), "utf-8");
        const layout = parseOfficeLayoutDoc(JSON.parse(raw));
        if (layout) layouts.push(layout);
        else logger.warn({ file, subsystem: "layout" }, "skipping invalid layout file");
      } catch (err) {
        logger.warn({ err, file, subsystem: "layout" }, "skipping unreadable layout file");
      }
    }
    return { layouts: layouts.sort((a, b) => b.updatedAt - a.updatedAt), overCapacity };
  } catch {
    return { layouts: [], overCapacity: false };
  }
}


function loadLayout(id: string): OfficeLayoutDoc | null {
  const file = layoutFilename(id);
  if (!file) return null;
  try {
    const raw = readFileSync(join(LAYOUTS_DIR, file), "utf-8");
    const layout = parseOfficeLayoutDoc(JSON.parse(raw));
    if (!layout) logger.warn({ layoutId: id, subsystem: "layout" }, "ignoring invalid layout file");
    return layout;
  } catch (err) {
    if (!(typeof err === "object" && err !== null && "code" in err && err.code === "ENOENT")) {
      logger.warn({ err, layoutId: id, subsystem: "layout" }, "failed to load layout");
    }
    return null;
  }
}

function saveLayout(layout: OfficeLayoutDoc): boolean {
  if (!isValidLayoutId(layout.id)) throw new Error(`Invalid layout ID: ${layout.id}`);
  ensureLayoutsDir();
  const validated = parseOfficeLayoutDoc({ ...layout, updatedAt: Date.now() });
  if (!validated) throw new Error(`Invalid layout document: ${layout.id}`);
  // Construct filesystem paths only from the schema-validated document. This
  // keeps the path boundary explicit for both humans and static analysis.
  const target = join(LAYOUTS_DIR, `${validated.id}.json`);
  // The server is a single Node process and all operations below are
  // synchronous, so the capacity decision and write run in one event-loop
  // turn. Existing files remain replaceable, including malformed files that
  // an operator is repairing.
  if (!existsSync(target) && countLayoutEntries() >= MAX_LAYOUT_FILES) return false;
  layout.updatedAt = validated.updatedAt;
  atomicWriteFileSync(
    dirname(target),
    basename(target),
    JSON.stringify(validated, null, 2),
  );
  return true;
}

function deleteLayout(id: string): "protected" | "deleted" | "missing" {
  const file = layoutFilename(id);
  if (!file) return "missing";
  try {
    if (isDefaultLayoutFile(LAYOUTS_DIR, file)) return "protected";
    unlinkSync(join(LAYOUTS_DIR, file));
    return "deleted";
  } catch (error) {
    // Clients treat 404 as successful deletion, so preserve all other failures.
    if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT") return "missing";
    throw error;
  }
}

// Default layout matching the hardcoded office
function getDefaultLayout(): OfficeLayoutDoc {
  return {
    id: "default",
    name: "Default Office",
    width: 24,
    height: 16,
    furniture: [
      { id: "plant-1", type: "LARGE_PLANT", x: 1, y: 1, rotation: 0 },
      { id: "coffee-1", type: "COFFEE", x: 22, y: 1, rotation: 0 },
      { id: "whiteboard-1", type: "WHITEBOARD", x: 11, y: 0, rotation: 0 },
      { id: "bookshelf-1", type: "BOOKSHELF", x: 1, y: 8, rotation: 0 },
      { id: "painting-1", type: "LARGE_PAINTING", x: 22, y: 8, rotation: 0 },
      // Per-agent desks
      { id: "desk-cybera", type: "DESK", x: 3, y: 4, rotation: 0 },
      { id: "desk-shodan", type: "DESK", x: 9, y: 4, rotation: 0 },
      { id: "desk-cyberlogis", type: "DESK", x: 15, y: 4, rotation: 0 },
      { id: "desk-descartes", type: "DESK", x: 20, y: 4, rotation: 0 },
      { id: "desk-chi", type: "DESK", x: 3, y: 10, rotation: 0 },
      { id: "desk-cylena", type: "DESK", x: 9, y: 10, rotation: 0 },
      { id: "desk-sysauxilia", type: "DESK", x: 15, y: 10, rotation: 0 },
      { id: "desk-miku", type: "DESK", x: 20, y: 10, rotation: 0 },
    ],
    seats: {
      cybera: { x: 3, y: 4 },
      main: { x: 9, y: 4 },
      cyberlogis: { x: 15, y: 4 },
      descartes: { x: 20, y: 4 },
      chi: { x: 3, y: 10 },
      cylena: { x: 9, y: 10 },
      sysauxilia: { x: 15, y: 10 },
      miku: { x: 20, y: 10 },
    },
    updatedAt: Date.now(),
  };
}

// Layout REST API

app.get("/api/layouts", (_req, res) => {
  const { layouts, overCapacity } = listLayouts();
  // Always include default if empty
  if (layouts.length === 0 && !overCapacity) {
    const def = getDefaultLayout();
    if (!saveLayout(def)) {
      return respondLayoutCapacityExceeded(res);
    }
    layouts.push(def);
  }
  res.json(overCapacity
    ? { layouts, overCapacity: true, layoutLimit: MAX_LAYOUT_FILES }
    : { layouts });
});

app.get("/api/layouts/:id", (req, res) => {
  const { id } = req.params;
  if (!isValidLayoutId(id)) return res.status(400).json({ error: "Invalid layout ID" });
  const layout = loadLayout(id);

  if (!layout) {
    // Auto-create default
    if (id === "default") {
      const def = getDefaultLayout();
      if (!saveLayout(def)) {
        return respondLayoutCapacityExceeded(res);
      }
      return res.json(def);
    }
    return res.status(404).json({ error: "Layout not found" });
  }
  res.json(layout);
});

app.put("/api/layouts/:id", (req, res) => {
  const { id } = req.params;
  if (!isValidLayoutId(id)) return res.status(400).json({ error: "Invalid layout ID" });
  const existing = loadLayout(id);
  // PUT is update-only. Creation has a dedicated POST endpoint; treating a
  // missing target as an upsert lets a stale client resurrect a layout that
  // another client just deleted.
  if (!existing) return res.status(404).json({ error: "Layout not found" });
  const parsed = parseLayoutMutationBody(req.body, { width: existing.width, height: existing.height });
  if (!parsed.ok) return res.status(400).json({ error: parsed.error });

  // Server-side conflict detection: reject stale writes using baseUpdatedAt
  if (parsed.baseUpdatedAt != null && existing.updatedAt != null) {
    if (parsed.baseUpdatedAt < existing.updatedAt) {
      return res.status(409).json({
        error: "Conflict: your data is stale. Reload and try again.",
        serverUpdatedAt: existing.updatedAt,
      });
    }
  }

  const layout: OfficeLayoutDoc = {
    ...existing,
    ...parsed.body,
    id, // prevent id overwrite
  };
  if (!parseOfficeLayoutDoc(layout)) return res.status(400).json({ error: "Invalid layout document" });
  if (!saveLayout(layout)) {
    return respondLayoutCapacityExceeded(res);
  }
  io.emit("layout:update", layout);
  res.json({ success: true, layout });
});

app.post("/api/layouts", (req, res) => {
  const parsed = parseLayoutMutationBody(req.body, { width: 24, height: 16 });
  if (!parsed.ok) return res.status(400).json({ error: parsed.error });
  const id = `layout-${randomUUID()}`;

  const layout: OfficeLayoutDoc = {
    id,
    name: parsed.body.name || "Untitled Layout",
    width: parsed.body.width || 24,
    height: parsed.body.height || 16,
    furniture: parsed.body.furniture || [],
    seats: parsed.body.seats || {},
    updatedAt: Date.now(),
  };
  if (!parseOfficeLayoutDoc(layout)) return res.status(400).json({ error: "Invalid layout document" });
  if (!saveLayout(layout)) {
    return respondLayoutCapacityExceeded(res);
  }
  io.emit("layout:update", layout);
  res.json({ success: true, layout });
});

app.delete("/api/layouts/:id", (req, res) => {
  const { id } = req.params;
  if (!isValidLayoutId(id)) return res.status(400).json({ error: "Invalid layout ID" });
  const result = deleteLayout(id);
  if (result === "protected") {
    return res.status(403).json({ error: "Cannot delete default layout" });
  }
  if (result === "missing") {
    return res.status(404).json({ error: "Layout not found" });
  }
  // Broadcast layout removal so connected clients drop the layout
  io.emit("layout:update", { id, deleted: true });
  res.json({ success: true });
});

// Furniture catalog (what types are available)
app.get("/api/furniture-catalog", (_req, res) => {
  res.json({ types: FURNITURE_TYPES });
});

// ---- WebSocket ----

io.on("connection", (socket) => {
  logger.info({ socketId: socket.id, subsystem: "ws" }, "client connected");

  // Send current state on connect
  socket.emit("agents:update", Array.from(agentStates.values()));
  socket.emit("ticker:messages", tickerMessages);

  socket.on("disconnect", () => {
    logger.info({ socketId: socket.id, subsystem: "ws" }, "client disconnected");
  });
});

const controlConfig = loadControlConfig(process.env, DATA_DIR);
const controlGateway = createControlGateway(controlConfig);
const documentConfig = loadAgentDocumentConfig(process.env, DATA_DIR, controlConfig);
const documentGateway = createAgentDocumentGateway(documentConfig);
const controlDocuments = createAgentDocumentService(documentGateway, () => new Set(AGENT_REGISTRY.keys()));
const scheduleConfig = loadScheduleConfig(process.env, DATA_DIR, controlConfig);
const scheduleGateway = createScheduleGateway(scheduleConfig);
const controlSchedules = createScheduleService({ reader: controlGateway, manager: scheduleGateway, config: scheduleConfig,
  registeredAgents: () => new Set(AGENT_REGISTRY.keys()) });
const controlTasks = createTaskService(controlGateway, () => new Set(AGENT_REGISTRY.keys()));
const controlAttachments = createAttachmentService({ gateway: controlGateway, tasks: controlTasks,
  admission: createAttachmentAdmission(), registeredAgentIds: () => new Set(AGENT_REGISTRY.keys()),
  enabled: () => controlConfig.enabled && controlConfig.sendEnabled && controlConfig.attachmentsEnabled === true });
const controlSends = createSendService(controlGateway, controlTasks);
const controlRunControls = createRunControlService(controlGateway, controlTasks);
const controlApprovals = createApprovalService(controlGateway, controlTasks);
const controlModels = createModelService(controlGateway, controlTasks);
const controlConversations = createConversationService(controlGateway, controlTasks);
const controlRunHistory = createRunHistoryService(controlGateway, controlTasks);
const controlArtifacts = createArtifactService(controlGateway, controlTasks, controlRunHistory);
const controlWorkspace = createWorkspaceService(controlGateway, () => new Set(AGENT_REGISTRY.keys()));
const controlUsage = createUsageService(controlGateway, controlTasks);
const closeControlNamespace = mountControlNamespace(io, { config: controlConfig, tasks: controlTasks, conversations: controlConversations,
  originAllowed: origin => isOriginAllowed(origin, corsConfig), trustProxy: app.get("trust proxy fn") });
app.use("/api/control", createControlRouter({ gateway: controlGateway, tasks: controlTasks, config: controlConfig, sends: controlSends, conversations: controlConversations, artifacts: controlArtifacts, workspace: controlWorkspace, usage: controlUsage, runHistory: controlRunHistory, runControls: controlRunControls, approvals: controlApprovals, models: controlModels, schedules: controlSchedules, documents: controlDocuments, attachments: controlAttachments }));
server.on("listening", () => controlGateway.start());
server.on("close", () => {
  controlAttachments.close();
  controlDocuments.close();
  void controlSchedules.close().catch(() => logger.error({ subsystem: "control-schedules", code: "unavailable" }, "private scheduling disposal failed"));
  closeControlNamespace(); controlModels.close(); controlApprovals.close(); controlRunControls.close(); controlUsage.close(); controlWorkspace.close(); controlArtifacts.close(); controlRunHistory.close(); controlConversations.close(); controlSends.close(); controlTasks.close(); controlGateway.close();
});

// Unmatched requests that reach the end of the API route chain keep the API
// representation/status contract. In particular, an unknown GET must not fall
// through to the SPA and look like a successful HTML navigation response.
// Register this boundary before the client-side fallback (issue #103).
app.use("/api", (_req, res) => {
  res.status(404).json({ error: "Not found" });
});

// SPA fallback: serve index.html for any non-API/non-asset route.
// Express 5 (path-to-regexp v8) rejects a bare "*" wildcard at registration
// time; the named "*splat" wildcard is the documented migration form and
// still matches every unmatched GET path, including "/".
//
// Requests reach here only after passing publicGetRateLimiter + static
// above, so filesystem access for index.html is already bounded (issue #125).
app.get("*splat", (_req, res) => {
  const indexPath = join(FRONTEND_DIR, "index.html");
  if (existsSync(indexPath)) {
    res.sendFile(indexPath);
  } else {
    res.status(404).send("Not found");
  }
});

app.use(apiErrorHandler);

// ---- Start ----

const PORT = parseInt(process.env.PORT || "3001", 10);

// ---- Graceful Shutdown ----

let isShuttingDown = false;
let pollTimer: ReturnType<typeof setInterval> | undefined;

const GRACEFUL_SHUTDOWN_MS = 5000;

async function shutdown(signal: string) {
  if (isShuttingDown) return;
  isShuttingDown = true;
  logger.info({ signal, subsystem: "server" }, "received shutdown signal");

  // Clear periodic timers to prevent new work during shutdown
  clearInterval(ingestPruneTimer);
  if (pollTimer) clearInterval(pollTimer);

  // Race: graceful close vs. hard timeout. Hoist the hard-timeout handle so we
  // can `clearTimeout` once the race resolves, preventing a delayed forced-shutdown
  // log from firing after a successful graceful exit.
  let hardTimeoutHandle: ReturnType<typeof setTimeout> | undefined;
  let disposalFailed = false;

  const gracefulClose = (async (): Promise<false> => {
    // Fence scheduling admission immediately, including connected submit preflights.
    // The HTTP close hook shares this idempotent disposal for non-startServer users.
    const schedulesClosed = controlSchedules.close().catch(() => {
      disposalFailed = true;
      logger.error({ subsystem: "control-schedules", code: "unavailable" }, "private scheduling disposal failed");
    });
    // Stop accepting, then drain HTTP and upgraded office sockets together.
    const httpClosed = new Promise<void>((resolve) =>
      server.close(() => {
        logger.info({ subsystem: "server" }, "http server closed");
        resolve();
      }),
    );
    // A connected submit can become idle only after scheduling disposal settles.
    const schedulesDrained = schedulesClosed.finally(() => server.closeIdleConnections());
    await Promise.all([httpClosed, schedulesDrained, io.close()]);
    logger.info({ subsystem: "server" }, "socket.io connections closed");
    return false;
  })();

  const hardTimeout = new Promise<true>((resolve) => {
    hardTimeoutHandle = setTimeout(() => {
      logger.error({ subsystem: "server" }, "forced shutdown after timeout");
      resolve(true);
    }, GRACEFUL_SHUTDOWN_MS);
    // Don't keep the loop alive solely on the force-timeout.
    hardTimeoutHandle.unref?.();
  });

  const timedOut = await Promise.race([gracefulClose, hardTimeout]);
  if (hardTimeoutHandle) clearTimeout(hardTimeoutHandle);
  if (timedOut) {
    logger.error({ subsystem: "server" }, "shutdown complete (forced)");
    logger.flush?.();
    process.exit(1);
  }

  if (disposalFailed) logger.error({ subsystem: "server" }, "shutdown complete (failed)");
  else logger.info({ subsystem: "server" }, "shutdown complete");
  // Best-effort drain of buffered pino lines; flush is fire-and-forget here
  // because `process.exit` is synchronous and there is no awaiting wrapper.
  logger.flush?.();
  process.exit(disposalFailed ? 1 : 0);
}

function startServer(): void {
  registerProcessErrorHandlers();
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));

  server.listen(PORT, () => {
    logger.info({
      port: PORT,
      dataSource: dataSourceState.configured,
      effective: dataSourceState.effective,
      subsystem: "server",
    }, "🖥️  OpenClaw Pixel Agents server running");

    if (isCliPollingActive(dataSourceState)) {
      logger.info({
        bin: OPENCLAW_BIN,
        activeThresholdMin: ACTIVE_THRESHOLD_MIN,
        pollIntervalMs: POLL_INTERVAL,
        subsystem: "server",
      }, "📡 Polling via CLI");
      pollTimer = setInterval(pollAndBroadcast, POLL_INTERVAL);
      void pollAndBroadcast();
    } else {
      logger.info({ subsystem: "server" }, "📡 Awaiting ingest data from collector (no local CLI polling)");
    }
  });
}

if (require.main === module) {
  startServer();
}

export { app, server, io, startServer };
