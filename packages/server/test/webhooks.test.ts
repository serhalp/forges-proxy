import assert from "node:assert/strict"
import http from "node:http"
import { beforeEach, describe, it } from "node:test"
import { createForges } from "forges"
import { fake } from "forges/fake"
import { signDelivery } from "forges/testing"
import { serve } from "srvx"
import { createServer } from "../src/index.ts"
import { createProxy, env, recorded } from "./support/proxy.ts"
import * as v from "valibot"

const factory = fake({
  webhookSecret: "whsec",
  seed: {
    repos: [{ repo: "acme/widgets", description: "Widgets" }],
    threads: [{ repo: "acme/widgets", kind: "issue", title: "Bug" }],
  },
})
const app = createProxy(createForges([factory]))

const repo = { forge: "fake", instance: "fake.test", owner: "acme", name: "widgets" }
const event = {
  kind: "comment",
  summary: "Commented",
  occurredAt: "2026-10-18T00:00:00Z",
  source: "webhook",
  payload: {},
  repo: { ...repo, externalId: "42" },
  thread: { ...repo, repo: { ...repo, externalId: "42" }, kind: "issue", number: "1" },
}

async function deliver(
  body: string,
  headers: Record<string, string>,
  path = "/webhooks/fake/fake.test",
) {
  return app.fetch(
    new Request(new URL(path, "http://proxy.test"), { method: "POST", headers, body }),
  )
}

describe("webhooks", () => {
  it("purges both externalId and path tags for affected repositories", async () => {
    const body = JSON.stringify([event])
    const response = await deliver(body, await signDelivery("fake", body, "whsec"))
    assert.equal(response.status, 200)
    assert.deepEqual(recorded.purges, [["fake:fake.test/@42", "fake:fake.test/acme/widgets"]])
  })

  it("rejects deliveries with an invalid signature with 401 without purging", async () => {
    const body = JSON.stringify([event])
    const response = await deliver(body, await signDelivery("fake", body, "wrong"))
    assert.equal(response.status, 401)
    assert.equal(
      v.parse(v.object({ error: v.object({ name: v.string() }) }), await response.json()).error
        .name,
      "WebhookVerificationError",
    )
    assert.deepEqual(recorded.purges, [])
  })

  it("returns 404 for unconfigured providers", async () => {
    const body = JSON.stringify([event])
    const headers = await signDelivery("fake", body, "whsec")
    assert.equal((await deliver(body, headers, "/webhooks/github/github.com")).status, 404)
  })

  describe("on a private instance", () => {
    env({ FORGES_PROXY_SECRET: "s3cret" })

    it("accepts signed webhook deliveries without requiring FORGES_PROXY_SECRET", async () => {
      const body = JSON.stringify([event])
      assert.equal((await deliver(body, await signDelivery("fake", body, "whsec"))).status, 200)
    })

    it("does not purge, as nothing is cached", async () => {
      const body = JSON.stringify([event])
      const response = await deliver(body, await signDelivery("fake", body, "whsec"))
      assert.deepEqual(await response.json(), { purged: [] })
      assert.deepEqual(recorded.purges, [])
    })
  })
})

describe("webhook body limits", () => {
  const small = createProxy(createForges([factory]), { maxWebhookBytes: 1000 })
  // `duplex` is required for stream bodies, but missing from TypeScript's `RequestInit`.
  const init = { method: "POST", duplex: "half" }
  const post = (body: RequestInit["body"], headers?: HeadersInit) =>
    small.fetch(
      new Request("http://proxy.test/webhooks/fake/fake.test", { ...init, body, headers }),
    )

  it("rejects a declared oversized body with 413 without reading it", async () => {
    let pulled = 0
    const pull = (stream: ReadableStreamDefaultController) => {
      pulled++
      stream.close()
    }
    const body = new ReadableStream({ pull }, { highWaterMark: 0 })
    const response = await post(body, { "content-length": "1001" })
    assert.equal(response.status, 413)
    assert.equal(pulled, 0)
  })

  it("stops reading an undeclared oversized body with 413", async () => {
    let sent = 0
    const pull = (stream: ReadableStreamDefaultController) => {
      sent += 400
      stream.enqueue(new Uint8Array(400))
      if (sent >= 10_000) stream.close()
    }
    const response = await post(new ReadableStream({ pull }, { highWaterMark: 0 }))
    assert.equal(response.status, 413)
    assert.ok(sent <= 2000, `read ${sent} bytes`)
  })

  it("answers 413 to an undeclared oversized body over a socket", async (t) => {
    const listening = serve({ fetch: small.fetch, port: 0, hostname: "127.0.0.1", silent: true })
    t.after(() => listening.close(true))
    await listening.ready()
    const status = await new Promise((resolve, reject) => {
      const url = new URL("webhooks/fake/fake.test", listening.url)
      const sending = http.request(url, { method: "POST" }, (response) => {
        response.resume()
        resolve(response.statusCode)
      })
      sending.on("error", reject)
      // Sent without a content-length, in chunks.
      sending.write(Buffer.alloc(2000))
      sending.end(Buffer.alloc(2000))
    })
    assert.equal(status, 413)
  })

  it("accepts deliveries of exactly the limit", async () => {
    const body = JSON.stringify([event]).padEnd(1000)
    assert.equal(body.length, 1000)
    assert.equal((await post(body, await signDelivery("fake", body, "whsec"))).status, 200)
  })

  it("defaults to 25 MB", async () => {
    const headers = { "content-length": String(25 * 1024 * 1024 + 1) }
    const url = "http://proxy.test/webhooks/fake/fake.test"
    const response = await app.fetch(new Request(url, { method: "POST", body: "{}", headers }))
    assert.equal(response.status, 413)
  })

  it("refuses to start with an invalid limit", () => {
    for (const maxWebhookBytes of [Number.NaN, -1]) {
      assert.throws(() => createServer({ maxWebhookBytes }), RangeError)
    }
  })

  it("rejects deliveries to a forge without webhooks with 501 without reading them", async () => {
    const server = createServer({ env: { FORGES_PUSHIN_ENABLED: "1" } })
    let pulled = 0
    const pull = (stream: ReadableStreamDefaultController) => {
      pulled++
      stream.close()
    }
    const body = new ReadableStream({ pull }, { highWaterMark: 0 })
    const request = new Request("http://proxy.test/webhooks/pushin/pushin.eu", { ...init, body })
    assert.equal((await server.fetch(request)).status, 501)
    assert.equal(pulled, 0)
  })
})

describe("handleEvents", () => {
  const calls: { events: unknown[]; source: unknown; purgedBefore: number }[] = []
  const logged: Record<string, unknown>[] = []
  let fail = false
  const handling = createProxy(createForges([factory]), {
    logger: { error: (entry) => void logged.push(entry) },
    handleEvents: (events, source) => {
      calls.push({ events, source, purgedBefore: recorded.purges.length })
      if (fail) throw new Error("queue down")
    },
  })
  beforeEach(() => {
    calls.length = 0
    logged.length = 0
    fail = false
  })

  async function deliverTo(body: string, headers: Record<string, string>) {
    return handling.fetch(
      new Request("http://proxy.test/webhooks/fake/fake.test", { method: "POST", headers, body }),
    )
  }

  it("invokes handleEvents with parsed events and source after purging cache tags", async () => {
    const body = JSON.stringify([event])
    const response = await deliverTo(body, await signDelivery("fake", body, "whsec"))
    assert.equal(response.status, 200)
    assert.equal(calls.length, 1)
    assert.deepEqual(calls[0].source, { forge: "fake", instance: "fake.test" })
    assert.equal(calls[0].events.length, 1)
    assert.equal(calls[0].purgedBefore, 1)
  })

  it("logs and returns 500 without leaking the error message when handleEvents throws", async () => {
    fail = true
    const body = JSON.stringify([event])
    const response = await deliverTo(body, await signDelivery("fake", body, "whsec"))
    assert.equal(response.status, 500)
    assert.equal(recorded.purges.length, 1)
    assert.equal(logged[0]?.message, "handleEvents failed")
    assert.doesNotMatch(await response.text(), /queue down/)
  })

  it("still invokes handleEvents when purging fails, and says so", async () => {
    let handled = 0
    const server = createProxy(createForges([factory]), {
      logger: { error: (entry) => void logged.push(entry) },
      purge: () => Promise.reject(new Error("429 from the CDN")),
      handleEvents: () => {
        handled++
        if (fail) throw new Error("queue down")
      },
    })
    const body = JSON.stringify([event])
    const headers = await signDelivery("fake", body, "whsec")
    const url = "http://proxy.test/webhooks/fake/fake.test"
    const response = await server.fetch(new Request(url, { method: "POST", headers, body }))
    assert.equal(response.status, 200)
    assert.deepEqual(await response.json(), { purged: [], purgeFailed: true })
    assert.equal(handled, 1)
    assert.equal(logged[0]?.message, "purge failed")
    fail = true
    const failed = await server.fetch(new Request(url, { method: "POST", headers, body }))
    assert.equal(failed.status, 500)
    assert.equal(handled, 2)
  })

  it("does not invoke handleEvents when signature verification fails", async () => {
    const body = JSON.stringify([event])
    await deliverTo(body, await signDelivery("fake", body, "wrong"))
    assert.equal(calls.length, 0)
  })
})

describe("cache tags", () => {
  env({ FORGES_PROXY_PUBLIC: "1" })

  it("tags public read responses with the instance and referenced repositories", async () => {
    const url = new URL("/fake/fake.test/repos.get", "http://proxy.test")
    url.searchParams.set("args", JSON.stringify([repo]))
    const response = await app.fetch(new Request(url))
    const tags = response.headers.get("cache-tag")!.split(",")
    assert.ok(tags.includes("fake:fake.test"))
    assert.ok(tags.includes("fake:fake.test/acme/widgets"))
  })
})
