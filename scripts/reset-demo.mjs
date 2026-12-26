/**
 * Reopens the six invented demo exceptions and records the audit head again.
 *
 *   npm run demo:reset                  the local database
 *   npm run demo:reset -- --production  the deployed database
 *
 * It keeps all history, and refuses to run if the audit chain doesn't verify. See src/demo/reset.ts.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import { getPlatformProxy, unstable_readConfig as readConfig } from "wrangler";

const production = process.argv.includes("--production");
const out = "dist/demo-reset";
mkdirSync(out, { recursive: true });

// Only the two storage bindings, so the script can reach nothing else.
const config = readConfig({
  config: "wrangler.mcp.jsonc",
  ...(production ? { env: "production" } : {}),
});
const configPath = `${out}/wrangler.json`;
writeFileSync(
  configPath,
  JSON.stringify({
    name: "gatekeeper-demo-reset",
    compatibility_date: config.compatibility_date,
    d1_databases: config.d1_databases.map(({ binding, database_name, database_id }) => ({
      ...{ binding, database_name, database_id },
      remote: production,
    })),
    kv_namespaces: config.kv_namespaces.map(({ binding, id }) => ({ binding, id, remote: production })),
  }),
);

await build({
  stdin: {
    contents: `export { resetDemo } from "./src/demo/reset"; export { D1Store } from "./src/store/d1-store";`,
    resolveDir: process.cwd(),
  },
  bundle: true,
  format: "esm",
  outfile: `${out}/reset.mjs`,
  logLevel: "error",
});
const { resetDemo, D1Store } = await import(pathToFileURL(`${out}/reset.mjs`).href);

const platform = await getPlatformProxy({ configPath, persist: { path: ".wrangler/state/v3" } });
try {
  const result = await resetDemo(new D1Store(platform.env.DB, platform.env.AUDIT_ANCHORS));
  const where = production ? "production" : "local";
  if (result.ok) {
    console.log(`Reset the ${where} demo. Reopened: ${result.reopened.join(", ") || "none, all were open"}.`);
    console.log(`The audit chain verified first, and its head is recorded at event ${result.head.seq}.`);
  } else {
    console.error(`Refused to reset the ${where} demo: ${JSON.stringify(result)}`);
    process.exitCode = 1;
  }
} finally {
  await platform.dispose();
}
