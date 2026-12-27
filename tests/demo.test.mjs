import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import sharp from "sharp";
import { getFfmpegPath, probe } from "../scripts/lib/ffmpeg.mjs";

const exec = promisify(execFile);
const root = fileURLToPath(new URL("../", import.meta.url));

const REQUIRED_PACKAGED_FILES = [
  "bin/tabretake.mjs", "scripts/setup.mjs", "scripts/capture.mjs", "scripts/run.mjs", "scripts/mark.mjs",
  "scripts/lib/gif.mjs", "scripts/lib/review.mjs",
  "schemas/story.schema.json", "references/story.md", "references/rendering.md", "agents/openai.yaml",
  "examples/story.json", "examples/stories/readme.json", "examples/stories/release.json", "examples/site/index.html",
  "examples/video-pipeline/cut.mjs", "examples/video-pipeline/demo.mjs", "examples/video-pipeline/segments.json",
  "SKILL.md",
];

const VIDEO_PIPELINE_FILES = [
  "examples/video-pipeline/cut.mjs",
  "examples/video-pipeline/demo.mjs",
  "examples/video-pipeline/segments.json",
];

function assertPackagedManifest(pkg) {
  assert.equal(pkg.name, "@gnawbit/tabretake");
  for (const required of REQUIRED_PACKAGED_FILES) {
    assert.ok(pkg.files.some((file) => file.path === required), `${required} must be packaged`);
  }
  assert.deepEqual(
    pkg.files.filter((file) => file.path.startsWith("examples/video-pipeline/")).map((file) => file.path).sort(),
    VIDEO_PIPELINE_FILES,
  );
  assert.equal(pkg.files.some((file) => /^(?:\.serena|\.github|tests|demo|docs)\//.test(file.path)), false);
  assert.equal(pkg.files.some((file) => /(?:^|\/)(?:AGENTS(?:\.local)?\.md|auth\.json|\.env(?:\..*)?)$/.test(file.path)), false);
  assert.equal(pkg.files.some((file) => file.path === "bin/demo-reel.mjs"), false);
}

test("packaging check fails whenever any video-pipeline example file is omitted", { timeout: 60000 }, async (t) => {
  assert.ok(process.env.npm_execpath, "Run this integration test with npm test");
  const temp = await mkdtemp(path.join(os.tmpdir(), "tabretake-pack-neg-"));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const npm = (args, cwd) => exec(process.execPath, [process.env.npm_execpath, ...args], {
    cwd, windowsHide: true, timeout: 60000,
  });

  const rootPkg = JSON.parse(await readFile(path.join(root, "package.json"), "utf8"));
  for (const omitted of VIDEO_PIPELINE_FILES) {
    const fixture = path.join(temp, path.basename(omitted, path.extname(omitted)));
    await mkdir(fixture, { recursive: true });
    for (const rel of REQUIRED_PACKAGED_FILES) {
      if (rel === omitted) continue;
      const dest = path.join(fixture, rel);
      await mkdir(path.dirname(dest), { recursive: true });
      await writeFile(dest, await readFile(path.join(root, rel)));
    }
    const mutatedManifest = {
      ...rootPkg,
      files: rootPkg.files.filter((entry) => entry !== omitted),
    };
    await writeFile(path.join(fixture, "package.json"), JSON.stringify(mutatedManifest, null, 2) + "\n");

    const packed = await npm(["pack", "--dry-run", "--json"], fixture);
    const packages = JSON.parse(packed.stdout);
    const pkg = Array.isArray(packages) ? packages[0] : packages["@gnawbit/tabretake"];
    assert.equal(pkg.files.some((file) => file.path === omitted), false);
    assert.throws(
      () => assertPackagedManifest(pkg),
      new RegExp(`${omitted.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} must be packaged`),
    );
  }
});

test("installed package sets up and renders a demo outside its checkout", { timeout: 300000 }, async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), "tabretake-package-"));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const consumer = path.join(temp, "consumer app");
  const out = path.join(consumer, "demo output");
  await mkdir(consumer);
  assert.ok(process.env.npm_execpath, "Run this integration test with npm test");
  const npm = (args, cwd) => exec(process.execPath, [process.env.npm_execpath, ...args], {
    cwd, windowsHide: true, timeout: 120000,
  });
  const packed = await npm(["pack", "--json", "--pack-destination", temp], root);
  // npm 12 keys pack results by package name. Earlier versions return an array.
  const packages = JSON.parse(packed.stdout);
  const pkg = Array.isArray(packages) ? packages[0] : packages["@gnawbit/tabretake"];
  assertPackagedManifest(pkg);
  await npm(["install", "--include=optional", "--no-audit", "--no-fund", "--package-lock=false", path.join(temp, pkg.filename)], consumer);
  const installedCli = path.join(consumer, "node_modules", "@gnawbit", "tabretake", "bin", "tabretake.mjs");
  const installedVersion = await npm(["exec", "--offline", "--", "tabretake", "--version"], consumer);
  assert.equal(installedVersion.stdout.trim(), pkg.version);
  const capabilities = await exec(process.execPath, [installedCli, "capabilities", "--json"], { cwd: consumer, windowsHide: true });
  const parsedCaps = JSON.parse(capabilities.stdout);
  assert.equal(parsedCaps.commands.render.json, true);
  assert.equal(parsedCaps.commands.run.json, true);
  assert.equal(parsedCaps.commands.capture.json, true);
  assert.equal(parsedCaps.commands.mark.json, true);
  const installedStory = path.join(consumer, "node_modules", "@gnawbit", "tabretake", "examples", "story.json");
  const validation = await exec(process.execPath, [installedCli, "validate", "--config", installedStory, "--json"], {
    cwd: consumer, windowsHide: true,
  });
  assert.equal(JSON.parse(validation.stdout).ok, true);
  await exec(process.execPath, [installedCli, "setup"], {
    cwd: consumer, windowsHide: true, timeout: 60000,
  });
  const doctor = await exec(process.execPath, [installedCli, "doctor", "--json"], {
    cwd: consumer, windowsHide: true, timeout: 30000,
  });
  assert.equal(JSON.parse(doctor.stdout).ok, true);

  const existingRaw = path.join(out, "raw", "keep.txt");
  await mkdir(path.dirname(existingRaw), { recursive: true });
  await writeFile(existingRaw, "Existing project file");

  const { stdout } = await exec(process.execPath, [
    installedCli, "demo", "--port", "0", "--out", path.basename(out),
  ], { cwd: consumer, windowsHide: true, timeout: 150000 });
  const serverUrl = stdout.match(/Demo site: (http:\/\/127\.0\.0\.1:\d+)/)?.[1];
  assert.ok(serverUrl, "demo must report the listening URL");
  assert.notEqual(new URL(serverUrl).port, "0", "URL must contain the assigned port");
  assert.equal(await readFile(existingRaw, "utf8"), "Existing project file");
  assert.match(stdout, /tabretake render --config "demo output\/record\.json"/);

  const record = JSON.parse(await readFile(path.join(out, "record.json"), "utf8"));
  assert.equal(record.url, serverUrl, "recording must use the server's port");
  assert.deepEqual(record.events.map((event) => event.action), ["click", "type", "click", "click"]);

  await verifyOutput(out);
  for (const [story, project] of [["readme", "Launch plan"], ["release", "Release notes"]]) {
    await t.test(`installed ${story} story reaches its result`, async () => {
      const storyOut = path.join(consumer, story);
      await exec(process.execPath, [
        installedCli, "demo", "--story", story, "--port", "0", "--out", storyOut,
      ], { cwd: consumer, windowsHide: true, timeout: 150000 });
      const timeline = JSON.parse(await readFile(path.join(storyOut, "record.json"), "utf8"));
      assert.ok(timeline.events.some((event) => event.action === "type" && event.label === project));
      assert.equal(timeline.events.at(-1).zoom, false, "waiting for the result must preserve the final overview");
      // Each story waits for its created card; recording fails if the flow breaks.
      await verifyOutput(storyOut);
    });
  }
  await assert.rejects(exec(process.execPath, [
    installedCli, "demo", "--story", "../unknown", "--port", "not-a-port",
  ], { cwd: consumer, windowsHide: true }), /Unknown demo story/);

  await t.test("installed video-pipeline example records and cuts both takes outside the checkout", async () => {
    const pipelineWork = path.join(temp, "pipeline work");
    await mkdir(pipelineWork);
    const installedPipelineDemo = path.join(
      consumer, "node_modules", "@gnawbit", "tabretake", "examples", "video-pipeline", "demo.mjs",
    );
    await exec(process.execPath, [installedPipelineDemo], {
      cwd: pipelineWork, windowsHide: true, timeout: 180000,
    });
    const createdDirs = (await readdir(pipelineWork)).filter((entry) => entry.startsWith("demo-pipeline-"));
    assert.equal(createdDirs.length, 1, "video-pipeline demo must write one demo-pipeline-* output folder in cwd");
    const pipelineRoot = path.join(pipelineWork, createdDirs[0]);
    const timelines = {};
    for (const variant of ["original", "revised"]) {
      const variantDir = path.join(pipelineRoot, variant);
      const timeline = JSON.parse(await readFile(path.join(variantDir, "record.json"), "utf8"));
      timelines[variant] = timeline;
      const saveEvent = timeline.events.find((event) => event.stepId === "save");
      assert.ok(saveEvent, `${variant} timeline must record stepId "save"`);
      const savedCheckpoint = (timeline.checkpoints ?? []).find((point) => point.stepId === "saved");
      assert.ok(savedCheckpoint, `${variant} timeline must record checkpoint "saved"`);
      assert.equal(savedCheckpoint.changed, true);
      assert.ok(savedCheckpoint.t > savedCheckpoint.sinceT, `${variant} changed waitFor must observe transition after baseline`);

      const clipPath = path.join(variantDir, "clip.mp4");
      const clipInfo = await probe(clipPath);
      const stream = clipInfo.streams.find((item) => item.codec_type === "video");
      assert.equal(stream.codec_name, "h264");
      assert.equal(stream.r_frame_rate, "30/1");
      assert.equal(Number(stream.nb_frames), 75, `${variant} clip must cut 2.5s (75 frames at 30fps)`);
      await exec(getFfmpegPath(), ["-v", "error", "-xerror", "-i", clipPath, "-f", "null", "-"], {
        windowsHide: true, timeout: 30000,
      });
    }
    const originalClicks = timelines.original.events.filter((event) => event.action === "click");
    const revisedClicks = timelines.revised.events.filter((event) => event.action === "click");
    assert.deepEqual(originalClicks.map((event) => [event.stepId ?? null, event.label]), [
      ["save", "Save"],
    ]);
    assert.deepEqual(revisedClicks.map((event) => [event.stepId ?? null, event.label]), [
      [null, "Save draft"],
      ["save", "Confirm"],
    ]);
  });

  await t.test("an install without optional binaries can capture and explains how to restore rendering", async () => {
    const lean = path.join(temp, "lean");
    await mkdir(lean);
    await writeFile(path.join(lean, "package.json"), '{"private":true}');
    await npm(["install", "--offline", "--omit=optional", "--ignore-scripts", "--no-audit", "--no-fund", path.join(temp, pkg.filename)], lean);
    const leanCli = path.join(lean, "node_modules", "@gnawbit", "tabretake", "bin", "tabretake.mjs");
    // The capture command should reach its URL validation without loading Sharp.
    await assert.rejects(exec(process.execPath, [leanCli, "capture", "--url", "file:///example", "--json"]), error => {
      assert.match(JSON.parse(error.stdout).error.message, /http/i);
      return true;
    });
    await assert.rejects(exec(process.execPath, [leanCli, "run", "--config", installedStory, "--json"]), error => {
      const report = JSON.parse(error.stdout);
      assert.equal(report.error.code, "IMAGE_DEPENDENCY_MISSING");
      assert.match(report.error.hint, /--include=optional/);
      return true;
    });
  });
});

async function verifyOutput(out) {
  for (const [video, gif, poster, width, height] of [
    ["demo-16x9.mp4", "demo.gif", "poster.png", 1920, 1080],
    ["demo-9x16.mp4", "demo-9x16.gif", "poster-9x16.png", 1080, 1920],
  ]) {
    const videoPath = path.join(out, video);
    const info = await probe(videoPath);
    const stream = info.streams.find((item) => item.codec_type === "video");
    assert.equal(stream.codec_name, "h264");
    assert.equal(stream.width, width);
    assert.equal(stream.height, height);
    assert.equal(stream.r_frame_rate, "30/1");
    assert.ok(Number(info.format.duration) > 5, "video must contain the recorded story");
    await exec(getFfmpegPath(), ["-v", "error", "-xerror", "-i", videoPath, "-f", "null", "-"], {
      windowsHide: true, timeout: 30000,
    });

    const gifInfo = await sharp(path.join(out, gif)).metadata();
    assert.equal(gifInfo.format, "gif");
    assert.equal(gifInfo.width, width / 2);
    assert.equal(gifInfo.height, height / 2);
    assert.ok(gifInfo.pages > 1, "GIF must be animated");

    const posterImage = sharp(path.join(out, poster));
    const posterInfo = await posterImage.metadata();
    assert.equal(posterInfo.width, width);
    assert.equal(posterInfo.height, height);
    const stats = await posterImage.stats();
    assert.ok(stats.channels.some((channel) => channel.stdev > 1), "poster must not be blank");
  }
}
