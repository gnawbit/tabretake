import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { runPipeline } from "../scripts/run.mjs";
import { capture } from "../scripts/capture.mjs";
import { parseCommand, parseSize } from "../scripts/lib/options.mjs";
import { captureReplayCommand } from "../scripts/lib/replay-command.mjs";

test("README output conflicts fail before opening the browser or replaying actions", async t => {
  const out = await mkdtemp(path.join(os.tmpdir(), "tabretake-conflicts-"));
  t.after(() => rm(out, { recursive: true, force: true }));
  const url = "http://127.0.0.1:1/";
  const config = path.join(out, "demo.json");
  const story = file => writeFile(config, JSON.stringify({ url, steps: [
    { action: "click", selector: "button" }, { action: "screenshot", file },
  ] }));
  const options = { config, out, readme: true };
  await story("shots/../review.png");
  await assert.rejects(runPipeline(options), { code: "OUTPUT_CONFLICT", message: /screenshot/ });
  await story("review-9x16.png");
  await assert.rejects(runPipeline({ ...options, vertical: true }), { code: "OUTPUT_CONFLICT" });
  await writeFile(path.join(out, "report.json"), "unrelated");
  await assert.rejects(runPipeline(options), { code: "OUTPUT_CONFLICT", message: /report.json/ });
  await assert.rejects(capture(["--url", url, "--readme", "--run", "--media-out", out,
    "--out", path.join(out, "capture.json")]), { code: "OUTPUT_CONFLICT" });
  assert.equal(await readFile(path.join(out, "report.json"), "utf8"), "unrelated");
});

test("README size limits use exact decimal and binary units", () => {
  for (const [value, bytes] of [["1.001KB", 1001], ["2 MB", 2000000], ["1.5MiB", 1572864], ["0.1kib", 102]]) {
    assert.equal(parseSize(value), bytes);
  }
  for (const invalid of ["-1KB", "0MB", "0.0001KB", "12", "1e3KB", "5GB", "90071992547410MB", ""]) {
    assert.throws(() => parseSize(invalid), { code: "INVALID_CONFIG" });
  }
});

test("README options are validated before capture and survive replay and render recovery", () => {
  for (const command of ["run", "render", "capture"]) {
    const prefix = command === "capture" ? ["--run"] : [];
    for (const args of [["--max-size", "2MB"], ["--readme", "--no-gif"], ["--readme", "--max-size", "0MB"]]) {
      assert.throws(() => parseCommand(command, [...prefix, ...args]), { code: "INVALID_CONFIG" });
    }
    const flags = ["--readme", "--max-size", "2MB"];
    const { values } = parseCommand(command, [...prefix, ...flags]);
    for (const input of [{ storyPath: "demo.json" }, { recordPath: "record.json" }]) {
      const { args } = captureReplayCommand(values, input);
      assert.deepEqual(args.slice(-3), flags);
    }
  }
  assert.throws(() => parseCommand("capture", ["--readme"]), { code: "INVALID_CONFIG" });
});
