/**
 * Launch the desktop shell in dev mode: build the Electron main bundle
 * (tsc project build + tsdown workspace bundle), then run Electron against
 * apps/desktop. The main process spawns the harness sidecar from source
 * (`node --import tsx/esm apps/cli/src/bin.ts --profile web`), so no sidecar
 * assembly is needed in dev.
 *
 * Usage: `pnpm run dev:desktop`. Requires the web frontend built once
 * (`pnpm run build:web`) — the sidecar serves apps/web/dist.
 */
import { spawn, spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'tsdown'

const repoRoot = fileURLToPath(new URL('..', import.meta.url))
const desktopDir = join(repoRoot, 'apps', 'desktop')
const frontendEntry = join(repoRoot, 'apps', 'web', 'dist', 'index.html')

if (!existsSync(frontendEntry)) {
  console.error('dev-desktop: apps/web/dist is missing — run `pnpm run build:web` first; the sidecar serves the built frontend.')
  process.exit(1)
}

// Emit lib/types first: the tsdown bundle's entry is the tsc output.
const tsc = join(repoRoot, 'node_modules', 'typescript', 'bin', 'tsc')
const compiled = spawnSync(process.execPath, [tsc, '-b', join(desktopDir, 'tsconfig.json')], { stdio: 'inherit' })
if (compiled.status !== 0) {
  console.error(`dev-desktop: building apps/desktop failed with status ${String(compiled.status ?? 'signal')}.`)
  process.exit(compiled.status ?? 1)
}

await build({ cwd: repoRoot, workspace: ['apps/desktop'] })

const electronCli = join(desktopDir, 'node_modules', 'electron', 'cli.js')
if (!existsSync(electronCli)) {
  console.error('dev-desktop: electron is not installed under apps/desktop — run `pnpm install` first.')
  process.exit(1)
}

const electron = spawn(process.execPath, [electronCli, '.'], { cwd: desktopDir, stdio: 'inherit' })
electron.on('exit', (code) => {
  // The terminal's process-group signals already reached Electron through the
  // inherited console; only the exit code needs forwarding.
  process.exit(code ?? 0)
})
