# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Commands

```bash
npm install            # also runs electron-builder install-app-deps (rebuilds node-pty, cpu-features)
npm run dev            # THE dev command — Vite serves the renderer AND launches Electron
npm run build          # frontend + electron bundles only, no packaging
npm run pack           # unpacked app in release/, for testing packaging
npm run dist           # Linux .deb + .AppImage + .pacman (Arch/CachyOS)
npm run dist:mac       # macOS .dmg
npm run dist:all       # Linux + Windows + macOS
```

There is no test runner, linter, or formatter configured. Verification is manual: run the app.

`npm run dev` is what you want. `vite-plugin-electron` sets `VITE_DEV_SERVER_URL` and spawns Electron
itself once the dev server listens, so `vite` alone gives you the full app with hot reload.
`npm run electron:dev` spawns a *second* Electron without that env var — that one falls through to
`loadFile('../dist/index.html')` and shows a stale build.

A dev run lives in its own `<userData>-dev` (`electron/dev-data.js`), so it runs next to the installed
app: its own single-instance lock and `agent.sock`, remote access blocked, and on first launch a copy of
hosts, groups, keys, snippets and known host keys from the real userData (never written; no settings,
sync secrets or workspace). Delete `~/.config/termilab-dev` to re-seed. `TERMILAB_DEV_SHARED_DATA=1`
or an explicit `--user-data-dir` restores the old shared behaviour.

Unsigned macOS builds need `CSC_IDENTITY_AUTO_DISCOVERY=false` in the environment, otherwise
electron-builder looks for a signing identity. Distribution outside your own machine requires real
signing + notarization.

## Architecture

Electron app: a CommonJS main process (`electron/`) and a React 18 renderer (`src/`), talking over IPC.

### The IPC boundary

Everything crossing the boundary goes through three files, and all three must be edited together when
adding a channel:

1. `electron/ipc-handlers.js` — the single registry. Every handler is wrapped by `wrapHandler()`,
   which converts throws into `{ success: false, error }` and returns `{ success: true, data }`.
2. `electron/preload.js` — the context bridge. Its local `invoke()` unwraps that envelope, so
   renderer code gets raw data and a rejected promise on failure. Exposed as `window.electronAPI`.
3. Renderer call site, normally via `AppContext`.

Channels are namespaced `domain:action` (`ssh:connect`, `sftp:list`, `store:save-host`).
Streaming data (terminal output, update progress) goes the other way with `ipcRenderer.on` listeners
that return the listener function so callers can detach it.

### Main-process services

`electron/services/*.js` are singleton class instances, each owning a `Map` keyed by `sessionId`:
`ssh-service` (ssh2 clients + shell streams), `sftp-service`, `local-shell-service` (node-pty),
`port-forward-service`. `main.js` tears all of them down in `before-quit`.

Persistence is `store-service.js`: plain JSON files under `app.getPath('userData')/data/` — one per
collection (`hosts`, `groups`, `snippets`, `keys`, `port-forwards`) plus settings. Writes take a
per-collection in-process lock (`_acquireLock`) because several renderer actions can race. **SSH
private keys are stored in plaintext** in `keys.json`.

### Renderer state

One `useReducer` store in `src/contexts/AppContext.jsx` holds hosts, groups, tabs, sessions, and
settings. It also carries `MOCK_*` fixtures used when `window.electronAPI` is absent, so the UI
renders in a plain browser without Electron.

Theming: all colors are CSS custom properties in `src/index.css`. Dark is the `:root` baseline; light
overrides only the color tokens under `:root[data-theme='light']`. `AppContext` stamps `data-theme`
on `<html>` from `settings.appearance.theme`. Terminal color schemes are separate, in
`src/themes/terminal-themes.js`.

### The AI assistant is gone

Removed entirely on branch `feat/sync-sin-ia`. If you find a reference to `AIAssistant`,
`ai-service`, `aiModels`, `commandSafety` or an `ai:*` IPC channel, it is a leftover — delete it,
don't restore it.

Two consequences worth knowing:

- **`webviewTag` is now `false`** in `main.js`. It existed only for the assistant's embedded
  `<webview>`. Don't turn it back on without a reason.
- **Old installs have AI provider API keys sitting in plaintext** in `settings.json`.
  `store-service._purgeAiCredentials()` drops the whole `ai` block the first time settings are read
  and rewrites the file, and `saveSettings()` does `delete merged.ai` unconditionally so nothing can
  put it back — including an imported backup from an older version. Don't remove either guard.

### Sync backend

Termilab syncs against a service on the user's own server, reachable at
`https://termilab.rhinlab.com`. **Its source lives in `server/` in this repo** and is deployed to
`/home/contenedores/termilab` on that host; `server/README.md` documents the endpoints.

Client and server share a protocol that is not versioned or negotiated, so **a change on one side
is a change on both**. They are in one repo for exactly that reason — keep them in the same commit
when the contract moves. Deploying is copying `server/` to the host (minus `.env` and `data/`) and
running `docker compose up -d --build`; the API applies its own migrations on boot.

Three things about it shape the client:

- **The app never sees a Google token.** It opens a browser, polls `/auth/poll`, and receives a
  device token minted by the sync API. Tokens are stored server-side as hashes and are revocable per
  device via `/v1/devices`.
- **Sync is delta-based on a server cursor**, and deletes are tombstones. A client that has been
  offline for weeks catches up with `GET /v1/sync?since=<cursor>`; it must honour `deleted: true`
  rows or it will resurrect objects the user removed elsewhere.
- **SSH private keys are end-to-end encrypted before they leave the machine.** The server stores
  opaque `ciphertext` + `nonce` and cannot read them; everything else syncs as plaintext JSON. The
  master key lives in the OS keychain and reaches a new device by pairing: the six digits the user
  compares are **derived from both devices' ephemeral public keys**, never generated by the server,
  so a server that swapped a key would make the digits disagree.

### Remote access (web mirror)

Settings → Remote access serves the app to a browser on the owner's tailnet, as a shared mirror of this
PC's tabs and sessions. Code in `electron/web/`; browser bundle from `vite.web.config.js` into `dist-web/`.

- **Tailscale is the only way in, and Linux only.** The server listens on `127.0.0.1:<serve port + 1>`
  (7444 by default, host hard-coded, `server.address()` checked); `tailscale serve --https=<port>
  http://127.0.0.1:<port+1>` (a child process run by `serve-guard.js`, dies with the app) is the sole
  entry, and auth trusts its `Tailscale-User-Login` header. Don't add a bind option.
- **Why TCP and not a unix socket:** it used to be a 0600 socket, but `tailscale serve` to a socket or
  path needs root even for the operator (`401 Unauthorized: must be root, or be an operator and able to
  run 'sudo tailscale' to serve a path or Unix socket`, Tailscale 1.104). A loopback port only needs
  the operator. Don't go back to the socket.
- **The peer-uid check is what makes loopback TCP safe.** Any local process could connect and forge
  that header, so `server.js` drops, on `connection` and before a byte is parsed, every socket whose
  peer is not owned by uid 0 (tailscaled), looked up in `/proc/net/tcp` + `tcp6` (`peer-uid.js`; only
  ESTABLISHED lines, TIME_WAIT reports uid 0 for anyone). Not found = refused. A tailscaled that is not
  root (userspace mode as a user) gets `tailscaled-not-root` and nothing is served. Mac/Windows have no
  equivalent check, so the feature is refused there in main, not only in the UI.
- **Test mode:** `TERMILAB_TEST_WEB_PEER_ROOT=1` (env only, ignored when `app.isPackaged`) takes every
  peer for uid 0, so the e2e proxy can stand in for tailscaled. Never wire it to a setting.
  `check-web.js` injects `peerUid` instead, and also tests the real `/proc` path (own uid → refused).
- **The browser runs the real `electron/preload.js`** over `electron/web/electron-stub.js` (WebSocket).
  `gateway.js` has a channel allow-list and redacts secrets; a new IPC channel is NOT exposed to the web
  until added there. Each browser is a virtual webContents (id ≥ 1000000) in `window-registry`.
- **A browser never owns a session.** It joins as a viewer (`session:join`), output fans out in main
  (the keeper takes one client only — never a second attach). Tab changes from the web are
  `mirror:command`s executed by the PC renderer. The pty size follows the last client that typed in,
  clicked or focused that pane (`session:conduct`, `session:size`, `session:conductor`; xterm's
  automatic replies never count). A client that does not conduct keeps the pty's cols/rows and scales
  its xterm to fit (CSS transform) — only while someone else conducts, never with the web off.
- **Layout is per client:** the browser takes the PC's pane *structure*; divider ratios and Arrange
  panes are its own (`mergeMirrorLayouts`), kept until the PC's structure changes. Under 720 px the
  web shows one pane at a time with chips. The agent state shown in the web is the PC's (`agent` in
  `mirror:report`), not the browser's own scan.
- Approvals (destructive agent commands, new host keys) go to every client; first answer wins.

### One Termilab per userData

`app.requestSingleInstanceLock()` is not enough on Linux: its `SingletonSocket`/`SingletonCookie` live in
`/tmp/scoped_dir*/`, and systemd-tmpfiles deletes them after 30 days untouched, so a later launch takes the
lock and runs a second main on the same userData (web mirror and MCP stay with the old one). So the primary
also probes `<userData>/agent.sock` at startup (`electron/single-instance.js`): a Termilab answering there gets
agent op `app.show` and this launch quits before any window. The primary also touches those temp files every
6 h. POSIX only (the Windows pipe is per user, not per userData). Checks: `TERMILAB_CHECK_ONLY=SI`.

### Local terminals on Windows

With "Keep sessions alive" on, each local shell runs in its own keeper process (`electron/keeper/win/daemon.js`,
client `win-keeper.js`, same interface as `local-keeper.js`), so it survives closing or updating Termilab.

- The keeper runs on a copy of our Electron in `%LOCALAPPDATA%\.termilab-keeper\runtime-*` (~200 MB), named
  `termilab-keeper.exe`: the installer ends whatever runs from Termilab's folder. Don't run it in place.
- Changing `daemon.js` makes a new runtime; sessions already running keep the old code. An incompatible
  protocol change must bump `PROTO` (old sessions then refuse to attach).
- The pipe name is random and every connection sends the token of `<userData>/keeper/<id>.json` first.
- Checks: `TERMILAB_CHECK_ONLY=WK`.

Nothing survives a power-off. For that, `shell-memory.js` saves per tab (in `workspace.json`) the shell's folder
and the Claude Code conversation running in it; the new shell starts there and the pane offers **Resume** (it
never runs on its own).

- The folder comes from `OSC 9;9`, added to cmd.exe's `PROMPT`. `TerminalView` must keep ignoring `9;9`: any
  other OSC 9 is an agent notification and chimes.
- The conversation comes from `~/.claude/sessions/<pid>.json` + process ancestry, a Claude Code internal: if
  a version changes it, tabs just stop offering Resume.
- Uninstalling ends the kept sessions and deletes the runtime (`build/installer.nsh`); an update must not
  (`isUpdated`).
- A command typed into a local Windows tab is cmd.exe syntax (`cd /d "..."`), over SSH it is sh.
- Checks: `TERMILAB_CHECK_ONLY=SM`. The full `check-main.js` assumes Linux and does not finish on Windows.

### Build pipeline quirk

`vite.config.js` builds `electron/main.js` and `electron/preload.js` into `dist-electron/`, but
nothing loads them: `package.json` `main` points at `electron/main.js`, `main.js` resolves preload as
`__dirname/preload.js`, and electron-builder's `files` list ships `electron/**/*` without
`dist-electron`. Both dev and packaged builds run the CommonJS sources directly. Editing
`dist-electron/` output has no effect.

Native modules (`ssh2`, `node-pty`) are marked external in the Vite config and rebuilt against
Electron's ABI by the `postinstall` hook.

## Roles (subagents)

Delegate with Task/Agent. Each role reads this file plus its own
`.claude/roles/<role>.md` on birth, and must write and commit that memory file
before delivering.

| Role | Use it for | Not for |
|---|---|---|
| `roles:explorador` | "Where is X", "how does Y work" — read-only, keeps search out of the orchestrator's context | Anything that changes a file |
| `roles:dev-backend` | The main process: services, IPC handlers, ssh2/node-pty/sftp, JSON persistence | The renderer |
| `roles:dev-frontend` | The renderer: React components, `AppContext`, terminal views | Main-process logic |
| `roles:disenador` | Design tokens in `index.css`, dark/light parity, terminal color schemes | Features |
| `empaquetador` | electron-builder config, native module ABI, universal binaries, signing, the update channel | App logic or UI |

`empaquetador` is defined locally in `.claude/agents/`, so it exists only in
this project; the other four come from the `roles` plugin.

**Main is CommonJS, the renderer is ESM, and neither can import the other.** If a
constant has to exist on both sides it gets duplicated, and whoever is given that
task owns *both* copies. Never split a duplicated pair between two roles: the
halves drift silently and nothing in the build catches it.

## Releasing

**Testing a build locally:** a `.deb` with the same version as the published release gets overwritten
by the updater on the next Quit (it installs the release it already downloaded). Install test builds
only after the update is applied, or bump the version first. With remote access on, closing the window
only hides it: restart with Settings → Quit Termilab.

**Agents never open a real Claude Code or Codex UI in tests**: Codex's "Update now" prompt once broke the
owner's global install. Use screen fixtures (`scripts/lib/fixtures/talk`).

`electron-updater` checks GitHub Releases on startup (5s delay) and surfaces the result in
Settings → About. In dev the updater IPC handlers are registered as stubs so that panel doesn't
crash. Publishing: bump `version` in `package.json`, build, then `gh release create` with the
artifacts from `release/`. For Linux that is **four files**: `Termilab-<v>.AppImage`,
`termilab_<v>_amd64.deb`, `termilab-<v>.pacman` and `latest-linux.yml` (one yml lists all three
packages; each install picks its own by extension). Leave one out and that format silently stops
updating.

**Before uploading, run `node scripts/check-package-perms.js`.** electron-builder copies file modes from
disk, and a build under umask 077 shipped 1.16.1 with `app.asar` 0600 root: the installed app could not
read itself and every user lost Termilab after updating. The build scripts force `umask 022`; the gate
catches anything else.

Each Linux package carries `resources/package-type` (`deb` / `pacman`; the AppImage has none), and
that file alone decides which updater class runs: `DebUpdater` → `dpkg -i`, `PacmanUpdater` →
`pacman -U`, both through a pkexec password prompt, then relaunch. **Keep the `.pacman` extension**:
`PacmanUpdater` finds its asset in the yml by that suffix, so renaming it to `.pkg.tar.zst` breaks
the match. Building the pacman target needs `bsdtar` on `PATH` (Debian/Ubuntu: `libarchive-tools`).

### Android (same release as desktop)

`npm run android:apk` builds the signed arm64 APK and its feed into `release/`:
`Termilab-<v>-android-arm64.apk` + `latest-android.json` `{version, versionCode, file, sha256, size}`.
Upload **both** to the same GitHub release as the desktop artifacts: the app fetches
`releases/latest/download/latest-android.json` 5 s after launch (and from Settings → About),
404 = up to date. versionCode = `major*1e6 + minor*1e3 + patch` of `package.json` — minor and
patch must stay ≤ 999. The script fails on an unsigned or debug-signed APK and checks
`apksigner`, `zipalign -c -P 16` and the 16 KB LOAD alignment of every `.so`.

Signing: `mobile/android/app/build.gradle` reads env `TERMILAB_KEYSTORE_FILE` +
`TERMILAB_KEYSTORE_PASSWORD` (+ `TERMILAB_KEY_ALIAS`, `TERMILAB_KEY_PASSWORD`), else a
`keystore.properties` from `TERMILAB_KEYSTORE_PROPERTIES`, `~/.termilab-signing/`, or
`mobile/android/` (gitignored). The keystore is `~/.termilab-signing/termilab-release.jks` (kept out of `~/.config/termilab/`, which is the desktop app's `userData`).

> **Lose the keystore (or its password) and no installed Termilab can ever update again**:
> Android refuses an update signed with another key, so every user would have to uninstall
> (losing local data) and reinstall. Back up `termilab-release.jks` **and**
> `keystore.properties` to the owner's password manager and to an offline copy. Never commit
> them, never print the password.

The `updateTest` build type (release + debuggable, `TERMILAB_BUILD_TYPE=updateTest`) exists
only to test the updater end to end with `am start ... --es TERMILAB_UPDATE_URL <feed>`;
release builds ignore that extra. Never publish an `updateTest` APK.
