# Revamp status

## Published versions

Check the [npm registry](https://www.npmjs.com/package/openclaw-pixel-agents)
or run `npm view openclaw-pixel-agents@latest version` to see which version
`@latest` installs. [GitHub releases](https://github.com/SweetSophia/openclaw-pixel-agents/releases)
and npm availability can differ. The [1.9.3 upgrade guide](releases/1.9.3.md)
includes the version check and restart instructions.
Installing the package leaves existing offices, device grants and feature settings unchanged.

| Version | Availability | What shipped |
| --- | --- | --- |
| [1.8.0](releases/1.8.0.md) | GitHub and npm on 2026-11-14 | Run history, Stop and Steer, approvals, model selection, scheduling, guided setup and configurable rosters. [#350](https://github.com/SweetSophia/openclaw-pixel-agents/pull/350) |
| [1.9.0](releases/1.9.0.md) | GitHub on 2026-12-12. The [npm upload failed](https://github.com/SweetSophia/openclaw-pixel-agents/actions/runs/48978199552). | Restored [native history and pagination](https://github.com/SweetSophia/openclaw-pixel-agents/pull/352), private document editing, image follow-ups and optional [ordered collector snapshots](../collector/README.md#ordered-ingest) via [#357](https://github.com/SweetSophia/openclaw-pixel-agents/pull/357). [#360](https://github.com/SweetSophia/openclaw-pixel-agents/pull/360) |
| [1.9.1](releases/1.9.1.md) | GitHub and npm on 2026-12-12 | Same office and collector behavior as 1.9.0. [#361](https://github.com/SweetSophia/openclaw-pixel-agents/pull/361) switched the workflow to npm Trusted Publishing. [#362](https://github.com/SweetSophia/openclaw-pixel-agents/pull/362) produced `0e3bfd7` for the [successful publish](https://github.com/SweetSophia/openclaw-pixel-agents/actions/runs/49027202899). |
| [1.9.2](releases/1.9.2.md) | GitHub and npm on 2026-12-15 | [Maintenance changes](#192-maintenance-changes) for layout protection, deletion errors and setup retries. |
| [1.9.3](releases/1.9.3.md) | Check `npm view openclaw-pixel-agents@1.9.3 version` before upgrading | [Maintenance changes](#193-maintenance-changes) for malformed CLI output handling and refreshed build tooling. |

### Workspace and conversation controls

Both features are off by default and require a compatible stable Gateway
**2026.11.2 or newer** with the corresponding methods and permissions.

- [Agent documents](agent-documents.md) uses a separately approved administrator
  device. The editor checks revisions before saving an existing root `AGENTS.md`,
  `SOUL.md`, `USER.md` or `MEMORY.md` file of up to 32 KiB.
- [Image follow-ups](image-attachments.md) use the ordinary read/write device.
  Enable both sending and images, then restart the office. Review one PNG or
  JPEG with text before sending it to an existing writable conversation.

Arbitrary workspace editing, general file uploads and non-image attachments
remain unsupported. The [phase-two plan](superpowers/plans/2026-10-26-revamp-phase-two.md)
records the original scope. The deployment checks below cover the first-phase
office on 2026-10-26. They do not establish which version or grants are active today.

## 1.9.3 maintenance changes

These changes follow 1.9.2. Check for version 1.9.3 or newer in the
installed office to use the malformed CLI output and refreshed dependency fixes.

- [#380](https://github.com/SweetSophia/openclaw-pixel-agents/pull/380) integrated
  five dependency updates, including React type definitions 19.3.4, PostCSS
  8.5.35, concurrently 10.1.0, CodeQL actions 4.39.7 and Node.js 26.15.1 in both
  Docker stages.
- [#381](https://github.com/SweetSophia/openclaw-pixel-agents/pull/381) makes
  malformed CLI session output a transient source error. The CLI now requires a
  JSON `sessions` array; missing, null, non-array and invalid JSON responses
  preserve the last good session snapshot. A valid empty array remains a
  successful snapshot, and CLI/ingest ownership is unchanged.

## 1.9.2 maintenance changes

These changes follow 1.9.1. Check for version 1.9.2 or newer in the
installed office to use the layout and guided setup fixes.

- [#363](https://github.com/SweetSophia/openclaw-pixel-agents/pull/363) and
  [#364](https://github.com/SweetSophia/openclaw-pixel-agents/pull/364) updated
  CI, the Docker image and development dependencies, including jsdom 31.
- [#370](https://github.com/SweetSophia/openclaw-pixel-agents/pull/370) validates
  the filename used to read or delete a layout. Deleting a case variant cannot
  remove the built-in layout. A distinct legacy file remains removable. If
  the server cannot remove an existing file, the editor keeps the selection.
- [#371](https://github.com/SweetSophia/openclaw-pixel-agents/pull/371) integrated
  five dependency updates, including Node 26.15.0 in both Docker stages and
  the shared `qs` dependency. Tests now check both pointer capture requests and
  verify that retrying an old schedule creation after restart cannot dispatch
  a duplicate at journal capacity.
- [#372](https://github.com/SweetSophia/openclaw-pixel-agents/pull/372) closed
  [#343](https://github.com/SweetSophia/openclaw-pixel-agents/issues/343).
  When a save fails because the destination or its parent changed,
  [guided setup](configuration.md) shows the error code and advises checking
  for a partial bundle before retrying. Tests check the prompt order, the
  suggested data path and retention of an explicitly chosen `DATA_DIR`.

## Merged and source-verified — historical first phase

| Scope | Delivery evidence | Recorded runtime status |
| --- | --- | --- |
| Live activity and canvas Fit/zoom/pan | [#279](https://github.com/SweetSophia/openclaw-pixel-agents/pull/279), [#293](https://github.com/SweetSophia/openclaw-pixel-agents/pull/293); [canvas plan](superpowers/plans/2026-10-22-canvas-controls.md) | Included in the later backed-up, verified Task and Workspace rollouts. |
| Task details and private conversations/follow-ups | [#294](https://github.com/SweetSophia/openclaw-pixel-agents/pull/294), [#295](https://github.com/SweetSophia/openclaw-pixel-agents/pull/295), [#296](https://github.com/SweetSophia/openclaw-pixel-agents/pull/296); [task-controls plan](superpowers/plans/2026-10-23-task-controls.md) | Both deliveries recorded live read acceptance with preserved state; the real-task send check was handed to the user. |
| Restart-safe appearances and portrait/map consistency | [#300](https://github.com/SweetSophia/openclaw-pixel-agents/pull/300), [#301](https://github.com/SweetSophia/openclaw-pixel-agents/pull/301) | Included in the subsequently qualified Workspace runtime and 1.6.0 release. |
| Results and delivered files | [#304](https://github.com/SweetSophia/openclaw-pixel-agents/pull/304); [Results plan](superpowers/plans/2026-10-24-results-files.md) and [1.5.0 notes](releases/1.5.0.md) | Recorded backed-up deployment verified Results, the roster and existing read/send capability without sending a task. |
| Read-only Workspace and recovery follow-ups | [#310](https://github.com/SweetSophia/openclaw-pixel-agents/pull/310), [#311](https://github.com/SweetSophia/openclaw-pixel-agents/pull/311), [#312](https://github.com/SweetSophia/openclaw-pixel-agents/pull/312), [#313](https://github.com/SweetSophia/openclaw-pixel-agents/pull/313); [Workspace plan](superpowers/plans/2026-10-25-workspace-panel.md) and [1.6.0 notes](releases/1.6.0.md) | PR #310 records runtime-only deployment and live Workspace/Results acceptance with saved state and credentials preserved. |
| Install notice and first-run/setup instructions | [#315](https://github.com/SweetSophia/openclaw-pixel-agents/pull/315); [onboarding plan](superpowers/plans/2026-10-26-npm-onboarding.md) | Source and packaged-consumer qualification passed. Available from source; already published npm 1.6.0 predates these instructions. No new npm publication occurred. |
| Conversation Usage | [#323](https://github.com/SweetSophia/openclaw-pixel-agents/pull/323); [Usage plan](superpowers/plans/2026-10-26-usage-panel.md) | Source qualification passed: 1,407 tests, required CI, Docker, package smoke and synthetic browser checks. Initial live acceptance at `cf1dceb` and repeat acceptance after the `ad7acb3` reliability rollout both reached Ready. No npm publication occurred. |
| Private access after Gateway startup refusals | [#326](https://github.com/SweetSophia/openclaw-pixel-agents/pull/326); [access recovery guidance](task-access-setup.md) | Bounded retry recovers explicitly retryable startup refusals and service restart closures without restarting the office process. Authentication/scope failures remain terminal. Qualified with 1,411 tests, a compiled synthetic HTTP recovery probe and live `ad7acb3` acceptance. |

The older plans' completion checkboxes are reconciled with their merged PRs and
recorded release ledgers. Fresh 2026-10-26 runtime acceptance is recorded below;
older feature-specific results remain historical evidence.

## First-phase closeout tasks

This document reconciles the plans with their source and delivery evidence. The
accompanying documentation PR records its own review and verification; its
temporary branch, review deadline and merge state belong in the execution ledger.

| Task | State and owner | Branch/PR | Evidence or next gate |
| --- | --- | --- | --- |
| Qualify dependency maintenance | Complete — Codex coordinator | [#324](https://github.com/SweetSophia/openclaw-pixel-agents/pull/324), squash merge `90e78a7` on 2026-10-26 at 18:27:11 UTC. Original PRs [#316](https://github.com/SweetSophia/openclaw-pixel-agents/pull/316)–[#322](https://github.com/SweetSophia/openclaw-pixel-agents/pull/322) are closed as superseded. | The full 15-minute review window elapsed before merge. Independent review, 1,407 local tests, package smoke, Docker on Node 26.12.1, required CI/security checks, Kody and Sourcery passed. A clean fresh independent review replaced Kilo's provider-rate-limit failure. The merged tree matches reviewed head `8301f68`. The subsequent `ad7acb3` rollout installed the full qualified dependency tree alongside the runtime. |
| Harden transient Gateway startup recovery | Complete — Codex coordinator | [#326](https://github.com/SweetSophia/openclaw-pixel-agents/pull/326), squash merge `ad7acb3` on 2026-10-26 at 19:28:31 UTC | Independent reviews, 1,411 tests, coverage/types/build/package/audits, required CI, Docker, CodeQL, Kody and Sourcery passed. A clean fresh independent review replaced unavailable Kilo. The reset 15-minute review window elapsed before merge; post-merge main CI and CodeQL passed on `ad7acb3`. |
| Qualify the current runtime and roll out merged additions | Complete — Codex runtime audit/coordinator | Exact merged source `ad7acb3`; operator backup/rollback record retained | Independently reviewed deployment installed the tested runtime and full qualified dependencies. Fresh roster, private Usage/Results/Workspace, read/send capability and exact-client checks passed. Saved preferences/layouts and current credentials were preserved. No real task was sent. |
| Publish onboarding and Usage to npm | Complete — Codex release author/coordinator | [#327](https://github.com/SweetSophia/openclaw-pixel-agents/pull/327), merged `57dbf4b`; [v1.7.0 release](https://github.com/SweetSophia/openclaw-pixel-agents/releases/tag/v1.7.0), published 2026-10-26 | npm 1.7.0 is already published; registry version and integrity were rechecked on 2026-10-28. See [1.7.0 notes](releases/1.7.0.md). That artifact predates run history and Stop/Steer. |

For each new or updated PR, the coordinator records its exact pushed revision,
independent review, 15-minute review deadline, checks and findings. Every push
restarts that window. An unavailable bot is replaced by a fresh independent
review; failing enforced checks or repository protections remain blockers.

### Runtime recovery and delivery

The read-only audit on 2026-10-26 found the older runtime `4dd179f` with a fresh
public roster but a private `auth-error`. Independently reviewed office-only
recovery at 18:14:54 UTC restored read/send capability while retaining the same
runtime, credentials and scoped device grant.

At 18:18:20 UTC, an independently reviewed runtime-only deployment installed exact
merged revision `cf1dceb`. A fresh backup and rollback record were retained. Saved
preferences/layouts and current credentials were preserved. Post-deployment
acceptance verified eight fresh roster agents, read/send capability, Workspace,
ready Results files, a repeat Usage read reaching Ready, and the exact tested
client build. At that check the collector was active and retired previews were disabled.

Native Chromium confirmed six tabs, a locked Usage panel until the access key is
entered, and no browser exceptions. That initial acceptance did not establish
recovery across a later Gateway restart. Private access was later unavailable
after an external restart despite a valid retained grant. No retained native
response establishes the exact rejection behind that live incident.

Source inspection and synthetic tests confirmed that retryable startup refusals
could be misclassified as terminal. PR #326 fixes that classification with bounded
reconnect policy while preserving terminal authentication/scope failures. A
compiled synthetic recovery probe observed HTTP connecting → ready → unavailable
→ ready and transient service
closures 1012/1013 with the same grant, scopes and signed device authentication.
It required no office-process restart, real task, session creation or live Gateway
restart. Untrusted retry hints select only a fixed bounded delay policy.

The reviewed rollout staged all 271 qualified packages with matching fingerprints,
file modes, relative executable links and module resolution, then passed an
isolated loopback startup/assets check with Gateway access disabled. At about
19:30 UTC, the independently reviewed deployment installed exact source `ad7acb3`
and the full qualified `node_modules`, retaining rollback copies of both runtime
and dependencies. Saved preferences/layouts and current credentials were preserved.

Repeat live acceptance at 19:32 UTC verified Ready Usage and Results, Workspace,
eight fresh roster agents, read/send capability, the exact tested client, an active
collector and disabled retired previews. No real task was sent. The earlier
`cf1dceb` snapshot was superseded by `ad7acb3` at first-phase closeout.
At that point npm remained at 1.6.0. Onboarding and Usage subsequently
shipped in npm 1.7.0. These historical
runtime checks do not establish a later run-history or Stop/Steer deployment.

## Phase-two tasks

The user explicitly authorized the previously proposed roadmap after the first
phase was complete. The [phase-two plan](superpowers/plans/2026-10-26-revamp-phase-two.md)
records dependencies, acceptance criteria and the shared verification/review
contract. The coordinator owns integration and merge decisions. Each row
records what was verified at merge time. See the [release table](#published-versions)
for later npm availability.

| Order | Delivery | State / owner | Branch or next gate |
| --- | --- | --- | --- |
| 1 | New npm release | Complete — Codex release author/coordinator | [#327](https://github.com/SweetSophia/openclaw-pixel-agents/pull/327), `57dbf4b`, published [v1.7.0](https://github.com/SweetSophia/openclaw-pixel-agents/releases/tag/v1.7.0); no later controls are included |
| 2 | Task/run history | Complete — Codex coordinator | [#328](https://github.com/SweetSophia/openclaw-pixel-agents/pull/328), merged `26d77d6` on 2026-10-28; source-backed bounded history and read-only selection across private panels. No new npm publication or runtime rollout is claimed. |
| 3 | Stop and Steer | Complete — Codex coordinator | [#330](https://github.com/SweetSophia/openclaw-pixel-agents/pull/330), squash merge `c86e6eb` on 2026-10-28; [completion plan](superpowers/plans/2026-10-28-run-controls-completion.md), [setup and semantics](task-access-setup.md#live-follow-ups-steering-and-stop). Independent whole-branch review found and verified the final confirmation-identity fix; 1,582 tests, local release gates, Docker and synthetic browser acceptance passed. The full review window elapsed, protected PR checks passed, and exact post-merge `main` CI/CodeQL passed. No live mutation, deployment or later npm publication is claimed. |
| 4 | Approval handling | Complete — Codex coordinator | [#332](https://github.com/SweetSophia/openclaw-pixel-agents/pull/332), squash merge `56181af` on 2026-10-29 UTC; [spec](superpowers/specs/2026-10-29-approvals.md), [plan](superpowers/plans/2026-10-29-approvals.md) and [operator guide](task-access-setup.md#private-approval-handling). Scoped authority, inspected one-time decisions, first-answer truth, bounded no-replay and historical suppression. Independent review fixes include proven pre-dispatch recovery and terminal-error private-state clearing. Final `c1a3822` passed 1,723 tests, types/coverage/build/package/both audits, exact-source Docker API/SPA and hard synthetic browser checks for keyboard/phone geometry, recovery, latches and private-state cleanup. The full review window elapsed, protected PR checks passed, and exact post-merge `main` [CI](https://github.com/SweetSophia/openclaw-pixel-agents/actions/runs/40976651227) and [CodeQL](https://github.com/SweetSophia/openclaw-pixel-agents/actions/runs/40976651099) passed. No live mutation, deployment or later npm publication is claimed. |
| 5 | Model selection | Complete — Codex coordinator | Original [#334](https://github.com/SweetSophia/openclaw-pixel-agents/pull/334) merged as `7bd8809` on 2026-10-30 UTC, matching reviewed `eeaf4da`; its exact post-merge `main` [CI](https://github.com/SweetSophia/openclaw-pixel-agents/actions/runs/41105806956) and [CodeQL](https://github.com/SweetSophia/openclaw-pixel-agents/actions/runs/41105806958) passed. That is historical delivery evidence, including the original 1,844-test/source qualification. Late bot adjudication led to bounded reconciliation/diagnostics (`9a6d46d`), local deadline/monotonic/modal-owner changes (`1379f25`), then a measured native disabled-control focus fix (`8f03fda`). Hardening [#335](https://github.com/SweetSophia/openclaw-pixel-agents/pull/335) merged as `6012e82` at 20:08:42 UTC on 2026-10-30, after the new full Ready window and exact-head protected merge without admin bypass; its tree matches reviewed `71384ba`. Exact post-merge `main` [CI](https://github.com/SweetSophia/openclaw-pixel-agents/actions/runs/41120931299) and [CodeQL](https://github.com/SweetSophia/openclaw-pixel-agents/actions/runs/41120931437) completed successfully. See [spec](superpowers/specs/2026-10-30-model-selection.md), [plan](superpowers/plans/2026-10-30-model-selection.md) and [operator guide](task-access-setup.md#conversation-model-selection). Complete means verified source delivery, not model deployment, live acceptance or npm publication. |
| 6 | Scheduling | Complete — source delivery, Codex coordinator | [#349](https://github.com/SweetSophia/openclaw-pixel-agents/pull/349), squash merge `18554ae` on 2026-11-11. Its tree `dcc07327e654747f012e043e9c9464d760c35aab` matches reviewed remediation `c0d93e2`: 2,414 tests, types/coverage/build/installed package, Docker, targeted synthetic production-browser checks and both audits (zero vulnerabilities). Independent remediation review passed; all 18 bot threads were adjudicated/resolved and Kody's follow-up reported no issues. Kilo's second run was unavailable due to provider rate limiting and Sourcery skipped size; neither is counted as clearance. Required checks passed without bypass; exact post-merge [CI](https://github.com/SweetSophia/openclaw-pixel-agents/actions/runs/43071092113) and [CodeQL](https://github.com/SweetSophia/openclaw-pixel-agents/actions/runs/43071092123) passed. [Approved spec](superpowers/specs/2026-11-10-agent-scheduling-design.md), [historical execution record](superpowers/plans/2026-11-10-agent-scheduling.md#execution-status-2026-11-10), [operator guide](schedules.md). Default-off separate admin device, native CAS and durable no-replay recovery. No live grants, tasks, deployment or npm publication claimed. |
| 7 | Workspace editing and attachments | Partial — Codex coordinator | [Document editing](https://github.com/SweetSophia/openclaw-pixel-agents/pull/353), [save diagnostics](https://github.com/SweetSophia/openclaw-pixel-agents/pull/354) and [image follow-ups](https://github.com/SweetSophia/openclaw-pixel-agents/pull/356) shipped in npm 1.9.1. See [supported operations and limits](#workspace-and-conversation-controls). General uploads and other attachment types remain outside the shipped scope. |

Historical local hardening qualification on exact product `8f03fdad61172a253524cf4d2b01015d2081983c` passed all nine release gates (1,880 tests), exact-source Docker API/SPA/bundle startup and a new seven-size real-parent browser run. Native disabled-control hits retain local focus; actual 30-second stalled-write settlement and late-response fencing passed. Independent clock/monotonic boundaries use explicit synthetic substitutions; private API/socket/visibility inputs, fallback fonts and synthetic-only no-sandbox Chrome remain local-test limits. Scoped axe had zero violations/incomplete checks, screenshots were inspected and owned cleanup verified. See the [hardening qualification record](superpowers/plans/2026-10-30-model-selection.md#late-feedback-hardening-follow-up-pr-335); this local proof remains distinct from the separately verified PR #335 merge/main evidence above and the later 1.8.0 preparation.

External-channel delivery and multi-user access remain future directions outside
these seven deliveries. No new Gateway permission or real agent task is authorized
by a completed source checkbox alone; unsupported capabilities and missing grants
must be reported honestly rather than bypassed.

The approval review used OpenClaw 2026.10.3 native schemas and handlers.
That check did not establish live permissions or mutation acceptance.
Approvals, run history and Stop/Steer first shipped on npm in **1.8.0**.

Model selection uses native per-conversation semantics with the existing non-admin read/write grant and write opt-in. Known-busy/unknown activity blocks dispatch; work racing the idle check may still switch or restart. Explicit configured-default reset differs from pinning the same model, and a confirmed preference is not execution proof. Unknown outcomes never automatically replay; bounded process-local guards do not survive server restart. Published npm **1.7.0** also predates this implementation.

## Installation and configurable rosters follow-up

The approved [roster design](superpowers/specs/2026-11-03-configurable-agent-rosters-design.md)
and [implementation plan](superpowers/plans/2026-11-03-configurable-agent-rosters.md)
add guided defaults/custom IDs and public names, an editable `agents.json`, and
startup-only `AGENT_ROSTER_PATH`. Guided configuration merged through
[#341](https://github.com/SweetSophia/openclaw-pixel-agents/pull/341) as `0fab7ed`
on 2026-11-03; configurable rosters merged through
[#344](https://github.com/SweetSophia/openclaw-pixel-agents/pull/344) as `27baa90`
on the same date. Both shipped in [1.8.0](releases/1.8.0.md).

Local qualification on 2026-11-03 exercised the actual installed tarball's API
and socket snapshots, configuration-only restarts, retained appearances and
fail-closed invalid files. Linux PTY flows passed against source and the installed
CLI. A real Docker image passed the reproducible read-only roster-mount probe;
isolated, sandboxed Chrome exercised custom-agent selection, appearance saving,
literal Unicode/HTML-looking names and desktop/narrow-screen layouts. These
synthetic checks used no real Gateway credentials or tasks. They do not establish
native Windows support, large-roster performance or live Gateway acceptance.
The [1.8.0 release PR](https://github.com/SweetSophia/openclaw-pixel-agents/pull/350)
records the separate qualification of that release.
