# forges-proxy

A self-hosted HTTP proxy and credential broker for [`forges`](https://forges.link). It holds your
forge tokens, caches public reads at the CDN, and exposes a single HTTP API across all configured
forges.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/server-dark.png">
  <img alt="@forges-proxy/server: self-hosted API gateway for code forges. Web apps (even under a strict CSP or for forge APIs without CORS), CI and bots, AI agents, and any language call your deployment. Behind a cache, it holds the forge tokens, caches responses, rate-limits per caller and per route, and serves one typed API for 16 forges, whose webhooks purge affected cache entries and run your own handler." src="assets/server-light.png">
</picture>

## Use cases

- Calling `forges` from non-JS languages over HTTP, either as a sidecar or a shared gateway.
- Sharing forge credentials and pooling rate limits behind a single cache for internal tools, bots,
  and CI jobs.
- Public read-only apps like [npmx](https://npmx.dev), where many readers query multiple forges
  through a shared CDN cache.
- Browsers and sandboxes with strict CSP or egress allowlists that need to reach arbitrary forge
  hosts (such as Tangled user servers and knots, self-hosted instances, or Radicle nodes).
- Giving AI agents forge access without exposing raw forge tokens.

## Packages

- [`packages/server`](packages/server) (`@forges-proxy/server`): the proxy server, exported as a
  [Fetchable](https://fetchable.org) (`{ fetch(request) }`). Use `createServer(options)` for custom
  configuration, or the default export to configure from `process.env`.
- [`packages/client`](packages/client) (`@forges-proxy/client`): `discoverProviders()`,
  `proxyProvider()`, and `fetchProxyMeta()`, which wrap a remote proxy in standard `forges` provider
  objects.
- [`demos/`](demos): example deployments for supported platforms and frameworks.

## Demos

The framework demos mount the proxy under `/forges`. The live deployments below are public,
read-only instances.

| Demo                                           | Live                                                                                  |
| ---------------------------------------------- | ------------------------------------------------------------------------------------- |
| [Netlify Functions](demos/netlify-serverless)  | [forges-proxy-demo.netlify.app](https://forges-proxy-demo.netlify.app/)               |
| [Netlify Edge Functions](demos/netlify-edge)   | [forges-proxy-edge-demo.netlify.app](https://forges-proxy-edge-demo.netlify.app/)     |
| [Netlify Server](demos/netlify-server)         | [forges-proxy-server-demo.netlify.app](https://forges-proxy-server-demo.netlify.app/) |
| [Cloudflare Workers](demos/cloudflare-workers) | [demo.forges-proxy.workers.dev](https://demo.forges-proxy.workers.dev/)               |
| [Vercel](demos/vercel)                         | [forges-proxy-demo.vercel.app](https://forges-proxy-demo.vercel.app/)                 |
| [Docker](demos/docker)                         | [forges-proxy-demo.fly.dev](https://forges-proxy-demo.fly.dev/) (Fly.io)              |
| [Node](demos/node)                             |                                                                                       |
| [Hono](demos/hono)                             |                                                                                       |
| [Nitro](demos/nitro)                           |                                                                                       |
| [Fastify](demos/fastify)                       |                                                                                       |

## Deploy

Install `@forges-proxy/server` and export it from your platform entrypoint. On platforms that accept
a Fetchable directly:

```ts
export { default } from "@forges-proxy/server"
```

Pass platform-specific hooks like CDN cache headers and tag purging to `createServer()`. For
example, on Netlify Functions:

```ts
import { createServer } from "@forges-proxy/server"
import { purgeCache } from "@netlify/cache"

export default createServer({
  purge: (tags) => purgeCache({ tags }),
  cdnHeaders: ({ cacheControl, tags }) => ({
    "netlify-cdn-cache-control": `${cacheControl}, durable`,
    "netlify-cache-tag": tags.join(","),
  }),
})
export const config = { path: "/*" }
```

The server expects requests rooted at `/`. If you mount it under a subpath, strip the prefix before
passing the request to `server.fetch` (Hono's `app.mount()` does this automatically). The client,
`/_docs`, and `/openapi.json` all work under a path prefix.

## Configure

Providers are configured with `FORGES_<KIND>_<FIELD>[_<SUFFIX>]` environment variables, using the
same format as `forgesFromEnv()` (for example, `FORGES_GITHUB_TOKEN` or `FORGES_GITLAB_ENABLED=1`).
Empty values count as unset. A suffix configures another instance of the same forge. If several sets
resolve to the same instance (two GitHub credentials, say), the proxy logs an error and serves none
of them until you give them distinct names with `FORGES_<KIND>_INSTANCE_<SUFFIX>`; refs and URLs
then use those names.

If you pass `createServer({ anonymousForges: true })`, any forge not configured in the environment
that supports unauthenticated reads at its default host is also enabled anonymously (currently
GitHub, GitLab, Codeberg, gitea.com, Bitbucket, Gitee, Cursor Origin, Pushin, GitCafe, and
Upstream). Tangled is excluded because its reads fetch hosts specified in caller arguments, which
would create an SSRF risk without an egress allowlist. All demos enable `anonymousForges`.

Unless you [authenticate callers yourself](#authenticate-callers-yourself), you must set either
`FORGES_PROXY_SECRET` or `FORGES_PROXY_PUBLIC=1`:

- `FORGES_PROXY_SECRET`: runs a private instance. All endpoints except `/` (the landing page),
  `/llms.txt`, `/_docs`, `/openapi.json`, and `/webhooks/*` require
  `Authorization: Bearer <secret>`. All routable verbs are enabled. To rotate secrets without
  downtime, set `FORGES_PROXY_PREVIOUS_SECRET` to the old secret and `FORGES_PROXY_SECRET` to the
  new one; both are accepted until you unset `FORGES_PROXY_PREVIOUS_SECRET`.
- `FORGES_PROXY_PUBLIC=1`: runs a public, read-only instance with no authentication. Write verbs,
  account verbs, and privileged reads (security alerts, collaborators, branch rules, CI logs, asset
  downloads) are disabled. Any forge tokens configured on a public instance must be scoped to public
  data only (for example, a fine-grained GitHub token with public-only access).

### Authenticate callers yourself

To give each caller their own credentials, pass `authenticate` to `createServer()` instead of
setting an access mode. It maps a request to a caller and the `Forges` registry to serve them:

```ts
import { createServer } from "@forges-proxy/server"
import { findUser } from "./users.ts"

export default createServer({
  authenticate: async (request) => {
    const user = await findUser(request.headers.get("authorization"))
    if (!user) return undefined
    return {
      caller: user.id,
      // For example, `createForges([github({ auth: { type: "token", token } })])`.
      forges: user.forges,
      allow: ({ write }) => !write || user.canWrite || "Your key is read-only",
    }
  },
})
```

- `undefined` answers `401`, and a thrown error `500`. The proxy never falls back to credentials in
  `FORGES_*` variables, which then only serve webhooks.
- `caller` is a stable ID. It's logged, so it must not be a secret. A cursor's `nextUrl` only works
  for the caller, verb, and arguments it was issued for.
- `forges` must only hold credentials this caller may use. Build it once per caller and reuse it, as
  it caches capabilities and rate limits. The `fetch` and `anonymousForges` options don't apply to
  it, so pass any custom `fetch` to its providers.
- `allow` is optional, and can be async. It's called with `{ forge, instance, verb, write, args }`
  before every verb and `sources.stream`. `true` lets the call through, `false` answers `403`, and a
  string answers `403` with that message. A thrown error answers `500`. An open stream isn't checked
  again, so it outlives a revoked permission until it disconnects.
- All verbs are routed except `installations.*`, which would list every installation of a GitHub
  App.
- `@forges-proxy/client` sends its `secret` option as `Authorization: Bearer <secret>`, so callers
  can pass their own key there.
- Read credentials from a header rather than a cookie: the proxy allows requests from any website,
  and browsers can attach cookies to those.

Set `FORGES_PROXY_CURSOR_SECRET` to a long random string shared by all server instances. Without it,
the next page only loads from the instance that served the previous one, so the proxy logs an error
on startup. Public instances use it too, if set, instead of deriving a key from `FORGES_*`
credentials.

## HTTP API

- `GET /`: a landing page for people: what the instance is, the forges it serves (on public
  instances), and links to the API reference, OpenAPI document, metadata, and client.
- `GET /llms.txt`: the same for agents, in the [llms.txt](https://llmstxt.org) format, with an
  example call.
- `GET /_meta`: returns the access mode, `forges` version and wire format, configured providers and
  their capabilities (refreshed once per server instance), and routed verbs with their options
  parameter index.
- `GET /_docs`: interactive Scalar API reference built from `GET /openapi.json` (OpenAPI 3.1).
- `GET /_status`: latest rate-limit budgets observed by the responding server instance. Uncached
  verb responses also include this data in the `forges-rate-limits` header.
- `GET /:forge/:instance/:verb?args=<json array>`: calls a read verb (e.g. `repos.get`,
  `threads.list`).
- `POST /:forge/:instance/:verb` with `{ "args": [...] }`: calls a write verb.
- Every verb response carries the `forges` wire format version in `forges-wire`, so clients can
  check compatibility without reading `GET /_meta`.
- `GET /:forge/:instance/sources.stream`: streams live events from `provider.sources.stream()`
  (currently Tangled only) as
  [Server-Sent Events](https://developer.mozilla.org/en-US/docs/Web/API/Server-sent_events). Each
  event's `id` is its cursor; pass `Last-Event-ID` or `?cursor=` to resume. Errors emit an `error`
  event before closing. Serverless platforms terminate long-lived connections at their execution
  time limit, so clients should reconnect using the last seen cursor. Browser `EventSource` does not
  support custom `Authorization` headers; use `@forges-proxy/client` or `fetch` against private
  instances.

`args` is a JSON array of positional arguments matching the `ForgeProvider` method signature (see
`/_docs`), validated against the operation schema. Use `null` to skip an optional positional
argument. Binary values are encoded as `{ "$bytes": "<base64>" }` and dates as
`{ "$date": "<ISO 8601>" }`.

A write with an unknown key in its options or input is rejected with a 400. Reads ignore unknown
options.

Listing endpoints return a single page (`{ items, cursor }`). Pass `cursor` back in the options
argument to fetch the next page. The proxy rejects a `cursor.nextUrl` that isn't under the base URL
of the forge's API with `400`. On public instances with authenticated providers, and on instances
that authenticate callers themselves, it also HMAC-signs `cursor.nextUrl` and rejects unsigned or
tampered URLs. Elsewhere, callers can still point it at any path of that API.

When a forge rate-limits a request, the proxy returns a `429` with `Retry-After`, which defaults to
60 seconds when the forge gives no reset time.

The proxy also answers `429` when the first page of a feed (`repos.events`, `users.events`,
`notifications.list`) is read again sooner than GitHub allows, whichever caller of that server
instance read it last (with `authenticate`, whichever caller of the same `Forges` registry). Wait,
or pass `force: true` in the options. Callers that pass `cursor.etag` get an empty page with
`throttled: true` instead.

```sh
curl -G https://forges.example.com/github/github.com/repos.get \
  --data-urlencode 'args=[{"forge":"github","instance":"github.com","owner":"danielroe","name":"forges"}]'
```

## Client

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/client-dark.png">
  <img alt="@forges-proxy/client: drop-in forges providers for your proxy. Without a proxy, createForges() holds a GitHub, GitLab, and Gitea token and calls each forge directly. With the proxy, createForges(await discoverProviders({ url, secret })) sends each call with the proxy secret to @forges-proxy/server, which calls the same forges with their tokens." src="assets/client-light.png">
</picture>

`@forges-proxy/client` connects to a proxy and returns `ForgeProvider` instances that plug directly
into `createForges()`:

```ts
import { createForges } from "forges"
import { discoverProviders } from "@forges-proxy/client"

const forges = createForges(await discoverProviders({ url: "https://forges.example.com", secret }))
const ref = { forge: "github", instance: "github.com", owner: "danielroe", name: "forges" }
const repo = await forges.for(ref)?.repos.get(ref)
```

`discoverProviders()` returns a provider for every forge configured on the proxy (needed for
cross-forge calls like `forges.search.threads()`). By default it fetches `GET /_meta` on startup. To
avoid fetching `GET /_meta` on every server request or in the browser after SSR, fetch the proxy's
metadata once with `fetchProxyMeta()` and pass it in:

```ts
import { discoverProviders, fetchProxyMeta } from "@forges-proxy/client"

const meta = await fetchProxyMeta({ url, secret })
// Reuse `meta` across requests with each caller's `fetch`:
const providers = await discoverProviders({ url, secret, meta, fetch })
```

If you already know which forge you want to call, `proxyProvider()` constructs its provider
synchronously without fetching `GET /_meta`:

```ts
import { proxyProvider } from "@forges-proxy/client"

const github = proxyProvider({ url, secret, forge: "github" })
const repo = await github.repos.get({ forge: "github", instance: "github.com", owner, name })
```

Until `refreshCapabilities()` is called to fetch `GET /_meta`, `proxyProvider()` optimistically
reports all verbs as supported from `can()`, and any verb not routed by the proxy rejects with
`UnsupportedOperationError` when called. For self-hosted instances, pass `baseUrl` or `instance`.

Requests to the proxy time out after `timeout` milliseconds (default `30000`); `sources.stream()`
connections do not time out.

Web link helpers (`urlFor()`, `parseUrl()`, `referenceFor()`, `parseReferences()`, `webOrigin`) are
built in via `forges/web`. Other synchronous helpers (`normaliseMarkdown()`, `scopesFor()`,
`webhooks.events`, and link helpers for Cloudflare Artifacts and Cursor Origin) require the forge's
provider factory. Pass only the factories you need via `factories`, or pass `allFactories` from
`@forges-proxy/client/all` to bundle all forges:

```ts
import { github } from "forges/github"

const providers = await discoverProviders({ url, secret, factories: [github] })
```

Listings fetch one page per HTTP request whether you iterate with `for await` or call `.page()`.
`sources.stream()` reads the SSE endpoint and throws `StreamClosedError` (with the last cursor
attached) when the connection closes or breaks so you can resume. Upstream errors are reconstructed
into their original `ForgeError` subclasses, and a proxy that can't be reached or doesn't answer in
time rejects with `ForgeNetworkError` or `ForgeTimeoutError`, as a forge would. Reading a feed again
too soon rejects with `RateLimitedError`, where `forges` alone returns an empty `throttled` page,
unless you pass `cursor.etag` or `force: true`. Unrouted verbs reject with
`UnsupportedOperationError` and report `false` from `can()`. Call `refreshCapabilities()` to
re-fetch provider capabilities from `GET /_meta`.

`rateLimits()` returns the budgets attached to the provider's most recent response. Note that:

- Budgets reflect the state of the server instance that handled the request, not per-client state.
  In serverless deployments, each instance tracks budgets independently.
- Authenticated budgets belong to the proxy's forge token/installation and are shared across all
  callers. Anonymous budgets are typically tied to the server instance's egress IP.
- On public instances, cacheable read responses omit the `forges-rate-limits` header and the
  `rateLimit` of a page, so the CDN does not serve stale budgets; `rateLimits()` only updates on
  error responses. Query `GET /_status` for current budgets.
- Secondary rate limits that forges do not report via response headers are not included.

## Webhooks

Pointing forge webhooks at the proxy lets it purge cached CDN responses when repositories change and
forward normalized events to your code.

Without webhooks, cached public reads expire via TTL (`max-age=60, stale-while-revalidate=600`).
When you configure `purge` in `createServer()` (as in the Netlify Functions and Netlify Server
demos), each verified webhook delivery purges the cache tags for every repository affected by the
delivery. Private instances never purge, as their responses are not cached. If `purge` fails, the
proxy logs the error, still calls `handleEvents`, and answers `200` with
`{ "purged": [], "purgeFailed": true }`; the affected entries expire via TTL.

If you also pass `handleEvents`, the proxy calls it after purging with the normalized
[`ForgeEvent`s](https://forges.link/concepts/events) and the `{ forge, instance }` source:

```ts
createServer({
  handleEvents: async (events, { forge, instance }) => {
    await queue.send(events)
  },
})
```

The webhook route awaits `handleEvents`. If it throws, the proxy logs the error and returns `500` so
the failure is recorded in the forge's webhook delivery log. Most forges do not automatically retry
failed deliveries, so you can redeliver from the forge UI or via `webhooks.redeliver()` on private
instances. Because forges time out webhook deliveries after a few seconds (10s on GitHub), offload
slow work to a queue or `waitUntil`.

### Webhook setup

1. Generate a webhook secret and set `FORGES_<KIND>_WEBHOOK_SECRET` (e.g.
   `FORGES_GITHUB_WEBHOOK_SECRET`). Note that setting any `FORGES_<KIND>_*` variable disables the
   `anonymousForges` fallback for that forge, so if you are not setting a token on a public
   instance, also set `FORGES_<KIND>_ENABLED=1`.
2. In your forge's repository or organization settings (or via
   [`webhooks.create()`](https://forges.link/guides/webhooks#register-a-webhook)), register a
   webhook pointing to `https://<proxy>/webhooks/<forge>/<instance>` (e.g.
   `/webhooks/github/github.com`) with a JSON payload and the same secret. Subscribing to all events
   ensures all repository changes purge the cache.
3. Verify in the forge's delivery log: valid deliveries return `200` with `{ "purged": [...] }`,
   invalid signatures return `401`, unconfigured providers return `404`, and deliveries over
   `maxWebhookBytes` (25 MB by default) return `413`.

Webhook endpoints do not use `FORGES_PROXY_SECRET`; deliveries are authenticated using the forge's
webhook signature. See the `forges` [webhooks guide](https://forges.link/guides/webhooks) and
[provider docs](https://forges.link/providers) for per-forge signature and event details.

## Upstream requests

Public reads are cached at the CDN, while cache misses make upstream requests to the forge. To add
an upstream HTTP cache beneath the provider, pass a custom `fetch` implementation to
`createServer({ fetch })`.

A custom `fetch` replaces the one in `forges`, which on Node.js blocks requests to private networks
(SSRF). Yours needs to do the same.

## Logging

By default, the server only logs unhandled errors, skipped providers, and `purge` and `handleEvents`
failures to `console.error`. Requests that the caller aborts before a response is ready are not
errors; where the platform reports aborts, request logs show them with status `499`. Pass a `logger`
object (`{ error(event), info?(event) }`) to `createServer()` to route error logs and emit a
structured `info` log on every request (`{ message: "request", method, path, status, durationMs }`,
plus `caller` with `authenticate`). `console`, pino, and [evlog](https://evlog.dev)'s `log` all
match this interface. Pass the logger object itself rather than unbound methods so `this` is
preserved. Requests served directly by the CDN do not reach the server and are not logged.

## Operations manifest

`packages/server/src/manifest.ts` re-exports the verb signatures and model schemas from
`forges/schema`. Request validation, signal injection, and `/openapi.json` are all driven by this
manifest. Bumping the `forges` dependency picks up new verbs automatically.
