/**
 * Sidecar launch-plan resolution: the one place that knows where the harness
 * entry lives in each mode. Dev spawns the repository's source entry through
 * tsx; the packaged app spawns the assembled extraResources payload (Node
 * runtime + the CLI's production closure). Both plans drive the same
 * `--profile web` invocation with an explicit loopback bind and port.
 * @module @deepseek-ai/dsh-desktop/sidecar/paths
 */

import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'

/** The loopback host the sidecar is told to bind. */
export const SIDECAR_HOST = '127.0.0.1'

/**
 * The Node executable's path inside the assembled sidecar payload, per
 * platform. Windows ships the bare `node.exe`; POSIX platforms ship the
 * archive's `bin/node` with its `lib/` tree beside it.
 * @param platform - the process platform the payload was assembled for.
 * @returns the path relative to the sidecar payload root.
 */
export function nodeExecutableRelativePath(platform: NodeJS.Platform): string {
  return platform === 'win32' ? join('node', 'node.exe') : join('node', 'bin', 'node')
}

/** One fully resolved sidecar launch plan. */
export interface SidecarSpawnPlan {
  /** Executable to run: `node` from PATH in dev, the payload's Node when packaged. */
  readonly command: string
  /** Arguments for the executable, ending in the web-profile flags. */
  readonly args: readonly string[]
  /** Working directory for the sidecar process. */
  readonly cwd: string
}

/** Inputs {@link planSidecarSpawn} resolves from Electron. */
export interface SidecarPlanOptions {
  /** Electron's `app.isPackaged`. */
  readonly packaged: boolean
  /** Electron's `app.getAppPath()` — the apps/desktop directory in dev. */
  readonly appPath: string
  /** Electron's `process.resourcesPath` — the extraResources parent when packaged. */
  readonly resourcesPath: string
  /** The port handed to the sidecar through `--port`. */
  readonly port: number
}

/** The web-profile flags every plan ends with. */
function webProfileArgs(port: number): string[] {
  return ['--profile', 'web', '--host', SIDECAR_HOST, '--port', String(port)]
}

/**
 * Resolve the dev plan: spawn the repository's CLI source entry through tsx,
 * with the repository root as working directory so profile boot resolves its
 * shipped config and the launcher's own module resolution stays intact.
 * @param options - Electron facts plus the reserved port.
 * @returns the launch plan.
 * @throws when the source entry is absent (the app is not running from a repository checkout).
 */
function planDevSpawn(options: SidecarPlanOptions): SidecarSpawnPlan {
  const repoRoot = resolve(options.appPath, '..', '..')
  const cliEntry = join(repoRoot, 'apps', 'cli', 'src', 'bin.ts')
  if (!existsSync(cliEntry)) {
    throw new Error(
      `desktop: dev sidecar entry ${cliEntry} does not exist — the desktop shell must run `
      + 'from a repository checkout (launch it with pnpm dev:desktop)',
    )
  }
  return {
    command: 'node',
    args: ['--import', 'tsx/esm', cliEntry, ...webProfileArgs(options.port)],
    cwd: repoRoot,
  }
}

/**
 * Resolve the packaged plan: run the assembled payload's Node against the
 * deployed dsh CLI's built entry, with the payload's app directory as working
 * directory.
 * @param options - Electron facts plus the reserved port.
 * @returns the launch plan.
 * @throws when payload pieces are missing (an incomplete installation).
 */
function planPackagedSpawn(options: SidecarPlanOptions): SidecarSpawnPlan {
  const sidecarRoot = join(options.resourcesPath, 'sidecar')
  const nodeBin = join(sidecarRoot, nodeExecutableRelativePath(process.platform))
  const cliEntry = join(sidecarRoot, 'app', 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js')
  const missing = [nodeBin, cliEntry].filter(path => !existsSync(path))
  if (missing.length > 0) {
    throw new Error(
      `desktop: the installed sidecar payload under ${sidecarRoot} is incomplete `
      + `(missing: ${missing.join(', ')}) — reinstall the application`,
    )
  }
  return {
    command: nodeBin,
    args: [cliEntry, ...webProfileArgs(options.port)],
    cwd: join(sidecarRoot, 'app'),
  }
}

/**
 * Resolve the sidecar launch plan for the current mode.
 * @param options - Electron facts plus the reserved port.
 * @returns the launch plan for dev or packaged mode.
 */
export function planSidecarSpawn(options: SidecarPlanOptions): SidecarSpawnPlan {
  return options.packaged ? planPackagedSpawn(options) : planDevSpawn(options)
}
