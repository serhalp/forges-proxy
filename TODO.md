# TODO

Open work and ideas. Settled design decisions live in [ARCHITECTURE.md](ARCHITECTURE.md). This
project is experimental and may eventually move into the `forges` monorepo.

## Bugs

- **`MAX_REPO_TAGS` counts tags, not repos** (`packages/server/src/tags.ts`): repos with an
  `externalId` emit two tags, so pages with 26+ such repos exceed the cap and keep only the instance
  tag, which webhooks never purge. Count repos, align the limit with CDN header limits, and either
  drop the instance tag or support purging it.
- **`GET /_meta` can hang on an unreachable forge**: `provider.refreshCapabilities()` blocks it (and
  so `discoverProviders()`) for up to `forges`'s 30s timeout on each cold server instance. Add a
  short timeout and fall back to static capabilities.
- **Upstream URLs leak through error messages**: the error body omits `url`, but `ForgeError`
  messages (e.g. `NotFoundError`) often include it.

## Next

- **Wire version from `forges`**: once `forges/wire` exports `WIRE_VERSION`, use it in place of the
  hardcoded `1` in the server manifest and client. In `forges`, a release check should diff
  `forges/schema` against the previous release and fail on breaking changes without a bump (see
  [Wire compatibility](ARCHITECTURE.md#wire-compatibility)).
- **Release automation**: packages are published by hand under the `@forges-proxy` scope, and the
  `latest` tag still points at `0.1.0-alpha.0`.
- **`sources.stream` rename**: `forges` may rename it to `sources.subscribe`; update the route on
  the next bump if so.
- **Finer-grained cache tags** (per thread, per release), so busy repos don't invalidate every
  cached read on each webhook event.

## Ideas

- **`@forges-proxy/client/testing`**: npmx hand-writes the proxy's verb responses in three places. A
  `mockProxy(forges)` could return a `fetch` that runs the real server in-process over the given
  providers (e.g. `forges/fake`), as the client's own tests do. The server becomes an optional peer
  of that entry.
- **Short CDN TTL (e.g. 5s) on public 404s**, so repeated requests for missing repos don't burn
  upstream rate limits.
- **Purging and `handleEvents` for stream-based forges (Tangled)**: cached Tangled reads only expire
  by TTL. A long-running server (Docker, Node, Netlify Server) could hold a background subscription
  from a persisted cursor and feed events into the webhook pipeline.
- **CDN caching on private instances**: disabled (`private, no-store`) because the CDN answers
  before auth runs. Possible on CDNs that vary on `Authorization` (e.g.
  `Netlify-Vary: header=authorization`).
- **Per-caller and per-route rate limiting**: the demos configure platform rate limits where they
  can. A `rateLimit` hook backed by the platform's limiter or KV store would reopen
  [Rate limiting is the platform's job](ARCHITECTURE.md#rate-limiting-is-the-platforms-job).
- **MCP server package** exposing read verbs as tools.
- **Multi-caller auth and per-caller credentials**: two questions, authenticating the caller and
  choosing which upstream credential to use.
  - Non-JS services can pass their own forge token or use scoped proxy API keys.
  - Internal tools, bots, and CI want proxy-held credentials gated by scoped keys or CI OIDC tokens.
  - Sandboxes need short-lived, scoped proxy tokens without direct forge tokens.
  - End-user apps and agents act on behalf of a user via OAuth, managed by the proxy or the caller.
  - Invariants: never share cached responses across identities, never fall back to the operator's
    token on auth failure, and never log tokens.

## Open questions

- **Dynamic forge hosts** (Tangled servers and knots, self-hosted instances, Radicle nodes): the
  proxy only serves instances configured in the environment. How could it accept user-supplied hosts
  without allowing SSRF against internal networks?
- **Manifest consumers**: what else should build on the operations manifest (e.g. Hey API client
  generation)?
- **Upstreaming into `forges`**: should `discoverProviders()` move into `forges` (e.g.
  `forges/remote`), or the whole project become `@forges/server` and `@forges/client`?
