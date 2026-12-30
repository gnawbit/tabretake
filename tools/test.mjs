import { readdirSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { runTestBatches } from "./test-batches.mjs";

function runBatch(files) {
  const args = ["--test"];
  // Match the ARM runner's two test workers on Intel Macs in Actions as well.
  if (process.platform === "darwin" && process.env.GITHUB_ACTIONS === "true") {
    args.push("--test-concurrency=2");
  }
  const result = spawnSync(process.execPath, [...args, ...files], { stdio: "inherit" });
  if (result.error) throw result.error;
  return result.status ?? 1;
}

const files = readdirSync(new URL("../tests", import.meta.url))
  .filter((name) => name.endsWith(".test.mjs"))
  .sort()
  .map((name) => `tests/${name}`);

process.exitCode = runTestBatches(files, process.platform, runBatch);
