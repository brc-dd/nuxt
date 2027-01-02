/**
 * Seals and unseals session cookies with `iron-webcrypto` v3 (`Fe26.3`, AES-256-GCM with HKDF-SHA256).
 *
 * @internal
 */
import { createSealer } from 'iron-webcrypto'
import type { Sealer } from 'iron-webcrypto'
import { defaults as legacyDefaults, unseal as unsealLegacy } from 'iron-webcrypto/legacy'

import type { SessionPassword } from './session'

const MAX_SEALED_LENGTH = 8192
const sealers = new Map<string, Promise<Sealer>>()
const encoder = new TextEncoder()

function validatePassword (password: SessionPassword): void {
  if (typeof password === 'string') {
    if ((password as string & { isWellFormed?: () => boolean }).isWellFormed?.() === false) {
      throw new RangeError('Session password must be a well-formed UTF-16 string.')
    }
    if (encoder.encode(password).byteLength < 32) {
      throw new RangeError('Session password must be at least 32 bytes.')
    }
    return
  }
  if (!(password instanceof Uint8Array)) {
    throw new TypeError('Session password must be a string or Uint8Array.')
  }
  if (password.byteLength < 32) {
    throw new RangeError('Session password must be at least 32 bytes.')
  }
}

function getSealer (password: SessionPassword): Promise<Sealer> {
  const create = () => createSealer({ secret: password, kdf: 'hkdf-sha256' }, { algorithm: 'aes-256-gcm' })
  if (typeof password !== 'string') {
    return create()
  }
  let sealer = sealers.get(password)
  if (!sealer) {
    if (sealers.size >= 32) { sealers.clear() }
    sealers.set(password, sealer = create())
    sealer.catch(() => {
      if (sealers.get(password) === sealer) { sealers.delete(password) }
    })
  }
  return sealer
}

/** Seal `value` for `ttl` milliseconds, or without expiry for `0`. It only unseals with the same `context`. */
export async function seal (value: unknown, password: SessionPassword, context: readonly string[], ttl: number): Promise<string> {
  const sealer = await getSealer(password)
  return sealer.seal(value, { ttl, aad: context })
}

/** Unseal `sealed`, or return `undefined` when it is not valid. A password that cannot be used throws, here or when the session is sealed. */
export async function unseal (sealed: string, password: SessionPassword, context: readonly string[]): Promise<unknown> {
  validatePassword(password)
  if (sealed.length > MAX_SEALED_LENGTH) { return }
  // the format of Nuxt 4.6 and 4.7
  if (sealed.startsWith('Fe26.2*')) {
    return unsealLegacy(sealed, password, legacyDefaults).catch(() => undefined)
  }
  if (!sealed.startsWith('Fe26.3*')) { return }
  const sealer = await getSealer(password)
  return sealer.unseal(sealed, { aad: context }).catch(() => undefined)
}
