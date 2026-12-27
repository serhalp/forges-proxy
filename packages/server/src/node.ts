import type { LookupAddress } from "node:dns"
import { lookup as dnsLookup } from "node:dns"
import type { LookupFunction } from "node:net"
import { isIP } from "node:net"
import type { FetchLike } from "forges"
import { Agent, buildConnector, fetch as undiciFetch } from "undici"
import { isPublicAddress } from "./addresses.ts"

export interface GuardedFetchOptions {
  /**
   * URLs whose origin may be reached at any address, such as a self-hosted GitLab on a private
   * network. Every provider sharing this `fetch` can reach them.
   */
  trustedOrigins?: readonly string[]
}

/** Why a connection was refused. It's the `cause` of the `TypeError` that `fetch` rejects with. */
export class BlockedAddressError extends Error {
  override name = "BlockedAddressError"
  readonly code = "ERR_BLOCKED_ADDRESS"
}

/**
 * Creates a `fetch` for Node.js that only connects to public IP addresses, or to `trustedOrigins`,
 * checked as each socket connects. It always connects directly, ignoring `HTTP_PROXY`. When
 * combining it with another `fetch` wrapper, make this the innermost one.
 */
export function createGuardedFetch({ trustedOrigins = [] }: GuardedFetchOptions = {}): FetchLike {
  const trusted = new Set(trustedOrigins.map(httpOrigin))
  const connectAnywhere = buildConnector({})
  const connectPublic = buildConnector({ lookup: publicLookup })
  const dispatcher = new Agent({
    connect(options, callback) {
      const { protocol, host, hostname } = options
      if (trusted.has(new URL(`${protocol}//${host}`).origin)) {
        return connectAnywhere(options, callback)
      }
      // Sockets never call `lookup` for a hostname that is already an address.
      if (isIP(hostname) && !isPublicAddress(hostname)) return callback(blocked(), null)
      connectPublic(options, callback)
    },
  })
  return async (input, init) => {
    // `fetch` also accepts `data:` and `blob:`, which never connect.
    httpOrigin(input)
    const headers = new Headers(init?.headers)
    if (!headers.has("user-agent")) headers.set("user-agent", "forges-proxy")
    let body = init?.body
    if (body instanceof FormData) {
      // `undici` only recognizes its own `FormData`, so encode the global one here.
      const encoded = new Response(body)
      const type = encoded.headers.get("content-type")
      if (type && !headers.has("content-type")) headers.set("content-type", type)
      body = await encoded.arrayBuffer()
    }
    return fetchWith(input, { ...init, body, headers, dispatcher })
  }
}

// The built-in `fetch` only accepts an `Agent` from some undici majors. undici's own declares other types.
// oxlint-disable-next-line typescript/no-unsafe-type-assertion
const fetchWith = undiciFetch as unknown as (
  input: string,
  init: RequestInit & { dispatcher: Agent },
) => Promise<Response>

/** `dns.lookup`, failing if any of the resolved addresses is not public. */
const publicLookup: LookupFunction = (hostname, options, callback) => {
  dnsLookup(hostname, { ...options, all: true }, (error, addresses: LookupAddress[]) => {
    if (error) return callback(error, [])
    const [first] = addresses
    if (!first || !addresses.every(({ address }) => isPublicAddress(address))) {
      return callback(blocked(), [])
    }
    if (options.all) callback(null, addresses)
    else callback(null, first.address, first.family)
  })
}

// Leaves out the hostname and address: `forges` errors can reach the caller.
function blocked(): BlockedAddressError {
  return new BlockedAddressError("The host is not on the public internet")
}

function httpOrigin(input: string): string {
  const { protocol, origin } = new URL(input)
  if (protocol !== "http:" && protocol !== "https:") {
    throw new TypeError(`Only http: and https: URLs can be fetched, not ${protocol}`)
  }
  return origin
}

/** A `fetch` for Node.js that only connects to public IP addresses. See {@link createGuardedFetch}. */
export const guardedFetch: FetchLike = createGuardedFetch()
