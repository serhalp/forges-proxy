import { timingSafeEqual } from "forges/kit"
import type { Middleware } from "h3"
import type { Authenticate, Context, Session } from "./context.ts"
import { modeFor } from "./context.ts"
import { isAbort, proxyError } from "./errors.ts"

const OPEN = /^\/(?:_docs|openapi\.json|llms\.txt)?$/
// Webhook deliveries authenticate using the forge's webhook signature instead of the proxy secret.
const WEBHOOK = /^\/webhooks\/[^/]+\/[^/]+$/

export function auth(context: Context): Middleware {
  return (event) => {
    const { pathname } = event.url
    const open = OPEN.test(pathname) || (event.req.method === "POST" && WEBHOOK.test(pathname))
    if (open || modeFor(context) === "public") {
      return undefined
    }
    if (context.authenticate) {
      return signIn(context, context.authenticate, event.req)
    }
    const header = event.req.headers.get("authorization") ?? ""
    const token = header.startsWith("Bearer ") ? header.slice("Bearer ".length) : ""
    // Evaluate both active and previous secrets before branching to avoid timing leaks.
    const accepted = [context.env.FORGES_PROXY_SECRET, context.env.FORGES_PROXY_PREVIOUS_SECRET]
      .filter((secret) => !!secret)
      .map((secret) => timingSafeEqual(token, secret!))
    if (!token || !accepted.includes(true)) {
      return proxyError(401, "Unauthorized", { "www-authenticate": "Bearer" })
    }
    return undefined
  }
}

async function signIn(
  context: Context,
  authenticate: Authenticate,
  request: Request,
): Promise<Response | undefined> {
  let session: Session | undefined
  try {
    session = await authenticate(request)
  } catch (cause) {
    if (isAbort(cause, request.signal)) throw cause
    // Wrapped, as h3 would show the caller an `HTTPError`'s own message and status.
    throw new Error("authenticate failed", { cause })
  }
  if (!session) {
    return proxyError(401, "Unauthorized", { "www-authenticate": "Bearer" })
  }
  context.sessions.set(request, session)
  return undefined
}
