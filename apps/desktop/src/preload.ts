/**
 * Minimal preload bridge: observes the web UI's theme attribute and reports
 * changes to the main process so the native window chrome (title bar, menu
 * bar) and window background can follow the in-app theme. The renderer is the
 * shipped web UI unchanged — this script only reads a DOM attribute and sends
 * one IPC message; it exposes no API surface to the page.
 * @module @deepseek-ai/dsh-desktop/preload
 */

import { ipcRenderer } from 'electron'

/** Body attribute selecting the dark base palette (mirrors ui-layout's DARK_ATTRIBUTE). */
const DARK_ATTRIBUTE = 'data-ds-dark-theme'

/** Send the resolved theme to the main process. */
function reportTheme(): void {
  const dark = document.body.hasAttribute(DARK_ATTRIBUTE)
  ipcRenderer.send('dsh-desktop:theme', dark ? 'dark' : 'light')
}

// The preload runs before the page's scripts; DOMContentLoaded fires after the
// boot-theme inline script has already set the attribute, so the first report
// carries the correct initial state. The observer then tracks runtime toggles.
document.addEventListener('DOMContentLoaded', () => {
  reportTheme()
  const observer = new MutationObserver(reportTheme)
  observer.observe(document.body, { attributes: true, attributeFilter: [DARK_ATTRIBUTE] })
})
