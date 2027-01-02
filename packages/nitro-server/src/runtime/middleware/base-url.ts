import { HTTPError, defineEventHandler } from 'nitro/h3'
import { useRuntimeConfig } from 'nitro/runtime-config'

import { urlHash } from 'nuxt/internal/renderer/url'
import { baseURLDispatchState } from '#internal/nuxt/host'
import { SESSIONS } from 'nuxt/internal/renderer/headers'
import { BASE_URL_FORWARDED, stripForwardedHeaders } from '../utils/base'

import '../context'
import { serverFetch } from 'nitro'

const config = useRuntimeConfig()
const baseURL = config.app.baseURL?.replace(/\/$/, '') || '/'
const hasBaseURL = baseURL !== '/' && !/^\.(?:$|\/)/.test(baseURL)

const handler: ReturnType<typeof defineEventHandler> = defineEventHandler((event) => {
  // Prerendered routes are requested (and written out) without the base URL, as the output is
  // deployed at the base rather than served from it.
  if (!hasBaseURL || import.meta.prerender) {
    return
  }

  // avoid processing the same request more than once (detect internal fetches)
  if (event.context.nuxt?.['~internal']) {
    return
  }

  if (event.url.pathname === baseURL || event.url.pathname.startsWith(baseURL + '/')) {
    const newURL = (event.url.pathname.slice(baseURL.length) || '/') + event.url.search + urlHash(event.url)
    const state = baseURLDispatchState(event)
    const outerSessions = ((event as { [SESSIONS]?: { entries: Map<string, unknown>, used?: boolean } })[SESSIONS] ??= { request: event.req, entries: new Map() } as never)
    const innerSessions = { ...outerSessions }
    Object.defineProperty(state, SESSIONS, { value: innerSessions })

    return serverFetch(newURL, event.req, { nuxt: state }).then((response) => {
      if (innerSessions.used) { outerSessions.used = true }
      ;(event as { [BASE_URL_FORWARDED]?: boolean })[BASE_URL_FORWARDED] = true
      // the app's middleware runs for both requests, and h3 would send what it has set for this one last
      stripForwardedHeaders(event, response)
      return response
    })
  }

  throw new HTTPError({ status: 404, statusText: `Page not found.` })
})

export default handler
