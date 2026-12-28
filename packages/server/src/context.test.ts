import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { createForges } from "forges"
import type { Session } from "./context.ts"
import { forgesFor } from "./context.ts"

describe("forgesFor", () => {
  const operator = createForges([])
  const request = new Request("http://proxy.test/")

  it("throws instead of using the operator's registry when a session is missing", () => {
    const sessions = new WeakMap<Request, Session>()
    const context = { authenticate: () => undefined, forges: () => operator, sessions }
    assert.throws(() => forgesFor(context, request), /No session/)
    const forges = createForges([])
    sessions.set(request, { caller: "ana", forges })
    assert.equal(forgesFor(context, request), forges)
  })

  it("uses the operator's registry without authenticate", () => {
    const context = { forges: () => operator, sessions: new WeakMap<Request, Session>() }
    assert.equal(forgesFor(context, request), operator)
  })
})
