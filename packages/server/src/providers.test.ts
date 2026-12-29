import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { providers } from "./providers.ts"

const silent = { error: () => {} }

const names = (env: Record<string, string>, anonymous: boolean) =>
  providers(env, { fetch, anonymous, logger: silent }).providers.map(
    (provider) => `${provider.forge}:${provider.instance}`,
  )

describe("providers", () => {
  it("only configures providers present in env by default", () => {
    assert.deepEqual(names({}, false), [])
    assert.deepEqual(names({ FORGES_GITHUB_ENABLED: "1" }, false), ["github:github.com"])
  })

  it("enables unconfigured forges that support anonymous reads when anonymous is true", () => {
    const all = names({}, true)
    for (const name of ["github:github.com", "gitlab:gitlab.com", "forgejo:codeberg.org"]) {
      assert.ok(all.includes(name), name)
    }
    // Tangled is excluded because its reads fetch caller-specified hosts.
    assert.ok(!all.some((name) => name.startsWith("tangled:")))
  })

  it("does not fall back to an anonymous default when a forge has partial env configuration", () => {
    const all = names({ FORGES_GITLAB_BASE_URL: "https://git.example" }, true)
    assert.ok(!all.some((name) => name.startsWith("gitlab:")))
    assert.ok(all.includes("github:github.com"))
  })

  it("ignores empty env values when choosing anonymous defaults", () => {
    assert.ok(names({ FORGES_GITHUB_TOKEN: "" }, true).includes("github:github.com"))
  })

  it("disables a forge instance that two sets configure, keeping other forges", () => {
    const env = {
      FORGES_GITHUB_TOKEN: "a",
      FORGES_GITHUB_TOKEN_WORK: "b",
      FORGES_GITLAB_TOKEN: "c",
    }
    const errors: unknown[] = []
    const logger = { error: (event: unknown) => void errors.push(event) }
    const { providers: served } = providers(env, { fetch, anonymous: true, logger })
    assert.ok(!served.some((provider) => provider.forge === "github"))
    assert.ok(served.some((provider) => provider.forge === "gitlab"))
    const reason =
      "FORGES_GITHUB_*, FORGES_GITHUB_*_WORK all configure github.com; set FORGES_GITHUB_INSTANCE_<SUFFIX> to tell them apart"
    assert.deepEqual(errors, [
      { message: "Provider skipped", forge: "github", suffix: "", reason },
      { message: "Provider skipped", forge: "github", suffix: "WORK", reason },
    ])
    assert.deepEqual(names({ ...env, FORGES_GITHUB_INSTANCE_WORK: "work" }, false), [
      "github:github.com",
      "github:work",
      "gitlab:gitlab.com",
    ])
  })

  it("keeps different forges that share a host", () => {
    const env = {
      FORGES_GITEA_TOKEN: "a",
      FORGES_FORGEJO_TOKEN: "b",
      FORGES_FORGEJO_BASE_URL: "https://gitea.com",
    }
    assert.deepEqual(names(env, false).toSorted(), ["forgejo:gitea.com", "gitea:gitea.com"])
  })

  it("logs skipped providers configured in env without logging skipped anonymous defaults", () => {
    const errors: unknown[] = []
    providers(
      { FORGES_GITLAB_BASE_URL: "https://git.example" },
      { fetch, anonymous: true, logger: { error: (event) => void errors.push(event) } },
    )
    assert.equal(errors.length, 1)
    assert.partialDeepStrictEqual(errors[0], { message: "Provider skipped", forge: "gitlab" })
  })
})
