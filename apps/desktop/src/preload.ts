/**
 * Minimal preload bridge: reports the web UI's resolved theme to the main
 * process, so the window background can follow the in-app theme. The renderer
 * is the shipped web UI unchanged — this script only reads a DOM attribute and
 * sends one IPC message; it exposes no API surface to the page.
 * @module @deepseek-ai/dsh-desktop/preload
 */

import { ipcRenderer } from 'electron'

/** Body attribute selecting the dark base palette (mirrors ui-layout's DARK_ATTRIBUTE). */
const DARK_ATTRIBUTE = 'data-ds-dark-theme'

/** Send the renderer's rendered theme to the main process. */
function report(): void {
  ipcRenderer.send('dsh-desktop:theme', document.body.hasAttribute(DARK_ATTRIBUTE) ? 'dark' : 'light')
}

// The preload runs before the page's scripts; DOMContentLoaded fires after the
// boot-theme inline script has already set the attribute, so the first report
// carries the correct initial state. The attribute observer tracks runtime
// toggles. Only the body attribute is watched — never `nativeTheme` or the
// `prefers-color-scheme` media query — so the shell mirrors the in-app theme
// without ever feeding it back into the renderer (that feedback would loop).
document.addEventListener('DOMContentLoaded', () => {
  report()
  new MutationObserver(report).observe(document.body, {
    attributes: true,
    attributeFilter: [DARK_ATTRIBUTE],
  })
})
