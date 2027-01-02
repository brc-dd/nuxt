export default defineEventHandler(() => new Response('ok', { headers: { 'cache-control': 'public, max-age=60' } }))
