import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import sharp from "sharp";
import { createCaptionLayers } from "../scripts/lib/captions.mjs";
import { findFont, findCjkFont } from "../scripts/lib/fonts.mjs";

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
