import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const root = new URL("../../", import.meta.url);

describe("typography configuration", () => {
  it("uses a sans-serif display stack and retains monospace for code", () => {
    const tokens = readFileSync(new URL("src/styles/tokens.css", root), "utf8");
    const main = readFileSync(new URL("src/main.tsx", root), "utf8");
    const packageJson = readFileSync(new URL("package.json", root), "utf8");
    const lockfile = readFileSync(new URL("package-lock.json", root), "utf8");
    expect(tokens).toContain('"Inter Variable"');
    expect(tokens).toContain('"PingFang TC"');
    expect(tokens).toContain('"Microsoft JhengHei"');
    expect(tokens).toContain("sans-serif;");
    expect(tokens).toContain('"JetBrains Mono Variable"');
    expect(tokens).toContain("monospace;");
    expect(main).not.toMatch(/newsreader/i);
    expect(packageJson).not.toMatch(/newsreader/i);
    expect(lockfile).not.toMatch(/newsreader/i);
  });
});
