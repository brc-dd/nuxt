import type { CookieSerializeOptions } from '../app/types/cookie'
import { serialize } from 'cookie-es'
import type { RequestEvent } from 'nuxt/schema'

import { createError } from '../app/error'
import { getCookie } from './index'
import { seal, unseal } from './iron'
import { deriveSecret } from './secret'

/**
 * The part of the event the session helpers use.
 *
 * @since 4.6.0
 */
export type SessionEvent = Pick<RequestEvent, 'req' | 'res'>

/** @since 4.6.0 */
export type SessionData = Record<string, unknown>

/** @since 4.6.0 */
export interface Session<T extends SessionData = SessionData> {
  /** Generated when the session is created; stable across updates. */
  id: string
  data: T
}

/**
 * At least 32 bytes (UTF-8 encoded when a string).
 *
 * @since 4.6.0
 */
export type SessionPassword = string | Uint8Array

/** @since 4.6.0 */
export interface SessionConfig {
  /**
   * The secret to seal with. Defaults to one derived from `appSecret` for the
   * cookie name.
   */
  password?: SessionPassword
  /** Cookie name. Defaults to `nuxt-session`. */
  name?: string
  /**
   * Lifetime in whole seconds, counted from the last write. Applies to both the cookie and the
   * sealed data. `0` or omitting it does not expire; a negative value expires it at once.
   */
  maxAge?: number
  /** Merged over `httpOnly`, `secure`, `sameSite: 'lax'` and `path: '/'`. */
  cookie?: CookieSerializeOptions
}

/**
 * A session with the operations that write it back, as {@link useSession} returns it.
 *
 * @since 4.6.0
 */
export interface SessionManager<T extends SessionData = SessionData> {
  readonly id: string
  readonly data: T
  update: (update: SessionUpdate<T>) => Promise<SessionManager<T>>
  clear: () => Promise<SessionManager<T>>
}

/** @since 4.6.0 */
export type SessionUpdate<T extends SessionData = SessionData> = Partial<T> | ((data: T) => Partial<T> | undefined)

const DEFAULT_NAME = 'nuxt-session'

/** Browsers reject a cookie whose serialised form exceeds this. */
const MAX_COOKIE_BYTES = 4096

/** Tags a sealed payload as a Nuxt session, so values sealed by other libraries with the same password are rejected. */
const PAYLOAD_VERSION = 1

interface SealedSession<T extends SessionData> extends Session<T> {
  nuxt: typeof PAYLOAD_VERSION
}

/** The state of one session, by cookie name, for one request. */
interface SessionEntry {
  loading: Promise<Session<any>>
  /** Set once loaded. */
  session?: Session<any>
  /** Whether the session was created for the request and no cookie carries it yet. */
  unsaved: boolean
  /** The last write started, which the next one waits for. It never rejects. */
  writing: Promise<void>
  headers: Headers
  sealed: string | undefined
}

const sessionCache = new WeakMap<object, Map<string, SessionEntry>>()

/**
 * The session for the request, with the operations that write it back.
 *
 * @example
 * ```ts
 * // server/api/visits.ts
 * import { defineHandler, useSession } from 'nuxt/server'
 *
 * export default defineHandler(async (event) => {
 *   const session = await useSession<{ visits?: number }>(event)
 *   await session.update(data => ({ visits: (data.visits ?? 0) + 1 }))
 *   return { visits: session.data.visits }
 * })
 * ```
 *
 * @since 4.6.0
 */
export async function useSession<T extends SessionData = SessionData> (event: SessionEvent, config: SessionConfig = {}): Promise<SessionManager<T>> {
  const initial = await getSession<T>(event, config)
  const sessions = sessionsOf(event)
  // read on each access, as `clearSession` replaces the session
  const current = () => (sessions.get(sessionName(config))?.session ?? initial) as Session<T>

  const manager: SessionManager<T> = {
    get id () {
      return current().id
    },
    get data () {
      return current().data
    },
    async update (update) {
      await updateSession<T>(event, config, update)
      return manager
    },
    async clear () {
      await clearSession(event, config)
      return manager
    },
  }

  return manager
}

/**
 * The session for the request: read from its cookie, or created empty and written to
 * the response when there is no cookie or it is not valid. Read once per request.
 *
 * In a cached route, the session is empty unless its cookie is part of the cache key.
 *
 * @since 4.6.0
 */
export async function getSession<T extends SessionData = SessionData> (event: SessionEvent, config: SessionConfig = {}): Promise<Session<T>> {
  const entry = getEntry(event, config)
  await entry.loading
  // an update that has started saves the session too
  await entry.writing
  if (entry.unsaved) {
    await writeSession(event, config, entry)
  }
  return getEntry(event, config).loading as Promise<Session<T>>
}

/**
 * Merge data into the session and write it to the response.
 *
 * @since 4.6.0
 */
export async function updateSession<T extends SessionData = SessionData> (event: SessionEvent, config: SessionConfig = {}, update: SessionUpdate<T> = {}): Promise<Session<T>> {
  const entry = getEntry(event, config)
  await entry.loading
  await writeSession(event, config, entry, update as SessionUpdate)
  return getEntry(event, config).loading as Promise<Session<T>>
}

/** Write the session once the writes before it are done, unless it is cleared by then. Without an `update`, it is only written if it is unsaved. */
async function writeSession (event: SessionEvent, config: SessionConfig, entry: SessionEntry, update?: SessionUpdate): Promise<void> {
  const name = sessionName(config)
  const entries = sessionsOf(event)
  const isCurrent = () => entries.get(name) === entry
  const previous = entry.writing
  let done!: () => void
  entry.writing = new Promise((resolve) => { done = resolve })
  await previous
  const { id, data } = entry.session!
  const before = { ...data }
  try {
    if (!isCurrent() || (update === undefined && !entry.unsaved)) {
      return
    }
    Object.assign(data, typeof update === 'function' ? update(data) : update)
    const cookie = await buildSessionCookie(config, name, id, data)
    if (isCurrent()) {
      setSessionCookie(event, name, cookie)
      entry.unsaved = false
    }
  } catch (error) {
    for (const key of Reflect.ownKeys(data)) {
      Reflect.deleteProperty(data, key)
    }
    Object.assign(data, before)
    throw error
  } finally {
    done()
  }
}

/**
 * Discard the session and expire its cookie. An update still in progress is discarded too.
 *
 * @since 4.6.0
 */
// eslint-disable-next-line require-await
export async function clearSession (event: SessionEvent, config: SessionConfig = {}): Promise<void> {
  const name = sessionName(config)
  const cookie = serialize(name, '', { ...cookieOptions(config), maxAge: 0, expires: undefined })
  const session = createSession()
  sessionsOf(event).set(name, {
    loading: Promise.resolve(session),
    session,
    unsaved: false,
    writing: Promise.resolve(),
    headers: event.req.headers,
    sealed: getCookie(event, name),
  })
  setSessionCookie(event, name, cookie)
}

function sessionsOf (event: SessionEvent): Map<string, SessionEntry> {
  let sessions = sessionCache.get(event)
  if (!sessions) {
    sessions = new Map()
    sessionCache.set(event, sessions)
  }
  return sessions
}

/** The entry of the session, which starts to load when it is first asked for. */
function getEntry (event: SessionEvent, config: SessionConfig): SessionEntry {
  const name = sessionName(config)
  const entries = sessionsOf(event)
  const sealed = getCookie(event, name)
  const existing = entries.get(name)
  // a cached route replaces the request of its event with one that carries only what the cache is keyed on
  if (existing && existing.sealed === sealed && (sealed || existing.headers === event.req.headers)) {
    return existing
  }
  const persist = !existing
  const entry = { unsaved: false, writing: Promise.resolve(), headers: event.req.headers, sealed } as SessionEntry
  const load = async () => {
    try {
      const stored = await readSession(config, name, sealed)
      entry.unsaved = !stored && persist
      return entry.session = stored ?? createSession()
    } catch (error) {
      if (entries.get(name) === entry) {
        entries.delete(name)
      }
      throw error
    }
  }
  entry.loading = load()
  entries.set(name, entry)
  return entry
}

function createSession (id: string = globalThis.crypto.randomUUID(), data?: SessionData): Session {
  // without a prototype, a `__proto__` key merged into the data is a key like any other
  return { id, data: Object.assign(Object.create(null), data) }
}

/** The session the request's cookie carries, if it is valid. */
async function readSession (config: SessionConfig, name: string, sealed: string | undefined): Promise<Session | undefined> {
  if (!sealed) {
    return
  }
  const password = await resolvePassword(config, name)
  const payload = await unseal(sealed, password, sealContext(name)) as SealedSession<SessionData> | undefined
  if (payload?.nuxt === PAYLOAD_VERSION && typeof payload.id === 'string' && payload.data && typeof payload.data === 'object' && !Array.isArray(payload.data)) {
    return createSession(payload.id, payload.data)
  }
}

async function buildSessionCookie (config: SessionConfig, name: string, id: string, data: SessionData): Promise<string> {
  const fail = (message: string, cause?: unknown) => createError({ status: 500, unhandled: true, message: `Session cookie \`${name}\` ${message}`, cause })
  const payload: SealedSession<SessionData> = { nuxt: PAYLOAD_VERSION, id, data }
  // in milliseconds, and low enough to add to the current time
  const ttl = config.maxAge ? Math.min(Math.max(Math.floor(config.maxAge * 1000), 1), 2 ** 52) : 0
  const sealed = await seal(payload, await resolvePassword(config, name), sealContext(name), ttl)
    .catch((error) => { throw fail(`cannot be sealed: ${error.cause?.message ?? error.message}.`, error) })
  const cookie = serialize(name, sealed, cookieOptions(config))
  if (cookie.length > MAX_COOKIE_BYTES) {
    throw fail(`is ${cookie.length} bytes, over the ${MAX_COOKIE_BYTES} byte limit browsers accept. Store less in the session, or keep the data server-side and reference it by id.`)
  }
  return cookie
}

function responseHeaders ({ res }: SessionEvent): Headers[] {
  // h3 v2 sends `errHeaders` with an error response
  const { errHeaders } = res as { errHeaders?: Headers }
  return errHeaders instanceof Headers && errHeaders !== res.headers ? [res.headers, errHeaders] : [res.headers]
}

/** One `Set-Cookie` per session name, however often it is written in a request. */
function setSessionCookie (event: SessionEvent, name: string, cookie: string): void {
  const prefix = `${name}=`
  for (const headers of responseHeaders(event)) {
    const others = headers.getSetCookie().filter(other => !other.startsWith(prefix))
    headers.delete('set-cookie')
    for (const value of [...others, cookie]) {
      headers.append('set-cookie', value)
    }
  }
}

function sessionName (config: SessionConfig): string {
  return config.name || DEFAULT_NAME
}

/** What a sealed session is bound to, so a cookie is not accepted under another session's name. */
function sealContext (name: string): string[] {
  return ['nuxt-session', name]
}

function resolvePassword (config: SessionConfig, name: string): Promise<SessionPassword> {
  return config.password === undefined
    ? deriveSecret(`nuxt-session:${name}`)
    : Promise.resolve(config.password)
}

function cookieOptions (config: SessionConfig): CookieSerializeOptions {
  return {
    httpOnly: true,
    secure: true,
    sameSite: 'lax',
    path: '/',
    ...(config.maxAge ? { maxAge: config.maxAge } : {}),
    ...config.cookie,
  }
}
