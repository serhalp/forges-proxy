import assert from "node:assert/strict"
import { beforeEach, describe, it } from "node:test"
import { createForges } from "forges"
import { fake } from "forges/fake"
import { createServer } from "../src/index.ts"
import { createProxy, env } from "./support/proxy.ts"

const requests: Record<string, unknown>[] = []
const app = createProxy(createForges([fake({ seed: { repos: [{ repo: "acme/widgets" }] } })]), {
  logger: { info: (entry) => void requests.push(entry), error: () => {} },
})

describe("request logging", () => {
  env({ FORGES_PROXY_SECRET: "s3cret" })
  beforeEach(() => {
    requests.length = 0
  })

  it("logs each request at info without query parameters", async () => {
    await app.fetch(new Request("http://proxy.test/fake/fake.test/repos.get?args=%5B%5D"))
    assert.equal(requests.length, 1)
    assert.deepEqual(
      { ...requests[0], durationMs: 0 },
      {
        message: "request",
        method: "GET",
        path: "/fake/fake.test/repos.get",
        status: 401,
        durationMs: 0,
      },
    )
  })
})

describe("unhandled errors", () => {
  const errors: Record<string, unknown>[] = []
  const broken = createForges([fake()])
  broken.for = () => {
    throw new Error("boom")
  }
  const brokenApp = createProxy(broken, { logger: { error: (entry) => void errors.push(entry) } })

  it("logs via the configured logger without leaking internal error details", async () => {
    const response = await brokenApp.fetch(
      new Request("http://proxy.test/webhooks/fake/fake.test", { method: "POST", body: "{}" }),
    )
    assert.equal(response.status, 500)
    assert.doesNotMatch(await response.text(), /boom/)
    assert.equal(errors[0]?.message, "Unhandled error")
  })
})

describe("aborted requests", () => {
  const errors: Record<string, unknown>[] = []
  const logger = { error: (entry: Record<string, unknown>) => void errors.push(entry) }
  beforeEach(() => {
    errors.length = 0
  })

  it("answers 499 without logging an error when the caller leaves during the upstream call", async () => {
    const controller = new AbortController()
    const server = createServer({
      env: { FORGES_PROXY_PUBLIC: "1", FORGES_GITHUB_ENABLED: "1" },
      logger,
      fetch: async (_input, init) => {
        controller.abort()
        init?.signal?.throwIfAborted()
        return Response.json({})
      },
    })
    const repo = { forge: "github", instance: "github.com", owner: "o", name: "r" }
    const url = new URL("http://proxy.test/github/github.com/repos.get")
    url.searchParams.set("args", JSON.stringify([repo]))
    const response = await server.fetch(new Request(url, { signal: controller.signal }))
    assert.equal(response.status, 499)
    assert.deepEqual(errors, [])
  })

  it("does not log an error when the caller leaves while sending the body", async () => {
    const controller = new AbortController()
    const server = createProxy(createForges([fake()]), { logger })
    const body = new ReadableStream({
      pull: (stream) => {
        controller.abort()
        stream.error(controller.signal.reason)
      },
    })
    const init = { method: "POST", body, duplex: "half", signal: controller.signal }
    const response = await server.fetch(
      new Request("http://proxy.test/webhooks/fake/fake.test", init),
    )
    assert.equal(response.status, 499)
    assert.deepEqual(errors, [])
  })

  it("still logs a verb failure that follows an abort", async () => {
    const controller = new AbortController()
    const provider = fake()
    provider.repos.get = async () => {
      controller.abort()
      throw new TypeError("boom")
    }
    const server = createProxy(createForges([provider]), {
      env: { FORGES_PROXY_PUBLIC: "1" },
      logger,
    })
    const repo = { forge: "fake", instance: "fake.test", owner: "acme", name: "widgets" }
    const url = new URL("http://proxy.test/fake/fake.test/repos.get")
    url.searchParams.set("args", JSON.stringify([repo]))
    const response = await server.fetch(new Request(url, { signal: controller.signal }))
    assert.equal(response.status, 500)
    assert.equal(errors[0]?.message, "Unexpected error")
  })

  it("still logs an unhandled error that follows an abort", async () => {
    const controller = new AbortController()
    const forges = createForges([fake()])
    forges.for = () => {
      controller.abort()
      throw new Error("boom")
    }
    const server = createProxy(forges, { logger })
    const init = { method: "POST", body: "{}", signal: controller.signal }
    const response = await server.fetch(
      new Request("http://proxy.test/webhooks/fake/fake.test", init),
    )
    assert.equal(response.status, 500)
    assert.equal(errors[0]?.message, "Unhandled error")
  })
})
