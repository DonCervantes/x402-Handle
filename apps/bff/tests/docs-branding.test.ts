import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";

const repoRoot = path.resolve(import.meta.dir, "../../..");

const readRepoFile = (relativePath: string) =>
  fs.readFileSync(path.join(repoRoot, relativePath), "utf8");

describe("HANDLE docs and branding", () => {
  test("root README covers HANDLE, architecture, Testnet quickstart, security status, and go-live link", () => {
    const readme = readRepoFile("README.md");

    expect(readme).toMatch(/^# HANDLE\b/m);
    expect(readme).toContain("Soroban registry");
    expect(readme).toContain("Indexer");
    expect(readme).toContain("BFF");
    expect(readme).toContain("Agent SDK");
    expect(readme).toContain("x402-Stellar");
    expect(readme).toContain("Quickstart on Testnet");
    expect(readme).toContain("Security status");
    expect(readme).toContain("docs/stellar-mainnet-go-live-checklist.md");
    expect(readme).toContain("docs/handle-naming-decision.md");
    expect(readme).not.toContain("Turn agentic payment signals into market intelligence");
  });

  test("naming decision documents internal @flovia identifiers and HANDLE product name", () => {
    const decision = readRepoFile("docs/handle-naming-decision.md");

    expect(decision).toContain("HANDLE");
    expect(decision).toContain("@flovia/agent-sdk");
    expect(decision).toContain("@flovia/x402-stellar");
    expect(decision).toContain("flovia-poc");
    expect(decision).toContain("flovia-bff");
    expect(decision).toContain("fl-");
    expect(decision.toLowerCase()).toContain("internal");
  });
});
