/** Behavior of dev/packaged sidecar launch-plan resolution. */

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { nodeExecutableRelativePath, planSidecarSpawn } from '../src/sidecar/paths.ts'

const repoRoot = resolve(import.meta.dirname, '..', '..', '..')
/** Temp dirs removed after the suite. */
const tempDirs: string[] = []

afterAll(async () => {
  await Promise.all(tempDirs.map(dir => rm(dir, { recursive: true, force: true })))
})

/**
 * Create a scratch resources directory holding the payload files given as
 * relative paths.
 * @param files - payload-relative file paths to create empty.
 * @returns the resources directory (the extraResources parent).
 */
async function scratchResources(files: readonly string[]): Promise<string> {
  const resources = await mkdtemp(join(tmpdir(), 'dsh-desktop-paths-'))
  tempDirs.push(resources)
  for (const file of files) {
    await mkdir(dirname(join(resources, 'sidecar', file)), { recursive: true })
    await writeFile(join(resources, 'sidecar', file), '')
  }
  return resources
}

/** Payload layout for the host platform. */
const nodeRelative = nodeExecutableRelativePath(process.platform)

describe('nodeExecutableRelativePath', () => {
  it('places node.exe at the payload root on win32', () => {
    expect(nodeExecutableRelativePath('win32').split(/[\\/]/)).toEqual(['node', 'node.exe'])
  })

  it('places node under bin/ on posix platforms', () => {
    expect(nodeExecutableRelativePath('darwin').split(/[\\/]/)).toEqual(['node', 'bin', 'node'])
    expect(nodeExecutableRelativePath('linux').split(/[\\/]/)).toEqual(['node', 'bin', 'node'])
  })
})

describe('planSidecarSpawn', () => {
  it('dev: spawns the repository CLI source entry through tsx with explicit bind and port', () => {
    const plan = planSidecarSpawn({
      packaged: false,
      appPath: join(repoRoot, 'apps', 'desktop'),
      resourcesPath: join(repoRoot, 'unused-resources'),
      port: 45678,
    })
    expect(plan.command).toBe('node')
    expect(plan.args).toEqual([
      '--import', 'tsx/esm',
      join(repoRoot, 'apps', 'cli', 'src', 'bin.ts'),
      '--profile', 'web', '--host', '127.0.0.1', '--port', '45678',
    ])
    expect(plan.cwd).toBe(repoRoot)
  })

  it('dev: fails loud when run outside a repository checkout', () => {
    const appPath = join(tmpdir(), 'not-a-checkout', 'apps', 'desktop')
    expect(() => planSidecarSpawn({
      packaged: false,
      appPath,
      resourcesPath: join(tmpdir(), 'unused-resources'),
      port: 45678,
    })).toThrow(/dev sidecar entry/)
  })

  it('packaged: runs the payload node against the deployed CLI entry', async () => {
    const resources = await scratchResources([nodeRelative, join('app', 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js')])
    const plan = planSidecarSpawn({
      packaged: true,
      appPath: join(tmpdir(), 'unused-app'),
      resourcesPath: resources,
      port: 45678,
    })
    expect(plan.command).toBe(join(resources, 'sidecar', nodeRelative))
    expect(plan.args).toEqual([
      join(resources, 'sidecar', 'app', 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js'),
      '--profile', 'web', '--host', '127.0.0.1', '--port', '45678',
    ])
    expect(plan.cwd).toBe(join(resources, 'sidecar', 'app'))
  })

  it('packaged: fails loud listing every missing payload piece', async () => {
    const resources = await scratchResources([nodeRelative])
    expect(() => planSidecarSpawn({
      packaged: true,
      appPath: join(tmpdir(), 'unused-app'),
      resourcesPath: resources,
      port: 45678,
    })).toThrow(new RegExp(`missing: .*${escapeRegExp(join('sidecar', 'app', 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js'))}`))
  })
})

/**
 * Escape a literal string for embedding in a RegExp.
 * @param value - the literal to escape.
 * @returns the escaped literal.
 */
function escapeRegExp(value: string): string {
  return value.replaceAll(/[.*+?^${}()|[\]\\]/g, '\\$&')
}
