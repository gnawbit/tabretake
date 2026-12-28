import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { commandOptions } from "../scripts/lib/options.mjs";
import { storyArgs } from "../.github/retake.mjs";

test("composite action treats paths as data and rejects invalid flags and outside files", t => {
  const root = mkdtempSync(join(tmpdir(), "action-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const workspace = join(root, "repo");
  mkdirSync(workspace);
  writeFileSync(join(root, "outside.json"), "{}");
  const story = "app $(echo).json";
  writeFileSync(join(workspace, story), "{}");
  const args = storyArgs(workspace, story, "true", "false");
  for (const arg of args.filter(a => a.startsWith("--"))) assert.ok(commandOptions.run[arg.slice(2)]);
  assert.ok(args[2].endsWith(story));
  assert.deepEqual(args.slice(3), ["--json", "--readme"]);
  assert.deepEqual(storyArgs(workspace, story, "false", "true").slice(4), ["--vertical"]);
  for (const path of ["", ".", "../outside.json", join(root, "outside.json")]) {
    assert.throws(() => storyArgs(workspace, path, "true", "true"), /workspace/);
  }
  assert.throws(() => storyArgs(workspace, story, "true", "--login"), /expects/);
});
