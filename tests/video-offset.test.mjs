import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import sharp from "sharp";
import { ffmpeg, getFfmpegPath, probe, probeVideoMeta } from "../scripts/lib/ffmpeg.mjs";

const exec = promisify(execFile);
const cli = fileURLToPath(new URL("../bin/tabretake.mjs", import.meta.url));

test("render rejects videoOffset at or beyond video duration and preserves existing output", { timeout: 120000 }, async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "tabretake-video-offset-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  // Real 1.2s source: 0-0.4s red, 0.4-0.8s lime, 0.8-1.2s blue
  const source = path.join(dir, "source.mp4");
  await ffmpeg([
    "-f", "lavfi", "-i", "color=c=red:s=320x180:r=30:d=0.4",
    "-f", "lavfi", "-i", "color=c=lime:s=320x180:r=30:d=0.4",
    "-f", "lavfi", "-i", "color=c=blue:s=320x180:r=30:d=0.4",
    "-filter_complex", "[0:v][1:v][2:v]concat=n=3:v=1:a=0[v]",
    "-map", "[v]", "-c:v", "libx264", "-pix_fmt", "yuv420p", source,
  ]);
  const meta = await probeVideoMeta(source);

  // Produce a valid initial take first
  const out = path.join(dir, "out");
  await mkdir(out, { recursive: true });
  const validConfig = path.join(dir, "record-valid.json");
  await writeFile(validConfig, JSON.stringify({
    video: source,
    videoOffset: 0.2,
    duration: 0.8,
    events: [{ t: 100, action: "click", x: 160, y: 90 }],
  }));
  const validRun = await exec(process.execPath, [
    cli, "render", "--config", validConfig, "--out", out, "--no-gif", "--no-captions", "--json",
  ], { cwd: dir, windowsHide: true, timeout: 60000 });
  const validSummary = JSON.parse(validRun.stdout);
  assert.equal(validSummary.ok, true);
  assert.equal(validSummary.duration, 0.8);

  // Full FFmpeg decode of the valid render
  const outMp4 = path.join(out, "demo-16x9.mp4");
  await exec(getFfmpegPath(), ["-v", "error", "-xerror", "-i", outMp4, "-f", "null", "-"], {
    windowsHide: true, timeout: 30000,
  });
  const outInfo = await probe(outMp4);
  assert.ok(Math.abs(Number(outInfo.format.duration) - 0.8) < 0.05);
  const posterCenter = await sharp(path.join(out, "poster.png"))
    .extract({ left: 960, top: 540, width: 1, height: 1 }).removeAlpha().raw().toBuffer();
  assert.ok(posterCenter[2] > 230 && posterCenter[0] < 30, `valid render poster should show blue tail, got ${[...posterCenter]}`);

  // Snapshot previous take files
  const beforeVideo = await readFile(outMp4);
  const beforePoster = await readFile(path.join(out, "poster.png"));
  const beforeManifest = await readFile(path.join(out, "last-success.json"));

  // Out-of-bounds videoOffset (equal to duration, greater than duration, and past last frame PTS) must fail clearly and preserve old take
  for (const [label, offset] of [
    ["equal", meta.duration],
    ["greater", meta.duration + 0.75],
    ["after-last-frame-1.18", 1.18],
    ["after-last-frame-1.199", 1.199],
  ]) {
    const oobConfig = path.join(dir, `record-${label}.json`);
    await writeFile(oobConfig, JSON.stringify({
      video: source,
      videoOffset: offset,
      events: [],
    }));
    await assert.rejects(
      exec(process.execPath, [
        cli, "render", "--config", oobConfig, "--out", out, "--no-gif", "--no-captions", "--json",
      ], { cwd: dir, windowsHide: true, timeout: 60000 }),
      (error) => {
        const detail = JSON.parse(error.stdout).error;
        assert.equal(detail.code, "INVALID_VIDEO_OFFSET");
        assert.match(detail.message, /videoOffset/i);
        return true;
      },
    );
    assert.deepEqual(await readFile(outMp4), beforeVideo, `${label}: old video must be preserved`);
    assert.deepEqual(await readFile(path.join(out, "poster.png")), beforePoster, `${label}: old poster must be preserved`);
    assert.deepEqual(await readFile(path.join(out, "last-success.json")), beforeManifest, `${label}: old manifest must be preserved`);
    assert.deepEqual((await readdir(out)).filter((f) => f.startsWith(".tabretake-")), [], `${label}: no stage dir left behind`);
  }

  // Valid near-tail offset (1.15s < last frame PTS 1.1667s) and short 0.3s clip (videoOffset=0) must still succeed
  const nearTailOut = path.join(dir, "out-near-tail");
  await mkdir(nearTailOut, { recursive: true });
  const nearTailConfig = path.join(dir, "record-near-tail.json");
  await writeFile(nearTailConfig, JSON.stringify({ video: source, videoOffset: 1.15, events: [] }));
  const nearTailRes = await exec(process.execPath, [
    cli, "render", "--config", nearTailConfig, "--out", nearTailOut, "--no-gif", "--no-captions", "--json",
  ], { cwd: dir, windowsHide: true, timeout: 60000 });
  assert.equal(JSON.parse(nearTailRes.stdout).ok, true);
  const nearTailRgb = await sharp(path.join(nearTailOut, "poster.png"))
    .extract({ left: 960, top: 540, width: 1, height: 1 }).removeAlpha().raw().toBuffer();
  assert.ok(nearTailRgb[2] > 230 && nearTailRgb[0] < 30, `near-tail valid offset must retain blue source frame, got ${[...nearTailRgb]}`);

  const shortSource = path.join(dir, "short.mp4");
  await ffmpeg(["-f", "lavfi", "-i", "color=c=lime:s=320x180:r=30:d=0.3", "-c:v", "libx264", "-pix_fmt", "yuv420p", shortSource]);
  const shortOut = path.join(dir, "out-short");
  await mkdir(shortOut, { recursive: true });
  const shortConfig = path.join(dir, "record-short.json");
  await writeFile(shortConfig, JSON.stringify({ video: shortSource, videoOffset: 0, events: [] }));
  const shortRes = await exec(process.execPath, [
    cli, "render", "--config", shortConfig, "--out", shortOut, "--no-gif", "--no-captions", "--json",
  ], { cwd: dir, windowsHide: true, timeout: 60000 });
  assert.equal(JSON.parse(shortRes.stdout).ok, true);
  const shortRgb = await sharp(path.join(shortOut, "poster.png"))
    .extract({ left: 960, top: 540, width: 1, height: 1 }).removeAlpha().raw().toBuffer();
  assert.ok(shortRgb[1] > 230 && shortRgb[0] < 30, `short valid clip must still render source frame, got ${[...shortRgb]}`);
});
