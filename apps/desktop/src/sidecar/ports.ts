/**
 * Free-port selection for the desktop sidecar: the shell must hand the harness
 * an explicit `--port`, and the harness never reports the port it bound (v1
 * keeps the web-app bundle unchanged), so the shell reserves a loopback port
 * itself and passes it on.
 * @module @deepseek-ai/dsh-desktop/sidecar/ports
 */

import { createServer } from 'node:net'

/**
 * Pick one free TCP port on the loopback interface.
 *
 * The reservation binds an ephemeral listener, reads the OS-assigned port, and
 * releases it immediately for the sidecar to claim; a small race window
 * between release and the sidecar's bind is inherent to this scheme and is
 * accepted because the sidecar retries nothing — its own listen failure fails
 * the boot loud.
 * @returns the reserved port number.
 */
export function pickFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.unref()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      if (address === null || typeof address === 'string') {
        server.close()
        reject(new Error(`desktop: unexpected listener address ${JSON.stringify(address)}`))
        return
      }
      const { port } = address
      server.close(() => { resolve(port) })
    })
  })
}
