import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import sharp from "sharp";
import { ffmpeg } from "../scripts/lib/ffmpeg.mjs";
import { executeRender } from "../scripts/render.mjs";
import { reviewTimes, reviewWarnings } from "../scripts/lib/review.mjs";
import { changedBands, visualResult } from "../scripts/lib/visual-result.mjs";

test("visual focus rejects noise, motion, blank removals and broad or scattered changes", () => {
  const blank = Buffer.alloc(144 * 256, 255);
  const changed = (...rows) => {
    const frame = Buffer.from(blank);
    for (const [y, height, width] of rows) {
      for (let i = y; i < y + height; i++) frame.fill(0, i * 144, i * 144 + width);
    }
    return frame;
  };
  for (const frame of [blank, changed([20, 4, 4]), changed([10, 230, 70]),
    changed([10, 15, 40], [90, 15, 40], [190, 15, 40])]) {
    assert.equal(changedBands(blank, frame, frame), undefined);
  }
  const panel = changed([45, 40, 50]);
  assert.equal(changedBands(panel, blank, blank), undefined);
  assert.equal(changedBands(blank, panel, changed([55, 40, 50])), undefined);
  assert.equal(changedBands(blank, panel, Buffer.alloc(0)), undefined);
});

test("caption font warnings identify the first visible hold without exposing its text", async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "tabretake-caption-fonts-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await ffmpeg(["-f", "lavfi", "-i", "color=white:size=320x180:rate=30:duration=1",
    "-c:v", "libx264", path.join(dir, "source.mp4")]);
  const config = path.join(dir, "record.json");
  const caption = "Private 保存 완료";
  await writeFile(config, JSON.stringify({ video: "source.mp4", events: [
    { t: 0, caption }, { t: 0, caption: "Start" }, { t: 300, caption }, { t: 600, caption },
  ] }));
  const render = options => executeRender({ config, out: dir, vertical: true, ...options },
    { reporter: { log() {}, warn() {} } });
  const { summary } = await render({ readme: true });
  const warnings = summary.warnings.filter(w => w.code === "FONT_FALLBACK");
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].timeMs, 300);
  assert.ok(["mixed-scripts", "missing-korean-font", "missing-cjk-font"].includes(warnings[0].reason));
  const report = await readFile(path.join(dir, "report.json"), "utf8");
  assert.doesNotMatch(report, /Private|保存|완료/);
  assert.deepEqual(JSON.parse(report).warnings, summary.warnings);
  const hidden = await render({ "no-captions": true, "no-gif": true });
  assert.equal(hidden.summary.warnings, undefined);
});

test("visual focus ignores a ticking counter and a dismissed panel beside unchanged text", () => {
  const blank = Buffer.alloc(144 * 256, 255);
  const block = (frame, x, y, width) => {
    const next = Buffer.from(frame);
    for (let row = y; row < y + 14; row++) next.fill(0, row * 144 + x, row * 144 + x + width);
    return next;
  };
  const label = block(blank, 5, 30, 14);
  assert.equal(changedBands(block(label, 64, 30, 60), label, label), undefined);
  const counter = block(blank, 15, 50, 12);
  const tick = block(counter, 28, 50, 6);
  assert.equal(changedBands(blank, counter, tick), undefined);
  const result = frame => block(frame, 15, 180, 35);
  assert.deepEqual(changedBands(blank, result(counter), result(tick)),
    changedBands(blank, result(blank), result(blank)));
  assert.ok(changedBands(blank, result(blank), result(blank))[0].top > 0.6);
});

test("visual focus samples the middle of a repeating loading animation", async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "tabretake-loader-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const video = path.join(dir, "busy.mp4");
  await ffmpeg(["-f", "lavfi", "-i", "color=white:size=288x512:rate=30:duration=3",
    "-vf", "drawbox=40:60:38:28:black:fill:enable='gte(t,1.2)',drawbox=80:60:14:28:black:fill:enable='between(t,2,2.5)'",
    "-c:v", "libx264", video]);
  const record = { config: { steps: [{ action: "click" }] }, events: [{ action: "click", t: 600, tEnd: 800 }] };
  assert.equal(await visualResult(record, video, 0.5, 2.5), undefined);
  // A long hold requires new seeks. Keep the original video offset throughout.
  const long = path.join(dir, "long.mp4");
  await ffmpeg(["-f", "lavfi", "-i", "color=white:size=144x256:rate=10:duration=13",
    "-vf", "drawbox=20:30:28:18:black:fill:enable='gte(t,1.2)'", "-c:v", "libx264", long]);
  assert.equal((await visualResult(record, long, 0.5, 12.5)).bands.length, 1);
  assert.equal(await visualResult(record, long, 0.5, 16), undefined);
});

test("render finds two settled changes in a saved phone take and respects focus overrides", { timeout: 60000 }, async t => {
  const out = await mkdtemp(path.join(os.tmpdir(), "tabretake-visual-"));
  t.after(() => rm(out, { recursive: true, force: true }));
  const video = path.join(out, "take.mp4");
  await ffmpeg(["-f", "lavfi", "-i", "color=white:size=288x512:rate=30:duration=3",
    "-vf", "drawbox=40:60:84:28:black:fill:enable='gte(t,1.2)',drawbox=20:380:160:40:black:fill:enable='gte(t,1.2)'",
    "-c:v", "libx264", video]);
  const events = [{ action: "click", t: 0, x: 30, y: 42 }, { action: "click", t: 600, tEnd: 800, x: 240, y: 470 }];
  const steps = events.map(() => ({ action: "click", selector: "button" }));
  const record = { video: "take.mp4", config: { steps }, videoOffset: 0.5, duration: 2.5, events };
  const config = path.join(out, "record.json");
  await writeFile(config, JSON.stringify(record));
  const { summary } = await executeRender({ config, out, vertical: true, readme: true },
    { reporter: { log() {}, warn() {} } });
  assert.equal(summary.reviews.length, 2);
  for (const review of summary.reviews) {
    const { start, bands } = review.visualFocus;
    assert.equal(start, 1.35);
    assert.equal(bands.length, 2);
    assert.ok(bands[0].top < 60 / 512 && bands[1].bottom > 420 / 512);
  }
  assert.ok(!summary.warnings.some(w => w.code === "MISSING_RESULT_FOCUS"));
  const pixels = await sharp(path.join(out, "poster-9x16.png")).greyscale().raw().toBuffer();
  const at = (x, y) => pixels[y * 1080 + x];
  // The two black marks are near opposite edges, with white beside them.
  // The unchanged middle should be shaded in the actual encoded poster.
  assert.ok(at(200, 270) < 30 && at(200, 1500) < 30);
  assert.ok(at(860, 270) > 235 && at(860, 1500) > 235);
  assert.ok(at(860, 920) > 140 && at(860, 920) < 215);
  assert.deepEqual(JSON.parse(await readFile(config, "utf8")), record);
  assert.equal(await visualResult(record, video, 0.5, 1.5), undefined);
  steps[1].zoom = false;
  assert.equal(await visualResult(record, video, 0.5, 2.5), undefined);
  delete steps[1].zoom;
  events.unshift({ action: "focus", t: 0 });
  assert.equal(await visualResult(record, video, 0.5, 2.5), undefined);
});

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

test("readme render from story config without --out respects raw.out and protects unrelated report.json", { timeout: 120000 }, async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "tabretake-review-raw-out-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const targetOut = path.join(dir, "custom-readme-out");
  await writeFile(path.join(dir, "story.json"), JSON.stringify({
    url: "https://example.com",
    out: targetOut,
    steps: [{ action: "wait", ms: 10 }],
  }));
  await mkdir(targetOut, { recursive: true });
  await ffmpeg(["-f", "lavfi", "-i", "testsrc2=size=320x180:rate=30:duration=0.6", "-c:v", "libvpx", path.join(targetOut, "recording.webm")]);
  await writeFile(path.join(targetOut, "record.json"), JSON.stringify({ video: "recording.webm", events: [] }));
  await writeFile(path.join(targetOut, "report.json"), "unrelated-report");

  await assert.rejects(
    executeRender({ config: path.join(dir, "story.json"), readme: true, "no-captions": true }, { reporter: { log() {}, warn() {} } }),
    { code: "OUTPUT_CONFLICT" },
  );
  assert.equal(await readFile(path.join(targetOut, "report.json"), "utf8"), "unrelated-report");

  await rm(path.join(targetOut, "report.json"));
  const { summary } = await executeRender(
    { config: path.join(dir, "story.json"), readme: true, "no-captions": true },
    { reporter: { log() {}, warn() {} } },
  );
  assert.ok((await stat(path.join(targetOut, "review.png"))).size > 100);
  assert.ok((await stat(path.join(targetOut, "report.json"))).size > 20);
  assert.ok(summary.artifacts.some(a => a.path === path.join(targetOut, "review.png")));
});

test("result-driven README review maps explicit waitFor checkpoints to landscape and portrait tiles and warns on short holds", { timeout: 120000 }, async t => {
  const out = await mkdtemp(path.join(os.tmpdir(), "tabretake-result-review-"));
  t.after(() => rm(out, { recursive: true, force: true }));
  const source = path.join(out, "phases.mp4");
  // 0.0-1.0s red (before result), 1.0-2.6s green (observed UI result)
  await ffmpeg([
    "-f", "lavfi", "-i", "color=c=red:s=320x180:r=30:d=1.0",
    "-f", "lavfi", "-i", "color=c=green:s=320x180:r=30:d=1.6",
    "-filter_complex", "[0:v][1:v]concat=n=2:v=1:a=0[v]",
    "-map", "[v]", "-c:v", "libx264", "-pix_fmt", "yuv420p", source,
  ]);

  const configPath = path.join(out, "record.json");
  const baseRecord = {
    video: "phases.mp4",
    duration: 2.6,
    config: {
      url: "https://example.com",
      steps: [
        { id: "intro_wait", action: "wait", ms: 200 },
        { id: "click_save", action: "click", selector: "#save" },
        { action: "waitFor", selector: "#spinner-gone" },
        { id: "saved_state", action: "waitFor", text: "Saved", changed: true },
      ],
    },
    events: [{ stepId: "click_save", action: "click", t: 320, tEnd: 450, x: 160, y: 90, zoom: false }],
    checkpoints: [
      { stepId: "intro_wait", action: "wait", t: 200 },
      { stepId: "saved_state", action: "waitFor", sinceT: 310, t: 1120, changed: true },
    ],
  };
  await writeFile(configPath, JSON.stringify(baseRecord));

  const { summary } = await executeRender(
    { config: configPath, out, readme: true, vertical: true, "no-captions": true },
    { reporter: { log() {}, warn() {} } },
  );
  const report = JSON.parse(await readFile(path.join(out, "report.json"), "utf8"));
  assert.equal(report.results.length, 1, "ordinary wait checkpoints must not be treated as explicit result markers");
  const marker = report.results[0];
  assert.equal(marker.stepId, "saved_state");
  assert.equal(marker.kind, "observed_wait_condition");
  assert.equal(marker.observedAtMs, 1120);
  assert.equal(marker.sinceT, 310);
  assert.equal(marker.changed, true);
  assert.ok(marker.holdMs >= 1400);
  assert.deepEqual(summary.results, report.results);
  assert.ok(!report.warnings.some(w => w.code === "RESULT_HOLD_TOO_SHORT"));

  // Verify both landscape review.png and vertical review-9x16.png tiles at marker.frames.<layout> actually show green post-result content!
  for (const layout of ["landscape", "vertical"]) {
    const loc = marker.frames[layout];
    assert.ok(loc, `missing frame mapping for ${layout}`);
    assert.ok(loc.reviewTimeMs >= 1120, `${layout} reviewTimeMs (${loc.reviewTimeMs}) must not precede observedAtMs`);
    const reviewSheet = await readFile(path.join(out, loc.path));
    const revEntry = report.reviews.find(r => r.layout === layout);
    assert.equal(revEntry.timesMs[0], 0, "must preserve opening frame");
    assert.equal(revEntry.timesMs[loc.frameIndex], loc.reviewTimeMs);

    // Sample center pixel of the mapped tile (center of the frame is inside the video content in both 16:9 and 9:16 card)
    const cx = loc.tile.x + Math.floor(loc.tile.width / 2);
    const cy = loc.tile.y + Math.floor(loc.tile.height / 2);
    const px = await sharp(reviewSheet).extract({ left: cx, top: cy, width: 1, height: 1 }).removeAlpha().raw().toBuffer();
    assert.ok(px[1] > 120 && px[0] < 70, `${layout} tile pixel at (${cx},${cy}) expected green result frame, got rgb(${[...px]})`);

    // Opening frame (tile 0) must still show pre-result red
    const openPx = await sharp(reviewSheet)
      .extract({ left: Math.floor(loc.tile.width / 2), top: Math.floor(loc.tile.height / 2), width: 1, height: 1 })
      .removeAlpha()
      .raw()
      .toBuffer();
    assert.ok(openPx[0] > 120 && openPx[1] < 70, `${layout} opening tile expected red pre-result frame, got rgb(${[...openPx]})`);
  }

  // Portrait outro covering the result early triggers actionable render-only guidance
  const outroRecord = {
    ...baseRecord,
    config: {
      ...baseRecord.config,
      vertical: { outro: { lines: ["Try now"], seconds: 1.2 } },
    },
  };
  await writeFile(configPath, JSON.stringify(outroRecord));
  const outroOut = path.join(out, "with-outro");
  const { summary: outroSummary } = await executeRender(
    { config: configPath, out: outroOut, readme: true, vertical: true },
    { reporter: { log() {}, warn() {} } },
  );
  const outroWarn = outroSummary.warnings.find(w => w.code === "RESULT_HOLD_TOO_SHORT");
  assert.ok(outroWarn);
  assert.equal(outroWarn.layout, "vertical");
  assert.equal(outroWarn.stepId, "saved_state");
  assert.equal(outroWarn.reason, "covered_by_outro");
  assert.match(outroWarn.hint, /re-render record\.json/i);

  // Unit warning checks for short clip tail and next-action interruption
  const shortClipWarnings = reviewWarnings({
    events: baseRecord.events,
    durationMs: 1500,
    results: [{ layout: "landscape", gif: { withinTarget: true }, cropped: [] }],
    browser: true,
    checkpoints: baseRecord.checkpoints,
  });
  const shortClip = shortClipWarnings.find(w => w.code === "RESULT_HOLD_TOO_SHORT");
  assert.equal(shortClip?.reason, "clip_end_too_soon");
  assert.match(shortClip?.hint || "", /tail/i);

  const interruptedWarnings = reviewWarnings({
    events: [...baseRecord.events, { action: "click", t: 1450, tEnd: 1550 }],
    durationMs: 2600,
    results: [{ layout: "landscape", gif: { withinTarget: true }, cropped: [] }],
    browser: true,
    checkpoints: baseRecord.checkpoints,
  });
  const interrupted = interruptedWarnings.find(w => w.code === "RESULT_HOLD_TOO_SHORT");
  assert.equal(interrupted?.reason, "interrupted_by_next_action");
  assert.match(interrupted?.hint || "", /before the next action/i);
});
