/**
 * Sidecar readiness probe: poll the web app's `POST /api/host.describe` RPC
 * endpoint until it answers. The startup sequence is spawn → probe → loadURL,
 * so the window never loads an origin the harness has not claimed yet.
 *
 * Readiness is a 2xx from the RPC route: connection refused means the listener
 * is not up yet, 404 means the webserver answers but the API route has not
 * registered yet — both are "not ready", retried until the deadline.
 *
 * The probe speaks `node:http`, deliberately not `fetch`: it stays on the
 * plain Node socket stack, independent of the Chromium network service and
 * any system proxy the host machine carries, so readiness of a loopback
 * listener is the only variable the probe can report.
 * @module @deepseek-ai/dsh-desktop/sidecar/probe
 */

import { request } from 'node:http'
import { SIDECAR_HOST } from './paths.ts'

/**
 * The probe request body: a minimal `client-request` envelope for
 * `host.describe` (empty payload). The carrier fence requires the JSON media
 * type, and the envelope needs its `type`/`rpcId`/`method` fields to pass
 * `clientRequestSchema`.
 */
const PROBE_REQUEST_BODY = JSON.stringify({
  type: 'client-request',
  rpcId: 'desktop-sidecar-probe',
  method: 'host.describe',
  payload: {},
})

/** Error thrown when the wait is aborted (application quit). */
export const PROBE_ABORTED = 'desktop: sidecar readiness probe aborted'

/** Options for {@link waitForSidecar}. */
export interface SidecarProbeOptions {
  /** Loopback port the sidecar was told to listen on. */
  readonly port: number
  /** Delay between probe attempts. */
  readonly intervalMs: number
  /** Give up after this much total time. */
  readonly timeoutMs: number
  /** Aborts the wait; the pending rejection carries {@link PROBE_ABORTED}. */
  readonly signal: AbortSignal
}

/**
 * One probe attempt.
 * @param port - the loopback port to probe.
 * @returns `'ready'` on a 2xx answer, otherwise a human-readable not-ready reason.
 */
function probeOnce(port: number): Promise<string> {
  return new Promise((resolve) => {
    const req = request({
      host: SIDECAR_HOST,
      port,
      path: '/api/host.describe',
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'content-length': String(Buffer.byteLength(PROBE_REQUEST_BODY)),
      },
      timeout: 2000,
    }, (res) => {
      // The probe only reads the status; draining releases the socket.
      res.resume()
      res.once('end', () => {
        const status = res.statusCode ?? 0
        resolve(status >= 200 && status < 300 ? 'ready' : `HTTP ${String(status)}`)
      })
    })
    req.once('timeout', () => {
      req.destroy()
      resolve('no answer: probe timed out')
    })
    req.once('error', (error) => {
      resolve(`no answer: ${String(error)}`)
    })
    req.end(PROBE_REQUEST_BODY)
  })
}

/**
 * Wait until the sidecar answers its readiness probe, or fail loud.
 * @param options - port, timing, and the abort signal owning the wait.
 * @throws when the deadline passes (with the last not-ready reason) or the signal aborts.
 */
export async function waitForSidecar(options: SidecarProbeOptions): Promise<void> {
  const deadline = Date.now() + options.timeoutMs
  let lastReason = 'no attempt completed'
  for (;;) {
    if (options.signal.aborted) throw new Error(PROBE_ABORTED)
    const outcome = await probeOnce(options.port)
    if (outcome === 'ready') return
    lastReason = outcome
    if (Date.now() + options.intervalMs >= deadline) {
      throw new Error(
        `desktop: harness sidecar did not become ready on ${SIDECAR_HOST}:${String(options.port)} `
        + `within ${String(options.timeoutMs)}ms; last probe result: ${lastReason}`,
      )
    }
    await delay(options.intervalMs, options.signal)
  }
}

/**
 * Abortable sleep between probe attempts.
 * @param ms - how long to wait.
 * @param signal - aborting rejects with {@link PROBE_ABORTED}.
 */
function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(new Error(PROBE_ABORTED))
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    if (signal.aborted) onAbort()
    else signal.addEventListener('abort', onAbort, { once: true })
  })
}
