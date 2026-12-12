# Item 23 targeted native steps: OpenCode 6.5, Claude Code 6.3, Grok cancel and ZGDK restarts

- Base: `8c94f52` in `/Users/byc/orca/workspaces/work-with-agent/dovun-item23-integrated-acceptance`.
- Scope: only the remaining OpenCode and Claude Code native steps. The seven basic real dispatches, item23 54-test matrix, trust UI 2/2 and the 37 E2E reds were not rerun.
- Isolation: temporary SQLite/data/HOME, loopback only, `DOVUN_SYNC_URL=''`, `DOVUN_SYNC_TOKEN=''`, `DOVUN_SERVER_MODE=0`; OpenCode uses `OPENCODE_DB` and a project-level `opencode.json`. No real Dovun workspace or vendor credential is read, printed, copied or changed.

## OpenCode v2.4.1

Command:

```sh
DOVUN_REAL_TARGETED=1 DATABASE_URL=file:<tmp>/test.db DOVUN_DATA_DIR=<tmp> \
  npx vitest run src/real-vendor-targeted.test.ts -t 'real OpenCode'
```

Setup: isolated `opencode serve --hostname 127.0.0.1 --port 4789 --print-logs` with `OPENCODE_DB=<tmp>/data/opencode.db`, a loopback TCP proxy on 4790, and project config `model: opencode/deepseek-v4.1-flash`, `permission.bash: ask`. The real service message row records `model.id=deepseek-v4.1-flash`, `providerID=opencode`.

| Capability | Result | Evidence |
| --- | --- | --- |
| Project-level permission | **PASS** | `bash: ask` produced a native permission request for `printf OPENCODE_APPROVAL_OK`; accepted; `permission=approved` |
| Native cancel | **PASS** | long count turn reached `inProgress`; `interrupt` accepted; turn `interrupted` |
| Live SSE disconnect / reconnect | **PASS after fix** | all proxied sockets dropped during `inProgress`; adapter reopened the subscription with bounded backoff (proxy connections 6 → 8), adopted the same running native turn, and the turn completed on the same `threadId`; no second prompt/command and no duplicate result |

Fix: unexpected SSE loss now reconnects the subscription with bounded backoff while keeping the accepted native session; `adoptForeignTurn()` reattaches the running turn. `close()`/user cancel still set `closing` and stop reconnect immediately. Final probe: `sseReconnect=recovered`, `liveTurn=completed`, `proxyConnections=8`.

## Claude Code 2.1.345

Command:

```sh
DOVUN_REAL_TARGETED=1 DATABASE_URL=file:<tmp>/test.db DOVUN_DATA_DIR=<tmp> \
  npx vitest run src/real-vendor-targeted.test.ts -t 'real Claude'
```

The real stream-json CLI ran in a synthetic project with the normal installed login.

| Capability | Result | Evidence |
| --- | --- | --- |
| Native approval | **PASS** | prompt to create `claude-approval.txt` surfaced a native approval; accepted; turn completed |
| Native cancel | **PASS** | long count turn `inProgress` → `interrupt` accepted → `interrupted` |
| Executor restart / same native session | **PASS** (isolated run) | after restart and a fresh live snapshot, the same native thread completed `CLAUDE_RECOVERY_OK`; total run ~55 s |
| Restart timing | **GAP / transient** | in a combined run immediately after the OpenCode case, the fresh epoch was not available within 120 s and the send safely returned `会话已重连，请刷新后重试`; this is the intentional stale-epoch fence, not an auth or thread-identity failure |

## Claude recovery UI

`e2e/harness-recovery-ui.spec.ts` (main Playwright config, Chromium, real browser) seeds a ready Claude session, serves a stream snapshot followed by `unavailable`, and verifies:
- `会话正在恢复，已提交的消息不会自动重发。` and `本机会话已断开` are shown with an explicit `重新同步` button;
- the original session content stays visible;
- clicking the button opens a new stream request (events call count increases);
- no `POST /harness-sessions/:id/commands` occurs.

Result: 1/1 in 5.1 s.

## ZCode, Grok, DSH and Kimi (real CLIs)

Command template:

```sh
DOVUN_REAL_ZGDK=1 DATABASE_URL=file:<tmp>/test.db DOVUN_DATA_DIR=<tmp>   npx vitest run src/real-vendor-zgdk.test.ts -t 'real <Vendor>'
```

Each probe creates one synthetic project and one real NodeAgent, asks for a file write (ZCode: guarded shell `printf`), attempts native approval, interrupts a long count turn, kills/restarts the executor with the same data dir and waits up to 120 s for a fresh epoch before one follow-up send.

| Adapter | Approval | Cancel | Restart / same session | Evidence |
| --- | --- | --- | --- | --- |
| ZCode 4.2.0 stock app-server | not surfaced after guarded mode + shell `printf` | **interrupted** | **PASS** — same `sess_…` thread completed after restart | approval needs a native permission-mode/tool trigger not found by this prompt; no approval event in the snapshot |
| Grok 1.0.50 ACP | not surfaced | `inProgress` after 30 s, not a terminal `interrupted` | not resumed within 120 s; `reconnected_requires_refresh` | cancel request was accepted but the turn stayed inProgress |
| DSH 0.2.2-rc.5 ACP | not surfaced | **interrupted** | not resumed within 120 s; `reconnected_requires_refresh` | — |
| Kimi Code 2.9.0 ACP | **approved** (file write) | **interrupted** | not resumed within 120 s; `reconnected_requires_refresh` | — |

`not surfaced` means the synthetic prompt completed without a native approval card; it is not a claim that the adapter lacks approval. Grok's cancel did not reach a terminal state in the 30 s window. The restart results are the same safe-epoch fence seen with Claude unless a longer restore path is available.

## Regression and boundaries

- `npx vitest run src/harness-sessions.test.ts`: 10/10.
- `npx vitest run src/node-agent/harness-opencode.test.ts`: 11/11.
- `npx vitest run src/node-agent/harness-claude-library.test.ts`: 5/5.
- `tsc --noEmit -p server/tsconfig.json`: clean.
- `e2e/harness-recovery-ui.spec.ts --project=chromium`: 1/1.
- `real-vendor-zgdk.test.ts` opt-in: ZCode, Grok, DSH and Kimi each ran once; no focused unit regression changed by this test-only slice.
- `git diff --check`: clean.
- No full `npm test` or E2E rerun in this scoped round; the 37 stable reds remain as recorded, not reclassified.
- No push, merge, release, production service, real project or global account/config change.

## Round 6: Grok cancel and the Grok/DSH/Kimi restart boundary (`3545019` → this commit)

### What changed

`server/src/real-vendor-zgdk.test.ts` now exposes approval, cancel and restart as independent
opt-in tests (`real <Vendor> native approval|cancel|restart after completed turn`). Each restart
test completes and persists a plain turn in the same native session first, then kills and
restarts the executor. A restart is only treated as recovered when the server snapshot reports a
**new epoch**; until then the probe records evidence and sends nothing, so the epoch fence is
never bypassed. Per-command receipts are polled past the transient `queued`/`dispatched` states.

Installed CLIs: `grok 1.0.50` (volta shim; the native store is `~/.grok/bin/grok-1.0.106`),
`dsh 0.2.2-rc.5`, `kimi 2.9.0`. ZCode was not rerun this round.

### Grok native cancel: PASS after a minimal adapter fix

Raw ACP probe (`real Grok native ACP cancel terminal state`, no Dovun): after a confirmed
running prompt, `session/cancel` **as a notification** yields `stopReason=cancelled`
(`cancellationCategory=MidTurnAbort`) in 23 ms. Sending the same cancel with a JSON-RPC `id`
does not terminate the prompt (30 s timeout), because ACP defines `session/cancel` as a
notification and Grok's app-server ignores the id-bearing request form.

`server/src/node-agent/harness-grok.ts` now writes `session/cancel` through a notification helper
instead of the request helper. Real probe:

```sh
DOVUN_REAL_ZGDK=1 DATABASE_URL=file:<tmp>/test.db DOVUN_DATA_DIR=<tmp> \
  npx vitest run src/real-vendor-zgdk.test.ts -t 'real Grok native cancel'
```

```json
{"sendReceipt":"accepted","sawInProgress":true,"interruptReceipt":"accepted","cancel":"interrupted","turn":"interrupted","threadId":"01a266d3-…"}
```

The same turn that was observed `inProgress` becomes `interrupted` on the same native thread. The
probe fails if either receipt is not `accepted` or the turn does not reach a terminal status.

Two defensive changes came with it: a Grok child `exit` now rejects pending calls (a dead CLI no
longer waits for the 90 s response timeout), and `close()` bounds its wait for the child `close`
event so a launcher that handed stdio to a surviving child cannot wedge the executor. Neither
change fabricates a turn state; they were not sufficient to fix the restart boundary below.

### Grok/DSH/Kimi restart after a completed turn: BLOCKED at the native handshake in the restarted executor

```sh
DOVUN_REAL_ZGDK=1 DATABASE_URL=file:<tmp>/test.db DOVUN_DATA_DIR=<tmp> \
  npx vitest run src/real-vendor-zgdk.test.ts -t 'real <Vendor> restart after completed turn'
```

| Vendor | Baseline completed turn | Restart restore | Native restart standalone |
| --- | --- | --- | --- |
| Grok 1.0.50 | PASS (`RESTART_BASELINE_OK`, thread `01a266…`) | **not ready in 60 s** — no new epoch, no error, `binding.epoch` stays 1; restore stalls after spawning the CLI | PASS — same CLI resumes in ~150 ms |
| DSH 0.2.2-rc.5 | PASS (thread `95a5…`) | **not ready in 60 s** — restore stalls after the ACP process is spawned, before `initialize` returns | PASS — native `thread/resume` in ~1.1 s, including after an abrupt child exit |
| Kimi Code 2.9.0 | PASS (thread `session_6d64…`) | **not ready in 60 s** — restore stalls at the native resume call | Native resume was not separately timed; the same launcher/stdio boundary is assumed, not claimed |

Attribution from the executor log (file-backed stderr, so no pipe backpressure):

- The restarted executor keeps polling: `lastSeenAt` advances every ~4 s during the stall, so this
  is **not** a dead executor or a blocked event loop.
- DSH reaches `dsh bridge ready` → `dsh acp spawned <pid>` and never logs `dsh initialized`.
  Grok spawns the CLI (pid recorded) and never receives the initialize response. Kimi reaches the
  same resume call without a response.
- The native Grok log (`~/.grok/logs/unified.jsonl`) shows the launched process authenticating and
  reaching `agent initialized`, so the CLI starts; its protocol reply never reaches the adapter.
- The same native operations complete in a plain Node parent: Grok agent initialize ~150 ms,
  DSH `thread/resume` ~1.1 s. So the native session state and native resume capability are fine;
  the failure is in the restarted executor's native launch/stdio handshake.
- No probe `send` was issued, no epoch was incremented, and no turn state was asserted. The
  session stayed `status=ready` with the old epoch, so the UI fence remains the safe behavior.

Next verifiable conditions (not done here): capture `lsof` fd targets for the launcher and the
native child in the restarted executor; or start the native CLI warm before `restore()`; then
re-run the same test and require `recoveredEpoch > baselineEpoch`, the same `threadId`, the
baseline message exactly once, and a new `NATIVE_RECOVERY_OK` turn.

### Isolation and cleanup

Temporary SQLite/data dirs, synthetic projects (`/tmp/dovun-real-zgdk-*`, `/tmp/grok-acp-*`,
`/tmp/grok-restart-*`), synthetic Grok session directories created by this run, and every spawned
executor/native process were removed. Existing `~/.grok`, `~/.dsh`, `~/.kimi-code`,
`~/.zcode` config, credentials and user sessions were read only as the normal CLI login and were
not modified. `activeSyncBinding()` and `readSyncBinding()` were both `null` before and after.

### Regression

- `npx vitest run src/node-agent/harness-grok.test.ts`: 6/6.
- `npx vitest run src/node-agent/harness-grok-library.test.ts`: 4/4.
- `npx vitest run src/harness-sessions.test.ts`: 10/10.
- `tsc --noEmit -p server/tsconfig.json`: clean.
- `git diff --check`: clean.

The seven basic real dispatches and the 37 stable E2E reds were not rerun.

## Round 7: restart recovery root cause and fix (Grok/DSH/Kimi completed turns)

### Three-way comparison (DSH, then confirmed for Grok/Kimi)

| Observation | First start (baseline) | Restarted executor | Minimal native process |
| --- | --- | --- | --- |
| Process tree | executor 36287 → `DeepSeek Harness … dsh-desktop-host` 36318 (ACP host) | executor 36391 with **no child for 45 s** | same launcher under a plain Node parent → ACP host and `initialize` reply |
| fd 0/1/2 | `unix` socketpairs (Node `stdio: 'pipe'`) | executor fd types stayed `unix=3,PIPE=4,REG=4,…` with no peer ends added | same socketpair shape |
| Lease response | `harness`/`harnesses` with the session, `snapshotRequested` at creation | **no `harness`/`harnesses` entry** although `caps=true, accepts=true, nodeId=true` on every poll | n/a |
| Native protocol | `initialize` answered, `session/resume` ~1.1 s | `thread/resume` was **never called**; `openDshAcp` never ran | resumes the same native session |

The first actual difference is the **server lease selection**, before any native spawn: the session is
`library: true`, and `leaseHarnessLibrary` only selects it when it has queued commands, is creating,
has queued input, or is in the server's `refresh` set. After an executor restart none of those hold and
`refresh` is empty, so the restarted executor is never given the assignment. It therefore never spawns
the CLI and never reaches `resume`. This also explains the earlier misleading "native handshake stall":
the spawns seen in those runs came from the rare polls where the session happened to be selected.

- Not a CLI refusal: the native CLI answers `initialize`/`session/resume` in a plain process.
- Not a native resume gap: DSH resumes the same thread in ~1.1 s, Grok in ~150 ms.
- Not ready/epoch propagation: no snapshot was ever requested, so no epoch could advance.
- The `refresh` set is exactly what a client SSE reconnect with a mismatching cursor already triggers;
  a stale-cursor `/events` request made the same session restore in 7 ms in a control run.

### Minimal fix

- `NodeAgent` reads its persisted controller bindings (`<dataDir>/harness/*/session.json`) once at
  startup (at most four) and sends their `sessionId`s in `X-Dovun-Harness-Resume` on its first three leases.
- `POST /api/v1/node/lease` passes those ids to `markHarnessResume`, which marks only sessions whose
  `nodeId` and `activeNodeId` are this authenticated node and that are not archived, for a fresh
  snapshot (`refresh`). No command is dispatched and the epoch fence is untouched.

### Real results after the fix (no client refresh in the probe)

| Vendor | Epoch | Same native thread | Recovery turn | Baseline message | Time |
| --- | --- | --- | --- | --- | --- |
| DSH 0.2.2-rc.5 | 1 → 2 | `0ad89879…` | `accepted`, `NATIVE_RECOVERY_OK` | exactly once | 1.16 s |
| Grok 1.0.50 | 1 → 2 | `01a266ee…` | `accepted`, `NATIVE_RECOVERY_OK` | exactly once | 0.68 s |
| Kimi Code 2.9.0 | 1 → 2 | `session_a374…` | `accepted`, `NATIVE_RECOVERY_OK` | exactly once | 0.64 s |
| Grok, restart after an interrupted running turn | 1 → 2 | `01a266ef…` | `accepted`, `NATIVE_RECOVERY_OK` | exactly once | 0.67 s, final turn `completed` |

Commands:

```sh
DOVUN_REAL_ZGDK=1 DATABASE_URL=file:<tmp>/test.db DOVUN_DATA_DIR=<tmp> \
  npx vitest run src/real-vendor-zgdk.test.ts -t 'real <Vendor> restart after completed turn'
DOVUN_REAL_ZGDK=1 … -t 'real Grok restart after interrupted turn'
```

The probe still refuses to send until a snapshot carries an epoch above the baseline, and asserts the
same `threadId`, the baseline text exactly once, and the new turn's final text.

### Regression

- `npx vitest run src/harness-resume.test.ts`: 1/1 (idle binding not leased; own binding leased with
  `snapshotRequested` and no commands; another computer cannot claim it).
- `npx vitest run src/harness-sessions.test.ts`: 10/10 (existing executor-restart test).
- `npx vitest run src/harness-session-list.test.ts`: 1/1.
- `tsc --noEmit -p server/tsconfig.json`: clean.
- `git diff --check`: clean.

### Isolation

Temporary SQLite/data dirs and synthetic projects only; the bindings used by the probe are the ones
the controller wrote under that temp data dir. `activeSyncBinding()` and `readSyncBinding()` were
`null` before and after. No real workspace, login, global config or credential was read or changed;
spawned executors/native processes and temporary files were cleaned up.

## Round 8: multi-session resume coverage and the affected 6.9 flows

Candidate: `85955ac` (this round's code, tests and evidence).

### Why the round-7 patch needed this

Round 7 found that a restarted executor was never leased its library session and added
`X-Dovun-Harness-Resume`. Two gaps remained: the executor read only the first four binding
directories (invalid/archived/foreign entries could fill them) and sent them only during the first
three leases; and the server stored the request in `refresh`, which a quick client
subscribe/unsubscribe deletes. This round fixes both and proves the capacity path.

### Executor batching

`persistedSessionIds()` now skips unreadable/torn entries instead of counting them, deduplicates,
and caps at four pages of 12. `resumeLeaseIds(ids, lease)` sends one 12-id page per lease (the
server's library lease capacity), repeats the pages three times (up to 12 leases) so a lease filled
by normal commands cannot starve a restored session, then stops. The server keeps the marks until it
receives a snapshot, so ids are not permanently missed even after the announcement window.

### Server marks

`resumeNeeded` is separate from `refresh`: a client subscribe/unsubscribe clears only `refresh`, so
the executor's resume request survives. `dispatchHarness` reports `snapshotRequested` for either
mark; the library lease selection includes both; a snapshot upload clears both. Ownership,
archived filtering and the epoch fence are unchanged, and no command is dispatched.

### Tests

`server/src/harness-resume.test.ts` (4/4):

- five live bindings plus archived/foreign/missing ids: all five are leased with
  `snapshotRequested` and zero commands; the other ids are ignored;
- a quick subscribe/unsubscribe before the next lease does not clear the resume mark;
- 12 sessions with queued commands fill the first library lease and the resumed session is absent;
  after those commands are accepted the next lease returns the resumed session with
  `snapshotRequested` and no commands;
- seven valid bindings ordered after empty/torn/directory entries are all read, and the 12-id pages
  cover 7, 13 and 25-id sets within the bounded window with no duplicates.

Real re-check (one representative vendor, DSH 0.2.2-rc.5): restart after a completed turn restored
automatically with epoch 1→2, the same thread, one baseline message, `NATIVE_RECOVERY_OK` and a
1.17 s restore.

### Affected 6.9 Harness / orchestration E2E

```sh
E2E_DATABASE_FILE=<unique>.db npx playwright test e2e/harness-sessions.spec.ts --project=chromium
E2E_DATABASE_FILE=<unique>.db npx playwright test e2e/harness-entry.spec.ts e2e/harness-dispatch-authorization.spec.ts --project=chromium
npx playwright test -c playwright.orchestration.config.ts
E2E_DATABASE_FILE=<unique>.db npx playwright test e2e/harness-recovery-ui.spec.ts --project=chromium
```

| Run | Result |
| --- | --- |
| `harness-sessions` chromium | 7/7 passed (1.2 m) |
| `harness-entry` + `harness-dispatch-authorization` chromium | 20/20 passed (1.6 m) |
| `playwright.orchestration.config.ts` | 15/15 passed (2.9 m) |
| `harness-recovery-ui` chromium | 1/1 passed (5.6 s) |

The recovery UI test now uses the real server (node lease + Harness sync) instead of a mocked
stream: the client receives a real snapshot, the executor reports `unavailable`, the user clicks
`重新同步`, a snapshot at epoch 2 makes the session ready, and exactly one explicit `send` is posted
with `expectedEpoch: 2`; no command is posted before that, and the session id/history are unchanged.

### 37 baseline reds: message-presentation cross-check

Only the 22 `assistant-html-blocks`/`assistant-process` reds cross message presentation, so they
were re-run on the three projects; the original 15 mobile/WebKit reds keep their prior evidence.

| Project | Result |
| --- | --- |
| chromium | 8 failed / 11 passed |
| mobile | 7 failed / 10 passed |
| webkit-html | 7 failed / 9 passed |
| total | 22 failed / 30 passed |

Every failure is the recorded pre-existing class (`expect(...).toHaveText` against the
`连接中断` status), matching the `8baaaeb` reproduction. They are **not** green, so the full suite is
still not claimed green; they are outside the changed surface (no Harness lease/restore code is on
that path).

### Server regressions

- `harness-resume`: 4/4; `harness-sessions`: 10/10; `harness-session-list`: 1/1;
  `orchestration`: 7/7; `work-activity-live-artifacts`: 5/5.
- server and client `tsc --noEmit`: clean; `git diff --check`: clean.

### The earlier native-handshake suspicion

Round 6 recorded a "blocked native handshake" after restart. Round 7's lease trace showed the
executor never received the session at all, so it never spawned the CLI; the spawns that were seen
came from the rare polls where the session happened to be selected. The native process restart was
fine all along (Grok ~150 ms, DSH ~1.1 s). The reproduction record stays in the round-6 and round-7
sections; this round's capacity test uses the same lease gate.

## Round 9: OpenCode native model settings read-back

`server/src/real-opencode-settings.test.ts` (`DOVUN_REAL_OPENCODE_SETTINGS=1`) runs an isolated
`opencode serve` with `OPENCODE_DB` and a project `opencode.json`:

- the project model `opencode/deepseek-v4.1-flash` is **not** on the session object; OpenCode 2.4.1
  records it on the native assistant message (`sessionModelBeforeExplicitSet: null`,
  `messageModel: opencode/deepseek-v4.1-flash`);
- an explicit native `POST /api/session/:id/model` is then read back from the session, the adapter's
  `readSelection` and the Dovun settings view (`confirmedModel`), and a second native change to
  `opencode/gpt-6.3-astra` is read back before restoring — so the value comes from native state, not
  a Dovun-local copy;
- the model catalog has 107 entries and the configured model is present;
- a permission write is rejected (`OpenCode 工具权限由 Mac 项目规则决定`), so Dovun does not pretend
  project rules are a native setting.

## Remaining

- OpenCode live SSE recovery now passes the controlled drop probe; broader project rules and settings are still unverified.
- Claude reconnect can need a longer restore window than the safe fence allows. A real Chromium test now verifies the recovery banner and explicit 「重新同步」 action, the original session content staying visible, and zero command POSTs; the synthetic test stream did not assert the final ready transition.
- Grok native cancel is fixed and verified; Grok/DSH/Kimi restart recovery stays blocked at the native launch/stdio handshake in the restarted executor (native resume itself passes). ZCode cancel/recovery and Kimi approval were not rerun. The combined running/cancelled restart path was not re-run because the completed-turn path is still blocked upstream; the prior combined-run fence remains the recorded result.
- ZCode/Grok/DSH/Kimi native approval triggers beyond Kimi's file write, and the wider capability matrix, remain open.

## Round 10: Codex 6.2, Claude 6.3 and ZCode 6.4 remaining real operations

All probes use a synthetic project, a temporary executor data dir and the installed CLI login;
company/personal conversations and native session stores are not read. No product code changed.
Commands:

```sh
DOVUN_REAL_OPS=1            npx vitest run src/real-vendor-codex-ops2.test.ts
DOVUN_REAL_CLAUDE_OPS=1     npx vitest run src/real-vendor-claude-ops2.test.ts
DOVUN_REAL_ZGDK=1           npx vitest run src/real-vendor-zgdk.test.ts -t 'real ZCode materializes'
```

### 6.2 Codex 0.172.0 — PASS for all five

```json
{"outcome":{"steer":"accepted, same turn completed","rerun":"accepted, new turn on same thread",
"compact":"accepted, post-compact turn completed","plan":"ready plan approved, execution turn completed",
"fork":"forked child cmxjm11q, parent unchanged"}}
```

- **steer**: a running count turn accepted `turn/steer` (receipt `accepted`); the same turn id
  completed and the added instruction was observable in the turn.
- **rerun**: after a completed turn, the controller forked, reverted before the turn and started a
  new turn on the same native thread; `RERUN_OK` completed.
- **compact**: `thread/compact/start` was accepted; compaction is asynchronous, so the probe waits
  for the next send to be accepted, then a normal turn completed (`COMPACT_OK`).
- **approvePlan**: plan collaboration mode produced a ready plan for the completed turn; the
  command needed `expectedSettingsRevision` (an earlier probe omission was a probe bug, not a
  product bug); approval started the execution turn and it completed on the same thread.
- **fork**: `thread/fork` with `lastTurnId` succeeded; the server created the child session
  (`resultSessionId`) with a different native thread, and the parent message ids were unchanged.

### 6.3 Claude 2.1.345 — PASS

- Native permission modes offered: `default`, `acceptEdits`, `plan`, `dontAsk`. Configuring
  `acceptEdits` was accepted and the settings read back the mode; a `Write` prompt produced **no
  approval card**, wrote the file and completed. (In `default`, the same prompt surfaces an
  approval; the earlier native-approval probe covers that path.)
- Local unsupported operations: `steer`, `rerun`, `compact`, `approvePlan`, `fork` all returned a
  `rejected` receipt with `本机不支持这个会话操作`, and the view/turn was unchanged — no native
  request was made.
- Missing native history: after deleting only the synthetic transcript and restarting the executor,
  the session became `unavailable` with `找不到 Claude Code 原会话，无法恢复`; the adapter did not
  recreate an empty transcript or an empty session.

### 6.4 ZCode 4.2.0 — draft, model catalog and history PASS; guarded approval not surfaced

```json
{"draftCommandIdPresent":true,"draftClearedAfterMaterialize":true,"draftMaterialized":true,
"modelCatalog":2,"currentModel":"new-provider/deepseek-v4.1-flash-kingsoft",
"invalidModel":"rejected: 这个模型在本机 ZCode 中不可用",
"permissionModes":["build","guarded","yolo"],"approval":"not_surfaced",
"historyStatus":200,"historyTurns":3,"historyNextCursor":null}
```

- **Empty draft**: creating the session stored a `zcodeDraftCommandId`; the first send materialized
  the same native `sess_…` (no second session), the binding's draft marker was cleared, and
  `ZCODE_DRAFT_OK` completed.
- **Model catalog**: two models were offered; an id outside the catalog was rejected with
  `这个模型在本机 ZCode 中不可用`, so the session selection cannot be saved to an unsupported model.
- **History**: the real history read returned HTTP 200 with the three turns; this session had no
  next page. Native pagination beyond one page is not exercised here; the ZCode 44-message phone
  history e2e covers the UI page/cursor path with a synthetic store.
- **Guarded approval**: `guarded` was accepted and read back, but a safe shell write
  (`printf ... > zcode-approval.txt`) did **not** surface a native approval within 30 s. This is a
  trigger gap, not a claim that ZCode lacks approvals. Live attach/occupancy remain unverified this
  round (the phone/desktop live-session e2e covers multi-client attach at the Dovun layer; native
  occupancy is not exercised).

Focused regressions (no product code changed): `harness-zcode-draft` 1/1,
`harness-zcode-live` 7/7, `harness-zcode-session-model` 3/3, `harness-claude-library` 5/5;
server `tsc` and `git diff --check` clean. No build was run because only tests and evidence
changed. Synthetic Codex rollout files and the Claude synthetic project transcript were removed;
real logins and global configuration were left untouched.

## Round 11: ZCode 6.4 occupancy/live/paging and OpenCode 6.5 rules/unknown

No product code changed. Commands:

```sh
DOVUN_REAL_ZGDK=1             npx vitest run src/real-vendor-zgdk.test.ts -t 'real ZCode rejects an occupied'
DOVUN_REAL_OPENCODE_UNKNOWN=1 npx vitest run src/real-vendor-opencode-unknown.test.ts
```

### ZCode 4.2.0 — PASS for occupancy, live attach, pagination and local rejection; guarded still not triggered

```json
{"unsupported":"rejected locally: steer:http_409,rerun:http_409,compact:http_409,approvePlan:http_409,fork:http_409",
"occupancy":"rejected while held; ready and new turn completed",
"live":"same turn streamed, 9 frames, one start",
"history":"pages=2 rows=32 unique=32 covered=true",
"guarded":"not_surfaced (settings {\"permissionModes\":[\"build\",\"guarded\",\"yolo\"],\"permissionMode\":\"build\"}, turn=completed, file=false)"}
```

- **Occupancy**: a live foreign pid in the synthetic native `session_runtime_presence` made the
  restarted executor's restore fail with `这条对话正在 ZCode 中使用…`; after killing the holder and
  deleting the row, a client stale-cursor refresh restored the session (new epoch) and a new turn
  completed. The library session intentionally stays `unavailable` until a client refresh, which is
  the existing on-demand restore gate.
- **Live attach**: while a real turn was running, a second SSE viewer saw the same native turn
  (9 frames) and the final `ZCODE_LIVE_OK`; the prompt appeared once, so no duplicate start.
- **History pagination**: 14 further turns produced 32 native rows. The real `rowsRange` history
  read returned **2 pages** with numeric cursors, 32 unique rows, no duplicates between pages, and
  the union covered all live message ids in order.
- **Guarded approval**: native modes are `build/guarded/yolo`; `guarded` was accepted. A synthetic
  file-write prompt completed with no approval card and no file (the model did not perform the
  write), so the approval remains **not triggered** with the capability/settings evidence recorded.
  This is a trigger gap, not a claim that ZCode lacks approvals.
- **Unsupported operations**: `steer`, `rerun`, `compact`, `approvePlan`, `fork` were rejected at
  the server/controller boundary (HTTP 409) with no native dispatch and no view change.

### OpenCode 2.4.1 — PASS for project rule scope and the unknown outcome

```json
{"askRule":"approval surfaced and accepted","allowRule":"no approval, completed",
"unknown":"receipt=unknown, native accepted once, query shows the original reply; follow-up completed",
"afterDrop":"normal service still completes"}
```

- Two synthetic projects on the same isolated `OPENCODE_DB` used `permission.bash: ask` and
  `allow`. The ask project surfaced and approved a native permission; the allow project completed
  with no approval. The rules did not leak between projects.
- **Unknown path**: the prompt request reached the native service exactly once, and the loopback
  proxy dropped only its response. The command receipt is `unknown` (not `accepted`, `failed` or
  `completed`), the view had no terminal turn and nothing was resent automatically. A client
  stale-cursor refresh restored the session; the original assistant reply became visible and a
  follow-up turn completed. The original prompt was still present exactly once, proving no
  automatic redelivery.
- A separate normal session completed after the controlled drop, so the synthetic disconnect did
  not affect the shared service.

Focused regressions: `harness-zcode-draft` 1/1, `harness-zcode-live` 7/7,
`harness-zcode-session-model` 3/3; server `tsc` and `git diff --check` clean. No build was run
because only tests and evidence changed. Synthetic stores and processes were cleaned; real logins
and global configuration were untouched.

## Round 12: Grok 6.6, DSH 6.7 and Kimi 6.8 remaining real operations

No product code changed. Commands:

```sh
DOVUN_REAL_ZGDK=1     npx vitest run src/real-vendor-zgdk.test.ts -t 'real Grok'
DOVUN_REAL_ZGDK=1     npx vitest run src/real-vendor-zgdk.test.ts -t 'real Grok auto mode reopens'
DOVUN_REAL_DSH_OPS=1  npx vitest run src/real-vendor-dsh-ops2.test.ts
DOVUN_REAL_KIMI_OPS=1 npx vitest run src/real-vendor-kimi-ops2.test.ts
```

### Grok 1.0.50

```json
{"modes":["default","auto","bypassPermissions"],"caps":{"permissions":"harness_permissions_v1","advanced":"harness_advanced_permissions_v1"},
"image":"rejected locally, no native turn",
"mode":"receipt=http_409(此权限模式需要新版页面和电脑执行器，请刷新后重试) send=200 turn=completed pid=10->10",
"approval":"not_surfaced"}
```

```json
{"probe":"auto-mode-reopen","pidBefore":74825,"pidAfter":74858,"reopened":true,"meta":{"autoMode":true},"turnStatus":"completed"}
```

- **Native mode switch PASS** via the real adapter: `turn/start` with `permissionMode: 'auto'` reopened the
  native agent (pid changed), the same native thread completed, and the adapter's negotiated meta is
  `{autoMode:true}`. No mode answer is inferred from text.
- **Image unsupported PASS** at the correct boundary: the synthetic 1×1 PNG command was rejected
  locally with `Grok 会话暂不支持图片附件`; no native turn changed.
- **Dovun-level mode configure** returned HTTP 409 even though the node advertises
  `harness_advanced_permissions_v1`; recorded as a boundary/candidate gap (native capability itself is
  verified directly above, so this is a control-plane negotiation issue, not a Grok limitation).
- **Native approval not triggered**: a safe `printf` shell prompt in default mode and the earlier
  file-write prompt both completed without an approval card. Recorded as a trigger gap.
- Duplicate event handling was not exercised against a controllable native duplicate; the existing
  unit contract covers it and is labelled contract-only.

### DSH 0.2.2-rc.5

```json
{"bridge":{"ready":true},
"presets":{"before":"workspace-write","options":["read-only","workspace-write","danger-full-access"],"readOnly":"read-only","restored":"workspace-write"},
"modelRejection":"AcpError -32602: Invalid params: unknown model option: invalid/not-a-dsh-model",
"bridgeTurn":"end_turn",
"occupancy":{"occupied":"AcpError -32603: {\"details\":\"session … is already owned by an active write handle\"}","released":"released and completed:end_turn"},
"bridgeCleanup":{"directoryRemoved":true},
"noBridge":{"ready":false,"turn":"end_turn"},
"unknown":{"pending":"rejected","error":"DSH 连接已断开，操作结果待核实","recovered":"resumed and completed:end_turn"}}
```

- The real bridge connects; all three native presets are readable and switchable through the bridge,
  with the original preset restored. A bad model is a clear `AcpError -32602`; a text turn completes.
- A second ACP process is rejected with the real `already owned by an active write handle` while the
  first turn runs; closing the holder and opening a new process resumes the same native session and
  completes a new turn.
- Bridge cleanup removes its private overlay/socket directory.
- **No-bridge fallback**: with the bridge plugin file removed, the overlay does not connect
  (`ready=false`) but the ACP session and a text turn still work (`end_turn`). This is the reduced
  behavior for a bridge that the installed profile cannot load.
- **Accepted-but-unverified classification**: killing the ACP process after an accepted prompt makes
  the pending request reject with `DSH 连接已断开，操作结果待核实`; a new process resumes the same
  session and completes. Plan mode is not exposed over ACP (adapter returns no plan mode) — explicit
  protocol limitation, not exercised as a UI action.

### Kimi Code 2.9.0

```json
{"capabilities":{"loadSession":true,"image":true,"session":{"list":{},"resume":{},"close":{},"delete":{},"fork":{},"additionalDirectories":{}}},
"image":{"accepted":true,"stopReason":"end_turn"},
"fork":{"childId":"session_…","different":true,"parentStopReason":"end_turn"},
"occupancy":{"occupied":"Internal error … This session is in use by another Kimi Code CLI instance …","released":"released and completed:end_turn"},
"disconnect":{"pending":"rejected","pendingError":"Kimi Code 连接已断开，操作结果待核实","recovered":"resumed and completed:end_turn"}}
```

- ACP capabilities advertise `loadSession`, image input and session list/resume/close/delete/fork.
  The synthetic 1×1 PNG was carried in `session/prompt` with an `image` block and returned
  `end_turn`; this is transport evidence, not an answer-content guess.
- `session/fork` returned a different child session id and the parent still completed a prompt.
- While the first CLI held the session, a second CLI was rejected with the native “in use by another
  Kimi Code CLI instance” error. Kimi keeps ownership until the holding CLI exits: after closing it
  and launching a fresh CLI, the same session resumed and completed. A stale second process that
  first attempted resume must be closed/reopened (`Session was updated by another client`).
- Killing the CLI after an accepted prompt rejected the pending result with
  `Kimi Code 连接已断开，操作结果待核实`; a fresh CLI resumed the session and completed a new turn.
  A real duplicate/late event boundary was not available; duplicate handling remains contract-level.

Focused regressions: `harness-dsh` 15/15, `harness-kimi` 7/7; server `tsc` and `git diff --check`
clean. No build was run because only tests and evidence changed. DSH bridge/session projection
directories and processes were removed; synthetic native Kimi records are additive (no real session
or config was modified), and real logins/global configuration were untouched.

## Round 13: Grok advanced-permission request and native mode propagation

The round-12 “control-plane candidate gap” was **misattributed**. The probe posted commands to
bare `/commands`, while the real page posts `/commands?advancedPermissions=1`
(`HarnessSessions.tsx:1050`); the server uses that query as the client capability switch and then
checks the node capability. With the page’s query the same configure is accepted. The probe also
needed `expectedSettingsRevision` on the following `send`, as the page sends.

While verifying that, one real defect was found and fixed: `HarnessController.startTurn` never
passed the saved Grok `permissionMode` to `turn/start`, so the setting was stored and rendered but
never applied (no native reopen). The minimal fix adds `permissionMode` to the Grok turn overrides;
the production capability gate was not relaxed.

Real probe (Grok 1.0.50, `DOVUN_REAL_ZGDK=1 -t 'real Grok reopens'`):

```json
{"control":"409 without page query, no native reopen (83713)",
 "mode":"configure accepted rev=1, native reopen 83713->83790, same thread",
 "image":"rejected locally, no native turn","approval":"not_surfaced"}
```

- Control: `configure auto` without the page query returns 409 and the native child pid is
  unchanged — the capability gate works as designed.
- With `?advancedPermissions=1` and the send’s `expectedSettingsRevision`, the configure receipt is
  accepted (`rev=1`), the settings read back `permissionMode: auto`, the actual Grok child process
  changed (`83338→83415` / `83713→83790` in repeated runs; `bindingFile().pid` is not used as the
  proof), the thread id stayed the same, and `GROK_AUTO_OK` completed.
- Direct adapter evidence from round 12 still applies: `turn/start` with `permissionMode:auto`
  reopens the same thread and the negotiated meta is `{autoMode:true}`.

### Approval triggers

- Grok default mode: shell `printf`, a file write, and a **new** out-of-workspace synthetic write
  (`../grok-outside.txt`) all completed without a native approval card. Recorded as not triggered;
  no card or permission was fabricated.
- ZCode 4.2.0 guarded (`DOVUN_REAL_ZGDK=1 -t 'real ZCode guarded records'`): native modes
  `build/guarded/yolo`, guarded configure accepted (`revision 3086950890`), and an
  out-of-workspace synthetic write (`../zcode-outside.txt`) completed with **no approval card**.
  Recorded as a trigger gap, not unsupported.

### Duplicate/late events

A controllable native duplicate boundary was not available in this round. Duplicate/ordering
projection is covered by the existing contract suites (`harness-grok` 6/6, `harness-dsh` 15/15,
`harness-kimi` 7/7); this is labelled contract regression, not vendor real-event evidence.

Focused regression after the product fix: `harness-grok` 6/6, `harness-grok-library` 4/4,
`harness-dsh` 15/15, `harness-kimi` 7/7, `harness-sessions` 10/10; `npm run build` passed
(31.32 s), OpenSpec strict validation valid, `git diff --check` clean. OpenCode concurrent/old-shared
session coverage was not added this round.

## Round 14: OpenCode concurrency, drop isolation, proxy replay and old-thread import

Command (isolated `OPENCODE_DB`, one shared service, loopback proxy):

```sh
DOVUN_REAL_OPENCODE_CONCURRENCY=1 npx vitest run src/real-vendor-opencode-concurrency.test.ts
```

```json
{"concurrent":{"ask":true,"allow":true,"distinct":true,
 "dropped":{"status":"unknown","view":null},
 "detail":{"askApproval":"approved","askTurn":"completed","askText":"Output: `CONC_ASK_OK`"}},
 "reattach":{"recovered":"original reply visible","echoes":1},
 "replay":{"send":200,"turn":"completed","text":"REPLAY_OK","messages":"3->3","commands":"accepted"},
 "oldSession":{"sameThread":true,"oldReplyCount":1,"newTurn":"completed","newText":"NEW_AFTER_IMPORT_OK"}}
```

- Two synthetic projects ran at the same time on one isolated service with distinct native sessions
  and Dovun session ids. The `ask` project surfaced and approved a native permission and completed
  `CONC_ASK_OK`; the `allow` project ran without a card. Only the `allow` prompt HTTP response was
  dropped by the proxy (session-scoped, path matched), so its receipt became `unknown` while the
  `ask` project continued and completed.
- The dropped `allow` session accepted its prompt exactly once natively; a client stale-cursor
  refresh restored the session and showed the original `CONC_ALLOW_OK` reply; the prompt echo stayed
  at one and no command was resent.
- **Proxy replay**: a real `session.execution.succeeded` event for a third session was replayed
  1.2 s late through the same proxy. The final turn/text stayed `REPLAY_OK`, native messages stayed
  `3->3`, and the command receipt stayed `accepted`; this is proxy replay of a real event, not a
  vendor natural duplicate.
- **Old native thread import**: a session was created and completed directly through the isolated
  native client before any Dovun row. The normal project `native` catalog listed it, `native/open`
  attached it, the same native thread and the old `OLD_NATIVE_OK` reply appeared exactly once, and
  one explicit new send completed `NEW_AFTER_IMPORT_OK`.
- The global `native/index` scan returned no thread for this synthetic node in the probe; the
  project `native` catalog (`/harness-sessions/native`) and `native/open` worked. No product change
  was made for this observation; it is recorded as a probe/entry difference.

No product code changed this round. Focused regression `harness-opencode` 11/11; server `tsc` and
`git diff --check` clean. The round-14 note that `native/index` returned no thread is corrected in
Round 15: the HTTP response only carries `nextCursor` and the rows are read from the default list.
Temp service/proxy/DB/child state cleaned; `activeSyncBinding` and `readSyncBinding` were unbound
before and after.

## Current OpenSpec 6.2–6.10 status (after round 15)

| Item | Verified locally | Remaining / classification |
| --- | --- | --- |
| 6.2 Codex | dispatch/stream/final, approval, cancel, restart, steer, rerun, compact, approvePlan, fork; host-created old thread discovered via `native/index` + default list, imported on the same thread, history once, explicit new send; two Dovun views share one native turn/final with one echo | permission-policy combinations, duplicate/late native boundaries; duplicate contract-only |
| 6.3 Claude | dispatch/stream/final, approval, cancel, restart, acceptEdits, local unsupported rejection, missing-history failure | duplicate/late, combined restart fence, wider permission matrix; contract/local |
| 6.4 ZCode | dispatch/stream/final, cancel, restart, draft, catalog limits, occupancy/release, live attach, 2-page history, local 409s | guarded approval trigger not reproduced (trigger gap); plan mode explicitly unsupported over ACP |
| 6.5 OpenCode | dispatch/stream/final, project ask/allow, SSE reconnect, unknown + recovery, concurrent projects/drop/reattach, proxy replay, old-thread import; `native/index` pagination + default-list discovery before `native/open` | wider rule matrix and more than two concurrent sessions; local-fillable |
| 6.6 Grok | dispatch/stream/final, cancel, restart, auto-mode native reopen (same thread), image local rejection | approval trigger not reproduced; duplicate/late contract-only; advanced query/propagation fixed |
| 6.7 DSH | dispatch/stream/final, cancel, restart, bridge presets, occupancy/release, bridge cleanup, no-bridge fallback, accepted-then-unknown + recovery | plan mode explicitly unsupported over ACP; duplicate/late contract-only |
| 6.8 Kimi | dispatch/stream/final, approval, cancel, restart, capabilities, image prompt, fork, occupancy/release, disconnect + recovery | duplicate/late contract-only |
| 6.9 | full `test:all` on 3e25ef9 (43 failures classified); affected Harness/orchestration E2E green; on this candidate `harness-sessions` 7/7, `harness-entry`+`harness-dispatch-authorization` 20/20, orchestration 15/15, `harness-recovery-ui` 1/1, Hub trust 2/2 | 37 stable reds remain; not all green |
| 6.10 | build, OpenSpec strict, i18n, controls, migration evidence | full real matrix not complete; keep unchecked |

## 37 baseline reds: impact

- 22 message-presentation reds (`assistant-html-blocks` 20, `assistant-process` 2) fail with the
  recorded `连接中断`/expanded-history assertions on `8baaaeb`; they are outside the changed Harness
  lease/restore surface and are locally reproducible, not environment-only.
- 15 stable reds (11 mobile document/library/glass/app/learning/knowledge, 4 WebKit composer) are
  test/product label or focus drift; locally reproducible, unrelated to item 23.
- The six monolithic flakes (`ai-repair`, `conversation-visual-unification`, mobile
  `global-assistant`) pass individually on a fresh DB; not product reds.
- No new stable red was introduced by the item 23 changes; the suite is still not all green.

## Round 15: default-page discovery correction, Codex old/shared session, affected E2E

### `native/index` semantics (round-14 correction)

Round 14 said "the global `native/index` scan returned no thread". That conclusion was a probe
misread, not a product result. `indexNativeHarnessThreads()` scans the native library, upserts
`harnessSession` rows in the local database and its HTTP response carries **only
`{ nextCursor }`**; it never returns the thread rows. The real page (`HarnessSessions.tsx:431-446`)
posts `native/index`, then invalidates and re-reads `GET /harness-sessions`; the rows come from that
list. The round-14 probe read `indexResponse.body.data.threads`, which is always absent.

Verified with a new isolated OpenCode 2.4.1 probe
(`DOVUN_REAL_OPENCODE_INDEX=1 npx vitest run src/real-vendor-opencode-index.test.ts`):

```json
{"nativeReply":true,"before":{"db":false,"list":false},
 "index":{"pages":2,"lastCursor":null},
 "listed":{"status":"ready","native":true,"locationId":"<project location>","projectName":"ocidx index"},
 "history":{"old":1},"open":{"same":true},
 "newSend":{"turn":"completed","newText":"INDEX_NEW_OK","oldInView":1,"oldNative":1,"sameThread":true}}
```

- A session was created and completed through the isolated native client before any Dovun row; the
  DB and the default list both had no row.
- `native/index` was called with the page's parameters (`nodeId`, `cursor:null`, `harness:
  "opencode"`) and paginated over its real cursor: 2 pages, the HTTP body returning only
  `nextCursor` as designed.
- The row appeared in the unfiltered default `GET /harness-sessions?harness=opencode` list **before**
  `native/open`, bound to the registered project location, `status:"ready"`, `native:true`.
- History read through the row showed `INDEX_OLD_OK` once; `native/open` returned the same Dovun row
  id and thread; one explicit new send completed `INDEX_NEW_OK`, and the old reply stayed once in
  both the Dovun view and the native message list.

### Codex 0.172.0 host-created old thread and shared views

`DOVUN_REAL_CODEX_OLD=1 npx vitest run src/real-vendor-codex-old.test.ts`:

```json
{"creator":{"usedShared":true,"status":"completed"},
 "before":{"db":false,"list":false},"index":{"pages":1,"found":true},
 "listed":{"status":"ready","native":true,"projectName":"cdxold project"},
 "history":{"old":1},"open":{"same":true},
 "newSend":{"turn":"completed","newText":"CODEX_NEW_OK","oldOnce":1,"sameThread":true},
 "host":{"sameThread":true,"turns":2},
 "shared":{"views":[{"completedTurnId":"<turn>","lastAssistant":"CODEX_SHARE_OK"},
                    {"completedTurnId":"<turn>","lastAssistant":"CODEX_SHARE_OK"}],
           "hostTurns":1,"userEchoes":1}}
```

- A separate Codex client — the host shared app-server control socket
  (`CodexAppServer.open(..., {shared:true})`) — created and completed the synthetic thread, so it
  existed before any Dovun row, with `cwd` in a synthetic temp project.
- Dovun found it through `native/index` + the default list before `native/open`; the row bound to
  the registered project, and its history read `CODEX_OLD_OK` once.
- `native/open` returned the same Dovun row; one explicit new send completed `CODEX_NEW_OK` on the
  same native thread and the old reply stayed once.
- The host app-server still reported the same thread with 2 turns. A slow Dovun turn was then
  streamed to **two independent Dovun event views**: both reported the same native turn id and the
  same final `CODEX_SHARE_OK`; the host turn list contained exactly one turn with the marker and the
  Dovun view exactly one user echo — the prompt was not sent twice.
- The host socket was available on this machine, so `usedShared:true`; the probe falls back to a
  separate spawned app-server and labels it if the socket is unavailable.

### Grok/ZCode approval capability declarations

- Installed `grok 1.0.50` declares `--permission-mode` values
  `default, acceptEdits, auto, dontAsk, bypassPermissions, plan`; the previous Dovun native settings probe
  still read back `default/auto/bypassPermissions`. This is a declaration difference only; no new
  approval trigger was reproduced and no prompt was repeated.
- ZCode 4.2.0 still declares `build/guarded/yolo`; the guarded out-of-workspace write from round 13
  remained `not_surfaced`. Both stay recorded as trigger gaps, not unsupported.

### Affected 6.9 Harness/orchestration E2E on this candidate

The Grok propagation fix is in `server/src/node-agent/harness-controller.ts`; no product code
changed in this round. Re-ran the report's affected set with isolated databases:

| Run | Result |
| --- | --- |
| `E2E_DATABASE_FILE=agent-studio-item23-r15.db playwright test e2e/harness-sessions.spec.ts --project=chromium` | 7/7 passed (1.1 m) |
| `E2E_DATABASE_FILE=...-entry.db playwright test e2e/harness-entry.spec.ts e2e/harness-dispatch-authorization.spec.ts --project=chromium` | 20/20 passed (1.6 m) |
| `playwright test -c playwright.orchestration.config.ts` | 15/15 passed (2.9 m) |
| `E2E_DATABASE_FILE=...-recovery.db playwright test e2e/harness-recovery-ui.spec.ts --project=chromium` | 1/1 passed (5.5 s) |
| `playwright test -c playwright.hub-trust.config.ts` | 2/2 passed (6.0 s) |

Focused unit regressions: `harness-opencode` 11/11, `harness-session-list` 1/1,
`harness-sessions` 10/10, `harness-resume` 4/4, `harness-grok` 6/6; server `tsc` and
`git diff --check` clean. No product build was needed because no product code changed.

## Round 16: frozen-candidate full suite, build and acceptance entries

Candidate `6437391` (`5432e47` is the last product-code change; every later commit is tests or
records). Worktree clean at start and end; 64 GiB free before / 59 GiB after; ports 3015/5175/4010
free; pre-run `activeSyncBinding` and `readSyncBinding` both `null`.

One `npm run test:all` instance, unique isolated database, recorded PID/log/exit files:

```sh
E2E_DATABASE_FILE=agent-studio-item23-final-20261212-091158.db \
DOVUN_SYNC_URL='' DOVUN_SYNC_TOKEN='' DOVUN_SERVER_MODE=0 \
npm run test:all        # exit 1, 5100 s (~85 min)
```

| Phase | Measured |
| --- | --- |
| `npm test` server | 1829 passed / 41 skipped (205 files passed / 15 skipped) |
| `npm test` client | 946 passed (148 files) |
| `npm run e2e` | 1385 passed / 258 skipped / **40 failed** (1.3 h) |

The skip count rose from 27 to 41 because the new opt-in real probes (`it.runIf(real)`) are counted
as skipped when their env flag is absent; no previously-running test became skipped. The four
main-config `item23-hub-trust-browser` cases are part of the 258 skips by design (dedicated fixture);
the dedicated `playwright.hub-trust.config.ts` re-ran 2/2 (6.1 s).

### 40 failures, compared item by item with the recorded 37

- **22 message-presentation reds, unchanged**: `assistant-html-blocks` 20 (chromium 7, mobile 6,
  webkit-html 7) + `assistant-process` 2 (chromium, mobile), same pre-existing `连接中断`/scroll and
  failed-query-history assertions.
- **15 original stable reds, unchanged**: 11 mobile (`app`, `document-editing` 2,
  `document-large-upload`, `document-workspace` 3, `glass-chrome`, `knowledge-memory`,
  `learning-assistant`, `library-composer`) + 4 webkit `composer-mobile-layout`.
- **3 failures outside the recorded 37**:
  - mobile `global-assistant` inbox swipe (323): reproduced in isolation (`-g inbox
    --repeat-each=2`, both failed) and the whole spec also fails it. It is outside the item-23
    changed surface (no item-23 product file touches the navigation drawer) and is recorded as an
    independent environment/baseline red, not a fixture flake and not a regression from `5432e47`.
  - mobile `task-parent-navigation` long-title (234): isolated `--repeat-each=2` **2/2 passed**;
    shared-server/order flake.
  - webkit-chat `harness-sessions` Kimi history (655): isolated `--repeat-each=2` **2/2 passed**;
    shared-server/order flake (duplicate title text from a previous session in the shared run).
- The previously recorded monolithic flakes `ai-repair` and `conversation-visual-unification`
  passed in this full run.

No assertion was weakened and no expected number was substituted for a measurement. Because the
three non-baseline failures are outside the item-23 product surface (two pass isolated, one is a
stable non-item23 layout/gesture red), no product fix was made and no suite was re-run.

### Existing acceptance entries on the same candidate

```sh
npm run build            # exit 0, 31.13 s
openspec validate dovun-task-ai-workflow --type change --strict --no-interactive   # valid
npm run i18n:check       # passed: 16 namespaces, en/zh-CN, 488 source files, 1463 server messages
npm run controls:check   # passed (design tokens + shared control boundary)
git diff --check         # clean
```

`controls:check` regenerates tracked design-evidence PNG/JSON; those generated changes were
reverted so the frozen candidate keeps only the acceptance-report edits.

### What still blocks closure and what evidence exists

| Area | Status on this candidate | What would be needed |
| --- | --- | --- |
| 6.2 Codex | Real: dispatch/stream/final, approval, cancel, restart, steer, rerun, compact, approvePlan, fork, host-created old thread + shared views. Contract: duplicate/late | A controllable native duplicate/late boundary; wider permission-policy combinations on synthetic projects |
| 6.3 Claude | Real: dispatch/stream/final, approval, cancel, restart, acceptEdits, local rejection, missing-history failure | Native duplicate/late and combined restart fence |
| 6.4 ZCode | Real: dispatch/stream/final, cancel, restart, draft, catalog limits, occupancy/release, live attach, paging, local 409s | A guarded-mode prompt/tool the CLI actually routes through its native approval protocol; plan mode remains explicitly unsupported over ACP |
| 6.5 OpenCode | Real: dispatch/stream/final, ask/allow, reconnect, unknown+recovery, concurrency/drop/reattach, proxy replay, old-thread import, `native/index` + default-list discovery | Wider rule matrix, more than two concurrent sessions; proxy replay is not vendor-natural duplicate evidence |
| 6.6 Grok | Real: dispatch/stream/final, cancel, restart, auto-mode native reopen, image local rejection. Contract: duplicate/late | A synthetic prompt/tool that the installed CLI gates through its native approval protocol (default/auto approved the shell/file writes tried); a real duplicate boundary |
| 6.7 DSH | Real: dispatch/stream/final, cancel, restart, bridge presets, occupancy, no-bridge fallback, disconnect+recovery | Native duplicate/late; plan mode unsupported over ACP |
| 6.8 Kimi | Real: dispatch/stream/final, approval, cancel, restart, capabilities, image, fork, occupancy, disconnect+recovery | Native duplicate/late |
| 6.9 | This run: server/client green; E2E 1385 passed / 258 skipped / 40 failed, of which 37 recorded baseline + 2 order flakes + 1 stable non-item23 red | The 37 baseline reds are independent of item 23; the suite is not all green |
| 6.10 | build/OpenSpec/i18n/controls/diff-check pass; full real matrix still incomplete | Remaining real matrix above; keep unchecked |

Actual conditions still missing: (a) a Grok/ZCode synthetic tool path that surfaces a native
approval card under an installed, documented permission mode; (b) a vendor-generated duplicate or
late terminal event (or an officially controllable replay boundary) for Grok/Codex/Claude/DSH/Kimi
so natural duplicates can be distinguished from proxy/contract injection. Until then those items
stay contract-only or trigger gaps, and no approval prompt is repeated without new evidence.

### Exact 40-failure list (measured, exit 1)

```
    [chromium] › e2e/assistant-html-blocks.spec.ts:434:5 › 懒加载：只预加载附近的块
    [chromium] › e2e/assistant-html-blocks.spec.ts:442:5 › 懒加载：换位置和收起面板后照常加载
    [chromium] › e2e/assistant-html-blocks.spec.ts:495:5 › 贴底：内容变高时停在底部
    [chromium] › e2e/assistant-html-blocks.spec.ts:507:5 › 贴底：内容增高与用户上滚同时发生时不抢
    [chromium] › e2e/assistant-html-blocks.spec.ts:529:5 › 贴底：上滚后立即回到底部会恢复跟随
    [chromium] › e2e/assistant-html-blocks.spec.ts:545:42 › 贴底：只有操作意图而未实际上滚时继续跟随
    [chromium] › e2e/assistant-html-blocks.spec.ts:545:42 › 贴底：只有操作意图而未实际上滚时继续跟随（改变方向）
    [chromium] › e2e/assistant-process.spec.ts:67:5 › a failed query stays only in expanded history without alerts or retry
    [mobile] › e2e/app.spec.ts:216:7 › Agent 工作室 MVP › 移动端关闭聊天返回收集箱并可重新进入
    [mobile] › e2e/assistant-html-blocks.spec.ts:434:5 › 懒加载：只预加载附近的块
    [mobile] › e2e/assistant-html-blocks.spec.ts:495:5 › 贴底：内容变高时停在底部
    [mobile] › e2e/assistant-html-blocks.spec.ts:507:5 › 贴底：内容增高与用户上滚同时发生时不抢
    [mobile] › e2e/assistant-html-blocks.spec.ts:529:5 › 贴底：上滚后立即回到底部会恢复跟随
    [mobile] › e2e/assistant-html-blocks.spec.ts:545:42 › 贴底：只有操作意图而未实际上滚时继续跟随
    [mobile] › e2e/assistant-html-blocks.spec.ts:545:42 › 贴底：只有操作意图而未实际上滚时继续跟随（改变方向）
    [mobile] › e2e/assistant-process.spec.ts:67:5 › a failed query stays only in expanded history without alerts or retry
    [mobile] › e2e/document-editing.spec.ts:161:5 › 只点新建文档不写内容，不会在 Dovun 建出空文档，关闭后也不留本机草稿
    [mobile] › e2e/document-editing.spec.ts:191:5 › 新建后直接输入标题，回车进入正文，标题和正文一起保存
    [mobile] › e2e/document-large-upload.spec.ts:44:5 › 无法转换的最新富编辑器状态刷新后仍可从本机恢复包取回
    [mobile] › e2e/document-workspace.spec.ts:126:5 › 新建富文档可混合编辑并在刷新后恢复确切正文
    [mobile] › e2e/document-workspace.spec.ts:229:5 › 上传中切换文档并刷新，附件只插回原文档
    [mobile] › e2e/document-workspace.spec.ts:305:5 › 输入后立即撤销并重做不会等待草稿节流
    [mobile] › e2e/glass-chrome.spec.ts:62:5 › mobile navigation drawer is frosted glass over a progressive blur
    [mobile] › e2e/global-assistant.spec.ts:323:44 › mobile full-page swipes open navigation without stealing scrolling or editing (inbox)
    [mobile] › e2e/knowledge-memory.spec.ts:54:5 › 记忆可以按重要度和标签浏览，并在知识树与关系图里出现
    [mobile] › e2e/learning-assistant.spec.ts:23:5 › study assistant keeps its own session and writes learning maps through approval
    [mobile] › e2e/library-composer.spec.ts:21:5 › link uses one line and keeps the existing save contract
    [mobile] › e2e/task-parent-navigation.spec.ts:234:5 › 长标题：尺寸固定，单行省略，键盘可以跳转
    [webkit-html] › e2e/assistant-html-blocks.spec.ts:434:5 › 懒加载：只预加载附近的块
    [webkit-html] › e2e/assistant-html-blocks.spec.ts:442:5 › 懒加载：换位置和收起面板后照常加载
    [webkit-html] › e2e/assistant-html-blocks.spec.ts:495:5 › 贴底：内容变高时停在底部
    [webkit-html] › e2e/assistant-html-blocks.spec.ts:507:5 › 贴底：内容增高与用户上滚同时发生时不抢
    [webkit-html] › e2e/assistant-html-blocks.spec.ts:529:5 › 贴底：上滚后立即回到底部会恢复跟随
    [webkit-html] › e2e/assistant-html-blocks.spec.ts:545:42 › 贴底：只有操作意图而未实际上滚时继续跟随
    [webkit-html] › e2e/assistant-html-blocks.spec.ts:545:42 › 贴底：只有操作意图而未实际上滚时继续跟随（改变方向）
    [webkit-chat] › e2e/composer-mobile-layout.spec.ts:73:9 › 手机内置助手的专注编辑 › 320px 工作助手：聚焦增高、失焦保留草稿，专注编辑独立切换
    [webkit-chat] › e2e/composer-mobile-layout.spec.ts:73:9 › 手机内置助手的专注编辑 › 320px 学习助手：聚焦增高、失焦保留草稿，专注编辑独立切换
    [webkit-chat] › e2e/composer-mobile-layout.spec.ts:73:9 › 手机内置助手的专注编辑 › 390px 工作助手：聚焦增高、失焦保留草稿，专注编辑独立切换
    [webkit-chat] › e2e/composer-mobile-layout.spec.ts:73:9 › 手机内置助手的专注编辑 › 390px 学习助手：聚焦增高、失焦保留草稿，专注编辑独立切换
    [webkit-chat] › e2e/harness-sessions.spec.ts:655:5 › opens Kimi Code history, approves a native tool, and continues on a phone
```

Artifacts kept out of the worktree: log `/tmp/item23-final-testall-20261212-091158.log`, exit-code file `.../item23-final-testall-20261212-091158.exit`, PID file `.../item23-final-testall-20261212-091158.pid`, metadata `.../item23-final-testall-20261212-091158.meta`; isolated DB `e2e/.data/agent-studio-item23-final-20261212-091158.db` (removed after the run).
