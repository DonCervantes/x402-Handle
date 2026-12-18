import { spawnSync } from "node:child_process";

export type TrackedFile = {
  path: string;
  mode: string;
};

export function isJavaScriptConfig(path: string): boolean {
  return /(^|\/)[^/]*config[^/]*\.(?:js|mjs|ts)$/i.test(path);
}

export function findOverlongConfigLines(
  files: Array<{ path: string; content: string }>,
  maxLength = 1_000,
): string[] {
  const violations: string[] = [];

  for (const file of files) {
    if (!isJavaScriptConfig(file.path)) continue;

    file.content.split(/\r?\n/).forEach((line, index) => {
      if (line.length > maxLength) {
        violations.push(
          `${file.path}:${index + 1}: line is ${line.length} characters (maximum ${maxLength})`,
        );
      }
    });
  }

  return violations;
}

export function findRootExtensionlessExecutables(
  files: TrackedFile[],
): string[] {
  return files
    .filter(({ path, mode }) => {
      const isRootFile = !path.includes("/");
      const isExecutable = mode === "100755";
      const hasExtension = /\.[^./]+$/.test(path);
      return isRootFile && isExecutable && !hasExtension;
    })
    .map(({ path }) => path);
}

function trackedFiles(): TrackedFile[] {
  const result = spawnSync("git", ["ls-files", "--stage"], {
    encoding: "utf8",
  });

  if (result.status !== 0) {
    throw new Error(result.stderr || "Unable to list tracked files with git");
  }

  return result.stdout
    .split("\n")
    .filter(Boolean)
    .map((entry) => {
      const match = entry.match(/^(\d{6}) [0-9a-f]+ \d+\t(.+)$/);
      if (!match) throw new Error(`Unexpected git ls-files entry: ${entry}`);
      return { mode: match[1], path: match[2] };
    });
}

async function main(): Promise<void> {
  const files = trackedFiles();
  const configContents = await Promise.all(
    files
      .filter(({ path }) => isJavaScriptConfig(path))
      .map(async ({ path }) => ({ path, content: await Bun.file(path).text() })),
  );

  const violations = [
    ...findOverlongConfigLines(configContents),
    ...findRootExtensionlessExecutables(files).map(
      (path) => `${path}: extensionless executable file at repository root`,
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
