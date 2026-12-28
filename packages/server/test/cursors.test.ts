import assert from "node:assert/strict"
import { describe, it } from "node:test"
import type { Env } from "../src/context.ts"
import { createServer } from "../src/index.ts"
import * as v from "valibot"

const repo = { forge: "github", instance: "github.com", owner: "o", name: "r" }
const NEXT = "https://api.github.com/repositories/1/contributors?page=2"

/** Creates a proxy backed by a stubbed GitHub `fetch` that returns a single contributor and a `Link` next-page header. */
function proxy(env: Env, headers: HeadersInit = {}) {
  const fetched: string[] = []
  const server = createServer({
    env,
    fetch: async (input, init) => {
      const request = new Request(input, init)
      fetched.push(request.url)
      return Response.json([{ login: "a", id: 1, contributions: 1 }], {
        headers: { link: `<${NEXT}>; rel="next"` },
      })
    },
  })
  const contributors = (options?: object, source = repo) =>
    server.fetch(
      new Request(
        `http://proxy.test/${source.forge}/${source.instance}/repos.contributors?args=${encodeURIComponent(
          JSON.stringify(options ? [source, options] : [source]),
        )}`,
        { headers },
      ),
    )
  return { fetched, contributors }
}

const evil = "https://evil.test/latest/meta-data"

const Page = v.object({ cursor: v.record(v.string(), v.unknown()) })

describe("cursors", () => {
  describe("on a public instance with an authenticated provider", () => {
    const env = { FORGES_PROXY_PUBLIC: "1", FORGES_GITHUB_TOKEN: "t" }

    it("signs cursor.nextUrl and accepts the signed cursor on the next request", async () => {
      const { fetched, contributors } = proxy(env)
      const { cursor } = v.parse(Page, await (await contributors()).json())
      assert.equal(cursor.nextUrl, NEXT)
      assert.equal(typeof cursor.signature, "string")
      assert.equal((await contributors({ cursor })).status, 200)
      assert.equal(fetched.at(-1), NEXT)
    })

    it("rejects unsigned or tampered nextUrl values", async () => {
      const { fetched, contributors } = proxy(env)
      const { cursor } = v.parse(Page, await (await contributors()).json())
      for (const forged of [
        { nextUrl: "https://api.github.com/repos/o/r/collaborators" },
        { ...cursor, nextUrl: "https://api.github.com/user/repos" },
        { ...cursor, signature: "nope" },
      ]) {
        assert.equal((await contributors({ cursor: forged })).status, 400)
      }
      assert.equal(fetched.length, 1)
    })

    it("rejects cursors signed with different credentials", async () => {
      const { cursor } = v.parse(Page, await (await proxy(env).contributors()).json())
      const other = proxy({ ...env, FORGES_GITHUB_TOKEN: "other" })
      assert.equal((await other.contributors({ cursor })).status, 400)
    })

    it("rejects cursors signed for another provider", async () => {
      const { fetched, contributors } = proxy({ ...env, FORGES_GITLAB_TOKEN: "t" })
      const { cursor } = v.parse(Page, await (await contributors()).json())
      const gitlab = { ...repo, forge: "gitlab", instance: "gitlab.com" }
      const response = await contributors({ cursor }, gitlab)
      assert.equal(response.status, 400)
      assert.match(await response.text(), /nextUrl/)
      assert.equal(fetched.length, 1)
    })

    it("signs with FORGES_PROXY_CURSOR_SECRET instead of the credentials when set", async () => {
      const shared = { ...env, FORGES_PROXY_CURSOR_SECRET: "k" }
      const { cursor } = v.parse(Page, await (await proxy(shared).contributors()).json())
      const rotated = proxy({ ...shared, FORGES_GITHUB_TOKEN: "other" })
      assert.equal((await rotated.contributors({ cursor })).status, 200)
      assert.equal((await proxy(env).contributors({ cursor })).status, 400)
    })
  })

  describe("with a nextUrl outside the forge's API", () => {
    const modes: Array<[Env, HeadersInit?]> = [
      [{ FORGES_PROXY_PUBLIC: "1" }],
      [{ FORGES_PROXY_SECRET: "s" }, { authorization: "Bearer s" }],
    ]
    for (const [mode, headers] of modes) {
      for (const credential of [{ FORGES_GITEE_ENABLED: "1" }, { FORGES_GITEE_TOKEN: "t" }]) {
        const label = Object.keys({ ...mode, ...credential }).join(" and ")
        it(`returns 400 without fetching it, given ${label}`, async () => {
          const fetched: string[] = []
          const server = createServer({
            env: { ...mode, ...credential },
            fetch: async (input) => {
              fetched.push(new Request(input).url)
              return Response.json([])
            },
          })
          const gitee = { ...repo, forge: "gitee", instance: "gitee.com" }
          for (const nextUrl of [
            evil,
            // `forges` resolves this to the same host as the first.
            `/${evil}`,
            "http://gitee.com/api/v5/repos",
            // Gitee's website shares the API's origin.
            "https://gitee.com/attacker/repo/raw/master/evil.json",
            "https://gitee.com/api/v5/../../attacker/repo/raw/master/evil.json",
            "https://gitee.com/api/v5/..%2f..%2Fattacker/repo/raw/master/evil.json",
            "https://gitee.com/api/v5/repos%2f%2e%2e/%2f..",
            "https://gitee.com/api/v5/a b",
            "https://gitee.com/api/v50/repos",
            "https://u:p@gitee.com/api/v5/repos",
            "blob:https://gitee.com/api/v5/repos",
          ]) {
            const args = JSON.stringify([gitee, { cursor: { nextUrl } }])
            const url = `http://proxy.test/gitee/gitee.com/threads.list?args=${encodeURIComponent(args)}`
            const response = await server.fetch(new Request(url, { headers }))
            assert.equal(response.status, 400, nextUrl)
            assert.match(await response.text(), /must be under https:\/\/gitee\.com\/api\/v5/)
          }
          assert.deepEqual(fetched, [])
        })
      }
    }
  })

  it("accepts a nextUrl under a base URL that has a path", async () => {
    const fetched: string[] = []
    const server = createServer({
      env: { FORGES_PROXY_PUBLIC: "1", FORGES_GITEE_ENABLED: "1" },
      fetch: async (input) => {
        fetched.push(new Request(input).url)
        return Response.json([])
      },
    })
    const gitee = { ...repo, forge: "gitee", instance: "gitee.com" }
    const nextUrl = "https://gitee.com/api/v5/repos/o%2Fr../issues?path=..%2Fa&page=2"
    const args = JSON.stringify([gitee, { cursor: { nextUrl } }])
    const url = `http://proxy.test/gitee/gitee.com/threads.list?args=${encodeURIComponent(args)}`
    assert.equal((await server.fetch(new Request(url))).status, 200)
    assert.ok(fetched.includes(nextUrl))
  })

  it("does not sign cursors on private instances or anonymous providers", async () => {
    for (const { contributors } of [
      proxy({ FORGES_PROXY_SECRET: "s", FORGES_GITHUB_TOKEN: "t" }, { authorization: "Bearer s" }),
      proxy({ FORGES_PROXY_PUBLIC: "1", FORGES_GITHUB_ENABLED: "1" }),
    ]) {
      const { cursor } = v.parse(Page, await (await contributors()).json())
      assert.equal(cursor.signature, undefined)
      assert.equal((await contributors({ cursor: { nextUrl: NEXT } })).status, 200)
    }
  })
})
