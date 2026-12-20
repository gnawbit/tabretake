import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import sharp from "sharp";
import { ffmpeg, probeVideoMeta } from "../scripts/lib/ffmpeg.mjs";

const exec = promisify(execFile);
const cli = fileURLToPath(new URL("../bin/tabretake.mjs", import.meta.url));

async function createRenderFixture(t) {
  const temp = await mkdtemp(path.join(os.tmpdir(), "tabretake-posters-"));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const source = path.join(temp, "source.mp4");
  await ffmpeg([
    "-f", "lavfi", "-i", "color=c=red:s=320x180:r=30:d=0.3",
    "-f", "lavfi", "-i", "color=c=blue:s=320x180:r=30:d=0.3",
    "-filter_complex", "[0:v][1:v]concat=n=2:v=1:a=0[v]",
    "-map", "[v]", "-c:v", "libx264", "-pix_fmt", "yuv420p", source,
  ]);
  const config = path.join(temp, "story.json");
  const out = path.join(temp, "output");
  const save = (value) => writeFile(config, JSON.stringify(value));
  const run = (...args) => exec(process.execPath, [
    cli, "render", "--config", config, "--out", out, "--no-gif", "--no-captions", ...args,
  ], { windowsHide: true, timeout: 60000 });
  const expectColor = async (file, width, height, channel) => {
    const image = sharp(path.join(out, file));
    const metadata = await image.metadata();
    assert.equal(metadata.width, width);
    assert.equal(metadata.height, height);
    const pixel = await image.extract({ left: width / 2, top: height / 2, width: 1, height: 1 })
      .removeAlpha().raw().toBuffer();
    assert.ok(pixel[channel] > 230, `frame overlays must preserve the source brightness, got ${[...pixel]}`);
    assert.ok(pixel[channel === 0 ? 2 : 0] < 30, `unexpected color: ${[...pixel]}`);
  };
  return { temp, source, config, out, save, run, expectColor };
}

test("plain MP4 exports report a forced focus crop with layout and time", async t => {
  const { save, run } = await createRenderFixture(t);
  await save({ video: "source.mp4", events: [
    { action: "focus", t: 100, x: 160, y: 90, focusBounds: { x: 10, y: 40, width: 300, height: 100 } },
  ] });
  const { stdout } = await run("--vertical", "--vertical-zoom", "2", "--json");
  assert.deepEqual(JSON.parse(stdout).warnings, [
    { code: "FOCUS_TARGET_CROPPED", layout: "vertical", timeMs: 100 },
  ]);
});

// Keep unrelated FFmpeg and CLI runs from consuming one shared timeout on slower runners.
test("rendering preserves poster brightness and portrait glyphs", { timeout: 120000 }, async (t) => {
  const { config, out, save, run, expectColor } = await createRenderFixture(t);
  await t.test("short clips get a result poster in both layouts", async () => {
    await save({ video: "source.mp4", marks: [] });
    await run("--vertical");
    await expectColor("poster.png", 1920, 1080, 2);
    await expectColor("poster-9x16.png", 1080, 1920, 2);
  });

  await t.test("marks config can select the first frame", async () => {
    await save({ video: "source.mp4", marks: [], posterAt: 0 });
    await run();
    await expectColor("poster.png", 1920, 1080, 0);
  });

  const hasWindowsFont = (name) => process.platform === "win32" &&
    existsSync(path.join(process.env.WINDIR || "C:/Windows", "Fonts", name));
  const expectDistinctTitles = async (titleLines) => {
    const titleY = 250;
    const titleSize = 52;
    await save({ video: "source.mp4", marks: [], vertical: { titleY, titleSize, titleLines } });
    await exec(process.execPath, [cli, "render", "--config", config, "--out", out, "--no-gif", "--vertical"],
      { windowsHide: true, timeout: 60000 });
    const titleMask = (top) => sharp(path.join(out, "poster-9x16.png"))
      .extract({ left: 420, top, width: 240, height: titleSize + 8 })
      .greyscale().threshold(160).raw().toBuffer();
    const first = await titleMask(titleY);
    const second = await titleMask(titleY + titleSize + 18);
    // Equal-length strings produced identical rows of missing-glyph boxes.
    assert.ok(first.some(Boolean) && second.some(Boolean));
    assert.ok(first.filter((pixel, i) => pixel !== second[i]).length > 300, "title glyphs must differ");
  };

  await t.test("portrait titles show distinct Hangul glyphs with Malgun Gothic",
    { skip: !hasWindowsFont("malgun.ttf") }, () => expectDistinctTitles(["한국어", "가나다"]));

  await t.test("portrait Hangul titles preserve distinct Simplified Chinese characters",
    { skip: !hasWindowsFont("malgun.ttf") || !hasWindowsFont("msyh.ttc") },
    () => expectDistinctTitles(["한简视", "한频录"]));

  await t.test("halfwidth katakana uses distinct glyphs",
    { skip: !hasWindowsFont("msyh.ttc") }, () => expectDistinctTitles(["ｶﾀｶﾅ", "ﾃｽﾄﾓ"]));

  await t.test("portrait text renders apostrophes, literal percentages and markup in every field", async () => {
    const label = "What's 50% <off> & 100%?";
    await save({ video: "source.mp4", marks: [], vertical: {
      titleLines: ["Save 50%", label], badge: label, subtitle: label, cta: label,
    } });
    await exec(process.execPath, [cli, "render", "--config", config, "--out", out, "--vertical", "--no-gif"],
      { windowsHide: true, timeout: 60000 });
    for (const top of [180, 250, 320, 398, 1740]) {
      const mask = await sharp(path.join(out, "poster-9x16.png"))
        .extract({ left: 0, top, width: 1080, height: 45 }).greyscale().threshold(120).raw().toBuffer();
      assert.ok(mask.filter(Boolean).length > 100, `missing portrait text at y=${top}`);
    }
  });
});

test("wide portrait text fits the safe area and reports the field without leaking content", { timeout: 120000 }, async (t) => {
  const { config, out, save } = await createRenderFixture(t);
  const title = "Confidential " + "W".repeat(23);
  await save({ video: "source.mp4", marks: [], vertical: { titleLines: [title], titleSize: 60, subtitle: "한글 简体中文" } });
  const args = ["render", "--config", config, "--out", out, "--vertical", "--json"];
  const render = (...extra) => exec(process.execPath, [cli, ...args, ...extra], { windowsHide: true, timeout: 60000 });
  const { stdout } = await render("--readme");
  const report = JSON.parse(await readFile(path.join(out, "report.json"), "utf8"));
  assert.deepEqual(JSON.parse(stdout).warnings, report.warnings);
  const warning = report.warnings.find(w => w.code === "PORTRAIT_TEXT_RESIZED");
  assert.equal(warning.field, "vertical.titleLines[0]");
  assert.ok(warning.size >= 28 && warning.size < 60);
  const fallback = report.warnings.find(w => w.code === "FONT_FALLBACK");
  assert.equal(fallback.field, "vertical.subtitle");
  assert.equal(fallback.layout, "vertical");
  assert.ok(fallback.reason && fallback.hint);
  assert.doesNotMatch(JSON.stringify(report), /Confidential|한글/);
  const pixels = await sharp(path.join(out, "poster-9x16.png"))
    .extract({ left: 0, top: 250, width: 1080, height: 65 }).greyscale().threshold(160).raw().toBuffer();
  assert.ok(pixels.some(Boolean));
  assert.ok(!pixels.some((v, i) => v && (i % 1080 < 40 || i % 1080 >= 1040)));
  const normal = JSON.parse((await render("--no-gif")).stdout);
  assert.deepEqual(normal.warnings, [warning, fallback]);
  const previous = await readFile(path.join(out, "poster-9x16.png"));
  await save({ video: "source.mp4", marks: [], vertical: { titleLines: [title.repeat(10)] } });
  await assert.rejects(render("--no-gif"), error => {
    const { error: detail } = JSON.parse(error.stdout);
    assert.equal(detail.code, "PORTRAIT_TEXT_TOO_LONG");
    assert.match(detail.message, /vertical\.titleLines\[0\]/);
    assert.doesNotMatch(error.stdout, /Confidential/);
    return true;
  });
  assert.deepEqual(await readFile(path.join(out, "poster-9x16.png")), previous);
  await save({ video: "source.mp4", marks: [], vertical: { cta: "Try it", ctaY: 1920 } });
  await assert.rejects(render("--no-gif"), error => {
    const { error: detail } = JSON.parse(error.stdout);
    assert.equal(detail.code, "PORTRAIT_TEXT_OUT_OF_BOUNDS");
    assert.match(detail.message, /vertical\.cta/);
    return true;
  });
  const hidden = JSON.parse((await render("--no-gif", "--no-captions")).stdout);
  assert.equal(hidden.warnings, undefined);
});

test("rendering handles audio, poster overrides and caption timing", { timeout: 120000 }, async (t) => {
  const { temp, source, config, out, save, run, expectColor } = await createRenderFixture(t);
  await t.test("imported audio is disclosed and exports are silent", async () => {
    const voiced = path.join(temp, "with-tone.mp4");
    await ffmpeg(["-i", source, "-f", "lavfi", "-i", "sine=frequency=440:duration=0.6",
      "-c:v", "copy", "-c:a", "aac", "-shortest", voiced]);
    await save({ video: "with-tone.mp4", marks: [] });
    const { stdout, stderr } = await run("--json");
    assert.equal(JSON.parse(stdout).ok, true);
    assert.match(stderr, /contains audio.*MP4s are silent/);
    assert.equal((await probeVideoMeta(path.join(out, "demo-16x9.mp4"))).hasAudio, false);
  });

  await t.test("CLI overrides a saved timeline and accepts its last frame", async () => {
    await save({ video: "source.mp4", duration: 0.6, events: [], config: { posterAt: 0 } });
    await run("--poster-at", "0.599");
    await expectColor("poster.png", 1920, 1080, 2);
  });

  await t.test("a rapid next caption replaces the previous one in both layouts", async () => {
    await save({ video: "source.mp4", marks: [
      { t: 0, duration: 0, caption: "Wide words across the whole screen before the next caption", zoom: false },
      { t: 0.2, duration: 0, caption: "B", zoom: false },
    ] });
    await exec(process.execPath, [cli, "render", "--config", config, "--out", out, "--no-gif", "--vertical"], {
      windowsHide: true, timeout: 60000,
    });
    for (const [file, top, height] of [["poster.png", 976, 104], ["poster-9x16.png", 1420, 220]]) {
      const { data, info } = await sharp(path.join(out, file)).extract({
        left: 0, top, width: file === "poster.png" ? 1920 : 1080, height,
      }).removeAlpha().raw().toBuffer({ resolveWithObject: true });
      let centerInk = 0, outsideInk = 0;
      for (let y = 0; y < height; y++) {
        for (let x = 0; x < info.width; x++) {
          const i = (y * info.width + x) * 3;
          if (data[i] > 220 && data[i + 1] > 220 && data[i + 2] > 220) {
            if (Math.abs(x - info.width / 2) < 100) centerInk++;
            else outsideInk++;
          }
        }
      }
      assert.ok(centerInk > 20, "replacement caption must remain visible after its PNG input ends");
      assert.equal(outsideInk, 0, "earlier wide caption must not linger underneath the next caption");
    }
  });
});

test("invalid times preserve existing output", { timeout: 120000 }, async (t) => {
  const { source, out, save, run } = await createRenderFixture(t);
  await save({ video: "source.mp4", marks: [] });
  await mkdir(out);
  await copyFile(source, path.join(out, "demo-16x9.mp4"));
  const before = await readFile(path.join(out, "demo-16x9.mp4"));
  for (const value of ["-1", "0.6", "NaN", "Infinity", ""]) {
    await assert.rejects(run(`--poster-at=${value}`), /posterAt \/ --poster-at must be a number/);
  }
  for (const posterAt of [-1, "0", null, 0.6]) {
    await save({ video: "source.mp4", marks: [], posterAt });
    await assert.rejects(run(), /(?:\/posterAt|posterAt \/ --poster-at)/);
  }
  await save({ video: "source.mp4", marks: [] });
  for (const value of ["-1", "NaN", "Infinity", ""]) {
    await assert.rejects(run(`--zoom-duration=${value}`), /--zoom-duration must be a non-negative number/);
  }
  for (const value of ["0", "NaN", "Infinity", "11"]) {
    await assert.rejects(run(`--zoom=${value}`), /--zoom must be a number/);
  }
  for (const value of ["", "0", "NaN", "Infinity", "11"]) {
    await assert.rejects(run(`--vertical-zoom=${value}`), /--vertical-zoom must be a number/);
  }
  assert.deepEqual(await readFile(path.join(out, "demo-16x9.mp4")), before);
});

test("landscape retains source edges outside captions while portrait focuses independently", { timeout: 120000 }, async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "tabretake-framing-"));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const source = path.join(temp, "source.mp4");
  await ffmpeg(["-f", "lavfi", "-i", "color=c=white:s=640x400:r=30:d=0.6",
    "-vf", "drawbox=x=0:y=0:w=iw:h=30:color=red:t=fill,drawbox=x=0:y=370:w=iw:h=30:color=blue:t=fill,drawbox=x=430:y=190:w=20:h=20:color=lime:t=fill",
    "-c:v", "libx264", "-pix_fmt", "yuv420p", source]);
  const config = path.join(temp, "story.json");
  await writeFile(config, JSON.stringify({ video: source, vertical: { zoom: 1 },
    marks: [{ t: 0, duration: 0, x: 440, y: 200, caption: "Result remains visible" }] }));
  await exec(process.execPath, [cli, "render", "--config", config, "--out", temp,
    "--vertical", "--zoom", "1", "--vertical-zoom", "2", "--zoom-duration", "0", "--no-gif"],
  { windowsHide: true, timeout: 60000 });
  const boxes = [];
  for (const file of ["poster.png", "poster-9x16.png"]) {
    const { data, info } = await sharp(path.join(temp, file)).removeAlpha().raw().toBuffer({ resolveWithObject: true });
    let left = info.width, right = -1, red = 0, blue = 0, bottomBlue = -1;
    for (let y = 100; y < (file === "poster.png" ? 1040 : 1400); y++) {
      for (let x = 100; x < info.width - 100; x++) {
        const i = (y * info.width + x) * info.channels;
        const [r, g, b] = data.subarray(i, i + 3);
        if (g > 200 && r < 50 && b < 50) { left = Math.min(left, x); right = Math.max(right, x); }
        if (r > 200 && g < 50 && b < 50) red++;
        if (b > 200 && r < 50 && g < 50) { blue++; bottomBlue = y; }
      }
    }
    boxes.push(right - left + 1);
    if (file === "poster.png") {
      assert.ok(red > 50000 && blue > 50000, "landscape overview must retain both full edge bands");
      assert.ok(bottomBlue > 920 && bottomBlue < 976, "the larger source must end before the caption band");
    }
  }
  // The 20px marker fits a 400px-high source in landscape, a 640px-wide source in portrait.
  assert.ok(Math.abs(boxes[0] - 20 * 864 / 400) <= 3, `unexpected landscape zoom: ${boxes[0]}px`);
  assert.ok(Math.abs(boxes[1] - 20 * 1000 / 640 * 2) <= 3, `unexpected portrait zoom: ${boxes[1]}px`);
});

test("frameless landscape rounds the window and reserves space for a two-line caption", async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "tabretake-window-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await ffmpeg(["-f", "lavfi", "-i", "color=c=white:s=720x380:r=30:d=0.6",
    "-c:v", "libx264", path.join(dir, "wide.mp4")]);
  const config = path.join(dir, "story.json");
  const render = async caption => {
    await writeFile(config, JSON.stringify({ video: "wide.mp4", brand: { frame: "none" },
      marks: [{ t: 0, duration: 0, zoom: false, caption }] }));
    await exec(process.execPath, [cli, "render", "--config", config, "--out", dir, "--no-gif"], { windowsHide: true });
    return sharp(path.join(dir, "poster.png")).greyscale().raw().toBuffer();
  };
  const single = await render("Orbit");
  const pixel = (x, y) => single[y * 1920 + x];
  assert.ok(pixel(98, 42) < 140 && pixel(125, 44) > 220, "the corner is rounded");
  assert.ok(pixel(96, 500) > 220 && pixel(1822, 500) > 220, "90% of the output width");
  const multi = await render("Check the timeline\nThen play the animation");
  const { height } = await sharp(path.join(dir, "assets", "caption-landscape-0.png")).metadata();
  const top = Math.min(976, 1080 - 24 - height);
  assert.ok(height > 80 && multi[(top - 12) * 1920 + 960] < 140);
  assert.ok(multi[(top - 35) * 1920 + 960] > 220);
});

test("portrait output retains narrow and wide source edges at overview zoom", { timeout: 120000 }, async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "tabretake-portrait-fit-"));
  t.after(() => rm(temp, { recursive: true, force: true }));
  for (const [name, size, boxes] of [
    ["phone", "360x640", "drawbox=x=0:y=0:w=iw:h=64:color=red:t=fill,drawbox=x=0:y=ih-64:w=iw:h=64:color=blue:t=fill"],
    ["wide", "640x180", "drawbox=x=0:y=0:w=64:h=ih:color=red:t=fill,drawbox=x=iw-64:y=0:w=64:h=ih:color=blue:t=fill"],
  ]) {
    await t.test(name, async () => {
      const source = path.join(temp, `${name}.mp4`);
      await ffmpeg([
        "-f", "lavfi", "-i", `color=c=white:s=${size}:r=30:d=0.3`,
        "-vf", boxes, "-c:v", "libx264", "-pix_fmt", "yuv420p", source,
      ]);
      const config = path.join(temp, `${name}.json`);
      await writeFile(config, JSON.stringify({ video: source, marks: [
        { t: 0, x: 0.8, y: 0.8, duration: 0 },
      ] }));
      const out = path.join(temp, name);
      await exec(process.execPath, [
        cli, "render", "--config", config, "--out", out, "--vertical",
        "--zoom", "1", "--no-gif", "--no-captions",
      ], { windowsHide: true, timeout: 60000 });
      const { data, info } = await sharp(path.join(out, "poster-9x16.png"))
        .removeAlpha().raw().toBuffer({ resolveWithObject: true });
      assert.equal(info.width, 1080);
      assert.equal(info.height, 1920);
      const colors = { red: [], blue: [] };
      for (let y = 400; y < 1400; y++) {
        for (let x = 20; x < 1060; x++) {
          const i = (y * info.width + x) * info.channels;
          if (data[i] > 200 && data[i + 1] < 40 && data[i + 2] < 40) colors.red.push([x, y]);
          if (data[i + 2] > 200 && data[i] < 40 && data[i + 1] < 40) colors.blue.push([x, y]);
        }
      }
      for (const [color, points] of Object.entries(colors)) {
        assert.ok(points.length > 10000, `${name} must retain its ${color} edge band`);
      }
      const axis = name === "phone" ? 1 : 0;
      const mean = (points) => points.reduce((sum, point) => sum + point[axis], 0) / points.length;
      assert.ok(mean(colors.blue) - mean(colors.red) > 700, `${name} must show both distant source edges`);
    });
  }
});

test("brand.frame supports phone bezel and none without breaking source framing", { timeout: 120000 }, async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "tabretake-frames-"));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const source = path.join(temp, "mobile.mp4");
  await ffmpeg([
    "-f", "lavfi", "-i", "color=c=white:s=360x640:r=30:d=0.4",
    "-c:v", "libx264", "-pix_fmt", "yuv420p", source,
  ]);
  for (const frame of ["phone", "none"]) {
    const config = path.join(temp, `${frame}.json`);
    const out = path.join(temp, frame);
    await writeFile(config, JSON.stringify({
      video: source,
      brand: { preset: "slate", frame },
      marks: [{ t: 0, zoom: false, duration: 0 }],
    }));
    await exec(process.execPath, [
      cli, "render", "--config", config, "--out", out, "--vertical", "--no-gif", "--no-captions",
    ], { windowsHide: true, timeout: 60000 });
    const poster = sharp(path.join(out, "poster-9x16.png"));
    const meta = await poster.metadata();
    assert.equal(meta.width, 1080);
    assert.equal(meta.height, 1920);
    const center = await poster.extract({ left: 540, top: 900, width: 1, height: 1 }).removeAlpha().raw().toBuffer();
    assert.ok(center[0] > 230 && center[1] > 230 && center[2] > 230, `${frame} must retain center content`);
    if (frame === "none") {
      // This source fits at (287, 451). A 4:2:0 overlay can round both coordinates down.
      const firstWhite = async () => {
        const strip = await sharp(path.join(out, "poster-9x16.png"))
          .extract({ left: 540, top: 440, width: 1, height: 24 }).greyscale().raw().toBuffer();
        return strip.findIndex(value => value > 180);
      };
      const before = await firstWhite();
      assert.ok(before > 0);
      await exec(process.execPath, [
        cli, "render", "--config", config, "--out", out, "--vertical", "--no-gif",
      ], { windowsHide: true, timeout: 60000 });
      assert.equal(await firstWhite(), before, "adding portrait text must not shift the recording");
    }
  }

  const tall = path.join(temp, "tall.mp4");
  await ffmpeg([
    "-f", "lavfi", "-i", "color=c=white:s=360x720:r=30:d=0.4",
    "-c:v", "libx264", "-pix_fmt", "yuv420p", tall,
  ]);
  const tallConfig = path.join(temp, "tall.json");
  const tallOut = path.join(temp, "tall-out");
  await writeFile(tallConfig, JSON.stringify({
    video: tall,
    brand: { preset: "midnight", frame: "phone" },
    vertical: {
      titleLines: ["Line One", "Line Two"],
      titleY: 320,
      subtitle: "Subtitle stays above bezel",
    },
    marks: [{ t: 0, zoom: false, duration: 0 }],
  }));
  const { stdout } = await exec(process.execPath, [
    cli, "render", "--config", tallConfig, "--out", tallOut, "--vertical", "--no-gif", "--no-captions", "--json",
  ], { windowsHide: true, timeout: 60000 });
  const summary = JSON.parse(stdout);
  assert.equal(summary.ok, true);
  assert.deepEqual(
    summary.artifacts.map((a) => path.basename(a.path)),
    ["demo-16x9.mp4", "poster.png", "demo-9x16.mp4", "poster-9x16.png"],
  );
  const frameMeta = await sharp(path.join(tallOut, "assets", "frame-vertical.png")).metadata();
  assert.equal(frameMeta.width, 1080);
  assert.equal(frameMeta.height, 1920);
  // Subtitle ends around y=506; phone bezel must remain transparent above y=506.
  const topBand = await sharp(path.join(tallOut, "assets", "frame-vertical.png"))
    .extract({ left: 500, top: 450, width: 80, height: 50 }).raw().toBuffer();
  let opaqueInTitleBand = 0;
  for (let i = 3; i < topBand.length; i += 4) {
    if (topBand[i] > 20) opaqueInTitleBand += 1;
  }
  assert.equal(opaqueInTitleBand, 0, "phone bezel must not overlap vertical title/subtitle chrome");
});

test("fullscreen keeps the opening shot and caps the end card on short clips", { timeout: 90000 }, async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "tabretake-phone-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await ffmpeg(["-f", "lavfi", "-i", "color=c=red:s=360x640:r=30:d=1.2", "-c:v", "libx264", path.join(dir, "phone.mp4")]);
  const config = path.join(dir, "story.json");
  const out = path.join(dir, "out");
  await writeFile(config, JSON.stringify({ video: "phone.mp4", marks: [],
    vertical: { layout: "fullscreen", outro: { lines: ["All done", "100%"] } } }));
  const render = async (...extra) => {
    const { stdout } = await exec(process.execPath, [cli, "render", "--config", config, "--out", out,
      "--no-gif", "--vertical", "--json", ...extra], { windowsHide: true, timeout: 40000 });
    return JSON.parse(stdout);
  };
  const result = await render();
  const warning = result.warnings.find(w => w.code === "OUTRO_SHORTENED");
  assert.equal(warning.seconds, result.duration / 2);
  const opening = path.join(dir, "first.png");
  await ffmpeg(["-i", path.join(out, "demo-9x16.mp4"), "-frames:v", "1", opening]);
  const poster = path.join(out, "poster-9x16.png");
  const corner = file => sharp(file).extract({ left: 4, top: 4, width: 1, height: 1 }).raw().toBuffer();
  assert.ok((await corner(opening))[0] > 230, "red source must reach the corner");
  assert.ok((await corner(poster))[0] < 30, "dark outro should cover the end");
  const text = await sharp(poster).extract({ left: 200, top: 750, width: 680, height: 420 }).greyscale().raw().toBuffer();
  assert.ok(text.some(value => value > 180), "the end card must contain visible text");
  await render("--no-captions");
  assert.ok((await corner(poster))[0] > 230, "suppressing portrait text must also suppress the outro");
});

test("render preflights config, source video, alias, and obsolete export conflicts while permitting record.json", { timeout: 120000 }, async (t) => {
  const { temp, source } = await createRenderFixture(t);

  // 1) Config file named poster.png inside --out rejected before FFmpeg; file preserved & no take dir created.
  const cfgOut = path.join(temp, "cfg-conflict");
  await mkdir(cfgOut, { recursive: true });
  const cfgNamedPoster = path.join(cfgOut, "poster.png");
  const cfgBody = JSON.stringify({ video: source, marks: [] }, null, 2);
  await writeFile(cfgNamedPoster, cfgBody);
  await assert.rejects(
    exec(process.execPath, [cli, "render", "--config", cfgNamedPoster, "--out", cfgOut, "--no-gif", "--no-captions", "--json"], {
      windowsHide: true, timeout: 30000,
    }),
    (error) => {
      const detail = JSON.parse(error.stdout).error;
      assert.equal(detail.code, "OUTPUT_CONFLICT");
      assert.match(detail.message, /poster\.png/i);
      return true;
    },
  );
  assert.equal(await readFile(cfgNamedPoster, "utf8"), cfgBody);
  assert.deepEqual((await readdir(cfgOut)).filter((name) => name.startsWith(".tabretake-")), []);

  // 2) Source video colliding with demo-16x9.mp4 (direct and via directory alias) rejected before FFmpeg; video bytes intact.
  const vidReal = path.join(temp, "vid-real");
  const vidAlias = path.join(temp, "vid-alias");
  await mkdir(vidReal, { recursive: true });
  await symlink(vidReal, vidAlias, process.platform === "win32" ? "junction" : "dir");
  const targetVideo = path.join(vidReal, "demo-16x9.mp4");
  await copyFile(source, targetVideo);
  const videoBefore = await readFile(targetVideo);
  const marksFile = path.join(vidReal, "marks.json");
  await writeFile(marksFile, JSON.stringify({ video: "demo-16x9.mp4", marks: [] }));
  for (const outArg of [vidReal, vidAlias]) {
    await assert.rejects(
      exec(process.execPath, [cli, "render", "--config", marksFile, "--out", outArg, "--no-gif", "--no-captions", "--json"], {
        windowsHide: true, timeout: 30000,
      }),
      (error) => {
        const detail = JSON.parse(error.stdout).error;
        assert.equal(detail.code, "OUTPUT_CONFLICT");
        assert.match(detail.message, /demo-16x9\.mp4/i);
        return true;
      },
    );
  }
  assert.equal(videoBefore.equals(await readFile(targetVideo)), true);
  assert.deepEqual((await readdir(vidReal)).filter((name) => name.startsWith(".tabretake-")), []);

  // 3) Input video that matches an obsolete export owned by previous last-success.json is protected before FFmpeg.
  const obsOut = path.join(temp, "obs-conflict");
  await mkdir(obsOut, { recursive: true });
  const prevVerticalVideo = path.join(obsOut, "demo-9x16.mp4");
  await copyFile(source, prevVerticalVideo);
  await writeFile(path.join(obsOut, "last-success.json"), JSON.stringify({
    artifacts: [{ kind: "video", path: "demo-9x16.mp4", layout: "vertical" }],
  }));
  const obsMarks = path.join(obsOut, "marks.json");
  await writeFile(obsMarks, JSON.stringify({ video: "demo-9x16.mp4", marks: [] }));
  await assert.rejects(
    exec(process.execPath, [cli, "render", "--config", obsMarks, "--out", obsOut, "--no-gif", "--no-captions", "--json"], {
      windowsHide: true, timeout: 30000,
    }),
    (error) => {
      const detail = JSON.parse(error.stdout).error;
      assert.equal(detail.code, "OUTPUT_CONFLICT");
      assert.match(detail.message, /demo-9x16\.mp4/i);
      return true;
    },
  );
  assert.equal(videoBefore.equals(await readFile(prevVerticalVideo)), true);

  // 4) Legitimate render --config <out>/record.json --out <out> and render --config <out>/story.json --out <out> succeed cleanly.
  const legitOut = path.join(temp, "legit-record");
  await mkdir(legitOut, { recursive: true });
  const recordingPath = path.join(legitOut, "recording.webm");
  await copyFile(source, recordingPath);
  const recordPath = path.join(legitOut, "record.json");
  const recordBody = JSON.stringify({ video: "recording.webm", events: [] }, null, 2);
  await writeFile(recordPath, recordBody);
  const storyConfigPath = path.join(legitOut, "story.json");
  await writeFile(storyConfigPath, JSON.stringify({
    url: "https://example.com",
    steps: [{ action: "wait", ms: 10 }],
  }));

  for (const cfg of [recordPath, storyConfigPath]) {
    const { stdout } = await exec(
      process.execPath,
      [cli, "render", "--config", cfg, "--out", legitOut, "--no-gif", "--no-captions", "--json"],
      { windowsHide: true, timeout: 60000 },
    );
    assert.equal(JSON.parse(stdout).ok, true);
    assert.equal(await readFile(recordPath, "utf8"), recordBody);
    assert.ok((await stat(path.join(legitOut, "demo-16x9.mp4"))).size > 0);
  }
});

test("render without --out respects raw.out for story and marks configs while --out overrides it", { timeout: 120000 }, async (t) => {
  const { temp, source } = await createRenderFixture(t);

  // 1) Story config with raw.out renders from and into raw.out when --out is omitted (default demo/ untouched).
  const storyWork = path.join(temp, "story-work");
  const storyOut = path.join(storyWork, "custom-story-out");
  await mkdir(storyOut, { recursive: true });
  await copyFile(source, path.join(storyOut, "recording.webm"));
  await writeFile(path.join(storyOut, "record.json"), JSON.stringify({ video: "recording.webm", events: [] }));
  const storyPath = path.join(storyWork, "story.json");
  await writeFile(storyPath, JSON.stringify({
    url: "https://example.com",
    out: "custom-story-out",
    steps: [{ action: "wait", ms: 10 }],
  }));

  const { stdout: storyJson } = await exec(
    process.execPath,
    [cli, "render", "--config", storyPath, "--no-gif", "--no-captions", "--json"],
    { cwd: storyWork, windowsHide: true, timeout: 60000 },
  );
  const storyResult = JSON.parse(storyJson);
  assert.equal(storyResult.ok, true);
  assert.equal(existsSync(path.join(storyOut, "demo-16x9.mp4")), true);
  assert.equal(existsSync(path.join(storyWork, "demo", "demo-16x9.mp4")), false);

  // Explicit --out overrides raw.out for story config.
  const storyOverrideOut = path.join(storyWork, "override-story-out");
  await mkdir(storyOverrideOut, { recursive: true });
  await copyFile(source, path.join(storyOverrideOut, "recording.webm"));
  await writeFile(path.join(storyOverrideOut, "record.json"), JSON.stringify({ video: "recording.webm", events: [] }));
  const { stdout: overrideJson } = await exec(
    process.execPath,
    [cli, "render", "--config", storyPath, "--out", storyOverrideOut, "--no-gif", "--no-captions", "--json"],
    { cwd: storyWork, windowsHide: true, timeout: 60000 },
  );
  assert.equal(JSON.parse(overrideJson).ok, true);
  assert.equal(existsSync(path.join(storyOverrideOut, "demo-16x9.mp4")), true);

  // Preflight checks conflicts against raw.out when --out is omitted.
  const conflictConfig = path.join(storyOut, "poster.png");
  const conflictBody = JSON.stringify({
    url: "https://example.com",
    out: "custom-story-out",
    steps: [{ action: "wait", ms: 10 }],
  });
  await writeFile(conflictConfig, conflictBody);
  await assert.rejects(
    exec(process.execPath, [cli, "render", "--config", conflictConfig, "--no-gif", "--no-captions", "--json"], {
      cwd: storyWork,
      windowsHide: true,
      timeout: 30000,
    }),
    (error) => JSON.parse(error.stdout).error.code === "OUTPUT_CONFLICT",
  );
  assert.equal(await readFile(conflictConfig, "utf8"), conflictBody);

  // 2) Marks config with raw.out renders into raw.out when --out is omitted, and --out overrides it.
  const marksWork = path.join(temp, "marks-work");
  await mkdir(marksWork, { recursive: true });
  await copyFile(source, path.join(marksWork, "clip.mp4"));
  const marksPath = path.join(marksWork, "story-video.json");
  await writeFile(marksPath, JSON.stringify({
    video: "clip.mp4",
    out: "custom-marks-out",
    marks: [],
  }));
  const { stdout: marksJson } = await exec(
    process.execPath,
    [cli, "render", "--config", marksPath, "--no-gif", "--no-captions", "--json"],
    { cwd: marksWork, windowsHide: true, timeout: 60000 },
  );
  assert.equal(JSON.parse(marksJson).ok, true);
  assert.equal(existsSync(path.join(marksWork, "custom-marks-out", "demo-16x9.mp4")), true);
  assert.equal(existsSync(path.join(marksWork, "demo", "demo-16x9.mp4")), false);

  const marksOverrideOut = path.join(marksWork, "override-marks-out");
  const { stdout: marksOverrideJson } = await exec(
    process.execPath,
    [cli, "render", "--config", marksPath, "--out", marksOverrideOut, "--no-gif", "--no-captions", "--json"],
    { cwd: marksWork, windowsHide: true, timeout: 60000 },
  );
  assert.equal(JSON.parse(marksOverrideJson).ok, true);
  assert.equal(existsSync(path.join(marksOverrideOut, "demo-16x9.mp4")), true);
});
