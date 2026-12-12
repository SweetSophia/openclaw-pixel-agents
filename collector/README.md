# Collector

The collector reads live OpenClaw sessions on the OpenClaw host and sends them to a pixel-agents server running in `ingest` mode. CLI collection and HTTP delivery are each limited to 10 seconds. The supplied systemd unit begins terminating an unexpected overrun after 30 seconds and force-stops the complete control group within 5 more seconds.

Use one authoritative OpenClaw source and one scheduled collector service per office/token. The default legacy mode applies snapshots in arrival order; avoid overlapping manual runs or multiple producers in that mode. Builds with [ordered ingest](#ordered-ingest) can protect against delayed overlapping attempts from the same authoritative source.

## Ordered ingest

Use a collector and server build that both support ticket ordering. The version number alone may not identify an unreleased source build. The guided configuration still defaults to legacy. Set `INGEST_ORDERING=ticket-v1` on the office and `PIXEL_INGEST_ORDERING=ticket-v1` on the collector. Leaving either unset selects legacy on that side; a mismatch fails rather than automatically falling back.

1. Stage the new binaries with legacy mode unchanged. Pause the collector timer and let active/manual runs finish. If upgrading an existing systemd unit, give it the new `TimeoutStartSec=30s` budget and reload systemd, preserving its local account and paths.
2. Restart the office with `INGEST_ORDERING=ticket-v1`, then start the collector with `PIXEL_INGEST_ORDERING=ticket-v1` and resume the timer.
3. Verify an applied push in the collector logs and a fresh `lastIngestAt` in the office status. Skipped stale or duplicate deliveries do not refresh this value.

The collector requests a ticket before reading sessions. It lasts 60 seconds in the issuing office process. Once a newer issued attempt applies, an older delivery cannot replace it. A server restart invalidates outstanding tickets; the next scheduled run takes a new ticket and rereads OpenClaw. Do not pair an old payload with a new ticket after a timeout. Dry-run never checks office compatibility or obtains a ticket.

Keep one logical source per credential; ordering does not merge rosters, bind a credential to a physical host, or coordinate multiple office processes. At the supplied 15-second cadence the nominal load is eight authenticated requests/minute, versus four in legacy mode. Ticket issuance has a four-second deadline; CLI collection and snapshot delivery keep their ten-second deadlines. Ordered replies are capped at 4 KiB, and ordered collection does not forward raw CLI stderr. Both authenticated requests share the `RATE_LIMIT_MAX` budget (default ten per minute); check custom caps and account for extra/manual attempts. A cap of one cannot complete an ordered cycle because both requests must fit within the ticket's 60-second lifetime.

To roll back, pause and drain the collector again, return both ends to legacy mode on the new binaries, then resume. Legacy mode restores arrival-order behavior. Avoid reverting to a pre-ticket server binary until delayed ordered requests and intermediary retries have been drained; older binaries ignore the ticket field.

### Troubleshoot ordered ingest

The collector log prefixes failures with `Pixel agents collector failed:`. For HTTP failures, match the request phase and status, plus the code if shown.

| Collector diagnostic | What to check |
|---|---|
| `Ingest ticket request failed (403)` or `Ingest ticket request failed (404)` | Check the office build, destination URL and proxy prefix. A production office older than ticket support can return 403 because it treats the ticket request as an ordinary API write without a browser Origin. A missing or misrouted ticket endpoint can return 404. |
| `Ingest ticket request failed (401)` or `Ingest snapshot request failed (401)` | Check that the collector token matches the configured office token. Do not copy token values into logs or bug reports. |
| `Ingest ticket request failed (501)` or `Ingest snapshot request failed (501)` | The office has no ingest token configured. Verify `INGEST_API_TOKEN` on the office. |
| `Ingest ticket request failed (409): ordering-disabled` or `Ingest snapshot request failed (409): ordering-disabled` | Verify that both builds support ordered ingest and both sides are set to `ticket-v1`. |
| `Ingest ticket request failed (409)` or `Ingest snapshot request failed (409)` without a code | Check `/api/status` to see whether CLI polling still owns the roster. |
| `Ingest failed (400): {"code":"malformed-ticket",` (prefix) | A legacy collector sent an unticketed request to an ordered office. Verify the collector build and set `PIXEL_INGEST_ORDERING=ticket-v1` before resuming the schedule. |
| `Ingest snapshot request failed (400)` without a code | Check the snapshot against the [office roster and ingestion rules](../docs/configuration.md#custom-agent-rosters). An unknown agent ID or invalid session field rejects the entire snapshot. |
| `Ingest snapshot request failed (413)` | The office rejects the whole snapshot if it contains more than 50 sessions or its JSON body exceeds 100 KiB. Reduce `ACTIVE_MINUTES` and start a fresh collection. If the batch fits both limits, check the proxy's request-size limit. |
| `Ingest snapshot request failed (409): invalid-ticket` or `Ingest snapshot request failed (409): ticket-payload-conflict` | Discard the batch. The ticket is invalid or was consumed by a different snapshot. The next run starts a new collection. |
| `Ingest ticket request failed (429)` or `Ingest snapshot request failed (429)` | Check the token first, especially after a 401. Requests with missing or invalid tokens share `PRE_AUTH_RATE_LIMIT_MAX` across both routes (default five per minute per IP). Authenticated requests share `RATE_LIMIT_MAX` (default ten per minute per token). With a valid token, check for overlapping runs. Let the relevant window clear before starting a fresh collection. |
| `Ingest ticket request failed (503): ticket-capacity` | With a high custom request limit, all 64 ticket records can be in use. Let them expire and check for overlapping runs. At the default limit, expect a 429 first. |
| `Ingest ticket request timed out` or `Ingest snapshot request timed out` | Check connectivity and office/proxy logs for the failed phase. After a submission timeout, do not resend the previous batch with a new ticket. |
| `Ingest ticket request failed (ECONNREFUSED)` or `Ingest snapshot request failed (ECONNREFUSED)` | Check the destination port and whether the office or proxy is listening. Other known transport codes can identify DNS or TLS errors. |
| `Invalid ingest ticket response` or `Invalid ordered ingest response` | The office returned a success status but its JSON did not match the ticket or snapshot reply format. Check that both builds support the same protocol and that the proxy routes to the intended office without rewriting the reply. Do not resend an old snapshot with a new ticket. |
| `OpenClaw session collection failed (invalid-output)` or `OpenClaw session collection failed (missing-sessions)` | Check that the configured OpenClaw executable returns valid JSON with a `sessions` array. The collector does not submit a snapshot on either error. |

Ordered diagnostics use fixed output labels, known protocol or transport codes, bounded numeric exit statuses, and known termination signals. Raw peer errors, invalid CLI output, and CLI stderr remain private, including during an ordered dry run.

## Requirements

- A Node.js version allowed by the repository's `package.json#engines`
- A non-root OS account that can read the required OpenClaw state
- The absolute paths returned by `command -v node` and `command -v openclaw`
- HTTPS access to the pixel-agents server; plain HTTP is accepted only for `localhost`, `127.0.0.0/8`, and `::1`. Ingest redirects are rejected, so configure the final server URL directly.

## Configure the collector

In builds with [custom rosters](../docs/configuration.md#custom-agent-rosters), configure IDs/names through `agents.json` and `AGENT_ROSTER_PATH` **on the dashboard host**. Do not copy that path into the collector environment. Include every ID whose sessions this collector submits; unknown IDs reject the complete snapshot. Use the office visibility toggle to hide configured agents. The collector does not create/discover roster entries, and a roster/name edit needs an office restart, not a collector change.

The [guided configuration command](../docs/configuration.md#guided-configuration) is available in **1.8.0 or newer**, or a source build containing the wizard; it is not in 1.7.0. A source merge or release-preparation PR does not publish a package, so check your installed version. The wizard can generate a matching dashboard `office.env` and remote `collector.env`. Securely copy the latter to this OpenClaw host and keep it private. From this checkout's root or the installed package directory, test it with `node --env-file /absolute/path/to/collector.env collector/push-pixel-agents.mjs --dry-run`. For a global npm install, the package is under `openclaw-pixel-agents` in `npm root --global`. Use Node's env-file loader for wizard-generated files, not shell `source`; environment variables already set still take precedence. The wizard does not install a timer or verify remote connectivity. The manual alternative follows.

1. Create a private local configuration for the dry run:

   ```bash
   install -m 0600 collector/.env.collector.example collector/.env.collector
   ${EDITOR:-nano} collector/.env.collector
   ```

2. Set these required values:

   - `PIXEL_AGENTS_URL`: HTTPS URL of the pixel-agents server. For local development only, loopback HTTP is allowed.
   - `PIXEL_INGEST_TOKEN`: shared secret matching the server's `INGEST_API_TOKEN`.
   - `OPENCLAW_BIN`: absolute, reviewed path returned by `command -v openclaw`. The collector does not resolve this executable through `PATH`.

   `ACTIVE_MINUTES` is optional and defaults to `30`.

3. Test the configuration as the same account that will run the service:

   ```bash
   set -a
   source collector/.env.collector
   set +a
   node collector/push-pixel-agents.mjs --dry-run
   ```

   Dry-run mode still executes the OpenClaw CLI and validates the destination, but does not send the token or payload.

## Install the systemd timer

The checked-in unit is a portable template with generic `/opt` and `/etc` paths. Before installing it, edit a copy and set:

- `User` to the non-root account that owns the OpenClaw state. Do not use `root`.
- `WorkingDirectory` and the script path in `ExecStart` to this repository's absolute path.
- `EnvironmentFile` to the protected configuration file created above.
- The absolute Node executable in `ExecStart` if `command -v node` is not `/usr/bin/node`.
- The first directory in `Environment=PATH` to `dirname "$(command -v node)"`. Keep only that reviewed Node directory plus the minimal system directories needed by OpenClaw. This is required when the `openclaw` launcher uses `#!/usr/bin/env node`.

Do not set `HOME` manually. systemd derives it from `User`, keeping the unit portable across home-directory layouts.

```bash
sudo install -d -m 0750 /etc/openclaw-pixel-agents
sudo install -m 0600 collector/.env.collector /etc/openclaw-pixel-agents/collector.env
cp collector/systemd/openclaw-pixel-collector.service /tmp/openclaw-pixel-collector.service
sudoedit /tmp/openclaw-pixel-collector.service
sudo install -m 0644 /tmp/openclaw-pixel-collector.service /etc/systemd/system/
sudo install -m 0644 collector/systemd/openclaw-pixel-collector.timer /etc/systemd/system/
sudo systemd-analyze verify /etc/systemd/system/openclaw-pixel-collector.service /etc/systemd/system/openclaw-pixel-collector.timer
sudo systemctl daemon-reload
sudo systemctl enable --now openclaw-pixel-collector.timer
```

The service includes layered hardening. The baseline (always on, host-independent) tightens the kernel and process isolation: `NoNewPrivileges`, `PrivateDevices`, `PrivateTmp`, `ProtectClock`, `ProtectControlGroups`, `ProtectHostname`, `ProtectKernelLogs`, `ProtectKernelModules`, `ProtectKernelTunables`, `ProtectProc=invisible`, `ProcSubset=pid`, `RemoveIPC`, `RestrictNamespaces`, `RestrictRealtime`, `RestrictSUIDSGID`, `LockPersonality`, empty `CapabilityBoundingSet`, and `SystemCallArchitectures=native`. Together with the existing address-family restriction this leaves the process with no ambient capabilities and a kernel attack surface narrowed to native syscalls only.

A second, host-dependent layer (`ProtectSystem=strict` + `ReadWritePaths=`, `ProtectHome=true`, `PrivateUsers=true`, `MemoryDenyWriteExecute=true`) is **intentionally left as a commented template** at the bottom of the unit. The collector spawns the OpenClaw CLI (`OPENCLAW_BIN`), which reads its own state from a path the operator chose at install time — typically `$HOME` or somewhere under `/var/lib`. Each of these directives can break a working install that relies on those paths (or, for `MemoryDenyWriteExecute`, on Node's V8 JIT), so they must be enabled one at a time with verification. See `systemd-analyze security openclaw-pixel-collector.service` on the deployment host for the per-directive score impact.

## Verify operation

```bash
systemctl status openclaw-pixel-collector.timer
sudo journalctl -u openclaw-pixel-collector.service -n 20
```

A hung CLI is killed after 10 seconds; delivery aborts after 10 seconds and ticket acquisition after four. The 30-second systemd startup limit leaves six seconds of headroom above the three ordered phases, then gives the full service control group five seconds to stop before sending SIGKILL. The next timer activation can then proceed instead of remaining blocked indefinitely.
