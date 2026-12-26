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
import { runCaptureSession } from "../scripts/capture.mjs";
import { assignStableStepIds } from "../scripts/lib/story-preflight.mjs";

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

test("AI assistant retake repair workflow distinguishes render-only edits from safe state-reset retakes while preserving IDs and results", { timeout: 180000 }, async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "tabretake-assistant-retake-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  let uiVersion = 1;
  let httpHits = 0;
  let items = [{ title: "Seed item", done: false }];
  const resetItems = (seed = [{ title: "Seed item", done: false }]) => {
    items = seed.map((x) => ({ ...x }));
  };

  const server = createServer((req, res) => {
    httpHits += 1;
    const u = new URL(req.url, "http://127.0.0.1");
    if (req.method === "POST" && u.pathname === "/add") {
      let body = "";
      req.on("data", (c) => { body += c; });
      req.on("end", () => {
        const { title } = JSON.parse(body);
        if (uiVersion === 2) items.unshift({ title, done: false });
        else items.push({ title, done: false });
        res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(items));
      });
      return;
    }
    if (req.method === "POST" && u.pathname === "/done") {
      let body = "";
      req.on("data", (c) => { body += c; });
      req.on("end", () => {
        const { idx } = JSON.parse(body);
        items[idx].done = true;
        res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(items));
      });
      return;
    }
    const actionLabel = uiVersion === 1 ? "Mark done" : "Ship task";
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(`<!doctype html>
      <form id="f"><input aria-label="Task title"><button type="submit">Add</button></form>
      <ul id="list"></ul>
      <output id="status">Idle</output>
      <script>
        const list = document.getElementById("list");
        const statusEl = document.getElementById("status");
        const input = document.querySelector("input");
        function render(rows) {
          list.innerHTML = "";
          rows.forEach((r, idx) => {
            const li = document.createElement("li");
            const s = document.createElement("span");
            s.textContent = r.title;
            const b = document.createElement("button");
            b.type = "button";
            b.textContent = ${JSON.stringify(actionLabel)};
            b.onclick = async () => {
              const next = await (await fetch("/done", { method: "POST", body: JSON.stringify({ idx }) })).json();
              render(next);
              statusEl.textContent = "Completed: " + r.title;
            };
            li.append(s, b);
            list.appendChild(li);
          });
        }
        document.getElementById("f").onsubmit = async (e) => {
          e.preventDefault();
          const title = input.value;
          input.value = "";
          render(await (await fetch("/add", { method: "POST", body: JSON.stringify({ title }) })).json());
        };
        render(${JSON.stringify(items)});
      </script>`);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}/`;
  const runJson = async (args) => {
    const { stdout } = await exec(process.execPath, [cli, ...args, "--json"], {
      cwd: dir, windowsHide: true, timeout: 90000,
    });
    return JSON.parse(stdout);
  };

  // Step 1: Capture clean flow -> automatically produces stable IDs and bound `item` variable
  const cap = await runCaptureSession({
    url,
    viewport: { width: 640, height: 400 },
    headless: true,
    onReady: async ({ page, finish }) => {
      await page.getByRole("textbox", { name: "Task title" }).click();
      await page.keyboard.type("Prepare v0.8");
      await Promise.all([
        page.waitForResponse((r) => r.url().endsWith("/add")),
        page.getByRole("button", { name: "Add", exact: true }).click(),
      ]);
      await Promise.all([
        page.waitForResponse((r) => r.url().endsWith("/done")),
        page.locator("#list > li").filter({ hasText: "Prepare v0.8" }).getByRole("button", { name: "Mark done" }).click(),
      ]);
      finish();
    },
  });

  const story = {
    ...cap.story,
    initialWait: 0,
    tail: 900,
    vertical: { outro: { lines: ["Try TabRetake"], seconds: 0.8 } },
    steps: assignStableStepIds([
      ...cap.story.steps.map((s) => ({ ...s, pause: 50, timeout: 1200 })),
      { id: "task_completed", action: "waitFor", text: "Completed: {{item}}", changed: true, pause: 100, timeout: 2000 },
    ]),
  };
  const originalStepIds = story.steps.map((s) => s.id);
  assert.deepEqual(originalStepIds, ["type_1", "click_1", "click_2", "task_completed"]);

  const storyPath = path.join(dir, "story.json");
  const outDir = path.join(dir, "demo-out");
  await writeFile(storyPath, JSON.stringify(story, null, 2));

  // Step 2: Export v1 with --readme --vertical -> portrait outro triggers RESULT_HOLD_TOO_SHORT (covered_by_outro)
  resetItems();
  const v1Run = await runJson(["run", "--config", storyPath, "--out", outDir, "--readme", "--vertical"]);
  assert.equal(v1Run.results[0].stepId, "task_completed");
  const outroHoldWarn = v1Run.warnings.find((w) => w.code === "RESULT_HOLD_TOO_SHORT" && w.reason === "covered_by_outro");
  assert.ok(outroHoldWarn, "expected covered_by_outro warning");

  // Assistant chooses RENDER-ONLY fix on record.json (zero browser replay / zero HTTP traffic!)
  const recJsonPath = path.join(outDir, "record.json");
  const savedRec = JSON.parse(await readFile(recJsonPath, "utf8"));
  delete savedRec.config.vertical;
  await writeFile(recJsonPath, JSON.stringify(savedRec, null, 2));
  const hitsBeforeRenderOnly = httpHits;
  const rerendered = await runJson(["render", "--config", recJsonPath, "--out", outDir, "--preset", "daylight", "--readme", "--vertical"]);
  assert.equal(httpHits, hitsBeforeRenderOnly, "render-only fix must not touch the web app");
  assert.ok(!rerendered.warnings.some((w) => w.code === "RESULT_HOLD_TOO_SHORT"));

  // Step 3: App redesigns UI (v2 renames "Mark done" -> "Ship task" and prepends rows)
  // First verify static preflight catches an invalid string-within placeholder edit before browser launch
  const brokenDraft = structuredClone(story);
  delete brokenDraft.vertical;
  brokenDraft.tail = 1200;
  brokenDraft.steps[2].within = '#list > li:has(> span:text-is("{{item}}"))';
  await writeFile(storyPath, JSON.stringify(brokenDraft, null, 2));
  const hitsBeforeValidate = httpHits;
  await assert.rejects(
    exec(process.execPath, [cli, "validate", "--config", storyPath, "--json"], { windowsHide: true }),
    (err) => {
      const v = JSON.parse(err.stdout);
      brokenDraft.steps[2].within = v.errors[0].fix.value;
      return v.errors[0].path === "/steps/2/within";
    },
  );
  assert.equal(httpHits, hitsBeforeValidate);
  await writeFile(storyPath, JSON.stringify(brokenDraft, null, 2));

  // Run against v2 UI -> fails on renamed button; assistant follows diagnostics.nextAction (reset state, update targetField, preserve step.id, 1 repair round <= 2 cap)
  uiVersion = 2;
  resetItems([{ title: "Prepare v0.8", done: true }]);
  const preservedPoster = await readFile(path.join(outDir, "poster.png"));
  let failedReport;
  await assert.rejects(
    exec(process.execPath, [cli, "run", "--config", storyPath, "--var", "item=Ship 0.8 RC", "--out", outDir, "--readme", "--vertical", "--json"], {
      cwd: dir, windowsHide: true, timeout: 90000,
    }),
    (err) => {
      failedReport = JSON.parse(err.stdout);
      return failedReport.error.code === "TARGET_AMBIGUOUS";
    },
  );
  assert.deepEqual(await readFile(path.join(outDir, "poster.png")), preservedPoster, "failed retake keeps previous export intact");
  const diag = failedReport.error.diagnostics;
  assert.equal(diag.stepId, "click_2");
  assert.equal(diag.matchingRows, 1);
  assert.equal(diag.targetField, "/steps/2/name");
  assert.equal(diag.nextAction.action, "verify_candidates_and_update_locator");
  assert.equal(diag.nextAction.resetAppStateRequired, true);
  assert.equal(diag.nextAction.blindRetryAllowed, false);
  assert.equal(diag.nextAction.preserveStepId, "click_2");
  assert.deepEqual(diag.candidates, [{ role: "button", name: "Ship task" }]);

  // Assistant resets app state, updates /steps/2/name to verified candidate "Ship task", and preserves all step IDs
  resetItems([{ title: "Prepare v0.8", done: true }]);
  brokenDraft.steps[2].name = diag.candidates[0].name;
  assert.deepEqual(brokenDraft.steps.map((s) => s.id), originalStepIds);
  await writeFile(storyPath, JSON.stringify(brokenDraft, null, 2));

  const repairedRun = await runJson([
    "run", "--config", storyPath, "--var", "item=Ship 0.8 RC", "--cursor", "touch", "--out", outDir, "--readme", "--vertical",
  ]);
  assert.equal(repairedRun.ok, true);
  assert.equal(repairedRun.results[0].stepId, "task_completed");
  assert.ok(repairedRun.results[0].frames.landscape.reviewTimeMs >= repairedRun.results[0].observedAtMs);
  assert.ok(repairedRun.results[0].frames.vertical.reviewTimeMs >= repairedRun.results[0].observedAtMs);
  const finalRec = JSON.parse(await readFile(recJsonPath, "utf8"));
  assert.equal(finalRec.cursor, "touch");
  assert.deepEqual(finalRec.events.filter((e) => e.stepId).map((e) => e.stepId), ["type_1", "click_1", "click_2"]);
  assert.equal(finalRec.checkpoints[0].stepId, "task_completed");
  assert.deepEqual(items.map((x) => [x.title, x.done]), [["Ship 0.8 RC", true], ["Prepare v0.8", true]]);
});
