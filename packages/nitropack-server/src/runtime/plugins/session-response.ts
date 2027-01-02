import type { H3Event } from 'h3'
import type { NitroApp } from 'nitropack/types'
import { appendVary } from 'nuxt/internal/renderer/error'
import { SESSIONS, copyHeaders, hasNoStore, keepResponseHeaders, keepSessionPrivate, usesSession } from 'nuxt/internal/renderer/headers'

import { NodeResponseHeaders, getFetchedRequestContext, markCachedSession, toPortableEvent } from '../utils/event'

export default (nitroApp: NitroApp): void => {
  nitroApp.hooks.hook('request', (event) => {
    const context = event.context as { [SESSIONS]?: { request?: unknown, res?: H3Event['node']['res'], entries: Map<string, unknown> } }
    // shared from a failed render, before `server/middleware/*` runs on `/__nuxt_error`
    const shared = (getFetchedRequestContext(event) as { [SESSIONS]?: { request?: unknown, res?: H3Event['node']['res'], entries: Map<string, unknown> } } | undefined)?.[SESSIONS]
    if (shared) {
      shared.request = toPortableEvent(event).req
      context[SESSIONS] = shared
    }
    // the request and response the event arrived with, before a cached handler is given others
    const sessions = (context[SESSIONS] ??= { get request () { return toPortableEvent(event).req }, res: event.node.res, entries: new Map() })
    sessions.res ??= event.node.res
    // a response that a handler sends itself skips `beforeResponse` or has its head written by then: node writes
    // it through `writeHead`, also for a stream, and a response that is not a node one only has `end`
    const { res } = event.node
    const methods = res as unknown as Record<'writeHead' | 'end', ((...args: unknown[]) => unknown) | undefined>
    for (const method of ['writeHead', 'end'] as const) {
      const send = methods[method]
      if (typeof send !== 'function') { continue }
      methods[method] = (...args) => {
        if (!res.headersSent && needsPrivacy(event)) {
          const status = method === 'writeHead' && typeof args[0] === 'number' ? args[0] : res.statusCode
          if (method === 'writeHead') {
            const headersArg = typeof args[1] === 'string' ? args[2] : args[1]
            if (headersArg && typeof headersArg === 'object') {
              mergeWriteHeadHeaders(res, headersArg)
              args = typeof args[1] === 'string' ? [args[0], args[1]] : [args[0]]
            }
          }
          keepSessionPrivate(new NodeResponseHeaders(res) as unknown as Headers, status)
        }
        return send.apply(res, args)
      }
    }
  })

  const onRenderResponse = (response: { headers?: Record<string, unknown> }, { event }: { event: H3Event }) => {
    if (!event.context?.cache) { return }
    if (response.headers) {
      mergeWriteHeadHeaders(event.node.res, response.headers)
    }
    markCachedSession(event)
    if (response.headers && needsPrivacy(event)) {
      for (const name of Object.keys(response.headers)) {
        const lower = name.toLowerCase()
        if (lower === 'cache-control' || lower === 'vary' || lower === 'cdn-cache-control' || lower === 'surrogate-control') {
          delete response.headers[name]
        }
      }
    }
  }
  ;(onRenderResponse as unknown as Record<symbol, boolean>)[Symbol.for('nuxt:internal-render-hook')] = true
  nitroApp.hooks.hook('render:response', onRenderResponse)

  nitroApp.hooks.hook('beforeResponse', (event, response) => {
    if (!needsPrivacy(event) || event.node.res.headersSent) { return }
    const headers = new NodeResponseHeaders(event.node.res) as unknown as Headers
    const { body } = response
    if (body instanceof Response) {
      const sessions = (event.context as { [SESSIONS]?: { moved?: Set<string> } })[SESSIONS]
      keepResponseHeaders({ res: { headers }, [SESSIONS]: sessions }, body)
      const hasMovedCookies = !!sessions?.moved?.size && body.headers.getSetCookie().some(cookie => sessions.moved!.has(cookie))
      if (body.status >= 200 && body.status <= 599 && (body.headers.has('cache-control') || body.headers.has('vary') || body.headers.has('cdn-cache-control') || body.headers.has('surrogate-control') || hasMovedCookies)) {
        // h3 v1 would send those of the `Response` in place of (or after, for cookies) the ones set here
        const own = copyHeaders(body)
        if (own.has('cache-control') && !headers.has('cache-control')) { headers.set('cache-control', own.get('cache-control')!) }
        if (own.has('vary')) { appendVary(headers, own.get('vary')!) }
        own.delete('cache-control')
        own.delete('vary')
        own.delete('cdn-cache-control')
        own.delete('surrogate-control')
        if (hasMovedCookies) {
          const kept = own.getSetCookie().filter(cookie => !sessions!.moved!.has(cookie))
          own.delete('set-cookie')
          for (const cookie of kept) { own.append('set-cookie', cookie) }
        }
        response.body = new Response(body.body, { status: body.status, statusText: body.statusText, headers: own })
      }
    }
    keepSessionPrivate(headers, body instanceof Response ? body.status : event.node.res.statusCode)
  })
}

function needsPrivacy (event: H3Event): boolean {
  if (usesSession(event)) { return true }
  const cache = (event.context?.cache as { options?: { varies?: string[] } } | undefined)?.options
    ?? (event.context?._nitro as { routeRules?: { cache?: { varies?: string[] } } } | undefined)?.routeRules?.cache
  return !!cache?.varies?.some(name => name.toLowerCase() === 'cookie')
}

function mergeWriteHeadHeaders (res: H3Event['node']['res'], raw: object): void {
  const headers = new NodeResponseHeaders(res) as unknown as Headers
  const pairs: [string, unknown][] = Array.isArray(raw)
    ? Array.from({ length: Math.floor(raw.length / 2) }, (_, i) => [String(raw[i * 2]), raw[i * 2 + 1]])
    : Object.entries(raw)
  for (const [name, value] of pairs) {
    if (value === undefined) { continue }
    const lower = name.toLowerCase()
    const values = Array.isArray(value) ? value.map(String) : [String(value)]
    if (lower === 'vary') {
      for (const item of values) { appendVary(headers, item) }
    } else if (lower === 'set-cookie') {
      for (const item of values) { headers.append('set-cookie', item) }
    } else if (lower === 'cache-control' && hasNoStore(headers.get('cache-control')) && !hasNoStore(values.join(', '))) {
      continue
    } else {
      headers.set(lower, values.join(', '))
    }
  }
}
