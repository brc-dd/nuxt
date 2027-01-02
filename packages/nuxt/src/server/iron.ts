/**
 * Seals and unseals session cookies with `iron-webcrypto` v3 (`Fe26.3`, AES-256-GCM with HKDF-SHA256).
 *
 * @internal
 */
import { createSealer } from 'iron-webcrypto'
import type { Sealer } from 'iron-webcrypto'
import { defaults as legacyDefaults, unseal as unsealLegacy } from 'iron-webcrypto/legacy'

import type { SessionPassword } from './session'

const sealers = new Map<string, Promise<Sealer>>()

function getSealer (password: SessionPassword): Promise<Sealer> {
  const create = () => createSealer({ secret: password, kdf: 'hkdf-sha256' }, { algorithm: 'aes-256-gcm' })
  if (typeof password !== 'string') {
    return create()
  }
  let sealer = sealers.get(password)
  if (!sealer) {
    if (sealers.size >= 32) { sealers.clear() }
    sealer = create()
    sealer.catch(() => {
      if (sealers.get(password) === sealer) {
        sealers.delete(password)
      }
    })
    sealers.set(password, sealer)
  }
  return sealer
}

/** Seal `value` for `ttl` milliseconds, or without expiry for `0`. It only unseals with the same `context`. */
export async function seal (value: unknown, password: SessionPassword, context: readonly string[], ttl = 0): Promise<string> {
  const sealer = await getSealer(password)
  return sealer.seal(value, { ttl, aad: context })
}

/** Unseal `sealed`, or return `undefined` when it is not valid. Throws for a password that cannot be used. */
export async function unseal (sealed: string, password: SessionPassword, context: readonly string[]): Promise<unknown> {
  const secret = password instanceof Uint8Array ? new Uint8Array(password) : password
  const sealer = await getSealer(secret)
  // the format of Nuxt 4.6 and 4.7
  if (sealed.startsWith('Fe26.2*')) {
    return unsealLegacy(sealed, secret, legacyDefaults).catch(() => undefined)
  }
  return sealer.unseal(sealed, { aad: context }).catch(() => undefined)
}
