import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createServer } from "node:http";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import sharp from "sharp";
import { capture, captureReplayCommand, runCapturedStory } from "../scripts/capture.mjs";
import { getFfmpegPath, probe } from "../scripts/lib/ffmpeg.mjs";
import { parseCommand } from "../scripts/lib/options.mjs";
import { renderRecordCommand } from "../scripts/lib/replay-command.mjs";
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
    assert.equal(info.stage, "replay");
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
    assert.equal(info.stage, "render");
    retry = info.recovery;
    const recovered = retry.args[1];
    const isolatedDir = path.dirname(recovered);
    assert.notEqual(isolatedDir, out);
    assert.equal(path.dirname(isolatedDir), out);
    assert.deepEqual(retry, {
      command: "render", args: ["--config", recovered, "--no-gif"], outputDir: isolatedDir, storyPath,
    });
    assert.ok(info.hint.includes(isolatedDir), "render recovery hint must state the isolated recovery output directory");
    assert.equal(info.hint.match(/tabretake render\b/g)?.length, 1, "render recovery command must not be duplicated");
    assert.match(info.hint, /tabretake render (?:--config |and these arguments: \["--config",)/);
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

test("post-submit ENOSPC writing temp record.json reports save stage and preserved video without suggesting retry run", { timeout: 120000 }, async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "tabretake-enospc-save-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const hits = [];
  const server = createServer((req, res) => {
    if (req.url.startsWith("/hit?")) {
      hits.push(req.url.slice(5));
      res.writeHead(204).end();
      return;
    }
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.end('<!doctype html><button id="a" onclick="fetch(\'/hit?done\',{keepalive:true})">Save</button>');
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const storyPath = path.join(dir, "captured.json");
  await writeFile(storyPath, JSON.stringify({
    url: `http://127.0.0.1:${server.address().port}/`,
    viewport: { width: 480, height: 320 },
    initialWait: 0,
    tail: 200,
    steps: [{ action: "click", selector: "#a", pause: 100 }],
  }, null, 2));

  const enospcPreload = `
    import fs from "node:fs/promises";
    import path from "node:path";
    import { syncBuiltinESMExports } from "node:module";
    const origWriteFile = fs.writeFile;
    fs.writeFile = async (...args) => {
      if (path.basename(String(args[0])).startsWith(".record.json.")) {
        throw Object.assign(new Error("simulated disk full"), { code: "ENOSPC" });
      }
      return origWriteFile(...args);
    };
    syncBuiltinESMExports();
  `;

  // 1) runCapturedStory (capture --run path) must NOT fall back to stage: "replay" or Retry: tabretake run.
  const captureOut = path.join(dir, "capture-out");
  const captureUrl = new URL("../scripts/capture.mjs", import.meta.url).href;
  const reportUrl = new URL("../scripts/lib/report.mjs", import.meta.url).href;
  const runner = `
    import { runCapturedStory } from ${JSON.stringify(captureUrl)};
    import { errorReport } from ${JSON.stringify(reportUrl)};
    try {
      await runCapturedStory({ "media-out": ${JSON.stringify(captureOut)}, "no-gif": true, "no-captions": true }, {
        reporter: { log() {}, warn() {} },
        storyPath: ${JSON.stringify(storyPath)},
      });
    } catch (error) {
      console.log(JSON.stringify({
        code: error.code,
        stage: error.stage,
        recovery: error.recovery,
        hint: error.hint,
        report: errorReport("capture", error),
      }));
      process.exitCode = 1;
    }
  `;

  let captureDetail;
  await assert.rejects(
    exec(process.execPath, [
      "--import", `data:text/javascript,${encodeURIComponent(enospcPreload)}`,
      "--input-type=module",
      "-e", runner,
    ], { cwd: dir, windowsHide: true, timeout: 60000 }),
    (error) => {
      captureDetail = JSON.parse(String(error.stdout).trim());
      return true;
    },
  );
  assert.deepEqual(hits, ["done"], "browser action actually submitted before ENOSPC");
  assert.equal(captureDetail.code, "RECORD_SAVE_FAILED");
  assert.equal(captureDetail.stage, "save");
  assert.equal(captureDetail.recovery?.actionsExecuted, true);
  assert.equal(captureDetail.recovery?.command, undefined, "must not suggest replay run command");
  assert.equal(captureDetail.recovery?.args, undefined);
  assert.equal(captureDetail.recovery?.storyPath, storyPath);
  assert.ok(captureDetail.recovery?.stageDir && existsSync(captureDetail.recovery.stageDir));
  assert.ok(captureDetail.recovery?.videoPath && existsSync(captureDetail.recovery.videoPath));
  assert.ok((await stat(captureDetail.recovery.videoPath)).size > 100);
  assert.match(captureDetail.hint, /Browser actions already ran/);
  assert.ok(captureDetail.hint.includes(captureDetail.recovery.videoPath));
  assert.ok(captureDetail.hint.includes(JSON.stringify(storyPath)));
  assert.doesNotMatch(captureDetail.hint, /Retry:|tabretake run|tabretake render/);
  assert.equal(captureDetail.report.ok, false);
  assert.equal(captureDetail.report.error.code, "RECORD_SAVE_FAILED");
  assert.equal(captureDetail.report.error.stage, "save");
  assert.equal(captureDetail.report.error.recovery.command, undefined);
  assert.equal(captureDetail.report.error.recovery.args, undefined);
  assert.equal(captureDetail.report.error.recovery.videoPath, captureDetail.recovery.videoPath);

  // 2) CLI `tabretake run` tested in both human-readable and --json modes.
  for (const mode of ["text", "json"]) {
    const out = path.join(dir, `cli-run-${mode}`);
    await assert.rejects(
      exec(process.execPath, [
        "--import", `data:text/javascript,${encodeURIComponent(enospcPreload)}`,
        cli, "run", "--config", storyPath, "--out", out, "--no-gif", "--no-captions",
        ...(mode === "json" ? ["--json"] : []),
      ], { cwd: dir, windowsHide: true, timeout: 60000 }),
      (error) => {
        assert.equal(error.code, 1);
        if (mode === "json") {
          const parsed = JSON.parse(error.stdout);
          assert.equal(parsed.ok, false);
          assert.equal(parsed.error.code, "RECORD_SAVE_FAILED");
          assert.equal(parsed.error.stage, "save");
          assert.equal(parsed.error.recovery.actionsExecuted, true);
          assert.equal(parsed.error.recovery.command, undefined);
          assert.equal(parsed.error.recovery.args, undefined);
          assert.ok(parsed.error.recovery.videoPath && existsSync(parsed.error.recovery.videoPath));
          assert.match(parsed.error.hint, /Browser actions already ran/);
          assert.doesNotMatch(parsed.error.hint, /Retry:|tabretake run|tabretake render/);
        } else {
          assert.match(error.stderr, /Error: Failed to save recording outputs: simulated disk full/);
          assert.match(error.stderr, /Hint: .*Browser actions already ran/);
          assert.match(error.stderr, /recording\.webm/);
          assert.doesNotMatch(error.stderr, /Retry:|tabretake run|tabretake render/);
        }
        return true;
      },
    );
  }
  assert.equal(hits.length, 3);
});

test("capture --run propagates side-effect recovery state without recommending replay", { timeout: 120000 }, async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "tabretake-capture-sidefx-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  let slowPosts = 0;
  const sideEffects = [];
  const server = createServer((req, res) => {
    const u = new URL(req.url, "http://127.0.0.1");
    if (u.pathname === "/slow-submit") {
      slowPosts += 1;
      // Hold navigation open until the client times out after submitting.
      req.resume();
      return;
    }
    if (u.pathname === "/hit") {
      sideEffects.push(u.searchParams.get("k"));
      res.writeHead(204).end();
      return;
    }
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    if (u.pathname === "/slow") {
      res.end('<form method="post" action="/slow-submit"><button id="pay">Pay</button></form>');
    } else if (u.pathname === "/mask") {
      res.end(`<button id="pay" onmouseenter="setTimeout(() => { document.getElementById('mask').style.display='block'; }, 70)">Pay</button>
        <div id="mask" style="display:none;position:fixed;inset:0;background:rgba(0,0,0,0.4);z-index:10">Processing</div>`);
    } else {
      res.end(`<button id="act" onclick="fetch('/hit?k=clicked',{method:'POST',keepalive:true})">Act</button>`);
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => {
    server.closeAllConnections?.();
    server.close(resolve);
  }));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const silent = { log() {}, warn() {} };

  // 1. Slow form POST timeout -> actionsMayHaveExecuted:true, no command/args, single POST.
  const slowStory = path.join(dir, "slow.json");
  await writeFile(slowStory, JSON.stringify({
    url: `${baseUrl}/slow`, viewport: { width: 480, height: 320 }, initialWait: 0, tail: 50,
    steps: [{ action: "click", selector: "#pay", timeout: 2000, pause: 0 }],
  }));
  await assert.rejects(
    runCapturedStory({ "media-out": path.join(dir, "out-slow"), "no-gif": true }, { reporter: silent, storyPath: slowStory }),
    (error) => {
      const info = errorReport("capture", error).error;
      assert.equal(info.stage, "replay");
      assert.equal(info.code, "STEP_TIMEOUT");
      assert.deepEqual(info.recovery, { actionsMayHaveExecuted: true, storyPath: slowStory });
      assert.doesNotMatch(info.hint, /Retry:|tabretake run|before retrying/i);
      return true;
    },
  );
  assert.equal(slowPosts, 1);

  // 2. Late overlay unknown dispatch -> actionsMayHaveExecuted:true, no command/args.
  const maskStory = path.join(dir, "mask.json");
  await writeFile(maskStory, JSON.stringify({
    url: `${baseUrl}/mask`, viewport: { width: 480, height: 320 }, initialWait: 0, tail: 50,
    steps: [{ action: "click", selector: "#pay", timeout: 1500, pause: 0 }],
  }));
  await assert.rejects(
    runCapturedStory({ "media-out": path.join(dir, "out-mask"), "no-gif": true }, { reporter: silent, storyPath: maskStory }),
    (error) => {
      const info = errorReport("capture", error).error;
      assert.equal(info.stage, "replay");
      assert.deepEqual(info.recovery, { actionsMayHaveExecuted: true, storyPath: maskStory });
      assert.equal(info.diagnostics?.coveredBy?.selector, "#mask");
      assert.doesNotMatch(info.hint, /Retry:|tabretake run|before retrying/i);
      return true;
    },
  );

  // 3. Prior step click executed, next step missing -> actionsExecuted:true, no command/args.
  const priorStory = path.join(dir, "prior.json");
  await writeFile(priorStory, JSON.stringify({
    url: `${baseUrl}/`, viewport: { width: 480, height: 320 }, initialWait: 0, tail: 50,
    steps: [
      { action: "click", selector: "#act", pause: 0 },
      { action: "click", selector: "#missing", timeout: 180, pause: 0 },
    ],
  }));
  await assert.rejects(
    runCapturedStory({ "media-out": path.join(dir, "out-prior"), "no-gif": true }, { reporter: silent, storyPath: priorStory }),
    (error) => {
      const info = errorReport("capture", error).error;
      assert.equal(info.stage, "replay");
      assert.equal(info.code, "TARGET_NOT_FOUND");
      assert.deepEqual(info.recovery, { actionsExecuted: true, storyPath: priorStory });
      assert.doesNotMatch(info.hint, /Retry:|tabretake run|before retrying/i);
      return true;
    },
  );
  assert.deepEqual(sideEffects, ["clicked"]);
});

test("record Next command reuses replay-command path escaping for dash and special characters", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "tabretake-record-next-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const dashCmd = renderRecordCommand(path.join(dir, "-dash out", "record.json"), { next: true, cwd: dir });
  assert.equal(dashCmd.hint, 'Next: tabretake render --config "./-dash out/record.json"');
  assert.equal(parseCommand("render", dashCmd.args).values.config, "./-dash out/record.json");

  const metaCmd = renderRecordCommand(path.join(dir, "semi;out$1", "record.json"), { next: true, cwd: dir });
  assert.match(metaCmd.hint, /^Next with tabretake render and these arguments:/);

  const server = createServer((_req, res) => {
    res.setHeader("Content-Type", "text/html");
    res.end("<button id='ok'>OK</button>");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const storyPath = path.join(dir, "story.json");
  await writeFile(storyPath, JSON.stringify({
    url: `http://127.0.0.1:${server.address().port}/`,
    viewport: { width: 320, height: 180 },
    initialWait: 0,
    tail: 50,
    steps: [{ action: "click", selector: "#ok", pause: 0 }],
  }));

  // Resolve from the child's cwd. macOS can expose the same temporary directory
  // through /var in TMPDIR and /private/var in process.cwd().
  const { stdout: dashStdout } = await exec(process.execPath, [cli, "record", "--config", storyPath, "--out", "./-dash"], {
    cwd: dir, windowsHide: true, timeout: 45000,
  });
  assert.match(dashStdout, /Next: tabretake render --config \.\/-dash\/record\.json/);

  const { stdout: semiStdout } = await exec(process.execPath, [cli, "record", "--config", storyPath, "--out", "./semi;dir"], {
    cwd: dir, windowsHide: true, timeout: 45000,
  });
  assert.match(semiStdout, /Next with tabretake render and these arguments:/);
});

test("run suggests render-only recovery only when timeline and video are complete and no other recovery exists", { timeout: 120000 }, async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "tabretake-run-render-gate-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const server = createServer((_req, res) => {
    res.setHeader("Content-Type", "text/html");
    res.end("<button id='ok'>OK</button>");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const storyPath = path.join(dir, "story.json");
  await writeFile(storyPath, JSON.stringify({
    url: `http://127.0.0.1:${server.address().port}/`,
    viewport: { width: 320, height: 180 },
    initialWait: 0,
    tail: 100,
    steps: [{ action: "click", selector: "#ok", pause: 0 }],
  }));

  // 1. Missing/emptied recording.webm when render fails -> must NOT suggest tabretake render; reports actionsExecuted:true without command/args.
  const outMissingVideo = path.join(dir, "out-missing-video");
  const tamperVideoPreload = `
    import fs from "node:fs/promises";
    import path from "node:path";
    import { syncBuiltinESMExports } from "node:module";
    const origReadFile = fs.readFile;
    let emptied = false;
    fs.readFile = async (...args) => {
      const target = String(args[0]);
      if (!emptied && path.basename(target) === "record.json" && target.includes(".tabretake-take-")) {
        emptied = true;
        await fs.unlink(path.join(path.dirname(target), "recording.webm")).catch(() => {});
      }
      return origReadFile(...args);
    };
    syncBuiltinESMExports();
  `;
  await assert.rejects(
    exec(process.execPath, [
      "--import", `data:text/javascript,${encodeURIComponent(tamperVideoPreload)}`,
      cli, "run", "--config", storyPath, "--out", outMissingVideo, "--poster-at", "9999", "--no-gif", "--no-captions", "--json",
    ], { cwd: dir, windowsHide: true, timeout: 60000 }),
    (error) => {
      const detail = JSON.parse(error.stdout).error;
      assert.equal(detail.stage, "render");
      assert.equal(detail.recovery?.actionsExecuted, true);
      assert.equal(detail.recovery?.command, undefined, "must not suggest render when recording.webm is missing");
      assert.equal(detail.recovery?.args, undefined);
      assert.ok(detail.recovery?.stageDir);
      assert.doesNotMatch(detail.hint, /Retry:|tabretake render|tabretake run/i);
      return true;
    },
  );

  // 2. Existing recovery from PUBLISH_ROLLBACK_FAILED -> must NOT append duplicate render command, MUST add actionsExecuted:true + do-not-replay note.
  const outRollback = path.join(dir, "out-rollback");
  await mkdir(outRollback, { recursive: true });
  await writeFile(path.join(outRollback, "demo-16x9.mp4"), "OLD_VIDEO");
  await writeFile(path.join(outRollback, "poster.png"), "OLD_POSTER");
  await writeFile(path.join(outRollback, "last-success.json"), JSON.stringify({
    artifacts: [
      { kind: "video", path: "demo-16x9.mp4" },
      { kind: "poster", path: "poster.png" },
    ],
  }));
  const rollbackPreload = `
    import fs from "node:fs/promises";
    import path from "node:path";
    import { syncBuiltinESMExports } from "node:module";
    const origRename = fs.rename;
    const outDir = ${JSON.stringify(outRollback)};
    let failed = false;
    fs.rename = async (src, dst) => {
      const s = String(src), d = String(dst);
      if (!failed && d === path.join(outDir, "last-success.json") && !s.includes(".previous-")) {
        failed = true;
        throw Object.assign(new Error("INJECTED_PUBLISH_FAIL"), { code: "EACCES" });
      }
      if (failed && s.includes(".previous-") && d === path.join(outDir, "poster.png")) {
        throw Object.assign(new Error("INJECTED_ROLLBACK_FAIL"), { code: "EPERM" });
      }
      return origRename(src, dst);
    };
    syncBuiltinESMExports();
  `;
  await assert.rejects(
    exec(process.execPath, [
      "--import", `data:text/javascript,${encodeURIComponent(rollbackPreload)}`,
      cli, "run", "--config", storyPath, "--out", outRollback, "--no-gif", "--no-captions", "--json",
    ], { cwd: dir, windowsHide: true, timeout: 60000 }),
    (error) => {
      const detail = JSON.parse(error.stdout).error;
      assert.equal(detail.code, "PUBLISH_ROLLBACK_FAILED");
      assert.equal(detail.stage, "render");
      assert.ok(detail.recovery?.backupDir);
      assert.equal(detail.recovery?.actionsExecuted, true, "post-record rollback failure must set actionsExecuted:true");
      assert.equal(detail.recovery?.command, undefined, "existing recovery must not be replaced by render command");
      assert.match(detail.hint, /Browser actions already ran.*do not replay/i);
      assert.doesNotMatch(detail.hint, /Retry:|tabretake render\b|Recorded timeline still available/i);
      return true;
    },
  );

  // 3. Non-JSON run failures with plain code-less Error (--zoom 99, --poster-at 9999, publish dir conflict) still print Error + Hint without stack trace.
  const dirConflictOut = path.join(dir, "out-dir-conflict");
  await mkdir(path.join(dirConflictOut, "demo-16x9.mp4"), { recursive: true });
  for (const [label, extraFlags, outTarget] of [
    ["zoom-99", ["--zoom", "99", "--no-gif", "--no-captions"], path.join(dir, "out-zoom-99")],
    ["poster-9999", ["--poster-at", "9999", "--no-gif", "--no-captions"], path.join(dir, "out-poster-9999")],
    ["dir-conflict", ["--no-gif", "--no-captions"], dirConflictOut],
  ]) {
    await assert.rejects(
      exec(process.execPath, [cli, "run", "--config", storyPath, "--out", outTarget, ...extraFlags], {
        cwd: dir, windowsHide: true, timeout: 60000,
      }),
      (error) => {
        assert.equal(error.code, 1);
        assert.match(error.stderr, /^Error:/m, `${label}: expected Error: header`);
        assert.match(error.stderr, /^Hint:/m, `${label}: non-JSON must preserve Hint:`);
        assert.match(error.stderr, /tabretake render (?:--config |and these arguments: \["--config",)/, `${label}: non-JSON must keep render-only recovery hint`);
        assert.doesNotMatch(error.stderr, /\n\s+at /, `${label}: non-JSON must not dump raw stack trace`);
        return true;
      },
    );
  }

  // 4. run --readme partial failure writing report.json leaves review.png in takeDir; recovery redirects to a fresh isolated dir and executes cleanly without overwriting out.
  const readmeOut = path.join(dir, "out-readme-partial");
  await mkdir(readmeOut, { recursive: true });
  await writeFile(path.join(readmeOut, "demo.gif"), "PREVIOUS_GIF");
  await writeFile(path.join(readmeOut, "review.png"), "PREVIOUS_REVIEW");
  await writeFile(path.join(readmeOut, "last-success.json"), JSON.stringify({
    artifacts: [
      { kind: "gif", path: "demo.gif" },
      { kind: "review", path: "review.png" },
    ],
  }));
  const reportFailPreload = `
    import fs from "node:fs/promises";
    import path from "node:path";
    import { syncBuiltinESMExports } from "node:module";
    const origWriteFile = fs.writeFile;
    fs.writeFile = async (target, data, opts) => {
      if (path.basename(String(target)) === "report.json" && String(target).includes(".tabretake-take-")) {
        throw Object.assign(new Error("INJECTED_REPORT_WRITE_FAIL"), { code: "ENOSPC" });
      }
      return origWriteFile(target, data, opts);
    };
    syncBuiltinESMExports();
  `;
  let readmeDetail;
  await assert.rejects(
    exec(process.execPath, [
      "--import", `data:text/javascript,${encodeURIComponent(reportFailPreload)}`,
      cli, "run", "--config", storyPath, "--out", readmeOut, "--readme", "--no-captions", "--json",
    ], { cwd: dir, windowsHide: true, timeout: 60000 }),
    (error) => {
      readmeDetail = JSON.parse(error.stdout).error;
      return true;
    },
  );
  assert.equal(readmeDetail.stage, "render");
  assert.equal(readmeDetail.recovery?.command, "render");
  const pollutedTakeDir = path.dirname(readmeDetail.recovery.args[1]);
  assert.ok(existsSync(path.join(pollutedTakeDir, "review.png")), "partial review.png should remain in polluted takeDir");
  assert.notEqual(readmeDetail.recovery.outputDir, pollutedTakeDir, "must choose a fresh isolated recovery outputDir");
  assert.ok(readmeDetail.recovery.args.includes("--out"), "recovery args must pass --out to fresh isolated recovery dir");
  assert.ok(readmeDetail.hint.includes(readmeDetail.recovery.outputDir));

  // Actually execute the suggested recovery command and verify outputs & zero overwrite of readmeOut.
  const { stdout: recoveredStdout } = await exec(
    process.execPath,
    [cli, readmeDetail.recovery.command, ...readmeDetail.recovery.args, "--json"],
    { cwd: dir, windowsHide: true, timeout: 60000 },
  );
  const recoveredReport = JSON.parse(recoveredStdout);
  assert.equal(recoveredReport.ok, true);
  assert.ok(existsSync(path.join(readmeDetail.recovery.outputDir, "report.json")));
  assert.ok(existsSync(path.join(readmeDetail.recovery.outputDir, "review.png")));
  assert.ok(existsSync(path.join(readmeDetail.recovery.outputDir, "embed.md")));
  assert.equal(await readFile(path.join(readmeOut, "demo.gif"), "utf8"), "PREVIOUS_GIF");
  assert.equal(await readFile(path.join(readmeOut, "review.png"), "utf8"), "PREVIOUS_REVIEW");
});

const publishLockUrl = new URL("../scripts/lib/publish-lock.mjs", import.meta.url).href;

async function startRunLockHolder(t, dir) {
  const scriptPath = path.join(dir, "run-lock-holder.mjs");
  await writeFile(scriptPath, `
    import { createInterface } from "node:readline";
    import { acquirePublishLock } from ${JSON.stringify(publishLockUrl)};
    const held = new Map();
    const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
    rl.on("line", async (line) => {
      if (!line.trim()) return;
      try {
        const msg = JSON.parse(line);
        if (msg.cmd === "acquire") {
          const lock = await acquirePublishLock(msg.outDir);
          held.set(msg.outDir, lock);
          process.stdout.write(JSON.stringify({ ok: true, pid: process.pid, token: lock.token, lockFile: lock.lockFile }) + "\\n");
        } else if (msg.cmd === "release") {
          const lock = held.get(msg.outDir);
          held.delete(msg.outDir);
          if (lock) await lock.release();
          process.stdout.write(JSON.stringify({ ok: true }) + "\\n");
        } else if (msg.cmd === "quit") {
          for (const lock of held.values()) await lock.release().catch(() => {});
          held.clear();
          process.stdout.write(JSON.stringify({ ok: true }) + "\\n");
          process.exit(0);
        }
      } catch (error) {
        process.stdout.write(JSON.stringify({ ok: false, code: error.code || null, message: error.message }) + "\\n");
      }
    });
  `);
  const child = spawn(process.execPath, [scriptPath], {
    windowsHide: true,
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stderr = "";
  let buf = "";
  const waiters = [];
  child.stderr.on("data", (chunk) => { stderr += chunk.toString(); });
  child.stdout.on("data", (chunk) => {
    buf += chunk.toString();
    let idx;
    while ((idx = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (line && waiters.length > 0) waiters.shift().resolve(JSON.parse(line));
    }
  });
  child.on("exit", (code) => {
    while (waiters.length > 0) waiters.shift().reject(new Error(`lock holder exited (${code}): ${stderr}`));
  });
  t.after(() => { if (child.exitCode === null) child.kill("SIGKILL"); });
  const send = (payload) => new Promise((resolve, reject) => {
    waiters.push({ resolve, reject });
    child.stdin.write(JSON.stringify(payload) + "\n");
  });
  return {
    pid: child.pid,
    async acquire(outDir) {
      const res = await send({ cmd: "acquire", outDir });
      assert.equal(res.ok, true, `holder acquire failed: ${res.message}`);
      return res;
    },
    async release(outDir) {
      const res = await send({ cmd: "release", outDir });
      assert.equal(res.ok, true, `holder release failed: ${res.message}`);
    },
    async close() {
      if (child.exitCode === null) await send({ cmd: "quit" }).catch(() => {});
    },
  };
}

test("capture --run handles pre-capture lock, post-capture pre-replay lock, late publish lock, and preflight precedence", { timeout: 180000 }, async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "tabretake-capture-lock-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const holder = await startRunLockHolder(t, dir);
  const counts = { visits: 0, submits: 0, uploads: 0 };
  let onSubmit = null;
  const server = createServer(async (req, res) => {
    if (req.url === "/upload" && req.method === "POST") {
      counts.uploads += 1;
      req.resume();
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (req.url === "/submit" && req.method === "POST") {
      counts.submits += 1;
      req.resume();
      if (onSubmit) await onSubmit();
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (req.url === "/") {
      counts.visits += 1;
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.end(`<!doctype html>
        <button id="upload-btn" type="button" onclick="document.getElementById('file-input').click()">Upload</button>
        <input id="file-input" type="file" hidden>
        <button id="submit-btn" type="button">Submit</button>
        <div id="status">Idle</div>
        <script>
          document.getElementById("file-input").addEventListener("change", async (e) => {
            const name = e.target.files?.[0]?.name || "";
            await fetch("/upload", { method: "POST", body: name, keepalive: true });
            document.getElementById("status").textContent = "Uploaded:" + name;
          });
          document.getElementById("submit-btn").addEventListener("click", async () => {
            await fetch("/submit", { method: "POST", keepalive: true });
            document.getElementById("status").textContent = "Submitted";
          });
        </script>`);
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}/`;
  await writeFile(path.join(dir, "sample.csv"), "id,name\n1,fictional\n");

  const resetCounts = () => {
    counts.visits = 0;
    counts.submits = 0;
    counts.uploads = 0;
    onSubmit = null;
  };

  // 1) Pre-capture --media-out lock: fails before login and captureSession with actionsExecuted: false and 0 visits.
  const preMediaOut = path.join(dir, "pre-media-out");
  await mkdir(preMediaOut, { recursive: true });
  await writeFile(path.join(preMediaOut, "demo-16x9.mp4"), "OLD_CAPTURE_MP4");
  const preManifest = JSON.stringify({ artifacts: [{ kind: "video", path: "demo-16x9.mp4" }] });
  await writeFile(path.join(preMediaOut, "last-success.json"), preManifest);
  const preStoryPath = path.join(dir, "pre-capture-story.json");
  await holder.acquire(preMediaOut);
  try {
    let loginCalls = 0;
    let captureCalls = 0;
    let replayCalls = 0;
    await assert.rejects(
      capture(
        ["--url", url, "--out", preStoryPath, "--run", "--media-out", preMediaOut, "--no-gif", "--no-captions"],
        {
          loginAndSave: async () => { loginCalls += 1; return path.join(dir, "auth.json"); },
          runCaptureSession: async () => { captureCalls += 1; return { discarded: false, story: null }; },
          runCapturedStory: async () => { replayCalls += 1; return { artifacts: [] }; },
        },
      ),
      (error) => {
        assert.equal(error.code, "OUTPUT_BUSY");
        assert.equal(error.stage, "preflight");
        assert.deepEqual(error.recovery, { actionsExecuted: false, targetOutputDir: preMediaOut });
        assert.equal(error.recovery.command, undefined);
        assert.match(error.hint, /--media-out/);
        assert.match(error.hint, /No browser actions ran in this run\./);
        return true;
      },
    );
    assert.equal(loginCalls, 0);
    assert.equal(captureCalls, 0);
    assert.equal(replayCalls, 0);
    assert.equal(existsSync(preStoryPath), false);
    assert.deepEqual(counts, { visits: 0, submits: 0, uploads: 0 });
    assert.equal(await readFile(path.join(preMediaOut, "demo-16x9.mp4"), "utf8"), "OLD_CAPTURE_MP4");
    assert.equal(await readFile(path.join(preMediaOut, "last-success.json"), "utf8"), preManifest);

    // CLI --json and text output for pre-capture lock on --media-out.
    for (const mode of ["json", "text"]) {
      await assert.rejects(
        exec(process.execPath, [
          cli, "capture", "--url", url, "--out", preStoryPath, "--run", "--media-out", preMediaOut,
          "--no-gif", "--no-captions", ...(mode === "json" ? ["--json"] : []),
        ], { cwd: dir, windowsHide: true, timeout: 30000 }),
        (error) => {
          if (mode === "json") {
            const detail = JSON.parse(error.stdout).error;
            assert.equal(detail.code, "OUTPUT_BUSY");
            assert.equal(detail.stage, "preflight");
            assert.deepEqual(detail.recovery, { actionsExecuted: false, targetOutputDir: preMediaOut });
            assert.match(detail.hint, /--media-out/);
          } else {
            assert.match(error.stderr, /Error: Another take is publishing to this output directory\./);
            assert.match(error.stderr, /--media-out/);
            assert.match(error.stderr, /No browser actions ran in this run\./);
          }
          return true;
        },
      );
    }

    // Error precedence on capture --run: existing story (--force), invalid viewport, and OUTPUT_CONFLICT run before lock preflight.
    const existingStory = path.join(dir, "existing-story.json");
    await writeFile(existingStory, "{}");
    await assert.rejects(
      exec(process.execPath, [
        cli, "capture", "--url", url, "--out", existingStory, "--run", "--media-out", preMediaOut, "--no-gif", "--json",
      ], { cwd: dir, windowsHide: true, timeout: 30000 }),
      (error) => {
        const detail = JSON.parse(error.stdout).error;
        assert.notEqual(detail.code, "OUTPUT_BUSY");
        assert.match(detail.message, /already exists/);
        return true;
      },
    );
    await assert.rejects(
      exec(process.execPath, [
        cli, "capture", "--url", url, "--out", preStoryPath, "--run", "--media-out", preMediaOut, "--viewport", "bad", "--no-gif", "--json",
      ], { cwd: dir, windowsHide: true, timeout: 30000 }),
      (error) => JSON.parse(error.stdout).error.code !== "OUTPUT_BUSY",
    );
    await assert.rejects(
      exec(process.execPath, [
        cli, "capture", "--url", url, "--out", path.join(preMediaOut, "poster.png"), "--run", "--media-out", preMediaOut, "--no-gif", "--json",
      ], { cwd: dir, windowsHide: true, timeout: 30000 }),
      (error) => JSON.parse(error.stdout).error.code === "OUTPUT_CONFLICT",
    );
    assert.deepEqual(counts, { visits: 0, submits: 0, uploads: 0 });
  } finally {
    await holder.release(preMediaOut);
  }

  // 2) Post-capture, pre-replay --media-out lock:
  //    capture saves story, lock appears before replay launches browser -> stage: "replay",
  //    actionsExecuted: true, replayActionsExecuted: false, no command, 0 replay visits, Story saved in hint.
  resetCounts();
  const postCapMediaOut = path.join(dir, "post-cap-media-out");
  await mkdir(postCapMediaOut, { recursive: true });
  await writeFile(path.join(postCapMediaOut, "demo-16x9.mp4"), "OLD_POSTCAP_MP4");
  const postCapManifest = JSON.stringify({ artifacts: [{ kind: "video", path: "demo-16x9.mp4" }] });
  await writeFile(path.join(postCapMediaOut, "last-success.json"), postCapManifest);
  const postCapStoryPath = path.join(dir, "post-cap-story.json");
  let postCapLocked = false;
  try {
    await assert.rejects(
      capture(
        ["--url", url, "--out", postCapStoryPath, "--run", "--media-out", postCapMediaOut, "--no-gif", "--no-captions"],
        {
          runCaptureSession: async () => {
            await holder.acquire(postCapMediaOut);
            postCapLocked = true;
            return {
              discarded: false,
              story: {
                url,
                viewport: { width: 480, height: 320 },
                initialWait: 0,
                tail: 80,
                steps: [
                  { action: "click", selector: "#submit-btn", pause: 40 },
                  { action: "waitFor", selector: "#status", matchText: "Submitted", pause: 40 },
                ],
              },
            };
          },
        },
      ),
      (error) => {
        const info = errorReport("capture", error).error;
        assert.equal(info.code, "OUTPUT_BUSY");
        assert.equal(info.stage, "replay");
        assert.deepEqual(info.recovery, {
          actionsExecuted: true,
          replayActionsExecuted: false,
          targetOutputDir: postCapMediaOut,
          storyPath: postCapStoryPath,
        });
        assert.equal(info.recovery.command, undefined);
        assert.equal(info.recovery.args, undefined);
        assert.doesNotMatch(info.hint, /No browser actions ran in this run\.|before retrying|and retry|\bRetry:/i);
        assert.match(info.hint, /Interactive capture actions already ran/i);
        assert.match(info.hint, /automatic replay stopped before opening the browser/i);
        assert.match(info.hint, /--out/);
        assert.match(info.hint, /check or reset app state before manually running tabretake run/i);
        assert.ok(info.hint.includes(`Story saved: ${JSON.stringify(postCapStoryPath)}`));
        return true;
      },
    );
    assert.ok(existsSync(postCapStoryPath), "story file must be saved before replay lock preflight");
    assert.deepEqual(counts, { visits: 0, submits: 0, uploads: 0 }, "post-capture pre-replay lock must open 0 replay browsers");
    assert.deepEqual((await readdir(postCapMediaOut)).filter((n) => n.startsWith(".tabretake-take-")), []);
    assert.equal(await readFile(path.join(postCapMediaOut, "demo-16x9.mp4"), "utf8"), "OLD_POSTCAP_MP4");
    assert.equal(await readFile(path.join(postCapMediaOut, "last-success.json"), "utf8"), postCapManifest);
  } finally {
    if (postCapLocked) await holder.release(postCapMediaOut);
  }

  // 3) Post-replay, pre-publish late conflict in runCapturedStory:
  //    replay runs real browser (visits:1, uploads:1, submits:1), HTTP handshake acquires lock before publishTake,
  //    returns stage: "render", actionsExecuted: true, command: "render", storyPath; executing recovery keeps submits === 1.
  resetCounts();
  const lateMediaOut = path.join(dir, "late-cap-media-out");
  await mkdir(lateMediaOut, { recursive: true });
  await writeFile(path.join(lateMediaOut, "demo-16x9.mp4"), "OLD_LATE_CAP_MP4");
  const lateCapManifest = JSON.stringify({ artifacts: [{ kind: "video", path: "demo-16x9.mp4" }] });
  await writeFile(path.join(lateMediaOut, "last-success.json"), lateCapManifest);
  const lateCapStoryPath = path.join(dir, "late-cap-story.json");
  await writeFile(lateCapStoryPath, JSON.stringify({
    url,
    viewport: { width: 480, height: 320 },
    initialWait: 0,
    tail: 80,
    steps: [
      { action: "upload", selector: "#upload-btn", file: "sample.csv", pause: 40 },
      { action: "waitFor", selector: "#status", matchText: "Uploaded:sample.csv", pause: 40 },
      { action: "click", selector: "#submit-btn", pause: 40 },
      { action: "waitFor", selector: "#status", matchText: "Submitted", pause: 40 },
    ],
  }, null, 2));
  let lateLocked = false;
  onSubmit = async () => {
    await holder.acquire(lateMediaOut);
    lateLocked = true;
  };
  try {
    let lateErr;
    await assert.rejects(
      runCapturedStory(
        { "media-out": lateMediaOut, "allow-upload": ["sample.csv"], "no-gif": true, "no-captions": true },
        { reporter: { log() {}, warn() {} }, storyPath: lateCapStoryPath },
      ),
      (error) => {
        lateErr = error;
        return true;
      },
    );
    const info = errorReport("capture", lateErr).error;
    assert.equal(info.code, "OUTPUT_BUSY");
    assert.equal(info.stage, "render");
    assert.equal(info.recovery?.actionsExecuted, true);
    assert.equal(info.recovery?.command, "render");
    assert.equal(info.recovery?.storyPath, lateCapStoryPath);
    assert.equal(info.recovery?.targetOutputDir, lateMediaOut);
    assert.ok(info.recovery?.recordPath && existsSync(info.recovery.recordPath));
    assert.ok(info.recovery?.videoPath && existsSync(info.recovery.videoPath));
    assert.match(info.hint, /Browser actions already ran; do not replay browser actions\./);
    assert.match(info.hint, /Render only(?::| with)/);
    assert.ok(info.hint.includes(`Story saved: ${JSON.stringify(lateCapStoryPath)}`));
    assert.doesNotMatch(info.hint, /before retrying|and retry|\bRetry:/i);
    assert.deepEqual(counts, { visits: 1, submits: 1, uploads: 1 });
    assert.equal(await readFile(path.join(lateMediaOut, "demo-16x9.mp4"), "utf8"), "OLD_LATE_CAP_MP4");
    assert.equal(await readFile(path.join(lateMediaOut, "last-success.json"), "utf8"), lateCapManifest);

    // Run render recovery while holder STILL holds the lock on lateMediaOut.
    const { stdout: recoveredStdout } = await exec(
      process.execPath,
      [cli, info.recovery.command, ...info.recovery.args, "--json"],
      { cwd: dir, windowsHide: true, timeout: 60000 },
    );
    assert.equal(JSON.parse(recoveredStdout).ok, true);
    assert.ok((await stat(path.join(info.recovery.outputDir, "demo-16x9.mp4"))).size > 100);
    assert.deepEqual(counts, { visits: 1, submits: 1, uploads: 1 }, "render recovery must not replay captured browser actions");
    assert.equal(await readFile(path.join(lateMediaOut, "demo-16x9.mp4"), "utf8"), "OLD_LATE_CAP_MP4");
    assert.equal(await readFile(path.join(lateMediaOut, "last-success.json"), "utf8"), lateCapManifest);
  } finally {
    if (lateLocked) await holder.release(lateMediaOut);
  }

  await holder.close();
});

test("preview and pure render flows (render, run record.json, run marks.json) skip story lock preflight", { timeout: 120000 }, async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "tabretake-preview-render-lock-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const holder = await startRunLockHolder(t, dir);
  const counts = { visits: 0, submits: 0, uploads: 0 };
  const releaseCallbacks = new Map();
  const server = createServer(async (req, res) => {
    if (req.url?.startsWith("/release-lock?id=")) {
      const id = new URL(req.url, "http://127.0.0.1").searchParams.get("id");
      const cb = releaseCallbacks.get(id);
      if (cb) {
        releaseCallbacks.delete(id);
        await cb();
      }
      res.writeHead(200).end("released");
      return;
    }
    if (req.url === "/upload" && req.method === "POST") {
      counts.uploads += 1;
      req.resume();
      res.end("ok");
      return;
    }
    if (req.url === "/submit" && req.method === "POST") {
      counts.submits += 1;
      req.resume();
      res.end("ok");
      return;
    }
    if (req.url === "/") {
      counts.visits += 1;
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.end(`<!doctype html>
        <button id="upload-btn" type="button" onclick="document.getElementById('file-input').click()">Upload</button>
        <input id="file-input" type="file" hidden>
        <button id="submit-btn" type="button">Submit</button>
        <div id="status">Idle</div>
        <script>
          document.getElementById("file-input").addEventListener("change", async (e) => {
            await fetch("/upload", { method: "POST", body: e.target.files?.[0]?.name || "", keepalive: true });
            document.getElementById("status").textContent = "Uploaded";
          });
          document.getElementById("submit-btn").addEventListener("click", async () => {
            await fetch("/submit", { method: "POST", keepalive: true });
            document.getElementById("status").textContent = "Submitted";
          });
        </script>`);
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  await writeFile(path.join(dir, "sample.csv"), "id,name\n1,fictional\n");

  const storyPath = path.join(dir, "story.json");
  await writeFile(storyPath, JSON.stringify({
    url: `${baseUrl}/`,
    viewport: { width: 480, height: 320 },
    initialWait: 0,
    tail: 50,
    steps: [
      { action: "upload", selector: "#upload-btn", file: "sample.csv", pause: 40 },
      { action: "waitFor", selector: "#status", matchText: "Uploaded", pause: 40 },
      { action: "click", selector: "#submit-btn", pause: 40 },
      { action: "waitFor", selector: "#status", matchText: "Submitted", pause: 40 },
    ],
  }));

  // 1) preview succeeds in headless mode even while target output directory holds an active publish lock.
  const previewOut = path.join(dir, "preview-locked");
  await mkdir(previewOut, { recursive: true });
  const previewHeld = await holder.acquire(previewOut);
  const previewLockRaw = await readFile(previewHeld.lockFile, "utf8");
  try {
    const { stdout } = await exec(process.execPath, [
      cli, "preview", "--config", storyPath, "--out", previewOut, "--allow-upload", "sample.csv", "--headless", "--json",
    ], { cwd: dir, windowsHide: true, timeout: 60000 });
    assert.equal(JSON.parse(stdout).ok, true);
    assert.deepEqual(counts, { visits: 1, submits: 1, uploads: 1 });
    assert.equal(await readFile(previewHeld.lockFile, "utf8"), previewLockRaw, "preview must not touch active publish lock");
  } finally {
    await holder.release(previewOut);
  }

  // 2) Pure render flows (render record.json, run record.json, run marks.json) do NOT perform story lock preflight:
  //    holding the lock at command launch and releasing it right before publishTake acquires the lock still succeeds.
  const sourceVideo = path.join(dir, "source.mp4");
  await exec(getFfmpegPath(), [
    "-y", "-f", "lavfi", "-i", "color=c=navy:s=320x180:r=30:d=0.5",
    "-c:v", "libx264", "-pix_fmt", "yuv420p", sourceVideo,
  ], { windowsHide: true, timeout: 30000 });
  const recordCfg = path.join(dir, "recorded-timeline.json");
  await writeFile(recordCfg, JSON.stringify({ video: sourceVideo, events: [] }));
  const marksCfg = path.join(dir, "marks.json");
  await writeFile(marksCfg, JSON.stringify({ video: sourceVideo, marks: [{ t: 0.1, x: 0.5, y: 0.5, duration: 0 }] }));

  for (const [label, cmd, cfg] of [
    ["render-record", "render", recordCfg],
    ["run-record", "run", recordCfg],
    ["run-marks", "run", marksCfg],
  ]) {
    const outDir = path.join(dir, `pure-${label}`);
    await mkdir(outDir, { recursive: true });
    let released = false;
    await holder.acquire(outDir);
    releaseCallbacks.set(label, async () => {
      await holder.release(outDir);
      released = true;
    });
    const releasePreload = `
      import fs from "node:fs/promises";
      import path from "node:path";
      import { syncBuiltinESMExports } from "node:module";
      const origWriteFile = fs.writeFile;
      let fired = false;
      fs.writeFile = async (target, data, opts) => {
        const res = await origWriteFile(target, data, opts);
        const targetStr = String(target);
        if (!fired && path.basename(targetStr) === "last-success.json" && targetStr.includes(".tabretake-take-")) {
          fired = true;
          await fetch(${JSON.stringify(`${baseUrl}/release-lock?id=${encodeURIComponent(label)}`)});
        }
        return res;
      };
      syncBuiltinESMExports();
    `;
    try {
      const { stdout } = await exec(process.execPath, [
        "--import", `data:text/javascript,${encodeURIComponent(releasePreload)}`,
        cli, cmd, "--config", cfg, "--out", outDir, "--no-gif", "--no-captions", "--json",
      ], { cwd: dir, windowsHide: true, timeout: 60000 });
      assert.equal(JSON.parse(stdout).ok, true, `${label} must not be blocked by preflight lock check`);
      assert.equal(released, true, `${label} must have reached publishTake after rendering before lock release`);
      assert.ok((await stat(path.join(outDir, "demo-16x9.mp4"))).size > 100);
    } finally {
      if (!released) await holder.release(outDir);
    }
  }

  // 3) When the lock stays held throughout pure render, publishTake still enforces the final write lock without preflight stage.
  const lockedRenderOut = path.join(dir, "pure-still-locked");
  await mkdir(lockedRenderOut, { recursive: true });
  await writeFile(path.join(lockedRenderOut, "demo-16x9.mp4"), "OLD_PURE_MP4");
  const pureManifest = JSON.stringify({ artifacts: [{ kind: "video", path: "demo-16x9.mp4" }] });
  await writeFile(path.join(lockedRenderOut, "last-success.json"), pureManifest);
  await holder.acquire(lockedRenderOut);
  try {
    for (const [cmd, cfg] of [["render", recordCfg], ["run", marksCfg]]) {
      await assert.rejects(
        exec(process.execPath, [
          cli, cmd, "--config", cfg, "--out", lockedRenderOut, "--no-gif", "--no-captions", "--json",
        ], { cwd: dir, windowsHide: true, timeout: 60000 }),
        (error) => {
          const detail = JSON.parse(error.stdout).error;
          assert.equal(detail.code, "OUTPUT_BUSY");
          assert.notEqual(detail.stage, "preflight", `${cmd} pure render must not reject at story preflight`);
          return true;
        },
      );
      assert.equal(await readFile(path.join(lockedRenderOut, "demo-16x9.mp4"), "utf8"), "OLD_PURE_MP4");
      assert.equal(await readFile(path.join(lockedRenderOut, "last-success.json"), "utf8"), pureManifest);
    }
  } finally {
    await holder.release(lockedRenderOut);
  }

  await holder.close();
});
