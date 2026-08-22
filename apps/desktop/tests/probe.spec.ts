/** Behavior of the sidecar readiness probe against real loopback listeners. */

import { createServer } from 'node:http'
import type { Server } from 'node:http'
import { afterEach, describe, expect, it } from 'vitest'
import { PROBE_ABORTED, waitForSidecar } from '../src/sidecar/probe.ts'

/** Servers created by a test, closed after it. */
const servers: Server[] = []

afterEach(async () => {
  await Promise.all(servers.splice(0).map(server => new Promise<void>((resolve, reject) => {
    server.close((error: Error | undefined) => {
      if (error === undefined) resolve()
      else reject(error)
    })
  })))
})

/**
 * Start one loopback listener answering `POST /api/host.describe` with the
 * given status, mimicking the webserver's route registration state.
 * @param describeStatus - the status the describe route answers with.
 * @returns the listening port.
 */
function startDescribeServer(describeStatus: number): Promise<number> {
  const server = createServer((req, res) => {
    if (req.method === 'POST' && req.url === '/api/host.describe') {
      res.statusCode = describeStatus
      res.end()
      return
    }
    res.statusCode = 404
    res.end()
  })
  servers.push(server)
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      if (address === null || typeof address === 'string') {
        reject(new Error(`probe spec: unexpected listener address ${JSON.stringify(address)}`))
        return
      }
      resolve(address.port)
    })
  })
}

/**
 * Reserve a loopback port with nothing listening on it.
 * @returns a port that refuses connections.
 */
async function closedPort(): Promise<number> {
  const server = createServer()
  const port = await new Promise<number>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      if (address === null || typeof address === 'string') {
        reject(new Error(`probe spec: unexpected listener address ${JSON.stringify(address)}`))
        return
      }
      resolve(address.port)
    })
  })
  await new Promise<void>(resolve => server.close(() => { resolve() }))
  return port
}

describe('waitForSidecar', () => {
  it('resolves once the describe route answers 2xx', async () => {
    const port = await startDescribeServer(200)
    await waitForSidecar({
      port,
      intervalMs: 20,
      timeoutMs: 2000,
      signal: new AbortController().signal,
    })
  })

  it('resolves when the listener appears after the wait started', async () => {
    const port = await closedPort()
    const wait = waitForSidecar({
      port,
      intervalMs: 20,
      timeoutMs: 5000,
      signal: new AbortController().signal,
    })
    setTimeout(() => {
      // A late-listening server on the reserved port, answering readiness.
      const server = createServer((req, res) => {
        res.statusCode = req.url === '/api/host.describe' ? 200 : 404
        res.end()
      })
      servers.push(server)
      server.listen(port, '127.0.0.1')
    }, 150)
    await wait
  })

  it('rejects at the deadline with the last non-2xx reason', async () => {
    const port = await startDescribeServer(404)
    await expect(waitForSidecar({
      port,
      intervalMs: 20,
      timeoutMs: 120,
      signal: new AbortController().signal,
    })).rejects.toThrow(/HTTP 404/)
  })

  it('rejects at the deadline when nothing answers the reserved port', async () => {
    const port = await closedPort()
    await expect(waitForSidecar({
      port,
      intervalMs: 20,
      timeoutMs: 120,
      signal: new AbortController().signal,
    })).rejects.toThrow(/did not become ready/)
  })

  it('rejects with the abort message once the signal fires', async () => {
    const port = await closedPort()
    const abort = new AbortController()
    setTimeout(() => { abort.abort() }, 80)
    await expect(waitForSidecar({
      port,
      intervalMs: 20,
      timeoutMs: 5000,
      signal: abort.signal,
    })).rejects.toThrow(PROBE_ABORTED)
  })
})
