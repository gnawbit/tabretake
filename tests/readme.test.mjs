import assert from "node:assert/strict";
import test from "node:test";
import { parseCommand, parseSize } from "../scripts/lib/options.mjs";
import { captureReplayCommand } from "../scripts/lib/replay-command.mjs";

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
