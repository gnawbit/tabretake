import assert from "node:assert/strict";
import test from "node:test";
import { runTests } from "../tools/test.mjs";

const demo = "tests/demo.test.mjs";
const others = ["tests/browser.test.mjs", "tests/render.test.mjs"];
const files = [others[0], demo, others[1]];

function simulate(platform, paths, statuses = []) {
  const batches = [];
  const status = runTests(paths, platform, (batch) => {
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
