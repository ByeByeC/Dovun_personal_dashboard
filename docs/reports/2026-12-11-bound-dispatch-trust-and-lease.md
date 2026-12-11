# Bound dispatch trust, Hub lease and final results

- Task: item 23 continuation in the existing `dovun-authoritative-work-relay` tree.
- Baseline: local candidate `c5bbf83` / `5db48c7` (previous owner-proof checkpoint).
- Candidate commits:
  - `d937ca2` — explicit Hub-owner trust for the bound desktop (independent checkpoint).
  - `27dc129` — Hub activation lease, authorization hash and immutable final results.
  - `300cfba` — English translations and the wrong-trust-generation lease negative.
  - `1807a08` — explicit re-request marker reset after revoke/replacement.
  - The evidence report is committed on this local branch after `1807a08`.
- This report does not cover activity rerun, artifacts, full browser acceptance, real Codex/Claude/other harnesses, push, merge or publish.

## Trust boundary

- A paired device can only create a `pending` `DesktopDispatchTrust` through the relay; it never activates itself.
- The Hub owner session (`requireOwner` + CSRF) lists and approves or revokes the exact `workspaceId`, `deviceId` and Ed25519 public key. Approval revokes the previous active trust for the workspace; a pending trust cannot authorize.
- The first confirmation rechecks the active trust (`state`, `ownerId`, public key, scope and revision) inside the same transaction as the plan claim. A sync bearer, a first registration, a revoked trust, a replaced key or a wrong owner/workspace cannot claim the plan.
- Revocation and replacement do not delete `WorkRequest`, `HarnessDispatch` or receipts. A used plan still replays its original receipt; a pending plan needs the active trust.
- A confirmation rejected with `HUB_OWNER_TRUST_REQUIRED` or `DESKTOP_TRUST_REVOKED` clears the local pending-request marker, so the next explicit desktop confirmation asks the Hub owner again instead of staying stuck on the old key.
- Verified by the isolated two-process loopback test: pending request, owner approval, CSRF/bearer rejection, wrong workspace, second device, revoke, approve replay, old-key rejection, new-key replacement, wrong owner and historical receipt read.

## Hub lease and native command

- `HarnessDispatch.authorizationHash` binds the row to the approved plan hash.
- A confirmed Hub row starts at `awaiting_hub_lease`. `runHubDispatchLeaseOnce`/`activateHubDispatch` rechecks owner, plan `usedAt`, operation, source, workspace, desktop trust revision and target pairing/path before it atomically records `hubLeaseId`/`hubLeaseAt` and moves the row to `pending_session`.
- `processWorkDispatch` refuses a server-mode row without the Hub lease (`DISPATCH_LEASE_REQUIRED`) and never falls back to a local send. The NodeAgent lease path filters direct commands again by the same plan/trust/target facts, so a revoked or replaced trust cannot be leased.
- Direct-start commands reject a changed real working directory before opening the native runtime.
- Verified by the real NodeAgent boundary test: one Hub confirmation, one queued start and one send, one real `turn/start` from the reviewed synthetic Codex entry, completed receipt, one attempt and the final result. A changed authorization hash, a missing/revoked trust and a stale trust revision all fail at lease time with no command.

## Final results

- `WorkAttemptFinalResult` stores one immutable final assistant message per attempt, only for the same command, thread, turn and epoch in `completed`, and only for a non-streaming final/neutral assistant message.
- `attempts[].finalResult` exposes `resultId`, content hash, native message/turn refs and session/node availability. The activity attempt projection has the same stored `finalResult` seam.
- Intermediate, user-only, terminal-only, unknown and late conflicting snapshots do not create or replace it. The result survives cache loss and restart.

## Commands and results

- `node --test test/work-relay-loopback.test.mjs` (clean launcher environment): **7/7** subtests, two sandboxed real Express processes, two fresh SQLite files, around 9–16 s depending on host load. Includes the Hub activation lease assertion.
- `DOVUN_DISPATCH_BOUNDARY_FIXTURE=1 DOVUN_SERVER_MODE=1 DOVUN_PUBLIC_URL=http://127.0.0.1 npx vitest run src/work-dispatch-hub-boundary.test.ts` on a fresh migrated SQLite: **1/1**, about 2–7 s, real `NodeAgent` and `server/test/stub-harness-codex.mjs`. One confirmation, one `turn/start`, completed receipt, one attempt, `attempts[].finalResult`; changed hash, missing trust and stale trust revision rejected at lease.
- `npx vitest run src/work-dispatch.test.ts src/desktop-owner-proof.test.ts src/work-request-migration.test.ts`: **35/35**.
- `npx vitest run src/work-request.test.ts -t final`: **2/2** final-result tests.
- `npx tsc --noEmit`: only the pre-existing `src/agent/svg-sanitize.ts(5,36)` error, identical to the baseline.
- `npm run i18n:check`: **46 problems**, byte-identical problem list to baseline `d937ca2`; all new messages have English entries. The remaining items are pre-existing branch debt.
- `work-request.test.ts` full suite still has the two pre-existing red expectations on this branch (the read-only relay path expectation and an older app-knowledge phrase); neither is in the changed code path and the focused final-result tests pass.
- Dependency versions used: Node `22.17.1`, Prisma `6.19.3`, Vitest `3.2.7`, Express `5.2.1`, TypeScript `5.9.3`.

## Remaining / not verified

- Browser affordance for the owner trust approval/revocation and the desktop re-request path is owned by its original Worker.
- The two-Express loopback exercises the trust/confirmation/activation chain; the real NodeAgent execution is exercised in the single-Express boundary test. A combined two-Express + real-NodeAgent fixture is not yet built.
- Only the reviewed synthetic Codex protocol entry was used. Real Codex, Claude Code, ZCode, OpenCode, Grok, DSH and Kimi Code were not run.
- Activity rerun, artifacts, the full server/client suite, release preflight, install, push, merge and publish were not run.
- No real account, credential, keychain or production service was touched.
