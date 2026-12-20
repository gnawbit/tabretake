import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { mkdir, mkdtemp, readFile, rm, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import sharp from "sharp";
import { captureReplayCommand, runCapturedStory } from "../scripts/capture.mjs";
import { getFfmpegPath, probe } from "../scripts/lib/ffmpeg.mjs";
import { parseCommand } from "../scripts/lib/options.mjs";
import { errorReport } from "../scripts/lib/report.mjs";

const exec = promisify(execFile);
const cli = fileURLToPath(new URL("../bin/tabretake.mjs", import.meta.url));

test("only interactive capture --run errors offer a privacy-limited feedback link", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "tabretake-feedback-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(path.join(dir, "private-story.json"), "{}");
  const tty = "data:text/javascript," + encodeURIComponent(
    "for (const stream of [process.stdin,process.stdout,process.stderr]) Object.defineProperty(stream,'isTTY',{value:true})",
  );
  for (const [flags, interactive, ci, expected] of [
    [["--run"], true, "", true], [[], true, "", false], [["--run"], false, "", false],
    [["--run"], true, "true", false], [["--run", "--json"], true, "", false],
  ]) {
    const args = [...(interactive ? ["--import", tty] : []), cli, "capture", "--url",
      "http://localhost/private-app?key=private-test", "--out", "private-story.json", ...flags];
    await assert.rejects(exec(process.execPath, args, { cwd: dir, env: { ...process.env, CI: ci } }), error => {
      const link = error.stderr.match(/https:\/\/github\.com\/gnawbit\/tabretake\/issues\/new\?[^\s]+/);
      assert.equal(Boolean(link), expected);
      if (expected) {
        const params = new URL(link[0]).searchParams;
        assert.deepEqual([...params.keys()], ["template", "environment"]);
        assert.equal(params.get("template"), "first-demo.yml");
        assert.match(params.get("environment"), /capture --run: capture/);
        assert.doesNotMatch(link[0], /private|localhost/);
        assert.ok(error.stderr.indexOf("already exists") < link.index);
      }
      if (flags.includes("--json")) assert.equal(JSON.parse(error.stdout).ok, false);
      return true;
    });
  }
});

test("the suggested capture command reuses the saved session, output and render settings", () => {
  const { hint } = captureReplayCommand({
    "media-out": "release video", "no-gif": true, browser: "msedge", proxy: "private-proxy",
  }, { storyPath: "demo assets/story.json", storageState: "profiles/session state.json", next: true });
  assert.equal(hint.split("\n")[0], 'Next: tabretake run --config "demo assets/story.json" --out "release video" --vertical --no-gif --storage-state "profiles/session state.json" --browser msedge');
  assert.match(hint, /original --proxy/);
  assert.doesNotMatch(hint, /private-proxy/);
  const unusual = captureReplayCommand({}, { storyPath: "demo$story.json", next: true });
  assert.match(unusual.hint, /these arguments/);
});

test("suggested replay paths starting with a dash remain CLI option values", () => {
  const { args, hint } = captureReplayCommand({ "media-out": "./-media" }, {
    storyPath: "./-release story.json", storageState: "./-profile/state.json", next: true,
  });
  assert.equal(hint, 'Next: tabretake run --config "./-release story.json" --out ./-media --vertical --storage-state ./-profile/state.json');
  const { values } = parseCommand("run", args);
  assert.equal(values.config, "./-release story.json");
  assert.equal(values.out, "./-media");
  assert.equal(values["storage-state"], "./-profile/state.json");
});

test("captured story recovery retries the stage that failed", { timeout: 90000 }, async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "tabretake-capture-retry-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const storyPath = path.join(dir, "capture story.json");
  const out = path.join(dir, "media out");
  const blockingFile = path.join(out, "assets");
  await mkdir(out);
  await writeFile(blockingFile, "blocks rendering only");
  await writeFile(path.join(out, "record.json"), "old take");

  let clicks = 0;
  const server = createServer((req, res) => {
    if (req.url === "/clicked") {
      clicks += 1;
      res.end();
      return;
    }
    res.setHeader("Content-Type", "text/html");
    res.end('<button id="add" onclick="fetch(\'/clicked\')">Add</button>');
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const warnings = [];
  const reporter = { log() {}, warn: (message) => warnings.push(message) };
  const storageState = path.join(dir, "auth.json");
  await writeFile(storageState, JSON.stringify({ cookies: [], origins: [] }));
  const reopen = () => runCapturedStory({ "media-out": out, "no-gif": true }, { reporter, storyPath, storageState });
  const story = {
    url: `http://127.0.0.1:${server.address().port}`,
    viewport: { width: 320, height: 180 },
    initialWait: 0,
    tail: 250,
    steps: [{ action: "click", selector: "#missing", pause: 200, timeout: 180 }],
  };
  await writeFile(storyPath, JSON.stringify(story));
  await assert.rejects(reopen, (error) => {
    assert.equal(error.stage, "replay");
    const info = errorReport("capture", error).error;
    assert.equal(info.code, "TARGET_NOT_FOUND");
    assert.equal(info.step.index, 0);
    assert.ok(info.diagnostics.screenshotPath);
    assert.match(info.hint, /capture story\.json/);
    assert.deepEqual(info.recovery, {
      command: "run", args: ["--config", storyPath, "--out", out, "--no-gif", "--storage-state", storageState], storyPath,
    });
    return true;
  });
  assert.equal(await readFile(path.join(out, "record.json"), "utf8"), "old take");

  story.steps[0].selector = "#add";
  delete story.steps[0].timeout;
  await writeFile(storyPath, JSON.stringify(story));
  let retry;
  await assert.rejects(reopen, (error) => {
    assert.equal(error.stage, "render");
    const info = errorReport("capture", error).error;
    retry = info.recovery;
    const recovered = retry.args[1];
    assert.notEqual(path.dirname(recovered), out);
    assert.equal(path.dirname(path.dirname(recovered)), out);
    assert.deepEqual(retry, {
      command: "render", args: ["--config", recovered, "--no-gif"], storyPath,
    });
    return true;
  });
  assert.equal(clicks, 1);
  assert.equal(warnings.length, 2);
  assert.match(warnings[0], /captured actions again/);
  assert.equal(await readFile(path.join(out, "record.json"), "utf8"), "old take");

  await unlink(blockingFile);
  const { stdout } = await exec(process.execPath, [cli, retry.command, ...retry.args, "--json"], {
    cwd: dir, windowsHide: true, timeout: 60000,
  });
  assert.equal(JSON.parse(stdout).ok, true);
  assert.equal(await readFile(path.join(out, "record.json"), "utf8"), "old take");
  assert.equal(clicks, 1);
});

test("a strict README budget preserves the previous take and allows render-only recovery", { timeout: 90000 }, async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "tabretake-budget-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const server = createServer((req, res) => {
    res.setHeader("Content-Type", "text/html");
    res.end("<button>Test</button>");
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const storyPath = path.join(dir, "story.json");
  await writeFile(storyPath, JSON.stringify({
    url: `http://127.0.0.1:${server.address().port}`, viewport: { width: 320, height: 180 },
    initialWait: 0, tail: 400, steps: [{ action: "focus", selector: "button", pause: 100 }],
  }));
  const run = (...args) => exec(process.execPath, [cli, ...args, "--json"], { cwd: dir, windowsHide: true });
  await writeFile(path.join(dir, "demo.gif"), "previous");
  let retry;
  await assert.rejects(run("run", "--config", storyPath, "--out", dir, "--readme", "--max-size", "1KB"), error => {
    const result = JSON.parse(error.stdout).error;
    assert.equal(result.code, "GIF_SIZE_EXCEEDED");
    assert.ok(result.budget.smallestBytes > result.budget.targetBytes);
    assert.equal(result.recovery.command, "render");
    retry = result.recovery.args;
    assert.deepEqual(retry.slice(-3), ["--readme", "--max-size", "1KB"]);
    return true;
  });
  assert.equal(await readFile(path.join(dir, "demo.gif"), "utf8"), "previous");
  await new Promise(resolve => server.close(resolve));
  const result = JSON.parse((await run("render", ...retry.slice(0, -1), "1MB")).stdout);
  assert.equal(result.readme.withinTarget, true);
  assert.equal(result.reviews.length, 1);
  assert.ok(result.artifacts.some(a => a.kind === "report" && a.bytes > 0));
  assert.equal(await readFile(path.join(dir, "demo.gif"), "utf8"), "previous");
});

test("run executes record + render in one command with HiDPI scale and select action", { timeout: 120000 }, async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "tabretake-run-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const server = createServer((_req, res) => {
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.end(`<!doctype html>
      <select id="plan">
        <option value="basic">Basic</option>
        <option value="pro">Pro</option>
      </select>
      <button id="apply">Apply</button>
      <div id="status">Idle</div>
      <script>
        document.getElementById("apply").addEventListener("click", () => {
          document.getElementById("status").textContent = "Plan: " + document.getElementById("plan").value;
        });
      </script>`);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const storyPath = path.join(dir, "story.json");
  await writeFile(storyPath, JSON.stringify({
    url: `http://127.0.0.1:${server.address().port}`,
    viewport: { width: 640, height: 360 },
    scale: 2,
    initialWait: 0,
    tail: 300,
    brand: { preset: "daylight", frame: "phone" },
    steps: [
      { action: "select", selector: "#plan", value: "pro", caption: "Pick Pro", pause: 200 },
      { action: "click", selector: "#apply", caption: "Apply plan", pause: 200 },
      { action: "focus", selector: "#status", caption: "Ready", pause: 300 },
    ],
  }));

  const outDir = path.join(dir, "out");
  const { stdout } = await exec(process.execPath, [
    cli, "run", "--config", storyPath, "--out", outDir, "--vertical", "--no-gif", "--json",
  ], { cwd: dir, windowsHide: true, timeout: 90000 });

  const result = JSON.parse(stdout);
  assert.equal(result.ok, true);
  assert.equal(result.command, "run");
  assert.equal(result.eventCount, 3);
  assert.ok(result.artifacts.some((a) => a.kind === "timeline"));
  assert.ok(result.artifacts.some((a) => a.kind === "video" && a.layout === "landscape"));
  assert.ok(result.artifacts.some((a) => a.kind === "video" && a.layout === "vertical"));

  const timeline = JSON.parse(await readFile(path.join(outDir, "record.json"), "utf8"));
  const manifest = JSON.parse(await readFile(path.join(outDir, "last-success.json"), "utf8"));
  assert.deepEqual(manifest.artifacts.map(a => a.path), result.artifacts.map(a => path.basename(a.path)));
  const published = ["last-success.json", ...manifest.artifacts.map(a => a.path)];
  const readTake = () => Promise.all(published.map(file => readFile(path.join(outDir, file))));
  const original = await readTake();
  await assert.rejects(exec(process.execPath, [
    cli, "run", "--config", storyPath, "--out", outDir, "--poster-at", "9999", "--json",
  ], { cwd: dir, windowsHide: true }), error => {
    const { recovery } = JSON.parse(error.stdout).error;
    assert.equal(recovery.command, "render");
    assert.notEqual(path.dirname(recovery.args[1]), outDir);
    return true;
  });
  assert.deepEqual(await readTake(), original);
  assert.equal(timeline.scale, 2);
  assert.deepEqual(timeline.events.map((e) => e.action), ["select", "click", "focus"]);

  const rawInfo = await probe(path.join(outDir, "recording.webm"));
  const rawStream = rawInfo.streams.find((s) => s.codec_type === "video");
  assert.equal(rawStream.width, 1280);
  assert.equal(rawStream.height, 720);

  for (const file of ["demo-16x9.mp4", "demo-9x16.mp4"]) {
    await exec(getFfmpegPath(), ["-v", "error", "-xerror", "-i", path.join(outDir, file), "-f", "null", "-"], {
      windowsHide: true, timeout: 30000,
    });
  }

  // Ensure scale: 2 fills the entire 2x frame (not stuck in top-left quadrant with gray padding).
  // Sample after videoOffset so pre-navigation blank frames on slower runners do not trigger false failures.
  const framePng = path.join(outDir, "check-2x.png");
  const sampleAt = (timeline.videoOffset || 0) + Math.min(0.3, (timeline.duration || 0) / 2);
  await exec(getFfmpegPath(), ["-y", "-ss", sampleAt.toFixed(3), "-i", path.join(outDir, "recording.webm"), "-frames:v", "1", framePng]);
  const pixel = await sharp(framePng).extract({ left: 1100, top: 650, width: 1, height: 1 }).removeAlpha().raw().toBuffer();
  assert.ok(pixel[0] > 230 && pixel[1] > 230 && pixel[2] > 230, `2x HiDPI frame must fill bottom-right cleanly, got ${[...pixel]}`);
});

test("run supports marks configs directly and validates before running", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "tabretake-run-marks-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const badPath = path.join(dir, "bad.json");
  await writeFile(badPath, JSON.stringify({ url: "https://example.com", steps: [{ action: "bad" }] }));
  await assert.rejects(
    exec(process.execPath, [cli, "run", "--config", badPath, "--json"], { cwd: dir, windowsHide: true }),
    (error) => JSON.parse(error.stdout).error.code === "INVALID_CONFIG",
  );

  const source = path.join(dir, "source.mp4");
  await exec(getFfmpegPath(), ["-y", "-f", "lavfi", "-i", "color=c=navy:s=320x180:r=30:d=0.5", "-c:v", "libx264", "-pix_fmt", "yuv420p", source]);
  const marksPath = path.join(dir, "marks.json");
  await writeFile(marksPath, JSON.stringify({
    video: "source.mp4",
    marks: [{ t: 0.1, x: 0.5, y: 0.5, duration: 0, caption: "Zoom" }],
  }));

  const { stdout } = await exec(process.execPath, [
    cli, "run", "--config", marksPath, "--out", path.join(dir, "out"), "--no-gif", "--json",
  ], { cwd: dir, windowsHide: true, timeout: 60000 });
  const result = JSON.parse(stdout);
  assert.equal(result.ok, true);
  assert.equal(result.eventCount, undefined);
  assert.ok(result.artifacts.some((a) => a.kind === "video" && a.layout === "landscape"));
});
