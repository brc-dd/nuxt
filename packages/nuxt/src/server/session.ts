import type { CookieSerializeOptions } from '../app/types/cookie'
import { serialize } from 'cookie-es'
import { klona } from 'klona'
import type { RequestEvent } from 'nuxt/schema'

import { createError } from '../app/error'
import { appendVary } from '../runtime/server/renderer/error'
import { SESSIONS, keepSessionPrivate } from '../runtime/server/renderer/headers'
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
  /** Cookie value this cached entry was loaded from, if any. */
  sealed?: string
  /** Whether the session was created for the request and no cookie carries it yet. */
  unsaved: boolean
  /** The last write started, which the next one waits for. It never rejects. */
  writing: Promise<void>
}

/** The sessions of an event, which the page render of the request is given too. */
interface EventSessions {
  /** The request the event arrived with. */
  request: SessionEvent['req']
  entries: Map<string, SessionEntry>
  /** Whether the response depends on a session. */
  used?: boolean
  /** Session names read outside a cached route. */
  read?: Set<string>
  /** The cookie last written for each session. */
  written?: Map<string, string>
  /** The cookies written before those, which a response has taken with it. */
  moved?: Set<string>
}

type SessionsEvent = SessionEvent & { [SESSIONS]?: EventSessions }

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
  const own = pinned(event)
  const sessions = sessionsOf(own)
  const initial = await getSession<T>(own, config)
  const key = entryKey(own, config)
  // read on each access, as `clearSession` replaces the session
  const current = () => (sessions.entries.get(key)?.session ?? initial) as Session<T>

  const manager: SessionManager<T> = {
    get id () {
      return current().id
    },
    get data () {
      return current().data
    },
    async update (update) {
      await updateSession<T>(own, config, update)
      return manager
    },
    async clear () {
      await clearSession(own, config)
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
  event = pinned(event)
  const entry = getEntry(event, config)
  await entry.loading
  // an update that has started saves the session too
  await entry.writing
  if (entry.unsaved) {
    await writeSession(event, config, entry)
  }
  return (sessionsOf(event).entries.get(entryKey(event, config)) ?? entry).loading as Promise<Session<T>>
}

/**
 * Merge data into the session and write it to the response.
 *
 * @since 4.6.0
 */
export async function updateSession<T extends SessionData = SessionData> (event: SessionEvent, config: SessionConfig = {}, update: SessionUpdate<T> = {}): Promise<Session<T>> {
  event = pinned(event)
  const entry = getEntry(event, config)
  await entry.loading
  await writeSession(event, config, entry, update as SessionUpdate)
  return (sessionsOf(event).entries.get(entryKey(event, config)) ?? entry).loading as Promise<Session<T>>
}

/** Write the session once the writes before it are done, unless it is cleared by then. Without an `update`, it is only written if it is unsaved. */
async function writeSession (event: SessionEvent, config: SessionConfig, entry: SessionEntry, update?: SessionUpdate): Promise<void> {
  const name = sessionName(config)
  const { entries } = sessionsOf(event)
  const key = entryKey(event, config)
  const isCurrent = () => entries.get(key) === entry
  const previous = entry.writing
  let done!: () => void
  entry.writing = new Promise((resolve) => { done = resolve })
  await previous
  const { id, data } = entry.session!
  let before: SessionData | undefined
  try {
    if (!isCurrent() || (update === undefined && !entry.unsaved)) {
      return
    }
    before = klona(data)
    Object.assign(data, typeof update === 'function' ? update(data) : update)
    const cookie = await buildSessionCookie(config, name, id, data)
    if (isCurrent()) {
      setSessionCookie(event, name, cookie)
      entry.unsaved = false
    }
  } catch (error) {
    if (before) {
      for (const key of Reflect.ownKeys(data)) {
        Reflect.deleteProperty(data, key)
      }
      Object.assign(data, before)
    }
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
  setSessionCookie(event, name, cookie)
  const { entries } = sessionsOf(event)
  const cachedKey = `${name};cached`
  const cachedSealed = isCached(event) ? getCookie(event, name) : entries.get(cachedKey)?.sealed
  const cleared: SessionEntry = { loading: Promise.resolve(session), session, unsaved: false, writing: Promise.resolve() }
  // a cached route expires the cookie of the visitor too, and a clear outside the cache cancels any in-flight cached write
  entries.set(name, cleared)
  if (isCached(event) || entries.has(cachedKey)) {
    entries.set(cachedKey, cachedSealed !== undefined ? { ...cleared, sealed: cachedSealed } : cleared)
  }
}

/** The event with the request it has now, which a cached route replaces while a call waits. */
function pinned (event: SessionsEvent): SessionsEvent {
  const { req } = event
  return { req, get res () { return event.res }, [SESSIONS]: sessionsOf(event) }
}

function sessionsOf (event: SessionsEvent): EventSessions {
  return event[SESSIONS] ??= { request: event.req, entries: new Map() }
}

/** Whether a cached route handles the event. Its request only has the cookies it is keyed on. */
function isCached (event: SessionsEvent): boolean {
  return event.req.headers !== sessionsOf(event).request.headers
}

/** A session a cached route has no matching cookie for is kept apart from the one middleware uses. */
function entryKey (event: SessionsEvent, config: SessionConfig): string {
  const name = sessionName(config)
  if (!isCached(event)) { return name }
  const sealed = getCookie(event, name)
  return !sealed || sealed !== getCookie({ req: sessionsOf(event).request }, name) ? `${name};cached` : name
}

/** The entry of the session, which starts to load when it is first asked for. */
function getEntry (event: SessionEvent, config: SessionConfig): SessionEntry {
  const name = sessionName(config)
  const { entries } = sessionsOf(event)
  const key = entryKey(event, config)
  try {
    markResponse(event, name)
  } catch {
    // the response has already started, which does not stop the session from being read
  }
  const sealed = key !== name ? getCookie(event, name) : undefined
  const existing = entries.get(key)
  if (existing && (key === name || existing.sealed === sealed)) {
    return existing
  }
  const entry = { sealed, unsaved: false, writing: Promise.resolve() } as SessionEntry
  const load = async () => {
    try {
      const stored = await readSession(config, name, key !== name ? sealed : getCookie(event, name))
      // a cached route may not have been given the cookie the visitor has
      entry.unsaved = !stored && !isCached(event)
      return entry.session = stored ?? createSession()
    } catch (error) {
      if (entries.get(key) === entry) {
        entries.delete(key)
      }
      throw error
    }
  }
  entry.loading = load()
  entries.set(key, entry)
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
  if (config.maxAge !== undefined && config.maxAge < 0) {
    return serialize(name, '', { ...cookieOptions(config), maxAge: 0, expires: undefined })
  }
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

/** Keep a shared cache from serving a response that depends on the session to someone else. */
function markResponse (event: SessionsEvent, name: string, written = false): void {
  const sessions = sessionsOf(event)
  const cached = isCached(event)
  if (!cached) {
    (sessions.read ??= new Set()).add(name)
  }
  const cachedRead = cached && !written
  const keyed = cachedRead && !!getCookie(event, name)
  // a cached route can be stored while it only reads a session: the one its cache is keyed on, or an empty
  // one, unless middleware has written a session or read one that this cache is not keyed on
  const allMiddlewareKeyed = !sessions.written?.size
    && (!sessions.read?.size || [...sessions.read].every((readName) => {
      const cookie = getCookie(event, readName)
      return !!cookie && cookie === getCookie({ req: sessions.request }, readName)
    }))
  const stored = cachedRead && (!sessions.used || (keyed && allMiddlewareKeyed))
  if (stored && !keyed) { return }
  if (!stored) {
    sessions.used = true
  }
  for (const headers of responseHeaders(event)) {
    appendVary(headers, 'cookie')
  }
  if (!stored) {
    keepSessionPrivate(event.res.headers)
  }
}

/** One `Set-Cookie` per session name, however often it is written in a request. */
function setSessionCookie (event: SessionEvent, name: string, cookie: string): void {
  markResponse(event, name, true)
  const sessions = sessionsOf(event)
  const previous = sessions.written?.get(name)
  // a non-empty cookie that is no longer staged has left with a response, such as that of a render, which this write comes after
  if (previous && !previous.startsWith(`${name}=;`) && !event.res.headers.getSetCookie().includes(previous)) {
    (sessions.moved ??= new Set()).add(previous)
  }
  ;(sessions.written ??= new Map()).set(name, cookie)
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
    ...(config.maxAge ? { maxAge: config.maxAge > 0 ? Math.min(Math.max(Math.floor(config.maxAge), 1), Number.MAX_SAFE_INTEGER) : 0 } : {}),
    ...config.cookie,
  }
}
