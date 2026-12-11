# Bound desktop owner confirmation at the Hub

- Task: item 23, bound desktop first explicit dispatch confirmation at the Hub.
- Baseline: `a45ce4e` (original combination branch `verify/dovun-bound-dispatch-authority`).
- Candidate: local branch `verify/dovun-bound-dispatch-owner-proof`, commit `5db48c7`.
- Scope: local candidate only. No push, merge, publish, production service, real project, credential or user keychain access.

## Actual chain exercised

1. The desktop browser calls its own local Express route with the desktop owner session cookie and matching `x-csrf-token` (`requireOwner`).
2. The local route loads the 0600 `sync-device.json` binding, reuses or creates an Ed25519 key, and signs the frozen facts: `planId`, `planHash`, `conversationId`, `workspaceId`, `ownerId`, `signedAt`.
3. The signed proof travels over the existing paired-device Bearer relay. The browser cookie and CSRF token are not forwarded.
4. The Hub's `desktop-key` route pins the one workspace owner device and public key (`sync_workspace.owner_public_key`, `owner_device_id`). A second device or a different key receives `DESKTOP_OWNER_KEY_CONFLICT`.
5. The Hub's authorize transaction re-checks the pinned device, key, freshness and signature, rebuilds the frozen preview, then atomically sets `usedAt` and writes one `WorkRequest` plus one `awaiting_hub_lease` outbox row.
6. The original receipt returns the same `workRequestId`, attempt and command ids after response loss, an offline window and a same-port Hub restart.

## Verification focus

| Requirement | Evidence |
| --- | --- |
| Independently bound desktop with the correct owner writes once at the Hub | Desktop first confirmation writes exactly one request and one outbox row; duplicate retries leave the state unchanged; `authorizationJson` records the device id and key hash. |
| Cross-owner or workspace rejection | A plan owned by `other-owner` returns `DISPATCH_PLAN_NOT_FOUND`; a changed Hub workspace returns `WORKSPACE_CHANGED`; neither writes a request. |
| Old device alone cannot authorize | A second paired device with only the sync credential gets `HUB_OWNER_CONFIRMATION_REQUIRED`; its key registration gets `DESKTOP_OWNER_KEY_CONFLICT`; its forged signed proof is rejected. |
| Lost response / restart continues the original request | The Hub commits, the desktop receives `SYNC_UNAVAILABLE`, and the replay after restart returns the same request, attempt and command ids. |
| No redirect or local fallback | A live Hub redirect returns `SYNC_UNAVAILABLE`; Hub shutdown returns `SYNC_UNAVAILABLE`; both leave the desktop local snapshot unchanged. A dropped binding fails before egress. |
| Hub owner path preserved | A Hub owner session still confirms a fresh plan without a desktop proof. |
| Idempotent replay and original receipt | Replaying a used plan returns the same receipt; no second request, outbox or command. |

## Commands and results

- `node --test test/work-relay-loopback.test.mjs` (clean launcher environment): **7/7 subtests**, two fresh SQLite files, two sandboxed real Express processes, different PIDs and databases, canary port denied. Focused dispatch test about 4-5 s; both tests about 9-11 s.
- `npx vitest run src/work-dispatch.test.ts src/desktop-owner-proof.test.ts`: **32/32**.
- `npx vitest run src/application/sync.test.ts src/application/sync-http.test.ts src/application/sync-replica.test.ts src/application/sync-legacy-log.test.ts`: **37/37** (one earlier failure was a dirty reused database; a fresh migrated database passes 22/22).
- `npx tsc --noEmit`: no errors from the changed files. The only reported error is the pre-existing `src/agent/svg-sanitize.ts(5,36)`.
- `npm run i18n:check`: all new server messages have English entries; the remaining 46 issues are pre-existing stale/missing entries on this branch.

## Combined candidate

- `c690e027`: frozen preview rebuilt from the saved turn at confirmation, with source, target, attachment versions, continuation and `planHash`; mismatches fail before the claim.
- `32e546f`: the dispatch row keeps operation-bound authority (`authorizedAt`, `authorizationId`, `workspaceId`, plan/source hash in `authorizationJson`) and `processWorkDispatch` plus `assertWorkDispatchBoundary` re-check it before the send.
- `f0f7595`: append-only `work_attempt_evidence` keeps the same-attempt terminal result across restart, with a stable `evidenceResultId`; a different or late turn cannot replace it.

## Remaining

- Browser acceptance of the confirmation affordance is owned by its original worker.
- A second or replacement desktop key needs a Hub-owner approval/rotation path; the first registration is currently trusted, so the first registrant wins.
- A byte-for-byte port of `32e546f`'s lease-admission filter and `f0f7595`'s separate final-result table was not made; the equivalent send-time authority and terminal-evidence behavior is covered by the current branch tests.
- Real NodeAgent/Harness execution, the full server suite and release checks were not run.
- No push, merge or publish was performed.
