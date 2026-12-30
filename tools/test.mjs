import { readdirSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { runTestBatches } from "./test-batches.mjs";

function runBatch(files) {
  const result = spawnSync(process.execPath, ["--test", ...files], { stdio: "inherit" });
  if (result.error) throw result.error;
  return result.status ?? 1;
}

const files = readdirSync(new URL("../tests", import.meta.url))
  .filter((name) => name.endsWith(".test.mjs"))
  .sort()
  .map((name) => `tests/${name}`);

process.exitCode = runTestBatches(files, process.platform, runBatch);
