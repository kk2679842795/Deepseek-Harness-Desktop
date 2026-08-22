# Agent Note: Desktop shell as Electron + sidecar — two processes, one loopback origin

Status: implemented

English | [中文](2026-08-22-desktop-shell-electron-sidecar.zh.md)

## Problem

The repository needed a distributable desktop application for the harness web UI, in the shape of Codex-class desktop products: a window, chat-driven tasks, local tool execution, approval interaction, and session history. The web UI, RPC protocol, persistence, and approval flow already existed and were test-covered (`apps/web`, `packages/host/apiproxy`, `packages/session`); what was missing was the shell that turns the browser surface into a desktop product without rewriting any layer.

The constraints that shaped the problem: the harness requires Node `^22.19 || >=24` (including `node:sqlite`); `node-pty` ships native addons tied to the running Node ABI; agent crashes must not take the UI down; and the GUI layering note ([2026-07-19](2026-07-19-gui-layering-and-rpc-protocol.md)) had already reserved the Electron client as "another `doFetch` subclass", deferring the IPC carrier.

## Decision

A new application `apps/desktop` (`@deepseek-ai/dsh-desktop`) is an Electron shell over an unchanged harness: the main process reserves a free loopback port, spawns `dsh --profile web --host 127.0.0.1 --port <port>` as a child process, polls `POST /api/host.describe` (a minimal `client-request` envelope) until it answers 2xx, and only then `loadURL`s the origin. The renderer is the shipped web UI with zero Electron integration — v1 exposes no API surface to the page, but does mount one minimal preload bridge that mirrors the in-app theme (a `data-ds-dark-theme` body attribute) to the main process so the window background follows it. The shell never touches `nativeTheme`, because that would feed the theme back into the renderer's `prefers-color-scheme` media query and loop; the native frame keeps the system theme. Existing packages are untouched; the shell is purely a new client form and distribution shell, following the layering note's "apps hold the assemblies" rule.

### Process model and lifecycle

- **Port ownership**: the shell picks the port (`net` listen on 0, read, release) and passes it explicitly with `--port`; the sidecar never reports back. The same port is reused across sidecar restarts, so the window can simply reload.
- **Readiness**: `POST /api/host.describe` over `node:http`, deliberately not `fetch` — the probe stays on the plain Node socket stack, independent of the Chromium network service and any system proxy. Dev boots (tsx from source) get a 120-second probe budget because real-time antivirus scanning can push source boots past 30 seconds; the packaged payload boots in seconds and keeps 30.
- **Crash recovery**: an unexpected exit restarts the sidecar on the same port after one second and reloads the window — session history lives on disk, so the view rebuilds from `session.list`. Three consecutive failed restarts give up with an error dialog.
- **Quit**: `before-quit` stops the sidecar before the app exits. POSIX gets the SIGTERM→SIGKILL ladder; Windows gets a tree-wide `taskkill /T /F`, because Node maps every signal to an ungraceful TerminateProcess there and a bare kill orphans the sidecar's own children. The durability layer (SQLite WAL, append-only session logs) owns Windows crash consistency; a Job-Object-based tree guarantee remains future work.
- **Packaged identity**: the shell forces `session.setProxy({ mode: 'direct' })` — the app's own traffic never leaves the loopback, so no machine proxy may sit between the window and the sidecar origin.

### Two launch paths

`planSidecarSpawn` resolves one launch plan per mode. Dev spawns `node --import tsx/esm apps/cli/src/bin.ts` with the repository root as cwd (`pnpm run dev:desktop` builds the main bundle first). The packaged app spawns `<resources>/sidecar/node/<binary>` against `<resources>/sidecar/app/node_modules/@deepseek-ai/dsh/lib/bin.js`, where `apps/desktop/scripts/assemble-sidecar.mjs` has deployed the runtime closure from the dependency-only deploy root `apps/desktop/sidecar-runtime` (pnpm deploy `--legacy --prod --config.node-linker=hoisted`, links materialized to real files — the same technique as the Python runtime). Because `auto-install-peers=false` drops the Service Definition packages that ride as peers, the script completes the deployed closure mechanically: every peer of a deployed package that exists as a workspace package is copied in, while registry peers (`react`) stay absent — the browser bundles live in `apps/web/dist` and client node halves never import them. The script adds a checksum-verified Node runtime (pinned `v24.19.0`, `DSH_NODE_DIST_MIRROR` for restricted networks), smoke-runs `dsh --version` with the payload's own Node, and finally restores the workspace's full development state: the legacy deploy leaves node_modules marked for a production-only "repair" that the next `pnpm run` would apply by pruning devDependencies, so the assembly heals it with one plain `pnpm install`. The payload rides in electron-builder `extraResources`, outside asar, because native `.node` addons and child-process paths do not work through the asar virtual filesystem.

### Engineering integration

The package joins the workspace the way the other apps do: release member of the `dsh` family (version-shared, npm tarball carries only `lib/*.js` — the assembled sidecar payload is an install artifact, never npm content); one project reference from `tsconfig.host.json` with its tests in the host aggregate's include; a package-local `tsdown.config.ts` bundling `lib/types/main.js` into the single `lib/main.js` entry (electron external); knip entries for `src/main.ts`, the assembly script, and the specs, with the deploy root ignored like `python/sdk-runtime`. Two install gates changed: `allowBuilds` admits `electron` (its script downloads the runtime binary) and denies `electron-winstaller` (Squirrel target never built). `minimumReleaseAgeExclude` carries the pinned Electron version.

## Testing

Keyless unit suites cover the sidecar spine (`apps/desktop/tests/`): port reservation, probe behavior against real loopback listeners (late bind, non-2xx, deadline, abort), launch-plan resolution for both modes including the loud-failure paths, and the controller's tracking, stop ladder, and crash notification with both stubbed and real child processes. Both flows were verified end to end on Windows. Dev: spawn → probe → window load, manual sidecar kill → same-port restart → window reload, and window close → exit with no leftover node processes. Packaged: the assembled payload boots standalone (its own Node runs the deployed CLI, the probe and the frontend answer 200), and the electron-builder `win-unpacked` app opens the window over its sidecar origin and exits cleanly with no leftover processes.

## Consequences

The desktop product exists with zero changes to any existing package, at the cost of a second runtime in the installer (~200–250 MB with Electron and the Node sidecar) and a Windows stop path that is forceful by design. The loopback webserver stays (no IPC carrier yet), so the exposure surface is "anything on this machine can reach the port" — the web-app bundle already refuses to bind `0.0.0.0`, and the carrier migration path stays open through `AbstractApiClient`'s transport seam. Dev-mode source boots can be slow under antivirus scanning, which the 120-second budget absorbs but every developer feels. Signing, notarization, auto-update, a Linux desktop build, and the native directory-picker provider seam remain future work.

## Alternatives considered

### Why not Tauri + sidecar?

The harness is a Node process, so any shell must ship a Node runtime regardless; Tauri's smaller download stops mattering next to the sidecar's Node, while its Rust toolchain is a net-new cost for this repository.

### Why not run the harness in-process inside Electron?

Node version coupling (the harness requires `^22.19 || >=24` with `node:sqlite`; Electron embeds its own Node), `node-pty` would need rebuilding per Electron ABI, and an agent crash would take the whole window down. The sidecar isolates crashes to a restartable child.

### Why not an IPC carrier (the layering note's target form) in v1?

The IPC carrier replaces only `doFetch`, but the shipped web UI is a browser application served over HTTP; v1 keeps the localhost webserver (which already refuses `0.0.0.0`) and buys a zero-change shell. The transport seam stays open for the migration.

### Why not report the bound port from the sidecar?

That needs a machine-readable readiness signal in the web-app bundle (a ~ten-line change plus keyless snapshot). Passing `--port` explicitly from the shell keeps existing packages at zero changes; the signal remains an optional optimization.

### Why a modal `showErrorBox` for fatal failures?

A desktop application must surface startup failures to a person who may not be watching a console. The dialog blocks quit until acknowledged — annoying in unattended scenarios, but silent death is worse.

### Why not bundle the sidecar into the asar archive?

Native `.node` addons cannot load from the asar virtual filesystem, and the sidecar's own children need real paths. `extraResources` is electron-builder's designated seat for exactly this payload.
