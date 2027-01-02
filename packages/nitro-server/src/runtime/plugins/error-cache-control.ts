import { definePlugin } from 'nitro'
import type { H3Event } from 'nitro/h3'

import { SESSIONS, finishSessionResponse, keepResponseHeaders, mutableResponse, privateCacheControl, usesSession } from 'nuxt/internal/renderer/headers'
import { errorCacheControl, ruleCacheControl } from '../utils/cache-control'
import { isRenderedErrorPage } from '../utils/error-page'

/**
 * h3 sends the headers of a `headers` route rule with an error page the renderer renders
 * itself, and none of them with an error response an error handler returns. Such a response
 * that sends the rule's `cache-control`, or none, is sent with the one `errorCacheControl`
 * picks for the rule, as is an error page the renderer renders without a `cache-control`.
 */
export default definePlugin((nitroApp) => {
  // runs outside user `server/middleware/*` so early `Response` returns keep their headers and sign-outs
  const middleware = (nitroApp as { h3?: { '~middleware'?: Array<(event: H3Event, next: () => unknown) => unknown> } }).h3?.['~middleware']
  middleware?.unshift(async (event, next) => {
    const result = await next()
    keepResponseHeaders(event, result)
    // clone immutable responses (e.g. `fetch()`, `Response.redirect()`) so the `response` hook can update their headers
    return result instanceof Response && (usesSession(event) || (result.status >= 400 && ruleCacheControl(event)))
      ? mutableResponse(result)
      : result
  })
  nitroApp.hooks?.hook('request', (event) => {
    const target = event as { [SESSIONS]?: unknown }
    // shared from a failed render to `/__nuxt_error`
    const shared = ((event as H3Event).context.nuxt as { [SESSIONS]?: { request?: unknown } } | undefined)?.[SESSIONS]
    if (shared) {
      shared.request = event.req
      target[SESSIONS] = shared
    }
    // kept before a cached route replaces the request, unless a plugin registered earlier has used a session in its own hook
    target[SESSIONS] ??= { request: event.req, entries: new Map() }
  })
  nitroApp.hooks?.hook('response', (response, event) => {
    setErrorCacheControl(response, event as H3Event)
    finishSessionResponse(event, response)
  })
})

function setErrorCacheControl (response: Response, event: H3Event): void {
  if (response.status < 400) { return }
  const rule = ruleCacheControl(event)
  const value = response.headers.get('cache-control')
  const errorPage = isRenderedErrorPage(event.context)
  if (value === null ? (rule || errorPage) : (rule && errorPage && (value === rule || (usesSession(event) && value === privateCacheControl(rule))))) {
    response.headers.set('cache-control', errorCacheControl(rule))
  }
}
