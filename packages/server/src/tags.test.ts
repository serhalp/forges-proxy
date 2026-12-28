import assert from "node:assert/strict"
import { describe, it } from "node:test"
import type { ForgeEvent } from "forges"
import { purgeTags, responseTags } from "./tags.ts"

const repo = { forge: "github", instance: "github.com", owner: "acme", name: "widgets" }

describe("responseTags", () => {
  it("tags every repository in arguments and results by both path and externalId", () => {
    const thread = {
      ref: { ...repo, repo: { ...repo, externalId: "42" }, kind: "issue", number: "1" },
    }
    assert.deepEqual(responseTags("github", "github.com", [repo], { items: [thread] }), [
      "github:github.com",
      "github:github.com/acme/widgets",
      "github:github.com/@42",
    ])
  })

  it("ignores refs inside raw forge payloads", () => {
    const tags = responseTags("github", "github.com", {
      raw: { repo: { ...repo, name: "secret" } },
    })
    assert.deepEqual(tags, ["github:github.com"])
  })

  it("doesn't walk the bytes of binary values", () => {
    // Stands in for the per-byte entries, which would also be found if the array were walked.
    const content = Object.assign(new Uint8Array(1), { marker: repo })
    assert.deepEqual(responseTags("github", "github.com", { content }), ["github:github.com"])
  })

  it("percent-encodes what a header or CDN can't hold", () => {
    const odd = { ...repo, owner: "日本 語", name: "a,b%20\ud800" }
    const tags = responseTags("github", "github.com", odd)
    assert.deepEqual(tags, [
      "github:github.com",
      "github:github.com/%E6%97%A5%E6%9C%AC%20%E8%AA%9E/a%2Cb%2520%EF%BF%BD",
    ])
    assert.doesNotThrow(() => new Headers({ "cache-tag": tags.join(",") }))
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    const event = { kind: "comment", repo: odd, payload: {} } as unknown as ForgeEvent
    assert.deepEqual(purgeTags([event]), tags.slice(1))
  })

  it("falls back to only the instance tag when repository tags exceed MAX_REPO_TAGS", () => {
    const repos = Array.from({ length: 51 }, (_, index) => ({ ...repo, name: `r${index}` }))
    assert.deepEqual(responseTags("github", "github.com", repos), ["github:github.com"])
  })
})

describe("purgeTags", () => {
  it("returns affectedKeys plus both path and externalId tags for each repository", () => {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    const event = {
      kind: "comment",
      repo: { ...repo, externalId: "42" },
      thread: { ...repo, repo: { ...repo, externalId: "42" }, kind: "issue", number: "1" },
      payload: { repository: { ...repo, name: "from-payload" } },
    } as unknown as ForgeEvent
    assert.deepEqual(purgeTags([event]).toSorted(), [
      "github:github.com/@42",
      "github:github.com/acme/widgets",
    ])
  })

  it("includes both old and new repository paths on a repo_renamed event", () => {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    const event = {
      kind: "repo",
      repo: { ...repo, name: "gadgets", externalId: "42" },
      detail: { type: "repo_renamed", from: "acme/widgets", to: "acme/gadgets" },
      payload: {},
    } as unknown as ForgeEvent
    const tags = purgeTags([event])
    assert.ok(tags.includes("github:github.com/acme/gadgets"))
    assert.ok(tags.includes("github:github.com/acme/widgets"))
  })
})
