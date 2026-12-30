import { readdirSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";

function runBatch(files) {
  const result = spawnSync(process.execPath, ["--test", ...files], { stdio: "inherit" });
  if (result.error) throw result.error;
  return result.status ?? 1;
}

export function runTests(files, platform, run = runBatch) {
  if (!files.length) throw new Error("No test files found");
  const demo = "tests/demo.test.mjs";
  if (platform !== "darwin" || !files.includes(demo)) return run(files);

  // Each installed demo encodes two 1080p videos while other suites also run FFmpeg.
  const demoStatus = run([demo]);
  const rest = files.filter((file) => file !== demo);
  const restStatus = rest.length ? run(rest) : 0;
  return demoStatus || restStatus;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const files = readdirSync(new URL("../tests", import.meta.url))
    .filter((name) => name.endsWith(".test.mjs"))
    .sort()
    .map((name) => `tests/${name}`);
  process.exitCode = runTests(files, process.platform);
}
