import { defineConfig } from "tsdown"

export default defineConfig({
  // `node` is a separate entry so that edge bundles of `index` never contain it or `undici`.
  entry: ["src/index.ts", "src/node.ts"],
  platform: "neutral",
  // `engines.node`, as `forges` requires.
  target: "node22.18",
  // Workers and Deno provide these through their Node compatibility.
  deps: { neverBundle: [/^node:/] },
  // Oxc needs every export annotated, and spares us TypeScript's API.
  dts: { generator: "oxc" },
  tsconfig: "tsconfig.build.json",
})
