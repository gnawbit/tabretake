import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import sharp from "sharp";
import { ffmpeg } from "../scripts/lib/ffmpeg.mjs";
import { optimizeGif } from "../scripts/lib/gif.mjs";

test("UI GIFs shrink without dropping frames, changing dimensions or losing a status change", async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "gif-ui-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const video = path.join(dir, "source.mp4");
  const file = path.join(dir, "demo.gif");
  const prior = path.join(dir, "prior.gif");
  const panel = path.join(dir, "panel.png");
  await sharp(Buffer.from(`<svg width="640" height="360" xmlns="http://www.w3.org/2000/svg">
    <linearGradient id="bg" x2="1" y2="1"><stop stop-color="#c6deff"/><stop offset="1" stop-color="#f4f6ff"/></linearGradient>
    <rect width="640" height="360" fill="url(#bg)"/><rect x="60" y="50" width="520" height="260" rx="16" fill="white"/>
    <rect x="120" y="130" width="400" height="100" rx="10" fill="#194365"/>
  </svg>`)).png().toFile(panel);
  await ffmpeg(["-loop", "1", "-framerate", "30", "-i", panel, "-t", "1",
    "-vf", "drawbox=x=180:y=160:w=280:h=40:color=lime:t=fill:enable='gte(t,0.5)'",
    "-c:v", "libx264", "-pix_fmt", "yuv420p", video]);
  await ffmpeg(["-i", video, "-vf", "fps=15,scale=480:-1:flags=lanczos,split[a][b];" +
    "[a]palettegen=max_colors=128[p];[b][p]paletteuse=dither=bayer:bayer_scale=3", "-loop", "0", prior]);
  const report = await optimizeGif(video, file, 480);
  const gif = await readFile(file);
  assert.equal(report.attempts, 1);
  assert.ok(gif.length < (await stat(prior)).size);
  const { width, height, pages, delay, loop } = await sharp(gif).metadata();
  assert.deepEqual([width, height, pages, loop], [480, 270, 15, 0]);
  assert.ok(Math.abs(delay.reduce((sum, ms) => sum + ms, 0) - 1000) <= 10);
  const green = async page => (await sharp(gif, { page }).extract({ left: 240, top: 135, width: 1, height: 1 })
    .raw().toBuffer())[1];
  assert.ok(await green(0) < 100 && await green(14) > 200);
});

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
