import type { ForgeCapabilities, ForgeProvider } from "forges"
import type { EventHandler } from "h3"
import type { Context } from "../context.ts"
import { forgesFor, modeFor } from "../context.ts"
import { manifest } from "../manifest.ts"
import { providerSets } from "../providers.ts"
import { cachedResponse } from "../response.ts"
import { responseTags } from "../tags.ts"
import { isRouted } from "../verbs.ts"

const RETRY_MS = 5 * 60_000
const TIMEOUT_MS = 3000

/**
 * Returns the proxy's `forges` version, configured providers and their capabilities, and routed
 * verbs with their options parameter index (used by clients to inject `signal` and `cursor`).
 */
export function metaRoute(context: Context): EventHandler {
  // `refreshCapabilities()` queries the upstream forge on every call, so cache the result per
  // provider instance. If the request fails or takes longer than `TIMEOUT_MS`, fall back to static
  // capabilities and retry after `RETRY_MS`.
  const refreshed = new WeakMap<
    ForgeProvider,
    { at: number; capabilities: Promise<ForgeCapabilities> }
  >()
  const capabilitiesOf = (provider: ForgeProvider) => {
    const cached = refreshed.get(provider)
    if (cached && (cached.at === Infinity || Date.now() - cached.at < RETRY_MS)) {
      return cached.capabilities
    }
    const entry = { at: Infinity, capabilities: withTimeout(provider.refreshCapabilities()) }
    entry.capabilities = entry.capabilities.catch(() => {
      entry.at = Date.now()
      return provider.capabilities
    })
    refreshed.set(provider, entry)
    return entry.capabilities
  }
  return async (event) => {
    const mode = modeFor(context)
    const { providers } = forgesFor(context, event.req)
    const capabilities = await Promise.all(providers.map(capabilitiesOf))
    const body = {
      mode,
      forges: manifest.forges,
      wire: manifest.wire,
      providers: providers.map((provider, index) => ({
        forge: provider.forge,
        instance: provider.instance,
        baseUrl: provider.baseUrl,
        authKind: provider.authKind,
        capabilities: capabilities[index],
      })),
      verbs: Object.entries(manifest.verbs)
        .filter(([name, verb]) => isRouted(name, verb, mode, !!context.authenticate))
        .map(([name, verb]) => ({
          name,
          write: verb.write,
          account: verb.account,
          listing: !!verb.listing,
          options: verb.params.findIndex((param) => param.options),
        }))
        // `sources.stream` is excluded from the JSON verb manifest because it returns an SSE stream.
        .concat({
          name: "sources.stream",
          write: false,
          account: false,
          listing: false,
          options: 0,
        }),
      // Only expose skipped provider diagnostics on authenticated private instances.
      ...(mode === "private" && !context.authenticate
        ? { skipped: skippedProviders(context) }
        : {}),
    }
    // Cache `GET /_meta` on public instances since `discoverProviders()` fetches it on startup.
    return cachedResponse(event.req, JSON.stringify(body), {
      mode,
      tags: providers.flatMap((provider) => responseTags(provider.forge, provider.instance)),
      cdnHeaders: context.cdnHeaders,
    })
  }
}

/** Returns any `FORGES_*` environment variable groups that could not be initialized. */
function skippedProviders(
  context: Context,
): Array<{ forge: string; suffix: string; reason: string }> {
  return providerSets(context.env).flatMap((entry) =>
    entry.skipped ? [{ forge: entry.forge, suffix: entry.suffix, reason: entry.skipped }] : [],
  )
}

// `refreshCapabilities()` takes no signal, so this stops waiting rather than cancelling the request.
async function withTimeout<T>(promise: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("Timed out")), TIMEOUT_MS)
  })
  try {
    return await Promise.race([promise, timeout])
  } finally {
    clearTimeout(timer)
  }
}
