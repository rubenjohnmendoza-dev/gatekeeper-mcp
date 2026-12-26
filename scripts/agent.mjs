/** Bundles the TypeScript in agent/ and runs it. See agent/evals/cli.ts for the commands. */
import { build } from "esbuild";
import { pathToFileURL } from "node:url";

const outfile = "dist/agent/cli.mjs";
await build({
  entryPoints: ["agent/evals/cli.ts"],
  outfile,
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  packages: "external",
  logLevel: "warning",
});
await import(pathToFileURL(outfile).href);
