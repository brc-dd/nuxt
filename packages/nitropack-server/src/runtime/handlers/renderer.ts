import { AsyncLocalStorage } from 'node:async_hooks'
import type { EventHandler, H3Event } from 'h3'
import { setResponseHeader } from 'h3'
import { defineRenderHandler, useNitroApp } from 'nitropack/runtime'
import type { RenderResponse } from 'nitropack/types'
import { createNuxtRenderer } from 'nuxt/internal/renderer'
import { encodeDocument } from 'nuxt/internal/renderer/encode'

import { NUXT_ASYNC_CONTEXT, NUXT_LEGACY_H3 } from '#internal/nuxt/nitro-config.mjs'
import { flushCachedSessionError, markCachedSession, toRequestEvent } from '../utils/event'
import { applyPrerenderHints } from '../utils/prerender'
import { setErrorPageCacheControl } from '../utils/cache-control'
import { toH3Error } from '../utils/error'
import { rendererInstance } from '../utils/renderer/options'
import { createResponseHeaderRecord } from '../utils/response'
import type { NodeRenderResponse } from '../utils/response'

// Polyfill for unctx (https://github.com/unjs/unctx#native-async-context)
if (NUXT_ASYNC_CONTEXT && !('AsyncLocalStorage' in globalThis)) {
  (globalThis as any).AsyncLocalStorage = AsyncLocalStorage
}

const renderer = createNuxtRenderer(rendererInstance)

const handler: EventHandler = defineRenderHandler(async (event): Promise<Partial<RenderResponse>> => {
  const response = await renderer.fetch(toRequestEvent(event, { nodeResponse: NUXT_LEGACY_H3 })).catch((error: unknown) => {
    flushCachedSessionError(event)
    throw toH3Error(error)
  })

  for (const [name, value] of response.headers) {
    // the node response is where the renderer wrote its own headers, and it is the only
    // place multiple cookies stay distinct, so it wins over the response's flat view
    if (name === 'set-cookie') { continue }
    setResponseHeader(event, name, value)
  }
  setErrorPageCacheControl(event, response.status)
  // `defineCachedEventHandler` gives the renderer a fresh `resProxy`, so middleware session state must be reflected on it
  markCachedSession(event)

  if (import.meta.prerender) {
    applyPrerenderHints(event)
  }

  const { chunks } = response as unknown as NodeRenderResponse

  return {
    body: chunks ? toDocumentBody(event, chunks) : response.body,
    statusCode: response.status,
    statusMessage: response.statusText || undefined,
    headers: createResponseHeaderRecord(event.node.res),
  }
})

const INTERNAL_RENDER_HOOK = Symbol.for('nuxt:internal-render-hook')

/**
 * `render:response` listeners and nitro's cached handlers both expect a string body, so the
 * document is only encoded to bytes when neither will read it.
 */
function toDocumentBody (event: H3Event, chunks: string[]): RenderResponse['body'] {
  const listeners = (useNitroApp().hooks as unknown as { _hooks?: Record<string, Array<Record<symbol, unknown>> | undefined> })._hooks?.['render:response']
  if (event.context.cache || listeners?.some(fn => !(INTERNAL_RENDER_HOOK in fn))) {
    return chunks.join('')
  }
  return encodeDocument(chunks)
}

export default handler
