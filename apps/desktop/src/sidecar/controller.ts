/**
 * Sidecar process controller: owns the harness child process's lifecycle —
 * spawn with tracking, stop with a graceful phase, and unexpected-exit
 * notification for the shell's crash-restart flow. The controller knows
 * nothing about Electron or windows; the shell feeds it launch plans from
 * `paths.ts` and reacts to the exit facts it reports.
 *
 * Windows stop semantics: Node maps every signal to an ungraceful
 * TerminateProcess and a bare kill orphans the sidecar's own children, so the
 * stop path is a tree-wide `taskkill`. The harness's durability layer (SQLite
 * WAL plus append-only session logs) owns crash consistency there; POSIX
 * platforms get the SIGTERM → SIGKILL ladder.
 * @module @deepseek-ai/dsh-desktop/sidecar/controller
 */

import { spawn } from 'node:child_process'
import type { ChildProcess, SpawnOptions, StdioOptions } from 'node:child_process'

/** The spawn shape the controller depends on (injectable for tests). */
export type SpawnFunction = (command: string, args: readonly string[], options: SpawnOptions) => ChildProcess

/** One sidecar launch request, resolved by the shell from a launch plan. */
export interface SidecarSpawnRequest {
  /** Executable to run. */
  readonly command: string
  /** Arguments for the executable. */
  readonly args: readonly string[]
  /** Working directory for the child. */
  readonly cwd: string
  /** Environment for the child. */
  readonly env: NodeJS.ProcessEnv
  /** stdio wiring; the shell pipes to a log file when packaged. */
  readonly stdio: StdioOptions
}

/** Options for {@link SidecarController.stop}. */
export interface SidecarStopOptions {
  /**
   * How long the sidecar gets to flush before the POSIX stop path escalates
   * to SIGKILL. The Windows path is forceful from the start (see the module
   * doc), so the timeout does not apply there.
   */
  readonly gracefulTimeoutMs: number
}

/**
 * Owns the sidecar child process. One instance per application run; the port
 * stays reserved across restarts so a restarted sidecar reclaims it.
 */
export class SidecarController {
  private child: ChildProcess | undefined
  private stopping = false
  private readonly exitListeners: Array<(code: number | null) => void> = []

  /**
   * @param spawnProcess - the spawn implementation (the real one by default).
   * @param platform - the platform whose stop semantics apply (the host by default).
   */
  constructor(
    private readonly spawnProcess: SpawnFunction = spawn,
    private readonly platform: NodeJS.Platform = process.platform,
  ) {}

  /** Whether a sidecar child is currently alive. */
  get running(): boolean {
    return this.child !== undefined && this.child.exitCode === null
  }

  /**
   * Register a listener invoked when the sidecar exits on its own (crash or
   * self-exit) — never during a {@link stop} sequence.
   * @param listener - receives the child's exit code (null when killed by a signal).
   * @returns the disposer removing the listener.
   */
  onUnexpectedExit(listener: (code: number | null) => void): () => void {
    this.exitListeners.push(listener)
    return () => {
      const index = this.exitListeners.indexOf(listener)
      if (index >= 0) this.exitListeners.splice(index, 1)
    }
  }

  /**
   * Spawn the sidecar child and start tracking it.
   * @param request - launch plan facts plus process wiring.
   * @returns the spawned child, for the shell's own `error` handling.
   * @throws when a sidecar child is already alive.
   */
  spawnSidecar(request: SidecarSpawnRequest): ChildProcess {
    if (this.running) throw new Error('desktop: sidecar is already running')
    this.stopping = false
    const child = this.spawnProcess(request.command, request.args, {
      cwd: request.cwd,
      env: request.env,
      stdio: request.stdio,
      windowsHide: true,
    })
    this.child = child
    // A failed spawn (ENOENT and friends) reports through 'error' and may
    // never reach 'exit'; both must clear the tracked child exactly once.
    child.once('error', () => { this.settleChild(child) })
    child.once('exit', (code: number | null) => { this.settleChild(child, code) })
    return child
  }

  /**
   * Stop the sidecar child and resolve once it has exited (or the force path
   * has run its course). Stopping an absent child resolves immediately.
   * @param options - the graceful-phase timeout.
   */
  async stop(options: SidecarStopOptions): Promise<void> {
    const child = this.child
    if (child === undefined || child.exitCode !== null) {
      this.stopping = true
      return
    }
    this.stopping = true
    const exited = new Promise<void>((resolve) => {
      child.once('exit', () => { resolve() })
    })
    if (this.platform === 'win32') {
      await this.killTree(child)
    } else {
      child.kill('SIGTERM')
      const graceful = await Promise.race([
        exited.then(() => true),
        delay(options.gracefulTimeoutMs, false),
      ])
      if (!graceful) child.kill('SIGKILL')
    }
    // SIGKILL is not negotiable; the bound wait only guards a wedged kernel
    // side from hanging application quit on a fact that has already happened.
    await Promise.race([exited, delay(5000, undefined)])
  }

  /**
   * Tree-kill through `taskkill` and resolve once it has run. A taskkill
   * failure (missing binary, already-gone pid) still resolves: the exit
   * listener settles the wait, and a leaked best-effort tree is the documented
   * Windows degradation.
   * @param child - the sidecar child to terminate.
   */
  private async killTree(child: ChildProcess): Promise<void> {
    if (child.pid === undefined) return
    await new Promise<void>((resolve) => {
      const killer = this.spawnProcess('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      })
      killer.once('error', () => { resolve() })
      killer.once('exit', () => { resolve() })
    })
  }

  /**
   * Clear the tracked child exactly once per process and report unexpected
   * exits. Exits during a stop sequence are expected and stay silent.
   * @param child - the tracked child that settled.
   * @param code - the exit code when 'exit' carried one.
   */
  private settleChild(child: ChildProcess, code?: number | null): void {
    if (this.child !== child) return
    this.child = undefined
    if (this.stopping) return
    for (const listener of [...this.exitListeners]) listener(code ?? null)
  }
}

/**
 * Plain abortless sleep that resolves to the given value.
 * @param ms - how long to wait.
 * @param value - what the promise resolves to.
 * @returns a promise resolving after `ms` with `value`.
 */
function delay<T>(ms: number, value: T): Promise<T> {
  return new Promise((resolve) => {
    setTimeout(() => { resolve(value) }, ms)
  })
}
