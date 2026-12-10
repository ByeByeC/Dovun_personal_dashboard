# Stage 3 entry map (first checkpoint)

Baseline handoff checkpoint: `450817b` (stage-2 checkpoint `334c493` + cherry-picked shadow test fix `063ed30`). Working tree clean before this note.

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
