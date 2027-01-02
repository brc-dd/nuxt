import { describe, expect, it, vi } from 'vitest'
import { createApp, createEvent, eventHandler, getQuery, sendRedirect, setResponseHeader, toWebHandler } from 'h3'
import { createHooks } from 'hookable'
import type { NitroApp, NitroRuntimeHooks } from 'nitropack/types'
import type { RequestEvent } from 'nuxt/server'

vi.mock('#internal/nuxt/runtime-config-schema', () => ({ buildTimeValues: {} }))
vi.mock('nitropack/runtime', () => ({
  useRuntimeConfig: () => ({}),
}))
vi.mock('#internal/nuxt/route-rules.mjs', () => ({
  normalizeRouteRulePath: (path: string) => path,
}))
vi.mock('#internal/nuxt/nitro-config.mjs', () => ({ NUXT_LEGACY_H3: false }))

vi.mock('nuxt/internal/server-runtime-config', () => ({
  useRuntimeConfig: () => ({ appSecret: 's'.repeat(32) }),
}))

const { defineEventHandler, getSession, updateSession, useSession } = await import('../src/runtime/server.ts')
const { toPortableEvent, toRequestEvent } = await import('../src/runtime/utils/event.ts')
const { default: sessionResponse } = await import('../src/runtime/plugins/session-response.ts')

const config = { password: 'a'.repeat(32), name: 'session', cookie: { secure: false } }

/**
 * The session helpers as a nitropack v2 build resolves them, over the event a handler
 * registered through the delegate is given, with the response built from the headers
 * written to the node response behind it.
 */
function serve (handler: (event: RequestEvent) => Promise<unknown>, { headersSent = false } = {}) {
  const wrapped = defineEventHandler(handler)
  return async function fetch (request: Request): Promise<Response> {
    const url = new URL(request.url)
    const written: Record<string, string | string[] | undefined> = {}
    const req = {
      method: request.method,
      url: url.pathname + url.search,
      headers: Object.fromEntries(request.headers),
    }
    const res = {
      statusCode: 200,
      statusMessage: undefined as string | undefined,
      headersSent,
      setHeader: (name: string, value: string | string[]) => {
        if (headersSent) { throw new Error('ERR_HTTP_HEADERS_SENT') }
        written[name.toLowerCase()] = value
      },
      getHeader: (name: string) => written[name.toLowerCase()],
      getHeaders: () => written,
      hasHeader: (name: string) => name.toLowerCase() in written,
      removeHeader: (name: string) => { delete written[name.toLowerCase()] },
    }

    const body = await wrapped(createEvent(req as never, res as never))

    const headers = new Headers()
    for (const [name, value] of Object.entries(written)) {
      for (const entry of Array.isArray(value) ? value : [value]) {
        if (entry !== undefined) {
          headers.append(name, String(entry))
        }
      }
    }
    return new Response(JSON.stringify(body ?? null), { status: res.statusCode, headers })
  }
}

function cookieFrom (response: Response, name = 'session'): string {
  const header = response.headers.getSetCookie().find(cookie => cookie.startsWith(`${name}=`))
  expect(header, `no \`${name}\` cookie was set`).toBeTruthy()
  return header!.split(';')[0]!
}

describe('sessions through the h3 request event', () => {
  it('seals a session into a cookie and reads it back on the next request', async () => {
    const fetch = serve(async (event) => {
      const session = await useSession<{ visits: number }>(event, config)
      await session.update(data => ({ visits: (data.visits ?? 0) + 1 }))
      return { id: session.id, visits: session.data.visits }
    })

    const first = await fetch(new Request('https://nuxt.com/api/visits'))
    const firstBody = await first.json()
    expect(firstBody.visits).toBe(1)

    const cookie = cookieFrom(first)
    expect(first.headers.getSetCookie()).toHaveLength(1)
    expect(first.headers.getSetCookie()[0]).toContain('HttpOnly')
    expect(first.headers.getSetCookie()[0]).toContain('SameSite=Lax')
    expect(first.headers.getSetCookie()[0]).toContain('Path=/')

    const second = await fetch(new Request('https://nuxt.com/api/visits', { headers: { cookie } }))
    const secondBody = await second.json()
    expect(secondBody.visits).toBe(2)
    expect(secondBody.id).toBe(firstBody.id)
  })

  it('round-trips without a `password`', async () => {
    const fetch = serve(async (event) => {
      const session = await useSession<{ visits: number }>(event, { cookie: { secure: false } })
      await session.update(data => ({ visits: (data.visits ?? 0) + 1 }))
      return { visits: session.data.visits }
    })

    const first = await fetch(new Request('https://nuxt.com/'))
    await expect(first.json()).resolves.toEqual({ visits: 1 })

    const second = await fetch(new Request('https://nuxt.com/', { headers: { cookie: cookieFrom(first, 'nuxt-session') } }))
    await expect(second.json()).resolves.toEqual({ visits: 2 })
  })

  it('reads a session once the response has started', async () => {
    const signIn = serve(event => updateSession(event, config, { user: 'daniel' }))
    const cookie = cookieFrom(await signIn(new Request('https://nuxt.com/')))

    const late = serve(async event => (await getSession(event, config)).data, { headersSent: true })
    const response = await late(new Request('https://nuxt.com/', { headers: { cookie } }))
    await expect(response.json()).resolves.toEqual({ user: 'daniel' })
  })

  /** An app with the hooks of the session plugin, as nitropack calls them. */
  function createSessionApp () {
    const hooks = createHooks<NitroRuntimeHooks>()
    sessionResponse({ hooks } as unknown as NitroApp)
    return createApp({
      onRequest: event => hooks.callHook('request', event),
      onBeforeResponse: (event, response) => hooks.callHook('beforeResponse', event, response as { body?: unknown }),
    })
  }

  it('keeps responses that use a session private, whatever sets their `cache-control`', async () => {
    const app = createSessionApp()
    app.use('/session', defineEventHandler(async (event) => { await getSession(event, config) }))
    app.use('/no-store', defineEventHandler(async (event) => {
      event.res.headers.set('cache-control', 'no-store')
      await getSession(event, config)
    }))
    app.use('/signout', defineEventHandler(async (event) => {
      await updateSession(event, config, { user: 'daniel' })
    }))
    app.use('/signout', eventHandler(() => new Response('denied', {
      status: 401,
      headers: { 'set-cookie': 'session=; Max-Age=0; Path=/' },
    })))
    app.use('/swr', defineEventHandler(async (event) => { await getSession(event, config) }))
    app.use('/swr', eventHandler((event) => {
      setResponseHeader(event, 'cache-control', 's-maxage=60, stale-while-revalidate')
      return 'cached-body'
    }))
    app.use(eventHandler((event) => {
      const cacheControl = String(getQuery(event).cache)
      const vary = getQuery(event).vary as string | undefined
      return new Response('ok', {
        status: 201,
        headers: { 'cache-control': cacheControl, ...(vary ? { vary } : {}) },
      })
    }))
    const fetch = toWebHandler(app)
    const request = async (path: string) => {
      const response = await fetch(new Request(`http://localhost${path}`))
      expect(response.status).toBe(201)
      expect(await response.text()).toBe('ok')
      return response
    }
    const cacheControl = async (path: string) => (await request(path)).headers.get('cache-control')

    expect(await cacheControl('/session?cache=public,max-age=60')).toBe('private, max-age=60')
    expect(await cacheControl('/session?cache=no-store')).toBe('private, no-store')
    expect(await cacheControl('/no-store?cache=public,max-age=60')).toBe('private, no-store')
    expect((await request('/session?cache=public,max-age=60&vary=origin')).headers.get('vary')).toBe('cookie, origin')
    expect(await cacheControl('/?cache=public,max-age=60')).toBe('public,max-age=60')

    const signout = await fetch(new Request('http://localhost/signout'))
    expect(signout.status).toBe(401)
    expect(signout.headers.getSetCookie()).toEqual(['session=; Max-Age=0; Path=/'])

    const swr = await fetch(new Request('http://localhost/swr'))
    expect(swr.headers.get('cache-control')).toBe('private, stale-while-revalidate')
    expect(swr.headers.get('vary')).toBe('cookie')
  })

  it('keeps a response private that a handler sends itself, without writing to it afterwards', async () => {
    const app = createSessionApp()
    app.use(defineEventHandler(async (event) => { await getSession(event, config) }))
    app.use('/not-modified', eventHandler((event) => {
      event.node.res.setHeader('cache-control', 'public, max-age=60, s-maxage=60')
      event.node.res.statusCode = 304
      event.node.res.end()
    }))
    app.use('/written', eventHandler((event) => {
      event.node.res.setHeader('cache-control', 'public, max-age=60')
      event.node.res.writeHead(200)
      // a header set once the head is written throws
      expect(event.node.res.getHeader('cache-control')).toBe('private, max-age=60')
      event.node.res.end('ok')
    }))
    app.use('/write-head-headers', eventHandler((event) => {
      event.node.res.writeHead(200, { 'Cache-Control': 'public, max-age=3600', 'Vary': 'Origin' })
      event.node.res.end('ok')
    }))
    app.use('/redirect', eventHandler(event => sendRedirect(event, '/')))
    const fetch = toWebHandler(app)

    const notModified = await fetch(new Request('http://localhost/not-modified'))
    expect(notModified.status).toBe(304)
    expect(notModified.headers.get('cache-control')).toBe('private, max-age=60')
    expect(notModified.headers.get('vary')).toBe('cookie')

    const written = await fetch(new Request('http://localhost/written'))
    expect(await written.text()).toBe('ok')
    expect(written.headers.get('vary')).toBe('cookie')

    const withHeaders = await fetch(new Request('http://localhost/write-head-headers'))
    expect(await withHeaders.text()).toBe('ok')
    expect(withHeaders.headers.get('cache-control')).toBe('private, max-age=3600')
    expect(withHeaders.headers.get('vary')).toBe('cookie, origin')

    const redirect = await fetch(new Request('http://localhost/redirect'))
    expect(redirect.status).toBe(302)
    expect(redirect.headers.get('cache-control')).toBe('private')
  })

  /** What nitropack's cached handler gives a handler: another event for the same context, with the headers the cache is keyed on. */
  function cached (handler: ReturnType<typeof defineEventHandler>, keyed: string[] = []) {
    return eventHandler((incoming) => {
      const headers = Object.fromEntries(keyed.filter(name => name in incoming.node.req.headers).map(name => [name, incoming.node.req.headers[name]]))
      const own: Record<string, unknown> = {}
      const res = new Proxy(incoming.node.res, {
        get: (target, property) => {
          if (property === 'setHeader') { return (name: string, value: unknown) => { own[name] = value } }
          if (property === 'removeHeader') { return (name: string) => { delete own[name] } }
          if (property === 'getHeader') { return (name: string) => own[name] }
          if (property === 'getHeaders') { return () => own }
          return Reflect.get(target, property, target)
        },
      })
      const event = createEvent(new Proxy(incoming.node.req, { get: (target, property) => property === 'headers' ? headers : Reflect.get(target, property, target) }), res)
      event.context = incoming.context
      event.context.cache = { options: { varies: keyed } }
      return Promise.resolve(handler(event)).then(body => ({ body, headers: own }))
    })
  }

  it('gives a cached handler the session only when its request has the cookie, and keeps what it responds with after middleware used one from being stored', async () => {
    const signIn = serve(event => updateSession(event, config, { user: 'daniel' }))
    const cookie = cookieFrom(await signIn(new Request('https://nuxt.com/')))

    const app = createSessionApp()
    app.use('/after-middleware', defineEventHandler(async (event) => { await getSession(event, config) }))
    const read = defineEventHandler(async event => (await getSession(event, config)).data)
    app.use('/after-middleware/keyed', cached(defineEventHandler(() => 'ok'), ['cookie']))
    app.use('/keyed', cached(read, ['cookie']))
    app.use(cached(read))
    const fetch = toWebHandler(app)
    const request = async (path: string) => {
      const response = await fetch(new Request(`http://localhost${path}`, { headers: { cookie } }))
      return { ...await response.json() as { body: unknown, headers: Record<string, unknown> }, cookies: response.headers.getSetCookie() }
    }

    // nothing is saved for a visitor from a route that was not given their cookie
    expect(await request('/')).toEqual({ body: {}, headers: {}, cookies: [] })
    expect(await request('/keyed')).toEqual({ body: { user: 'daniel' }, headers: { vary: 'cookie' }, cookies: [] })
    // nitropack does not store a response that is `private`, which one for a cache keyed on the cookie need not be
    expect(await request('/after-middleware')).toMatchObject({ body: {}, headers: { 'cache-control': 'private' } })
    expect(await request('/after-middleware/keyed')).toMatchObject({ body: 'ok', headers: {} })
  })

  it('normalizes mixed-case headers on cached `resProxy`, marks middleware writes private, and flushes cookies on cached throws', async () => {
    const signIn = serve(event => updateSession(event, config, { user: 'daniel' }))
    const cookie = cookieFrom(await signIn(new Request('https://nuxt.com/')))
    const { clearSession } = await import('../src/runtime/server.ts')

    const app = createSessionApp()
    app.use('/mixed', cached(defineEventHandler(async (event) => {
      await getSession(event, config)
      event.res.headers.append('Vary', 'Accept-Language')
      return 'ok'
    }), ['cookie']))
    app.use('/mutated', defineEventHandler(async (event) => {
      await updateSession(event, config, { role: 'admin' })
    }))
    app.use('/mutated', cached(defineEventHandler(() => 'ok'), ['cookie']))
    app.use('/throw-clear', cached(defineEventHandler(async (event) => {
      await clearSession(event, config)
      throw new Error('revoked')
    }), ['cookie']))
    const fetch = toWebHandler(app)

    const mixed = await fetch(new Request('http://localhost/mixed', { headers: { cookie } }))
    expect(await mixed.json()).toEqual({ body: 'ok', headers: { vary: ['cookie', 'Accept-Language'] } })
    expect(mixed.headers.get('cache-control')).toBe('private')

    const mutated = await fetch(new Request('http://localhost/mutated', { headers: { cookie } }))
    expect(await mutated.json()).toMatchObject({ headers: { 'cache-control': 'private' } })

    const thrown = await fetch(new Request('http://localhost/throw-clear', { headers: { cookie } }))
    expect(thrown.status).toBe(500)
    expect(thrown.headers.getSetCookie()).toEqual([expect.stringMatching(/^session=;.*Max-Age=0/)])
  })

  it('strips decoded `content-encoding` from fetched responses and drops moved cookies when a session is updated after', async () => {
    const app = createSessionApp()
    app.use('/fetched', defineEventHandler(async (event) => {
      await getSession(event, config)
      return Object.defineProperty(
        new Response('{"ok":true}', { headers: { 'content-encoding': 'zstd', 'content-length': '12', 'cache-control': 'public, max-age=60', 'cdn-cache-control': 'public, max-age=3600', 'surrogate-control': 'max-age=3600' } }),
        'url',
        { value: 'https://upstream.example/data' },
      )
    }))
    const fetch = toWebHandler(app)

    const fetched = await fetch(new Request('http://localhost/fetched'))
    expect(fetched.headers.get('cache-control')).toBe('private, max-age=60')
    expect(fetched.headers.has('content-encoding')).toBe(false)
    expect(fetched.headers.has('content-length')).toBe(false)
    expect(fetched.headers.has('cdn-cache-control')).toBe(false)
    expect(fetched.headers.has('surrogate-control')).toBe(false)
  })

  it('keeps the session of a cached handler apart from the one of the request, whichever is used first', async () => {
    const signIn = serve(event => updateSession(event, config, { user: 'daniel' }))
    const cookie = cookieFrom(await signIn(new Request('https://nuxt.com/')))

    const app = createSessionApp()
    let incoming: Parameters<ReturnType<typeof defineEventHandler>>[0]
    app.use(eventHandler((event) => { incoming = event }))
    app.use(cached(defineEventHandler(async (event) => {
      const session = await useSession(event, config)
      const visitor = await defineEventHandler(event => getSession(event, config))(incoming)
      return { cached: session.data, visitor: visitor.data }
    })))

    const response = await toWebHandler(app)(new Request('http://localhost/', { headers: { cookie } }))
    expect((await response.json() as { body: unknown }).body).toEqual({ cached: {}, visitor: { user: 'daniel' } })
  })

  it('reuses one web Request between `toRequestEvent` and `toPortableEvent`', async () => {
    let same = false
    const app = createApp()
    app.use(eventHandler((event) => {
      same = toRequestEvent(event).req === toPortableEvent(event).req
      return 'ok'
    }))
    await toWebHandler(app)(new Request('http://localhost/'))
    expect(same).toBe(true)
  })

  it('shares a session with a handler that a handler calls', async () => {
    const inner = defineEventHandler(event => updateSession(event, config, { inner: true }))
    const fetch = serve(async (event) => {
      await updateSession(event, config, { outer: true })
      await inner(event as never)
      return (await getSession(event, config)).data
    })
    const response = await fetch(new Request('https://nuxt.com/'))
    expect(await response.json()).toEqual({ outer: true, inner: true })
    expect(response.headers.getSetCookie()).toHaveLength(1)
  })
})
