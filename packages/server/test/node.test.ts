import assert from "node:assert/strict"
import type { LookupAddress } from "node:dns"
import dns from "node:dns"
import type { IncomingMessage, RequestListener } from "node:http"
import { createServer as createHttpServer } from "node:http"
import { syncBuiltinESMExports } from "node:module"
import type { LookupFunction, TcpNetConnectOpts } from "node:net"
import net from "node:net"
import { after, before, beforeEach, describe, it } from "node:test"
import { gzipSync } from "node:zlib"
import type { FetchLike } from "forges"
import { createServer } from "../src/index.ts"

const PUBLIC = "93.184.215.14"

/** Fake DNS. A hostname with several answers moves on to the next one at each lookup, as in DNS rebinding. */
const answers: Record<string, string[][]> = {}
/** Every hostname looked up, and every address a socket went to after a guarded lookup. */
const lookups: string[] = []
const dialed: string[] = []

const real = { lookup: dns.lookup, connect: net.connect }
type AllCallback = (error: Error | null, addresses: LookupAddress[]) => void
Object.assign(dns, {
  lookup: (hostname: string, options: dns.LookupAllOptions, callback: AllCallback) => {
    // `server.listen()` looks up the address it binds to.
    if (net.isIP(hostname)) return real.lookup(hostname, options, callback)
    lookups.push(hostname)
    const queue = answers[hostname]
    if (!queue) return callback(new Error(`ENOTFOUND ${hostname}`), [])
    const addresses = (queue.length > 1 ? queue.shift() : queue[0]) ?? []
    callback(
      null,
      addresses.map((address) => ({ address, family: address.includes(":") ? 6 : 4 })),
    )
  },
})
// Fake internet: a socket that a guarded lookup sends to a public address lands on the local server.
Object.assign(net, {
  connect: (options: TcpNetConnectOpts) => {
    const guarded = options.lookup
    if (!guarded) return real.connect(options)
    const lookup: LookupFunction = (hostname, lookupOptions, callback) =>
      guarded(hostname, { ...lookupOptions, all: true }, (error, addresses) => {
        if (error) return callback(error, [])
        assert.ok(Array.isArray(addresses))
        dialed.push(...addresses.map(({ address }) => address))
        callback(null, [{ address: "127.0.0.1", family: 4 }])
      })
    return real.connect({ ...options, lookup, autoSelectFamily: true })
  },
})
syncBuiltinESMExports()
// Imported only now, so that it picks up the fake DNS.
const { BlockedAddressError, createGuardedFetch, guardedFetch } = await import("../src/node.ts")

const requests: IncomingMessage[] = []
let respond: RequestListener
const upstream = createHttpServer((request, response) => {
  requests.push(request)
  // One connection per request, so each one is checked.
  response.setHeader("connection", "close")
  respond(request, response)
})
let port: number

before(async () => {
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve))
  const address = upstream.address()
  assert.ok(address && typeof address === "object")
  port = address.port
})
after(() => {
  upstream.closeAllConnections()
  upstream.close()
  Object.assign(dns, { lookup: real.lookup })
  Object.assign(net, { connect: real.connect })
  syncBuiltinESMExports()
})
beforeEach(() => {
  requests.length = lookups.length = dialed.length = 0
  for (const hostname of Object.keys(answers)) delete answers[hostname]
  respond = (_request, response) => response.end("ok")
})

async function assertBlocked(url: string, fetch: FetchLike = guardedFetch): Promise<void> {
  const reached = requests.length
  await assert.rejects(fetch(url), (error: Error) => {
    assert.ok(error.cause instanceof BlockedAddressError, url)
    return true
  })
  assert.equal(requests.length, reached, `${url} was reached`)
}

describe("guardedFetch", () => {
  it("fetches from public addresses", async () => {
    answers["forge.test"] = [[PUBLIC, "2606:4700::1"]]
    assert.equal(await (await guardedFetch(`http://forge.test:${port}/`)).text(), "ok")
    assert.deepEqual(dialed, [PUBLIC, "2606:4700::1"])
  })

  it("rejects protocols other than http and https", async () => {
    for (const url of ["file:///etc/passwd", "ftp://a.test/", "data:,a", "blob:https://a.test/b"]) {
      await assert.rejects(guardedFetch(url), /Only http: and https: URLs/)
    }
  })

  it("rejects private addresses, however they are written", async () => {
    for (const host of [
      "127.0.0.1",
      "127.0.0.1.",
      "127.1",
      "2130706433",
      "0x7f000001",
      "0x7f.0.0.1",
      "0177.0.0.1",
      "0",
      "%31%32%37.0.0.1",
      "127。0。0。1",
      "[::1]",
      "[::ffff:127.0.0.1]",
      "[::ffff:7f00:1]",
      "[0:0:0:0:0:ffff:127.0.0.1]",
      "[64:ff9b::7f00:1]",
    ]) {
      await assertBlocked(`http://${host}:${port}/`)
    }
    // These never reach the lookup, so they show that the check on literals is what stops them.
    assert.deepEqual(lookups, [])
  })

  it("rejects hostnames that resolve to any private address", async () => {
    answers["internal.test"] = [["127.0.0.1"]]
    answers["mixed.test"] = [[PUBLIC, "127.0.0.1"]]
    answers["mapped.test"] = [["::ffff:127.0.0.1"]]
    answers["empty.test"] = [[]]
    for (const host of Object.keys(answers)) await assertBlocked(`http://${host}:${port}/`)
    assert.deepEqual(dialed, [])
  })

  it("dials the addresses it checked, so DNS can't be rebound in between", async () => {
    answers["rebind.test"] = [[PUBLIC], ["127.0.0.1"]]
    await (await guardedFetch(`http://rebind.test:${port}/`)).text()
    assert.deepEqual(lookups, ["rebind.test"])
    assert.deepEqual(dialed, [PUBLIC])
    await assertBlocked(`http://rebind.test:${port}/`)
  })

  it("checks every redirect", async () => {
    answers["forge.test"] = [[PUBLIC]]
    answers["cdn.test"] = [[PUBLIC]]
    answers["internal.test"] = [["127.0.0.1"]]
    const redirectTo = (location: string) => {
      respond = (request, response) =>
        request.url === "/start"
          ? response.writeHead(302, { location }).end()
          : response.end("redirected")
    }
    for (const host of ["127.0.0.1", "[::ffff:127.0.0.1]", "internal.test"]) {
      requests.length = 0
      redirectTo(`http://${host}:${port}/`)
      await assert.rejects(guardedFetch(`http://forge.test:${port}/start`, { redirect: "follow" }))
      assert.deepEqual(
        requests.map(({ headers }) => headers.host),
        [`forge.test:${port}`],
      )
    }
    redirectTo("file:///etc/passwd")
    await assert.rejects(guardedFetch(`http://forge.test:${port}/start`))
    redirectTo(`http://cdn.test:${port}/`)
    const response = await guardedFetch(`http://forge.test:${port}/start`)
    assert.equal(await response.text(), "redirected")
  })

  it("doesn't let a trusted origin redirect to other private addresses", async () => {
    answers["ghes.test"] = [["127.0.0.1"]]
    const fetch = createGuardedFetch({ trustedOrigins: [`http://ghes.test:${port}`] })
    respond = (_request, response) =>
      response.writeHead(302, { location: `http://127.0.0.1:${port}/` }).end()
    await assert.rejects(fetch(`http://ghes.test:${port}/`))
    assert.equal(requests.length, 1)
  })

  it("trusts exact origins only", async () => {
    answers["ghes.test"] = [["127.0.0.1"]]
    answers["sub.ghes.test"] = [["127.0.0.1"]]
    const fetch = createGuardedFetch({
      trustedOrigins: [`http://ghes.test:${port}/api/v3`, `http://[::1]:${port}`],
    })
    assert.equal(await (await fetch(`http://ghes.test:${port}/api/v3/user`)).text(), "ok")
    // Nothing listens there, but it's allowed to try.
    await assert.rejects(fetch(`http://[::1]:${port}/`), (error: Error) => {
      assert.ok(!(error.cause instanceof BlockedAddressError))
      return true
    })
    await assertBlocked(`https://ghes.test:${port}/`, fetch)
    await assertBlocked(`http://ghes.test/`, fetch)
    await assertBlocked(`http://sub.ghes.test:${port}/`, fetch)
    await assertBlocked(`http://127.0.0.1:${port}/`, fetch)
    for (const origin of ["ghes.test", "ssh://ghes.test"]) {
      assert.throws(() => createGuardedFetch({ trustedOrigins: [origin] }), TypeError)
    }
  })

  it("sends requests and returns responses like `fetch`", async () => {
    answers["forge.test"] = [[PUBLIC]]
    let body = ""
    respond = (request, response) => {
      request.on("data", (chunk) => (body += chunk))
      request.on("end", () => {
        response.writeHead(200, { "content-encoding": "gzip", "content-type": "application/json" })
        response.end(gzipSync('{"ok":true}'))
      })
    }
    const url = `http://forge.test:${port}/`
    const headers = new Headers({ authorization: "Bearer a" })
    const response = await guardedFetch(url, { method: "POST", headers, body: "sent" })
    assert.ok(response.body instanceof ReadableStream)
    assert.deepEqual(await response.json(), { ok: true })
    assert.equal(body, "sent")
    assert.equal(requests[0]?.headers.authorization, "Bearer a")
    assert.equal(requests[0]?.headers["user-agent"], "forges-proxy")

    respond = () => {}
    // `forges` recognizes timeouts by this name.
    await assert.rejects(guardedFetch(url, { signal: AbortSignal.timeout(50) }), {
      name: "TimeoutError",
    })
  })

  // `undici`'s `fetch` turns a `FormData` it didn't create into the text "[object FormData]".
  it("sends the global `FormData`", async () => {
    answers["forge.test"] = [[PUBLIC]]
    const chunks: Buffer[] = []
    respond = (request, response) => {
      request.on("data", (chunk: Buffer) => chunks.push(chunk))
      request.on("end", () => response.end())
    }
    const file = Uint8Array.of(0, 255, 13, 10)
    const body = new FormData()
    body.set("message", "héllo")
    body.set("/src/a.bin", new Blob([file]), "a.bin")
    await guardedFetch(`http://forge.test:${port}/`, { method: "POST", body })

    const { "content-type": type = "", "content-length": length } = requests[0]?.headers ?? {}
    const sent = Buffer.concat(chunks)
    assert.equal(length, String(sent.length))
    const received = await new Response(sent, { headers: { "content-type": type } }).formData()
    assert.equal(received.get("message"), "héllo")
    const receivedFile = received.get("/src/a.bin")
    assert.ok(receivedFile instanceof File)
    assert.equal(receivedFile.name, "a.bin")
    assert.deepEqual(new Uint8Array(await receivedFile.arrayBuffer()), file)
  })

  it("stops a public proxy from reaching a private host named by its caller", async () => {
    // A `did:web` login makes the Tangled provider fetch the DID document from that host.
    answers["evil.test"] = [["127.0.0.1"]]
    const { fetch } = createServer({
      env: { FORGES_PROXY_PUBLIC: "1", FORGES_TANGLED_ENABLED: "1" },
      fetch: guardedFetch,
    })
    const args = encodeURIComponent(JSON.stringify(["did:web:evil.test"]))
    const path = `/tangled/tangled.org/users.get?args=${args}`
    await fetch(new Request(`https://proxy.test${path}`))
    assert.ok(lookups.includes("evil.test"))
    assert.deepEqual(dialed, [])
    assert.equal(requests.length, 0)
  })
})
