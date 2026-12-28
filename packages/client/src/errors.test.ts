import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, it } from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"
import * as forges from "forges"
import { build } from "tsdown"
import { ERRORS } from "./errors.ts"

const isErrorClass = (value: unknown): value is typeof Error =>
  typeof value === "function" && value.prototype instanceof Error

describe("ERRORS", () => {
  it("includes every Error subclass exported by forges", () => {
    const exported = Object.values(forges)
      .filter(isErrorClass)
      .map((Class) => Class.name)
    const compare = (a: string, b: string) => a.localeCompare(b)
    assert.deepEqual([...ERRORS.keys()].toSorted(compare), exported.toSorted(compare))
  })

  it("keeps its names when an app minifies it", async (t) => {
    const outDir = await mkdtemp(join(tmpdir(), "forges-proxy-client-"))
    t.after(() => rm(outDir, { recursive: true }))
    await build({
      config: false,
      cwd: fileURLToPath(new URL("..", import.meta.url)),
      entry: ["src/errors.ts"],
      outDir,
      minify: true,
      deps: { alwaysBundle: ["forges"], onlyBundle: false },
      dts: false,
      logLevel: "silent",
    })
    const file = pathToFileURL(join(outDir, "errors.mjs")).href
    const minified: { ERRORS: typeof ERRORS } = await import(file)
    // Without renamed classes, this test would pass even if the keys came from `Class.name`.
    assert.notEqual(minified.ERRORS.get("NotFoundError")?.name, "NotFoundError")
    assert.deepEqual([...minified.ERRORS.keys()], [...ERRORS.keys()])
  })
})
