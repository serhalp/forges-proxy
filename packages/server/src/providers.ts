import type { FetchLike, Forges, KnownForgeKind } from "forges"
import { createForges } from "forges"
import { providersFromEnv } from "forges/env"
import type { EnvProvider, FromEnvOptions } from "forges/env"
import type { Env, Logger } from "./context.ts"

// `satisfies` ensures a compile error when `forges` adds a new kind. Tangled is excluded (`false`) from
// anonymous defaults because its reads fetch caller-specified hosts (`did:web:`), creating an SSRF risk.
const KINDS = Object.entries({
  "azure-devops": true,
  bitbucket: true,
  "cloudflare-artifacts": true,
  "cursor-origin": true,
  entire: true,
  forgejo: true,
  gitbucket: true,
  gitcafe: true,
  gitea: true,
  gitee: true,
  github: true,
  gitlab: true,
  pushin: true,
  sourcehut: true,
  tangled: false,
  upstream: true,
} satisfies Record<KnownForgeKind, boolean>).flatMap(([kind, include]) => (include ? [kind] : []))

/**
 * Builds the `Forges` registry from `env`. When `options.anonymous` is true, any forge not
 * configured in `env` that supports unauthenticated reads at its default instance is also enabled.
 */
export function providers(
  env: Env,
  options: { fetch?: FetchLike | undefined; anonymous: boolean; logger: Logger },
): Forges {
  const defaults = options.anonymous
    ? KINDS.filter(
        // `providersFromEnv()` ignores empty values, such as an optional token left blank.
        (kind) =>
          !Object.entries(env).some(([key, value]) => value && key.startsWith(`${prefix(kind)}_`)),
      )
    : []
  const entries = providerSets(
    { ...env, ...Object.fromEntries(defaults.map((kind) => [`${prefix(kind)}_ENABLED`, "1"])) },
    { fetch: options.fetch },
  )
  for (const { forge, suffix, skipped } of entries) {
    // Only log skipped providers that were explicitly configured in `env`, not anonymous default probes.
    if (skipped && !(suffix === "" && defaults.includes(forge))) {
      options.logger.error({ message: "Provider skipped", forge, suffix, reason: skipped })
    }
  }
  return createForges(entries.flatMap((entry) => (entry.provider ? [entry.provider] : [])))
}

/**
 * Reads provider sets from `env`. Sets that resolve to one instance are all skipped: `createForges()`
 * throws on them, and picking one could act with the wrong credential.
 */
export function providerSets(env: Env, options?: FromEnvOptions): EnvProvider[] {
  const entries = providersFromEnv(env, options)
  return entries.map((entry) => {
    const { forge, suffix, provider } = entry
    const same = entries.filter(
      (other) => other.forge === forge && other.provider?.instance === provider?.instance,
    )
    if (!provider || same.length === 1) {
      return entry
    }
    const vars = `${prefix(forge)}_*`
    const sets = same.map((other) => (other.suffix ? `${vars}_${other.suffix}` : vars)).join(", ")
    return {
      forge,
      suffix,
      skipped: `${sets} all configure ${provider.instance}; set ${prefix(forge)}_INSTANCE_<SUFFIX> to tell them apart`,
    }
  })
}

function prefix(kind: string): string {
  return `FORGES_${kind.toUpperCase().replaceAll("-", "_")}`
}
