import { describe, expect, it } from 'vitest'

import { SESSIONS, finishSessionResponse, keepResponseHeaders, keepSessionPrivate, privateCacheControl } from '../../src/runtime/server/renderer/headers'

describe('privateCacheControl', () => {
  it.each([
    ['', 200, 'private'],
    ['public, max-age=60', 200, 'private, max-age=60'],
    ['s-maxage=60 , Public,stale-while-revalidate=60', 200, 'private, stale-while-revalidate=60'],
    ['private="x-user", no-cache', 200, 'private, no-store'],
    ['no-cache="set-cookie, public"', 200, 'private, no-store'],
    ['public-custom, max-age=60', 200, 'private, public-custom, max-age=60'],
    ['no-store', 200, 'private, no-store'],
    ['', 410, 'private, no-cache'],
    ['private', 410, 'private, no-cache'],
    ['public, max-age=60', 404, 'private, max-age=60'],
  ])('normalises %j (status %i) to %j', (value, status, expected) => {
    expect(privateCacheControl(value, status)).toBe(expected)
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
      res: { headers: new Headers({ 'cache-control': 'private, x-no-store=1', 'set-cookie': 'nuxt-session=stale; Path=/' }) },
      [SESSIONS]: { entries: new Map([['nuxt-session', {}]]), used: true },
    }
    keepResponseHeaders(rotated, new Response('ok', { headers: { 'cache-control': 'public, max-age=60', 'set-cookie': 'nuxt-session=rotated; Path=/' } }))
    expect(rotated.res.headers.has('cache-control')).toBe(false)
    expect(rotated.res.headers.getSetCookie()).toEqual([])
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

    const unused = { [SESSIONS]: { entries: new Map() } }
    const pub = finishSessionResponse(unused, new Response('ok', { headers: { 'cache-control': 'public, max-age=60' } }))
    expect(pub.headers.get('cache-control')).toBe('public, max-age=60')
    expect(pub.headers.get('vary')).toBeNull()

    const headers = new Headers({ vary: '*' })
    keepSessionPrivate(headers)
    expect(headers.get('vary')).toBe('*')
    expect(headers.get('cache-control')).toBe('private')
  })
})
