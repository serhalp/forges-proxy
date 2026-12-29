import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { gitee } from "forges/gitee"
import { foreignCursor } from "./cursors.ts"
import { manifest } from "./manifest.ts"

function check(baseUrl: string, nextUrl: string) {
  const repo = { forge: "gitee", instance: "gitee.com", owner: "o", name: "r" }
  const args = [repo, { cursor: { nextUrl } }]
  return foreignCursor(manifest.verbs["threads.list"], args, { ...gitee({}), baseUrl })
}

describe("foreignCursor", () => {
  it("compares against the normalized base URL", () => {
    for (const baseUrl of [
      "https://git.example/api/v5",
      "https://git.example/api/v5/",
      "https://GIT.example:443/api/v5",
    ]) {
      assert.equal(check(baseUrl, "https://git.example/api/v5/issues?page=2"), undefined, baseUrl)
      assert.ok(check(baseUrl, "https://git.example/api/v50/issues?page=2"), baseUrl)
    }
  })

  it("leaves the check to the proxy behind a provider without a base URL", () => {
    assert.equal(check("", "https://git.example/api/v5/issues?page=2"), undefined)
  })
})
