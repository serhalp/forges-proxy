/** The whole path over real sockets with the default `fetch`: client -> proxy -> forge API. */
import assert from "node:assert/strict"
import type { IncomingMessage } from "node:http"
import { createServer as createHttpServer } from "node:http"
import { after, before, beforeEach, describe, it } from "node:test"
import { createForges } from "forges"
import { fake } from "forges/fake"
import { serve } from "srvx/node"
import { createServer } from "../../server/src/index.ts"
import { proxyProvider } from "../src/remote.ts"

const seen: Array<{
  method?: string
  url?: string
  headers: IncomingMessage["headers"]
  body: string
}> = []
let aborted = 0
const forge = createHttpServer(async (request, response) => {
  let body = ""
  for await (const chunk of request) body += chunk
  seen.push({ method: request.method, url: request.url, headers: request.headers, body })
  if (request.url?.includes("/slow")) {
    response.on("close", () => {
      if (!response.writableEnded) aborted++
    })
    return
  }
  response.setHeader("content-type", "application/json")
  response.end(JSON.stringify({ id: 1, name: "bug", color: "f00", description: "" }))
})
const until = async (done: () => boolean, ms = 2000) => {
  const end = Date.now() + ms
  while (!done() && Date.now() < end) await new Promise((resolve) => setTimeout(resolve, 10))
  assert.ok(done(), "timed out waiting")
}

describe("over real HTTP with the default fetch", () => {
  let proxy: ReturnType<typeof serve>
  let github: ReturnType<typeof proxyProvider>
  let instance: string
  before(async () => {
    await new Promise<void>((resolve) => forge.listen(0, "127.0.0.1", resolve))
    const address = forge.address()
    assert.ok(address && typeof address === "object")
    instance = `127.0.0.1:${address.port}`
    const { fetch } = createServer({
      env: {
        FORGES_PROXY_SECRET: "s3cret",
        FORGES_GITHUB_TOKEN: "forge-token",
        FORGES_GITHUB_BASE_URL: `http://${instance}/api/v3`,
        FORGES_GITHUB_INSTANCE: instance,
      },
    })
    proxy = serve({ port: 0, hostname: "127.0.0.1", silent: true, fetch })
    await proxy.ready()
    github = proxyProvider({ url: proxy.url!, secret: "s3cret", forge: "github", instance })
  })
  beforeEach(() => {
    seen.length = 0
  })
  after(async () => {
    forge.closeAllConnections()
    forge.close()
    await proxy.close(true)
  })
  const repo = (name = "widgets") => ({ forge: "github", instance, owner: "acme", name })

  it("sends the forge the path, method, body, and the forge's token, never the proxy's secret", async () => {
    await github.repos.createLabel(repo(), { name: "bug", colour: "ff0000" })
    const [request] = seen
    assert.equal(request.method, "POST")
    assert.equal(request.url, "/api/v3/repos/acme/widgets/labels")
    assert.equal(JSON.parse(request.body).name, "bug")
    assert.match(request.headers.authorization ?? "", /^(Bearer|token) forge-token$/)
    assert.doesNotMatch(JSON.stringify(request), /s3cret/)
  })

  it("cancels the forge request when the caller aborts", async () => {
    const controller = new AbortController()
    const read = github.repos.get(repo("slow"), { signal: controller.signal })
    read.catch(() => {})
    await until(() => seen.length > 0)
    controller.abort()
    await assert.rejects(read, { name: "AbortError" })
    await until(() => aborted > 0)
  })

  it("aborts the provider's stream when a reader disconnects", { timeout: 10_000 }, async (t) => {
    const provider = fake({ seed: { repos: [{ repo: "acme/widgets" }] } })
    const original = provider.sources.stream
    let upstream: AbortSignal | undefined
    provider.sources.stream = (options) => ((upstream = options?.signal), original(options))
    const { fetch } = createServer({
      forges: createForges([provider]),
      env: { FORGES_PROXY_PUBLIC: "1" },
    })
    const streaming = serve({ port: 0, hostname: "127.0.0.1", silent: true, fetch })
    const controller = new AbortController()
    // An open server or stream would keep the process alive after a failure.
    t.after(async () => {
      controller.abort()
      await streaming.close(true)
    })
    await streaming.ready()
    const remote = proxyProvider({ url: streaming.url!, forge: "fake", instance: "fake.test" })
    const stream = remote.sources.stream({ signal: controller.signal })
    const items = stream[Symbol.asyncIterator]()
    const next = items.next()
    await until(() => !!upstream)
    await provider.threads.create(
      { forge: "fake", instance: "fake.test", owner: "acme", name: "widgets" },
      { kind: "issue", title: "Hi" },
    )
    await next
    controller.abort()
    await until(() => upstream!.aborted)
  })
})
