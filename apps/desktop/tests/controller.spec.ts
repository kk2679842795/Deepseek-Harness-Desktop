/** Behavior of the sidecar process controller: tracking, stop ladder, crash notification. */

import { EventEmitter } from 'node:events'
import { spawn } from 'node:child_process'
import type { ChildProcess, SpawnOptions } from 'node:child_process'
import { describe, expect, it } from 'vitest'
import { SidecarController, type SpawnFunction } from '../src/sidecar/controller.ts'

/**
 * A fake ChildProcess: an EventEmitter with the surface the controller reads
 * (exitCode, pid, kill), recording every kill signal.
 * @returns the fake child and its kill log.
 */
function fakeChild(): { child: ChildProcess; kills: string[] } {
  const kills: string[] = []
  const emitter = Object.assign(new EventEmitter(), {
    exitCode: null,
    pid: 424242,
    kill: (signal?: string): boolean => {
      kills.push(signal ?? 'SIGTERM')
      return true
    },
  })
  // The controller only consumes the tracked-child surface; narrowing a full
  // ChildProcess from an EventEmitter stub is infeasible without this cast.
  return { child: emitter as unknown as ChildProcess, kills }
}

/**
 * A spawn stub handing out fake children and recording invocations.
 * @returns the stub plus its recorded invocations.
 */
function stubSpawn(): { spawnProcess: SpawnFunction; calls: Array<{ command: string; args: readonly string[] }> } {
  const calls: Array<{ command: string; args: readonly string[] }> = []
  const spawnProcess = (command: string, args: readonly string[], _options: SpawnOptions): ChildProcess => {
    calls.push({ command, args })
    return fakeChild().child
  }
  return { spawnProcess, calls }
}

/** A default spawn request for the stubbed controller. */
const request = {
  command: 'node',
  args: ['-e', 'void 0'],
  cwd: process.cwd(),
  env: process.env,
  stdio: 'ignore' as const,
}

describe('SidecarController', () => {
  it('tracks the spawned child as running', () => {
    const { spawnProcess } = stubSpawn()
    const controller = new SidecarController(spawnProcess, 'linux')
    controller.spawnSidecar(request)
    expect(controller.running).toBe(true)
  })

  it('rejects a second spawn while the child is alive', () => {
    const { spawnProcess } = stubSpawn()
    const controller = new SidecarController(spawnProcess, 'linux')
    controller.spawnSidecar(request)
    expect(() => controller.spawnSidecar(request)).toThrow(/already running/)
  })

  it('allows a new spawn after the previous child exited', () => {
    const { spawnProcess } = stubSpawn()
    const controller = new SidecarController(spawnProcess, 'linux')
    const first = controller.spawnSidecar(request)
    first.emit('exit', 0)
    expect(controller.running).toBe(false)
    controller.spawnSidecar(request)
    expect(controller.running).toBe(true)
  })

  it('notifies unexpected exits with the exit code', () => {
    const { spawnProcess } = stubSpawn()
    const controller = new SidecarController(spawnProcess, 'linux')
    const exits: Array<number | null> = []
    controller.onUnexpectedExit(code => exits.push(code))
    const child = controller.spawnSidecar(request)
    child.emit('exit', 3)
    expect(exits).toEqual([3])
    expect(controller.running).toBe(false)
  })

  it('reports null when the child died to a signal or failed to spawn', () => {
    const { spawnProcess } = stubSpawn()
    const controller = new SidecarController(spawnProcess, 'linux')
    const exits: Array<number | null> = []
    controller.onUnexpectedExit(code => exits.push(code))
    const child = controller.spawnSidecar(request)
    child.emit('error', new Error('ENOENT'))
    child.emit('exit', null)
    expect(exits).toEqual([null])
  })

  it('stop (posix): SIGTERM first and resolves once the child exits', async () => {
    const { child, kills } = fakeChild()
    const spawnProcess = (): ChildProcess => child
    const controller = new SidecarController(spawnProcess, 'linux')
    controller.spawnSidecar(request)
    const stopped = controller.stop({ gracefulTimeoutMs: 200 })
    await Promise.resolve()
    expect(kills).toEqual(['SIGTERM'])
    child.emit('exit')
    await stopped
  })

  it('stop (posix): escalates to SIGKILL after the graceful timeout', async () => {
    const { child, kills } = fakeChild()
    const spawnProcess = (): ChildProcess => child
    const controller = new SidecarController(spawnProcess, 'linux')
    controller.spawnSidecar(request)
    const stops: Array<number | null> = []
    controller.onUnexpectedExit(code => stops.push(code))
    const stopped = controller.stop({ gracefulTimeoutMs: 60 })
    setTimeout(() => child.emit('exit'), 200)
    await stopped
    expect(kills).toEqual(['SIGTERM', 'SIGKILL'])
    // The exit happened during a stop sequence, so it is not unexpected.
    expect(stops).toEqual([])
  })

  it('stop (win32): tree-kills through taskkill and suppresses unexpected-exit reporting', async () => {
    const children: ChildProcess[] = []
    const calls: Array<{ command: string; args: readonly string[] }> = []
    const spawnProcess = (command: string, args: readonly string[], _options: SpawnOptions): ChildProcess => {
      calls.push({ command, args })
      const { child } = fakeChild()
      children.push(child)
      return child
    }
    const controller = new SidecarController(spawnProcess, 'win32')
    const exits: Array<number | null> = []
    controller.onUnexpectedExit(code => exits.push(code))
    controller.spawnSidecar(request)
    const stopped = controller.stop({ gracefulTimeoutMs: 1000 })
    await Promise.resolve()
    expect(calls.map(call => call.command)).toEqual(['node', 'taskkill'])
    const sidecarChild = children[0]
    const killer = children[1]
    if (sidecarChild === undefined || killer === undefined) throw new Error('controller spec: taskkill was not spawned')
    const taskkillCall = calls[1]
    expect(taskkillCall?.args).toEqual(['/PID', '424242', '/T', '/F'])
    killer.emit('exit', 0)
    sidecarChild.emit('exit', 1)
    await stopped
    expect(exits).toEqual([])
  })

  it('stop resolves immediately when no child is running', async () => {
    const { spawnProcess } = stubSpawn()
    const controller = new SidecarController(spawnProcess, 'linux')
    await controller.stop({ gracefulTimeoutMs: 50 })
  })

  it('stop then respawn works (crash-restart ownership)', async () => {
    const { child } = fakeChild()
    const controller = new SidecarController(() => child, 'linux')
    controller.spawnSidecar(request)
    const stopped = controller.stop({ gracefulTimeoutMs: 50 })
    setTimeout(() => child.emit('exit'), 120)
    await stopped
    expect(controller.running).toBe(false)
    controller.spawnSidecar(request)
    expect(controller.running).toBe(true)
  })

  it('stops a real spawned child process', async () => {
    const controller = new SidecarController(spawn, process.platform)
    const child = controller.spawnSidecar({
      command: process.execPath,
      args: ['-e', 'setTimeout(() => {}, 60000)'],
      cwd: process.cwd(),
      env: process.env,
      stdio: 'ignore',
    })
    expect(child.pid).toBeDefined()
    expect(controller.running).toBe(true)
    await controller.stop({ gracefulTimeoutMs: 2000 })
    expect(controller.running).toBe(false)
    expect(child.exitCode).not.toBe(null)
  }, 10_000)
})
