import type { EventHandler } from "h3"
import type { Context } from "../context.ts"
import { modeFor } from "../context.ts"
import { openApi } from "../openapi.ts"

export function openapiRoute(context: Context): EventHandler {
  return (event) => {
    const mode = modeFor(context)
    event.res.headers.set(
      "cache-control",
      mode === "public" ? "public, max-age=300" : "private, no-store",
    )
    // Served without auth, so there is no caller whose forges to list.
    return openApi(
      mode,
      context.authenticate ? [] : context.forges().providers,
      !!context.authenticate,
    )
  }
}
