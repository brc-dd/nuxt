import { definePlugin } from 'nitro'
import type { H3Event } from 'nitro/h3'

import { SESSIONS, finishSessionResponse, keepResponseHeaders, keepSessionPrivate, mutableResponse, privateCacheControl, usesSession } from 'nuxt/internal/renderer/headers'
import { BASE_URL_FORWARDED, stripForwardedHeaders } from '../utils/base'
import { errorCacheControl, ruleCacheControl } from '../utils/cache-control'
import { isRenderedErrorPage } from '../utils/error-page'

/**
 * h3 sends the headers of a `headers` route rule with an error page the renderer renders
 * itself, and none of them with an error response an error handler returns. Such a response
 * that sends the rule's `cache-control`, or none, is sent with the one `errorCacheControl`
 * picks for the rule, as is an error page the renderer renders without a `cache-control`.
 */
export default definePlugin((nitroApp) => {
  // runs outside route-rule middleware and user `server/middleware/*` so early and forwarded `Response` returns keep their headers
  const middleware = (nitroApp as { h3?: { '~middleware'?: Array<(event: H3Event, next: () => unknown) => unknown> } }).h3?.['~middleware']
  middleware?.unshift(async (event, next) => {
    const result = await next()
    if (result instanceof Response && (event as { [BASE_URL_FORWARDED]?: boolean })[BASE_URL_FORWARDED]) {
      // outer `headers` route rules run after `base-url` returns and must not override the finalized inner response
      stripForwardedHeaders(event, result)
    }
    keepResponseHeaders(event, result)
    // clone immutable responses (e.g. `fetch()`, `Response.redirect()`) so the `response` hook can update their headers
    return result instanceof Response && (usesSession(event) || isCookieKeyedCache(event) || (result.status >= 400 && ruleCacheControl(event)))
      ? mutableResponse(result)
      : result
  })
  nitroApp.hooks?.hook('request', (event) => {
    const target = event as { [SESSIONS]?: unknown }
    // shared from a failed render to `/__nuxt_error`, or from `base-url` forwarding
    const shared = ((event as H3Event).context.nuxt as { [SESSIONS]?: { request?: unknown } } | undefined)?.[SESSIONS]
    if (shared) {
      shared.request = event.req
      target[SESSIONS] = shared
    }
    // kept before a cached route replaces the request, unless a plugin registered earlier has used a session in its own hook
    target[SESSIONS] ??= { request: event.req, entries: new Map() }
  })
  nitroApp.hooks?.hook('response', (response, event) => {
    const h3Event = event as H3Event
    setErrorCacheControl(response, h3Event)
    if (usesSession(h3Event)) {
      finishSessionResponse(h3Event, response)
    } else if (isCookieKeyedCache(h3Event) && response.status >= 200 && response.status <= 599) {
      // a cookie-keyed cache stores per-cookie on the server, so shared caches downstream must not store it as `public`
      keepSessionPrivate(response.headers, response.status)
    }
  })
})

function isCookieKeyedCache (event: H3Event): boolean {
  const cache = event.context?.routeRules?.cache as { allowCookies?: string[], varies?: string[] } | undefined
  return !!(cache?.allowCookies?.some(name => name?.trim()) || cache?.varies?.some(name => name?.toLowerCase() === 'cookie'))
}

function setErrorCacheControl (response: Response, event: H3Event): void {
  if (response.status < 400) { return }
  const rule = ruleCacheControl(event)
  const value = response.headers.get('cache-control')
  const errorPage = isRenderedErrorPage(event.context)
  if (value === null ? (rule || errorPage) : (rule && errorPage && (value === rule || (usesSession(event) && value === privateCacheControl(rule))))) {
    response.headers.set('cache-control', errorCacheControl(rule))
  }
}
