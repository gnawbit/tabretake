import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import sharp from "sharp";
import { createCaptionLayers, createOutroLayer, placeFullscreenCaptions } from "../scripts/lib/captions.mjs";
import { resolveTheme } from "../scripts/lib/themes.mjs";
import { findFont, findCjkFont } from "../scripts/lib/fonts.mjs";
import { buildCameraFilter } from "../scripts/lib/camera.mjs";

test("caption pixels are independent of cold-start font order and concurrent layouts", async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "tabretake-font-order-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  // Font registration persists within a process. Exercise both first-use
  // orders in fresh processes, then race mixed captions at two sizes.
  const script = `
    import { readFile } from "node:fs/promises";
    import { createHash } from "node:crypto";
    import { createCaptionLayers } from "${new URL("../scripts/lib/captions.mjs", import.meta.url).href}";
    import { findFont, findCjkFont } from "${new URL("../scripts/lib/fonts.mjs", import.meta.url).href}";
    const [, assetsDir, order] = process.argv;
    const font = findFont(), cjkFont = findCjkFont();
    const render = async (caption, size, key) => {
      const [layer] = await createCaptionLayers({
        assetsDir, font, cjkFont, durationSec: 2, events: [{ caption, t: 0 }],
        layout: { key, width: 1080, caption: { size, width: 960, height: 260, box: 20, y: 1420 } },
      });
      return createHash("sha256").update(await readFile(layer.file)).digest("hex");
    };
    const text = ["Save", "保存", "완료", "Save", "保存", "완료".normalize("NFD")];
    await render(text[Number(order)], 52, "first");
    console.log(JSON.stringify(await Promise.all([41, 52].map(size =>
      Promise.all(text.map((s, i) => render(s, size, size + "-" + i)))))));
  `;
  const run = async order => JSON.parse((await promisify(execFile)(process.execPath,
    ["--input-type=module", "-e", script, dir, order], { windowsHide: true })).stdout);
  const latinFirst = await run("0");
  assert.deepEqual(await run("1"), latinFirst);
  assert.deepEqual(await run("2"), latinFirst);
  for (const [a, b, c, d, e, f] of latinFirst) {
    assert.deepEqual([d, e, f], [a, b, c]);
    assert.notEqual(a, b);
    assert.notEqual(a, c);
  }
});

test("the end card leaves time for the final focus or reports a short tail", async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "tabretake-outro-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const render = async (action, time, seconds = 2) => {
    const camera = buildCameraFilter({
      videoW: 360, videoH: 640, contentW: 1080, contentH: 1920, portrait: true,
      durationSec: 4, events: [{ action, t: time, x: 180, y: 440 }], transition: 0.4,
    });
    return createOutroLayer({
      outro: { lines: ["Saved"], seconds }, layout: { key: "vertical", width: 1080, height: 1920 },
      theme: resolveTheme(), file: path.join(dir, "card.png"), durationSec: 4, lastMove: camera.moves.at(-1),
    });
  };
  const result = await render("focus", 2000);
  assert.equal(result.layers[0].start, 2.9);
  assert.equal(result.warnings[0].code, "OUTRO_SHORTENED");
  assert.equal(result.warnings[0].seconds, 1.1);
  assert.deepEqual((await render("click", 2000)).warnings, []);
  assert.deepEqual((await render("focus", 1000)).warnings, []);
  const late = await render("focus", 3500, 0.5);
  assert.equal(late.layers[0].start, 3.5);
  assert.equal(late.warnings[0].code, "OUTRO_COVERS_FOCUS");
  assert.equal(late.warnings[0].timeMs, 3500);
});

test("automatic phone captions keep their bottom margin even without a target", () => {
  const layer = { x: 60, y: 1660, width: 960, height: 235, start: 0, end: 2 };
  const fixed = { ...layer };
  const short = { ...layer, height: 90, start: 2, end: 3 };
  assert.deepEqual(placeFullscreenCaptions([layer, short], [], {}, false), []);
  assert.equal(layer.y + layer.height, 1920 - 96);
  assert.equal(short.y, 1660);
  assert.deepEqual(placeFullscreenCaptions([fixed], [], {}, true), []);
  assert.equal(fixed.y, 1660);
});

test("caption stays clear of both changed regions for the full final hold", () => {
  const result = { start: 2, bands: [{ top: 180, bottom: 560 }, { top: 1300, bottom: 1830 }] };
  const layer = { x: 80, y: 1660, width: 920, height: 100, start: 1, end: 3 };
  const early = { ...layer, end: 2 };
  assert.deepEqual(placeFullscreenCaptions([early, layer], [], {}, false, 1920, result), []);
  assert.equal(early.y, 1660);
  assert.ok(layer.y > 560 && layer.y + layer.height < 1300);
});

test("fullscreen captions clear controls and later results for the whole shot", () => {
  const options = { videoW: 1080, videoH: 1920, scale: 3, contentW: 1080, contentH: 1920,
    portrait: true, durationSec: 4, events: [
      { t: 0, action: "click", x: 180, y: 200 },
      { t: 1000, action: "click", x: 180, y: 519 },
      { t: 2100, action: "focus", x: 180, y: 540, zoom: false,
        focusBounds: { x: 20, y: 485, width: 320, height: 110 } },
    ] };
  const layer = { x: 240, y: 1480, width: 600, height: 100, start: 0, end: 3.4 };
  const place = (overrides = {}, fixed = false) => {
    const params = { ...options, ...overrides };
    const caption = { ...layer };
    const warnings = placeFullscreenCaptions([caption], params.events, buildCameraFilter(params), fixed);
    return { caption, warnings };
  };
  const { caption, warnings } = place();
  assert.ok(caption.y + caption.height < 485 * 3);
  assert.deepEqual(warnings, []);
  assert.equal(place({ events: [options.events[0]] }).caption.y, 1480);
  assert.equal(place({ events: [{ t: 0, x: 10, y: 510 }] }).caption.y, 1480);
  const pinned = place({}, true);
  assert.equal(pinned.caption.y, 1480);
  assert.equal(pinned.warnings[0].code, "CAPTION_TARGET_OVERLAP");
  const full = { t: 0, action: "focus", x: 180, y: 320,
    focusBounds: { x: 0, y: 0, width: 360, height: 640 } };
  assert.equal(place({ events: [full] }).warnings[0].code, "CAPTION_TARGET_OVERLAP");
});

test("fullscreen captions leave the next button readable across a caption change when space permits", () => {
  const current = { t: 0, x: 180, y: 460, action: "click",
    focusBounds: { x: 40, y: 434, width: 140, height: 52 } };
  const next = { t: 1000, x: 180, y: 519, action: "click",
    focusBounds: { x: 22, y: 493, width: 316, height: 52 } };
  const place = (target, fixed = false) => {
    const events = [current, target];
    const camera = buildCameraFilter({ events, videoW: 1080, videoH: 1920, scale: 3,
      contentW: 1080, contentH: 1920, portrait: true, durationSec: 3 });
    const layer = { x: 240, y: 1480, width: 600, height: 100, start: 0, end: 1 };
    return { layer, warnings: placeFullscreenCaptions([layer], events, camera, fixed) };
  };
  assert.ok(place(next).layer.y > 545 * 3);
  const all = place({ ...next, focusBounds: { x: 0, y: 0, width: 360, height: 640 } });
  assert.deepEqual(all.warnings, []);
  assert.ok(all.layer.y >= 486 * 3 + 32);
  assert.equal(place(next, true).layer.y, 1480);
});

test("fullscreen captions follow the projected target during a zoom and leave unrelated holds alone", () => {
  const events = [{ t: 0, action: "mark", x: 540, y: 1510 }];
  const camera = buildCameraFilter({ events, videoW: 1080, videoH: 1920, contentW: 1080, contentH: 1920,
    zoom: 2, explicitZoom: true, transition: 0.5, durationSec: 3 });
  const layer = { x: 200, y: 1480, width: 680, height: 80, start: 0, end: 1 };
  const later = { ...layer, start: 1, end: 3 };
  assert.deepEqual(placeFullscreenCaptions([layer, later], events, camera, false), []);
  assert.ok(layer.y > 1510);
  assert.equal(later.y, 1480);
});

test("pointer captions follow the approach without narrating long waits or changing mark delays", async t => {
  const assetsDir = await mkdtemp(path.join(os.tmpdir(), "tabretake-sync-"));
  t.after(() => rm(assetsDir, { recursive: true, force: true }));
  const layers = await createCaptionLayers({
    assetsDir, font: findFont(), durationSec: 8,
    layout: { key: "landscape", width: 1920, caption: { y: 976, size: 41, box: 16, width: 1520, height: 130 } },
    events: [
      { action: "select", t: 0, tEnd: 226, caption: "Brew method" },
      { action: "click", t: 1078, tEnd: 1677, caption: "Rate" },
      { action: "type", t: 1800, tEnd: 2100, caption: "Name" },
      { action: "dblclick", t: 2200, tEnd: 5000, caption: "Open" },
      { action: "mark", t: 5100, tEnd: 5700, caption: "Saved" },
      { action: "focus", t: 6100, caption: "Result" },
      { action: "hover", t: 6600, tEnd: 7350, caption: "Short", captionDuration: 0.2 },
    ],
  });
  assert.deepEqual(layers.map(l => [Math.round(l.start * 1000), Math.round(l.end * 1000)]),
    [[0, 1078], [1078, 2100], [2100, 4400], [4400, 5700], [5700, 6100], [6100, 7250], [7250, 7450]]);
});

test("captions wrap within the portrait safe area and never overlap", async (t) => {
  const assetsDir = await mkdtemp(path.join(os.tmpdir(), "tabretake-captions-"));
  t.after(() => rm(assetsDir, { recursive: true, force: true }));
  const options = {
    assetsDir, font: findFont(), cjkFont: findCjkFont(), durationSec: 4,
    layout: { key: "vertical", width: 1080, caption: { y: 1420, size: 42, box: 20, width: 960, height: 220 } },
  };
  assert.ok(options.font, "caption verification needs a system font");
  const layers = await createCaptionLayers({ ...options, events: [
    { t: 0, caption: 'Keep every step readable, even when a release description needs more than one line.' },
    { t: 300, caption: '让演示中的每一步都清晰可读，较长的中文说明也应该自动换行并保持在画面之内。' },
    { t: 2500, caption: "Literal <b> & 'quotes': 50% [done];\nReady for release" },
  ] });
  assert.equal(layers.length, 3);
  assert.equal(layers[0].end, layers[1].start, "a rapid next caption must end the previous one");
  for (const layer of layers) {
    const { data, info } = await sharp(layer.file).raw().toBuffer({ resolveWithObject: true });
    assert.ok(info.width <= 960 && info.height <= 220, "caption must stay inside its reserved area");
    assert.ok(layer.x >= 60 && layer.y + info.height <= 1640, "caption must clear the frame edge and CTA");
    assert.equal(info.channels, 4);
    assert.equal(data[3], 0, "the rounded corner must be transparent");
    const alpha = data[(6 * info.width + Math.floor(info.width / 2)) * 4 + 3];
    assert.ok(alpha > 180 && alpha < 200, "caption background must retain transparency");
    const rows = [];
    for (let y = 0; y < info.height; y++) {
      let hasInk = false;
      for (let x = 0; x < info.width; x++) {
        const i = (y * info.width + x) * 4;
        // The pale translucent rim is not text.
        if (data[i + 3] > 220 && data[i] > 200 && data[i + 1] > 200 && data[i + 2] > 200) { hasInk = true; break; }
      }
      rows.push(hasInk);
    }
    assert.ok(rows.filter((ink, i) => ink && !rows[i - 1]).length >= 2, "long text must occupy multiple lines");
  }
  await assert.rejects(createCaptionLayers({ ...options,
    events: [{ t: 0, caption: "Too much text for a readable caption. ".repeat(100) }],
  }), /too long.*shorten/);
});

test("captionDuration controls the hold independently of the end of an action", async t => {
  const assetsDir = await mkdtemp(path.join(os.tmpdir(), "tabretake-hold-"));
  t.after(() => rm(assetsDir, { recursive: true, force: true }));
  const layers = await createCaptionLayers({
    assetsDir, font: findFont(), durationSec: 8,
    layout: { key: "landscape", width: 1920, caption: { y: 976, size: 41, box: 16, width: 1520, height: 130 } },
    events: [
      { t: 0, tEnd: 500, caption: "Pick an interval", captionDuration: 3.45 },
      { t: 4000, caption: "Play" },
      { t: 7000, caption: "Wait", captionDuration: 5 },
      { t: 7500, caption: "End", captionDuration: 2 },
    ],
  });
  assert.deepEqual(layers.map(l => [l.start, l.end]), [[0.5, 3.95], [4, 6.8], [7, 7.5], [7.5, 8]]);
});
