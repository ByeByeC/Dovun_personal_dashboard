# Stage 3 entry map (first checkpoint)

Baseline handoff checkpoint: `450817b` (stage-2 checkpoint `334c493` + cherry-picked shadow test fix `063ed30`). Working tree clean before this note.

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
