import { spawnSync } from "node:child_process";

export type TrackedFile = {
  path: string;
  mode: string;
};

export function isJavaScriptConfig(path: string): boolean {
  return /(^|\\/)[^/]*config[^/]*\\.(?:js|mjs|ts)$/i.test(path);
}

export function findOverlongConfigLines(
  files: Array<{ path: string; content: string }>,
  maxLength = 1_000,
): string[] {
  const violations: string[] = [];

  for (const file of files) {
    if (!isJavaScriptConfig(file.path)) continue;

    file.content.split(/\\r?\\n/).forEach((line, index) => {
      if (line.length > maxLength) {
        violations.push(
          `${file.path}:${index + 1}: line is ${line.length} characters (maximum ${maxLength})`,
        );
      }
    });
  }

  return violations;
}

export function findNewRootExtensionlessExecutables(
  files: TrackedFile[],
  addedPaths: string[],
): string[] {
  const added = new Set(addedPaths);

  return files
    .filter(({ path, mode }) => {
      const isRootFile = !path.includes("/");
      const isExecutable = mode === "100755";
      const hasExtension = /\\.[^./]+$/.test(path);
      return added.has(path) && isRootFile && isExecutable && !hasExtension;
    })
    .map(({ path }) => path);
}

function runGit(args: string[]): string {
  const result = spawnSync("git", args, { encoding: "utf8" });
  if (result.status !== 0) {
    throw new Error(result.stderr || `Git command failed: git ${args.join(" ")}`);
  }
  return result.stdout;
}

function trackedFiles(): TrackedFile[] {
  return runGit(["ls-files", "--stage"])
    .split("\\n")
    .filter(Boolean)
    .map((entry) => {
      const match = entry.match(/^(\\d{6}) [0-9a-f]+ \\d+\\t(.+)$/);
      if (!match) throw new Error(`Unexpected git ls-files entry: ${entry}`);
      return { mode: match[1], path: match[2] };
    });
}

async function main(): Promise<void> {
  const baseSha = process.env.BASE_SHA;
  if (!baseSha) {
    throw new Error("BASE_SHA must identify the PR base or the previous push commit.");
  }

  const files = trackedFiles();
  const addedPaths = runGit([
    "diff",
    "--diff-filter=A",
    "--name-only",
    `${baseSha}...HEAD`,
  ])
    .split("\\n")
    .filter(Boolean);

  const configContents = await Promise.all(
    files
      .filter(({ path }) => isJavaScriptConfig(path))
      .map(async ({ path }) => ({ path, content: await Bun.file(path).text() })),
  );

  const violations = [
    ...findOverlongConfigLines(configContents),
    ...findNewRootExtensionlessExecutables(files, addedPaths).map(
      (path) => `${path}: newly added extensionless executable file at repository root`,
    ),
  ];

  if (violations.length > 0) {
    console.error("Security boundary checks failed:");
    for (const violation of violations) console.error(`- ${violation}`);
    process.exitCode = 1;
    return;
  }

  console.log("Security boundary checks passed.");
}

if (import.meta.main) {
  await main();
}
