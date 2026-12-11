# Stage 3 entry map (first checkpoint)

Baseline handoff checkpoint: `450817b` (stage-2 checkpoint `334c493` + cherry-picked shadow test fix `063ed30`). Working tree clean before this note.

## Stage 7 checkpoint — activity send/continue/rework server contract

- Candidate `ByeByeC/dovun-work-activity-contract` from `32e546f`, merged with `78e98f3`; commit `fc63955`; migration `20261211080000_activity_dispatch_outbox`.
- Owner-only activity plan/read/authorize routes. Plans freeze existing activity brief/target and action; no request/outbox/session/command is created until explicit authorize.
- First send rejects an already-started activity; continue pins the original authorized session and adds an attempt; rework creates a same-group child WorkRequest with independent outbox/attempt and preserves old receipts/reviews.
- View/review/promotion are not send triggers; connection tokens are rejected. Multiple dispatches per activity request are supported.
- Evidence: activity contract 4/4, real NodeAgent activity first-send + seven adapters 8/8, isolated cwd-drift boundary 1/1, existing dispatch/request/migration + Harness sessions 80/80. Commits `fc63955`/`1934f3d`/`4969377`/`17e78e3`.
- Still open: activity worker review/completion UI, Hub identity/relay, task-source UI, failed first-send repair, real supplier/native/browser, and direct-plan usedAt/preview checkpoint.

## Stage 7 checkpoint — real NodeAgent final-result regression

- Verify branch `ByeByeC/dovun-work-execution-verify`; base `93b1c07`; commits `a0662ee`, `e40a07f`, `3387c65`.
- Real NodeAgent child + actual Codex/Claude/Kimi/ZCode/Grok/DSH/OpenCode adapters against synthetic native protocol processes; final result read through the real receipt route.
- Claude fixed to preserve the stable command client id instead of its UUID turn id. Failed/interrupted/terminal-only/user-only turns produce no final; late/duplicate snapshots cannot replace one.
- Evidence: adapter subprocess 7/7, focused request 35/35, Harness session/receipt-loss 10/10, client 4/4. Real vendor accounts/browser/production nor server process restart not run; Grok uses an ACP stand-in.

## Stage 3 checkpoint 8 — immutable final native result

- Base `036c940`; commit `f0f7595`; migration `20261211070000_work_final_results`.
- One immutable final assistant message per attempt, tied to the same stable command/native thread/turn/epoch; only a completed turn with a non-streaming final/neutral assistant message. Duplicate/late/conflicting snapshots cannot replace it.
- `attempts[].finalResult` exposes resultId, text/contentHash, native IDs/source, controlled native-message refs and current session/node availability; no Review/Task writes.
- Evidence: combined dispatch/request/migration 62/62; Harness sessions 10/10; client 4/4; tsc/i18n/OpenSpec clean.
- Still open: real vendor/native restart, artifact content/provenance, human review/Task, Hub authoritative relay (D), and the next plan usedAt + request/outbox atomic claim checkpoint.

## Stage 3 checkpoint 7 — execution lease + Node active-send fence

- Base `b50027b`/`a95b792`; commits `0e12f3b`, `cbc7503`; migration `20261211060000_dispatch_authorization_hash`.
- Harness lease withholds `wd-*` direct start/send commands unless the outbox is authorized, the used plan hash/workspace matches, the source is still the work owner's user turn, workspace/pairing/target path still match and the process is not server/Hub/bound; manual commands unaffected.
- NodeAgent re-reads `realpath(binding.cwd)` and the allowed root before every non-interrupt native action, rejecting a moved/re-pointed directory before submit.
- Evidence: combined dispatch/request/migration 60/60; harness sessions 10/10; client 4/4; tsc/i18n/controls/OpenSpec clean. Earlier two-file parse failure did not reproduce.
- Still open: one-transaction plan usedAt + request/outbox claim with exact preview/confirmation fields, real Hub relay/authoritative write (D), real vendor NodeAgent, cross-process/native/browser, historical orphan repair, artifact provenance.

## Stage 3 checkpoint 6 — explicit owner authorization for direct dispatch

- Base `87490f5`; commits `5269d8b`, `b5a022a`, `cb42155`, `b50027b`; migrations `20261211040000_dispatch_input_evidence`, `20261211050000_dispatch_plans`.
- Text keywords no longer authorize. `dispatch_harness` creates only a persisted plan/card; the owner's `POST /work-dispatch-plans/:id/authorize` is the explicit action. The plan hash covers operation, target, instruction, session and attachments.
- Authorization creates the frozen WorkRequest + authorized HarnessDispatch in one transaction. Outbox rows without `authorizedAt` (including legacy pending/sending) fail before any queue.
- Attempt reservation, lease fencing, terminal stickiness, pinned-session retirement, bound/Hub refusal and historical-orphan unverified handling remain.
- Evidence: work-dispatch 23/23, work-request 32/32, migration 3/3, client 4/4; tsc/i18n/controls/OpenSpec clean.
- Still open: trusted NodeAgent active-send realpath/authorization, Hub relay/authoritative write, cross-process/native/browser, historical-orphan repair UI, plan-card E2E.

## Stage 3 checkpoint 5 — atomic request/outbox and stable result identity

- Base `87490f5`; commits `5269d8b` (atomic WorkRequest + HarnessDispatch), `b5a022a` (stable evidence result id); migration `20261211040000_dispatch_input_evidence`.
- The frozen request and its outbox are one serialized Prisma transaction. The outbox stores operation id, full input, target, explicit session/pin, workspace, request/brief hashes and authorization root. A collision rolls both rows back.
- A legacy request without an outbox stays unverified and is never sent on replay. Workspace identity change before send fails without a command.
- `attempts[].evidence.resultId` is a stable hash of attempt/epoch/native turn/status for stage-4 review; it is not human acceptance.
- Evidence: `work-dispatch` 21/21, `work-request` 32/32, migration 3/3, tsc/i18n/OpenSpec clean.
- Still open: trusted NodeAgent active-send realpath/authorization observation, manual Harness regression run, Hub relay/authoritative write (D), cross-process/native/browser evidence, explicit historical-orphan repair.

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
