import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import sharp from "sharp";
import { ffmpeg } from "../scripts/lib/ffmpeg.mjs";
import { executeRender } from "../scripts/render.mjs";
import { reviewTimes, reviewWarnings } from "../scripts/lib/review.mjs";

test("review checks distinguish timeline gaps, focus, and missing evidence", () => {
  const events = [{ t: 0, tEnd: 1500 }, { t: 4600, action: "click" }];
  const options = { events, durationMs: 5500, browser: true, captionsUnavailable: true,
    results: [{ layout: "landscape", gif: { withinTarget: false }, cropped: [500] }] };
  assert.deepEqual(reviewWarnings(options).map(w => w.code), [
    "GIF_SIZE_EXCEEDED", "FOCUS_TARGET_CROPPED", "FINAL_HOLD_TOO_SHORT",
    "LONG_ACTION_GAP", "MISSING_RESULT_FOCUS", "CAPTIONS_UNAVAILABLE",
  ]);
  events[1] = { t: 4500, action: "focus" };
  assert.equal(reviewWarnings(options).length, 3);
  assert.deepEqual(reviewTimes([], 0), [0]);
  assert.deepEqual(reviewTimes([], 70), [0, 70]);
  const times = reviewTimes(events, 7000);
  assert.ok(times.includes(4950) && times.length <= 6 && times.at(-1) === 7000);
});

test("review sheets use encoded GIFs, protect local files and switch modes atomically", { timeout: 120000 }, async t => {
  const out = await mkdtemp(path.join(os.tmpdir(), "tabretake-review-"));
  t.after(() => rm(out, { recursive: true, force: true }));
  const config = path.join(out, "story.json");
  await ffmpeg(["-f", "lavfi", "-i", "testsrc2=size=320x180:rate=30:duration=0.7", "-c:v", "libx264", path.join(out, "private.mp4")]);
  await writeFile(config, JSON.stringify({ video: "private.mp4", marks: [{ t: 0.2, label: "secret", caption: "private" }] }));
  const render = opts => executeRender({ config, out, "no-captions": true, ...opts }, { reporter: { log() {}, warn() {} } });
  const file = name => path.join(out, name);
  const read = name => readFile(file(name), "utf8");
  await writeFile(file("report.json"), "unrelated");
  await assert.rejects(render({ readme: true }), { code: "OUTPUT_CONFLICT" });
  assert.equal(await read("report.json"), "unrelated");
  assert.deepEqual((await readdir(out)).filter(f => /demo|take|review/.test(f)), []);
  await rm(file("report.json"));
  const { summary } = await render({ readme: true, vertical: true });
  const json = await read("report.json");
  assert.doesNotMatch(json, /private|secret|:\\|\/tmp\//);
  const report = JSON.parse(json);
  assert.deepEqual(summary.readme, report.readme);
  assert.equal(report.readme.gifBytes, (await stat(file("demo.gif"))).size);
  assert.equal(report.readme.width, 320);
  assert.equal(report.reviews.length, 2);
  assert.match(await read("embed.md"), /\.\/demo\.gif/);
  for (const review of report.reviews) {
    assert.ok(review.timesMs.length >= 2);
    const gif = summary.artifacts.find(a => a.kind === "gif" && a.layout === review.layout);
    const { delay } = await sharp(await readFile(gif.path)).metadata();
    assert.equal(review.timesMs.at(-1), delay.slice(0, -1).reduce((sum, ms) => sum + ms, 0));
    assert.ok((await stat(file(review.path))).size > 100);
  }
  const previous = await read("last-success.json");
  await assert.rejects(render({ readme: true, "max-size": "0.001KB" }), { code: "GIF_SIZE_EXCEEDED" });
  assert.equal(await read("last-success.json"), previous);
  assert.equal(await read("report.json"), json);
  await render({ "no-gif": true });
  assert.deepEqual((await readdir(out)).filter(f => /review|report|embed|\.gif$/.test(f)), []);
  assert.ok((await stat(config)).isFile());
});
