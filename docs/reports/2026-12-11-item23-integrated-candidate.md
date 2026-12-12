# Item 23 integrated candidate

- Task: Orca 工作项 23，接本机 Dovun 最终组合候选。后续本机验收结果见 [`2026-12-11-item23-final-acceptance.md`](2026-12-11-item23-final-acceptance.md)。
- Start: `verify/dovun-item23-owner-acceptance@3a536bb` copied to local branch `verify/dovun-item23-integrated-acceptance`.
- Scope: local implementation, combination and acceptance only. No merge to a daily branch, no push, no release, no production service, no real user credential or project.
- Base OpenSpec: `openspec/changes/dovun-task-ai-workflow/` (owner-confirmed change).
- Baseline reference: `ByeByeC/dovun-stage1-baseline-close@55114d8`, `openspec/changes/dovun-task-ai-workflow/stage1-baseline-acceptance-2026-12-11.md` and its read-only worktree `test-results/stage1-baseline/`. The older trees were read only.

## Selected slices

| Slice | Source tip | What was taken | Notes |
| --- | --- | --- | --- |
| Cancellation and controlled SVG artifacts | `verify/work-activity-acceptance-23@c3e6d59` (ctx_9275bc1694d7) | `work-activity-artifacts.ts`, `work-activity-live-artifacts.ts`, `work-activity-cancellation.ts`, `readHarnessActivitySvg`, `requestHarnessSnapshot`, `harnessLiveTurnStatus`, fresh-snapshot artifact read, cancel/artifact owner routes and their three test files | Ported onto the newer owner/review/plan routes instead of replacing them. The activity plan/first-send/rework/completion routes from the base were kept. |
| Hub owner trust, activation lease and final results | `verify/dovun-bound-dispatch-owner-proof@74de172` (ctx_6025414a3a26) | `desktop-owner-proof.ts`, `desktop-dispatch-trust.ts`, `work-record-authority.ts`, Hub/authority/work-record routes, `DesktopDispatchTrust` + `hub_lease_id/hub_lease_at`, signed desktop proof at first confirmation, Hub lease release, lease-time trust/plan/target fence, read-only work-record relay | The base already contained the same immutable final-result table and attempt evidence (`3ddea96`), so the duplicate final-result implementation was not imported. `work-dispatch.ts`, `work-requests.ts`, `harness-sessions.ts`, `sync-replica.ts`, `security.ts` and `workspace-relay.ts` were adapted rather than replaced. |
| Navigation restore and old deep links | already present in base (`a90118c`, `5fadd43`, `d077142`, `9886e05`, `0ac7c69`) | none added | Re-verified through the item 23 browser suite: exact chat source, previous conversation draft, task/plan return, receipt session and legacy activity history. |
| Browser and native process isolation entry | `ByeByeC/dovun-harness-process-isolation@208557d`, `ByeByeC/dovun-stage6-browser-acceptance@e3a904b` | `run-harness-isolated.mjs`, `harness-isolated-network.mjs`, `harness-node-process*`, `harness-process-boundary/transport`, `harness-isolation.test.mjs`, `run-orchestration-isolated.mjs`, `orchestration-cleanup-isolation.test.mjs`, `run-harness-chromium-preflight.mjs`, `playwright.stage6-browser.config.ts`, stage 6 evidence docs | Additive entries only. No production or user-account path was opened. |

## Behaviour reconciled at the seams

- **Owner / workspace:** Hub confirmation rechecks the authenticated workspace, plan owner, frozen source message, target pairing/path and explicit desktop trust inside the claim transaction. A sync bearer or a pending trust cannot authorize. A revoked/replaced trust is rejected at lease time and clears the desktop re-request marker.
- **Lease:** a Hub row is stored as `awaiting_hub_lease`; `runHubDispatchLeaseOnce`/`activateHubDispatch` records one lease and only then allows the normal dispatch worker. The NodeAgent lease path re-filters direct commands by plan, trust, pairing and target, so a revoked trust cannot be leased. A server-mode row without a lease fails with `DISPATCH_LEASE_REQUIRED` and never falls back to a local send.
- **Final result:** the existing immutable `work_attempt_final_results` table and stable result id remain the only acceptance basis. A completed turn without a frozen final message is still "结果待核实"; no new final-result table or duplicate identity was introduced.
- **Controlled artifacts:** only the exact final message/turn/result can expose an SVG from a fresh authenticated node snapshot. Path traversal, alias, changed bytes, revoked root, offline node, cross-turn and oversize cases are rejected.
- **Cancellation:** only a live `inProgress` turn from the same session/epoch/turn can queue the original interrupt command; persisted `running` alone is not enough. `cancelled` is not claimed without a proven interrupt owner.
- **Read-only work records:** bound desktops may read work requests/activities through the owner relay with `no-store`; writes stay local-only. Work-record scoped reads do not bootstrap a workspace.

## Commands and results in this worktree

Fresh isolated SQLite and migrated schema for each file; per-file databases avoid cross-file activity residue.

```sh
# Cancellation / artifacts / review / activity / core evidence (fresh DB each file)
(cd server && ../node_modules/.bin/vitest run src/work-activity-cancellation.test.ts)      # 14/14
(cd server && ../node_modules/.bin/vitest run src/work-activity-artifacts.test.ts)        # 11/11
(cd server && ../node_modules/.bin/vitest run src/work-activity-live-artifacts.test.ts)   # 5/5
(cd server && ../node_modules/.bin/vitest run src/work-activity-core-evidence.test.ts)    # 9/9
(cd server && ../node_modules/.bin/vitest run src/work-activity-review.test.ts)           # 28/28
(cd server && ../node_modules/.bin/vitest run src/work-activity.test.ts)                  # 8/8

# Hub trust / lease / owner proof / relay
DOVUN_DISPATCH_BOUNDARY_FIXTURE=1 DOVUN_SERVER_MODE=1 DOVUN_PUBLIC_URL=http://127.0.0.1 \
  (cd server && ../node_modules/.bin/vitest run src/work-dispatch-hub-boundary.test.ts)    # 1/1, real NodeAgent + stub Codex
(cd server && ../node_modules/.bin/vitest run src/desktop-owner-proof.test.ts)             # 2/2
(cd server && ../node_modules/.bin/vitest run src/work-record-relay.test.ts)               # 13/13
(cd server && ../node_modules/.bin/vitest run src/work-dispatch.test.ts)                   # 32/32
(cd server && ../node_modules/.bin/vitest run src/work-request.test.ts)                    # 35/35
(cd server && ../node_modules/.bin/vitest run src/work-request-migration.test.ts)          # 4/4
(cd server && ../node_modules/.bin/vitest run src/final-result-node-process.test.ts)       # 8/8, real NodeAgent child for 7 adapters
(cd server && ../node_modules/.bin/vitest run src/harness-sessions.test.ts)                # 10/10

# Two real Express processes over two fresh SQLite files
env -i PATH="$PATH" HOME="$HOME" USER="$USER" TMPDIR="$TMPDIR" SHELL=/bin/zsh \
  node --test server/test/work-relay-loopback.test.mjs                                     # 7/7

# Isolated browser acceptance (disposable HOME/XDG, loopback-only, deny proxy, native browser sandbox)
node_modules/.bin/playwright test -c playwright.item23-real.config.ts --project=chromium
  # 18/18, 1.9 min
node_modules/.bin/playwright test -c playwright.item23-real.config.ts --project=mobile --project=webkit-chat
  # 36/36, 3.8 min

# Native process isolation entries
node --test e2e/harness-isolation.test.mjs            # 7/7
node --test e2e/harness-process-isolation.test.mjs    # 1/1, Seatbelt denies unapproved TCP/UDP/Unix and unpatched Node
node --test e2e/harness-node-process.test.mjs         # 1/1, real NodeAgent child over the isolated transport
```

The browser run covers: browser owner device authorization, Hub/desktop owner actions, one real NodeAgent execution and receipt, Proposal/review/completion preview, first send / continuation / rework, chat and list dispatch continuation, old deep links and back-restore, cancelled/unknown navigation, and the exact original conversation draft.

## Known red lights and changes to local verification

- `work-record-relay.test.ts` was extended with per-case cleanup of non-seed work records and conversation history; without it, earlier cases changed list pagination and made pairing require an import proof. Product assertions were not relaxed.
- The same test now expects the bind-time owner-trust request (`/api/v1/sync/relay/api/v1/work-dispatch-authority/desktop-trust`) in the fetch sequence, which is the new explicit-trust contract.
- The two policy assertions in `work-dispatch.test.ts` / `work-request.test.ts` were updated to the merged contract: lease/workspace failures surface their domain code, and bound work records are read-only rather than invisible.
- No product red light remained in the focused and browser runs above.

## Still unverified and why

- Real vendor CLIs 6.2–6.8 (Codex, Claude Code, ZCode, OpenCode, Grok, DSH, Kimi Code) were not run. Only the reviewed synthetic Codex protocol, plus the real NodeAgent child transport, were exercised. Kimi remains blocked on `session/new` authentication, and user credentials/accounts must not be read or changed by this task.
- A combined two-Express + real NodeAgent fixture was not built. The two-process loopback verifies trust/confirmation/activation/replay; the single-Express Hub boundary test verifies the real NodeAgent execution.
- Browser trust approval and device rotation UI is owned by the original worker; this candidate verifies the server/relay contract and rejects pending/revoked/replaced keys.
- Real projects, real vendor accounts, real OAuth/device pairing, production sync and release preflight were not touched. The candidate stays on isolated loopback, disposable HOME/XDG and `bound:false`.
- Full regression, build and OpenSpec validation results are recorded below after they completed in this worktree.

## Full local verification

- `npm run test -w client`: **946/946 passed** (148 files).
- Server full suite on one shared SQLite (`npx vitest run`): **1846 passed, 15 failed, 2 skipped (1863)** in 208 files. Baseline `3a536bb` on the same runner: **1730 passed, 64 failed, 23 skipped (1817)**. Files that failed in the candidate full run all pass on a fresh per-file database, except the four pre-existing failures below that also fail on `3a536bb`.
- Pre-existing failures identical on `3a536bb`: `agent-capabilities` (builtin tool inventory), `agent-command-contract` (builtin command inventory), `agent-skill-loading` (zero-skill tool list), `memory-access/equivalence` (golden byte comparison). These are not caused by this combination.
- Remaining candidate full-run failures are single-database ordering contamination: `app.test`, `application/commands.test`, `orchestration-history`, `work-activity-contract`, `work-activity`. Each file passes with a fresh migrated SQLite (10/10, 16/16, 3/3, 4/4, 8/8 respectively). The repository's full suite shares one database; the new activity/cancellation tests add records that later files assume absent. The baseline full run has the same class of failures (and more).
- `npm run build`: passed (`release:preflight` + server + client).
- `npm run i18n:check`: passed (1463 server messages translated, 16 namespaces, 487 source files clean).
- `npm run controls:check`: passed.
- `openspec validate dovun-task-ai-workflow --type change --strict --no-interactive`: `Change 'dovun-task-ai-workflow' is valid`.
- `git diff --check`: clean.

## Real Harness 6.2–6.8: safe list and missing matrix

Safe to accept at the contract/NodeAgent level: all seven adapters passed the real NodeAgent child final-result test (`final-result-node-process.test.ts` 8/8) and the synthetic protocol suites named in `stage6-harness-evidence.md`.

Not safe to claim as real-vendor acceptance:
- Codex: real app-server/shared-socket matrix, steer/rerun/compact/approvePlan/fork and real native approvals are missing.
- Claude Code: real CLI stream-json, restart resume, missing-transcript refusal and permission modes are missing.
- ZCode: real stock app-server, occupancy release, live attach and pagination are missing (the fresh ZCode node test is synthetic).
- OpenCode: real shared service, running SSE reattach and project rules are missing.
- Grok: real ACP login, mode-switch restart, approvals and image-unsupported feedback are missing.
- DSH: real macOS with/without bridge, write lock and error classification are missing.
- Kimi Code: real `session/new` remains blocked on authentication; user credentials were not read or changed.

All vendor runs must stay in a disposable HOME/XDG, isolated project and isolated loopback; the current negative isolation evidence is `harness-isolation.test.mjs` 7/7, `harness-process-isolation.test.mjs` 1/1 (Seatbelt denies unapproved TCP/UDP/Unix, unpatched Node and out-of-run config) and the item 23 browser config that refuses `DOVUN_SYNC_URL/TOKEN` and denies non-loopback egress.
