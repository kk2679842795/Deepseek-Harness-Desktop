# `@deepseek-ai/dsh-desktop`

English | [中文](README.zh.md)

The Electron desktop shell for DeepSeek Harness: it spawns the harness web sidecar (`dsh --profile web`) as a child process on a reserved loopback port, waits for its readiness probe, and renders the shipped web UI in a desktop window. [`src/main.ts`](src/main.ts) owns window lifecycle, single-instance locking, external-link handoff, sidecar crash restart, and graceful quit; [`src/sidecar/`](src/sidecar/) owns port reservation, launch-plan resolution (dev source entry vs packaged payload), the readiness probe, and the sidecar process controller.

## Run in dev mode

```sh
pnpm run dev:desktop
```

The script builds the Electron main bundle, then launches Electron against `apps/desktop`. The main process spawns the sidecar from source (`node --import tsx/esm apps/cli/src/bin.ts --profile web --host 127.0.0.1 --port <free>`), so no payload assembly is needed. The web frontend must be built once (`pnpm run build:web`) — the sidecar serves `apps/web/dist`. First source-mode boots can take over a minute on machines with real-time antivirus scanning; the dev probe budget is 120 seconds for exactly that reason.

Network-restricted machines may need the Electron binary mirror before `pnpm install`:

```sh
ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/ pnpm install
```

## Package the application

```sh
pnpm run build
pnpm run assemble:desktop-sidecar   # Node runtime + CLI production closure -> apps/desktop/.sidecar
pnpm --filter @deepseek-ai/dsh-desktop run dist   # electron-builder: NSIS (win), dmg (mac)
```

[`scripts/assemble-sidecar.mjs`](scripts/assemble-sidecar.mjs) deploys the sidecar runtime closure with pnpm (`--prod`, hoisted, links materialized to real files) from the dependency-only deploy root [`sidecar-runtime/`](sidecar-runtime/package.json) — the same technique as the Python runtime. Because `auto-install-peers=false` drops the Service Definition packages that ride as peers, the script then completes the deployed closure mechanically: every peer of a deployed package that exists as a workspace package is copied in (registry peers like `react` stay absent — the browser bundles live in `apps/web/dist`, and client node halves never import them). It downloads the pinned Node runtime (checksum-verified from nodejs.org; `DSH_NODE_DIST_MIRROR` overrides the distribution root), smoke-runs `dsh --version` with the payload's own Node, and finally restores the workspace's full development state — the legacy deploy otherwise leaves node_modules marked for a production-only "repair" that the next `pnpm run` would apply by pruning devDependencies. electron-builder copies `.sidecar` into `extraResources` — outside asar, because native `.node` addons and child-process paths do not work through the asar virtual filesystem.

## Architecture

The shell keeps the two-process model of the [desktop-shell Agent Note](../../.agents/notes/implemented/architecture/2026-08-22-desktop-shell-electron-sidecar.md): Electron owns windows and process lifetime, the harness sidecar owns everything else, and the window talks to the sidecar over loopback HTTP/WebSocket exactly like a browser does. The renderer is the shipped web UI unchanged — a minimal preload bridge mirrors the in-app theme so the window background follows it (the native frame keeps the system theme, which is what the web UI's default `system` preference tracks anyway). Session data lives in `$DSH_HOME` (default `~/.dsh`), shared with the CLI.

Behavior details worth knowing:

- **Readiness**: the main process polls `POST /api/host.describe` (a minimal `client-request` envelope over `node:http`) until it answers 2xx, then `loadURL`s the origin. The probe stays on the plain Node socket stack, independent of any system proxy.
- **Crash recovery**: an unexpected sidecar exit triggers a same-port restart after a one-second cooldown, then a window reload; session history lives on disk, so the view rebuilds. Three consecutive failed restarts give up with an error dialog.
- **Quit**: `before-quit` stops the sidecar first — SIGTERM→SIGKILL on POSIX; on Windows a tree-wide `taskkill /T /F`, because Node maps every signal to an ungraceful TerminateProcess there and the durability layer (SQLite WAL, append-only session logs) owns crash consistency.
- **Packaged sidecar logs** go to `<userData>/sidecar.log`; dev inherits the shell's console.
