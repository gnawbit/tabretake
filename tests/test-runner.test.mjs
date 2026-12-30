import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { runTestBatches } from "../tools/test-batches.mjs";

const demo = "tests/demo.test.mjs";
const others = ["tests/browser.test.mjs", "tests/render.test.mjs"];
const files = [others[0], demo, others[1]];

function simulate(platform, paths, statuses = []) {
  const batches = [];
  const status = runTestBatches(paths, platform, (batch) => {
    batches.push(batch);
    return statuses[batches.length - 1] ?? 0;
  });
  return { batches, status };
}

test("macOS runs the installed demos alone and preserves failures from either batch", () => {
  const batches = [[demo], others];
  assert.deepEqual(simulate("darwin", files), { batches, status: 0 });
  assert.deepEqual(simulate("darwin", files, [1, 0]), { batches, status: 1 });
  assert.deepEqual(simulate("darwin", files, [0, 2]), { batches, status: 2 });
});

test("the runner keeps other platforms together and never invokes an empty file list", () => {
  for (const platform of ["linux", "win32"]) {
    assert.deepEqual(simulate(platform, files).batches, [files]);
  }
  assert.deepEqual(simulate("darwin", [demo]).batches, [[demo]]);
  assert.deepEqual(simulate("darwin", others).batches, [others]);
  assert.throws(() => simulate("darwin", []), /No test files/);
});

test("starting the runner through a linked checkout actually executes the tests", (t) => {
  const root = mkdtempSync(join(tmpdir(), "tabretake-runner-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, "project");
  mkdirSync(join(repo, "tools"), { recursive: true });
  mkdirSync(join(repo, "tests"));
  for (const name of ["test.mjs", "test-batches.mjs"]) {
    copyFileSync(new URL(`../tools/${name}`, import.meta.url), join(repo, "tools", name));
  }
  writeFileSync(join(repo, "tests", "sample.test.mjs"), 'import test from "node:test"; test("ran sample", () => {});');
  symlinkSync(repo, join(root, "linked"), process.platform === "win32" ? "junction" : "dir");
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const entry = join(root, "linked", "tools", "test.mjs");
  const output = execFileSync(process.execPath, [entry], { cwd: repo, env, encoding: "utf8" });
  assert.match(output, /ran sample/);
});
