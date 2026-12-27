import { Validator } from "@cfworker/json-schema"
import type { H3Event } from "h3"
import { getQuery, readBody } from "h3"
import { decode } from "forges/wire"
import type { Schema, VerbSignature } from "./manifest.ts"
import { argsSchema, manifest } from "./manifest.ts"

const validators = new Map<string, Validator>()

/**
 * Parses, validates, and wire-decodes positional arguments from `?args=` (reads) or `{ args }`
 * (writes). Returns `{ problem }` on validation failure. Unknown keys are a problem on writes, and
 * are listed in `ignored` on reads.
 */
export async function readArgs(
  event: H3Event,
  name: string,
  verb: VerbSignature,
  origin: { forge: string; instance: string },
): Promise<{ args: unknown[]; ignored: string[] } | { problem: string }> {
  const wire = verb.write ? bodyArgs(await readBody(event)) : parseArgs(getQuery(event).args)
  if (!Array.isArray(wire)) {
    return { problem: "`args` must be a JSON array" }
  }
  // First, as a misspelled required key would otherwise only be reported as missing.
  const unknown = unknownKeys(verb, wire)
  const problem =
    (verb.write && unknown.length ? unknownKeyProblem(unknown[0]) : undefined) ??
    argsProblem(name, verb, wire) ??
    foreignRef(wire, origin)
  if (problem) {
    return { problem }
  }
  // `null` represents an omitted optional positional argument in JSON.
  try {
    const args = decode(wire.map((arg) => arg ?? undefined))
    if (!Array.isArray(args)) {
      return { problem: "`args` must be a JSON array" }
    }
    return { args, ignored: unknown.map(({ path, key }) => `${path}/${key}`) }
  } catch (error) {
    return { problem: error instanceof Error ? error.message : "Invalid wire value" }
  }
}

function parseArgs(value: unknown): unknown {
  if (value === undefined) {
    return []
  }
  // Reject repeated `?args=` parameters, which h3 parses as an array of strings.
  if (typeof value !== "string") {
    return undefined
  }
  try {
    return JSON.parse(value)
  } catch {
    return undefined
  }
}

/** Validates `args` against the verb's JSON Schema and returns a human-readable error message on failure. */
function argsProblem(name: string, verb: VerbSignature, args: unknown[]): string | undefined {
  let validator = validators.get(name)
  if (!validator) {
    validator = new Validator(
      { ...argsSchema(verb), components: { schemas: manifest.schemas } },
      "2020-12",
      false,
    )
    validators.set(name, validator)
  }
  const { valid, errors } = validator.validate(args)
  if (valid) {
    return undefined
  }
  // Report the most specific leaf error rather than parent `$ref` or container errors.
  const deepest = errors
    .filter((error) => error.keyword !== "$ref")
    .reduce((best, error) =>
      error.instanceLocation.split("/").length > best.instanceLocation.split("/").length
        ? error
        : best,
    )
  return `${deepest.instanceLocation.replace(/^#/, "args")}: ${deepest.error}`
}

/**
 * Checks whether `value` contains a ref targeting a different forge or instance than the route's
 * `:forge/:instance` parameters, preventing cross-provider calls and mis-tagged cache entries.
 */
function foreignRef(
  value: unknown,
  origin: { forge: string; instance: string },
  path = "args",
): string | undefined {
  if (!value || typeof value !== "object") {
    return undefined
  }
  const { forge, instance } = value as { forge?: unknown; instance?: unknown }
  if (
    typeof forge === "string" &&
    (forge !== origin.forge || (typeof instance === "string" && instance !== origin.instance))
  ) {
    return `${path} names ${forge} on ${String(instance)}, not ${origin.forge} on ${origin.instance}`
  }
  for (const [key, item] of Object.entries(value)) {
    const problem =
      key === "raw" || key === "payload" ? undefined : foreignRef(item, origin, `${path}/${key}`)
    if (problem) {
      return problem
    }
  }
  return undefined
}

function bodyArgs(body: unknown): unknown {
  return (typeof body === "object" && body !== null && "args" in body ? body.args : undefined) ?? []
}

interface UnknownKey {
  /** Where the object is, such as `args/1`. */
  path: string
  key: string
  valid: string[]
}

// `signal` serializes to `{}`, and `raw` comes along when a caller passes back a model it received.
const ALLOWED = new Set(["signal", "raw"])

/**
 * Finds keys that the options argument, or on writes an input model, doesn't declare. Refs and other
 * models stay open: the wire format may add fields to them, and callers pass back what they received.
 */
function unknownKeys(verb: VerbSignature, args: unknown[]): UnknownKey[] {
  return verb.params.flatMap((param, index) =>
    param.options || (verb.write && isInput(param.schema))
      ? unknownKeysIn(param.schema, args[index], `args/${index}`)
      : [],
  )
}

function unknownKeysIn(schema: Schema, value: unknown, path: string): UnknownKey[] {
  if (Array.isArray(value)) {
    const { items } = schema
    return isSchema(items)
      ? value.flatMap((item, index) => unknownKeysIn(items, item, `${path}/${index}`))
      : []
  }
  if (typeof value !== "object" || value === null) {
    return []
  }
  const properties = propertiesOf(schema)
  return Object.entries(value).flatMap(([key, item]) => {
    const property = properties.get(key)
    if (!property) {
      return ALLOWED.has(key) ? [] : [{ path, key, valid: [...properties.keys()] }]
    }
    return isInput(property) || isInput(property.items)
      ? unknownKeysIn(property, item, `${path}/${key}`)
      : []
  })
}

function propertiesOf(schema: Schema): Map<string, Schema> {
  const { $ref, anyOf, properties } = schema
  if (typeof $ref === "string") {
    return propertiesOf(manifest.schemas[$ref.slice($ref.lastIndexOf("/") + 1)])
  }
  if (Array.isArray(anyOf)) {
    return new Map(anyOf.filter(isSchema).flatMap((branch) => [...propertiesOf(branch)]))
  }
  return new Map(
    Object.entries(isSchema(properties) ? properties : {}).flatMap(([key, property]) =>
      isSchema(property) ? [[key, property] as const] : [],
    ),
  )
}

/** Whether `schema` refers to a model that only describes what to write, such as `ThreadInput`. */
function isInput(schema: unknown): boolean {
  return isSchema(schema) && typeof schema.$ref === "string" && /(Input|Update)$/.test(schema.$ref)
}

function isSchema(value: unknown): value is Schema {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function unknownKeyProblem({ path, key, valid }: UnknownKey): string {
  const close = closest(key, valid)
  const hint = close
    ? `Did you mean "${close}"?`
    : valid.length
      ? `Valid keys: ${valid.join(", ")}.`
      : "It takes no keys."
  return `${path}: unknown key ${JSON.stringify(key.slice(0, 100))}. ${hint}`
}

/** The valid key that contains or is contained in `key` (`expectedSha`, `sha`), or is a few typos away. */
function closest(key: string, valid: string[]): string | undefined {
  const typed = key.slice(0, 100).toLowerCase()
  const [best] = valid
    .map((name) => {
      const known = name.toLowerCase()
      const nested = typed.length > 2 && (typed.includes(known) || known.includes(typed))
      return {
        name,
        distance: nested ? 1 : distance(typed, known),
        max: Math.ceil(known.length / 3),
      }
    })
    .filter((candidate) => candidate.distance <= candidate.max)
    .toSorted((a, b) => a.distance - b.distance)
  return best?.name
}

/** Levenshtein distance, so two swapped letters count as two edits. */
function distance(a: string, b: string): number {
  let row = Array.from({ length: b.length + 1 }, (_, index) => index)
  for (let i = 1; i <= a.length; i++) {
    const next = [i]
    for (let j = 1; j <= b.length; j++) {
      next[j] = Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1))
    }
    row = next
  }
  return row[b.length]
}
