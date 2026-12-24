import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { inspectConfig } from "../scripts/lib/config.mjs";
import { executeRecord } from "../scripts/record.mjs";

async function fixture(t, html) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "tabretake-retake-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const server = createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end(html);
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const config = path.join(dir, "story.json");
  const out = path.join(dir, "take");
  const url = `http://127.0.0.1:${server.address().port}/`;
  return {
    out,
    async record(story, overrides = []) {
      await writeFile(config, JSON.stringify({
        url, viewport: { width: 640, height: 480 }, initialWait: 0, tail: 200, ...story,
      }));
      await executeRecord({ config, out, var: overrides }, { reporter: { log() {} } });
      return JSON.parse(await readFile(path.join(out, "record.json"), "utf8"));
    },
  };
}

test("step IDs are optional, unique across actions, and checked before navigation", async () => {
  const wait = { action: "wait", ms: 10 };
  const story = { url: "http://127.0.0.1:1", steps: [wait, wait] };
  assert.ok(inspectConfig(story).ok);
  for (const id of ["", " ", "a b", "{{name}}", 1]) {
    assert.equal(inspectConfig({ ...story, steps: [{ ...wait, id }] }).ok, false);
  }
  const duplicate = { ...story, steps: [{ ...wait, id: "next" }, { id: "next", action: "click", text: "Go" }] };
  assert.deepEqual(inspectConfig(duplicate).errors.map(e => e.path), ["/steps/1/id"]);
  assert.ok(inspectConfig({ video: "legacy.webm", events: [{ t: 0 }] }).ok);
  assert.equal(inspectConfig({ video: "a.webm", events: [{ t: 0, stepId: "go" }],
    checkpoints: [{ stepId: "go", action: "waitFor", t: 12 }] }).ok, false);
});

test("record keeps action IDs and a separate checkpoint before the waitFor pause", async t => {
  const app = await fixture(t, `<button onclick="setTimeout(() => document.querySelector('p').hidden=false, 350)">Save</button>
    <p hidden>Saved successfully</p>`);
  const take = await app.record({ steps: [
    { id: "intro", action: "wait", ms: 20 },
    { id: "save", action: "click", role: "button", name: "Save", pause: 0 },
    { id: "saved", action: "waitFor", text: "Saved successfully", pause: 500 },
  ] });
  assert.deepEqual(inspectConfig(take).errors, []);
  assert.deepEqual(take.events.map(e => e.stepId), ["save"]);
  assert.deepEqual(take.checkpoints.map(c => [c.stepId, c.action]), [["intro", "wait"], ["saved", "waitFor"]]);
  const saved = take.checkpoints[1].t;
  assert.ok(take.checkpoints[0].t <= take.events[0].t);
  assert.ok(saved >= take.events[0].tEnd);
  assert.ok(take.duration * 1000 - saved >= 480);
});
