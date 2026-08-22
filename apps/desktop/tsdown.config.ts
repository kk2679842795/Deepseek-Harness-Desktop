import { defineConfig } from 'tsdown'

/**
 * The desktop shell ships one entry: the Electron main bundle referenced by
 * package.json `main`. The root tsdown builds only `lib/types/index.js`, so
 * this override points at `lib/types/main.js` instead; the sidecar modules
 * bundle with it. `electron` stays external — it resolves to the runtime the
 * shell already executes inside. Declarations come from `tsc -b` (dts: false),
 * matching every package.
 */
export default defineConfig({
  entry: ['lib/types/main.js'],
  outDir: 'lib',
  format: ['esm'],
  platform: 'node',
  target: 'es2024',
  fixedExtension: false,
  dts: false,
  clean: false,
  deps: { neverBundle: ['electron'] },
})
