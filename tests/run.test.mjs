import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, stat, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import sharp from "sharp";
import { captureReplayCommand, runCapturedStory } from "../scripts/capture.mjs";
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
