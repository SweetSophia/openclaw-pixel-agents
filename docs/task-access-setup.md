# Set up private task access

This guide is for the person running an OpenClaw Pixel Agents office. Each installation chooses its own access key. If you are visiting somebody else's office, ask its operator for the key; generating a different key will not unlock that installation.

The office access key is the value of `PIXEL_CONTROL_TOKEN`. It protects task details and conversation controls in Pixel Agents. OpenClaw Gateway authentication and the office's paired device grant are configured separately below. The collector's ingest token has a separate purpose too.

## 1. Generate your office key

From the repository directory, run:

```sh
npm run --silent control:key
```

With an npm installation, run `openclaw-pixel-agents --generate-key` instead. The installed launcher uses the same generator; no source checkout is needed.

The command prints one new 64-character hexadecimal key using 32 cryptographically secure random bytes from Node's `crypto.randomBytes`. It works wherever the project's supported Node.js version runs, including Windows, macOS and Linux. It does not read an existing key, write a configuration file, or rotate a running server's credentials.

Save the output in your private server configuration as `PIXEL_CONTROL_TOKEN`. Keep the same value to paste into **Unlock task details**. Share it only with people authorized to read private conversations and, when enabled, send, steer, stop work, change conversation models or decide approvals. The current office uses one shared operator key rather than individual user accounts.

Keep keys out of commits, browser URLs and `VITE_*` variables. This repository does not use a universal key or a developer-specific key file location.

## 2. Configure the office server

You can use your service manager's environment or the supplied [.env.example](../.env.example). For a local installation, copy that file to `.env`, generate the key above, and fill in its empty `PIXEL_CONTROL_TOKEN` value. Restrict the file to the account running the server; on POSIX hosts, `chmod 600 .env` does that. `.env` is ignored by Git.

The example starts with:

```dotenv
NODE_ENV=production
PORT=3001
DATA_DIR=./data
CORS_ORIGIN=http://localhost:3001
OPENCLAW_GATEWAY_URL=ws://127.0.0.1:18789
PIXEL_CONTROL_TOKEN=
CONTROL_SEND_ENABLED=false
CONTROL_APPROVALS_ENABLED=false
CONTROL_ALLOW_TAILNET_HTTP=false
```

Set `OPENCLAW_GATEWAY_URL` to your own Gateway. The loopback example assumes both processes run on the same host; a remote Gateway requires an encrypted `wss://` endpoint. Use a stable, private `DATA_DIR` so device credentials survive application builds and restarts. With the example above, run the server from the repository directory so `./data` keeps the same location.

The server does **not** automatically load `.env`. Existing process environment variables take precedence over values in an env file, so update or unset an older exported key when changing it. After installing dependencies and building, explicitly load the file with Node:

```sh
npm ci
npm run build
node --env-file=.env dist/server/server/index.js
```

For a global npm installation, create a private env file with the values above and start with `openclaw-pixel-agents --env-file /absolute/path/to/.env`. The bundled server is already built. Set a stable absolute `DATA_DIR`, or omit it to use the launcher's `~/.openclaw-pixel-agents` default. The launcher always runs in production mode.

Open `http://localhost:3001` for this local example. For a remotely accessed office, use HTTPS and replace `CORS_ORIGIN` with its exact browser origin, such as `https://office.example.com`. Follow the [reverse-proxy instructions](configuration.md#reverse-proxy-deployments) when TLS terminates at a proxy.

### Development

For the Vite client, set `NODE_ENV=development` and `CORS_ORIGIN=http://localhost:3000` in your private `.env`. Start the backend with explicit environment loading:

```sh
node --env-file=.env --import tsx server/index.ts
```

In another terminal, run `npm run dev:client` and open `http://localhost:3000`. This backend command does not watch for source changes; restart it after editing. `npm run dev` remains available when you supply the variables through the parent process environment instead.

## 3. Pair the office with OpenClaw

On first use, temporarily supply the server-only credential matching your Gateway's authentication mode: `OPENCLAW_GATEWAY_TOKEN` or `OPENCLAW_GATEWAY_PASSWORD`. Obtain it from your own Gateway's operator configuration. The office key generated in step 1 is not the credential for this step.

Start the office with those variables. It creates its own Ed25519 identity under `DATA_DIR/control/` and requests `operator.read`. If OpenClaw requires pairing, inspect the pending request in the Gateway device administration UI, or run these commands on the Gateway host:

```sh
openclaw devices list
openclaw devices approve <request-id>
```

Confirm the request belongs to this Pixel Agents office and has the intended scopes before approving it. Restart the office to retry the connection. Once it has connected successfully and saved its scoped device grant, remove the temporary Gateway bootstrap credential and restart again. It then uses its own stored grant. Do not delete or copy another client's identity to bypass pairing.

For sending, steering, stopping or changing a conversation's model, set `CONTROL_SEND_ENABLED=true` and pair/approve the same office device with `operator.read` plus `operator.write`. This existing write opt-in gates those actions; it does not grant authority itself. A cached read-only grant keeps reads working while mutations remain disabled; temporarily supply the bootstrap credential again to request the upgrade, then remove it after the updated grant is stored. Inspect the actual pending request before approving it. No administrator scope is needed or requested; model writes refuse unexpectedly administrator-granted connections.

Approval review has a separate opt-in and scope; neither read nor write authority enables it. Follow [private approval handling](#private-approval-handling) before granting it.

Native [image follow-ups](image-attachments.md) require npm package 1.9.1+ or source build 1.9.0+ and are
disabled by default. They require `CONTROL_ATTACHMENTS_ENABLED=true`, the existing
send opt-in and the same ordinary read/write device, followed by an office restart.
No separate image identity or administrator grant is needed. Read the image guide's
sharing/retention warning and check-only uncertainty policy before enabling them;
Lock or disabling cannot undo an already dispatched action.

## 4. Unlock task details

Open an agent's **Task** tab and paste the **office key from step 1** into **Unlock task details**. It is retained only in that browser tab. Lock or reload clears it.

If the office URL uses HTTP, private access is normally available only from loopback. An operator using a direct encrypted Tailscale connection can explicitly enable `CONTROL_ALLOW_TAILNET_HTTP=true`; this requires actual direct Tailnet endpoints and does not allow ordinary LAN/public HTTP. HTTPS remains the normal remote setup.

## Live follow-ups, steering and Stop

Stop and steering require **1.8.0 or newer**, or a source build containing [PR #330](https://github.com/SweetSophia/openclaw-pixel-agents/pull/330) (`c86e6eb`); 1.7.0 does not include them. A source merge does not publish a package or establish live deployment.

The Gateway must grant `operator.write` as well as `operator.read`, and advertise the native methods. Sending and steering require `chat.send` and `sessions.create`; Stop independently requires `chat.abort`. One capability does not imply the other. Missing methods show **unsupported**; missing write authority, disabled opt-in, disconnected access and native ownership denial remain explicit unavailable states. Do not bypass them with a generic RPC endpoint, administrator grant or deprecated `sessions.steer`.

In **Conversation**, **Message delivery** defaults to follow-up. Explicit steering uses `chat.send` with `queueMode: steer` and `deliver: false`: it targets the conversation's direct work at native admission, not necessarily the run seen earlier. If that conversation becomes idle first, steering can start a new turn. Neither mode delivers externally. Command-shaped messages are rejected. On an uncertain send, the explicit retry retains the original message, intent, idempotency key and canonical conversation target, even if you edit the draft or selector. Reconnect never automatically resends it.

In the live **Task** view, Stop is available only for one identified, source-verified direct active run in the selected canonical conversation. Observations must be no older than 15 seconds and no more than 5 seconds into the future. Stale, ambiguous, unidentified, replaced or historical work cannot be stopped. Confirmation names the exact run and warns that its controlled child work may also stop; Cancel receives initial focus, Escape closes confirmation, and focus returns to Stop. If the facts become stale or ambiguous while confirmation is open, it closes without submitting. The server re-reads unchanged task facts and verifies ownership, identity, policy and authority immediately before sending `chat.abort` with that exact run ID. Native device/run ownership may still deny Stop despite a write grant.

A Stop receipt labelled **requested** confirms admission, not completion. **Not running** is not a claim that this click stopped the run. **Unknown** means the response was lost or otherwise uncertain: refresh authoritative task facts rather than assuming success or failure. There is no automatic Stop replay, including after reconnect. Duplicate attempts share the process-local attempted-operation record; it is bounded to 1,000 identities and fails closed at capacity. It is not durable across a server restart, so restarting is not a safe retry strategy.

## Conversation model selection

Model selection requires **1.8.0 or newer**, or a source build containing it; 1.7.0 does not include it. It merged in [PR #334](https://github.com/SweetSophia/openclaw-pixel-agents/pull/334) as `7bd8809`; exact post-merge `main` [CI](https://github.com/SweetSophia/openclaw-pixel-agents/actions/runs/41105806956) and [CodeQL](https://github.com/SweetSophia/openclaw-pixel-agents/actions/runs/41105806958) passed. Package availability does not establish live acceptance or deployment.

That original merge/check evidence remains historical. Later bot feedback led to independently reviewed server/UI hardening (`9a6d46d`, `1379f25`, then the measured native pointer-focus correction `8f03fda`) in [PR #335](https://github.com/SweetSophia/openclaw-pixel-agents/pull/335). It merged on 2026-10-30 at 20:08:42 UTC as `6012e82`, matching reviewed head `71384ba`; exact post-merge `main` [CI](https://github.com/SweetSophia/openclaw-pixel-agents/actions/runs/41120931299) and [CodeQL](https://github.com/SweetSophia/openclaw-pixel-agents/actions/runs/41120931437) completed successfully. The contracts below include that follow-up; source delivery still establishes no live acceptance, deployment or npm publication.

In the live **Conversation** view, **Live conversation model** shows source-observed model information, separate from the public office roster. Use **Refresh models**, choose a **Model preference**, then **Apply model preference** to inspect an immutable confirmation naming the agent, conversation/session, observed current model and requested preference. Picking or refreshing never writes. Cancel receives initial focus; Tab/Shift+Tab stay within confirmation, and Escape cancels it without closing the detail panel.

The detail panel provides the outer modal and focus boundary. The model confirmation is a local, nonmodal decision with its own keyboard handling. It is named and describes the exact race warning. Model Apply, Refresh and select controls stay disabled while it is open, so repeated/background attempts cannot replace the decision or steal local focus. A local capture guard suppresses only the default focus action of pointer/mouse input on those disabled background controls; enabled confirmation content/actions, scrolling and intentional parent navigation remain available. Parent target, source, authority and activity changes still invalidate an obsolete confirmation.

Model reads use the optional session-scoped `models.list` configured view with details and model-selection policy. Writes additionally require optional `sessions.patch`, the existing `CONTROL_SEND_ENABLED=true` opt-in and the paired non-admin `operator.write` grant. Missing model support or model-local permission denial leaves other private panels usable; sending capability alone does not prove model support. Do not grant administrator authority, alter native storage or use a generic RPC endpoint to bypass a denial. No global model, account/auth profile or conversation reset is performed.

Manual-selection policy and readiness are separate: only explicitly permitted, known-ready canonical choices are actionable. Unavailable or readiness-unknown choices remain disabled. Known-busy or activity-unknown conversations cannot change models; refresh after idle can be verified. Historical runs and new-conversation drafts cannot read or apply model selections; return explicitly to the existing live conversation.

**Native live-switch warning:** Work starting after the idle check may switch models or restart under the Gateway's native behavior. This is not a future-turn-only guarantee. Identity/lifecycle checks and office serialization do not provide atomic idle protection or exclusivity against another native client.

**Use configured default for this conversation** sends an explicit native `model: null` reset of this conversation's preference, not a conversation reset. Selecting an explicit model, even one equal to the configured default, pins a user override instead. **Preference confirmed** means the native receipt's committed preference semantics and independent identity/presentation read-back agreed; it does not prove that the model executed. A default receipt proves default provenance at that commit, not that a racing native client cannot subsequently change it.

An unknown, lost, malformed or late result is not success or failure. The office does not automatically replay it or undo another client's change. Ordinary panel remounts and visibility refresh retain the uncertainty latch; use an explicit successful **Refresh models** with fresh, unattempted observation facts before a new choice and confirmation. Identity/authority failures clear payload-bearing views. Transient retained observations keep their original timestamp and are non-actionable; expired observations require Refresh. Lock, close, hidden-page reads, credentials and relevant target/source changes fence obsolete reads and clear private model presentation. Hiding the page does not cancel an already admitted mutation.

The browser waits at most 30 seconds for an admitted model request, including its response body. Local settlement timeout makes the outcome unknown and frees local pending state for explicit new-facts Refresh; it does **not** abort or cancel the native write. Its attempted identity remains protected. A late successful or rejected old response cannot overwrite fresh reconciled facts, clear a newer pending operation or replay the old request.

Browser action freshness uses a local monotonic 60-second budget starting when each read or reconciled apply request begins, not a comparison between browser wall time and the server's observation date. Slow arrivals consume that budget. The server's original observation time remains displayed unchanged, and the server's own TTL, identity and authority checks remain decisive. A clock difference is not permission to bypass expired server facts.

Observations are bounded to 100 for 60 seconds, with four concurrent reads; new apply operations are limited to ten per minute. Duplicate identical confirmations coalesce rather than writing again. The server retains at most 1,000 process-local attempted operation identities and fails closed at capacity without eviction. These are **process/tab-memory protections, not durable deduplication across server restart or page reload**. Restarting is not a safe retry strategy: reconcile authoritative state with the Gateway operator when uncertainty remains. Model payloads never enter browser storage or the public roster/socket.

Receipt readback shares the four-active-model-read ceiling. At saturation, only internal reconciliation can wait: FIFO priority, at most ten waiters for at most ten seconds each, with a released slot reserved before a public reader can take it. Ordinary reads remain immediately rate-limited. Epoch, identity, authority and disposal fences still apply; admission failure after a possible write stays unknown and never triggers another native write. The ten-new-applies-per-minute rate window is independent of observation expiry. Unavailable native methods are distinguished from connection/write-policy restrictions; a permission explanation does not blame conversation policy alone.

## Private approval handling

Approval handling requires **1.8.0 or newer**, or a source build containing [PR #332](https://github.com/SweetSophia/openclaw-pixel-agents/pull/332) (`56181af`); 1.7.0 does not include it. Exact post-merge `main` CI and CodeQL passed on that revision. Installation alone does not enable approval access or establish live deployment.

Approvals reviews pending native requests visible to the selected **live conversation audience**. It is separate from message sending and Stop. Enable it only for office-key holders authorized to make those decisions:

1. Set `CONTROL_APPROVALS_ENABLED=true` in the server environment and restart the office. Keep the same private `DATA_DIR` and device identity. With the opt-in disabled, the office does not request approval scope.
2. Explicitly pair/approve that office device for `operator.read` plus `operator.approvals` in the Gateway's device administration. If it has a cached read-only/read-write grant, temporarily supply the matching Gateway bootstrap credential from step 3 and restart to request the additional scope; inspect the actual pending device request before approving it. Remove the bootstrap credential and restart once the scoped grant is stored. Existing grants are not silently upgraded; do not copy an identity, grant administrator authority, or change reviewer policy to bypass a denial.
3. Unlock the office, choose a live conversation, and open **Approvals**. The Gateway must advertise `sessions.messages.subscribe`/`sessions.messages.unsubscribe`, `approval.get` and `approval.resolve`, and authorize `includeApprovals`. Its native record reviewer binding must also permit this device. A negotiated approval capability is not a promise that every record can be reviewed.

The supported one-time decisions are **Allow once** (`allow-once`) and **Deny** (`deny`) for safely projected exec, plugin and system-agent requests. There is no standing grant, reviewer override, global approval history, generic RPC or active external verification link. Only bounded reviewer-safe text is shown, including the full ID, kind, expiry, operation and available target/blast-radius warnings; raw policy envelopes are not forwarded.

Audience membership is not exact-run attribution. Explicit source keys distinguish selected versus child conversations. If the native source key is absent, the UI says **source conversation not reported** rather than inventing an origin. A child request can be visible to its parent's authorized audience; it is not thereby associated with a recorded run.

Choosing a decision first inspects that exact record. The named confirmation shows the canonical agent/conversation/session, full approval ID, kind, expiry, source and inspected operation. **Cancel** receives initial focus; Escape cancels only confirmation and leaves the outer detail panel open. Focus returns to a usable local approval control, or the approvals heading while controls are unavailable. The opaque inspection token binds the shown presentation and target/lifecycle, expires independently after 60 seconds, and cannot be replaced with a remembered ID. Before native dispatch the server refreshes the audience and exact record, compares the inspected presentation, and rechecks target, pending state, expiry and authority. Changed or stale facts require inspection and confirmation again; do not reuse an old confirmation.

| State | Meaning and safe next action |
| --- | --- |
| Last known / stale | The original verification time is retained and decisions are disabled. Refresh authoritative facts; stale display is not current permission. |
| Expired, cancelled or already answered | No fresh decision is submitted. Show the recorded native status. First answer wins. |
| Not applied by this request (`applied: false`) | A concurrent/native answer is displayed; it is not success attributable to this click. |
| Proven not dispatched | An expired inspection token, changed presentation or office rate limit can be rejected before native resolution. Only an explicit server `not-dispatched` disposition releases the browser attempt guard. Refresh, inspect and explicitly confirm a new decision; no old confirmation or decision is replayed. Actual approval expiry still disables decisions. |
| Outcome unknown | A dispatch may have reached the Gateway. Use **Inspect** or **Reconcile** to read native truth; pending alone does not prove failure. Never replay the decision, including after pending refresh, tab remount or reconnect. |
| Disabled, unsupported, scope required or review denied | Correct the explicit opt-in, supported Gateway contract, paired scope or native reviewer binding as appropriate. The error stays local; unrelated private panels remain unlocked. |

Discovery uses ephemeral, exact-ID observers. Their release must be acknowledged or their actual source connection invalidated; failed cleanup is retried without replaying a decision and blocks new subscriptions until ownership drains. Bounds are four concurrent operations/observers, 1,000 replay records, 100 racing events, 25 displayed records, and 200 remembered audience entries for 60 seconds. Malformed/overflowing decision-relevant data fails closed. A limited page authorizes only its displayed exact records; it is not a global list.

The server retains up to 1,000 attempted full ID/kind identities without eviction, independently of audience refresh/source changes, and admits at most ten new decision operations per minute. Saturation fails closed. The browser also retains a bounded attempted-identity guard across Approvals remounts. These are **process/tab-memory protections, not durable deduplication** across reload or server restart. Restarting is not a safe retry strategy for an uncertain decision; reconcile native state and escalate unresolved uncertainty to the Gateway operator.

Only the visible, unlocked live panel polls. Lock, close, hidden-page, credential-generation and relevant agent/conversation/lifecycle changes cancel reads and clear private display. Recorded-run selection and new-conversation drafts suppress approval reads/actions; return explicitly to the live conversation to review. Approval payloads are never added to the public roster/socket, browser storage or logs.

Identity/lifecycle or authority rejection clears the pending list, inspected record, confirmation and outcomes together, retaining only the non-payload attempted-identity guard. Transient failures may retain labelled last-known records with each record's original verification time, never action authority. An error code alone (including native `approval-unavailable` or an unclassified rate limit) cannot prove non-dispatch: lost/malformed responses, possible native attempts and pending-only reconciliation remain non-replayable.

## Recorded runs are read-only

Run history requires **1.8.0 or newer**, or a source build containing it; 1.7.0 does not include it. Its selector lets you choose a source-backed recorded run, then return explicitly to **Live / latest task**. Recorded **Task**, **Conversation** and **Results** follow that run; **Usage** explains that per-run usage is unavailable and directs you back to Live for conversation totals, never invented per-run billing. **Approvals** explains that review is live-only and does not mount its reads or actions. No Stop, send, steer, approval decision, new-conversation or retry action can mutate from recorded selection. Your live draft and delivery intent remain in private tab memory and return when you choose Live. Lock or reload clears private access; no control payload is added to the public roster/socket or browser storage.

## Results and delivered files

Choose a conversation, then open **Results**. This uses the same office key and paired `operator.read` grant as Task; sending does not need to be enabled. **Result** means the task service has verified a completed result. **Latest response** explicitly leaves completion unconfirmed. A file appearing never makes a running or failed task successful.

Files come from assistant-delivered artifacts for the selected run. When a run cannot be identified, Results labels the list as conversation-wide and warns that it may include earlier work. Local workspace files, tool outputs and arbitrary host paths are not browsable here. Native `artifacts.list`, `artifacts.get` and `artifacts.download` must accept the assistant/agent/session/run filters; older Gateways that lack them show an unsupported file-discovery state while task text stays available. Native transfer was checked with OpenClaw 2026.10.3 in an isolated synthetic session, without submitting an agent task.

Text previews are plain UTF-8, limited to 256 KiB with a shortened notice. Still PNG/JPEG/WebP previews are limited to 8 MiB and 16 million pixels; animated images require download. HTML, SVG, PDF, audio, video, archives and executables are download-only. The actual transfer limit is 16 MiB even if a source declares a smaller size. Each IP has a separate content budget of two concurrent transfers and six requests per minute, with a 30-second deadline. This does not consume message-send admissions.

The visible Results tab refreshes metadata every five seconds. It retains at most 100 newest file summaries and labels shortened lists. Failed refreshes retain last-known facts with the original timestamp and disable file actions until the source is current again. **Copy displayed text** copies only the visible response; when clipboard access is unavailable, including direct-IP HTTP, select and copy the response manually.

Preview content stays in tab memory. Lock, close, hidden-page and selection/source changes cancel transfers, clear previews and revoke owned image URLs. Saved downloads remain ordinary user files. Native Gateway tickets stay on the server; external HTTP(S) references are shown with their host and require an explicit click. No workspace browser or additional permission is needed.

## Read-only workspace browsing

Available from version **1.6.0**, the **Workspace** tab browses the selected agent's configured workspace. It does not depend on a conversation or prove that a file is a task result. Workspace uses the same office key and paired `operator.read` grant as Task and Results; no additional key or write permission is needed. Treat the office key as trusted operator access to these agent files.

Open folders through the list or breadcrumbs and use Previous/Next for 50-entry pages. Refresh starts the current folder at its first page; visible metadata also updates every five seconds. A failed refresh keeps its original observation time with a last-known label and disables file actions until a current read succeeds. No conversations is a valid state for workspace browsing.

Preview and Download load bytes only after an explicit action. Native `agents.workspace.list` and `agents.workspace.get` must be advertised by the Gateway; older versions show an unsupported message while other tabs remain usable. The API exposes UTF-8 text and common images, rather than arbitrary binary downloads. The office caps text at 256 KiB and images at 1 MiB to retain the existing Gateway frame budget. Still PNG/JPEG/WebP images can be previewed; other supported native images are download-only. HTML/SVG source is shown as plain text. Unknown metadata, larger files and unsupported binary formats remain unavailable with an explanation.

Requests stay relative to the agent's workspace. The Gateway owns filesystem confinement; the office never reads host paths as a fallback. Each file action freshly checks the current parent page, size, modification time, agent and connection revision before exposing bytes. Folder changes, observed file/source changes, closing, Lock and hidden pages cancel work and clear previews. Workspace content stays out of public sockets and browser storage. Native list/get behavior was checked with installed OpenClaw handlers against isolated synthetic files; real framing, service and authenticated-route integration are also covered by controlled fixtures. No real agent task was submitted.

## Private agent document editing

Since 1.9.0 (1.9.1 on npm), the private **Agent documents** section is separate from read-only Workspace browsing. It edits only existing root `AGENTS.md`, `SOUL.md`, `USER.md` and `MEMORY.md`, at most 32 KiB of round-trippable UTF-8, through explicit Save. Uploads, creation, general paths and force overwrite are not supported.

It is default-off (`CONTROL_DOCUMENTS_EDIT_ENABLED=false`) and needs a separate independently approved read/admin device, never an elevated ordinary task grant or reused scheduling grant. Bootstrap only through `OPENCLAW_DOCUMENTS_GATEWAY_TOKEN` / `OPENCLAW_DOCUMENTS_GATEWAY_PASSWORD`; preserve `DATA_DIR/control-documents/`. The local get/set allowlist does not cryptographically narrow native admin authority. Stable Gateway 2026.11.2+ and negotiated precondition methods are required. Follow [document setup, revocation, draft lifetime and no-replay recovery](agent-documents.md) before opting in. Source qualification does not activate an office or authorize live writes.

## Conversation usage

Available from version **1.7.0**, the read-only **Usage** tab follows the conversation selected in Task/Conversation/Results and uses the same office key and `operator.read` device grant. No provider billing credentials are needed.

The optional native `sessions.usage` method supplies recorded input, output, cache-read, cache-write and total tokens over the selected session instance's retained history. These are cumulative recorded model-call totals, not current-task totals, provider quotas, or a lifetime billing ledger. Missing counters display **Not reported**; explicit reported zero stays zero. Earlier instances after resets are not grouped into the selected instance.

Costs are USD values reported or estimated by OpenClaw, not a provider invoice. Missing pricing and incomplete/refreshing source caches remain visibly partial; a zero subtotal with missing prices is not shown as a free session. The office does not calculate its own model prices. The panel distinguishes its source-check time from the Gateway's original usage-computation time, when supplied.

The model and context-window limit come from the verified conversation row. That row does not expose an explicit occupied-context measurement in the supported Gateway contract, so **Occupied context** says **Not reported by this Gateway**. Cumulative usage is never substituted into a context percentage.

Usage refreshes every five seconds while its tab and page are visible, plus manual Refresh. It does not read task transcripts. Close, tab/selection changes, Lock and hidden pages cancel pending reads. Same-target refresh failures retain labelled last-known metrics with their original timestamps; identity or access failures clear them. Usage never enters public roster/socket payloads or browser storage. Gateways without the optional method show an unsupported state while other panels continue to work.

## Docker

The runtime image includes the key generator. From the repository root, build your image with an explicit tag, then generate a key without needing Node on the host:

```sh
docker build -t openclaw-pixel-agents .
docker run --rm openclaw-pixel-agents npm run --silent control:key
```

Pass `PIXEL_CONTROL_TOKEN`, your Gateway URL, the exact office `CORS_ORIGIN` and optional control settings through the container's environment or a private `--env-file`. Persist `/app/data` as a volume, including its `control/` device files. Inside a container, `127.0.0.1` refers to that container; use a reachable Gateway endpoint satisfying the same TLS/loopback policy rather than copying the host-only URL blindly. Keep the existing ingest/collector configuration for the office roster.

Docker's `--env-file` supplies process variables; it does not depend on the server reading a `.env` file. Use `DATA_DIR=/app/data` in the container even if your host example uses `./data`.

## Rotate or troubleshoot

- **Rotate the office key:** generate a new value, replace `PIXEL_CONTROL_TOKEN`, restart the office, and share the new value with authorized users. Existing tabs must unlock again. Keep the device identity and grant; rotating this office key does not require deleting them.
- **Task access is not connected:** check that both `OPENCLAW_GATEWAY_URL` and `PIXEL_CONTROL_TOKEN` reached the actual server process.
- **Unlock failed:** paste the value configured on that server. Generating another value alone does not change the server's key.
- **Pairing/scope error:** inspect the Gateway's pending device request and bootstrap authentication, and verify that the granted scopes match read-only or sending access.
- **Approvals unavailable while Task works:** check `CONTROL_APPROVALS_ENABLED=true`, separately paired `operator.approvals`, advertised native approval methods and record reviewer binding. Do not rotate the office key or lock unrelated panels to fix an approval-local denial.
- **Model selection unavailable while Task works:** check optional native `models.list`/`sessions.patch`, manual-selection policy, known readiness/idle activity and, for writes, `CONTROL_SEND_ENABLED=true` plus the paired non-admin `operator.write` grant. Do not upgrade to administrator authority or assume a send grant proves model support. Refresh explicitly after an uncertain outcome; never restart to force a replay.
- **Secure connection required:** use HTTPS, loopback development, or the explicitly configured direct-Tailnet exception.
- **Forbidden origin:** set the exact browser origin in `CORS_ORIGIN` and preserve the browser's `Origin` header through any reverse proxy.
- **Connected roster but unavailable tasks:** the collector feed and private Gateway connection are independent. Check the task connection and device grant separately.
- **Gateway starting or restarting (1.7.0 and newer):** private panels can be temporarily unavailable while the Gateway starts. An explicitly retryable `UNAVAILABLE` handshake response reconnects automatically with the existing device grant and bounded backoff; no pairing reset or new office key is needed. Genuine credential, scope and pairing failures still require operator attention.
