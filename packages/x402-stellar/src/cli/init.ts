// code/x402-stellar-middleware/src/cli/init.ts
//
// `handle init` — provider onboarding scaffold for the x402-Stellar gate
// (issue #206). Runs fully offline:
//
//   - appends commented placeholder keys for any missing required variables
//     in ./.env (never overwrites existing values)
//   - prints the middleware snippet for the requested framework
//
// Testnet provider registration (`handle register`) requires the Soroban
// registry contract plus live RPC and stays an explicit follow-up step
// (docs/x402-adapters.md), so `bun run verify` remains offline-only.

import * as fsSync from "node:fs";

const FRAMEWORKS = ["hono", "express", "fastify", "next"] as const;
export type HandleFramework = (typeof FRAMEWORKS)[number];

export interface HandleInitOpts {
  framework: HandleFramework;
  envPath?: string;
  fs?: Pick<typeof fsSync, "existsSync" | "readFileSync" | "writeFileSync">;
}

const ENV_KEYS = [
  "PROVIDER_PUBLIC",
  "PROVIDER_AMOUNT_USDC",
  "STELLAR_NETWORK",
  "X402_REPLAY_DATABASE_URL",
] as const;

const SNIPPETS: Record<HandleFramework, string> = {
  hono: `import { Hono } from "hono";
import { x402Stellar, resolveReplayStore } from "@flovia/x402-stellar/hono";

const app = new Hono();
app.use("/api/*", x402Stellar({
  destination: process.env.PROVIDER_PUBLIC!,
  amountUsdc: process.env.PROVIDER_AMOUNT_USDC ?? "0.005",
  network: (process.env.STELLAR_NETWORK ?? "testnet") as "testnet" | "public",
  replayStore: await resolveReplayStore(process.env),
}));`,
  express: `import express from "express";
import { x402Express, resolveReplayStore } from "@flovia/x402-stellar/express";

const app = express();
app.use("/api/*", x402Express({
  destination: process.env.PROVIDER_PUBLIC!,
  amountUsdc: process.env.PROVIDER_AMOUNT_USDC ?? "0.005",
  network: (process.env.STELLAR_NETWORK ?? "testnet") as "testnet" | "public",
  replayStore: await resolveReplayStore(process.env),
}));`,
  fastify: `import Fastify from "fastify";
import { x402Fastify, resolveReplayStore } from "@flovia/x402-stellar/fastify";

const app = Fastify();
app.addHook("preHandler", x402Fastify({
  destination: process.env.PROVIDER_PUBLIC!,
  amountUsdc: process.env.PROVIDER_AMOUNT_USDC ?? "0.005",
  network: (process.env.STELLAR_NETWORK ?? "testnet") as "testnet" | "public",
  replayStore: await resolveReplayStore(process.env),
}));`,
  next: `// app/api/rate/route.ts
import { withX402, resolveReplayStore } from "@flovia/x402-stellar/next";

const store = await resolveReplayStore(process.env);

export const GET = withX402(async () => Response.json({ ok: true }), {
  destination: process.env.PROVIDER_PUBLIC!,
  amountUsdc: process.env.PROVIDER_AMOUNT_USDC ?? "0.005",
  network: (process.env.STELLAR_NETWORK ?? "testnet") as "testnet" | "public",
  replayStore: store,
});`,
};

export function parseHandleFramework(argv: string[]): HandleFramework {
  const idx = argv.findIndex((arg) => arg === "init");
  const candidate = (idx >= 0 ? argv[idx + 1] : argv[0])?.toLowerCase();
  const framework = FRAMEWORKS.find((f) => f === candidate);
  if (!framework) {
    throw new Error(
      `Unknown framework "${candidate ?? ""}". Usage: handle init <hono|express|fastify|next>`,
    );
  }
  return framework;
}

/** Returns the .env contents with placeholders for every missing key. */
export function scaffoldEnvContents(existing: string): string {
  const present = new Set(
    existing
      .split(/\r?\n/)
      .map((line) => line.match(/^\s*(?:export\s+)?([A-Z0-9_]+)=/)?.[1])
      .filter((name): name is string => Boolean(name)),
  );
  const missing = ENV_KEYS.filter((key) => !present.has(key));
  if (missing.length === 0) return existing;

  const defaults: Record<string, string> = {
    PROVIDER_AMOUNT_USDC: "0.005",
    STELLAR_NETWORK: "testnet",
  };
  const additions = [
    "",
    "# x402-Stellar provider (added by `handle init`)",
    ...missing.map((key) => `${key}=${defaults[key] ?? ""}`),
  ].join("\n");
  const base = existing.replace(/\s*$/, "");
  return `${base.length > 0 ? `${base}\n` : ""}${additions}\n`;
}

export function runHandleInit(opts: HandleInitOpts): {
  envPath: string;
  snippet: string;
} {
  const fs = opts.fs ?? fsSync;
  const envPath = opts.envPath ?? ".env";
  const existing = fs.existsSync(envPath) ? fs.readFileSync(envPath, "utf8") : "";
  const next = scaffoldEnvContents(existing);
  if (next !== existing) fs.writeFileSync(envPath, next);

  return { envPath, snippet: SNIPPETS[opts.framework] };
}

if (import.meta.main) {
  try {
    const result = runHandleInit({ framework: parseHandleFramework(Bun.argv.slice(2)) });
    console.log(`[handle init] env scaffolded at ${result.envPath}`);
    console.log(`[handle init] middleware snippet:\n\n${result.snippet}\n`);
    console.log(
      "[handle init] next: fill PROVIDER_PUBLIC with your Testnet destination account, " +
        "set X402_REPLAY_DATABASE_URL for the durable replay store, and run " +
        "`bun run verify` in packages/x402-stellar.",
    );
  } catch (err) {
    console.error(`[handle init] ${(err as Error).message}`);
    process.exit(1);
  }
}
