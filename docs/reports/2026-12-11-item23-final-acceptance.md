# Item 23 final local acceptance

- Branch/worktree: `verify/dovun-item23-integrated-acceptance` at `/Users/byc/orca/workspaces/work-with-agent/dovun-item23-integrated-acceptance`.
- Continuation base: `8baaaeb598d2757dc9e9848cf2e5677157cbcf40` (clean).
- Local commits added for this acceptance round:
  - `e749838` — per-file SQLite isolation, compiled-dist exclusion, item 23 tool inventory and memory golden.
  - `3ce4e7f` — two-Express + real NodeAgent Hub lease test; opt-in real-vendor smoke.
  - `4826d39` — real-Chromium owner trust acceptance and first evidence round.
  - `c5006db` — restore legacy chat drafts without shadowing an explicit new conversation (six v7 regressions fixed).
  - `1706bbd` — run the stateful sync suites before the shared per-file-reset suite.
  - This report and the OpenSpec/stage-6 updates.
- Scope: local acceptance only. No push, merge, release, production service, real Dovun data directory or real project.

## 1. Shared SQLite pollution and full server suite

The full server suite previously shared one migrated SQLite file, so activity/dispatch files left rows that later files assumed absent. Fixed in test infrastructure only:

- `server/test/reset-suite-database.ts` runs as a Vitest setup file, deletes business rows before each test file and keeps `_prisma_migrations`.
- `server/vitest.config.ts` excludes compiled `dist/**` copies and the two-process `node:test` loopback entry.
- `server/src/agent-capabilities.test.ts`, `agent-command-contract.test.ts` and `agent-skill-loading.test.ts` include the intentional `dispatch_harness` tool at its real first position.
- `server/test/memory-access-golden.json` was re-captured only for the intentional `dispatch` tool group; no other prompt byte changed (14 lines, all dispatch catalog text).

Result:

```sh
npm test
# sync-replica first: 22/22
# work-record relay: 13/13
# remaining server suite: 204 files passed, 3 skipped; 1825 passed, 10 skipped, 0 failed
# server total: 1860 passed, 10 skipped, 0 failed
# client: 148 files; 946/946 passed
# exit 0
```

The four failures reproduced on `3a536bb` are fixed (tool/command/skill inventory and memory golden). The former cross-file failures (`app`, `commands`, `orchestration-history`, `work-activity*`) no longer appear.

## 2. Original 15 stable browser red lights

Ran the exact original red files/tests on this candidate with a separate `E2E_DATABASE_FILE=agent-studio-item23-reds.db`:

- mobile: `document-editing`, `document-workspace`, `document-large-upload`, `library-composer`, `glass-chrome`, `app`, `learning-assistant`, `knowledge-memory` → **11 failed, 29 passed**. The 11 are the same mobile reds as the stage 1 baseline.
- `webkit-chat` `composer-mobile-layout` → **4 failed, 3 passed**. Same four WebKit input-bar reds.

No new *stable* browser red light was introduced by this acceptance round. Two additional groups were found and handled:

- **Fixed in this round:** six `work-assistant-v7` failures (`chromium`, `mobile`, `webkit-chat` × the two draft/unknown-ownership cases). The first render no longer persists an empty staged draft over a legacy draft; the persisted scope marker restores the draft before the runtime arrives; the legacy composer mirror stays current; an explicit new conversation does not inherit the old draft. Re-run: 6/6 passed.
- **Pre-existing on the continuation base `8baaaeb`:** `assistant-html-blocks` lazy-load/scroll cases (20 across chromium/mobile/webkit-html) and `assistant-process` (2). A direct `8baaaeb` worktree reproduced the same mobile `连接中断`/expanded-history failures, so they are not caused by this acceptance round and are left unchanged.
- **Full-run flake/contamination:** `ai-repair` (3), `conversation-visual-unification` (2) and the mobile `global-assistant` swipe (1) failed in the 1.3-hour shared-server run but pass individually on a fresh database.

The original 15 red groups remain unchanged test/product drift outside this item's changed surface:

| Group | Count | Evidence / disposition |
| --- | --- | --- |
| Library narrow-screen “新建文档/添加” moved into “新建或导入” menu | 7 | unchanged from `e3a904b`; test still targets the desktop button |
| Glass token (`blur(15px)` vs actual 26px) | 1 | unchanged design-token drift |
| Mobile assistant return label (`返回当前页面` vs product `返回页面`) and study return | 2 | unchanged label drift; other exact-label tests still require `返回页面`, so not a safe one-sided edit |
| Mobile work-context toolbar entry | 1 | unchanged narrow-screen entry drift |
| WebKit focus/expanded composer | 4 | `data-expanded` stays false after tap; unchanged from stage 1 |

No assertion was weakened.

## 3. Two Express processes + real NodeAgent

`server/test/work-relay-loopback.test.mjs` now has a third case:

1. Hub and desktop run as two sandboxed Express processes over two fresh SQLite files.
2. Desktop registers its owner key; Hub owner approves the explicit `DesktopDispatchTrust` in the real browser-session acceptance below and in the loopback test.
3. Desktop first confirmation writes one frozen `WorkRequest` and one `awaiting_hub_lease` outbox; no command and no session exist.
4. Hub activation records `hubLeaseId/hubLeaseAt`; the real NodeAgent child runs under its own Seatbelt profile, reaches only the Hub port, leases one start and one send from the reviewed synthetic Codex entry.
5. Receipt reaches `completed`, one attempt owns the stable final result; desktop read is `SYNC_UNAVAILABLE` while the Hub is stopped; after same-port Hub restart the same `resultId` and text are returned.

```sh
env -i PATH="$PATH" HOME="$HOME" USER="$USER" TMPDIR="$TMPDIR" SHELL=/bin/zsh \
  node --test server/test/work-relay-loopback.test.mjs
# 3 tests / 8 subtests passed
```

## 4. Real browser device authorization and trust rotation

`playwright.hub-trust.config.ts` + `e2e/item23-hub-trust-browser.spec.ts` launch an isolated loopback Hub (temporary SQLite, server mode) and use a real Chromium context for the owner cookie/CSRF calls and the paired-device relay:

- pending device trust → owner list → CSRF rejected → wrong workspace rejected → approved;
- replacement key request → approved, old key automatically revoked;
- replacement revoked; no active trust remains;
- 1/1 passed in 3.2 s.

The owner UI is now in Settings → 关于 → 「桌面派发确认」 (`DesktopTrustSettings`): pending rows show 批准, active rows show 撤销, revoked rows stay visible. The same Chromium test opens the real Vite UI at `#/settings/about`, clicks 批准, replaces the key, sees the old key as 已撤销, and clicks 撤销; **2/2** tests (API contract + real UI) pass in 6.1 s. The Hub fixture now exposes only a test-only `POST /__fixture/reset-trusts` for per-case isolation.

## 5. Real vendor CLIs 6.2–6.8

`server/src/real-vendor-node-process.test.ts` is opt-in (`DOVUN_REAL_VENDORS=1`) and runs a real Dovun dispatch through a real NodeAgent child to the installed CLI. Dovun uses a temporary SQLite, loopback Express and synthetic Git project; vendor login/config stays with the normal installed CLI and is never read, printed, copied or modified by the test.

Consolidated run (`/tmp/item23-real-vendors.log`):

| OpenSpec | CLI version | Protocol | Result |
| --- | --- | --- | --- |
| 6.2 Codex | `codex-cli 0.172.0` | codex app-server | final result, marker + resultId, ~10.5 s |
| 6.3 Claude Code | `2.1.345 (Claude Code)` | claude stream-json | final result, marker + resultId, ~6.1 s |
| 6.4 ZCode | ZCode 4.2.0 (build 4.2.0.11320) | zcode app-server | final result, marker + resultId, ~19.2 s |
| 6.5 OpenCode | `opencode v2.4.1` | shared HTTP/SSE | final result with `opencode/deepseek-v4.1-flash`; isolated `OPENCODE_DB`, project-level model config, ~5.7 s |
| Native operations | Codex real app-server | configure/approval/interrupt/recovery | approval approved, cancel interrupted, recovery ok on the same thread after the executor restored; other vendors not run |
| 6.6 Grok | `grok 1.0.50` | ACP | final result, marker + resultId, ~9.0 s |
| 6.7 DSH | `0.2.2-rc.5` | ACP | final result, marker + resultId, ~7.5 s |
| 6.8 Kimi Code | `2.9.0` | ACP | final result, marker + resultId, ~7.0 s |

`7 passed, 0 skipped` after OpenCode was added to the same run. Each vendor produced a distinct 64-hex `resultId`, a native turn id and the exact `REAL_VENDOR_OK_<HARNESS>` marker. OpenCode’s isolated DB message row records `model.id=deepseek-v4.1-flash`, `providerID=opencode`, with non-zero `firstToken`/`streamed`/`completed` timestamps, proving the real shared HTTP/SSE path rather than an HTTP-only stub.

OpenCode isolation note: the service must be started with `OPENCODE_DB=$scratch/data/opencode.db`; the default service uses the real `~/.local/share/opencode` database. An initial probe without `OPENCODE_DB` was discarded before accepted evidence; the accepted run kept the real DB mtime unchanged. The model is selected by a synthetic project-level `opencode.json` (`model: opencode/deepseek-v4.1-flash`); no global config, account or credential was modified.

## 6. 6.9/6.10 and boundaries

- `openspec validate dovun-task-ai-workflow --type change --strict --no-interactive`: valid.
- `npm run build`: passed (`release:preflight` + server + client).
- `npm test`: passed (server 1860 passed/10 skipped, client 946/946).
- `npm run i18n:check`: passed.
- `npm run controls:check`: passed.
- `git diff --check`: clean.
- Migration rollback: on a fresh migrated SQLite, dropped `hub_lease_id`/`hub_lease_at` and `desktop_dispatch_trusts`, re-applied `20261211090000_dispatch_hub_lease_and_trust/migration.sql`, and confirmed both columns and the table return. No production data touched.
- Runtime boundaries: all acceptance commands set `DOVUN_SYNC_URL=''`, `DOVUN_SYNC_TOKEN=''`, `DOVUN_SERVER_MODE=0` unless the Hub case sets server mode, a temporary `DATABASE_URL`/`DOVUN_DATA_DIR` and loopback ports. Browser runs report `{"mode":"local","bound":false}`. Process isolation: `harness-isolation.test.mjs` 7/7, `harness-process-isolation.test.mjs` 1/1 and `harness-node-process.test.mjs` 1/1.
- Full `npm run e2e`: **1374 passed / 254 skipped / 49 failed** in 1.3 h on one shared server. Of the 49: 15 are the original stable reds above, 6 were the `work-assistant-v7` regressions fixed in this round, 22 are the same `assistant-html-blocks`/`assistant-process` failures reproduced on `8baaaeb`, and 6 failed only under the monolithic run and pass individually on a fresh database (`ai-repair` 3, `conversation-visual-unification` 2, mobile `global-assistant` swipe 1). The item 23 real-browser matrix was rerun after the fixes: 54/54 passed.

## 7. Codex native operations (real app-server)

`server/src/real-vendor-operations.test.ts` is opt-in (`DOVUN_REAL_OPS=1`) and uses a real Codex NodeAgent child. It:

- configures `approvalPolicy: untrusted`;
- asks Codex to run `printf REAL_VENDOR_APPROVAL_OK`, surfaces the native approval and accepts it;
- starts a long counting turn and interrupts it with the native `interrupt` command;
- kills and restarts the executor, then records the actual reconnect state.

First run with an immediate send after restart recorded `reconnected_requires_refresh` (`会话已重连，请刷新后重试`) and the same thread id. After waiting for the real executor to finish restoring its old Codex process and taking a fresh live `events` snapshot, the follow-up send completed on the **same native thread** with `RECOVERY_OK`; final run: `approval=approved`, `cancel=interrupted`, `recovery=ok`. The fence is intentional (expected epoch changed); the stale-epoch window is a transient UI freshness issue, not an auth bypass or thread identity failure. No other vendor's native approval/cancel/recovery was run in this round.

## 8. E2E 49-failure closure

The 49 failures from the monolithic 1.3-hour run were closed as follows. Each group was re-run with a separate `E2E_DATABASE_FILE` and a fresh worker.

| Group | Count | Isolated-DB result | Disposition |
| --- | --- | --- | --- |
| work-assistant-v7 draft/unknown-ownership | 6 | 6/6 passed after the chat-draft fix | fixed in `c5006db`; item23 matrix 54/54 after the fix |
| assistant-html-blocks lazy/scroll | 20 | still fail individually | pre-existing on `8baaaeb`: the same 22 tests (20 html + 2 process) were rerun in a clean `8baaaeb` worktree and produced exactly 22 failed / 3 passed; outside the item 23 changed surface |
| assistant-process failed-query history | 2 | still fail individually | same pre-existing `8baaaeb` result |
| ai-repair | 3 | 13/13 passed individually | monolithic shared-server flake |
| conversation-visual-unification | 2 | 1/1 passed individually | monolithic flake |
| mobile global-assistant swipe | 1 | passed individually | monolithic flake |
| original stage-1 reds | 15 | unchanged (11 mobile + 4 WebKit) | unrelated test/product drift; paths and reasons recorded above |

No assertion was weakened. The 22 `assistant-html-blocks`/`assistant-process` failures are genuine base-branch reds, not shared-database pollution; the six flake samples are pollution/ordering. The final full-suite state is therefore **not all green**: 37 stable reds remain (15 original + 22 base-branch). The 49-item monolithic statistic is retained only as the starting inventory, not as a final pass claim.

## 9. Still unverified

- Per-vendor native approvals, cancellation, restart/resume, native settings and the rest of the 6.2–6.8 matrix. The basic dispatch/stream/final-result matrix is now 7/7.
- Desktop trust UI is now implemented and browser-verified; rotation/replacement is verified through the same owner UI.
- Real user projects, production sync, push, merge, release and install.

## 10. Addendum (2026-12-12): item 23 recovery patch re-check

Candidate for the runs below: `85955ac`.

The Harness restart recovery patch (executor announces persisted bindings; server requests a fresh
snapshot) changed the lease path, so the 6.9 flows that cross it were re-run on this candidate.
Every run used an isolated `E2E_DATABASE_FILE`/temp SQLite; `DOVUN_SYNC_URL=''` and
`DOVUN_SERVER_MODE=0` unless the orchestration config sets its own ports.

| Command | Result |
| --- | --- |
| `playwright test e2e/harness-sessions.spec.ts --project=chromium` | 7 passed |
| `playwright test e2e/harness-entry.spec.ts e2e/harness-dispatch-authorization.spec.ts --project=chromium` | 20 passed |
| `playwright test -c playwright.orchestration.config.ts` | 15 passed |
| `playwright test e2e/harness-recovery-ui.spec.ts --project=chromium` | 1 passed |

`harness-recovery-ui` now uses the real node lease + Harness sync instead of a mocked stream and
asserts the complete final state: `unavailable` banner, explicit `重新同步`, epoch-2 snapshot,
`已连接`, then exactly one explicit new `send` with `expectedEpoch: 2` and no earlier command POST.

For the 37-item list, only the 22 message-presentation reds (`assistant-html-blocks` 20 +
`assistant-process` 2) cross this change. Re-run on the three projects they still fail with the same
pre-existing `连接中断` assertion: chromium 8 failed / 11 passed, mobile 7 failed / 10 passed,
webkit-html 7 failed / 9 passed (22 failed / 30 passed total). They remain red and are not caused by
the lease change; the original 15 stable reds keep their earlier evidence. The suite is therefore
still not all green, and no assertion was weakened.

Server-side regressions for the patch: `harness-resume` 4/4, `harness-sessions` 10/10,
`harness-session-list` 1/1, `orchestration` 7/7, `work-activity-live-artifacts` 5/5; server/client
`tsc` and `git diff --check` clean. The full `npm run e2e`/`npm run test:all` monolithic run was not
repeated this round.

## 11. Full acceptance on the 3e25ef9 candidate (2026-12-12)

Candidate `3e25ef9`; isolated `E2E_DATABASE_FILE=agent-studio-item23-r9.db`, `npm test`'s own
temporary SQLite, 65 GiB free, `activeSyncBinding/readSyncBinding` null before and after.

```sh
E2E_DATABASE_FILE=agent-studio-item23-r9.db npm run test:all   # EXIT 1, real 4936.44s
npm run build                                                  # EXIT 0, 31.17s
openspec validate dovun-task-ai-workflow --type change --strict --no-interactive  # valid
git diff --check                                               # clean
```

Phase results:

| Phase | Result |
| --- | --- |
| `npm test` server | 1829 passed / 27 skipped (205 files passed, 6 skipped) |
| `npm test` client | 946/946 (148 files) |
| `npm run e2e` | 1386 passed / 254 skipped / **43 failed** |

### 43 full-run failures, grouped

| Group | Count | Disposition |
| --- | --- | --- |
| `assistant-html-blocks` (chromium 7, mobile 6, webkit-html 7) | 20 | Baseline red, same `连接中断` / scroll assertions as `8baaaeb`; unchanged |
| `assistant-process` (chromium, mobile) | 2 | Baseline red, same failed-query history assertion |
| Original 15 (11 mobile document/library/glass/app/learning/knowledge + 4 webkit composer) | 15 | Baseline red, same paths and reasons |
| `item23-hub-trust-browser` in the main e2e config (chromium + mobile) | 4 | **Item23 wiring gap**: the spec needs its dedicated loopback Hub fixture. It now skips unless `DOVUN_HUB_TRUST_SPEC=1` (set by `playwright.hub-trust.config.ts`). Verified: dedicated config 2/2, main config 4 skipped |
| `harness-recovery-ui` mobile | 1 | **Item23 wiring gap**: fixed ids collided across projects (`startCommandId`). The spec now uses unique ids; verified chromium + mobile 2/2 |
| mobile `global-assistant` swipe | 1 | Known monolithic shared-server flake; the two tests at that entry pass isolated (2/2) |

`ai-repair` and `conversation-visual-unification` passed in this full run. After the two item23 E2E
wiring fixes the expected monolithic failure count is **37 stable reds**; the monolithic suite was
not re-run, so this is a classified result, not a claim that the suite is green. No assertion was
weakened.

### OpenCode native model settings (real, isolated)

`server/src/real-opencode-settings.test.ts` (`DOVUN_REAL_OPENCODE_SETTINGS=1`) runs against an
isolated `opencode serve` with `OPENCODE_DB` and a project-level `opencode.json`:

```json
{"projectModel":"opencode/deepseek-v4.1-flash","sessionModelBeforeExplicitSet":null,
 "messageModel":"opencode/deepseek-v4.1-flash","confirmedModel":"opencode/deepseek-v4.1-flash",
 "effort":"default","catalog":107,
 "nativeModelChange":"opencode/deepseek-v4.1-flash -> opencode/gpt-6.3-astra","permissionWrite":"rejected"}
```

OpenCode 2.4.1 does **not** put the project-level model on the session object; the effective model
appears on the native assistant message. After an explicit native `POST /api/session/:id/model`,
the session endpoint, the adapter's `readSelection` and the Dovun settings view all report the same
model, and a second native change is read back before restoring. Tool permission cannot be written
as a native setting (`OpenCode 工具权限由 Mac 项目规则决定`), so Dovun does not fake it.

### 6.2–6.8 remaining real capabilities

| Step | Verified | Still unverified / boundary |
| --- | --- | --- |
| 6.2 Codex 0.172.0 | app-server dispatch/stream/final; native approval; interrupt; restart same thread; `real-vendor-codex-ops2` PASS for steer, rerun, compact, approvePlan and fork | old/shared-session matrix, permission-policy combinations, duplicate/late/unknown events |
| 6.3 Claude 2.1.345 | stream-json dispatch/stream/final; native approval; interrupt; isolated restart; Chromium recovery to ready; `real-vendor-claude-ops2` PASS for acceptEdits, local rejection of steer/rerun/compact/approvePlan/fork and explicit missing-history failure | duplicate/late events; immediate post-restart send still hits the intentional epoch fence |
| 6.4 ZCode 4.2.0 | app-server dispatch/stream/final; cancel interrupted; restart same session; empty draft materialization; model-catalog limit rejection; occupied session rejected then released and taken over; second live stream saw the same running turn; 2-page native history with 32 unique rows; local 409 for steer/rerun/compact/approvePlan/fork | guarded configure accepted but file-write and out-of-workspace write still no approval card (trigger gap, not claimed unsupported) |
| 6.5 OpenCode 2.4.1 | shared HTTP/SSE dispatch/stream/final; project `bash=ask` approval vs `allow` completed; rules do not leak between projects; native interrupt; SSE reconnect; unknown receipt with one native acceptance, no auto resend, original reply and follow-up recovered after refresh; native model read-back; permission not native | wider project-rule matrix and concurrent sessions/projects; implicit project model is not a session-level setting in 2.4.1 |
| 6.6 Grok 1.0.50 | ACP dispatch/stream/final; cancel; restart; auto-mode native reopen on the same thread with the real page's advanced query; synthetic image rejected locally; out-of-workspace write still no approval | The earlier 409 was a probe request mismatch (bare `/commands`), and a missing controller propagation of `permissionMode` was fixed and re-verified; native approval not triggered by shell/file prompts; duplicate/late events contract-only |
| 6.7 DSH 0.2.2-rc.5 | ACP dispatch/stream/final; cancel; restart same thread; real bridge presets read/set/restore; bad model AcpError -32602; occupancy write-handle rejection and release; bridge cleanup; no-bridge fallback turn; accepted-then-disconnect `待核实` and resume | ACP exposes no plan mode (explicit limitation); duplicate/late events contract-only |
| 6.8 Kimi 2.9.0 | ACP capability gate; native approval; cancel; restart same thread; capabilities show loadSession/image/fork; synthetic image prompt end_turn; fork child differs and parent usable; occupancy rejected and released after holder exit; disconnect `待核实` and resume | duplicate/late events contract-only |

Environment-blocked evidence: Grok image input is rejected by the adapter before send (native
capability not probed); DSH plan mode is absent over ACP (`collaborationMode/list` empty); OpenCode
tool permission is project-owned and rejected as a native setting. No vendor basic/recovery pass is
treated as the whole matrix; 6.2–6.8 stay unchecked.

## 12. Addendum (2026-12-12): OpenCode concurrency and remaining matrix

On `5432e47`, an isolated OpenCode 2.4.1 service ran two projects concurrently: the ask project
surfaced/approved a native permission and completed, while only the allow project's prompt response
was dropped, leaving an `unknown` receipt; the allow prompt was accepted once, a client refresh
showed the original reply and no prompt was resent. A proxied late replay of a real terminal event
left `REPLAY_OK`, the same message count, and one accepted command. An old native session created
before any Dovun row was listed by the project catalog, attached by `native/open` on the same thread
with its history exactly once, and completed one explicit new send.

This closes the OpenCode concurrency/old-thread gap; the remaining 6.2–6.10 matrix and the 37-red
impact are itemised in `docs/reports/2026-12-11-item23-targeted-native.md` (Round 14). Stable reds
remain unchanged and not caused by this work; no full rerun was done.

## 13. Addendum (2026-12-12): default-page discovery correction, Codex old/shared session, affected E2E

Two isolated probes closed gaps on this candidate. The round-14 claim that `native/index` returned
no thread was a probe misread: `indexNativeHarnessThreads()` upserts local rows and its HTTP response
only carries `nextCursor`; the page reads rows back from `GET /harness-sessions`. With a new
OpenCode 2.4.1 session created before any Dovun row, `native/index` paginated over 2 pages, the
default list showed the row (ready, native, bound to the project) before `native/open`, history read
the old reply once, `native/open` returned the same row/thread, and one explicit send completed.

For Codex 0.172.0 the host shared app-server socket created and completed a synthetic old thread
before Dovun knew it. `native/index` + the default list found it, `native/open` attached the same
thread, history read once, and one explicit send completed `CODEX_NEW_OK`. Two independent Dovun
event views on a slow turn reported the same native turn id and final `CODEX_SHARE_OK`, the host turn
list had one matching turn and the view one user echo, so the prompt was not dispatched twice.
Grok 1.0.50 now declares `default/acceptEdits/auto/dontAsk/bypassPermissions/plan` modes but no new
approval trigger was reproduced; the Grok/ZCode approval gaps remain trigger gaps.

The affected 6.9 E2E set for the Grok propagation fix is green on this candidate: harness-sessions
7/7, harness-entry + dispatch-authorization 20/20, orchestration 15/15, harness-recovery-ui 1/1 and
the dedicated Hub trust 2/2. Focused unit tests `harness-opencode` 11/11, `harness-session-list` 1/1,
`harness-sessions` 10/10, `harness-resume` 4/4, `harness-grok` 6/6; server `tsc` and
`git diff --check` clean. No product code changed this round, so no build was run.

## 14. Frozen-candidate full acceptance (2026-12-12, candidate 6437391)

Candidate `6437391`; `5432e47` is the last product change. Clean worktree; 64 GiB free before /
59 GiB after; `activeSyncBinding/readSyncBinding` null before and after. One isolated run:

```sh
E2E_DATABASE_FILE=agent-studio-item23-final-20261212-091158.db \
DOVUN_SYNC_URL='' DOVUN_SYNC_TOKEN='' DOVUN_SERVER_MODE=0 \
npm run test:all      # EXIT 1, 5100 s (~85 min)
```

| Phase | Result |
| --- | --- |
| server unit | 1829 passed / 41 skipped (205 files passed / 15 skipped) |
| client unit | 946 passed (148 files) |
| E2E | 1385 passed / 258 skipped / **40 failed** (1.3 h) |

The 40 failures compared with the recorded 37:

- 22 message-presentation reds (`assistant-html-blocks` 20 + `assistant-process` 2): unchanged.
- 15 original stable reds (11 mobile + 4 webkit composer): unchanged.
- 3 outside the 37: mobile `global-assistant` inbox swipe reproduces isolated (2/2) and in the whole
  spec, so it is an independent environment/baseline red, not a fixture flake; mobile
  `task-parent-navigation` long-title and webkit-chat `harness-sessions` Kimi history both pass
  isolated 2/2 and are shared-server/order flakes. `ai-repair` and
  `conversation-visual-unification` passed this run.

Other entries on the same candidate: `npm run build` exit 0 (31.13 s), OpenSpec strict valid,
`i18n:check` passed, `controls:check` passed (regenerated design evidence reverted), `git diff
--check` clean; dedicated Hub trust 2/2 (6.1 s). The skip count increased from 27 to 41 because the
new opt-in real probes count as skipped without their env flags; no previously-running test became
skipped. No assertion was weakened; the suite remains not all green and the 37 baseline reds are
independent of item 23.
