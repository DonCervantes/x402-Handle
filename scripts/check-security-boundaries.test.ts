import { describe, expect, test } from "bun:test";
import {
  findOverlongConfigLines,
  findRootExtensionlessExecutables,
  isJavaScriptConfig,
} from "./check-security-boundaries";

describe("JavaScript config detection", () => {
  test("matches JS, MJS, and TS config files at any depth", () => {
    expect(isJavaScriptConfig("postcss.config.mjs")).toBe(true);
    expect(isJavaScriptConfig("apps/web/vite.config.ts")).toBe(true);
    expect(isJavaScriptConfig(".config.js")).toBe(true);
  });

  test("does not match ordinary source files or other extensions", () => {
    expect(isJavaScriptConfig("src/config.tsx")).toBe(false);
    expect(isJavaScriptConfig("src/index.ts")).toBe(false);
    expect(isJavaScriptConfig("config.json")).toBe(false);
  });
});

describe("overlong config lines", () => {
  test("rejects lines longer than 1,000 characters in config files", () => {
    const violations = findOverlongConfigLines([
      { path: "postcss.config.mjs", content: `ok\n${"x".repeat(1001)}` },
      { path: "src/index.ts", content: "x".repeat(2000) },
    ]);

    expect(violations).toEqual([
      "postcss.config.mjs:2: line is 1001 characters (maximum 1000)",
    ]);
  });

  test("allows a config line exactly 1,000 characters long", () => {
    expect(
      findOverlongConfigLines([
        { path: "vite.config.ts", content: "x".repeat(1000) },
      ]),
    ).toEqual([]);
  });
});

describe("root extensionless executable detection", () => {
  test("rejects executable files without extensions in the repository root", () => {
    expect(
      findRootExtensionlessExecutables([
        { path: "init", mode: "100755" },
        { path: "scripts/init", mode: "100755" },
        { path: "run.sh", mode: "100755" },
        { path: "README.md", mode: "100644" },
      ]),
    ).toEqual(["init"]);
  });
});
