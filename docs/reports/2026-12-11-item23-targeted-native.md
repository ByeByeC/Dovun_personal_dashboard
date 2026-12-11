# Item 23 targeted native steps: OpenCode 6.5 and Claude Code 6.3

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

## Remaining

- OpenCode live SSE recovery now passes the controlled drop probe; broader project rules and settings are still unverified.
- Claude reconnect can need a longer restore window than the safe fence allows. A real Chromium test now verifies the recovery banner and explicit 「重新同步」 action, the original session content staying visible, and zero command POSTs; the synthetic test stream did not assert the final ready transition.
- ZCode/Grok/DSH/Kimi native capability work remains a separate task.
