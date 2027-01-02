import { defineEventHandler, getSession } from 'nuxt/server'

export default defineEventHandler(async (event) => {
  if (event.url.pathname === '/api/session/response') {
    await getSession(event)
  }
})
