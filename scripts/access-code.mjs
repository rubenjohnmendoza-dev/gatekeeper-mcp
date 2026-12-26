/**
 * Creates the demo access code without ever printing it.
 *
 *   npm run access-code:local               writes .dev.vars for local development
 *   npm run access-code:production          sets the Worker secret, reusing the saved code
 *   npm run access-code:production -- --rotate   makes a new code, which ends every session
 *
 * The production code is saved outside the repository, in .gatekeeper in your home folder, so
 * that you can share it and the demo script can use it.
 */
import { spawnSync } from "node:child_process";
import { randomInt } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

const SAVED = path.join(homedir(), ".gatekeeper", "demo-access-code.txt");
const LETTERS = "abcdefghjkmnpqrstuvwxyz23456789"; // No letters or digits that look alike.

/** 25 characters from 31, which is about 123 bits. */
function newCode() {
  const group = () => Array.from({ length: 5 }, () => LETTERS[randomInt(LETTERS.length)]).join("");
  return Array.from({ length: 5 }, group).join("-");
}

const [target, flag] = process.argv.slice(2);

if (target === "local") {
  if (existsSync(".dev.vars")) {
    console.log("Kept the existing .dev.vars.");
  } else {
    writeFileSync(".dev.vars", `DEMO_ACCESS_CODE="${newCode()}"\n`);
    console.log("Wrote a new local access code to .dev.vars, which Git ignores.");
  }
} else if (target === "production") {
  if (flag === "--rotate" || !existsSync(SAVED)) {
    mkdirSync(path.dirname(SAVED), { recursive: true });
    writeFileSync(SAVED, `${newCode()}\n`, { mode: 0o600 });
    console.log("Saved a new code in .gatekeeper/demo-access-code.txt in your home folder.");
  }
  const { status } = spawnSync(
    process.execPath,
    [
      "node_modules/wrangler/bin/wrangler.js",
      ...["secret", "put", "DEMO_ACCESS_CODE", "--env", "production"],
      ...["--config", "wrangler.auth.jsonc"],
    ],
    // Sent through standard input, so it never appears in a command line or shell history.
    { input: readFileSync(SAVED, "utf8").trim(), stdio: ["pipe", "inherit", "inherit"] },
  );
  process.exitCode = status ?? 1;
} else {
  console.error("Use: access-code.mjs local | production [--rotate]");
  process.exitCode = 1;
}
