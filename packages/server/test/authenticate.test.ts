import assert from "node:assert/strict"
import { beforeEach, describe, it } from "node:test"
import type { Forges } from "forges"
import { createForges } from "forges"
import { fake } from "forges/fake"
import { github } from "forges/github"
import { signDelivery } from "forges/testing"
import { HTTPError } from "h3"
import * as v from "valibot"
import type { Authenticate, Call, Server, ServerOptions, Session } from "../src/index.ts"
import { createServer } from "../src/index.ts"
import { createProxy, recorded } from "./support/proxy.ts"

const NEXT = "https://api.github.com/repositories/1/contributors?page=2"
const repo = { forge: "github", instance: "github.com", owner: "o", name: "r" }

/** The `authorization` header of every request that reached GitHub. */
const upstream: Array<string | null> = []
const fetch: typeof globalThis.fetch = async (input, init) => {
  const request = new Request(input, init)
  upstream.push(request.headers.get("authorization"))
  return Response.json([{ login: "a", id: 1, contributions: 1 }], {
    headers: { link: `<${NEXT}>; rel="next"` },
  })
}
const forgesWith = (token: string) =>
  createForges([github({ auth: { type: "token", token }, fetch })])

const callers: Record<string, { caller: string; forges: Forges }> = {
  "ana-key": { caller: "ana", forges: forgesWith("ana-forge-token") },
  "ben-key": { caller: "ben", forges: forgesWith("ben-forge-token") },
}
const byKey: Authenticate = (request) =>
  callers[request.headers.get("authorization")?.replace("Bearer ", "") ?? ""]

const logged: Record<string, unknown>[] = []
const logger = {
  info: (entry: Record<string, unknown>) => void logged.push(entry),
  error: (entry: Record<string, unknown>) => void logged.push(entry),
}
beforeEach(() => {
  upstream.length = logged.length = 0
})

/** A server whose own `env` holds operator credentials, which no caller may use. */
const serve = (options: ServerOptions = {}, env: ServerOptions["env"] = {}) =>
  createServer({
    env: { FORGES_GITHUB_TOKEN: "operator-token", FORGES_PROXY_CURSOR_SECRET: "k", ...env },
    fetch,
    logger,
    authenticate: byKey,
    ...options,
  })

const get = (server: Server, path: string, key?: string) =>
  server.fetch(
    new Request(new URL(path, "http://proxy.test"), {
      headers: key ? { authorization: `Bearer ${key}` } : {},
    }),
  )
const read = (server: Server, key: string, options?: object, verb = "repos.contributors") => {
  const args = encodeURIComponent(JSON.stringify(options ? [repo, options] : [repo]))
  return get(server, `/github/github.com/${verb}?args=${args}`, key)
}

const Failure = v.object({ error: v.object({ name: v.string(), message: v.string() }) })
const Page = v.object({ cursor: v.record(v.string(), v.unknown()) })
const cursorFrom = async (server: Server, key: string) =>
  v.parse(Page, await (await read(server, key)).json()).cursor

describe("authenticate", () => {
  it("serves each caller with their own credentials", async () => {
    const server = serve()
    assert.equal((await read(server, "ana-key")).status, 200)
    assert.equal((await read(server, "ben-key")).status, 200)
    assert.deepEqual(
      upstream.map((header) => header?.split(" ")[1]),
      ["ana-forge-token", "ben-forge-token"],
    )
  })

  it("writes with the caller's credentials", async () => {
    await serve().fetch(
      new Request("http://proxy.test/github/github.com/threads.create", {
        method: "POST",
        headers: { authorization: "Bearer ana-key", "content-type": "application/json" },
        body: JSON.stringify({ args: [repo, { kind: "issue", title: "Bug" }] }),
      }),
    )
    assert.deepEqual(upstream, ["Bearer ana-forge-token"])
  })

  it("answers 401 without a session, never falling back to env credentials", async () => {
    // The access modes of `env` don't apply either.
    for (const env of [{}, { FORGES_PROXY_PUBLIC: "1" }, { FORGES_PROXY_SECRET: "s3cret" }]) {
      const server = serve({}, env)
      for (const key of [undefined, "unknown", "s3cret"]) {
        const args = encodeURIComponent(JSON.stringify([repo]))
        for (const path of [
          `/github/github.com/repos.contributors?args=${args}`,
          "/github/github.com/sources.stream",
          "/_meta",
          "/_status",
        ]) {
          const response = await get(server, path, key)
          assert.equal(response.status, 401, path)
          assert.equal(response.headers.get("www-authenticate"), "Bearer")
        }
      }
    }
    assert.deepEqual(upstream, [])
  })

  it("never lets a CDN cache a caller's responses", async () => {
    const server = serve({}, { FORGES_PROXY_PUBLIC: "1" })
    for (const response of [
      await read(server, "ana-key"),
      await get(server, "/_meta", "ana-key"),
    ]) {
      assert.equal(response.status, 200)
      assert.equal(response.headers.get("cache-control"), "private, no-store")
      assert.equal(response.headers.get("cdn-cache-control"), null)
    }
  })

  it("answers a plain 500 when it throws, and logs the cause", async () => {
    for (const cause of [
      new Error("db at 10.0.0.1 is down"),
      new HTTPError("db at 10.0.0.1 is down", { status: 418 }),
    ]) {
      logged.length = 0
      for (const authenticate of [
        () => {
          throw cause
        },
        () => Promise.reject(cause),
      ]) {
        const response = await read(serve({ authenticate }), "ana-key")
        assert.equal(response.status, 500)
        assert.equal(response.headers.get("access-control-allow-origin"), "*")
        assert.deepEqual(v.parse(Failure, await response.json()).error, {
          name: "ProxyError",
          message: "Internal error",
        })
      }
      const errors = logged.filter((entry) => entry.message === "Unhandled error")
      assert.equal(errors.length, 2)
    }
    assert.deepEqual(upstream, [])
  })
})

describe("allow", () => {
  const stream = fake({ seed: { repos: [{ repo: "acme/widgets" }] } })
  const forges = createForges([stream, github({ fetch })])
  const calls: Call[] = []
  const allowing = (allow: NonNullable<Session["allow"]>) =>
    serve({
      authenticate: () => ({
        caller: "ci",
        forges,
        allow: (call) => {
          calls.push(call)
          return allow(call)
        },
      }),
    })
  /** Calls a verb and `sources.stream`, and closes the stream so that a failing test can end. */
  const both = async (allow: NonNullable<Session["allow"]>) => {
    const server = allowing(allow)
    const responses = [
      await read(server, "any"),
      await get(server, "/fake/fake.test/sources.stream?cursor=7"),
    ]
    const answers = []
    for (const response of responses) {
      const { status } = response
      if (status === 200) await response.body?.cancel()
      const error = status === 200 ? undefined : v.parse(Failure, await response.json()).error
      answers.push([status, error?.message])
    }
    return answers
  }
  beforeEach(() => {
    calls.length = 0
  })

  it("lets verbs and sources.stream through when it answers true", async () => {
    for (const allow of [() => true, async () => true]) {
      assert.deepEqual(await both(allow), [
        [200, undefined],
        [200, undefined],
      ])
    }
    assert.deepEqual(calls.slice(0, 2), [
      {
        forge: "github",
        instance: "github.com",
        verb: "repos.contributors",
        write: false,
        args: [repo],
      },
      {
        forge: "fake",
        instance: "fake.test",
        verb: "sources.stream",
        write: false,
        args: [{ cursor: "7" }],
      },
    ])
  })

  it("answers 403 to verbs and sources.stream when it answers false or a reason", async (t) => {
    const opened = t.mock.method(stream.sources, "stream")
    for (const allow of [() => false, async () => false, () => ""]) {
      assert.deepEqual(await both(allow), [
        [403, "repos.contributors is not allowed for this caller"],
        [403, "sources.stream is not allowed for this caller"],
      ])
    }
    for (const allow of [() => "Ask Ana first", async () => "Ask Ana first"]) {
      assert.deepEqual(await both(allow), [
        [403, "Ask Ana first"],
        [403, "Ask Ana first"],
      ])
    }
    assert.equal(opened.mock.callCount(), 0)
    assert.deepEqual(upstream, [])
  })

  it("answers a plain 500 to verbs and sources.stream when it throws", async (t) => {
    const opened = t.mock.method(stream.sources, "stream")
    for (const cause of [
      new Error("rules db down"),
      new HTTPError("rules db down", { status: 418 }),
    ]) {
      for (const allow of [
        () => {
          throw cause
        },
        () => Promise.reject(cause),
      ]) {
        assert.deepEqual(await both(allow), [
          [500, "Internal error"],
          [500, "Internal error"],
        ])
      }
    }
    assert.equal(opened.mock.callCount(), 0)
    assert.deepEqual(upstream, [])
  })

  it("can allow reads and refuse writes", async () => {
    const server = allowing(({ write }) => !write)
    assert.equal((await read(server, "any")).status, 200)
    const events = await get(server, "/fake/fake.test/sources.stream")
    assert.equal(events.status, 200)
    await events.body?.cancel()
    const widgets = { forge: "fake", instance: "fake.test", owner: "acme", name: "widgets" }
    const response = await server.fetch(
      new Request("http://proxy.test/fake/fake.test/threads.create", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ args: [widgets, { kind: "issue", title: "Bug" }] }),
      }),
    )
    assert.equal(response.status, 403)
    assert.equal(calls.at(-1)?.write, true)
  })
})

describe("a caller leaving during a hook", () => {
  for (const hook of ["authenticate", "allow"]) {
    it(`answers 499 without logging an error during ${hook}`, async () => {
      const controller = new AbortController()
      const leave = async () => {
        controller.abort()
        throw controller.signal.reason
      }
      const server = serve({
        authenticate:
          hook === "authenticate" ? leave : () => ({ ...callers["ana-key"], allow: leave }),
      })
      const response = await server.fetch(
        new Request(
          `http://proxy.test/github/github.com/repos.contributors?args=${encodeURIComponent(JSON.stringify([repo]))}`,
          { signal: controller.signal },
        ),
      )
      assert.equal(response.status, 499)
      assert.deepEqual(
        logged.map((entry) => entry["message"]),
        ["request"],
      )
    })
  }
})

describe("installations", () => {
  const Meta = v.looseObject({ verbs: v.array(v.object({ name: v.string() })) })
  const Doc = v.object({ paths: v.record(v.string(), v.unknown()) })

  it("are not routed, as an app's cover every caller", async () => {
    const server = serve()
    for (const verb of ["installations.list", "installations%2Elist"]) {
      const response = await get(server, `/github/github.com/${verb}`, "ana-key")
      assert.equal(response.status, 501)
      assert.equal(v.parse(Failure, await response.json()).error.name, "UnsupportedOperationError")
    }
    assert.deepEqual(upstream, [])
    const meta = v.parse(Meta, await (await get(server, "/_meta", "ana-key")).json())
    const { paths } = v.parse(Doc, await (await get(server, "/openapi.json")).json())
    const names = [...meta.verbs.map((verb) => verb.name), ...Object.keys(paths)]
    assert.ok(names.includes("repos.get"))
    assert.ok(!names.some((name) => name.includes("installations.")))
  })
})

describe("cursors of authenticated callers", () => {
  it("only work for the caller and verb they were issued to", async () => {
    const server = serve()
    const cursor = await cursorFrom(server, "ana-key")
    assert.equal(cursor.nextUrl, NEXT)
    assert.equal((await read(server, "ana-key", { cursor })).status, 200)
    upstream.length = 0
    assert.equal((await read(server, "ben-key", { cursor })).status, 400)
    assert.equal((await read(server, "ana-key", { cursor }, "repos.labels")).status, 400)
    assert.equal((await read(server, "ana-key", { cursor: { nextUrl: NEXT } })).status, 400)
    assert.deepEqual(upstream, [])
  })

  it("only work with the arguments they were issued for, which allow checked", async () => {
    const server = serve()
    const list = (name: string, options: object) => {
      const args = encodeURIComponent(JSON.stringify([{ ...repo, name }, options]))
      return get(server, `/github/github.com/threads.list?args=${args}`, "ana-key")
    }
    const query = { kind: "issue", state: "open" }
    const { cursor } = v.parse(Page, await (await list("secret", query)).json())
    assert.equal((await list("secret", { ...query, cursor })).status, 200)
    upstream.length = 0
    assert.equal((await list("public", { ...query, cursor })).status, 400)
    assert.equal((await list("secret", { ...query, state: "closed", cursor })).status, 400)
    assert.deepEqual(upstream, [])
  })

  it("work on every server that shares FORGES_PROXY_CURSOR_SECRET", async () => {
    const cursor = await cursorFrom(serve(), "ana-key")
    assert.equal((await read(serve(), "ana-key", { cursor })).status, 200)
    const other = serve({}, { FORGES_PROXY_CURSOR_SECRET: "other" })
    assert.equal((await read(other, "ana-key", { cursor })).status, 400)
  })

  it("only work on the server that issued them without a secret, which it logs", async () => {
    // `env` is the same on both, but might hold nothing secret, so it can't be the key.
    const [one, two] = [1, 2].map(() => serve({}, { FORGES_PROXY_CURSOR_SECRET: "" }))
    assert.equal(logged.length, 2)
    assert.match(String(logged[0]?.message), /FORGES_PROXY_CURSOR_SECRET/)
    const cursor = await cursorFrom(one, "ana-key")
    assert.equal((await read(one, "ana-key", { cursor })).status, 200)
    assert.equal((await read(two, "ana-key", { cursor })).status, 400)
  })
})

describe("what an authenticated server reveals", () => {
  // Both sets name one instance, so they are skipped.
  const env = { FORGES_GITLAB_TOKEN_A: "gitlab-token-a", FORGES_GITLAB_TOKEN_B: "gitlab-token-b" }

  it("omits the operator's skipped providers from /_meta", async () => {
    const response = await get(serve({}, env), "/_meta", "ana-key")
    assert.equal(response.status, 200)
    assert.equal("skipped" in v.parse(v.looseObject({}), await response.json()), false)
  })

  it("lists no forges on pages served without auth", async () => {
    const server = serve({}, { FORGES_GITLAB_TOKEN: "operator-token" })
    for (const path of ["/", "/llms.txt", "/openapi.json"]) {
      const response = await get(server, path)
      assert.equal(response.status, 200)
      assert.equal(response.headers.get("cache-control"), "private, no-store")
      assert.doesNotMatch(await response.text(), /proxy secret|operator-token|gitlab\.com/)
    }
  })

  it("logs the caller of each request, and no tokens", async () => {
    const failing = createForges([
      github({
        auth: { type: "token", token: "ana-forge-token" },
        fetch: async () => Response.json({ message: "Bad credentials" }, { status: 401 }),
      }),
    ])
    const server = serve()
    await read(server, "ana-key")
    await read(serve({ authenticate: () => ({ caller: "cy", forges: failing }) }), "cy-key")
    await read(server, "unknown-key")
    const requests = logged.filter((entry) => entry.message === "request")
    assert.deepEqual(
      requests.map((entry) => entry.caller),
      ["ana", "cy", undefined],
    )
    assert.equal(Object.hasOwn(requests[2], "caller"), false)
    const entries = logged.map((entry) => [entry, String(entry.error)])
    assert.doesNotMatch(JSON.stringify(entries), /-(?:key|token)/)
  })
})

describe("webhooks of an authenticated server", () => {
  it("use the operator's registry and call no authenticate", async () => {
    const operator = fake({ webhookSecret: "whsec" })
    const handled: unknown[] = []
    let asked = 0
    const server = createProxy(createForges([operator]), {
      env: { FORGES_PROXY_CURSOR_SECRET: "k" },
      authenticate: () => {
        asked++
        return undefined
      },
      handleEvents: (events, source) => void handled.push(events.length, source),
    })
    const widgets = { forge: "fake", instance: "fake.test", owner: "acme", name: "widgets" }
    const body = JSON.stringify([
      {
        kind: "comment",
        summary: "Commented",
        occurredAt: "2026-10-18T00:00:00Z",
        source: "webhook",
        payload: {},
        repo: widgets,
      },
    ])
    const deliver = async (secret: string) =>
      server.fetch(
        new Request("http://proxy.test/webhooks/fake/fake.test", {
          method: "POST",
          headers: await signDelivery("fake", body, secret),
          body,
        }),
      )
    const response = await deliver("whsec")
    assert.equal(response.status, 200)
    assert.deepEqual(handled, [1, { forge: "fake", instance: "fake.test" }])
    // Nothing is cached, so there is nothing to purge.
    assert.deepEqual(await response.json(), { purged: [] })
    assert.deepEqual(recorded.purges, [])
    assert.equal((await deliver("wrong")).status, 401)
    assert.equal(asked, 0)
  })
})
