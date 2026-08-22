import { defineConfig } from 'tsdown'

/**
 * The desktop shell ships two bundles: the Electron main entry (ESM,
 * referenced by package.json `main`) and the preload bridge (CJS, required by
 * Electron's sandboxed renderer). The root tsdown builds only
 * `lib/types/index.js`, so this override points at the tsc outputs directly;
 * the sidecar modules bundle with main. `electron` stays external — it
 * resolves to the runtime the shell already executes inside. Declarations come
 * from `tsc -b` (dts: false), matching every package.
 */
export default defineConfig([
  {
    entry: ['lib/types/main.js'],
    outDir: 'lib',
    format: ['esm'],
    platform: 'node',
    target: 'es2024',
    fixedExtension: false,
    dts: false,
    clean: false,
    deps: { neverBundle: ['electron'] },
  },
  {
    entry: ['lib/types/preload.js'],
    outDir: 'lib',
    format: ['cjs'],
    platform: 'node',
    target: 'es2024',
    fixedExtension: false,
    dts: false,
    clean: false,
    deps: { neverBundle: ['electron'] },
  },
])
