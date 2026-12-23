import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import sharp from "sharp";
import { buildCameraFilter, planCamera } from "../scripts/lib/camera.mjs";
import { ffmpeg } from "../scripts/lib/ffmpeg.mjs";
import { verticalLayout } from "../scripts/render.mjs";

test("default phone layout fits the canvas without cropping or discarding requested chrome", () => {
  const browserLayout = (w, h, frame, vertical) => verticalLayout(w, h, frame, vertical, true);
  assert.ok(verticalLayout(1080, 1920).title);
  for (const [videoW, videoH] of [[1080, 1920], [780, 1688], [768, 1024]]) {
    const { content, fullscreen } = browserLayout(videoW, videoH);
    assert.ok(fullscreen);
    assert.ok(content.w === 1080 || content.h === 1920);
    assert.ok(content.x >= 0 && content.y >= 0);
    assert.ok(Math.abs(content.w - content.h * videoW / videoH) <= 1);
  }
  for (const vertical of [{ layout: "card" }, { titleLines: ["Title"] }, { cta: "Open" }]) {
    assert.ok(browserLayout(1080, 1920, "auto", vertical).title);
  }
  assert.ok(browserLayout(1080, 1920, "phone").title);
  assert.ok(browserLayout(1920, 1080).title);
  assert.equal(browserLayout(780, 1688, "auto", { layout: "fullscreen" }).content.w, 1080);
});

test("old portrait cards reserve room for the address bar, title and subtitle", () => {
  const vertical = { layout: "card", titleLines: ["Schedule", "Saved"], titleSize: 64, subtitle: "Preview" };
  for (const frame of ["auto", "browser", "phone"]) {
    const { title, content, caption, frame: box } = verticalLayout(780, 1688, frame, vertical, true);
    assert.ok(title);
    assert.ok(box.y >= 250 + 2 * (64 + 18) + 8 + 26 + 12);
    assert.ok(box.y + box.h <= caption.y - 12);
    if (frame === "browser") assert.equal(content.y - box.y, 52);
    assert.ok(Math.abs(content.w - content.h * 780 / 1688) <= 2);
  }
  const legacy = verticalLayout(1080, 1920);
  assert.deepEqual(verticalLayout(1080, 1920, "auto", { layout: "card" }, true), legacy);
  assert.deepEqual(verticalLayout(1080, 1920, "auto", { titleY: 1650 }, true).content, legacy.content);
});

test("default camera holds nearby controls but follows a clipped control or deliberate shot", () => {
  const first = { t: 100, action: "click", x: 1100, y: 340 };
  const next = { t: 1200, action: "click", x: 1060, y: 378 };
  const source = { videoW: 1280, videoH: 720, contentW: 1280, contentH: 720,
    durationSec: 4, events: [first, next] };
  for (const readme of [true, false]) {
    assert.equal(planCamera({ ...source, readme }).moves.length, 1);
  }
  for (const change of [
    { x: 80 }, { action: "mark" }, { action: "focus" }, { zoom: false },
    { focusBounds: { x: 870, y: 350, width: 390, height: 56 } },
  ]) assert.equal(planCamera({ ...source, events: [first, { ...next, ...change }] }).moves.length, 2);
  for (const override of [{ transition: 0 }, { transition: 0.5 }, { explicitZoom: true }]) {
    assert.equal(planCamera({ ...source, ...override }).moves.length, 2);
  }
});

test("long default pans use spare time without moving the next shot or shortening the final hold", () => {
  const events = [{ t: 0, action: "click", x: 1100, y: 360 },
    { t: 1200, action: "focus", x: 210, y: 360 }];
  const source = { videoW: 1280, videoH: 720, contentW: 1280, contentH: 720, durationSec: 4, events };
  const pan = opts => planCamera({ ...source, ...opts }).moves[1];
  assert.ok(pan().duration > 0.45 && pan().duration <= 0.6);
  assert.equal(pan({ transition: 0.35 }).duration, 0.35);
  assert.equal(pan({ durationSec: 2.05 }).duration, 0.35);
  assert.ok(pan({ events: [...events, { ...events[0], t: 1600 }] }).duration <= 0.401);
  const camera = buildCameraFilter(source);
  assert.ok(camera.project(events[1], 1.55).x < camera.project(events[1], 1.9).x);
});

test("a zoom anchored at the right edge stays there even when interrupted", () => {
  const edge = { x: 640, y: 180 };
  const source = { videoW: 640, videoH: 360, contentW: 640, contentH: 360, durationSec: 2,
    zoom: 2, transition: 0.6, events: [{ t: 0, action: "focus", ...edge }, { t: 300, zoom: false }] };
  const camera = buildCameraFilter(source);
  for (const seconds of [0, 0.15, 0.299, 0.3, 0.6, 0.95]) {
    assert.ok(Math.abs(camera.project(edge, seconds).x - 640) < 0.01);
  }
});

test("README stabilizes rapid nearby actions but preserves focus, marks, cuts and distant moves", () => {
  const options = {
    videoW: 800, videoH: 400, contentW: 400, contentH: 200, durationSec: 3, zoom: 2,
    events: ["click", "type", "type", "click", "focus", "click", "mark", "press", "type"].map((action, i) => ({
      action, t: i * 150, x: i < 3 ? 210 + i * 10 : 760, y: 200, zoom: i !== 7,
    })),
  };
  assert.equal(buildCameraFilter(options).moves.length, 9);
  const { moves } = buildCameraFilter({ ...options, readme: true });
  assert.deepEqual(moves.map(m => m.start), [0, 0.45, 0.6, 0.75, 0.9, 1.05, 1.2]);
  assert.equal(moves[5].to.z, 1);
});

test("README holds a nearby menu through selection without delaying other cuts", () => {
  const first = { action: "click", t: 0, tEnd: 420, x: 760, y: 360 };
  const option = { action: "click", t: 850, tEnd: 1350, x: 750, y: 220, zoom: false };
  const next = { action: "focus", t: 2100, x: 20, y: 30 };
  const start = (step = {}, config = {}) => buildCameraFilter({
    videoW: 1600, videoH: 800, scale: 2, contentW: 800, contentH: 400, durationSec: 3,
    readme: true, events: [first, { ...option, ...step }, next], ...config,
  }).moves[1].start;
  assert.equal(start(), 1.35);
  assert.equal(start({ action: "select" }), 1.35);
  assert.equal(start({ x: 10 }), 0.85);
  assert.equal(start({ tEnd: 2000 }), 0.85);
  assert.equal(start({ action: "focus" }), 0.85);
  assert.equal(start({}, { transition: 0 }), 0.85);
  assert.equal(start({}, { readme: false }), 0.85);
});

test("default exports and README fit wide HiDPI results and report explicit crops", () => {
  const options = {
    videoW: 1600, videoH: 800, scale: 2, contentW: 800, contentH: 400, durationSec: 2,
    events: [{ t: 200, action: "focus", x: 400, y: 150, focusBounds: { x: 10, y: 100, width: 780, height: 100 } }],
  };
  for (const readme of [false, true]) {
    const fit = buildCameraFilter({ ...options, readme });
    assert.equal(fit.moves[0].to.z, 1);
    assert.deepEqual(fit.cropped, []);
    const explicit = buildCameraFilter({ ...options, readme, explicitZoom: true, zoom: 2 });
    assert.equal(explicit.moves[0].to.z, 2);
    assert.deepEqual(explicit.cropped, [200]);
  }
});

test("portrait phone actions keep context and focus fits the result row", () => {
  const source = {
    videoW: 780, videoH: 1440, scale: 2, contentW: 1080, contentH: 1920, portrait: true, durationSec: 3,
    events: [
      { action: "click", t: 0, x: 195, y: 450 },
      { action: "focus", t: 900, x: 195, y: 150, focusBounds: { x: 25, y: 120, width: 340, height: 60 } },
      { action: "focus", t: 1800, x: 195, y: 150 },
    ],
  };
  const { moves, cropped, baseZoom } = planCamera(source);
  assert.equal(moves[0].to.z, baseZoom);
  assert.equal(moves[1].to.z, baseZoom);
  assert.equal(moves[2].to.z, 1.28 * baseZoom);
  assert.deepEqual(cropped, []);
  assert.equal(planCamera({ ...source, explicitZoom: true, zoom: 1.6 }).moves[0].to.z, 1.6 * baseZoom);
  const landscape = { ...source, portrait: false, contentW: 486, contentH: 864 };
  for (const readme of [true, false]) {
    const camera = planCamera({ ...landscape, readme });
    assert.equal(camera.moves[0].to.z, camera.baseZoom);
    assert.ok(camera.moves.at(-1).to.z > camera.baseZoom);
  }
  assert.ok(planCamera({ ...landscape, explicitZoom: true }).moves[0].to.z > baseZoom);
  assert.equal(planCamera({ ...source, events: [{ ...source.events[0], action: "mark" }] }).moves[0].to.z, 1.28 * baseZoom);
  assert.deepEqual(planCamera({ ...source, videoW: 2560, videoH: 800 }).cropped, [900]);
});

test("portrait cards keep compact two-column pages in view at either recording scale", () => {
  for (const scale of [1, 2]) {
    const options = {
      videoW: 850 * scale, videoH: 640 * scale, scale, contentW: 1000, contentH: 752,
      portrait: true, durationSec: 2, focusZoom: 1.8,
      events: [
        { t: 100, action: "select", x: 664, y: 204 },
        { t: 900, action: "focus", x: 130, y: 120, focusBounds: { x: 30, y: 100, width: 200, height: 40 } },
        { t: 1400, action: "focus", x: 300, y: 120, focusBounds: { x: 30, y: 100, width: 540, height: 40 } },
      ],
    };
    const { moves, baseZoom } = planCamera(options);
    assert.equal(moves[0].to.z, baseZoom);
    assert.equal(moves[1].to.z, baseZoom * 1.8);
    assert.ok(moves[2].to.z > baseZoom * 1.28 && moves[2].to.z < baseZoom * 1.8);
    const desktop = planCamera({ ...options, videoW: 1440 * scale, videoH: 1080 * scale });
    assert.equal(desktop.moves[0].to.z, desktop.baseZoom * 1.28);
  }
});

function marker(frames, index, width = 320, height = 180) {
  const frame = frames.subarray(index * width * height * 3, (index + 1) * width * height * 3);
  let minX = width, maxX = -1, minY = height, maxY = -1;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 3;
      if (frame[i + 1] > 180 && frame[i] < 80 && frame[i + 2] < 80) {
        minX = Math.min(minX, x); maxX = Math.max(maxX, x);
        minY = Math.min(minY, y); maxY = Math.max(maxY, y);
      }
    }
  }
  assert.ok(maxX >= minX, `marker missing at frame ${index}`);
  return { x: (minX + maxX) / 2, w: maxX - minX + 1, h: maxY - minY + 1 };
}

test("camera can magnify focus separately from clicks and restore overview", () => {
  const { moves, filter } = buildCameraFilter({
    events: [
      { t: 200, action: "click", x: 160, y: 90 },
      { t: 600, action: "focus", x: 160, y: 90 },
      { t: 1000, action: "focus", zoom: false },
    ],
    zoom: 1, focusZoom: 1.8, durationSec: 2, videoW: 320, videoH: 180, contentW: 320, contentH: 180,
  });
  assert.deepEqual(moves.map((move) => move.to.z), [1, 1.8, 1]);
  assert.match(filter, /zoompan=/);
});

test("default portrait focus fits the visible element bounds at device scale", () => {
  const bounds = { x: 45, y: 150, width: 870, height: 280 };
  const events = [
    { t: 100, action: "focus", x: 480, y: 290, focusBounds: bounds },
    { t: 300, action: "focus", x: 170, y: 160, focusBounds: { x: 60, y: 140, width: 220, height: 40 } },
    { t: 500, action: "focus", x: 480, y: 290 },
  ];
  const source = { events, durationSec: 1, videoW: 2560, videoH: 1600, contentW: 640, contentH: 400, scale: 2 };
  const [wide, narrow, legacy] = buildCameraFilter({ ...source, focusZoom: 1.8 }).moves.map((move) => move.to);
  assert.ok(wide.z > 1 && wide.z < 1.8);
  assert.ok(wide.x - 640 / wide.z <= bounds.x);
  assert.ok(wide.x + 640 / wide.z >= bounds.x + bounds.width);
  assert.equal(narrow.z, 1.8);
  assert.equal(legacy.z, 1.8);
  assert.equal(buildCameraFilter({ ...source, zoom: 2, explicitZoom: true }).moves[0].to.z, 2);
});

test("camera eases into a click and back without cutting time", { timeout: 60000 }, async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "tabretake-camera-"));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const input = path.join(temp, "input.png");
  await sharp(Buffer.from('<svg width="320" height="180"><rect width="320" height="180" fill="#444"/><rect x="240" y="80" width="20" height="20" fill="#00ff00"/></svg>'))
    .png().toFile(input);
  const draw = async (events, transition, file) => {
    const camera = buildCameraFilter({ events, transition, zoom: 2, durationSec: 2,
      videoW: 320, videoH: 180, contentW: 320, contentH: 180 });
    const out = path.join(temp, file);
    await ffmpeg(["-loop", "1", "-framerate", "30", "-i", input,
      "-vf", camera.filter, "-pix_fmt", "rgb24", "-f", "rawvideo", out]);
    const frames = await readFile(out);
    assert.equal(frames.length, 60 * 320 * 180 * 3, "no timeline frames may be dropped or duplicated");
    return frames;
  };
  const events = [{ t: 500, x: 250, y: 90 }, { t: 1400, zoom: false }];
  const frames = await draw(events, 0.35, "smooth.rgb");
  const before = marker(frames, 14);
  const at = marker(frames, 15);
  const middle = marker(frames, 20);
  const focused = marker(frames, 27);
  const restored = marker(frames, 57);
  assert.ok(Math.abs(at.w - before.w) <= 1, "click must not instantly change the crop");
  assert.ok(middle.w > before.w + 3 && middle.w < focused.w - 3, "zoom must have intermediate frames");
  assert.ok(middle.x < before.x && middle.x > focused.x, "camera must move toward the clicked region");
  assert.ok(Math.abs(restored.w - before.w) <= 1 && Math.abs(restored.x - before.x) <= 1, "zoom:false must return to overview");

  const instant = await draw(events, 0, "instant.rgb");
  assert.ok(marker(instant, 15).w > before.w * 1.8, "zero duration must opt out of easing");

  const rapid = await draw([{ t: 500, x: 250, y: 90 }, { t: 650, zoom: false }], 0.35, "rapid.rgb");
  assert.ok(Math.abs(marker(rapid, 20).w - marker(rapid, 19).w) < 4, "an interrupted transition must continue from its current scale");

  const edge = await draw([{ t: 500, x: 320, y: 90 }], 0.4, "edge.rgb");
  const midpoint = (marker(edge, 15).x + marker(edge, 27).x) / 2;
  assert.ok(Math.abs(marker(edge, 21).x - midpoint) < 2, "zoom and pan must reach the screen midpoint together");
});

test("camera preserves shapes when the source aspect ratio differs", { timeout: 60000 }, async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "tabretake-aspect-"));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const input = path.join(temp, "input.png");
  await sharp(Buffer.from('<svg width="320" height="240"><rect width="320" height="240" fill="#444"/><rect x="150" y="110" width="20" height="20" fill="#00ff00"/></svg>'))
    .png().toFile(input);
  const camera = buildCameraFilter({ events: [{ t: 0, x: 160, y: 120 }],
    zoom: 2, transition: 0.35, durationSec: 0.6, videoW: 320, videoH: 240, contentW: 320, contentH: 180 });
  const out = path.join(temp, "aspect.rgb");
  await ffmpeg(["-loop", "1", "-framerate", "30", "-i", input,
    "-vf", camera.filter, "-pix_fmt", "rgb24", "-f", "rawvideo", out]);
  const frames = await readFile(out);
  for (const index of [0, 5, 15]) {
    const box = marker(frames, index);
    assert.ok(Math.abs(box.w - box.h) <= 2, "a square must stay square while zooming");
  }
});

test("fixed shots skip zoompan without requiring a CLI zoom override", () => {
  const camera = buildCameraFilter({
    videoW: 1440, videoH: 760, contentW: 1728, contentH: 912, durationSec: 4,
    events: [{ t: 0, action: "drag", zoom: false }, { t: 2000, action: "focus", zoom: false }],
  });
  assert.doesNotMatch(camera.filter, /zoompan=/);
});

test("camera uses static scale fast path when no zoom/pan occurs", async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "tabretake-camera-static-"));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const input = path.join(temp, "input.png");
  await sharp(Buffer.from('<svg width="320" height="180"><rect width="320" height="180" fill="#444"/><rect x="150" y="80" width="20" height="20" fill="#00ff00"/></svg>'))
    .png().toFile(input);

  for (const [zoom, events] of [[1.28, []], [1, [{ t: 500, x: 250, y: 90 }]]]) {
    const camera = buildCameraFilter({
      events, zoom, transition: 0.35, durationSec: 1,
      videoW: 320, videoH: 180, contentW: 320, contentH: 180,
    });
    assert.doesNotMatch(camera.filter, /zoompan=/);
    const out = path.join(temp, `static-${zoom}.rgb`);
    await ffmpeg(["-loop", "1", "-framerate", "30", "-i", input,
      "-vf", camera.filter, "-pix_fmt", "rgb24", "-f", "rawvideo", out]);
    const frames = await readFile(out);
    assert.equal(frames.length, 30 * 320 * 180 * 3);
  }
});
