import type { ForgeEvent } from "forges"
import { UnsupportedOperationError } from "forges"
import type { EventHandler } from "h3"
import { assertBodySize, getRouterParams } from "h3"
import type { Context } from "../context.ts"
import { errorResponse, proxyError } from "../errors.ts"
import { purgeTags } from "../tags.ts"

/**
 * Handles `POST /webhooks/:forge/:instance`: verifies the delivery signature using the provider's
 * configured webhook secret, purges CDN cache tags for all affected repositories, and invokes
 * `handleEvents`.
 */
export function webhookRoute(context: Context): EventHandler {
  return async (event) => {
    const { forge, instance } = getRouterParams(event, { decode: true })
    const provider = context.forges().for({ forge, instance })
    if (!provider) {
      return proxyError(404, `No provider is configured for ${forge} on ${instance}`)
    }
    if (!provider.can("webhooks.ingest")) {
      const error = new UnsupportedOperationError(`${forge} on ${instance} has no webhooks`, {
        forge,
        instance,
      })
      return errorResponse(error, context.logger)
    }
    // Anyone can post here, and verifying a signature takes the whole body, so bound what is buffered.
    assertBodySize(event, context.maxWebhookBytes)
    const body = new Uint8Array(await event.req.arrayBuffer())
    let events: ForgeEvent[]
    try {
      events = await provider.webhooks.ingest({ headers: event.req.headers, body })
    } catch (error) {
      return errorResponse(error, context.logger)
    }
    const purged = await purge(context, purgeTags(events))
    if (context.handleEvents && events.length) {
      try {
        await context.handleEvents(events, { forge, instance })
      } catch (error) {
        // Return 500 without leaking internal error details so the forge marks the delivery as failed.
        context.logger.error({ message: "handleEvents failed", error })
        return proxyError(500, "handleEvents failed")
      }
    }
    // A failed purge still answers 200: entries expire by age, and a redelivery would repeat `handleEvents`.
    return purged ? { purged } : { purged: [], purgeFailed: true }
  }
}

/** Purges `tags` and returns those purged, or `undefined` if the purge failed. */
async function purge(context: Context, tags: string[]): Promise<string[] | undefined> {
  // Private instances' responses are never cached.
  if (!context.purge || !tags.length || context.authenticate || context.env.FORGES_PROXY_SECRET) {
    return []
  }
  try {
    await context.purge(tags)
    return tags
  } catch (error) {
    context.logger.error({ message: "purge failed", tags, error })
    return undefined
  }
}
