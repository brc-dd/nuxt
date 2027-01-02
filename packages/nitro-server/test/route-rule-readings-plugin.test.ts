import { beforeAll, describe, expect, it, vi } from 'vitest'
import { createHooks } from 'hookable'
import { createMatcherFromFind } from 'h3/rules'
import { H3, HTTPError, composeMiddleware, mockEvent } from 'nitro/h3'
import type { NitroApp } from 'nitro/types'

import { getReadingRouteRules, getServedRouteRules } from '../src/runtime/utils/route-rule-readings.ts'
import { loadRouting } from './routing-module.ts'
import type { RoutingModule } from './routing-module.ts'

const state = vi.hoisted(() => ({ routing: undefined as RoutingModule | undefined }))

vi.mock('nitro', () => ({ definePlugin: (plugin: unknown) => plugin }))
vi.mock('nitro/app', async () => {
  const { createMatcherFromFind } = await import('h3/rules')
  return { getRouteRules: (method: string, path: string) => createMatcherFromFind(state.routing!.findRouteRules)(method, path) }
})
vi.mock('#nitro/virtual/routing', () => ({
  getServedRouteRules: (method: string, path: string) => state.routing!.getServedRouteRules(method, path),
  getWrittenHeaders: (method: string, path: string) => state.routing!.getWrittenHeaders(method, path),
  getServedReadingRouteRules: (...args: Parameters<RoutingModule['getServedReadingRouteRules']>) => state.routing!.getServedReadingRouteRules(...args),
}))

const { default: plugin } = await import('../src/runtime/plugins/route-rule-readings.ts')
const { default: middleware } = await import('../src/runtime/middleware/route-rule-readings.ts')

const hooks = createHooks<Record<string, (...args: any[]) => void>>()
const nitroApp = { hooks } as unknown as NitroApp
;(plugin as (app: NitroApp) => void)(nitroApp)

const routeRules: Record<string, Record<string, any>> = {
  '/h/**': { headers: { 'cache-control': 'private, no-store', 'x-rule': 'h' } },
  '/h/:section/:id': { headers: { 'cache-control': 'public, max-age=600', 'x-rule': 'h-detail' } },
  '/s/**': { headers: { 'Cache-Control': 'public, max-age=60', 'x-rule': 's' } },
  '/s/:section/:id': { swr: 600 },
  '/api/**': { headers: { 'access-control-allow-origin': 'https://a.example', 'x-rule': 'api' } },
  '/api/:id': { headers: { 'access-control-allow-origin': 'https://b.example', 'x-rule': 'api-detail' } },
  '/c/**': { headers: { 'cache-control': 'private, no-store', 'access-control-allow-origin': 'https://a.example' } },
  '/c/:id': { swr: 600, headers: { 'cache-control': 'public, max-age=600', 'access-control-allow-origin': '*' } },
  '/o/**': { headers: { 'x-rule': 'o', 'x-other': 'o' } },
  '/o/a/:id': { headers: { 'x-rule': 'o-id', 'x-other': 'o-id' } },
  '/o/a/b': { headers: { 'x-rule': 'o-b', 'x-other': 'o' } },
  '/same/**': { headers: { 'cache-control': 'public, max-age=60', 'x-rule': 'same' } },
  '/same/:section/:id': { headers: { 'cache-control': 'public, max-age=60', 'x-rule': 'same-detail' } },
  '/m/**': { swr: 600 },
  '/m/:id': { appMiddleware: { auth: true } },
  '/e/**': { headers: { 'cache-control': 'private, no-store', 'x-rule': 'e' } },
  '/e/é': { swr: 600, headers: { 'cache-control': 'public, max-age=600', 'x-rule': 'e-accent' } },
  '/e/a b': { swr: 600, headers: { 'cache-control': 'public, max-age=600', 'x-rule': 'e-space' } },
}

async function runMiddleware (path: string, cacheControl = 'public, max-age=600') {
  const event = mockEvent(`http://nuxt${path}`)
  event.context.routeRules = createMatcherFromFind(state.routing!.findRouteRules)('GET', path).routeRules
  await hooks.callHook('request', event)
  event.res.headers.set('cache-control', cacheControl)
  await middleware(event)
  return event.res.headers.get('cache-control')
}

async function respond (path: string, headers?: Record<string, string>) {
  const event = mockEvent(`http://nuxt${path}`)
  await hooks.callHook('request', event)
  event.context.routeRules = createMatcherFromFind(state.routing!.findRouteRules)('GET', path).routeRules
  const response = new Response('ok', { headers: headers ?? event.context.routeRules.headers as Record<string, string> })
  await hooks.callHook('response', response, event)
  return { response, context: event.context }
}

describe('route rule readings plugin', () => {
  beforeAll(async () => {
    state.routing = await loadRouting(routeRules)
  })

  it('records on the Nitro app the rules for a path as written', () => {
    expect(getServedRouteRules(nitroApp, 'GET', '/h/a%2Fb')).toEqual({ headers: { 'cache-control': 'private, no-store', 'x-rule': 'h' } })
    expect(getServedRouteRules(nitroApp, 'GET', '/h/a/b')).toEqual({ headers: { 'cache-control': 'public, max-age=600', 'x-rule': 'h-detail' } })
  })

  it('sends private, no-store for a path whose readings match different cache-control headers', async () => {
    expect((await respond('/h/a/b')).response.headers.get('cache-control')).toBe('public, max-age=600')
    for (const path of ['/h/a%2Fb', '/h/a//b', '/h//a/b', '/h/a/x/..%2Fb']) {
      const { response } = await respond(path)
      expect(response.headers.get('cache-control'), path).toBe('private, no-store')
      expect(response.headers.get('x-rule'), path).toBe(path.includes('..') ? 'h' : 'h-detail')
    }
  })

  it('sends the headers of the most specific rule for a path as written', async () => {
    for (const [path, rule] of [['/o/a/b', 'o-b'], ['/o/a%2Fb', 'o-b'], ['/o/a/x%2F..%2Fb', 'o-id']] as const) {
      const { response } = await respond(path)
      expect(response.headers.get('x-rule'), path).toBe(rule)
      expect(response.headers.get('x-other'), path).toBe(rule === 'o-b' ? 'o' : rule)
    }
  })

  it('leaves out an access-control header the readings of a path disagree on', async () => {
    expect((await respond('/api/a')).response.headers.get('access-control-allow-origin')).toBe('https://b.example')
    const { response } = await respond('/api//a')
    expect(response.headers.get('access-control-allow-origin')).toBeNull()
    expect(response.headers.get('x-rule')).toBe('api-detail')
  })

  it('sends private, no-store and leaves out access-control headers when a wider rule matches another reading of the path', async () => {
    expect((await respond('/c/a')).response.headers.get('cache-control')).toBe('public, max-age=600')
    const { response, context } = await respond('/c/a%2Fb')
    expect(getReadingRouteRules(context)).toEqual({ headers: { 'cache-control': 'private, no-store' } })
    expect(response.headers.get('cache-control')).toBe('private, no-store')
    expect(response.headers.get('access-control-allow-origin')).toBeNull()
  })

  it('keeps an access-control header a handler sets on a response the rule did not apply to', async () => {
    const { response } = await respond('/api//a', { 'access-control-allow-origin': 'https://handler.example' })
    expect(response.headers.get('access-control-allow-origin')).toBe('https://handler.example')
  })

  it('keeps a cache-control every reading agrees on', async () => {
    expect((await respond('/same/a%2Fb')).response.headers.get('cache-control')).toBe('public, max-age=60')
  })

  it('records private, no-store for a request a cache rule from another reading applies to', async () => {
    expect(getReadingRouteRules((await respond('/s/a/b')).context)).toBeUndefined()
    const { response, context } = await respond('/s/a%2Fb')
    expect(getReadingRouteRules(context)).toEqual({ headers: { 'x-rule': 's', 'cache-control': 'private, no-store' } })
    expect(response.headers.get('cache-control')).toBe('private, no-store')
  })

  it('sets the recorded cache-control on the response of a request before its handler runs', async () => {
    expect(await runMiddleware('/c/a%2Fb')).toBe('private, no-store')
    expect(await runMiddleware('/s/a%2Fb')).toBe('private, no-store')
  })

  it('keeps the cache-control a middleware sets on a request whose readings agree on the cache-control rule', async () => {
    expect(getReadingRouteRules((await respond('/same/a%2Fb')).context)).toBeDefined()
    expect(await runMiddleware('/same/a%2Fb', 'private, no-store')).toBe('private, no-store')
  })

  it('leaves the cache-control of a request whose readings match the same rules', async () => {
    for (const path of ['/c/a', '/s/a/b', '/h/a']) {
      expect(await runMiddleware(path), path).toBe('public, max-age=600')
    }
  })

  it('records private, no-store when the path with its slashes collapsed and encoded slashes kept matches other rules', async () => {
    expect(getReadingRouteRules((await respond('/m//a/b')).context)).toBeUndefined()
    const { response, context } = await respond('/m//a%2Fb')
    expect(context.routeRules).toMatchObject({ cache: { swr: true, maxAge: 600 } })
    expect(context.routeRules).not.toHaveProperty('appMiddleware')
    expect(getReadingRouteRules(context)).toEqual({ headers: { 'cache-control': 'private, no-store' } })
    expect(response.headers.get('cache-control')).toBe('private, no-store')
  })

  it('records nothing for a path whose readings match the same rules', async () => {
    for (const path of ['/h/a/b', '/h/a', '/h/a%2F', '/api/a', '/other//a', '/e/%C3%A9', '/e/a%20b']) {
      expect(getReadingRouteRules((await respond(path)).context), path).toBeUndefined()
    }
  })
})

describe('header rules for a path with encoded slashes', () => {
  const orderRules: Record<string, Record<string, any>> = {
    '/h/**': { headers: { 'x-rule': 'h' } },
    '/h/a/:id': { headers: { 'x-rule': 'h-a-id' } },
    '/h/a/b': { headers: { 'x-rule': 'h-a-b' } },
    '/p/**': { headers: { 'x-rule': 'p' } },
    '/p/:id': { headers: { 'x-rule': 'p-id' } },
    '/p/a/**': { headers: { 'x-other': 'p-a' } },
    '/m/**': { headers: { 'x-rule': 'm' } },
    'GET /m/:id': { headers: { 'x-rule': 'm-get' } },
    'POST /m/a/**': { headers: { 'x-other': 'm-post' } },
  }

  async function createApp (...args: Parameters<typeof loadRouting>) {
    state.routing = await loadRouting(...args)
    const appHooks = createHooks<Record<string, (...args: any[]) => void>>()
    const h3 = new H3({
      silent: true,
      onRequest: event => appHooks.callHook('request', event),
      onResponse: (response, event) => appHooks.callHook('response', response, event),
    })
    h3.use((event, next) => {
      const { routeRules, routeRuleMiddleware } = createMatcherFromFind(state.routing!.findRouteRules)(event.req.method, event.url.pathname)
      event.context.routeRules = routeRules
      return composeMiddleware(routeRuleMiddleware)(event, next)
    })
    h3.all('/**', (event) => {
      if (event.url.searchParams.has('error')) {
        throw new HTTPError({ status: 400, headers: event.url.searchParams.has('own') ? { 'x-other': 'own' } : {} })
      }
      return 'ok'
    })
    ;(plugin as (app: NitroApp) => void)({ hooks: appHooks, h3 } as unknown as NitroApp)
    return async (path: string, method = 'GET') => {
      const { headers } = await h3.request(path, { method })
      return [headers.get('x-rule'), headers.get('x-other')]
    }
  }

  it('come from the most specific rule any reading of the path as written matches', async () => {
    for (const [baseURL, base] of [['/', ''], ['/base/', '/base']] as const) {
      const request = await createApp(orderRules, baseURL)
      expect(await request(`${base}/h/a/b`)).toEqual(['h-a-b', null])
      expect(await request(`${base}/h/a%2Fb`)).toEqual(['h-a-b', null])
      expect(await request(`${base}/h/a/x%2F..%2Fb`)).toEqual(['h-a-id', null])
      expect(await request(`${base}/p/a`)).toEqual(['p-id', 'p-a'])
      for (const path of ['/p/a%2Fb', '/P/A%2fb', '/p/%61%2Fb']) {
        expect(await request(base + path), path).toEqual(['p-id', 'p-a'])
      }
    }
  })

  it('are sent with an error, apart from those it sets itself', async () => {
    const request = await createApp(orderRules)
    for (const path of ['/p/a', '/p/a%2Fb']) {
      expect(await request(`${path}?error`), path).toEqual(['p-id', 'p-a'])
      expect(await request(`${path}?error&own`), path).toEqual(['p-id', 'own'])
    }
  })

  it('only match the casing of the path with `sensitive` routing', async () => {
    const request = await createApp(orderRules, '/', { fold: false })
    expect(await request('/p/a%2Fb')).toEqual(['p-id', 'p-a'])
    expect(await request('/p/A%2Fb')).toEqual(['p-id', null])
  })

  it('come from the rules for the method of the request', async () => {
    const request = await createApp(orderRules)
    expect(await request('/m/a%2Fb')).toEqual(['m-get', null])
    expect(await request('/m/a%2Fb', 'HEAD')).toEqual(['m-get', null])
    expect(await request('/m/a%2Fb', 'POST')).toEqual(['m', 'm-post'])
    expect(await request('/m/a%2Fb', 'PUT')).toEqual(['m', null])
  })

  it('come from the rules of the page for its payload', async () => {
    const request = await createApp({ ...orderRules, '/p/:id/_payload.json': { headers: { 'x-rule': 'p-id-payload' } } })
    state.routing!.setPayloadPageResolver((_method, path) => path.replace(/\/_payload\.json$/, ''))
    expect(await request('/h/a/x%2F..%2Fb/_payload.json')).toEqual(['h-a-id', null])
    expect(await request('/p/a%2Fb/_payload.json')).toEqual(['p-id-payload', 'p-a'])
    expect(await request('/p/a%2Fb')).toEqual(['p-id', 'p-a'])
  })

  it('are left out of a payload whose rules turn off the only headers', async () => {
    const { getWrittenHeaders, setPayloadPageResolver } = await loadRouting({ '/p/:id': { headers: { 'x-rule': 'p-id' } }, '/p/:id/_payload.json': { headers: false } })
    setPayloadPageResolver((_method, path) => path.replace(/\/_payload\.json$/, ''))
    expect(getWrittenHeaders('GET', '/p/a')).toEqual({ 'x-rule': 'p-id' })
    expect(getWrittenHeaders('GET', '/p/a/_payload.json')).toEqual({})
  })

  it('are not matched separately when no rule sets any', async () => {
    const { getWrittenHeaders } = await loadRouting({ '/p/**': { swr: 60 }, '/assets/**': { headers: { 'cache-control': 'public' } } })
    expect(getWrittenHeaders.toString()).toBe('() => ({})')
  })
})
