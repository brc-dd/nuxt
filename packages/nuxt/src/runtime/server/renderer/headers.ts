import { appendVary } from './error.ts'

/**
 * `policy` with the directives of `previous` that do not restrict what a page loads, such as
 * `frame-ancestors`, as further policies: browsers enforce every policy in a list.
 *
 * @internal
 */
export function keepDocumentDirectives (policy: string, previous: string | null | undefined): string {
  const own = policy.split(/[;,]\s*/)
  const kept = (previous ?? '').split(',').map(value => value.split(';').map(directive => directive.trim())
    .filter(directive => directive && !/^[a-z-]+-src(?:-elem|-attr)?(?:\s|$)/i.test(directive) && !own.includes(directive)).join('; '))
  return [policy, ...kept.filter(Boolean)].join(', ')
}

/**
 * Layer `overlay` onto `base`, merging `vary` and appending `set-cookie` values `base` lacks.
 *
 * @internal
 */
export function mergeHeaders (base: Headers, overlay: Headers, ignore?: Set<string>): Headers {
  for (const [name, value] of overlay) {
    if (name === 'set-cookie' || ignore?.has(name)) { continue }
    if (name === 'vary') {
      appendVary(base, value)
    } else {
      base.set(name, value)
    }
  }
  if (!ignore?.has('set-cookie')) {
    const cookies = overlay.getSetCookie()
    if (cookies.length) {
      const existing = new Set(base.getSetCookie())
      for (const cookie of cookies) {
        if (!existing.has(cookie)) {
          base.append('set-cookie', cookie)
        }
      }
    }
  }
  return base
}

/** Where `nuxt/server` holds the sessions of an event, which the page render is given too. */
export const SESSIONS: unique symbol = Symbol.for('nuxt:sessions') as never

/**
 * Let the `response` a handler returns keep what a session on the event would override: its
 * `cache-control`, unless the event has `no-store`, and the sessions it signs out of.
 *
 * @internal
 */
export function keepResponseHeaders (event: { res: { headers: Headers, errHeaders?: Headers }, [SESSIONS]?: unknown }, response: unknown): void {
  const sessions = event[SESSIONS] as { entries: Map<string, unknown>, used?: boolean, moved?: Set<string> } | undefined
  const own = (response as { headers?: unknown } | undefined)?.headers
  if (!sessions?.used || !(own instanceof Headers)) { return }
  const { headers, errHeaders = headers } = event.res
  // mirror `no-store` onto `errHeaders` so a 4xx/5xx `Response` cannot drop it
  if (hasNoStore(headers.get('cache-control')) && errHeaders !== headers && !hasNoStore(errHeaders.get('cache-control'))) {
    errHeaders.set('cache-control', 'no-store')
  }
  if (own.has('cache-control')) {
    for (const staged of new Set([headers, errHeaders])) {
      if (!hasNoStore(staged.get('cache-control'))) {
        staged.delete('cache-control')
      }
    }
  }
  const nameOf = (cookie: string) => {
    const eq = cookie.indexOf('=')
    return eq === -1 ? '' : cookie.slice(0, eq).trim()
  }
  const replaced = own.getSetCookie()
    // a cookie that left with the response before a session was written again is a copy, which that write replaces
    .filter(cookie => !sessions.moved?.has(cookie))
    .map(nameOf)
    .filter(name => name && (sessions.entries.has(name) || sessions.entries.has(`${name};cached`)))
  for (const staged of replaced.length ? new Set([headers, errHeaders]) : []) {
    replaceCookies(staged, staged.getSetCookie().filter(cookie => !replaced.includes(nameOf(cookie))))
  }
}

/**
 * Clone `response` if its headers are immutable (such as from `fetch()` or `Response.redirect()`).
 *
 * @internal
 */
export function mutableResponse (response: Response): Response {
  if (response.status < 200 || response.status > 599) { return response }
  try {
    response.headers.delete('x-nuxt-mutable')
    return response
  } catch {
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers: copyHeaders(response),
    })
  }
}

/**
 * The headers for a copy of `response`. `fetch()` has decoded the body of a response it returned,
 * which a server only knows from its `url`, and a copy has none.
 *
 * @internal
 */
export function copyHeaders (response: Response): Headers {
  const headers = new Headers(response.headers)
  if (response.url && response.body && /^\s*(?:x-gzip|gzip|deflate|br|zstd)(?:\s*,\s*(?:x-gzip|gzip|deflate|br|zstd))*\s*$/i.test(headers.get('content-encoding') || '')) {
    headers.delete('content-encoding')
    headers.delete('content-length')
  }
  return headers
}

/**
 * Keep the response private when its request used a session, whatever has set its `cache-control`.
 *
 * @internal
 */
export function finishSessionResponse (event: object, response: Response): Response {
  if (!usesSession(event) || response.status < 200 || response.status > 599) { return response }
  const mutable = mutableResponse(response)
  keepSessionPrivate(mutable.headers, mutable.status)
  return mutable
}

/** @internal */
export function hasNoStore (value: string | null | undefined): boolean {
  return /(?:^|,)\s*no-store(?=$|[\s,])/i.test((value || '').replace(/"(?:\\.|[^"\\])*"/g, ''))
}

/** @internal */
export function usesSession (event: object): boolean {
  const target = event as { [SESSIONS]?: { used?: boolean }, context?: { [SESSIONS]?: { used?: boolean } } }
  return !!(target[SESSIONS]?.used || target.context?.[SESSIONS]?.used)
}

/**
 * Keep a shared cache from storing a response that used a session.
 *
 * @internal
 */
export function keepSessionPrivate (headers: Headers, status?: number): void {
  appendVary(headers, 'cookie')
  headers.set('cache-control', privateCacheControl(headers.get('cache-control') || '', status))
  headers.delete('cdn-cache-control')
  headers.delete('surrogate-control')
}

/**
 * The `cache-control` value without the leading `private` a session added, so error cache-control
 * inspects the route's own directives.
 *
 * @internal
 */
export function stripSessionPrivate (event: object, value: string | null | undefined): string | undefined {
  if (!value) { return undefined }
  return usesSession(event) ? value.replace(/^private(?:, |$)/, '') || undefined : value
}

/**
 * The `cache-control` value without what lets a shared cache store the response.
 *
 * @internal
 */
export function privateCacheControl (value = '', status = 200): string {
  // a quoted value can have commas in it
  const directives = value.includes('"') ? ['no-store'] : value.split(',').map(directive => directive.trim())
  const kept = directives.filter(directive => directive && !/^(?:public|private|s-maxage)(?=$|[=\s])/i.test(directive))
  // a browser may keep a redirect (301/308) or an error (such as a `410`) unless freshness is bounded
  const needsNoCache = (status >= 400 || status === 301 || status === 308)
    && !kept.some(directive => /^(?:no-cache|no-store|max-age)(?=$|[=\s])/i.test(directive))
  return ['private', ...kept, ...(needsNoCache ? ['no-cache'] : [])].join(', ')
}

/**
 * Remove the cookies from `headers` that `sent` sets for the same scope, as a browser keeps the last one.
 *
 * @internal
 */
export function removeCookies (headers: Headers, sent: Headers): void {
  const existing = headers.getSetCookie()
  const sentCookies = sent.getSetCookie()
  if (!existing.length || !sentCookies.length) { return }
  const keys = new Set(sentCookies.map(cookieKey).filter(Boolean))
  if (!keys.size) { return }
  const kept = existing.filter((cookie) => {
    const key = cookieKey(cookie)
    return !key || !keys.has(key)
  })
  if (kept.length === existing.length) { return }
  replaceCookies(headers, kept)
}

function replaceCookies (headers: Headers, cookies: string[]): void {
  headers.delete('set-cookie')
  for (const cookie of cookies) {
    headers.append('set-cookie', cookie)
  }
}

function cookieKey (cookie: string): string {
  const [pair, ...attrs] = cookie.split(';')
  const pairEq = pair!.indexOf('=')
  if (pairEq === -1) { return '' }
  let domain = ''
  let path = ''
  let partitioned = ''
  for (const attr of attrs) {
    const eq = attr.indexOf('=')
    const key = (eq === -1 ? attr : attr.slice(0, eq)).trim().toLowerCase()
    if (key === 'partitioned') {
      partitioned = '1'
      continue
    }
    if (eq === -1) { continue }
    const value = attr.slice(eq + 1).trim()
    if (key === 'domain' && value) {
      domain = value.replace(/^\./, '').toLowerCase()
    } else if (key === 'path') {
      path = value.startsWith('/') ? value : ''
    }
  }
  return `${pair!.slice(0, pairEq).trim()}\0${domain}\0${path}\0${partitioned}`
}
