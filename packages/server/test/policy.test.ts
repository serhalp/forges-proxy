/** The access policy as explicit tables, so a `forges` bump or refactor cannot change it silently. */
import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { createForges } from "forges"
import { fake } from "forges/fake"
import { accessMode } from "../src/access.ts"
import { cursorKey, signPage, unsignedCursor } from "../src/cursors.ts"
import { createServer } from "../src/index.ts"
import { manifest } from "../src/manifest.ts"

// Reviewed by hand. A new `forges` read verb fails here until someone decides it is safe unauthenticated.
const PUBLIC_VERBS = `checks.get checks.list ci.getJob ci.getRun ci.jobs ci.runs commits.comments
  commits.get commits.getComment commits.list contents.branches contents.compare contents.getFile
  contents.resolveRef contents.tags contents.tree releases.get releases.getByTag
  releases.latest releases.list repos.byOwner repos.contributors repos.contributorStats repos.events repos.get
  repos.issueTypes repos.labels repos.milestones repos.templates search.code search.commits search.repos
  search.threads threads.checks threads.closingIssues threads.closingPullRequests threads.comments
  threads.commits threads.events threads.files threads.get threads.getComment threads.getMany threads.getReview
  threads.list threads.reactions threads.reviews threads.reviewThreads users.events users.get`.split(
  /\s+/,
)

const provider = fake({
  seed: {
    repos: [{ repo: "acme/widgets" }],
    threads: [{ repo: "acme/widgets", kind: "issue", title: "Bug" }],
  },
})
const forges = createForges([provider])
const repo = { forge: "fake", instance: "fake.test", owner: "acme", name: "widgets" }
const issue = { forge: "fake", instance: "fake.test", repo, kind: "issue", number: "1" }
const foreign = { ...repo, forge: "github", instance: "github.com" }

describe("access policy", () => {
  it("routes exactly the reviewed verbs on public instances", async () => {
    const server = createServer({ forges, env: { FORGES_PROXY_PUBLIC: "1" } })
    const routed: string[] = []
    for (const name of Object.keys(manifest.verbs)) {
      // No verb accepts PUT, so a routed verb answers 405 without being called.
      const { status } = await server.fetch(
        new Request(`http://p.test/fake/fake.test/${name}`, { method: "PUT" }),
      )
      assert.ok(status === 405 || status === 501, `${name}: ${status}`)
      if (status === 405) routed.push(name)
    }
    assert.deepEqual(routed.toSorted(), PUBLIC_VERBS.toSorted())
  })

  it("is public only for the documented values of FORGES_PROXY_PUBLIC", () => {
    for (const value of ["1", "true"])
      assert.equal(accessMode({ FORGES_PROXY_PUBLIC: value }), "public")
    for (const value of ["0", "false", "", "no", undefined]) {
      assert.throws(
        () => accessMode({ FORGES_PROXY_PUBLIC: value }),
        { status: 503 },
        String(value),
      )
    }
  })

  it("accepts only the exact secret", async () => {
    const server = createServer({ forges, env: { FORGES_PROXY_SECRET: "s3cret" } })
    const status = async (authorization: string) =>
      (await server.fetch(new Request("http://p.test/_status", { headers: { authorization } })))
        .status
    assert.equal(await status("Bearer s3cret"), 200)
    for (const token of ["s", "s3cre", "s3cret1", "S3CRET", "", " s3cret x"]) {
      assert.equal(await status(`Bearer ${token}`), 401, JSON.stringify(token))
    }
  })

  it("validates writes like reads, including refs nested in arrays", async () => {
    const server = createServer({ forges, env: { FORGES_PROXY_SECRET: "s" } })
    const call = (verb: string, args: unknown[]) =>
      server.fetch(
        new Request(`http://p.test/fake/fake.test/${verb}`, {
          method: "POST",
          headers: { authorization: "Bearer s", "content-type": "application/json" },
          body: JSON.stringify({ args }),
        }),
      )
    assert.equal(
      (await call("threads.createComment", [{ ...issue, repo: foreign }, "hi"])).status,
      400,
    )
    assert.equal((await call("threads.createComment", [issue, 3])).status, 400)
    const args = encodeURIComponent(
      JSON.stringify([[issue, { ...issue, ...foreign, repo: foreign }]]),
    )
    const many = await server.fetch(
      new Request(`http://p.test/fake/fake.test/threads.getMany?args=${args}`, {
        headers: { authorization: "Bearer s" },
      }),
    )
    assert.equal(many.status, 400)
  })

  it("binds a signed cursor to its forge and instance, whatever the env order", async () => {
    const [a, b] = await Promise.all([
      cursorKey({ FORGES_A: "1", FORGES_B: "2" }),
      cursorKey({ FORGES_B: "2", FORGES_A: "1", FORGES_PROXY_PUBLIC: "1" }),
    ])
    const page: any = await signPage(
      { items: [], cursor: { nextUrl: "https://x.test/2" } },
      a,
      "github:github.com",
    )
    const { cursor } = page
    const verb = manifest.verbs["repos.contributors"]
    assert.equal(await unsignedCursor(verb, [repo, { cursor }], b, "github:github.com"), undefined)
    assert.ok(await unsignedCursor(verb, [repo, { cursor }], b, "github:ghe.test"))
    assert.ok(await unsignedCursor(verb, [repo, { cursor }], b, "gitea:github.com"))
  })

  it("tags a public read with the repositories of both its arguments and its result", async () => {
    const server = createServer({ forges, env: { FORGES_PROXY_PUBLIC: "1" } })
    const tags = async (verb: string, args: unknown[]) =>
      (
        await server.fetch(
          new Request(
            `http://p.test/fake/fake.test/${verb}?args=${encodeURIComponent(JSON.stringify(args))}`,
          ),
        )
      ).headers
        .get("cache-tag")
        ?.split(",")
    assert.ok(
      (await tags("releases.latest", [repo]))?.includes("fake:fake.test/acme/widgets"),
      "arguments (204 result)",
    )
    assert.ok(
      (await tags("search.threads", [{ text: "Bug" }]))?.includes("fake:fake.test/acme/widgets"),
      "result",
    )
  })
})
