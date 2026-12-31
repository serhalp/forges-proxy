import type { ForgeProvider } from "forges"
import { RateLimitedError, UnknownForgeError, UnsupportedOperationError } from "forges"
import { encode } from "forges/wire"
import type { EventHandler } from "h3"
import { getRouterParams } from "h3"
import { readArgs } from "../args.ts"
import type { Context } from "../context.ts"
import { forgesFor, modeFor, refusal } from "../context.ts"
import {
  argsWithoutCursor,
  cursorArg,
  foreignCursor,
  signPage,
  signsCursors,
  unsignedCursor,
} from "../cursors.ts"
import { abortedResponse, errorResponse, isAbort, proxyError } from "../errors.ts"
import { isCacheable, resultResponse } from "../response.ts"
import { responseTags } from "../tags.ts"
import { manifest } from "../manifest.ts"
import { callVerb, routedVerb, withSignal } from "../verbs.ts"

const RATE_LIMITS_HEADER = "forges-rate-limits"
const WIRE_HEADER = "forges-wire"

/**
 * Dispatches a provider verb call: `GET ?args=<json array>` for reads and `POST { args }` for
 * writes, where `args` are positional method arguments.
 */
export function verbRoute(context: Context): EventHandler {
  const dispatch = dispatcher(context)
  // Lets clients that never read `GET /_meta` (`proxyProvider()`) check wire compatibility.
  return async (event) => {
    const response = await dispatch(event)
    response.headers.set(WIRE_HEADER, String(manifest.wire))
    return response
  }
}

function dispatcher(context: Context): (event: Parameters<EventHandler>[0]) => Promise<Response> {
  return async (event) => {
    const { forge, instance, verb: name } = getRouterParams(event, { decode: true })
    const mode = modeFor(context)
    const session = context.sessions.get(event.req)
    const verb = routedVerb(name, mode, !!context.authenticate)
    if (!verb) {
      // Known `forges` verbs that are disabled in the current access mode return 501 `UnsupportedOperationError`.
      return Object.hasOwn(manifest.verbs, name)
        ? errorResponse(
            new UnsupportedOperationError(`This proxy does not route ${name}`, { forge, instance }),
            context.logger,
          )
        : proxyError(404, `Unknown verb ${name}`)
    }
    const allowed = verb.write ? "POST" : "GET"
    if (event.req.method !== allowed) {
      return proxyError(405, `Use ${allowed} for ${name}`, { allow: allowed })
    }
    const provider = forgesFor(context, event.req).for({ forge, instance })
    if (!provider) {
      return errorResponse(
        new UnknownForgeError(`No provider is configured for ${forge} on ${instance}`, {
          forge,
          instance,
        }),
        context.logger,
      )
    }
    const read = await readArgs(event, name, verb, { forge, instance })
    if ("problem" in read) {
      return proxyError(400, read.problem)
    }
    const call = { forge, instance, verb: name, write: verb.write, args: read.args }
    const refused = await refusal(session, call, event.req.signal)
    if (refused) {
      return proxyError(403, refused)
    }
    // `allow` sees the arguments but the provider follows `nextUrl`, so the two must stay together.
    const scope = session
      ? JSON.stringify([forge, instance, name, session.caller, argsWithoutCursor(verb, read.args)])
      : `${forge}:${instance}`
    const key = session || signsCursors(mode, provider) ? await context.cursorKey() : undefined
    const badCursor =
      foreignCursor(verb, read.args, provider) ??
      (key && (await unsignedCursor(verb, read.args, key, scope)))
    if (badCursor) {
      return proxyError(400, badCursor)
    }

    let cacheable = isCacheable(verb, mode)
    let result: unknown
    try {
      result = await callVerb(provider, name, verb, withSignal(verb, read.args, event.req.signal))
      if (isThrottled(result)) {
        // The empty page says nothing about the feed. Only a poller that sent an `etag` has items to keep.
        if (!cursorArg(verb, read.args)?.etag) {
          throw new RateLimitedError(
            `${forge} asked to wait before reading ${name} again`,
            429,
            "",
            { forge, instance, resetAt: result.nextPollAt },
          )
        }
        cacheable = false
      }
      if (key && verb.listing) {
        result = await signPage(result, key, scope)
      }
    } catch (error) {
      if (isAbort(error, event.req.signal)) {
        return abortedResponse()
      }
      return withRateLimits(errorResponse(error, context.logger), provider)
    }
    // Omit rate-limit budgets from cacheable reads: CDN hits would replay stale ones, and they would
    // change the `ETag` of an unchanged page.
    if (cacheable) {
      result = withoutRateLimit(result)
    }
    const tags = responseTags(
      forge,
      instance,
      read.args,
      result instanceof ReadableStream ? undefined : result,
    )
    const response = await resultResponse(event.req, result, {
      cacheable,
      tags,
      cdnHeaders: context.cdnHeaders,
    })
    return cacheable ? response : withRateLimits(response, provider)
  }
}

function withoutRateLimit(page: unknown): unknown {
  if (typeof page !== "object" || page === null || !("rateLimit" in page)) {
    return page
  }
  const { rateLimit: _rateLimit, ...rest } = page
  return rest
}

/** Whether `result` is the empty page a provider returns instead of reading a feed again too soon. */
function isThrottled(result: unknown): result is { nextPollAt?: Date } {
  return (
    typeof result === "object" && result !== null && "throttled" in result && !!result.throttled
  )
}

/**
 * Attaches the provider's latest observed rate-limit budgets in `forges-rate-limits` so the client
 * can update `provider.rateLimits()`.
 */
function withRateLimits(response: Response, provider: ForgeProvider): Response {
  const budgets = provider.rateLimits()
  if (budgets.length) {
    response.headers.set(RATE_LIMITS_HEADER, JSON.stringify(encode(budgets)))
  }
  return response
}
