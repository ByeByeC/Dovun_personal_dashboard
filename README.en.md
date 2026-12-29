# Dovun

[简体中文](./README.md) | **English**

![CI](https://github.com/ByeByeC/Dovun_personal_dashboard/actions/workflows/ci.yml/badge.svg)
![License](https://img.shields.io/badge/license-Apache--2.0-blue.svg)

Dovun is a personal workspace for tasks, schedules, notes and AI. Start on your Mac without an account. Pair your phone once, then open [wwa.cby.red](https://wwa.cby.red/) in the same browser to pick up where you left off.

[Download](#download) · [Try your first task](#quick-start) · [Connect your phone](#phone) · [Features](#features) · [Advanced setup](#advanced)

## Download

**[Download v0.6.22 for Mac (Apple silicon)](https://github.com/ByeByeC/Dovun_personal_dashboard/releases/download/mac-v0.6.22/Dovun_0.6.22_aarch64.dmg)** · [View release on GitHub](https://github.com/ByeByeC/Dovun_personal_dashboard/releases/tag/mac-v0.6.22)

Choose Apple menu → **About This Mac**. Use the DMG above if **Chip** lists an Apple M-series chip and your Mac runs macOS 12 or later. There is no v0.6.22 installer for Intel Macs or Windows. The ZIP and TAR.GZ archives contain source code.

1. In **Downloads**, double-click `Dovun_0.6.22_aarch64.dmg`.
2. Drag **Dovun** to **Applications**. Once copying finishes, eject the disk image in Finder.
3. Open **Dovun** from **Applications**. If macOS simply asks whether to open an app downloaded from the internet, check the source and click **Open**.
4. Open **Today** to [create your first task](#quick-start). You can work offline and [pair your phone](#phone) when you need it.

**What if macOS cannot verify the developer?** This build uses an ad hoc signature. macOS may say it cannot verify the developer or check the app for malicious software. Only follow [Apple’s instructions](https://support.apple.com/en-us/102445) for Dovun if you downloaded it from the release above, trust it and accept the risk.

- Try opening the app once, then dismiss the alert. Go to **System Settings → Privacy & Security**, scroll down to **Dovun**, click **Open Anyway** and confirm. On [macOS 12](https://support.apple.com/en-us/guide/mac-help/mh40616/12.0/mac/12.0), use **System Preferences → Security & Privacy → General**.
- **Can’t find Open Anyway?** The button is available [for about an hour after you try to open the app](https://support.apple.com/en-us/guide/mac-help/mh40616/mac). If that time has passed, try opening Dovun from Applications again, then return to settings.
- Stop if macOS reports damage, warns that the app will harm your computer, detects malware or blocks it under a device management policy. Keep system protections enabled.

<details>
<summary>Optional · Verify the downloaded file</summary>

If the file is still in Downloads under its original name, run this in Terminal.

```sh
shasum -a 256 "$HOME/Downloads/Dovun_0.6.22_aarch64.dmg"
```

Compare the first 64 characters with [SHA256SUMS](https://github.com/ByeByeC/Dovun_personal_dashboard/releases/download/mac-v0.6.22/SHA256SUMS) from this release. If they differ, do not open the file.

</details>

**Upgrading an existing install**　Before upgrading, quit Dovun and [back up your data](./docs/deployment.md#7-备份与恢复), then replace the copy in **Applications**. If you use Work With Agent, check the [migration guide](./docs/dovun-migration.md) first. Both guides are in Chinese.

<a id="quick-start"></a>

## Create a task and find it again

Open Dovun from **Applications**. In a new workspace, open **Today**, choose **Add your first task**, type “Organize reading notes” and click **Add task**. It’s already on today’s schedule. Use step 2 to add a note, then go to step 4.

If you skipped the introduction, start from **Inbox**.

1. Open **Inbox**, type “Organize reading notes” in **What's next?** and press Enter. Check that the task appears in the list.
2. Click the task title, find **Add details** in **Task details**, type “Copy two examples from chapter three” and wait for the note to save automatically.
3. Open **Schedule** and choose **All day** → **Today** → **Save schedule**. Close the details. Open **Today** in the sidebar and check the note on that task.
4. Press **⌘Q** to quit, then reopen Dovun from **Applications**. The red close button only hides the window. Look in **Inbox** or use **Search** to find “reading notes”, even the next day. Click the circle next to the title when you're done.

Dovun signs you in locally. You can use tasks without an access code or an AI provider.

<a id="phone"></a>

## Open your Mac workspace on a phone

1. On your Mac, go to **Settings → Connect phone** and show the QR code.
2. Scan with your phone camera and open the link in a regular tab of your usual browser.
3. Compare the six digits and click **Confirm connection** once on your Mac. Only approve your own phone. No code entry or server setup is required.

**Next time, open [wwa.cby.red](https://wwa.cby.red/)** in the same browser and keep its site data. Leave the Mac awake, online and running Dovun. Try completing a task on your phone and check it on the Mac.

Dovun tries a direct connection first. When needed, the public service relays encrypted traffic. During the pilot, all public relay users share 10 MiB per day. New relayed connections pause when 9 MiB has been reserved. The allowance resets daily at 00:00 UTC. Local tasks keep working.

If the phone prompts you to upgrade the connection, verify the device under **Connect phone** on the Mac and click **Enable full workspace** once.

If your computer already uses a [self-hosted server](#self-hosting-and-multi-device-sync), open your usual private web address on your phone and sign in as before. Keep the existing connection.

Read the [pairing, reconnection, revocation and privacy guide (in Chinese)](./docs/goal-workspace/dovun-productization/mobile-access.md).

## Features

The screenshots below show the Mac interface with example tasks.

<img src="./docs/goal-workspace/dovun-productization/evidence/today-en.png" width="880" alt="An empty Today view with Add your first task and Skip">

| Where | What it does |
| --- | --- |
| Inbox, Today, Lists, Search, Tags | Capture tasks, add descriptions, dates, priorities, and subtasks, and drag to reorder |
| AI connections | Issue a revocable credential to Codex, Claude Code, or Grok, and limit which lists it can see |
| Review queue | Memory proposals appear first. When other changes need approval, choose **View all proposals** to review them. |
| Work context, Library | Keep materials, sourced memories, and organized candidates |
| Skills | Write a reusable procedure once. The built-in assistant sees only names and descriptions and loads the body when it needs it. Import SKILL.md, browse versions, and approve skills the assistant drafts. |
| AI runs | Hand off a task with its goal, constraints, and acceptance criteria, then collect progress and results |
| Reviews | Generate a daily or weekly report plus suggestions for the Review queue; rules are off by default |
| Settings → Language | Switch the interface between 简体中文 and English. It follows your browser language by default, and your choice is saved on this device |

Terminology (in Chinese): [CONTEXT.md](./CONTEXT.md). API and host integration (in Chinese): [docs/stages-2-5-api.md](./docs/stages-2-5-api.md).

Press Enter to save each task in **Inbox**. We typed these three examples into an empty workspace.

<img src="./docs/goal-workspace/dovun-productization/evidence/inbox-en.png" width="880" alt="Inbox with the quick capture field and Organize reading notes saved in the list">

<a id="advanced"></a>

## Advanced setup

[Development](#run-from-source) · [Build the desktop app](#desktop-app) · [Connect AI tools](#connect-your-ai-tools) · [Self-hosting](#self-hosting-and-multi-device-sync)

These instructions cover the source in this repository. If you have the desktop app, skip the development and build steps.

## Run from source

Use Node.js 22 and Git. Run these commands in a new directory. For an existing development setup, keep your `server/.env` and check the database path first.

```bash
git clone https://github.com/ByeByeC/Dovun_personal_dashboard.git work-with-agent
cd work-with-agent
npm ci
cp server/.env.example server/.env
npm run prisma:generate
npm run db:migrate
npm run dev
```

In Windows PowerShell, replace the copy step with `Copy-Item server/.env.example server/.env`.

Look for `Development login file:` in the terminal. Open the private temporary file at the path shown and follow the sign-in link inside. The link works once within 10 minutes. Keep the file and link private. If the link expires, restart the development server for a new file. The default development UI runs at <http://127.0.0.1:5176> and the API at <http://127.0.0.1:3016>.

<a id="desktop-app"></a>

## Desktop app

The window shows the same web app; data and the API come from a bundled Node.js 22.13.0. Assembly only runs on macOS Apple Silicon or Windows x64. During development, `npm run dev` still uses <http://127.0.0.1:5176> and <http://127.0.0.1:3016>. The launcher screen follows the system language (English for `en-*`, Chinese otherwise).

macOS:

```bash
npm run desktop:build
```

The output is in `desktop/src-tauri/target/release/bundle/dmg/`. The app listens on `127.0.0.1:47317` and stores data in `~/Library/Application Support/dovun/`. Stop the desktop app, API and executor before importing development data. This tool backs up and verifies the entire source folder, preserves the original, and refuses conflicting workspaces:

```bash
node scripts/import-desktop-data.mjs
```

Codex, Claude Code, and Grok can connect only while the desktop app is open. Copy the configs again from **AI connections** in the app: the stdio command points at `bin/dovun-mcp` in the data directory above, and Grok uses `http://127.0.0.1:47317/mcp`. Configs that still point at port 3016 keep talking to the development server.

Windows x64:

```powershell
npm run desktop:build:windows
```

The output is in `desktop/src-tauri/target/release/bundle/nsis/`. Data lives in `%LOCALAPPDATA%\dovun\`. The MCP stdio config calls the bundled `node.exe` with `server/dist/mcp/index.js` directly.

## Connect your AI tools

Desktop users can copy the configuration directly from **AI connections**. The commands below are for development builds. Build the MCP entry point and leave the service running.

```bash
npm run build -w server
```

Open **AI connections** and look for the host you want to use. Update its lists and permissions in place. If you are connecting Codex, Claude Code, or Grok for the first time, select at least the Inbox or one list and keep the one-time credential display private.

If your host already has a `work_with_agent` entry, update that entry and keep its name. Replace both instances of `dovun` in the section headers below with `work_with_agent`.

Codex `config.toml`

```toml
[mcp_servers.dovun]
command = "node"
args = ["/absolute/path/to/work-with-agent/server/dist/mcp/index.js"]

[mcp_servers.dovun.env]
DOVUN_API_URL = "http://127.0.0.1:3016"
DOVUN_CONNECTION_TOKEN = "credential-shown-when-you-create-the-connection"
```

For Claude Code and Grok, the setup example may be a command containing the credential. Transfer the required fields into the host’s private configuration. Keep the command out of your terminal and credentials out of logs, screenshots and source control.

Reload MCP in the host and ask it to call `list_tasks`. Changes outside your direct permissions wait for approval. Open **Review queue** and choose **View all proposals** to inspect them before they take effect. `get_task` includes screenshots referenced in the task description, and `get_material_attachment` reads a material file.

## Self-hosting and multi-device sync

Skip this section for local use or [QR pairing with a Mac](#open-your-mac-workspace-on-a-phone). To run a separate workspace on your own server, follow the [deployment guide](./docs/deployment.md) (in Chinese) to set up an always-on server with HTTPS.

- The included Compose setup requires `DOVUN_PUBLIC_URL` and a `DOVUN_OWNER_KEY` of at least 20 characters. Open that URL in your browser and sign in with the server access key.
- A standalone server with no configured key reads `owner-key` from its data directory. When it generates a key, it saves it only in that file. The current source build keeps the key out of startup logs.
- To sync a desktop workspace, back up both sides first. In the server's web interface, go to **Settings → Data** and choose **Create sync credential**. In the local app, open **Settings → Data → Align to the server**. Check the server address and follow the prompts. Use the sync credential here and keep the access key for browser sign-in. Existing documents or conversations may require a [history merge and verification](./docs/goal-workspace/dovun-productization/rebind-check.md) first. Preserve the source database and check again if you edited anything after the backup.

## Configuration

This table lists only the variables in `server/.env.example` and `docker-compose.yml`. For local development, copying `.env.example` is enough; commented-out entries have default behavior.

| Variable | Where | Purpose |
| --- | --- | --- |
| `DATABASE_URL` | `.env.example` | SQLite. The example `file:../data/dovun.db` is relative to `server/prisma/schema.prisma`, i.e. `server/data/dovun.db` |
| `PORT` | `.env.example` (commented) | Defaults to `3016` |
| `CLIENT_ORIGIN` | Both | Local example `http://127.0.0.1:5176,http://localhost:5176`. Set to `DOVUN_PUBLIC_URL` in compose |
| `KNOWLEDGE_STORAGE_ROOT` | `.env.example` (commented) | Optional absolute path for material files |
| `DOVUN_RUNNER_DIR` | `.env.example` (commented) | Optional absolute path for the runner directory |
| `DOVUN_CODEX_BIN` | `.env.example` (commented) | Optional absolute path to the Codex executable |
| `DOVUN_CLAUDE_BIN` | `.env.example` (commented) | Optional absolute path to the Claude Code executable |
| `DOVUN_CODEX_WINDOWS_SANDBOX` | `.env.example` (commented) | On Windows, `unelevated` (default) or `elevated` |
| `BRAVE_IMAGE_SEARCH_KEY` | Both | Optional. The image search key stays on the server |
| `BRAVE_IMAGE_SEARCH_PROXY_URL` | `docker-compose.yml` | Optional. Outbound proxy for image search |
| `DOVUN_OWNER_KEY` | `docker-compose.yml` (required) | Self-hosted sign-in key, at least 20 characters |
| `DOVUN_PUBLIC_URL` | `docker-compose.yml` (required) | The address browsers use, e.g. `https://wwa.example.com` |
| `DOVUN_PUBLIC_HTTPS` | `docker-compose.yml` | Fixed at `1` |
| `TZ` | `docker-compose.yml` | Defaults to `Asia/Shanghai` |

## Project layout

| Path | Contents |
| --- | --- |
| `client/` | React 19, Vite, TypeScript, Tailwind. Dev server on `127.0.0.1:5176`. Translations in `client/src/i18n/locales/` |
| `server/` | Node.js, Express 5, Prisma, SQLite. Entry point `server/src/index.ts`; MCP in `server/src/mcp/` |
| `desktop/` | Tauri shell. Config in `desktop/src-tauri/` |
| `e2e/` | Playwright |
| `scripts/` | Test wrapper, backup, desktop assembly and import |
| `docs/` | Product notes and [deployment](./docs/deployment.md) (in Chinese) |

The repo root also holds `architecture.svg`, `docker-compose.yml`, and `package.json`.

## Development and testing

All commands come from the root `package.json`.

| Command | What it does |
| --- | --- |
| `npm run dev` | Start server and client together |
| `npm run build` | Build the server, then the client |
| `npm run prisma:generate` | Generate the Prisma Client |
| `npm run db:migrate` | Migrate the database |
| `npm test` | `scripts/test.mjs`: generate the client and migrate if needed, then run server and client Vitest |
| `npm run i18n:check` | Check that the Chinese and English locale files have the same keys and that no Chinese literals remain in `client/src` |
| `npm run e2e` | Playwright |
| `npm run test:all` | `npm test`, then `npm run e2e` |
| `npm run e2e:real` | Real-model smoke test. Needs `E2E_REAL_MODEL`, `E2E_MODEL_BASE_URL`, `E2E_MODEL_API_KEY`, `E2E_MODEL_NAME` |
| `npm run test:library:migration` | Library migration rehearsal |
| `npm run test:library:performance` | Library performance script |
| `npm run db:backup` | Back up SQLite, the materials directory, and the runner directory to `.backups/`. Stop the API and runner first |
| `npm run desktop:assemble` | Assemble the desktop runtime (needs Node.js 22 on macOS Apple Silicon or Windows x64) |
| `npm run desktop:dev` | Assemble, then start Tauri |
| `npm run desktop:build` | Assemble and build `app` and `dmg` per `tauri.conf.json` |
| `npm run desktop:build:windows` | Assemble and build NSIS (`--bundles nsis`) |
| `npm run desktop:smoke` | Check the assembled desktop runtime |

CI (`.github/workflows/ci.yml`) runs `npm ci`, `npm run prisma:generate`, `npm run release:preflight`, `npm test`, and `npm run build` on Node.js 22.

## Data and security

- In development the API listens only on `127.0.0.1` by default. The database is SQLite.
- The model API key is stored on the server and only ever returned masked. `BRAVE_IMAGE_SEARCH_KEY` is never sent to the client.
- External AIs use their own credentials. Use **Review queue → View all proposals** to review changes that require approval.
- **Change history** keeps a record of operations, and some of them can be undone.

Details (in Chinese): [Local identity](./docs/stages-2-5-api.md#本机身份).

## Language support

The web and desktop interface is available in Simplified Chinese and English. Some text produced by the server, such as error messages, generated briefs, and knowledge-tree branch names, is still in Chinese.

## License and contributing

[Apache License 2.0](./LICENSE). Issues and pull requests are welcome. Run `npm run test:all` before submitting, and describe the behavior change and test coverage in your PR.
