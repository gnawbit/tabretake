import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { ffmpeg } from "../scripts/lib/ffmpeg.mjs";
import { commandError, errorReport } from "../scripts/lib/report.mjs";

const exec = promisify(execFile);
const cli = fileURLToPath(new URL("../bin/tabretake.mjs", import.meta.url));

test("an agent can plan, initialize, record, render and recover through JSON", { timeout: 180000 }, async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "tabretake-agent-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const server = createServer((_req, res) => {
    res.setHeader("Content-Type", "text/html");
    res.end('<!doctype html><button>Create</button><input name="project" value="private-initial-value">');
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}`;
  const run = (args) => exec(process.execPath, [cli, ...args, "--json"], { cwd: dir, windowsHide: true, timeout: 90000 });
  async function success(command, args) {
    const { stdout, stderr } = await run([command, ...args]);
    const result = JSON.parse(stdout);
    assert.equal(result.command, command);
    assert.equal(result.ok, true);
    assert.equal(result.schemaVersion, 1);
    assert.ok(!stderr.includes("private-initial-value"));
    for (const artifact of result.artifacts) {
      assert.ok(path.isAbsolute(artifact.path));
      assert.equal(artifact.bytes, (await stat(artifact.path)).size);
      assert.ok(artifact.bytes > 0);
    }
    return result;
  }
  const plan = await success("plan", ["--url", url]);
  assert.equal(plan.elementCount, 2);
  const initialized = await success("init", ["--url", url]);
  const file = initialized.artifacts[0].path;
  const story = JSON.parse(await readFile(file, "utf8"));
  story.initialWait = 0;
  story.tail = 500;
  story.out = "output";
  story.steps = [{ action: "type", selector: "input", value: "Launch", pause: 20 },
    { action: "screenshot", file: "result.png" }];
  await writeFile(file, JSON.stringify(story));
  const recorded = await success("record", ["--config", file]);
  assert.equal(recorded.eventCount, 1);
  assert.equal(recorded.artifacts.length, 3);
  const timeline = recorded.artifacts.find((a) => a.kind === "timeline").path;
  await writeFile(path.join(dir, "output/demo.gif"), "stale gif");
  const rendered = await success("render", ["--config", timeline, "--no-gif", "--vertical"]);
  assert.equal(rendered.artifacts.length, 4);
  assert.deepEqual(rendered.artifacts.filter((a) => a.kind === "video").map((a) => [a.width, a.height]), [[1920, 1080], [1080, 1920]]);
  assert.ok(rendered.artifacts.every((a) => a.kind !== "gif"), "do not report stale output from earlier runs");

  for (const [step, code] of [
    [{ action: "type", selector: "#missing", value: "private-typed-value", timeout: 180 }, "TARGET_NOT_FOUND"],
    [{ action: "waitFor", selector: "#missing", timeout: 20 }, "STEP_TIMEOUT"],
  ]) {
    story.steps = [{ action: "wait", ms: 10 }, step];
    await writeFile(file, JSON.stringify(story));
    await assert.rejects(run(["record", "--config", file]), (error) => {
      const result = JSON.parse(error.stdout);
      assert.equal(error.code, 1);
      assert.equal(result.ok, false);
      assert.equal(result.error.code, code);
      assert.deepEqual(result.error.step, { index: 1, action: step.action, path: "/steps/1" });
      assert.ok(result.error.hint);
      assert.ok(!`${error.stdout}${error.stderr}`.includes("private-typed-value"));
      assert.equal(result.artifacts, undefined);
      return true;
    });
  }
  story.steps = [{ action: "type", selector: "input", value: "Recovered", pause: 20 }];
  await writeFile(file, JSON.stringify(story));
  assert.equal((await success("record", ["--config", file])).eventCount, 1);
});

test("action pauses leave time to read captions before the next interaction", { timeout: 120000 }, async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "tabretake-caption-timing-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const server = createServer((_req, res) => {
    res.setHeader("Content-Type", "text/html");
    res.end('<!doctype html><button>Start</button><input aria-label="Name"><div style="height:1200px"></div>');
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const pause = 160;
  const actions = [
    { action: "click", selector: "button" },
    { action: "type", selector: "input", value: "Demo" },
    { action: "hover", selector: "button" },
    { action: "drag", selector: "button", dx: 10, dy: 5, steps: 3 },
    { action: "scroll", y: 100 },
    { action: "press", key: "Tab" },
  ];
  const file = path.join(dir, "story.json");
  await writeFile(file, JSON.stringify({
    url: `http://127.0.0.1:${server.address().port}`, initialWait: 0, tail: 0,
    steps: actions.map((step) => ({ ...step, pause, caption: step.action })),
  }));
  const { stdout } = await exec(process.execPath, [cli, "record", "--config", file, "--json"], {
    cwd: dir, windowsHide: true, timeout: 60000,
  });
  const result = JSON.parse(stdout);
  const { events, duration } = JSON.parse(await readFile(result.artifacts.find((a) => a.kind === "timeline").path, "utf8"));
  assert.deepEqual(events.map((event) => event.action), actions.map((step) => step.action));
  for (const [index, event] of events.entries()) {
    const next = events[index + 1]?.t ?? duration * 1000;
    assert.ok(event.tEnd >= event.t);
    assert.ok(next - event.tEnd >= pause - 30, `${event.action} caption must start before its reading pause`);
  }
});

test("JSON login and schema errors fail before browser interaction", async () => {
  for (const command of ["plan", "record"]) {
    await assert.rejects(exec(process.execPath, [cli, command, "--login", "--json"], { windowsHide: true }), (error) => {
      const result = JSON.parse(error.stdout);
      assert.equal(result.error.code, "INTERACTIVE_LOGIN_REQUIRED");
      assert.match(result.error.hint, /--storage-state/);
      return true;
    });
  }
  await assert.rejects(exec(process.execPath, [cli, "record", "--url", "https://example.com", "--json"], { windowsHide: true }), (error) => {
    const result = JSON.parse(error.stdout);
    assert.equal(result.error.code, "INVALID_CONFIG");
    assert.ok(result.error.issues.some((issue) => issue.path === "/steps"));
    return true;
  });
});

test("JSON error reports pass through stage, published, and timeoutMs across unit and CLI failures", { timeout: 90000 }, async (t) => {
  const unit = errorReport("run", commandError("OUTPUT_CLEANUP_FAILED", "Cleanup failed", {
    stage: "render",
    published: true,
    timeoutMs: 2500,
  }));
  assert.equal(unit.error.stage, "render");
  assert.equal(unit.error.published, true);
  assert.equal(unit.error.timeoutMs, 2500);

  const omitted = errorReport("run", commandError("STEP_FAILED", "Plain failure", { timeoutMs: Number.NaN }));
  assert.equal("stage" in omitted.error, false);
  assert.equal("published" in omitted.error, false);
  assert.equal("timeoutMs" in omitted.error, false);

  const dir = await mkdtemp(path.join(os.tmpdir(), "tabretake-json-passthrough-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  // 1. CLI render MEDIA_TIMEOUT passes through numeric timeoutMs in --json output.
  const source = path.join(dir, "source.mp4");
  await ffmpeg([
    "-f", "lavfi", "-i", "color=c=navy:s=320x180:r=30:d=1",
    "-c:v", "libx264", "-pix_fmt", "yuv420p", source,
  ]);
  const marksPath = path.join(dir, "marks.json");
  await writeFile(marksPath, JSON.stringify({ video: source, marks: [] }));
  await assert.rejects(
    exec(process.execPath, [cli, "render", "--config", marksPath, "--out", path.join(dir, "timeout-out"), "--no-gif", "--json"], {
      cwd: dir,
      env: { ...process.env, TABRETAKE_MEDIA_TIMEOUT_MS: "1" },
      windowsHide: true,
      timeout: 30000,
    }),
    (error) => {
      const report = JSON.parse(error.stdout);
      assert.equal(report.ok, false);
      assert.equal(report.error.code, "MEDIA_TIMEOUT");
      assert.equal(report.error.timeoutMs, 1);
      return true;
    },
  );

  // 2. CLI run OUTPUT_CLEANUP_FAILED passes through stage:"render" and published:true in --json output.
  const server = createServer((_req, res) => {
    res.setHeader("Content-Type", "text/html");
    res.end("<button id='go'>Go</button>");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const storyPath = path.join(dir, "story.json");
  await writeFile(storyPath, JSON.stringify({
    url: `http://127.0.0.1:${server.address().port}/`,
    viewport: { width: 320, height: 180 },
    initialWait: 0,
    tail: 100,
    steps: [{ action: "click", selector: "#go", pause: 50 }],
  }));
  const cleanupOut = path.join(dir, "cleanup-out");
  const cleanupPreload = `
    import fs from "node:fs/promises";
    import path from "node:path";
    import { syncBuiltinESMExports } from "node:module";
    const origRm = fs.rm;
    const outDir = ${JSON.stringify(cleanupOut)};
    fs.rm = async (target, opts) => {
      if (String(target) === path.join(outDir, ".tabretake-publish.lock")) {
        throw Object.assign(new Error("INJECTED_LOCK_CLEANUP_FAIL"), { code: "EPERM" });
      }
      return origRm(target, opts);
    };
    syncBuiltinESMExports();
  `;
  await assert.rejects(
    exec(process.execPath, [
      "--import", `data:text/javascript,${encodeURIComponent(cleanupPreload)}`,
      cli, "run", "--config", storyPath, "--out", cleanupOut, "--no-gif", "--no-captions", "--json",
    ], { cwd: dir, windowsHide: true, timeout: 60000 }),
    (error) => {
      const report = JSON.parse(error.stdout);
      assert.equal(report.ok, false);
      assert.equal(report.error.code, "OUTPUT_CLEANUP_FAILED");
      assert.equal(report.error.stage, "render");
      assert.equal(report.error.published, true);
      assert.equal(report.error.recovery?.outputDir, cleanupOut);
      return true;
    },
  );
});
