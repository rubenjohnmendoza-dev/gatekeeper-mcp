import { execFileSync } from "node:child_process";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// Reserved test domains, so nothing here can reach a real server.
const SETTINGS = { ISSUER: "https://auth.example.test", MCP_SERVER_URL: "https://mcp.example.test/mcp" };

/** Only for these tests. The deployed code is a Worker secret. */
const DEMO_ACCESS_CODE = "test-only-access-code";

/** Auxiliary Workers must be plain JavaScript, so the real auth Worker is bundled first. */
function bundleAuthWorker(): string {
  const wrangler = "node_modules/wrangler/bin/wrangler.js";
  const args = ["deploy", "--dry-run", "--config", "wrangler.auth.jsonc", "--outdir", "dist/auth"];
  execFileSync(process.execPath, [wrangler, ...args], { stdio: "pipe" });
  return "dist/auth/index.js";
}

export default defineConfig({
  test: {
    projects: [
      {
        test: { name: "domain", environment: "node", include: ["tests/*.test.ts"] },
      },
      {
        test: { name: "agent", environment: "node", include: ["tests/agent/*.test.ts"] },
      },
      {
        // The authorization server by itself.
        plugins: [
          cloudflareTest({
            remoteBindings: false,
            wrangler: { configPath: "./wrangler.auth.jsonc" },
            miniflare: { bindings: { ...SETTINGS, DEMO_ACCESS_CODE } },
          }),
        ],
        test: { name: "auth", include: ["tests/workers/auth/*.test.ts"] },
      },
      {
        // The MCP server, with real D1 and KV, calling the real auth Worker over its binding.
        plugins: [
          cloudflareTest(async () => ({
            remoteBindings: false,
            wrangler: { configPath: "./wrangler.mcp.jsonc" },
            miniflare: {
              bindings: { ...SETTINGS, TEST_MIGRATIONS: await readD1Migrations("migrations") },
              serviceBindings: { AUTH_SERVER: "gatekeeper-auth" },
              workers: [
                {
                  name: "gatekeeper-auth",
                  modules: true,
                  scriptPath: bundleAuthWorker(),
                  compatibilityDate: "2026-12-22",
                  compatibilityFlags: ["nodejs_compat", "global_fetch_strictly_public"],
                  bindings: { ...SETTINGS, DEMO_ACCESS_CODE },
                  durableObjects: { CODE_ATTEMPTS: { className: "AttemptCounter", useSQLite: true } },
                  ratelimits: {
                    AUTH_LIMIT: { namespace_id: "730102", simple: { limit: 60, period: 60 } },
                  },
                  kvNamespaces: ["OAUTH_KV"],
                },
              ],
            },
          })),
        ],
        test: {
          name: "mcp",
          include: ["tests/workers/mcp/*.test.ts"],
          setupFiles: ["tests/workers/mcp/setup.ts"],
        },
      },
    ],
  },
});
