#!/usr/bin/env node
/**
 * Assemble the packaged sidecar payload under apps/desktop/.sidecar:
 *
 *   node/  the pinned Node runtime for the host platform
 *   app/   the dsh CLI plus its production dependency closure (pnpm deploy)
 *
 * electron-builder copies the directory into extraResources (see
 * electron-builder.yml); the desktop main process then spawns
 * `<payload>/node/<binary> <payload>/app/lib/bin.js --profile web ...`.
 * The payload stays outside asar — native `.node` addons and child-process
 * paths do not work through the asar virtual filesystem.
 *
 * Usage (from the repository root, through pnpm so the pnpm CLI is known):
 *   pnpm run assemble:desktop-sidecar [--node-version v24.19.0]
 *
 * `DSH_NODE_DIST_MIRROR` overrides the Node distribution root for networks
 * that cannot reach nodejs.org directly (default https://nodejs.org/dist).
 */

import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { cp, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, stat } from 'node:fs/promises'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { fileURLToPath } from 'node:url'

/** Node runtime the payload carries; the harness requires ^22.19 || >=24. */
const DEFAULT_NODE_VERSION = 'v24.19.0'
/** Node distribution root, overridable for restricted networks. */
const NODE_DIST_ROOT = process.env.DSH_NODE_DIST_MIRROR ?? 'https://nodejs.org/dist'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
const staging = resolve(repoRoot, 'apps', 'desktop', '.sidecar')
/** The deployed project: the sidecar deploy root, whose dependency closure is the payload. */
const DEPLOY_FILTER = 'dsh-desktop-sidecar-runtime'
/** The dsh CLI's built entry inside the deployed closure. */
const CLI_ENTRY = join('node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js')
/** Where the workspace links the deploy root's direct dependencies; legacy-deploy hoist restores read from here. */
const RUNTIME_NODE_MODULES = join(repoRoot, 'apps', 'desktop', 'sidecar-runtime', 'node_modules')

/**
 * Run a command with inherited stdio.
 * @param command - the executable.
 * @param args - its arguments.
 * @param cwd - the working directory.
 * @throws when the child cannot start or exits nonzero.
 */
function run(command, args, cwd = repoRoot) {
  return new Promise((resolveRun, rejectRun) => {
    console.log(`assemble-sidecar: ${command} ${args.join(' ')}`)
    const child = spawn(command, args, { stdio: 'inherit', cwd })
    child.once('error', error => rejectRun(new Error(`assemble-sidecar: cannot run ${command}: ${error.message}`)))
    child.once('exit', code => {
      if (code === 0) resolveRun()
      else rejectRun(new Error(`assemble-sidecar: ${command} ${args.join(' ')} exited with code ${String(code)}`))
    })
  })
}

/**
 * Resolve the pnpm CLI: `npm_execpath` (set by `pnpm run`) executed with the
 * current Node binary. Spawning `pnpm`/`pnpm.cmd` directly needs a shell on
 * Windows, which the repository avoids.
 * @returns the [executable, args-prefix] pair invoking pnpm.
 */
function pnpmInvocation() {
  const entry = process.env.npm_execpath
  if (entry === undefined || entry === '') {
    throw new Error('assemble-sidecar: npm_execpath is unset — run through `pnpm run assemble:desktop-sidecar`.')
  }
  return [process.execPath, [entry]]
}

/**
 * The Node distribution archive for a platform/arch pair.
 * @param platform - the process platform.
 * @param arch - the process arch.
 * @param version - the Node version.
 * @returns the archive file name and its platform tag.
 * @throws for an unsupported host platform/arch (win32-x64, win32-arm64, darwin-x64, darwin-arm64, linux-x64, linux-arm64).
 */
function nodeArchive(platform, arch, version) {
  const supported = {
    'win32-x64': 'win-x64',
    'win32-arm64': 'win-arm64',
    'darwin-x64': 'darwin-x64',
    'darwin-arm64': 'darwin-arm64',
    'linux-x64': 'linux-x64',
    'linux-arm64': 'linux-arm64',
  }
  const tag = supported[`${platform}-${arch}`]
  if (tag === undefined) {
    throw new Error(`assemble-sidecar: unsupported host ${platform}-${arch}; supported: win32-x64, win32-arm64, darwin-x64, darwin-arm64, linux-x64, linux-arm64.`)
  }
  const extension = platform === 'win32' ? 'zip' : 'tar.gz'
  return { file: `node-${version}-${tag}.${extension}`, tag }
}

/**
 * Download one URL to a file and verify its sha256 against the distribution's
 * SHASUMS256.txt.
 * @param url - the artifact URL.
 * @param expectedSha256 - the hex digest from SHASUMS256.txt.
 * @param destination - the local file path.
 */
async function downloadVerified(url, expectedSha256, destination) {
  const response = await fetch(url)
  if (!response.ok || response.body === null) {
    throw new Error(`assemble-sidecar: downloading ${url} failed with HTTP ${String(response.status)}.`)
  }
  await pipeline(response.body, createWriteStream(destination))
  const digest = createHash('sha256').update(await readFile(destination)).digest('hex')
  if (digest !== expectedSha256) {
    throw new Error(`assemble-sidecar: ${url} failed its checksum (want ${expectedSha256}, got ${digest}).`)
  }
}

/**
 * Fetch and parse the distribution's SHASUMS256.txt.
 * @param version - the Node version directory.
 * @returns the map of file name to hex digest.
 */
async function fetchShasums(version) {
  const response = await fetch(`${NODE_DIST_ROOT}/${version}/SHASUMS256.txt`)
  if (!response.ok) {
    throw new Error(`assemble-sidecar: fetching SHASUMS256.txt failed with HTTP ${String(response.status)}.`)
  }
  const shasums = new Map()
  for (const line of (await response.text()).split('\n')) {
    const match = /^([0-9a-f]{64})  (.+)$/.exec(line)
    if (match !== null) shasums.set(match[2], match[1])
  }
  return shasums
}

/**
 * Extract a Node distribution archive with the system tar (Windows 10+ ships
 * bsdtar, which also reads zip; macOS ships bsdtar as tar).
 * @param archive - the archive file path.
 * @param destination - the directory to extract into.
 */
async function extractArchive(archive, destination) {
  await mkdir(destination, { recursive: true })
  await run('tar', ['-xf', archive, '-C', destination])
}

/**
 * Copy a package directory, skipping its nested node_modules the way the
 * Python runtime's deploy does — the hoisted layout supplies one flat
 * instance and the payload stays symlink-free.
 * @param source - the package directory to copy.
 * @param destination - where the copy lands.
 */
async function copyPackage(source, destination) {
  const nestedNodeModules = join(source, 'node_modules')
  await mkdir(dirname(destination), { recursive: true })
  await cp(source, destination, {
    recursive: true,
    dereference: true,
    filter: path => path !== nestedNodeModules && !path.startsWith(nestedNodeModules + sep),
  })
}

/**
 * Restore direct dependencies that pnpm's legacy hoister places beside the
 * deploy source instead of in the target. The runtime manifest supplies every
 * peer the profile loads, so package-local node_modules trees are omitted to
 * preserve one flat Cordis instance and a symlink-free packaged payload.
 */
async function restoreLegacyHoists() {
  const manifestPath = join(staging, 'app', 'package.json')
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
  const restored = []
  for (const dependency of Object.keys(manifest.dependencies ?? {}).sort()) {
    const destination = join(staging, 'app', 'node_modules', dependency)
    if (existsSync(destination)) continue
    const source = join(RUNTIME_NODE_MODULES, dependency)
    if (!existsSync(source)) {
      throw new Error(`assemble-sidecar: deployed dependency ${dependency} is absent from both ${destination} and ${source}.`)
    }
    await copyPackage(source, destination)
    restored.push(dependency)
  }
  const stillMissing = Object.keys(manifest.dependencies ?? {})
    .filter(dependency => !existsSync(join(staging, 'app', 'node_modules', dependency)))
  if (stillMissing.length > 0) {
    throw new Error(`assemble-sidecar: staged dependencies remain missing: ${stillMissing.join(', ')}.`)
  }
  if (restored.length > 0) {
    console.log(`assemble-sidecar: restored legacy deploy hoists: ${restored.join(', ')}`)
  }
}

/**
 * Index every workspace package by name: packages/<group>/<pkg> plus vendor/*.
 * @returns the map of package name to its repository directory.
 */
function workspacePackageIndex() {
  const index = new Map()
  for (const group of ['packages', 'vendor']) {
    for (const entry of readdirSync(join(repoRoot, group), { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const dir = join(repoRoot, group, entry.name)
      const candidates = existsSync(join(dir, 'package.json'))
        ? [dir]
        : readdirSync(dir, { withFileTypes: true })
          .filter(child => child.isDirectory())
          .map(child => join(dir, child.name))
      for (const packageDir of candidates) {
        const manifestPath = join(packageDir, 'package.json')
        if (!existsSync(manifestPath)) continue
        const name = JSON.parse(readFileSync(manifestPath, 'utf8')).name
        if (typeof name === 'string') index.set(name, packageDir)
      }
    }
  }
  return index
}

/**
 * List every package directory in the deployed flat node_modules tree.
 * @returns the absolute package directories.
 */
function deployedPackageDirs() {
  const nodeModules = join(staging, 'app', 'node_modules')
  const dirs = []
  for (const entry of readdirSync(nodeModules)) {
    if (entry.startsWith('.')) continue
    if (entry.startsWith('@')) {
      const scope = join(nodeModules, entry)
      for (const scoped of readdirSync(scope)) dirs.push(join(scope, scoped))
    } else {
      dirs.push(join(nodeModules, entry))
    }
  }
  return dirs.filter(dir => existsSync(join(dir, 'package.json')))
}

/**
 * Complete the deployed closure with every missing peer that exists as a
 * workspace package. Deploying with auto-install-peers=false drops the
 * Service Definition packages that ride as peers (dsh-scope, dsh-atomic-write,
 * ...), and the runtime manifest can drift behind a new peer — this pass is
 * the mechanical safety net. Registry peers (react and friends) stay absent:
 * the browser bundles live in apps/web's dist, and client node halves never
 * import them.
 */
async function completePeers() {
  const index = workspacePackageIndex()
  let completed = []
  for (;;) {
    const missing = new Set()
    for (const packageDir of deployedPackageDirs()) {
      const manifest = JSON.parse(readFileSync(join(packageDir, 'package.json'), 'utf8'))
      for (const peer of Object.keys(manifest.peerDependencies ?? {})) {
        if (!existsSync(join(staging, 'app', 'node_modules', peer))) missing.add(peer)
      }
    }
    const completable = [...missing].filter(peer => index.has(peer)).sort()
    if (completable.length === 0) {
      const unresolvable = [...missing].filter(peer => !index.has(peer))
      if (unresolvable.length > 0) {
        console.log(`assemble-sidecar: leaving absent registry peers to the flat resolution: ${unresolvable.join(', ')}`)
      }
      break
    }
    for (const peer of completable) {
      await copyPackage(index.get(peer), join(staging, 'app', 'node_modules', peer))
    }
    completed = [...completed, ...completable]
  }
  if (completed.length > 0) {
    console.log(`assemble-sidecar: completed workspace peers: ${[...new Set(completed)].join(', ')}`)
  }
}

/**
 * Return the first symbolic link below a directory, if one exists.
 * @param directory - the directory tree to scan.
 * @returns the first symlink path found, or undefined.
 */
async function findSymlink(directory) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name)
    const metadata = await lstat(path)
    if (metadata.isSymbolicLink()) return path
    if (metadata.isDirectory()) {
      const nested = await findSymlink(path)
      if (nested !== undefined) return nested
    }
  }
  return undefined
}

/**
 * Replace deploy-time package links with real files and reject any link that
 * survives (the payload must survive relocation and asar-less copying).
 */
async function materializeStagedLinks() {
  const nodeModules = join(staging, 'app', 'node_modules')
  let remaining = await findSymlink(nodeModules)
  while (remaining !== undefined) {
    const segments = remaining.slice(nodeModules.length + 1).split(sep)
    const binIndex = segments.lastIndexOf('.bin')
    if (binIndex >= 0) {
      await rm(join(nodeModules, ...segments.slice(0, binIndex + 1)), { recursive: true, force: true })
      remaining = await findSymlink(nodeModules)
      continue
    }
    const destination = remaining
    const source = await realpath(destination)
    await rm(destination, { recursive: true, force: true })
    await copyPackage(source, destination)
    remaining = await findSymlink(nodeModules)
  }
}

/**
 * Deploy the runtime manifest's production closure into the staging app
 * directory.
 */
async function deployClosure() {
  const [executable, prefix] = pnpmInvocation()
  await run(executable, [
    ...prefix,
    '--filter', DEPLOY_FILTER,
    'deploy',
    '--legacy',
    '--prod',
    '--config.node-linker=hoisted',
    '--config.auto-install-peers=false',
    '--config.link-workspace-packages=true',
    join(staging, 'app'),
  ])
  // Restore before the entry check: the legacy hoister can push direct
  // dependencies (the dsh CLI included) back beside the deploy source instead
  // of into the target.
  await restoreLegacyHoists()
  await completePeers()
  await materializeStagedLinks()
  const bin = join(staging, 'app', CLI_ENTRY)
  if (!existsSync(bin)) {
    throw new Error(`assemble-sidecar: ${bin} is missing — run \`pnpm run build\` so the CLI's lib artifacts exist.`)
  }
}

/**
 * Place the pinned Node runtime under staging/node, verified against the
 * distribution checksums.
 * @param version - the Node version to fetch.
 */
async function installNodeRuntime(version) {
  const { file, tag } = nodeArchive(process.platform, process.arch, version)
  const shasums = await fetchShasums(version)
  const expected = shasums.get(file)
  if (expected === undefined) {
    throw new Error(`assemble-sidecar: SHASUMS256.txt does not list ${file}.`)
  }
  // The work directory lives inside staging (not the OS temp dir) so the
  // extracted tree moves to its final place with a same-volume rename — a
  // cross-device rename between temp and staging is EXDEV on Windows.
  const work = await mkdtemp(join(staging, '.node-work-'))
  try {
    const archive = join(work, file)
    await downloadVerified(`${NODE_DIST_ROOT}/${version}/${file}`, expected, archive)
    const extractDir = join(work, 'extract')
    await extractArchive(archive, extractDir)
    const extractedRoot = join(extractDir, `node-${version}-${tag}`)
    if (!existsSync(extractedRoot)) {
      throw new Error(`assemble-sidecar: ${archive} did not unpack into ${extractedRoot}.`)
    }
    await rm(join(staging, 'node'), { recursive: true, force: true })
    await rename(extractedRoot, join(staging, 'node'))
  } finally {
    await rm(work, { recursive: true, force: true })
  }
}

/**
 * Restore the executable bit on node-pty's prebuilt spawn helper inside the
 * staged closure (macOS only; the helper's modes do not survive copies).
 */
async function ensureSpawnHelper() {
  if (process.platform !== 'darwin') return
  const helper = join(
    staging, 'app', 'node_modules', '@deepseek-ai', 'dsh-subprocess-local', 'scripts', 'ensure-spawn-helper.mjs',
  )
  if (!existsSync(helper)) {
    throw new Error(`assemble-sidecar: ${helper} is missing from the deployed closure.`)
  }
  await run(join(staging, 'node', 'bin', 'node'), [helper])
}

/**
 * Print the payload summary: each top-level entry with its on-disk size.
 */
async function printSummary() {
  const entries = readdirSync(staging, { withFileTypes: true })
    .filter(entry => entry.isDirectory())
    .map(entry => join(staging, entry.name))
  console.log('assemble-sidecar: payload ready:')
  for (const entry of entries.sort()) {
    const megabytes = await directorySize(entry) / (1024 * 1024)
    console.log(`  ${relative(staging, entry)}  (${megabytes.toFixed(1)} MB)`)
  }
  console.log('assemble-sidecar: next: pnpm --filter @deepseek-ai/dsh-desktop run dist')
}

/**
 * Sum a directory tree's file sizes.
 * @param directory - the tree root.
 * @returns the total size in bytes.
 */
async function directorySize(directory) {
  let total = 0
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) total += await directorySize(path)
    else if (entry.isFile()) total += (await stat(path)).size
  }
  return total
}

/**
 * Verify the assembled payload end to end: its Node runs the CLI entry far
 * enough to answer `--version`, proving the runtime, the import graph, and
 * the deployed entry all work together.
 * @param version - the Node version (diagnostics only).
 */
async function smokePayload(version) {
  const nodeBinary = process.platform === 'win32'
    ? join(staging, 'node', 'node.exe')
    : join(staging, 'node', 'bin', 'node')
  await run(nodeBinary, [join(staging, 'app', CLI_ENTRY), '--version'])
  console.log(`assemble-sidecar: payload smoke passed (node ${version}, dsh --version answered).`)
}

/**
 * Restore the workspace's full development state. The legacy deploy's install
 * graph includes the workspace root and leaves node_modules marked for a
 * production-only "repair": the next `pnpm run` would remediate by pruning
 * devDependencies (breaking tsx, vitest, lefthook, ...). One plain install
 * after the deploy heals that state; it runs in the finally path so a failed
 * assembly cannot leave the landmine behind either.
 */
async function healWorkspace() {
  const [executable, prefix] = pnpmInvocation()
  console.log('assemble-sidecar: restoring workspace development state after the deploy')
  await run(executable, [...prefix, 'install'])
}

async function main() {
  const versionArg = process.argv.find(argument => argument.startsWith('--node-version='))
  const version = versionArg !== undefined ? versionArg.slice('--node-version='.length) : DEFAULT_NODE_VERSION
  if (staging === repoRoot || repoRoot.startsWith(staging + sep)) {
    throw new Error(`assemble-sidecar: refusing to clear staging dir ${staging}: it contains the repo root.`)
  }
  console.log(`assemble-sidecar: assembling ${staging} (node ${version})`)
  await rm(staging, { recursive: true, force: true })
  await mkdir(staging, { recursive: true })
  try {
    await deployClosure()
    await installNodeRuntime(version)
    await ensureSpawnHelper()
    await smokePayload(version)
    await printSummary()
  } finally {
    await healWorkspace()
  }
}

main().catch(error => {
  console.error(error instanceof Error ? error.message : error)
  process.exit(1)
})
