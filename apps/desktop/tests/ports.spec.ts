/** Behavior of the loopback free-port reservation. */

import { describe, expect, it } from 'vitest'
import { pickFreePort } from '../src/sidecar/ports.ts'

describe('pickFreePort', () => {
  it('resolves a valid TCP port number', async () => {
    const port = await pickFreePort()
    expect(Number.isInteger(port)).toBe(true)
    expect(port).toBeGreaterThan(0)
    expect(port).toBeLessThanOrEqual(65535)
  })

  it('resolves again after the previous reservation was released', async () => {
    const first = await pickFreePort()
    const second = await pickFreePort()
    expect(Number.isInteger(first)).toBe(true)
    expect(Number.isInteger(second)).toBe(true)
  })
})
