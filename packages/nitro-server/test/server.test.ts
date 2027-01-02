import { describe, expect, it } from 'vitest'
import { resolve } from 'pathe'
import { resolveModuleExportNames } from '@nuxt/kit/internal'
import { H3, H3Event } from 'nitro/h3'
import { routeRules } from 'h3/rules'
import { cache } from 'h3/rules/cache'
import * as h3 from 'nitro/h3'
import * as shipped from 'nuxt/server'
import type { RequestEvent } from 'nuxt/server'
import { captureConsole, withDiagnostics } from '../../../test/capture-console.ts'

const delegatePath = resolve(import.meta.dirname, '../src/runtime/server.ts')

describe('the h3-backed `nuxt/server` implementations', () => {
  it('exports every name the portable surface does', async () => {
    const [surface, delegate] = await Promise.all([
      resolveModuleExportNames('nuxt/server', { url: import.meta.url }),
      resolveModuleExportNames(delegatePath, { url: import.meta.url, extensions: ['.ts'] }),
    ])

    expect(surface.length).toBeGreaterThan(0)
    expect(surface.filter(name => !delegate.includes(name))).toEqual([])
  })
})

/**
 * The shipped implementations and h3's have to agree, or a handler behaves differently
 * depending on which server builder the application configured.
 */
describe('parity between the shipped implementations and h3', () => {
  function events (request: Request) {
    const fallback: RequestEvent = {
      req: request.clone(),
      url: new URL(request.url),
      res: { headers: new Headers() },
      context: {},
    }

    return { fallback, h3: new H3Event(request) satisfies RequestEvent }
  }

  async function compare<T> (request: Request, read: (api: typeof shipped, event: RequestEvent) => T | Promise<T>) {
    const { fallback, h3: h3Event } = events(request)
    const settle = async (run: () => T | Promise<T>) => {
      try {
        return { value: await run() }
      } catch (error) {
        return { error: { status: (error as { status?: number }).status } }
      }
    }
    return {
      shipped: await settle(() => read(shipped, fallback)),
      h3: await settle(() => read(h3 as unknown as typeof shipped, h3Event)),
    }
  }

  const post = (body: BodyInit, contentType?: string) => new Request('https://nuxt.com/api', {
    method: 'POST',
    body,
    headers: contentType ? { 'content-type': contentType } : undefined,
  })

  it.for([
    ['a JSON body', post(JSON.stringify({ name: 'nuxt' }), 'application/json')],
    ['a JSON body with charset', post(JSON.stringify({ name: 'nuxt' }), 'application/json; charset=utf-8')],
    ['a suffixed JSON media type', post(JSON.stringify({ ok: true }), 'application/problem+json; charset=utf-8')],
    ['a JSON body with no content type', post(JSON.stringify({ name: 'nuxt' }))],
    ['a URL-encoded body', post('name=nuxt&tag=a&tag=b', 'application/x-www-form-urlencoded')],
    ['an empty body', post('', 'application/json')],
    ['a body that is not JSON', post('not json', 'text/plain')],
  ] as const)('reads %s the same way', async ([, request]) => {
    const { shipped, h3 } = await compare(request, (api, event) => api.readBody(event))
    expect(shipped).toEqual(h3)
  })

  it.for([
    ['no query', 'https://nuxt.com/api'],
    ['one parameter', 'https://nuxt.com/api?name=nuxt'],
    ['a repeated parameter', 'https://nuxt.com/api?tag=a&tag=b'],
    ['an empty value', 'https://nuxt.com/api?name='],
  ] as const)('reads %s the same way', async ([, url]) => {
    const { shipped, h3 } = await compare(new Request(url), (api, event) => api.getQuery(event))
    expect(shipped).toEqual(h3)
  })

  it('reads cookies the same way', async () => {
    const request = new Request('https://nuxt.com/api', { headers: { cookie: 'a=1; b=2' } })
    const { shipped, h3 } = await compare(request, (api, event) => [api.getCookie(event, 'a'), api.getCookie(event, 'missing')])
    expect(shipped).toEqual(h3)
  })

  it.for([
    ['a cookie', (api: typeof shipped, event: RequestEvent) => api.setCookie(event, 'a', '1')],
    ['a cookie with options', (api: typeof shipped, event: RequestEvent) => api.setCookie(event, 'a', '1', { httpOnly: true, path: '/admin' })],
    ['an expired cookie', (api: typeof shipped, event: RequestEvent) => api.deleteCookie(event, 'a')],
    ['an expired cookie with a path', (api: typeof shipped, event: RequestEvent) => api.deleteCookie(event, 'a', { path: '/admin' })],
  ] as const)('writes %s the same way', ([, write]) => {
    const { fallback, h3: h3Event } = events(new Request('https://nuxt.com/api'))
    write(shipped, fallback)
    write(h3 as unknown as typeof shipped, h3Event)

    expect(fallback.res.headers.getSetCookie()).toEqual(h3Event.res.headers.getSetCookie())
  })

  it('reads the request URL the same way', async () => {
    const { shipped, h3 } = await compare(new Request('https://nuxt.com/api?a=1#hash'), (api, event) => api.getRequestURL(event).href)
    expect(shipped).toEqual(h3)
  })

  it.for([
    ['no params', undefined],
    ['encoded params', { id: 'a%20b', path: 'x%2Fy%5Cz%252Fw' }],
  ] as const)('reads %s the same way', ([, params]) => {
    const { fallback, h3: h3Event } = events(new Request('https://nuxt.com/api'))
    fallback.context.params = params
    h3Event.context.params = params
    for (const decode of [false, true]) {
      expect(shipped.getRouterParams(fallback, { decode })).toEqual(h3.getRouterParams(h3Event, { decode }))
      expect(shipped.getRouterParam(fallback, 'id', { decode })).toEqual(h3.getRouterParam(h3Event, 'id', { decode }))
    }
  })

  it.for([
    ['no header', {}],
    ['forwarded headers', { 'host': 'internal:3000', 'x-forwarded-host': ' nuxt.com:8443 , proxy', 'x-forwarded-proto': 'https, http' }],
    ['an unsupported forwarded protocol', { 'x-forwarded-proto': 'ftp' }],
    ['a forwarded IPv6 host', { 'x-forwarded-host': '[::1]:99999' }],
  ] as const)('reads the host, protocol and URL from %s the same way', async ([, headers]) => {
    for (const trust of [false, true]) {
      const options = { xForwardedHost: trust, xForwardedProto: trust }
      const { shipped: a, h3: b } = await compare(new Request('http://internal:3000/api?a=1', { headers }), (api, event) => [api.getRequestURL(event, options).href, api.getRequestHost(event, options), api.getRequestProtocol(event, options)])
      expect(a).toEqual(b)
    }
  })

  it('parses every cookie the same way', async () => {
    const { shipped: a, h3: b } = await compare(new Request('https://nuxt.com/', { headers: { cookie: 'a=1; b=%20; a=2' } }), (api, event) => api.parseCookies(event))
    expect(a).toEqual(b)
  })

  it.for([
    ['no header', {}],
    ['a forwarded chain', { 'x-forwarded-for': ' 203.0.113.1 , 10.0.0.1' }],
    ['an empty forwarded header', { 'x-forwarded-for': ' ' }],
  ] as const)('reads the client IP from %s the same way', async ([, headers]) => {
    for (const xForwardedFor of [false, true]) {
      const { shipped: a, h3: b } = await compare(new Request('https://nuxt.com/api', { headers }), (api, event) => api.getRequestIP(event, { xForwardedFor }))
      expect(a).toEqual(b)
    }
  })

  const schema = {
    '~standard': {
      version: 1 as const,
      vendor: 'test',
      validate: (value: unknown) => (value as { name?: unknown })?.name === 'nuxt' ? { value: { ok: true } } : { issues: [{ message: 'no', path: ['name'] }] },
    },
  }

  it.for<[string, unknown, Record<string, string>]>([
    ['a schema accepting', schema, { name: 'nuxt' }],
    ['a schema refusing', schema, { name: 'vue' }],
    ['a function returning a value', () => ({ ok: 1 }), {}],
    ['a function returning `true`', () => true, { name: 'nuxt' }],
    ['a function refusing', () => false, {}],
    ['a function throwing', () => { throw new Error('bad') }, {}],
  ])('validates a body with %s the same way', async ([, validate, body]) => {
    const settle = (promise: Promise<unknown>) => promise.then(value => ({ value }), (error: any) => ({ error: { status: error.status, statusText: error.statusText, message: error.message, data: error.data } }))
    const { fallback, h3: h3Event } = events(post(JSON.stringify(body), 'application/json'))
    expect(await settle(shipped.readValidatedBody(fallback, validate as never)))
      .toEqual(await settle(h3.readValidatedBody(h3Event, validate as never)))

    const query = events(new Request(`https://nuxt.com/api?${new URLSearchParams(body as Record<string, string>)}`))
    expect(await settle(shipped.getValidatedQuery(query.fallback, validate as never)))
      .toEqual(await settle(h3.getValidatedQuery(query.h3, validate as never)))
  })

  const origin = 'https://nuxt.com'
  const preflight = { origin, 'access-control-request-method': 'PUT', 'access-control-request-headers': 'x-custom' }

  it.for([
    ['defaults on a request', 'GET', { origin }, undefined],
    ['defaults on a preflight', 'OPTIONS', preflight, undefined],
    ['an allowed origin with credentials', 'GET', { origin }, { origin: [origin], credentials: true }],
    ['a refused origin', 'GET', { origin: 'https://evil.test' }, { origin: [/^https:\/\/nuxt\.com$/] }],
    ['a missing origin', 'GET', {}, { origin: () => true }],
    ['a credentialed preflight', 'OPTIONS', preflight, { origin: [origin], credentials: true, maxAge: '600', preflight: { statusCode: 200 } }],
    ['an explicit preflight', 'OPTIONS', preflight, { origin: [origin], methods: ['GET', 'PUT'], allowHeaders: ['x-custom'], exposeHeaders: ['x-exposed'] }],
    ['an OPTIONS request that is not a preflight', 'OPTIONS', { origin }, undefined],
  ] as const)('applies CORS for %s the same way', ([name, method, headers, options]) => {
    const logs = captureConsole()
    try {
      const { fallback, h3: h3Event } = events(new Request('https://nuxt.com/api', { method, headers }))
      const a = shipped.handleCors(fallback, options as never)
      const b = h3.handleCors(h3Event, (options ?? {}) as never)
      expect(a && a.status).toEqual(b && b.status)
      expect([...fallback.res.headers]).toEqual([...h3Event.res.headers])
    } finally {
      logs.restore()
    }
    if (name === 'an allowed origin with credentials') {
      logs.expectOnly([/^\[h3\] CORS:/])
    } else {
      logs.expectNoLogs()
    }
  })

  it.for([
    ['an h3 error', () => new h3.HTTPError({ status: 404 })],
    ['a Nuxt error', () => shipped.createError({ status: 404 })],
    ['a plain error', () => new Error('oops')],
  ] as const)('recognises %s the same way h3 does', ([, construct]) => {
    expect(shipped.isNuxtError(construct())).toBe(h3.HTTPError.isError(construct()))
  })
})

describe('defineHandler given an h3 handler object', () => {
  it('throws NUXT_E8016 pointing to `nitro/h3`', async () => {
    const delegate = await import('../src/runtime/server')
    const input = { middleware: [], handler: () => 'ok' }
    const diagnostic = {
      code: 'NUXT_E8016',
      message: expect.stringContaining('received `object`'),
      fix: expect.stringMatching(/import `defineHandler` from `nitro\/h3`.*`onRequest` or `onBeforeResponse`/),
    }
    withDiagnostics(() => {
      expect(() => delegate.defineHandler(input as never)).toThrow(expect.objectContaining(diagnostic))
      expect(() => delegate.defineEventHandler(input as never)).toThrow(expect.objectContaining(diagnostic))
    }, ['NUXT_E8016', 'NUXT_E8016'])
  })
})

describe('session helpers given an h3 v1 event', () => {
  it('throws NUXT_E8012 naming the helper', async () => {
    const delegate = await import('../src/runtime/server')
    const e = { node: { req: {}, res: {} }, context: {} }
    withDiagnostics(() => {
      expect(() => delegate.useSession(e as never, { password: 'x'.repeat(32) })).toThrow(/NUXT_E8012.*useSession.*import `defineHandler` from `nuxt\/server`/is)
      expect(() => delegate.clearSession(e as never, { password: 'x'.repeat(32) })).toThrow(expect.objectContaining({ status: 500 }))
    }, ['NUXT_E8012', 'NUXT_E8012'])
  })

  it('round-trips a session over the event h3 hands a handler', async () => {
    const delegate = await import('../src/runtime/server')
    const config = { password: 'x'.repeat(32) }
    const first = new H3Event(new Request('http://127.0.0.1/'))
    await delegate.updateSession(first, config, { visits: 1 })
    const cookie = first.res.headers.getSetCookie()[0]!.split(';')[0]!

    const second = new H3Event(new Request('http://127.0.0.1/', { headers: { cookie } }))
    await expect(delegate.getSession(second, config)).resolves.toMatchObject({ data: { visits: 1 } })
  })
})

describe('session helpers with Nitro v3', () => {
  it('stores the query and cookies h3 parses', async () => {
    const delegate = await import('../src/runtime/server')
    const config = { password: 'x'.repeat(32) }
    const e = new H3Event(new Request('http://127.0.0.1/?user=daniel', { headers: { cookie: 'theme=dark' } }))

    await delegate.updateSession(e, config, delegate.getQuery<Record<string, string>>(e))
    await delegate.updateSession(e, config, delegate.parseCookies(e))

    const cookie = e.res.headers.getSetCookie()[0]!.split(';')[0]!
    const next = new H3Event(new Request('http://127.0.0.1/', { headers: { cookie } }))
    expect((await delegate.getSession(next, config)).data).toEqual({ user: 'daniel', theme: 'dark' })
  })

  it('sends the session cookie when the handler throws after writing the session', async () => {
    const delegate = await import('../src/runtime/server')
    const config = { password: 'x'.repeat(32) }
    const app = new h3.H3()
    app.get('/login', delegate.defineHandler(async (event) => {
      await delegate.updateSession(event, config, { attempts: 1 })
      throw new h3.HTTPError({ status: 401 })
    }) as never)
    app.get('/logout', delegate.defineHandler(async (event) => {
      await delegate.clearSession(event, config)
      throw new h3.HTTPError({ status: 403 })
    }) as never)

    const failed = await app.request('/login')
    expect(failed.status).toBe(401)
    expect(failed.headers.get('vary')).toBe('cookie')
    expect(failed.headers.getSetCookie()).toEqual([expect.stringMatching(/^nuxt-session=Fe26\.3\*/)])

    const cookie = failed.headers.getSetCookie()[0]!.split(';')[0]!
    const cleared = await app.request('/logout', { headers: { cookie } })
    expect(cleared.status).toBe(403)
    expect(cleared.headers.get('vary')).toBe('cookie')
    expect(cleared.headers.getSetCookie()).toEqual([expect.stringMatching(/^nuxt-session=;.*Max-Age=0/)])
  })

  /** An app with the plugin, after the `request` hook of a plugin that is registered before it, as those of `nitro.plugins` are. */
  async function withHooks (configure: (app: h3.H3, delegate: typeof import('../src/runtime/server')) => void, onRequest?: (event: h3.H3Event) => unknown) {
    const delegate = await import('../src/runtime/server')
    const { default: plugin } = await import('../src/runtime/plugins/error-cache-control')
    const hooks: Record<string, ((...args: any[]) => unknown)[]> = { request: onRequest ? [onRequest] : [] }
    const app = new h3.H3({
      onRequest: async (event) => {
        for (const fn of hooks.request || []) { await fn(event) }
      },
      onResponse: (response, event) => {
        for (const fn of hooks.response || []) { fn(response, event) }
      },
    })
    configure(app, delegate)
    // plugins run after middleware is registered, and `initNitroPlugins` clears `~dispatch` / `~composed`
    plugin({ h3: app, hooks: { hook: (name: string, fn: (...args: any[]) => unknown) => { (hooks[name] ||= []).push(fn) } } } as never)
    ;(app as unknown as { '~dispatch'?: unknown, '~composed'?: unknown })['~dispatch'] = undefined
    ;(app as unknown as { '~dispatch'?: unknown, '~composed'?: unknown })['~composed'] = undefined
    return app
  }

  describe.each([
    ['no-store', 200, 'private, no-store'],
    ['public, max-age=60', 200, 'private, max-age=60'],
    [undefined, 200, 'private'],
    [undefined, 410, 'private, no-cache'],
  ])('when a handler returns a response with `cache-control` %s and status %i', (own, status, sent) => {
    const headers: Record<string, string> = own ? { 'cache-control': own } : {}

    it.each<[string, () => unknown]>([
      ['a `Response`', () => new Response('ok', { status, headers })],
      ['an h3 `HTTPResponse`', () => new h3.HTTPResponse('ok', { status, headers })],
    ])(`sends %s as \`${sent}\``, async (_, respond) => {
      const app = await withHooks((app, delegate) => {
        app.use(async (event) => { await delegate.getSession(event as never, { password: 'x'.repeat(32) }) })
        app.get('/nuxt', delegate.defineHandler(respond) as never)
        app.get('/h3', h3.defineHandler(respond))
      })

      for (const path of ['/nuxt', '/h3']) {
        const response = await app.request(path)
        expect(response.headers.get('cache-control')).toBe(sent)
        expect(response.headers.get('vary')).toBe('cookie')
      }
    })
  })

  it('lets a returned 401 `Response` expire a session cookie that was written on the event, even from middleware', async () => {
    const config = { password: 'x'.repeat(32) }
    const app = await withHooks((app, delegate) => {
      app.use('/middleware-signout', async (event) => {
        await delegate.updateSession(event as never, config, { user: 'daniel' })
        return new Response('denied', {
          status: 401,
          headers: { 'cache-control': 'no-store', 'set-cookie': 'nuxt-session=; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=Lax' },
        })
      })
      app.use('/signout', async (event) => { await delegate.updateSession(event as never, config, { user: 'daniel' }) })
      app.get('/signout', () => new Response('denied', {
        status: 401,
        headers: { 'set-cookie': 'nuxt-session=; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=Lax' },
      }))
      // the cookie of the `Response` is the one `clearSession` wrote before the session was written again
      app.get('/again', async (event) => {
        await delegate.clearSession(event as never, config)
        await delegate.updateSession(event as never, config, { user: 'daniel' })
        return new Response('denied', { headers: { 'set-cookie': 'nuxt-session=; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=Lax' } })
      })
    })

    expect((await app.request('/again')).headers.getSetCookie()).toEqual([expect.stringMatching(/^nuxt-session=;.*Max-Age=0/)])

    const response = await app.request('/signout')
    expect(response.status).toBe(401)
    expect(response.headers.get('cache-control')).toBe('private, no-cache')
    expect(response.headers.getSetCookie()).toEqual([expect.stringMatching(/^nuxt-session=;.*Max-Age=0/)])

    const fromMiddleware = await app.request('/middleware-signout')
    expect(fromMiddleware.status).toBe(401)
    expect(fromMiddleware.headers.get('cache-control')).toBe('private, no-store')
    expect(fromMiddleware.headers.getSetCookie()).toEqual([expect.stringMatching(/^nuxt-session=;.*Max-Age=0/)])
  })

  it('keeps what the `request` hook of a plugin that is registered earlier has done to a session', async () => {
    const delegate = await import('../src/runtime/server')
    const config = { password: 'x'.repeat(32) }
    let seen: unknown
    const app = await withHooks((app) => {
      app.get('/', async (event) => {
        seen = (await delegate.getSession(event as never, config)).data
        return new Response('ok', { headers: { 'cache-control': 'public, max-age=60' } })
      })
    }, event => delegate.updateSession(event as never, config, { user: 'daniel' }))

    const response = await app.request('/')
    expect(seen).toEqual({ user: 'daniel' })
    expect(response.headers.get('cache-control')).toBe('private, max-age=60')
    expect(response.headers.getSetCookie()).toHaveLength(1)
  })

  it('sends what middleware writes to a session once a render has responded, after what it wrote before', async () => {
    const delegate = await import('../src/runtime/server')
    const { createEvent } = await import('../src/runtime/utils/base')
    const config = { password: 'x'.repeat(32) }
    const app = await withHooks((app) => {
      app.use(async (event, next) => {
        const session = await delegate.useSession(event as never, config)
        const response = await next()
        await (event.url.searchParams.has('clear') ? session.clear() : session.update({ seen: 1 }))
        return response
      })
      // a render takes what is staged for its own response, as a cached route does
      app.get('/', event => new Response('page', { headers: createEvent(event.req as never, event).res.headers }))
    })
    const last = async (response: Response) => {
      const cookie = response.headers.getSetCookie().at(-1)!.split(';')[0]!
      return cookie === 'nuxt-session=' ? 'cleared' : (await delegate.getSession(new H3Event(new Request('http://127.0.0.1/', { headers: { cookie } })), config)).data
    }

    expect(await last(await app.request('/'))).toEqual({ seen: 1 })
    expect(await last(await app.request('/?clear'))).toBe('cleared')
  })

  it('gives a render the session as middleware left it', async () => {
    const delegate = await import('../src/runtime/server')
    const { createEvent } = await import('../src/runtime/utils/base')
    const config = { password: 'x'.repeat(32) }
    const first = new H3Event(new Request('http://127.0.0.1/'))
    await delegate.updateSession(first, config, { user: 'daniel' })
    const cookie = first.res.headers.getSetCookie()[0]!.split(';')[0]!
    const request = () => new H3Event(new Request('http://127.0.0.1/', { headers: { cookie } }))

    const cleared = request()
    await delegate.clearSession(cleared, config)
    expect((await delegate.getSession(createEvent(cleared.req as never, cleared), config)).data).toEqual({})

    // an event without a session must not get `[SESSIONS]: undefined`
    const plain = createEvent(new Request('http://127.0.0.1/') as never, new H3Event(new Request('http://127.0.0.1/')))
    expect(Symbol.for('nuxt:sessions') in plain).toBe(false)

    const updated = request()
    await delegate.updateSession(updated, config, { theme: 'dark' })
    expect((await delegate.getSession(createEvent(updated.req as never, updated), config)).data).toEqual({ user: 'daniel', theme: 'dark' })

    // a cached route replaces the request of its event with one that has no cookie
    const cached = request()
    const session = await delegate.useSession(cached, config)
    ;(cached as { req: Request }).req = new Request('http://127.0.0.1/')
    expect((await delegate.getSession(cached, config)).data).toEqual({})
    const page = createEvent(cached.req as never, cached)
    expect((await delegate.getSession(page, config)).data).toEqual({})
    expect(page.res.headers.getSetCookie()).toEqual([])
    // middleware still has the session it has read once the route has responded
    await session.update({ theme: 'dark' })
    expect(session.data).toEqual({ user: 'daniel', theme: 'dark' })
  })

  it('gives a handler the session as middleware left it once the request body is buffered', async () => {
    const delegate = await import('../src/runtime/server')
    const config = { password: 'x'.repeat(32) }
    const event = new H3Event(new Request('http://127.0.0.1/', { method: 'POST', body: '{}' }))
    await delegate.updateSession(event, config, { user: 'daniel' })
    const { req } = event

    expect(await delegate.defineHandler(async event => (await delegate.getSession(event, config)).data)(event as never)).toEqual({ user: 'daniel' })
    expect(event.req).not.toBe(req)
  })

  it('lets a render replace the session cookie that middleware set, also on an error response', async () => {
    const delegate = await import('../src/runtime/server')
    const { createEvent } = await import('../src/runtime/utils/base')
    const config = { password: 'x'.repeat(32) }
    const app = new h3.H3()
    app.use(async (event) => { await delegate.updateSession(event as never, config, { user: 'daniel' }) })
    app.get('/', async (event) => {
      const render = createEvent(event.req as never, event)
      await delegate.clearSession(render as never, config)
      return new Response('denied', { status: 403, headers: render.res.headers })
    })

    const response = await app.request('/')
    expect(response.status).toBe(403)
    expect(response.headers.getSetCookie()).toEqual([expect.stringMatching(/^nuxt-session=;.*Max-Age=0/)])
  })

  it('keeps `no-store` on a 401 `Response` returned under a `headers` route rule', async () => {
    const config = { password: 'x'.repeat(32) }
    const app = await withHooks((app, { defineHandler, getSession }) => {
      app.use(routeRules({ '/api/**': { headers: { 'cache-control': 'public, max-age=3600' } } }))
      app.get('/api/me', defineHandler(async (event) => {
        await getSession(event, config)
        return new Response('denied', { status: 401, headers: { 'cache-control': 'no-store' } })
      }) as never)
    })

    const response = await app.request('/api/me')
    expect(response.status).toBe(401)
    expect(response.headers.get('cache-control')).toBe('private, no-store')
  })
})

describe('session helpers in a cached route', () => {
  async function serve (rule: Record<string, unknown>) {
    const { defineHandler, getSession, updateSession } = await import('../src/runtime/server')
    const config = { password: 'x'.repeat(32) }
    const app = new H3()
    app.use(defineHandler(async (event) => { await getSession(event, config) }) as never)
    app.use(routeRules({ '/cached': { cache: { maxAge: 60, ...rule } } }, { handlers: { cache } }))
    app.post('/login', defineHandler(async (event) => {
      await updateSession(event, config, await event.req.json())
      return 'ok'
    }) as never)
    app.get('/cached', defineHandler(async event => (await getSession(event, config)).data) as never)

    async function login (user: string) {
      const res = await app.fetch(new Request('http://localhost/login', { method: 'POST', body: JSON.stringify({ user }) }))
      return res.headers.getSetCookie()[0]!.split(';')[0]!
    }
    async function read (cookie?: string) {
      const res = await app.fetch(new Request('http://localhost/cached', { headers: cookie ? { cookie } : undefined }))
      return { data: await res.json(), cookies: res.headers.getSetCookie().length }
    }
    return { alice: await login('alice'), bob: await login('bob'), read }
  }

  it('does not cache the session middleware loaded', async () => {
    const { alice, bob, read } = await serve({})
    expect(await read(alice)).toEqual({ data: {}, cookies: 0 })
    expect(await read(bob)).toEqual({ data: {}, cookies: 0 })
    expect((await read()).data).toEqual({})
  })

  it('reads the session when the cache is keyed on its cookie', async () => {
    const { alice, bob, read } = await serve({ allowCookies: ['nuxt-session'] })
    expect((await read(alice)).data).toEqual({ user: 'alice' })
    expect((await read(bob)).data).toEqual({ user: 'bob' })
    expect((await read()).data).toEqual({})
  })

  it('does not store what a cached route responds with once it writes a session, and sends it private', async () => {
    const { defineHandler, updateSession } = await import('../src/runtime/server')
    const { default: plugin } = await import('../src/runtime/plugins/error-cache-control')
    const hooks: Record<string, ((...args: any[]) => unknown)[]> = {}
    plugin({ hooks: { hook: (name: string, fn: (...args: any[]) => unknown) => { (hooks[name] ||= []).push(fn) } } } as never)
    const app = new H3({
      onRequest: (event) => {
        for (const fn of hooks.request || []) { fn(event) }
      },
      onResponse: (response, event) => {
        for (const fn of hooks.response || []) { fn(response, event) }
      },
    })
    let calls = 0
    app.use(routeRules({ '/cached': { cache: { maxAge: 60 } } }, { handlers: { cache } }))
    app.get('/cached', defineHandler(async (event) => {
      calls++
      return (await updateSession(event, { password: 'x'.repeat(32) }, { user: 'alice' })).data
    }) as never)

    for (const visitor of [1, 2]) {
      const response = await app.fetch(new Request('http://localhost/cached'))
      expect(response.headers.getSetCookie()).toHaveLength(1)
      expect(response.headers.get('cache-control')).toBe('private')
      expect(response.headers.get('vary')).toBe('cookie')
      expect(calls).toBe(visitor)
    }
  })

  it('caches a route keyed on its cookie and does not overwrite a visitor cookie on an unkeyed cached route', async () => {
    const { defineHandler, getSession, updateSession } = await import('../src/runtime/server')
    const { default: plugin } = await import('../src/runtime/plugins/error-cache-control')
    const config = { password: 'x'.repeat(32) }

    for (const [rule, expected] of [
      [{}, {}],
      [{ allowCookies: ['nuxt-session'] }, { user: 'alice' }],
    ] as const) {
      let calls = 0
      const hooks: Record<string, ((...args: any[]) => unknown)[]> = {}
      plugin({ hooks: { hook: (name: string, fn: (...args: any[]) => unknown) => { (hooks[name] ||= []).push(fn) } } } as never)
      const app = new H3({
        onRequest: (event) => {
          for (const fn of hooks.request || []) { fn(event) }
        },
        onResponse: (response, event) => {
          for (const fn of hooks.response || []) { fn(response, event) }
        },
      })
      app.use(routeRules({ '/cached': { cache: { maxAge: 60, ...rule } } }, { handlers: { cache } }))
      app.post('/login', defineHandler(async (event) => {
        await updateSession(event, config, { user: 'alice' })
        return 'ok'
      }) as never)
      app.get('/cached', defineHandler(async (event) => {
        calls++
        return (await getSession(event, config)).data
      }) as never)

      const loginRes = await app.fetch(new Request('http://localhost/login', { method: 'POST' }))
      const cookie = loginRes.headers.getSetCookie()[0]!.split(';')[0]!

      const first = await app.fetch(new Request('http://localhost/cached', { headers: { cookie } }))
      expect(await first.json()).toEqual(expected)
      expect(first.headers.getSetCookie()).toEqual([])

      const second = await app.fetch(new Request('http://localhost/cached', { headers: { cookie } }))
      expect(await second.json()).toEqual(expected)
      expect(second.headers.getSetCookie()).toEqual([])
      expect(second.headers.get('cache-control')).toBe(first.headers.get('cache-control'))
      expect(calls).toBe(1)

      if ('allowCookies' in rule) {
        // cookie-keyed responses are cached on the server but sent private with Vary: cookie on both MISS and HIT
        expect(first.headers.get('cache-control')).toBe('private, max-age=60')
        expect(first.headers.get('vary')).toBe('cookie')
        expect(second.headers.get('cache-control')).toBe('private, max-age=60')
        expect(second.headers.get('vary')).toBe('cookie')
        const guest = await app.fetch(new Request('http://localhost/cached'))
        expect(guest.headers.get('cache-control')).toBe('private, max-age=60')
        expect(guest.headers.get('vary')).toBe('cookie')
      }
    }
  })
})

describe('createEvent', () => {
  it('moves only the error headers that a render already carries', async () => {
    const { createEvent } = await import('../src/runtime/utils/base')
    const event = new H3Event(new Request('http://127.0.0.1/'))
    for (const headers of [event.res.headers, event.res.errHeaders]) {
      headers.set('vary', 'cookie')
      headers.set('cache-control', 'private')
      headers.append('set-cookie', 'session=1')
    }
    event.res.headers.append('vary', 'accept-language')
    event.res.headers.set('x-frame-options', 'SAMEORIGIN')
    event.res.errHeaders.set('x-frame-options', 'DENY')
    event.res.errHeaders.append('set-cookie', 'failed=1')
    event.res.errHeaders.append('set-cookie', 'preference=; Max-Age=0; Path=/; Secure; Partitioned')
    event.res.headers.append('set-cookie', 'preference=light; Path=/; Secure')

    const render = createEvent(event.req as never, event)
    expect([...render.res.headers]).toEqual([
      ['cache-control', 'private'],
      ['set-cookie', 'session=1'],
      ['set-cookie', 'preference=light; Path=/; Secure'],
      ['vary', 'cookie, accept-language'],
      ['x-frame-options', 'SAMEORIGIN'],
    ])
    expect([...event.res.headers]).toEqual([])
    expect([...event.res.errHeaders]).toEqual([
      ['set-cookie', 'failed=1'],
      ['set-cookie', 'preference=; Max-Age=0; Path=/; Secure; Partitioned'],
      ['x-frame-options', 'DENY'],
    ])
  })
})
