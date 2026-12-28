import type { ForgeProvider } from "forges"
import type { VerbSignature } from "forges/schema"
import type { AccessMode } from "./access.ts"
import type { Env } from "./context.ts"

/** A `..` path segment behind an encoded slash, which URL parsing keeps but a forge may resolve. */
const ENCODED_PARENT = /(?:^|\/|%2f|%5c)(?:\.|%2e){2}(?=$|\/|%2f|%5c)/i

/**
 * Returns true when pagination cursors must be signed. On public instances with authenticated
 * providers, `cursor.nextUrl` is HMAC-signed so callers cannot pass an arbitrary upstream API path
 * to be fetched with the proxy's token.
 */
export function signsCursors(mode: AccessMode, provider: ForgeProvider): boolean {
  return mode === "public" && provider.authKind !== "anonymous"
}

/**
 * Derives an HMAC signing key via HKDF from `FORGES_PROXY_CURSOR_SECRET`, or from the configured
 * `FORGES_*` credential env vars so all serverless instances share the same key without extra
 * configuration. Falls back to random bytes, which other instances don't share.
 */
export async function cursorKey(env: Env, perCaller = false): Promise<CryptoKey> {
  // With per-caller credentials, `env` may hold no secret to derive a key from.
  const material = env.FORGES_PROXY_CURSOR_SECRET || (perCaller ? "" : fromCredentials(env))
  const secret = material
    ? new TextEncoder().encode(material)
    : crypto.getRandomValues(new Uint8Array(32))
  const base = await crypto.subtle.importKey("raw", secret, "HKDF", false, ["deriveKey"])
  return crypto.subtle.deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: new Uint8Array(),
      info: new TextEncoder().encode("forges-proxy cursor"),
    },
    base,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  )
}

function fromCredentials(env: Env): string {
  return Object.entries(env)
    .filter(([name]) => name.startsWith("FORGES_") && !name.startsWith("FORGES_PROXY_"))
    .toSorted(([a], [b]) => a.localeCompare(b))
    .map(([name, value]) => `${name}=${value ?? ""}`)
    .join("\n")
}

/** Attaches an HMAC signature to `page.cursor.nextUrl` that is only valid with the same `scope`. */
export async function signPage(page: unknown, key: CryptoKey, scope: string): Promise<unknown> {
  const cursor = cursorOf(page)
  if (!isObject(page) || typeof cursor?.nextUrl !== "string") {
    return page
  }
  const signature = await sign(key, scope, cursor.nextUrl)
  return { ...page, cursor: { ...cursor, signature } }
}

/**
 * Returns an error message when `cursor.nextUrl` in `args` isn't under the provider's `baseUrl`,
 * which some `forges` listings leave for their caller to check.
 */
export function foreignCursor(
  verb: VerbSignature,
  args: unknown[],
  provider: ForgeProvider,
): string | undefined {
  const nextUrl = cursorArg(verb, args)?.nextUrl
  if (typeof nextUrl !== "string") {
    return undefined
  }
  // `proxyProvider()` has no base URL by default. It never fetches `nextUrl`; the proxy behind it checks it.
  if (!provider.baseUrl) {
    return undefined
  }
  const base = new URL(provider.baseUrl).href.replace(/\/$/, "")
  // `forges` throws on whitespace, and resolves the relative URL `/https://host` to `https://host`.
  const url = /\s/.test(nextUrl) ? null : URL.parse(nextUrl)
  // Compare whole URLs, not origins, so `https://user@host` and `blob:https://host` don't match.
  return url?.href.startsWith(`${base}/`) && !ENCODED_PARENT.test(url.pathname)
    ? undefined
    : `The cursor's \`nextUrl\` must be under ${provider.baseUrl}`
}

/**
 * Verifies the signature on `cursor.nextUrl` if present in `args`. Returns an error message when
 * the signature is missing or invalid.
 */
export async function unsignedCursor(
  verb: VerbSignature,
  args: unknown[],
  key: CryptoKey,
  scope: string,
): Promise<string | undefined> {
  const cursor = cursorArg(verb, args)
  if (typeof cursor?.nextUrl !== "string") {
    return undefined
  }
  const signature = typeof cursor.signature === "string" ? decode(cursor.signature) : undefined
  const valid =
    signature &&
    (await crypto.subtle.verify("HMAC", key, signature, message(scope, cursor.nextUrl)))
  return valid
    ? undefined
    : "The cursor's `nextUrl` must come from this proxy's response to the same call"
}

/** The arguments that stay the same from one page to the next. Omitted options equal empty ones. */
export function argsWithoutCursor(verb: VerbSignature, args: unknown[]): unknown[] {
  const index = verb.params.findIndex((param) => param.options)
  if (index < 0) {
    return args
  }
  const options = args[index]
  return [...args.slice(0, index), isObject(options) ? { ...options, cursor: undefined } : {}]
}

async function sign(key: CryptoKey, scope: string, nextUrl: string): Promise<string> {
  const bytes = new Uint8Array(await crypto.subtle.sign("HMAC", key, message(scope, nextUrl)))
  return btoa(String.fromCharCode(...bytes))
}

function message(scope: string, nextUrl: string): Uint8Array<ArrayBuffer> {
  return new TextEncoder().encode(`${scope}\n${nextUrl}`)
}

function decode(signature: string): Uint8Array<ArrayBuffer> | undefined {
  try {
    return Uint8Array.from(atob(signature), (char) => char.charCodeAt(0))
  } catch {
    return undefined
  }
}

/** The `cursor` a caller passed in the verb's options argument, if any. */
export function cursorArg(
  verb: VerbSignature,
  args: unknown[],
): Record<string, unknown> | undefined {
  const index = verb.params.findIndex((param) => param.options)
  return index < 0 ? undefined : cursorOf(args[index])
}

function cursorOf(value: unknown): Record<string, unknown> | undefined {
  return isObject(value) && isObject(value.cursor) ? value.cursor : undefined
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
