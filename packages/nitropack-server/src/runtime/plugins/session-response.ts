import type { NitroApp } from 'nitropack/types'
import { appendVary } from 'nuxt/internal/renderer/error'
import { SESSIONS, keepResponseHeaders, keepSessionPrivate, usesSession } from 'nuxt/internal/renderer/headers'

import { NodeResponseHeaders, getFetchedRequestContext, registerIncomingResponse, toPortableEvent } from '../utils/event'

export default (nitroApp: NitroApp): void => {
  nitroApp.hooks.hook('request', (event) => {
    registerIncomingResponse(event)
    // attach sessions shared from a failed render before `server/middleware/*` runs on `/__nuxt_error`
    const fetched = getFetchedRequestContext(event)
    if (fetched?.['~rendering-error']) {
      const shared = (fetched as { [SESSIONS]?: { request?: unknown } })[SESSIONS]
      if (shared) {
        shared.request = toPortableEvent(event).req
        ;(event.context as { [SESSIONS]?: unknown })[SESSIONS] = shared
      }
    }
    // `handleCacheHeaders()` ends `304` responses directly, skipping `beforeResponse`
    const res = event.node?.res
    if (typeof res?.end === 'function') {
      const end = res.end.bind(res)
      res.end = ((...args: Parameters<typeof res.end>) => {
        if (!res.headersSent && usesSession(event)) {
          keepSessionPrivate(new NodeResponseHeaders(res) as unknown as Headers, res.statusCode)
        }
        return end(...args)
      }) as typeof res.end
    }
  })

  nitroApp.hooks.hook('beforeResponse', (event, response) => {
    if (!usesSession(event)) { return }
    const headers = new NodeResponseHeaders(event.node.res) as unknown as Headers
    const { body } = response
    if (body instanceof Response && body.status >= 200 && body.status <= 599) {
      const sessions = (event.context as { [SESSIONS]?: unknown })[SESSIONS] ?? (event as { [SESSIONS]?: unknown })[SESSIONS]
      keepResponseHeaders({ res: { headers }, [SESSIONS]: sessions }, body)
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
