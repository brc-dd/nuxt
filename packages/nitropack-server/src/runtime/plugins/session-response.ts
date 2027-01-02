import type { NitroApp } from 'nitropack/types'
import { appendVary } from 'nuxt/internal/renderer/error'
import { SESSIONS, keepResponseHeaders, keepSessionPrivate, usesSession } from 'nuxt/internal/renderer/headers'

import { NodeResponseHeaders, getFetchedRequestContext, toPortableEvent } from '../utils/event'

export default (nitroApp: NitroApp): void => {
  nitroApp.hooks.hook('request', (event) => {
    const context = event.context as { [SESSIONS]?: unknown }
    // shared from a failed render, before `server/middleware/*` runs on `/__nuxt_error`
    const shared = (getFetchedRequestContext(event) as { [SESSIONS]?: { request?: unknown } } | undefined)?.[SESSIONS]
    if (shared) {
      shared.request = toPortableEvent(event).req
      context[SESSIONS] = shared
    }
    // the request and response the event arrived with, before a cached handler is given others
    context[SESSIONS] ??= { get request () { return toPortableEvent(event).req }, res: event.node.res, entries: new Map() }
    // a response that a handler sends itself skips `beforeResponse` or has its head written by then: node writes
    // it through `writeHead`, also for a stream, and a response that is not a node one only has `end`
    const { res } = event.node
    const methods = res as unknown as Record<'writeHead' | 'end', (...args: unknown[]) => unknown>
    for (const method of ['writeHead', 'end'] as const) {
      const send = methods[method]
      methods[method] = (...args) => {
        if (!res.headersSent && usesSession(event)) {
          keepSessionPrivate(new NodeResponseHeaders(res) as unknown as Headers, method === 'writeHead' && typeof args[0] === 'number' ? args[0] : res.statusCode)
        }
        return send.apply(res, args)
      }
    }
  })

  nitroApp.hooks.hook('beforeResponse', (event, response) => {
    if (!usesSession(event) || event.node.res.headersSent) { return }
    const headers = new NodeResponseHeaders(event.node.res) as unknown as Headers
    const { body } = response
    if (body instanceof Response) {
      keepResponseHeaders({ res: { headers }, [SESSIONS]: (event.context as { [SESSIONS]?: unknown })[SESSIONS] }, body)
      if (body.headers.has('cache-control') || body.headers.has('vary')) {
        // h3 v1 would send those of the `Response` in place of the ones set here
        const own = new Headers(body.headers)
        if (own.has('cache-control') && !headers.has('cache-control')) { headers.set('cache-control', own.get('cache-control')!) }
        if (own.has('vary')) { appendVary(headers, own.get('vary')!) }
        own.delete('cache-control')
        own.delete('vary')
        response.body = new Response(body.body, { status: body.status, statusText: body.statusText, headers: own })
      }
    }
    keepSessionPrivate(headers, body instanceof Response ? body.status : event.node.res.statusCode)
  })
}
