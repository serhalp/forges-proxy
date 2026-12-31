import type { KnownForgeKind } from "forges"
import type { AccessMode } from "./access.ts"

export const SUMMARY =
  "A self-hosted HTTP caching proxy and credential broker for [`forges`](https://forges.link). It holds forge tokens, caches public reads at the CDN, and exposes a single HTTP API across all configured forges."

export function accessNote(mode: AccessMode, perCaller = false): string {
  if (perCaller) {
    return "Send the credentials that this instance's operator gave you."
  }
  return mode === "public"
    ? "This is a public, read-only instance: it routes no write or account verbs, reads that need elevated access, CI logs, or asset downloads."
    : "Send the proxy secret as `Authorization: Bearer <secret>`."
}

export const CALLING = `\`GET /{forge}/{instance}/{verb}?args=<json array>\` calls a read verb, and \`POST\` with \`{ "args": [...] }\` calls a write verb. \`args\` is a JSON array of positional arguments matching the \`ForgeProvider\` method signature, validated against the operation schema. Use \`null\` to skip an optional positional argument. Binary values are encoded as \`{ "$bytes": "<base64>" }\` and dates as \`{ "$date": "<ISO 8601>" }\`.

A write with an unknown key in its options or input is rejected with a 400. Reads ignore unknown options.

Listing endpoints return a single page (\`{ items, cursor }\`). Pass \`cursor\` back in the options argument to fetch the next page. Reading a feed again before the forge allows it returns a \`429\`; the empty \`throttled\` page is only returned to callers that pass \`cursor.etag\`.`

export const CLIENT_URL = "https://npmx.dev/package/@forges-proxy/client"
export const SERVER_URL = "https://npmx.dev/package/@forges-proxy/server"
export const SOURCE_URL = "https://github.com/serhalp/forges-proxy"

// The `satisfies` breaks the build when `forges` gains a kind, so the landing page lists it.
const FORGE_NAMES = {
  "azure-devops": "Azure DevOps",
  bitbucket: "Bitbucket",
  "cloudflare-artifacts": "Cloudflare Artifacts",
  "cursor-origin": "Cursor Origin",
  entire: "Entire",
  forgejo: "Forgejo",
  gitbucket: "GitBucket",
  gitcafe: "GitCafe",
  gitea: "Gitea",
  gitee: "Gitee",
  github: "GitHub",
  gitlab: "GitLab",
  pushin: "Pushin",
  sourcehut: "SourceHut",
  tangled: "Tangled",
  upstream: "Upstream",
} satisfies Record<KnownForgeKind, string>

export const FORGE_KINDS: readonly string[] = Object.keys(FORGE_NAMES)

export function forgeName(forge: string): string {
  const names: Record<string, string> = FORGE_NAMES
  return Object.hasOwn(names, forge) ? names[forge] : forge
}
