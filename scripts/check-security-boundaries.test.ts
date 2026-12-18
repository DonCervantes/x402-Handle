import { describe, expect, test } from "bun:test";
import {
  findNewRootExtensionlessExecutables,
  findOverlongConfigLines,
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
      { path: "postcss.config.mjs", content: `ok\\n${"x".repeat(1001)}` },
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

describe("new root extensionless executable detection", () => {
  test("rejects newly added executable files without extensions at the root", () => {
    expect(
      findNewRootExtensionlessExecutables(
        [
          { path: "init", mode: "100755" },
          { path: "scripts/init", mode: "100755" },
          { path: "run.sh", mode: "100755" },
          { path: "README.md", mode: "100644" },
        ],
        ["init", "scripts/init", "run.sh", "README.md"],
      ),
    ).toEqual(["init"]);
  });

  test("does not reject pre-existing root executables", () => {
    expect(
      findNewRootExtensionlessExecutables(
        [{ path: "existing-tool", mode: "100755" }],
        [],
      ),
    ).toEqual([]);
  });

  test("does not reject a newly added non-executable extensionless file", () => {
    expect(
      findNewRootExtensionlessExecutables(
        [{ path: "NOTICE", mode: "100644" }],
        ["NOTICE"],
      ),
    ).toEqual([]);
  });
});
