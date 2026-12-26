import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const root = new URL("../", import.meta.url);

describe("threat model", () => {
  it.each(["docs/threat-model.md", "README.md"])("%s names a real test for every threat", (file) => {
    const tests = readdirSync(new URL("tests/", root), { recursive: true, encoding: "utf8" })
      .filter((file) => file.endsWith(".test.ts"))
      .map((file) => readFileSync(new URL(`tests/${file}`, root), "utf8"))
      .join("\n");
    const rows = readFileSync(new URL(file, root), "utf8")
      .split("\n")
      .filter((line) => /^\| \d+ \|/.test(line));

    expect(rows.length).toBeGreaterThanOrEqual(12);
    for (const row of rows) {
      const names = [...(row.split("|")[4] ?? "").matchAll(/`([^`]+)`/g)].map((match) => match[1]);
      expect(names, row).not.toHaveLength(0);
      for (const name of names) expect(tests, row).toContain(`"${name}"`);
    }
  });
});
