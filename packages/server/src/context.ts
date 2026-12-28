import type { ForgeEvent, Forges } from "forges"
import type { AccessMode } from "./access.ts"
import { accessMode } from "./access.ts"
import { isAbort } from "./errors.ts"

export type Env = Record<string, string | undefined>

/** Purges CDN cache entries matching any of `tags`, which are percent-encoded as in `CdnHeaders`. */
export type Purge = (tags: string[]) => Promise<void>

/** Processes verified webhook events after cache purging. Throwing returns a 500 response. */
export type HandleEvents = (
  events: ForgeEvent[],
  source: { forge: string; instance: string },
) => void | Promise<void>

/**
 * Structured logger interface compatible with `console`, pino, and evlog's `log`.
 */
export interface Logger {
  info?(event: Record<string, unknown>): void
  error(event: Record<string, unknown>): void
}

/**
 * Builds CDN cache headers from the computed `cache-control` value and repository cache tags. Tags
 * are percent-encoded (`my org/repo` is `my%20org/repo`), so they are safe to join with commas.
 */
export type CdnHeaders = (read: { cacheControl: string; tags: string[] }) => Record<string, string>

/** A verb call, as checked by `Session.allow`. */
export interface Call {
  forge: string
  instance: string
  verb: string
  write: boolean
  args: unknown[]
}

/** Whether a call may go through, or the reason why not. */
export type Allowed = boolean | string

/** Who is calling, and the credentials they may use. */
export interface Session {
  /** Stable, non-secret id. Logged, and bound into pagination cursors. */
  caller: string
  /** Built from this caller's credentials only: anything in here is reachable by them. */
  forges: Forges
  /**
   * Checked before every verb, and when a stream opens. `false` answers 403, as does a string,
   * which is the message the caller gets. A thrown error answers 500.
   */
  allow?: (call: Call) => Allowed | Promise<Allowed>
}

/**
 * Identifies a request's caller. `undefined` answers 401, and a thrown error 500. Clone the request
 * before reading its body.
 */
export type Authenticate = (request: Request) => Promise<Session | undefined> | Session | undefined

export interface Context {
  /** The access mode is read per request; providers and the cursor key are initialized once. */
  env: Env
  forges: () => Forges
  cursorKey: () => Promise<CryptoKey>
  authenticate?: Authenticate
  /** What `authenticate` returned for each request in progress. */
  sessions: WeakMap<Request, Session>
  purge?: Purge
  handleEvents?: HandleEvents
  maxWebhookBytes: number
  cdnHeaders: CdnHeaders
  logger: Logger
}

/** The registry for this request. Throws rather than fall back to the operator's own. */
export function forgesFor(
  context: Pick<Context, "authenticate" | "forges" | "sessions">,
  request: Request,
): Forges {
  if (!context.authenticate) {
    return context.forges()
  }
  const session = context.sessions.get(request)
  if (!session) {
    throw new Error("No session for an authenticated route")
  }
  return session.forges
}

/** Returns why `session` may not make `call`, or `undefined` if it may. */
export async function refusal(
  session: Session | undefined,
  call: Call,
  signal: AbortSignal,
): Promise<string | undefined> {
  if (!session?.allow) {
    return undefined
  }
  let allowed: Allowed
  try {
    allowed = await session.allow(call)
  } catch (cause) {
    if (isAbort(cause, signal)) throw cause
    // Wrapped, as h3 would show the caller an `HTTPError`'s own message and status.
    throw new Error("allow failed", { cause })
  }
  if (allowed === true) {
    return undefined
  }
  return allowed || `${call.verb} is not allowed for this caller`
}

export function modeFor(context: Context): AccessMode {
  return context.authenticate ? "private" : accessMode(context.env)
}
