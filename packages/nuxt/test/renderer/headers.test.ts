import { describe, expect, it } from 'vitest'

import { SESSIONS, copyHeaders, finishSessionResponse, hasNoStore, keepResponseHeaders, keepSessionPrivate, mutableResponse, privateCacheControl, removeCookies } from '../../src/runtime/server/renderer/headers'

describe('privateCacheControl', () => {
  it.each([
    ['', 200, 'private'],
    ['public, max-age=60', 200, 'private, max-age=60'],
    ['s-maxage=60 , Public,stale-while-revalidate=60', 200, 'private, stale-while-revalidate=60'],
    ['private="x-user", no-cache', 200, 'private, no-store'],
    ['no-cache="set-cookie, public"', 200, 'private, no-store'],
    ['public-custom, max-age=60', 200, 'private, public-custom, max-age=60'],
    ['no-store', 200, 'private, no-store'],
    ['', 301, 'private, no-cache'],
    ['', 308, 'private, no-cache'],
    ['', 410, 'private, no-cache'],
    ['private', 410, 'private, no-cache'],
    ['must-revalidate', 410, 'private, must-revalidate, no-cache'],
    ['no-store', 410, 'private, no-store'],
    ['public, max-age=60', 404, 'private, max-age=60'],
  ])('normalises %j (status %i) to %j', (value, status, expected) => {
    expect(privateCacheControl(value, status)).toBe(expected)
  })
})

describe('hasNoStore', () => {
  it('matches the directive token without false positives in quoted arguments', () => {
    expect(hasNoStore('no-store')).toBe(true)
    expect(hasNoStore('private, no-store')).toBe(true)
    expect(hasNoStore('no-cache="set-cookie, no-store"')).toBe(false)
    expect(hasNoStore('x-no-store=1')).toBe(false)
  })
})

describe('keepResponseHeaders', () => {
  it('lets a returned response keep its cache-control unless the event has no-store, and drop expired session cookies', () => {
    const event = {
      res: {
        headers: new Headers({ 'cache-control': 'private', 'set-cookie': 'nuxt-session=updated; Path=/' }),
        errHeaders: new Headers({ 'set-cookie': 'nuxt-session=updated; Path=/' }),
      },
      [SESSIONS]: { entries: new Map([['nuxt-session', {}]]), used: true },
    }
    const response = new Response('denied', {
      status: 401,
      headers: {
        'cache-control': 'public, max-age=60',
        'set-cookie': 'nuxt-session=; Max-Age=0; Path=/',
      },
    })
    keepResponseHeaders(event, response)
    expect(event.res.headers.has('cache-control')).toBe(false)
    expect(event.res.headers.getSetCookie()).toEqual([])
    expect(event.res.errHeaders.getSetCookie()).toEqual([])

    const noStore = {
      res: { headers: new Headers({ 'cache-control': 'private, no-store' }) },
      [SESSIONS]: { entries: new Map([['nuxt-session', {}]]), used: true },
    }
    keepResponseHeaders(noStore, new Response('ok', { headers: { 'cache-control': 'public, max-age=60' } }))
    expect(noStore.res.headers.get('cache-control')).toBe('private, no-store')

    const rotated = {
      res: { headers: new Headers([['cache-control', 'private, x-no-store=1'], ['set-cookie', 'theme=dark; Path=/'], ['set-cookie', 'nuxt-session=stale; Path=/']]) },
      [SESSIONS]: { entries: new Map([['nuxt-session', {}]]), used: true },
    }
    keepResponseHeaders(rotated, new Response('ok', { headers: { 'cache-control': 'public, max-age=60', 'set-cookie': 'nuxt-session=rotated; Path=/' } }))
    expect(rotated.res.headers.has('cache-control')).toBe(false)
    // only the cookie the response replaces is dropped
    expect(rotated.res.headers.getSetCookie()).toEqual(['theme=dark; Path=/'])

    // nothing is touched for a request without a session, or for what is not a response
    const untouched = { res: { headers: new Headers({ 'cache-control': 'no-cache' }) }, [SESSIONS]: { entries: new Map() } }
    keepResponseHeaders(untouched, new Response('ok', { headers: { 'cache-control': 'public' } }))
    keepResponseHeaders(rotated, { headers: { 'set-cookie': 'theme=light' } })
    expect(untouched.res.headers.get('cache-control')).toBe('no-cache')
    expect(rotated.res.headers.getSetCookie()).toEqual(['theme=dark; Path=/'])
  })

  it('keeps a later write when the response has a copy of an earlier one, and what is set for a response no session has marked', () => {
    const rendered = {
      res: { headers: new Headers({ 'set-cookie': 'nuxt-session=later; Path=/' }) },
      [SESSIONS]: { entries: new Map([['nuxt-session', {}]]), used: true, moved: new Set(['nuxt-session=earlier; Path=/']) },
    }
    keepResponseHeaders(rendered, new Response('page', { headers: { 'set-cookie': 'nuxt-session=earlier; Path=/' } }))
    expect(rendered.res.headers.getSetCookie()).toEqual(['nuxt-session=later; Path=/'])

    const unmarked = {
      res: { headers: new Headers({ 'cache-control': 'public, max-age=60, s-maxage=60' }) },
      [SESSIONS]: { entries: new Map([['nuxt-session;cached', {}]]) },
    }
    keepResponseHeaders(unmarked, new Response('cached', { headers: { 'cache-control': 'max-age=60' } }))
    expect(unmarked.res.headers.get('cache-control')).toBe('public, max-age=60, s-maxage=60')

    // errHeaders cache-control is cleared when response sets its own, and no-store on headers is mirrored to errHeaders
    const errWithRule = {
      res: {
        headers: new Headers({ 'cache-control': 'private' }),
        errHeaders: new Headers({ 'cache-control': 'public, max-age=3600' }),
      },
      [SESSIONS]: { entries: new Map([['nuxt-session', {}]]), used: true },
    }
    keepResponseHeaders(errWithRule, new Response('denied', { status: 401, headers: { 'cache-control': 'no-store' } }))
    expect(errWithRule.res.headers.has('cache-control')).toBe(false)
    expect(errWithRule.res.errHeaders.has('cache-control')).toBe(false)

    const errWithNoStore = {
      res: {
        headers: new Headers({ 'cache-control': 'private, no-store' }),
        errHeaders: new Headers({ 'cache-control': 'public, max-age=3600' }),
      },
      [SESSIONS]: { entries: new Map([['nuxt-session', {}]]), used: true },
    }
    keepResponseHeaders(errWithNoStore, new Response('denied', { status: 401, headers: { 'cache-control': 'public, max-age=60' } }))
    expect(errWithNoStore.res.errHeaders.get('cache-control')).toBe('no-store')

    // a malformed Set-Cookie without `=` does not drop a real session cookie
    const malformed = {
      res: { headers: new Headers({ 'set-cookie': 'nuxt-session=real; Path=/' }) },
      [SESSIONS]: { entries: new Map([['nuxt-session', {}]]), used: true },
    }
    keepResponseHeaders(malformed, new Response('ok', { headers: { 'set-cookie': 'nuxt-session; Path=/' } }))
    expect(malformed.res.headers.getSetCookie()).toEqual(['nuxt-session=real; Path=/'])
  })
})

describe('copyHeaders', () => {
  it('leaves out what describes the encoded body of a response that `fetch()` has decoded', () => {
    for (const encoding of ['gzip', 'x-gzip', 'deflate', 'br', 'zstd', 'gzip, zstd']) {
      const headers = { 'content-encoding': encoding, 'content-length': '96', 'content-type': 'application/json' }
      const fetched = Object.defineProperty(new Response('{}', { headers }), 'url', { value: 'https://nuxt.com/api' })
      expect(Object.fromEntries(copyHeaders(fetched)), encoding).toEqual({ 'content-type': 'application/json' })
    }
    const headers = { 'content-encoding': 'gzip', 'content-length': '96', 'content-type': 'application/json' }
    expect(Object.fromEntries(copyHeaders(new Response('{}', { headers })))).toEqual(headers)

    // null-body (HEAD/304) and encodings undici does not auto-decode keep their headers
    const head = Object.defineProperty(new Response(null, { status: 304, headers }), 'url', { value: 'https://nuxt.com/api' })
    expect(Object.fromEntries(copyHeaders(head))).toEqual(headers)
    for (const encoding of ['x-deflate', 'x-br', 'gzip,']) {
      const raw = { 'content-encoding': encoding, 'content-length': '96', 'content-type': 'text/plain;charset=UTF-8' }
      const fetched = Object.defineProperty(new Response('raw', { headers: raw }), 'url', { value: 'https://nuxt.com/api' })
      expect(Object.fromEntries(copyHeaders(fetched)), encoding).toEqual(raw)
    }
  })
})

describe('removeCookies', () => {
  it('ignores malformed cookies without `=`, resets invalid trailing Path, and recognizes Partitioned=', () => {
    const staged = new Headers()
    staged.append('set-cookie', 'a=1; Path=/')
    staged.append('set-cookie', 'b=1')
    staged.append('set-cookie', 'c=1; Path=/; Secure; Partitioned')
    const sent = new Headers()
    sent.append('set-cookie', 'a; Path=/')
    sent.append('set-cookie', 'b=2; Path=/foo; Path=invalid')
    sent.append('set-cookie', 'c=2; Path=/; Secure; Partitioned=')
    removeCookies(staged, sent)
    expect(staged.getSetCookie()).toEqual(['a=1; Path=/'])
  })
})

describe('finishSessionResponse', () => {
  it('makes responses private and adds vary: cookie only when the request used a session', () => {
    const used = { [SESSIONS]: { used: true, entries: new Map() } }
    const res = finishSessionResponse(used, new Response('ok', { headers: { 'cache-control': 'public, max-age=60', 'vary': 'accept-encoding' } }))
    expect(res.headers.get('cache-control')).toBe('private, max-age=60')
    expect(res.headers.get('vary')).toBe('accept-encoding, cookie')

    const redirect = finishSessionResponse(used, Response.redirect('https://nuxt.com/login', 302))
    expect(redirect.status).toBe(302)
    expect(redirect.headers.get('location')).toBe('https://nuxt.com/login')
    expect(redirect.headers.get('cache-control')).toBe('private')
    expect(redirect.headers.get('vary')).toBe('cookie')

    const err = finishSessionResponse(used, new Response('gone', { status: 410 }))
    expect(err.headers.get('cache-control')).toBe('private, no-cache')

    // a response that cannot be rebuilt, such as `Response.error()` or a `101`, is left as it is
    const error = Response.error()
    expect(finishSessionResponse(used, error)).toBe(error)
    expect(mutableResponse(error)).toBe(error)

    const unused = { [SESSIONS]: { entries: new Map() } }
    const pub = finishSessionResponse(unused, new Response('ok', { headers: { 'cache-control': 'public, max-age=60' } }))
    expect(pub.headers.get('cache-control')).toBe('public, max-age=60')
    expect(pub.headers.get('vary')).toBeNull()

    const headers = new Headers({ 'vary': '*', 'cdn-cache-control': 'public, max-age=3600', 'surrogate-control': 'max-age=3600' })
    keepSessionPrivate(headers)
    expect(headers.get('vary')).toBe('*')
    expect(headers.get('cache-control')).toBe('private')
    expect(headers.has('cdn-cache-control')).toBe(false)
    expect(headers.has('surrogate-control')).toBe(false)
  })
})
