import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { optimizeGif } from "../scripts/lib/gif.mjs";

test("GIF optimization respects first fit, smallest fallback and strict limits", async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "gif-budget-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "demo.gif");
  const attempt = (sizes, budget) => optimizeGif("source", file, 640, budget, async (_, output, options) => {
    assert.equal(options.width, 640);
    await writeFile(output, Buffer.alloc(sizes.shift()));
  });
  assert.equal((await attempt([10], 10)).attempts, 1);
  assert.equal((await attempt([11, 8], 10)).attempts, 2);
  await assert.rejects(attempt([15, 14, 13, 12, 16], 10), {
    code: "GIF_SIZE_EXCEEDED", budget: { targetBytes: 10, smallestBytes: 12 },
  });
  assert.equal((await stat(file)).size, 8);
  const soft = await attempt([2000009, 2000001, 2000003, 2000002, 2000004]);
  assert.equal(soft.withinTarget, false);
  assert.equal(soft.gifBytes, 2000001);
  for (const code of ["MEDIA_TIMEOUT", "MEDIA_FAILED"]) {
    await assert.rejects(optimizeGif("source", file, 1280, 1, async () => {
      throw Object.assign(new Error("encoder"), { code });
    }), { code });
  }
  assert.deepEqual(await readdir(dir), ["demo.gif"]);
});
