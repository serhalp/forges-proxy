import assert from "node:assert/strict"
import { registerHooks } from "node:module"
import { it } from "node:test"

it("keeps `undici` and the Node-only entry out of the main entry", async () => {
  const imported: string[] = []
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      imported.push(specifier)
      return next(specifier, context)
    },
  })
  await import("../src/index.ts")
  hooks.deregister()
  assert.ok(imported.includes("h3"))
  assert.deepEqual(
    imported.filter((specifier) => /undici|\/(?:node|addresses)\.ts$/.test(specifier)),
    [],
  )
})
