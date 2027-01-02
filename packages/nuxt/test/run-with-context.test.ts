import { createSSRApp } from 'vue'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

describe('runWithContext on the server', () => {
  beforeAll(() => {
    (globalThis as any).__TEST_SERVER__ = true
    vi.stubGlobal('__NUXT_ASYNC_CONTEXT__', false)
    vi.stubGlobal('__NUXT_VERSION__', '')
  })
  afterAll(() => {
    delete (globalThis as any).__TEST_SERVER__
    vi.unstubAllGlobals()
  })

  it('should unset the nuxt context when a callback throws synchronously', async () => {
    const { createNuxtApp, getNuxtAppCtx } = await import('../src/app/nuxt.ts')
    const nuxtApp = createNuxtApp({ vueApp: createSSRApp({}), ssrContext: { runtimeConfig: { public: {}, app: {} }, payload: {} } as any })
    const error = new Error('thrown')

    await expect(nuxtApp.runWithContext(() => { throw error })).rejects.toBe(error)
    expect(getNuxtAppCtx().tryUse()).toBeFalsy()
  })
})
