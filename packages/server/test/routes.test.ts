import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { createForges, RateLimitedError } from "forges"
import { fake } from "forges/fake"
import { encode } from "forges/wire"
import { createServer } from "../src/index.ts"
import { manifest } from "../src/manifest.ts"
import { createProxy, env } from "./support/proxy.ts"
import * as v from "valibot"

const factory = fake({
  seed: {
    repos: [{ repo: "acme/widgets", description: "Widgets" }, { repo: "acme/日本" }],
    files: [{ repo: "acme/widgets", path: "README.md", content: "hi" }],
    threads: [
      { repo: "acme/widgets", kind: "issue", title: "Bug" },
      { repo: "acme/widgets", kind: "issue", title: "Feature" },
    ],
    runs: [{ repo: "acme/widgets", name: "ci", jobs: [{ name: "test", log: "ok\n" }] }],
  },
})
const forges = createForges([factory])
const app = createProxy(forges)

const repo = { forge: "fake", instance: "fake.test", owner: "acme", name: "widgets" }
const issue = { forge: "fake", instance: "fake.test", repo, kind: "issue", number: "1" }

function call(path: string, init: RequestInit & { args?: unknown[] } = {}): Promise<Response> {
  const { args, ...rest } = init
  const url = new URL(path, "http://proxy.test")
  if (args && rest.method !== "POST") {
    url.searchParams.set("args", JSON.stringify(args))
  }
  return Promise.resolve(
    app.fetch(
      new Request(url, {
        ...rest,
        ...(args && rest.method === "POST" ? { body: JSON.stringify({ args }) } : {}),
      }),
    ),
  )
}

const read = (name: string, args: unknown[], headers?: HeadersInit) =>
  call(`/fake/fake.test/${name}`, { args, headers })
const write = (name: string, args: unknown[], headers?: Record<string, string>) =>
  call(`/fake/fake.test/${name}`, {
    method: "POST",
    args,
    headers: { "content-type": "application/json", ...headers },
  })

async function errorOf(response: Response): Promise<{ name: string; message: string }> {
  return v.parse(
    v.object({ error: v.object({ name: v.string(), message: v.string() }) }),
    await response.json(),
  ).error
}

describe("configuration", () => {
  it("returns 503 ProxyError when neither access mode variable is set", async () => {
    const response = await read("repos.get", [repo])
    assert.equal(response.status, 503)
    assert.equal(response.headers.get("cache-control"), "no-store")
    assert.equal((await errorOf(response)).name, "ProxyError")
  })

  describe("with FORGES_PROXY_PREVIOUS_SECRET set without FORGES_PROXY_SECRET", () => {
    env({ FORGES_PROXY_PREVIOUS_SECRET: "old", FORGES_PROXY_PUBLIC: "1" })
    it("returns 503", async () => {
      assert.equal((await read("repos.get", [repo])).status, 503)
    })
  })

  describe("with both FORGES_PROXY_SECRET and FORGES_PROXY_PUBLIC set", () => {
    env({ FORGES_PROXY_SECRET: "s3cret", FORGES_PROXY_PUBLIC: "1" })
    it("returns 503", async () => {
      assert.equal((await read("repos.get", [repo])).status, 503)
    })
  })
})

describe("secret rotation", () => {
  env({ FORGES_PROXY_SECRET: "new", FORGES_PROXY_PREVIOUS_SECRET: "old" })

  it("accepts both the current and previous secrets and rejects other tokens", async () => {
    for (const [secret, status] of [
      ["new", 200],
      ["old", 200],
      ["nope", 401],
    ] as const) {
      const response = await read("repos.get", [repo], { authorization: `Bearer ${secret}` })
      assert.equal(response.status, status, secret)
    }
  })
})

describe("private mode", () => {
  env({ FORGES_PROXY_SECRET: "s3cret" })
  const authorization = { authorization: "Bearer s3cret" }

  it("rejects missing or invalid bearer tokens with 401", async () => {
    for (const headers of [
      {},
      { authorization: "Bearer nope" },
      { authorization: "s3cret" },
    ] as HeadersInit[]) {
      const response = await read("repos.get", [repo], headers)
      assert.equal(response.status, 401)
      assert.equal(response.headers.get("www-authenticate"), "Bearer")
    }
  })

  it("handles CORS preflights and includes CORS headers on error responses", async () => {
    const preflight = await call("/fake/fake.test/repos.get", {
      method: "OPTIONS",
      headers: {
        origin: "https://app.test",
        "access-control-request-method": "GET",
        "access-control-request-headers": "authorization",
      },
    })
    assert.equal(preflight.status, 204)
    assert.equal(preflight.headers.get("access-control-allow-origin"), "*")
    assert.equal(preflight.headers.get("access-control-allow-headers"), "authorization")
    const denied = await call("/_meta", { headers: { origin: "https://app.test" } })
    assert.equal(denied.status, 401)
    assert.equal(denied.headers.get("access-control-allow-origin"), "*")
    const unknown = await call("/fake/fake.test/repos.get/extra", {
      headers: { origin: "https://app.test", ...authorization },
    })
    assert.equal(unknown.status, 404)
    assert.equal(unknown.headers.get("access-control-allow-origin"), "*")
  })

  it("requires authentication on all routes except /, /llms.txt, /_docs, /openapi.json, and POST /webhooks/:forge/:instance", async () => {
    const llms = await call("/llms.txt")
    assert.equal(llms.status, 200)
    assert.doesNotMatch(await llms.text(), /fake\.test/)
    const root = await call("/")
    assert.equal(root.status, 200)
    assert.match(root.headers.get("content-type") ?? "", /^text\/html/)
    assert.doesNotMatch(await root.text(), /fake\.test/)
    assert.equal((await call("/_meta")).status, 401)
    assert.equal((await call("/_status")).status, 401)
    assert.equal((await call("/nope")).status, 401)
    assert.equal((await call("/_docs")).status, 200)
    assert.equal((await call("/openapi.json")).status, 200)
    assert.equal((await call("/_docsx")).status, 401)
    assert.equal((await call("/webhooks/fake/fake.test")).status, 401)
    assert.equal((await call("/webhooks/fake/fake.test/x", { method: "POST" })).status, 401)
  })

  it("marks read responses as private, no-store", async () => {
    const response = await read("repos.get", [repo], authorization)
    assert.equal(response.status, 200)
    assert.equal(response.headers.get("cache-control"), "private, no-store")
    assert.equal(response.headers.get("cdn-cache-control"), null)
    assert.equal(response.headers.get("etag"), null)
    assert.equal(
      v.parse(v.object({ description: v.string() }), await response.json()).description,
      "Widgets",
    )
  })

  it("routes write and account verbs", async () => {
    const response = await write("threads.createComment", [issue, "Thanks"], authorization)
    assert.equal(response.status, 200)
    assert.equal(v.parse(v.object({ body: v.string() }), await response.json()).body, "Thanks")
    assert.equal((await read("users.me", [], authorization)).status, 200)
  })

  it("includes all routed verbs and skipped provider configs in GET /_meta", async (t) => {
    process.env.FORGES_GITLAB_BASE_URL = "https://git.example"
    t.after(() => delete process.env.FORGES_GITLAB_BASE_URL)
    const body = v.parse(
      v.object({
        mode: v.string(),
        verbs: v.array(v.object({ name: v.string() })),
        skipped: v.array(v.unknown()),
      }),
      await (await call("/_meta", { headers: authorization })).json(),
    )
    assert.equal(body.mode, "private")
    assert.ok(body.verbs.some((verb) => verb.name === "threads.createComment"))
    const response = await call("/_meta", { headers: authorization })
    assert.equal(response.headers.get("cache-control"), "private, no-store")
    assert.equal(response.headers.get("etag"), null)
    assert.deepEqual(body.skipped, [
      { forge: "gitlab", suffix: "", reason: "needs TOKEN, or ENABLED for anonymous reads" },
    ])
  })

  it("keeps serving other forges when two sets configure the same instance", async () => {
    const logged: Record<string, unknown>[] = []
    const server = createServer({
      env: {
        FORGES_PROXY_SECRET: "s3cret",
        FORGES_GITHUB_TOKEN: "a",
        FORGES_GITHUB_TOKEN_WORK: "b",
        FORGES_PUSHIN_ENABLED: "1",
      },
      logger: { error: ({ message: _message, ...entry }) => void logged.push(entry) },
      fetch: async () => Response.json({}),
    })
    const meta = await server.fetch(
      new Request("http://proxy.test/_meta", { headers: authorization }),
    )
    assert.equal(meta.status, 200)
    const body = v.parse(
      v.object({
        providers: v.array(v.object({ forge: v.string() })),
        skipped: v.array(v.record(v.string(), v.string())),
      }),
      await meta.json(),
    )
    assert.deepEqual(body.providers, [{ forge: "pushin" }])
    assert.deepEqual(
      body.skipped.map((entry) => entry.suffix),
      ["", "WORK"],
    )
    assert.deepEqual(body.skipped, logged)
  })
})

describe("public mode", () => {
  env({ FORGES_PROXY_PUBLIC: "1" })

  it("sets CDN cache headers on read responses", async () => {
    const response = await read("repos.get", [repo])
    assert.equal(response.status, 200)
    assert.equal(response.headers.get("cache-control"), "public, max-age=0, must-revalidate")
    assert.equal(
      response.headers.get("cdn-cache-control"),
      "public, max-age=60, stale-while-revalidate=600",
    )
    assert.ok(response.headers.get("cache-tag")!.split(",").includes("fake:fake.test"))
  })

  it("serves repositories whose names a header can't hold", async () => {
    const response = await read("repos.get", [{ ...repo, name: "日本" }])
    assert.equal(response.status, 200)
    assert.ok(
      response.headers
        .get("cache-tag")!
        .split(",")
        .includes("fake:fake.test/acme/%E6%97%A5%E6%9C%AC"),
    )
  })

  it("uses custom cdnHeaders when configured", async () => {
    const custom = createProxy(forges, {
      cdnHeaders: ({ cacheControl, tags }) => ({ "x-cdn": `${cacheControl}; ${tags.length}` }),
    })
    const url = `http://proxy.test/fake/fake.test/repos.get?args=${encodeURIComponent(JSON.stringify([repo]))}`
    const response = await custom.fetch(new Request(url))
    assert.equal(response.headers.get("x-cdn"), "public, max-age=60, stale-while-revalidate=600; 2")
    assert.equal(response.headers.get("cdn-cache-control"), null)
  })

  it("returns 304 Not Modified when If-None-Match matches the weak ETag", async () => {
    const etag = (await read("repos.get", [repo])).headers.get("etag")!
    assert.match(etag, /^W\/"[0-9a-f]{32}"$/)
    const revalidated = await read("repos.get", [repo], { "if-none-match": `"x", ${etag}` })
    assert.equal(revalidated.status, 304)
    assert.equal(revalidated.headers.get("etag"), etag)
    assert.ok(revalidated.headers.get("cdn-cache-control"))
    const other = await read("repos.get", [repo], { "if-none-match": 'W/"stale"' })
    assert.equal(other.status, 200)
  })

  it("blocks write and account verbs with 501 UnsupportedOperationError", async () => {
    const comments = () =>
      factory.store.repos.get("acme/widgets")!.threads.get("1")!.comments.length
    const before = comments()
    const blocked = await write("threads.createComment", [issue, "Thanks"])
    assert.equal(blocked.status, 501)
    assert.equal((await errorOf(blocked)).name, "UnsupportedOperationError")
    assert.equal((await read("users.me", [])).status, 501)
    assert.equal((await read("notifications.list", [])).status, 501)
    assert.equal(comments(), before)
  })

  it("blocks privileged read verbs with 501", async () => {
    assert.equal((await read("securityAlerts.list", [repo])).status, 501)
    assert.equal((await read("repos.collaborators", [repo])).status, 501)
    assert.equal((await read("ci.log", [])).status, 501)
    assert.equal((await read("releases.downloadAsset", [])).status, 501)
  })

  it("lists only public read verbs and omits skipped provider diagnostics in GET /_meta", async () => {
    const body = v.parse(
      v.looseObject({ verbs: v.array(v.object({ write: v.boolean(), account: v.boolean() })) }),
      await (await call("/_meta")).json(),
    )
    assert.ok(body.verbs.length > 0)
    assert.ok(body.verbs.every((verb) => !verb.write && !verb.account))
    assert.equal("skipped" in body, false)
  })

  it("reports its forges wire version on verb responses, errors included", async () => {
    assert.equal((await read("repos.get", [repo])).headers.get("forges-wire"), "1")
    assert.equal((await read("users.me", [])).headers.get("forges-wire"), "1")
  })

  it("describes the instance for agents in /llms.txt", async () => {
    const response = await call("/llms.txt")
    assert.match(response.headers.get("content-type") ?? "", /^text\/markdown/)
    const text = await response.text()
    assert.match(text, /^# forges-proxy\n\n> /)
    assert.match(text, /\[OpenAPI document\]\(openapi\.json\)/)
    assert.match(text, /instance: "fake\.test"/)
    assert.match(text, /curl -G http:\/\/proxy\.test\/github\/github\.com\/repos\.get/)
  })

  it("lists the instance's forges on the landing page", async () => {
    const page = await (await call("/")).text()
    assert.match(page, /fake\.test/)
    assert.match(page, /href="_docs"/)
  })

  it("sets browser and CDN cache headers with ETag revalidation on GET /_meta", async () => {
    const response = await call("/_meta")
    assert.equal(response.headers.get("cache-control"), "public, max-age=60")
    assert.equal(
      response.headers.get("cdn-cache-control"),
      "public, max-age=60, stale-while-revalidate=600",
    )
    assert.equal(response.headers.get("cache-tag"), "fake:fake.test")
    const etag = response.headers.get("etag")!
    assert.match(etag, /^W\/"[0-9a-f]{32}"$/)
    const revalidated = await call("/_meta", { headers: { "if-none-match": etag } })
    assert.equal(revalidated.status, 304)
  })
})

describe("x-content-type-options", () => {
  env({ FORGES_PROXY_PUBLIC: "1" })

  it("is nosniff on every response", async () => {
    const etag = (await read("repos.get", [repo])).headers.get("etag")!
    const responses = [
      await read("repos.get", [repo]),
      await read("repos.get", [repo], { "if-none-match": etag }),
      await read("releases.latest", [repo]),
      await read("repos.nope", [repo]),
      await call("/nope/nope/nope/nope"),
      await call("/"),
      await call("/_docs"),
      await call("/_status"),
      await call("/webhooks/fake/fake.test", { method: "POST" }),
      await call("/_meta", {
        method: "OPTIONS",
        headers: { origin: "https://app.test", "access-control-request-method": "GET" },
      }),
    ]
    for (const response of responses) {
      assert.equal(response.headers.get("x-content-type-options"), "nosniff", response.url)
    }
    const statuses = responses.map((response) => response.status)
    assert.deepEqual(statuses, [200, 304, 204, 404, 404, 200, 200, 200, 401, 204])
  })
})

describe("cacheable pages", () => {
  env({ FORGES_PROXY_PUBLIC: "1" })

  // `checks.list` returns a page but is not a `listing` verb.
  for (const [verb, args] of [
    ["threads.list", [repo]],
    ["checks.list", [repo, "main"]],
  ] as const) {
    it(`omit the rate-limit budget from ${verb}, so an unchanged page keeps its ETag`, async (t) => {
      t.after(() => factory.setRateLimit(undefined))
      const etags = []
      for (const limit of [10, 20]) {
        factory.setRateLimit({ limit })
        const response = await read(verb, [...args])
        assert.equal(response.status, 200)
        etags.push(response.headers.get("etag"))
        assert.equal("rateLimit" in v.parse(v.looseObject({}), await response.json()), false)
      }
      assert.ok(etags[0])
      assert.equal(etags[0], etags[1])
    })
  }
})

describe("private listings", () => {
  env({ FORGES_PROXY_SECRET: "s" })

  it("keep the rate-limit budget", async (t) => {
    t.after(() => factory.setRateLimit(undefined))
    factory.setRateLimit({ limit: 10 })
    const response = await read("threads.list", [repo], { authorization: "Bearer s" })
    assert.ok("rateLimit" in v.parse(v.looseObject({}), await response.json()))
  })
})

describe("throttled feeds", () => {
  const feed = { forge: "github", instance: "github.com", owner: "o", name: "r" }
  const events = async (server: ReturnType<typeof createServer>, options: object) => {
    const url = new URL("http://proxy.test/github/github.com/repos.events")
    url.searchParams.set("args", JSON.stringify([feed, options]))
    return server.fetch(new Request(url, { headers: { authorization: "Bearer s" } }))
  }

  for (const mode of [{ FORGES_PROXY_PUBLIC: "1" }, { FORGES_PROXY_SECRET: "s" }]) {
    it(`answers 429 rather than an empty page, given ${Object.keys(mode)[0]}`, async () => {
      const server = createServer({
        env: { ...mode, FORGES_GITHUB_ENABLED: "1" },
        fetch: async () => Response.json([], { headers: { "x-poll-interval": "60", etag: '"a"' } }),
      })
      assert.equal((await events(server, {})).status, 200)
      const throttled = await events(server, { perPage: 5 })
      assert.equal(throttled.status, 429)
      assert.equal(throttled.headers.get("cache-control"), "no-store")
      const retryAfter = Number(throttled.headers.get("retry-after"))
      assert.ok(retryAfter > 0 && retryAfter <= 60, String(retryAfter))
      assert.equal((await errorOf(throttled)).name, "RateLimitedError")
      // A poller that sent its `etag` has the earlier items, so it can use the empty page.
      const polled = await events(server, { cursor: { etag: '"a"' } })
      assert.equal(polled.status, 200)
      assert.equal(polled.headers.get("cache-control"), "private, no-store")
      assert.equal(polled.headers.get("cdn-cache-control"), null)
      const page = v.parse(v.object({ throttled: v.boolean() }), await polled.json())
      assert.equal(page.throttled, true)
      assert.equal((await events(server, { force: true })).status, 200)
    })
  }
})

describe("dispatch", () => {
  env({ FORGES_PROXY_SECRET: "s3cret" })
  const authorization = { authorization: "Bearer s3cret" }

  it("returns 404 for unknown verbs, excluded verbs, and unconfigured providers", async () => {
    for (const name of ["repos.nope", "installations.token", "threads.listPage"]) {
      const response = await read(name, [repo], authorization)
      assert.equal(response.status, 404, name)
      assert.equal((await errorOf(response)).name, "ProxyError")
    }
    const unconfigured = await call("/github/github.com/repos.get", {
      args: [repo],
      headers: authorization,
    })
    assert.equal(unconfigured.status, 404)
    assert.equal((await errorOf(unconfigured)).name, "UnknownForgeError")
  })

  it("returns 405 Method Not Allowed when called with the wrong HTTP method", async () => {
    const getWrite = await read("threads.createComment", [issue, "x"], authorization)
    assert.equal(getWrite.status, 405)
    assert.equal(getWrite.headers.get("allow"), "POST")
    assert.equal((await write("repos.get", [repo], authorization)).status, 405)
  })

  it("returns 400 when args is not a valid JSON array", async () => {
    for (const args of ["nope", '{"a":1}']) {
      const response = await call(`/fake/fake.test/repos.get?args=${encodeURIComponent(args)}`, {
        headers: authorization,
      })
      assert.equal(response.status, 400, args)
    }
    const repeated = `args=${encodeURIComponent(JSON.stringify([repo]))}`
    const response = await call(`/fake/fake.test/repos.get?${repeated}&${repeated}`, {
      headers: authorization,
    })
    assert.equal(response.status, 400)
  })

  it("returns 400 with the failing path when args fail schema validation", async () => {
    const cases: Array<[unknown[], string]> = [
      [[], "args: Array has too few items"],
      [[{ ...repo, owner: 3 }], "args/0/owner:"],
      [[repo, {}, {}], "args: Array has too many items"],
    ]
    for (const [args, message] of cases) {
      const response = await read("repos.get", args, authorization)
      assert.equal(response.status, 400)
      assert.ok((await errorOf(response)).message.startsWith(message), message)
    }
    const since = await read("search.threads", [{ repo, since: "yesterday" }], authorization)
    assert.match((await errorOf(since)).message, /^args\/0\/since:/)
  })

  it("accepts null for omitted optional positional arguments", async () => {
    const response = await read("contents.getFile", [repo, "README.md", null], authorization)
    assert.equal(response.status, 200)
  })

  it("returns 400 when arguments contain a ref for another forge or instance", async () => {
    const github = { ...repo, forge: "github", instance: "github.com" }
    const cases: Array<[string, unknown[], string]> = [
      ["repos.get", [github], "args/0 names github on github.com"],
      ["repos.get", [{ ...repo, instance: "other.test" }], "args/0 names fake on other.test"],
      ["threads.get", [{ ...issue, repo: github }], "args/0/repo names github"],
      ["search.threads", [{ repo: github }], "args/0/repo names github"],
    ]
    for (const [name, args, message] of cases) {
      const response = await read(name, args, authorization)
      assert.equal(response.status, 400, message)
      assert.ok((await errorOf(response)).message.startsWith(message), message)
    }
  })

  it("encodes binary file content as base64 $bytes", async () => {
    const response = await read("contents.getFile", [repo, "README.md"], authorization)
    const file = v.parse(
      v.object({ encoding: v.string(), content: v.object({ $bytes: v.string() }) }),
      await response.json(),
    )
    assert.equal(file.encoding, "binary")
    assert.equal(Buffer.from(file.content.$bytes, "base64").toString(), "hi")
  })

  it("returns one page per listing request and advances with cursor", async () => {
    const page = async (cursor?: unknown) => {
      const response = await read(
        "threads.list",
        [repo, { perPage: 1, state: "all", ...(cursor ? { cursor } : {}) }],
        authorization,
      )
      assert.equal(response.status, 200)
      return v.parse(
        v.object({
          items: v.array(v.object({ title: v.string() })),
          cursor: v.optional(v.unknown()),
        }),
        await response.json(),
      )
    }
    const first = await page()
    assert.equal(first.items.length, 1)
    assert.ok(first.cursor)
    const second = await page(first.cursor)
    assert.notDeepEqual(second.items, first.items)
  })

  it("returns 204 No Content when a verb resolves to undefined", async () => {
    const response = await read("releases.latest", [repo], authorization)
    assert.equal(response.status, 204)
    assert.equal(await response.text(), "")
  })

  it("streams binary responses as application/octet-stream", async () => {
    const provider = forges.providers[0]
    const [run] = (await provider.ci.runs(repo).page()).items
    const [job] = (await provider.ci.jobs(run.ref).page()).items
    const response = await read("ci.log", [job.ref], authorization)
    assert.equal(response.headers.get("content-type"), "application/octet-stream")
    assert.equal(await response.text(), "ok\n")
  })

  it("decodes $date values in arguments into Date instances", async () => {
    const search = async (since: Date) => {
      const args = encode([{ repo, since }])
      assert.ok(Array.isArray(args))
      const response = await read("search.threads", args, authorization)
      assert.equal(response.status, 200)
      return v.parse(v.object({ items: v.array(v.unknown()) }), await response.json()).items.length
    }
    assert.equal(await search(new Date(0)), 2)
    assert.equal(await search(new Date(Date.now() + 86_400_000)), 0)
  })

  it("forwards the request AbortSignal into the verb's options", async (t) => {
    const get = t.mock.method(forges.providers[0].repos, "get")
    const controller = new AbortController()
    const url = new URL("/fake/fake.test/repos.get", "http://proxy.test")
    url.searchParams.set("args", JSON.stringify([repo]))
    await app.fetch(new Request(url, { headers: authorization, signal: controller.signal }))
    const { signal } = v.parse(
      v.object({ signal: v.instance(AbortSignal) }),
      get.mock.calls[0].arguments[1],
    )
    controller.abort()
    assert.equal(signal.aborted, true)
  })

  it("maps ForgeError instances to their corresponding HTTP status and error body", async () => {
    factory.failNext(
      "repos.get",
      new RateLimitedError("Slow down", 429, "", {
        forge: "fake",
        resetAt: new Date(Date.now() + 10_000),
      }),
    )
    const response = await read("repos.get", [repo], authorization)
    assert.equal(response.status, 429)
    assert.ok(response.headers.get("retry-after"))
    assert.equal((await errorOf(response)).name, "RateLimitedError")
  })
})

describe("unknown argument keys", () => {
  env({ FORGES_PROXY_SECRET: "s3cret" })
  const authorization = { authorization: "Bearer s3cret" }
  const provider = fake({
    seed: {
      repos: [{ repo: "acme/widgets" }],
      threads: [{ repo: "acme/widgets", kind: "pull_request", title: "Change" }],
    },
  })
  const proxy = createServer({ forges: createForges([provider]) })
  const pull = { ...issue, kind: "pull_request" as const }
  const post = (name: string, args: unknown[]) =>
    proxy.fetch(
      new Request(`http://proxy.test/fake/fake.test/${name}`, {
        method: "POST",
        headers: { "content-type": "application/json", ...authorization },
        body: JSON.stringify({ args }),
      }),
    )
  const get = (name: string, args: unknown[]) =>
    proxy.fetch(
      new Request(
        `http://proxy.test/fake/fake.test/${name}?args=${encodeURIComponent(JSON.stringify(args))}`,
        { headers: authorization },
      ),
    )

  it("rejects a misspelled option on a write without making it", async () => {
    const response = await post("threads.merge", [
      pull,
      { method: "merge", expectedSha: "0".repeat(40) },
    ])
    assert.equal(response.status, 400)
    assert.equal((await errorOf(response)).message, "args/1/expectedSha: unknown key")
    assert.equal((await provider.threads.get(pull)).state, "open")
  })

  it("rejects an unknown key in every write verb's options", async () => {
    const writes = Object.entries(manifest.verbs).filter(([, verb]) => verb.write)
    assert.ok(writes.length > 50)
    for (const [name, verb] of writes) {
      const at = verb.params.findIndex((param) => param.options)
      const args = verb.params.map((_, index) => (index === at ? { madeUpKey: 1 } : null))
      const response = await post(name, args)
      assert.equal(response.status, 400, name)
      assert.match(
        (await errorOf(response)).message,
        new RegExp(`^args/${at}/madeUpKey: unknown key`),
        name,
      )
    }
  })

  it("rejects unknown keys in input models, including nested ones", async () => {
    const commit = { branch: "main", message: "m", changes: [{ path: "a", content: "b" }] }
    for (const [name, args, message] of [
      ["threads.create", [repo, { kind: "issue", titel: "Bug" }], "args/1/titel: unknown key"],
      [
        "threads.createReview",
        [pull, { comments: [{ path: "a", body: "b", lien: 1 }] }],
        "args/1/comments/0/lien: unknown key",
      ],
      ["repos.createLabel", [repo, { name: "bug", zzz: 1 }], "args/1/zzz: unknown key"],
      [
        "contents.commitFiles",
        [repo, { ...commit, changes: [{ path: "a", content: "b", executable: true }] }],
        "args/1/changes/0/executable: unknown key",
      ],
      [
        "contents.commitFiles",
        [repo, { ...commit, author: { name: "A", email: "a@example.com", date: "x" } }],
        "args/1/author/date: unknown key",
      ],
      // A received thread isn't a `ThreadUpdate`: its other fields would be dropped.
      ["threads.update", [pull, { ref: pull, title: "New" }], "args/1/ref: unknown key"],
    ] as const) {
      assert.equal((await errorOf(await post(name, [...args]))).message, message)
    }
  })

  it("accepts valid nested input", async () => {
    const response = await post("contents.commitFiles", [
      repo,
      {
        branch: "main",
        message: "m",
        changes: [{ path: "a", content: { $bytes: "Yg==" } }],
        author: { name: "A", email: "a@example.com" },
      },
    ])
    assert.equal(response.status, 200)
  })

  it("accepts extra fields on refs, and `signal` and `raw`", async () => {
    const onRepo = await post("threads.create", [
      { ...repo, future: 1 },
      { kind: "issue", title: "Bug", raw: {} },
      { signal: {} },
    ])
    assert.equal(onRepo.status, 200)
    const onThread = await post("threads.createComment", [{ ...pull, future: 1 }, "hi"])
    assert.equal(onThread.status, 200)
    // The comment to reply to is an inline object rather than a model, but is received all the same.
    const reply = await post("threads.replyToReviewComment", [
      pull,
      { ref: { ...pull, id: "1" }, future: 1 },
      "hi",
    ])
    assert.doesNotMatch(await reply.text(), /unknown key/)
  })

  it("ignores unknown keys on reads", async () => {
    const response = await get("ci.runs", [repo, { workflw: "ci" }])
    assert.equal(response.status, 200)
  })
})
