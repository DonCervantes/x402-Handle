import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const scriptName = Bun.argv[2];

const supportedScripts = new Set(["test", "typecheck", "verify"]);

if (!scriptName || !supportedScripts.has(scriptName)) {
  console.error("Usage: bun scripts/run-workspace-script.ts <test|typecheck|verify>");
  process.exit(1);
}

const root = join(import.meta.dir, "..");

const workspaces = ["apps", "packages"]
  .flatMap((dir) =>
    readdirSync(join(root, dir), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => join(dir, entry.name))
      .filter((workspace) => existsSync(join(root, workspace, "package.json"))),
  )
  .sort();

for (const workspace of workspaces) {
  const pkg = JSON.parse(readFileSync(join(root, workspace, "package.json"), "utf8")) as {
    scripts?: Record<string, string>;
  };
  const scripts = pkg.scripts ?? {};

  const toRun =
    scriptName === "verify"
      ? scripts.verify
        ? ["verify"]
        : ["typecheck", "test"].filter((name) => scripts[name])
      : scripts[scriptName]
        ? [scriptName]
        : [];

  if (toRun.length === 0) {
    console.log(`\n> ${workspace}: no ${scriptName} script, skipping`);
    continue;
  }

  for (const script of toRun) {
    console.log(`\n> ${workspace}: bun run ${script}`);

    const child = Bun.spawn(["bun", "run", script], {
      cwd: join(root, workspace),
      stdout: "inherit",
      stderr: "inherit",
    });

    const exitCode = await child.exited;
    if (exitCode !== 0) {
      process.exit(exitCode);
    }
  }
}

if (scriptName === "verify") {
  console.log("\n> contracts/soroban-registry: cargo test");

  const child = Bun.spawn(
    ["cargo", "test", "--manifest-path", join(root, "contracts/soroban-registry/Cargo.toml")],
    {
      cwd: join(root, "contracts/soroban-registry"),
      stdout: "inherit",
      stderr: "inherit",
    },
  );

  const exitCode = await child.exited;
  if (exitCode !== 0) {
    process.exit(exitCode);
  }
}
