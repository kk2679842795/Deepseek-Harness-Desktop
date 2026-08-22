/**
 * The desktop shell's Electron main process: acquire the single-instance lock,
 * start the harness sidecar (`dsh --profile web`) on a reserved loopback port,
 * wait for its readiness probe, then load the window over that origin. Owns
 * window lifecycle, external-link handoff, sidecar crash restart, and graceful
 * quit. The renderer is the shipped web UI unchanged; a minimal preload bridge
 * reports the in-app theme so the native window chrome follows it. The
 * native-dialog seam arrives with the IPC carrier (see the desktop-shell Agent
 * Note).
 * @module @deepseek-ai/dsh-desktop/main
 */

import { createWriteStream } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { WriteStream } from 'node:fs'
import { app, BrowserWindow, dialog, ipcMain, Menu, nativeTheme, session, shell } from 'electron'
import type { MenuItemConstructorOptions, WebContents } from 'electron'
import { SidecarController } from './sidecar/controller.ts'
import { planSidecarSpawn, SIDECAR_HOST } from './sidecar/paths.ts'
import { pickFreePort } from './sidecar/ports.ts'
import { PROBE_ABORTED, waitForSidecar } from './sidecar/probe.ts'

/** Probe cadence while waiting for the sidecar's RPC route. */
const PROBE_INTERVAL_MS = 250
/**
 * Startup budget before the shell gives up and reports the failure. Cold boots
 * can run well over 30 seconds — the dev sidecar warms the whole profile
 * through tsx from source, and a freshly installed packaged payload hits
 * real-time antivirus scanning on first launch — so both modes share a
 * generous budget (see the run-after-install note).
 */
const PROBE_TIMEOUT_MS_DEV = 120_000
const PROBE_TIMEOUT_MS_PACKAGED = 120_000
/** POSIX stop budget: time the sidecar gets to flush before SIGKILL. */
const STOP_GRACEFUL_MS = 5000
/** Cooldown before restarting a crashed sidecar, so a crash loop stays visible. */
const RESTART_DELAY_MS = 1000
/** Consecutive failed (re)starts tolerated before the shell gives up. */
const MAX_CONSECUTIVE_START_FAILURES = 3
/** Default window size; the web UI is a desktop-scale layout. */
const WINDOW_DEFAULT_SIZE = { width: 1440, height: 900 } as const
/** Window background matching the web UI's dark base token. */
const BG_DARK = '#151517'
/** Window background matching the web UI's light base token. */
const BG_LIGHT = '#ffffff'
/** Directory of the running main bundle; the preload ships beside it. */
const LIB_DIR = dirname(fileURLToPath(import.meta.url))

/** Single controller instance for the whole application run. */
const sidecar = new SidecarController()
/** Aborted once quit begins, so in-flight startup work stops waiting. */
const quitSignal = new AbortController()

let mainWindow: BrowserWindow | undefined
let sidecarPort = 0
let sidecarOrigin = ''
/** Log stream for the packaged sidecar; dev inherits the shell's stdio instead. */
let sidecarLog: WriteStream | undefined
let quitting = false
let booted = false
/** Restart attempts that have not yet been rewarded by a successful probe. */
let consecutiveStartFailures = 0

/** This mode's probe budget: source boots are slow, packaged boots are not. */
function probeTimeoutMs(): number {
  return app.isPackaged ? PROBE_TIMEOUT_MS_PACKAGED : PROBE_TIMEOUT_MS_DEV
}

/**
 * Report an unrecoverable failure and quit. During quit the dialog is skipped:
 * the quit itself already cancelled whatever failed.
 * @param message - the human-readable failure description.
 */
function fatal(message: string): void {
  if (quitting) {
    app.quit()
    return
  }
  dialog.showErrorBox('DeepSeek Harness', message)
  quitting = true
  quitSignal.abort()
  app.quit()
}

/**
 * Open an append stream and wait for its file descriptor: a spawn stdio entry
 * needs the fd, and `createWriteStream` opens asynchronously.
 * @param path - the log file path.
 * @returns the opened stream.
 */
function openAppendStream(path: string): Promise<WriteStream> {
  return new Promise((resolve, reject) => {
    const stream = createWriteStream(path, { flags: 'a' })
    stream.once('open', () => { resolve(stream) })
    stream.once('error', reject)
  })
}

/**
 * Resolve the sidecar stdio wiring: dev inherits the shell's console; the
 * packaged app appends both streams to a log file under userData.
 * @returns the stdio options for the sidecar spawn.
 */
async function sidecarStdio(): Promise<'inherit' | ['ignore', WriteStream, WriteStream]> {
  if (!app.isPackaged) return 'inherit'
  const userData = app.getPath('userData')
  await mkdir(userData, { recursive: true })
  sidecarLog = await openAppendStream(join(userData, 'sidecar.log'))
  return ['ignore', sidecarLog, sidecarLog]
}

/**
 * Start (or restart) the sidecar and wait for readiness. A failed probe counts
 * toward the consecutive-failure budget; a success resets it.
 * @throws when the probe times out (the caller decides between retry and fatal).
 */
async function startSidecar(): Promise<void> {
  const plan = planSidecarSpawn({
    packaged: app.isPackaged,
    appPath: app.getAppPath(),
    resourcesPath: process.resourcesPath,
    port: sidecarPort,
  })
  const child = sidecar.spawnSidecar({
    command: plan.command,
    args: plan.args,
    cwd: plan.cwd,
    env: process.env,
    stdio: await sidecarStdio(),
  })
  child.once('error', (error) => {
    fatal(`starting the harness sidecar failed: ${error.message}`)
  })
  await waitForSidecar({
    port: sidecarPort,
    intervalMs: PROBE_INTERVAL_MS,
    timeoutMs: probeTimeoutMs(),
    signal: quitSignal.signal,
  })
  consecutiveStartFailures = 0
}

/**
 * Whether quit has begun. Read through a function because the awaited
 * restart flow re-checks quit after awaits: control-flow analysis narrows a
 * direct property read to its pre-await value and would flag the re-check as
 * always false, while the abort can land during any await.
 */
function isQuitting(): boolean {
  return quitSignal.signal.aborted
}

/**
 * React to a sidecar crash: restart it on the same port after a cooldown and
 * reload the window — session history lives on disk, so the view rebuilds from
 * `session.list`. A crash loop gives up and reports.
 * @param code - the crashed child's exit code.
 */
async function handleUnexpectedExit(code: number | null): Promise<void> {
  if (isQuitting()) return
  consecutiveStartFailures += 1
  if (consecutiveStartFailures > MAX_CONSECUTIVE_START_FAILURES) {
    fatal(`the harness sidecar keeps crashing (exit code ${code === null ? 'signal' : String(code)}); `
      + `see ${sidecarLog !== undefined ? String(sidecarLog.path) : 'the dev console'} for details`)
    return
  }
  await delay(RESTART_DELAY_MS)
  if (isQuitting()) return
  try {
    await startSidecar()
    mainWindow?.webContents.reload()
  } catch (error) {
    if (isQuitting()) return
    fatal(`restarting the harness sidecar failed: ${String(error)}`)
  }
}

/**
 * Route http(s) links to the desktop browser. Anything the web UI renders as
 * an external link leaves the sidecar origin, and the window must stay on the
 * application's own origin.
 * @param url - the link target.
 */
async function openExternal(url: string): Promise<void> {
  const parsed = new URL(url)
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return
  await shell.openExternal(url)
}

/**
 * Keep one window's navigation on the sidecar origin: in-app navigations pass,
 * anything else is cancelled and handed to the desktop browser.
 * @param contents - the window's web contents.
 */
function confineNavigation(contents: WebContents): void {
  contents.setWindowOpenHandler(({ url }) => {
    void openExternal(url)
    return { action: 'deny' }
  })
  contents.on('will-navigate', (event, url) => {
    if (new URL(url).origin === sidecarOrigin) return
    event.preventDefault()
    void openExternal(url)
  })
}

/**
 * Project a renderer-resolved theme onto the native window chrome: the OS
 * title-bar/menu-bar palette follows `nativeTheme`, and the window background
 * matches the web UI's base token so theme toggles never flash a mismatched
 * frame. The renderer owns the decision — this only mirrors it.
 * @param theme - the theme the renderer reported (`dark` or `light`).
 */
function applyTheme(theme: 'dark' | 'light'): void {
  const dark = theme === 'dark'
  nativeTheme.themeSource = dark ? 'dark' : 'light'
  const background = dark ? BG_DARK : BG_LIGHT
  for (const window of BrowserWindow.getAllWindows()) window.setBackgroundColor(background)
}

/**
 * Create the application window over the sidecar origin.
 * @returns the created window.
 */
function createWindow(): BrowserWindow {
  const window = new BrowserWindow({
    width: WINDOW_DEFAULT_SIZE.width,
    height: WINDOW_DEFAULT_SIZE.height,
    show: false,
    title: 'DeepSeek Harness',
    backgroundColor: nativeTheme.shouldUseDarkColors ? BG_DARK : BG_LIGHT,
    webPreferences: {
      preload: join(LIB_DIR, 'preload.cjs'),
      sandbox: true,
      contextIsolation: true,
    },
  })
  window.once('ready-to-show', () => { window.show() })
  confineNavigation(window.webContents)
  void window.loadURL(sidecarOrigin)
  return window
}

/**
 * Install the application menu: role-based defaults keep platform conventions
 * (Edit shortcuts, reload, devtools) without custom items.
 */
function installMenu(): void {
  const template: MenuItemConstructorOptions[] = [
    { role: 'appMenu' },
    { role: 'fileMenu' },
    { role: 'editMenu' },
    { role: 'viewMenu' },
    { role: 'windowMenu' },
  ]
  Menu.setApplicationMenu(Menu.buildFromTemplate(template))
}

/**
 * Plain sleep between restart attempts.
 * @param ms - how long to wait.
 */
function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms)
  })
}

/**
 * Application boot. Deliberately NOT top-level awaits: Electron withholds the
 * `ready` event until the ESM main module finishes evaluating, so a top-level
 * `await app.whenReady()` would deadlock the module against the event it
 * awaits. A plain async function keeps evaluation synchronous to completion.
 */
async function boot(): Promise<void> {
  if (!app.requestSingleInstanceLock()) {
    app.quit()
    return
  }

  app.on('second-instance', () => {
    const window = mainWindow
    if (window === undefined) return
    if (window.isMinimized()) window.restore()
    window.focus()
  })

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit()
  })

  app.on('activate', () => {
    if (quitting || !booted || BrowserWindow.getAllWindows().length > 0) return
    mainWindow = createWindow()
  })

  app.on('before-quit', (event) => {
    if (quitting) return
    quitting = true
    quitSignal.abort()
    event.preventDefault()
    void sidecar.stop({ gracefulTimeoutMs: STOP_GRACEFUL_MS })
      .finally(() => {
        sidecarLog?.end()
        app.quit()
      })
  })

  await app.whenReady()

  // The renderer resolves its own theme (preference + prefers-color-scheme)
  // and reports the result; the shell mirrors it onto the native chrome.
  ipcMain.on('dsh-desktop:theme', (_event, theme: unknown) => {
    if (theme === 'dark' || theme === 'light') applyTheme(theme)
  })

  // The app's own traffic never leaves the loopback, so the session bypasses
  // every proxy: a machine-level proxy (common on restricted networks) must not
  // sit between the window and the sidecar origin.
  await session.defaultSession.setProxy({ mode: 'direct' })

  sidecarPort = await pickFreePort()
  sidecarOrigin = `http://${SIDECAR_HOST}:${String(sidecarPort)}`
  sidecar.onUnexpectedExit((code) => {
    void handleUnexpectedExit(code)
  })

  try {
    await startSidecar()
  } catch (error) {
    if (!(error instanceof Error && error.message === PROBE_ABORTED)) {
      fatal(`the harness sidecar did not start: ${String(error)}`)
    }
    app.quit()
    return
  }

  if (!quitting) {
    installMenu()
    booted = true
    mainWindow = createWindow()
  }
}

void boot().catch((error: unknown) => {
  fatal(`the desktop shell failed to boot: ${String(error)}`)
})
