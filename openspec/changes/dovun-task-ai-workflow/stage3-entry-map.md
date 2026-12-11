# Stage 3 entry map (first checkpoint)

Baseline handoff checkpoint: `450817b` (stage-2 checkpoint `334c493` + cherry-picked shadow test fix `063ed30`). Working tree clean before this note.

## Stage 3D verification checkpoint — Hub confirmation and receipt recovery

- Baseline `7e82b512`. The Hub uses the original conversation and frozen plan contract from `c690e027`. `GET /api/v1/work-dispatch-authority/plans/:id?conversationId=…` displays the Hub preview. `POST /api/v1/work-dispatch-authority/plans/:id/authorize` takes exactly `conversationId` and `planHash`. Both require an explicit matching `X-Dovun-Workspace-Id` and return `Cache-Control: no-store`.
- The first confirmation uses the Hub owner session and CSRF. The bound desktop checks its own owner session and CSRF before its dedicated relay authenticates the paired device at the Hub. A paired device can read the preview or replay an already accepted confirmation. A pending plan returns `HUB_OWNER_CONFIRMATION_REQUIRED` through that relay. Local owner credentials stay on the desktop.
- The same Hub transaction verifies the saved user turn, selected attachment versions, target/pairing and optional native continuation, then sets `usedAt` and stores one `WorkRequest` and outbox. Accepted retries resolve the request by the same plan, owner, workspace, operation and hash. The receipt keeps the same request ID and attempt list. The outbox starts at `awaiting_hub_lease`, which the runner ignores. No new database table or sync entity is needed.
- The next integration must use the combined `036c940` lease fence with `authorizationHash`, the Hub scope and the frozen preview proof at lease time. Confirm activation and recovery semantics before making any parked row runnable. Desktop-origin first confirmation also needs a trusted owner proof at the Hub. The existing device credential alone proves pairing.
- Isolated loopback runs over two fresh SQLite databases, refuses redirects and binding/workspace drift and recovers an accepted receipt after response loss and a Hub process restart. Client route integration and actual execution remain open.

## Stage 3E checkpoint — bound desktop owner confirmation at the Hub

- Baseline `a45ce4e` on the original combination branch; local candidate branch `verify/dovun-bound-dispatch-owner-proof`. No push, merge, publish or production access.
- The unified candidate keeps `c690e027`'s frozen-preview confirmation (`rebuildDispatchPlan` plus `planHash` and the full source/target/attachment/continuation preview), `32e546f`'s operation-bound lease authority (`authorizedAt`, `authorizationId`, `workspaceId`, plan/source hash in `authorizationJson`, rechecked by `processWorkDispatch` and `assertWorkDispatchBoundary`), and `f0f7595`'s same-attempt terminal evidence (`work_attempt_evidence`, sticky terminal status and stable `evidenceResultId`). Hub and local owner paths, idempotent replay and the original receipt remain.
- Desktop-origin first confirmation no longer relies on the sync credential alone. Binding registers an Ed25519 public key (`sync_workspace.owner_public_key` plus `owner_device_id`, migration `20261211060000_workspace_owner_key`); the private key stays in the 0600 desktop binding file. The local route first verifies the desktop owner session and CSRF, then signs `planId`, `planHash`, `conversationId`, `workspaceId`, owner and `signedAt`. The Hub pins the first workspace device/key, rejects another device/key, and checks freshness and signature inside the authorization transaction before claiming `usedAt`.
- Real chain exercised: desktop local Express owner session -> signed relay over the paired Bearer credential -> Hub real Express `desktop-key` pin -> Hub owner-authority transaction -> frozen `WorkRequest` + one `awaiting_hub_lease` outbox -> same receipt after response loss and a same-port Hub restart.
- Evidence: `server/test/work-relay-loopback.test.mjs` 7/7 subtests in about 9 s over two fresh SQLite files and two sandboxed real Express processes (PIDs and databases differ; the canary port is denied). It covers one desktop write, one outbox row, no session/command, old-device no-proof and key-conflict rejection, forged/stale proof rejection, cross-owner and workspace rejection, redirect refusal, no local fallback, lost response, Hub offline and restart replay, and the preserved Hub owner path. `server/src/work-dispatch.test.ts` 30/30 and `server/src/desktop-owner-proof.test.ts` 2/2; `tsc` clean apart from the pre-existing `svg-sanitize.ts` error.
- Still open: browser acceptance of the desktop confirmation affordance (owned by its original worker); Hub-owner approval/rotation for a second or replacement desktop key (the first registration is currently trusted, so whoever registers first wins); a literal port of `32e546f`'s lease-admission filter and `f0f7595`'s separate final-result table if those lineages must be merged byte-for-byte; real NodeAgent/Harness execution; full server suite and release checks.

## Stage 3 checkpoint 4 — atomic attempt ownership and safe failure

- Base `e82daf8` (`2d29a0f` + record); commits `4ed80f4`, `39404a4`, `2ae517b`, `1bb6499`, `01a9d30`; migration `20261211030000_dispatch_pinned_session`.
- The WorkAttempt is reserved with the deterministic send command id **before** the command is queued. Crash after reserve, promote-only tracking changes, queue/attach retry and evidence replay reuse the same ids; no second send or session.
- Terminal native evidence is sticky; a different terminal/turn cannot replace it. Lease fencing prevents an old worker from overwriting a newer claim.
- Only the saved user text authorizes/briefs. Quoted attachment/reference text is ignored for intent; explicit targets must be named when multiple exist; memory auto-selection is disabled; frozen attachment text is in the outgoing payload.
- Explicit pinned sessions never get a silent replacement; owner/server/Hub/bound-workspace changes fail before queue. Failed pre-send dispatch reads `failed`, not `received`.
- Evidence: `work-dispatch` 18/18, `work-request` 32/32, migration 3/3, client receipt 4/4; tsc/i18n/OpenSpec clean. No real cross-process or native/browser run.
- Still open: WorkRequest→outbox create orphan window, NodeAgent realpath at active send, early external-command evidence, Hub relay/authoritative write (D), real restart/CLI/E2E.

## Stage 3 checkpoint 3 — owner entry, durable dispatch outbox and chat receipt

- Base `c392161`; local commits `30127c4` (server outbox + owner entry), `9f5be96` (original-chat receipt card), `ea32fb6` (offline/unverified target test) and `dfeb128` (source project binding priority).
- Entry: `dispatch_harness` is registered only for the work assistant and reached from the saved owner user turn. The saved message is the frozen instruction; the model may propose a target but cannot invent the text or attach sources the user did not select.
- Target: one explicit target or one unique online/verified target is accepted; multiple/offline/unverified candidates return `needs_target` with choices and create no session or command. A new or explicitly selected ready session uses the existing Harness queue and native approvals.
- Reliability: `harness_dispatches` is the durable outbox; deterministic start/send command ids, claim/lease, exponential retry, one send, idempotent attach, final owner/pairing/path/attachment/24,000-character recheck, and unknown results are never resent.
- Receipt: the original assistant message stores a `harness_dispatch` part; the card reads the same WorkRequest receipt by id and never offers a resend. Direct dispatch writes no Task, activity or review row.
- Evidence: focused server set 76/76 (dispatch, work request, migration, ACP contract, Harness sessions, assistant context, isolation); client receipt test 4/4; tsc, i18n and controls checks clean. Playwright/browser/native Harness and cross-process restart were not run.
- Still open for stage 3: full native approval/cancel/stream/E2E matrix, exact command-expiry and settings-revision cases, spawn-failure and Codex/Claude internal exception contracts, trusted NodeAgent-observed cwd/pairing/session handle, real cross-process restart, and the bound-desktop D slice. Attach replay backfill and the bound-workspace gate are in `cc1bfef`/`2d29a0f`. Stage 3 is not complete.

## Stage 3 checkpoint 2 — receipt binding and target verification (not stage completion)

- Base `21af0ec`; local commits `87988bb` (blocker A + B) and `61e909e` (owner isolation test).
- Blocker A: append-only `work_attempt_evidence` keyed by `(attemptId, epoch, nativeTurnId, turnStatus)`; receipt status comes only from the user message whose `clientCommandId` equals the attempt's command id. Terminal results survive restart; interleaved commands, late non-terminal frames, missing native messages and already-terminal history are covered.
- Blocker B: `attachWorkAttempt` re-verifies harness kind, canonical cwd, current `pairingRevision`, project/location authorization and the owner's saved user turn; accepts only a same-project/same-path location alias. Changed path, re-pairing, retired node/location and another owner fail.
- Command binding: only `send`/`enqueue` produced from the frozen brief (`workDispatchText`) can be linked.
- Small C checks included: user-turn source, attachment re-check at bind, 24,000-character dispatch boundary, unknown receipt reconciled from terminal native evidence.
- Evidence: `test-results/stage3-receipt-binding-report.md` and `/tmp/dovun-stage3-focus-final.log`.
- Still open for stage 3: 3.1 intent/target resolution service, 3.2 direct create/reuse/queue path and direct result card, 3.3–3.6 UI/tool/E2E/manual work, durable outbox/atomic enqueue with exactly-once concurrency, and the owner-relay/workspace authority split for bound desktops. This checkpoint does not mark stage 3 complete.

## Smallest safe slice for the next worker

1. Add a `direct-dispatch` application service next to `server/src/application/work-requests.ts`; reuse `createWorkRequest`, `queueHarnessCommand`/`createHarnessSession`, and `attachWorkAttempt`. Do not add a second send path.
2. Resolve an explicit owner Bot intent to one target: user-selected target first, then the source task's verified project binding, then a single available paired target. Ambiguous/offline/unverified/unsupported targets stop before any command.
3. Use a stable client `requestId` plus the existing `WorkRequest` idempotency. Send with a stable Harness `commandId`; attach that command as the request attempt. Replays must return the original request/receipt, not resend.
4. Keep `tracking=direct`: no visible activity, no Task mutation, no stage-4 review/artifact writes. Acceptance stays out of scope.
5. Expose the service only through the owner entry/tool layer; never register it for external MCP connections.

## First acceptance checklist

- [ ] Owner explicit intent with one valid target creates/reuses one frozen direct WorkRequest and one Harness command.
- [ ] Same requestId + same content returns the original request/receipt; different content is rejected; observed command count stays 1.
- [ ] No target / multiple targets / offline node / unverified location / unsupported Harness stops with no HarnessSession or HarnessCommand.
- [ ] External connection cannot call the dispatch entry; existing task scope and Proposal approval remain unchanged.
- [ ] Direct dispatch creates no Task, activity, review, or artifact row; Task status/revision unchanged.
- [ ] Reconnect/unknown receipt is read from the original command and native history; no automatic resend.
- [ ] Low-occupancy focused tests use a fresh absolute `DOVUN_DATA_DIR` and SQLite with sync env cleared.

## Tested at this checkpoint

- `server/src/memory-access/shadow.test.ts` 31/31 with isolated SQLite/data dir after cherry-pick.
- Stage-2 focused set and isolation guard were green at `334c493` (see `test-results/work-execution-core-report.md`).

## Not tested / paused

- No real Harness model call, external HTTP instance, full browser suite, full database suite, install, push, merge, or deployment.
- Full `npm test`, full `npm run build`, and the remaining stage-3 acceptance items above are for the next checkpoint.
