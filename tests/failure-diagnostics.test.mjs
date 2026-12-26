import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import sharp from "sharp";
import { launchBrowser } from "../scripts/lib/browser.mjs";
import { collectStepFailureDiagnostics } from "../scripts/lib/diagnostics.mjs";

const exec = promisify(execFile);
const cli = fileURLToPath(new URL("../bin/tabretake.mjs", import.meta.url));
const CLI_TIMEOUT = 60000;

function parseCliJson(raw, context, error) {
  try {
    return JSON.parse(raw ?? "");
  } catch {
    const stderr = String(error?.stderr ?? "").trim().split("\n").slice(-6).join(" | ");
    assert.fail(`${context}: invalid JSON (${String(raw ?? "").slice(0, 300)})${stderr ? ` stderr: ${stderr}` : ""}`);
  }
}

test("step failures emit structured JSON, text diagnostics, snapshot, screenshot, and privacy hint", { timeout: 180000 }, async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "tabretake-fail-diag-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const server = createServer((req, res) => {
    const reqUrl = new URL(req.url, "http://127.0.0.1");
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    if (reqUrl.pathname === "/iframe") {
      res.end('<!doctype html><button id="inner-btn" style="width:120px;height:40px">Inner action</button>' +
        '<a href="/share?token=fixture-frame-query">Frame share link</a>');
      return;
    }
    if (reqUrl.pathname === "/iframe-covered") {
      res.end(`<!doctype html><title>Iframe Fixture</title>
        <iframe id="embed" src="/iframe" style="width:300px;height:140px;border:0"></iframe>
        <div id="top-modal" style="position:fixed;inset:0;background:rgba(0,0,0,0.4);z-index:10">Modal blocker</div>`);
      return;
    }
    const mode = reqUrl.pathname.slice(1);
    const covered = mode === "covered";
    if (mode === "shadow" || mode === "shadow-covered") {
      const markup = '<div id="nested"></div>';
      const control = mode === "shadow"
        ? '<button id="shadow-button" disabled>Shadow action</button>'
        : '<button id="shadow-button">Shadow action</button><div id="shadow-blocker" style="position:fixed;inset:0;z-index:1">Loading</div>';
      res.end(`<!doctype html><title>Shadow Fixture</title><div id="host"></div><script>
        document.querySelector('#host').attachShadow({ mode: 'open' }).innerHTML = ${JSON.stringify(markup)};
        document.querySelector('#host').shadowRoot.querySelector('#nested')
          .attachShadow({ mode: 'open' }).innerHTML = ${JSON.stringify(control)};
      </script>`);
      return;
    }
    res.end(`<!doctype html>
      <title>Failure Fixture</title>
      <main>
        <h1>Workspace</h1>
        <a href="/invite?token=fixture-link-query#fixture-link-fragment">Workspace invite</a>
        <p>https://demo:fixture-url-password@example.invalid/share?token=fixture-visible-query</p>
        <input id="secret" type="password" value="super-secret-pass">
        <button id="submit-btn" style="position:absolute;left:40px;top:100px;width:160px;height:44px">Save changes</button>
        <button id="hidden-btn" style="display:none">Hidden action</button>
        <div id="status">Idle</div>
      </main>
      ${covered ? '<div id="blocker" style="position:fixed;inset:0;background:rgba(0,0,0,0.3);z-index:5">Please wait</div>' : ""}`);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  const cases = [
    {
      name: "covered",
      path: "/covered?token=secret-query-token",
      step: { action: "click", selector: "#submit-btn", timeout: 180, pause: 0 },
      expectedCode: "STEP_TIMEOUT",
      checkDiag: (d) => {
        assert.deepEqual(d.locator, { selector: "#submit-btn" });
        assert.equal(d.resolved.tag, "button");
        assert.equal(d.resolved.text, "Save changes");
        assert.equal(d.resolved.visible, true);
        assert.deepEqual(d.resolved.box, { x: 40, y: 100, width: 160, height: 44 });
        assert.equal(d.coveredBy.tag, "div");
        assert.equal(d.coveredBy.selector, "#blocker");
        assert.equal(d.coveredBy.text, "Please wait");
        assert.ok(d.coveredBy.box.width >= 640 && d.coveredBy.box.height >= 480);
      },
    },
    {
      name: "missing",
      path: "/missing?token=secret-query-token",
      step: { action: "click", selector: "#does-not-exist", timeout: 180, pause: 0 },
      expectedCode: "TARGET_NOT_FOUND",
      checkDiag: (d) => {
        assert.deepEqual(d.locator, { selector: "#does-not-exist" });
        assert.equal(d.resolved, null);
        assert.equal(d.coveredBy, null);
      },
    },
    {
      name: "hidden-target",
      path: "/hidden?token=secret-query-token",
      step: { action: "click", selector: "#hidden-btn", timeout: 180, pause: 0 },
      expectedCode: "TARGET_NOT_FOUND",
      checkDiag: (d) => {
        assert.deepEqual(d.locator, { selector: "#hidden-btn" });
        assert.equal(d.resolved.tag, "button");
        assert.equal(d.resolved.visible, false);
        assert.equal(d.coveredBy, null);
      },
    },
    {
      name: "pure-timeout",
      path: "/timeout?token=secret-query-token",
      step: { action: "waitFor", text: "Never appears", timeout: 150, pause: 0 },
      expectedCode: "STEP_TIMEOUT",
      checkDiag: (d) => {
        assert.deepEqual(d.locator, { text: "Never appears" });
        assert.equal(d.resolved, null);
        assert.equal(d.coveredBy, null);
      },
    },
    {
      name: "shadow-disabled",
      path: "/shadow?token=secret-query-token",
      step: { action: "click", selector: "#shadow-button", timeout: 180, pause: 0 },
      expectedCode: "STEP_TIMEOUT",
      checkDiag: (d) => {
        assert.equal(d.resolved.text, "Shadow action");
        assert.equal(d.coveredBy, null);
      },
    },
    {
      name: "shadow-covered",
      path: "/shadow-covered?token=secret-query-token",
      step: { action: "click", selector: "#shadow-button", timeout: 180, pause: 0 },
      expectedCode: "STEP_TIMEOUT",
      checkDiag: (d) => assert.equal(d.coveredBy?.selector, "#shadow-blocker"),
    },
    {
      name: "iframe-covered",
      path: "/iframe-covered?token=secret-query-token",
      step: { action: "click", frame: "#embed", selector: "#inner-btn", timeout: 180, pause: 0 },
      expectedCode: "STEP_TIMEOUT",
      checkDiag: (d) => {
        assert.deepEqual(d.locator, { frame: "#embed", selector: "#inner-btn" });
        assert.equal(d.resolved.tag, "button");
        assert.equal(d.coveredBy.selector, "#top-modal");
      },
    },
  ];

  for (const item of cases) {
    const storyPath = path.join(dir, `${item.name}.json`);
    const outJson = path.join(dir, `out-${item.name}-json`);
    const outText = path.join(dir, `out-${item.name}-text`);
    await writeFile(storyPath, JSON.stringify({
      url: `${baseUrl}${item.path}`,
      viewport: { width: 640, height: 480 },
      initialWait: 0,
      tail: 50,
      steps: [{ action: "wait", ms: 1 }, item.step],
    }));

    await assert.rejects(
      exec(process.execPath, [cli, "record", "--config", storyPath, "--out", outJson, "--json"], {
        windowsHide: true, timeout: CLI_TIMEOUT,
      }),
      (error) => {
        assert.equal(error.code, 1);
        const report = parseCliJson(error.stdout, item.name, error);
        assert.equal(report.ok, false);
        assert.equal(report.error.code, item.expectedCode);
        assert.deepEqual(report.error.step, { index: 1, action: item.step.action, path: "/steps/1" });
        const d = report.error.diagnostics;
        assert.equal(d.stepIndex, 1);
        assert.equal(d.action, item.step.action);
        assert.equal(d.page.url, `${baseUrl}/${item.path.split("?")[0].slice(1)}`);
        assert.ok(d.page.title.length > 0);
        assert.deepEqual(d.viewport, { width: 640, height: 480 });
        assert.ok(d.snapshotPath.startsWith(path.join(outJson, "diagnostics")));
        assert.ok(d.screenshotPath.startsWith(path.join(outJson, "diagnostics")));
        assert.ok(existsSync(d.snapshotPath));
        assert.ok(existsSync(d.screenshotPath));
        assert.match(report.error.hint, /diagnostics/);
        assert.match(report.error.hint, /before sharing publicly/i);
        assert.ok(!`${error.stdout}${error.stderr}`.includes("secret-query-token"));
        assert.ok(!`${error.stdout}${error.stderr}`.includes("super-secret-pass"));
        item.checkDiag(d);
        return true;
      },
    );

    const snapshotText = await readFile(path.join(outJson, "diagnostics", "step-2-snapshot.txt"), "utf8");
    assert.match(snapshotText, /Accessibility Snapshot/);
    assert.match(snapshotText, /Visible Text Excerpt/);
    assert.ok(!snapshotText.includes("secret-query-token"));
    assert.ok(!snapshotText.includes("super-secret-pass"));
    assert.doesNotMatch(snapshotText, /fixture-(?:link-query|link-fragment|frame-query|url-password|visible-query)/);
    if (item.name === "covered") {
      assert.match(snapshotText, /link "Workspace invite"/);
      assert.match(snapshotText, /https:\/\/example\.invalid\/share/);
    }
    if (item.name === "iframe-covered") {
      assert.match(snapshotText, /Frame Accessibility Snapshot/);
      assert.match(snapshotText, /Frame share link/);
    }

    const shotMeta = await sharp(path.join(outJson, "diagnostics", "step-2-failure.png")).metadata();
    assert.equal(shotMeta.format, "png");
    assert.equal(shotMeta.width, 640);
    assert.equal(shotMeta.height, 480);

    await assert.rejects(
      exec(process.execPath, [cli, "record", "--config", storyPath, "--out", outText], {
        windowsHide: true, timeout: CLI_TIMEOUT,
      }),
      (error) => {
        assert.equal(error.code, 1);
        assert.match(error.stderr, /stepIndex: 1 \| action:/);
        assert.match(error.stderr, /resolved:/);
        assert.match(error.stderr, /coveredBy:/);
        assert.match(error.stderr, /page:.*viewport: 640x480/);
        assert.match(error.stderr, /snapshot: .*diagnostics[\\/]step-2-snapshot\.txt/);
        assert.match(error.stderr, /screenshot: .*diagnostics[\\/]step-2-failure\.png/);
        assert.match(error.stderr, /Hint: .*before sharing publicly/i);
        assert.ok(!error.stderr.includes("secret-query-token"));
        return true;
      },
    );
  }

  // Passing story must not create diagnostics/ and keeps exact success payload shape.
  const okStory = path.join(dir, "ok.json");
  const okOut = path.join(dir, "out-ok");
  await writeFile(okStory, JSON.stringify({
    url: `${baseUrl}/ok`,
    viewport: { width: 640, height: 480 },
    initialWait: 0,
    tail: 50,
    steps: [{ action: "click", selector: "#submit-btn", pause: 20 }],
  }));
  const { stdout, stderr } = await exec(process.execPath, [cli, "record", "--config", okStory, "--out", okOut, "--json"], {
    windowsHide: true, timeout: CLI_TIMEOUT,
  });
  const okResult = parseCliJson(stdout, "passing story");
  assert.equal(okResult.ok, true);
  assert.equal(okResult.eventCount, 1);
  assert.match(stderr, /Recorded 1 interaction\(s\)\./);
  assert.deepEqual(okResult.artifacts.map((a) => a.kind), ["video", "timeline"]);
  assert.equal(existsSync(path.join(okOut, "diagnostics")), false);
  const entries = await readdir(okOut);
  assert.ok(!entries.includes("diagnostics"));
  assert.ok((await stat(path.join(okOut, "record.json"))).isFile());
});

test("collectStepFailureDiagnostics avoids retry advice when actions executed or may have executed", { timeout: 60000 }, async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "tabretake-diag-execstate-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const browser = await launchBrowser({});
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 480, height: 320 } });
  t.after(() => page.close());
  await page.setContent(`<!doctype html>
    <button id="pay" style="position:absolute;left:20px;top:20px;width:120px;height:40px">Pay</button>
    <div id="mask" style="position:fixed;inset:0;background:rgba(0,0,0,0.3);z-index:10">Processing</div>`);

  const mayDiag = await collectStepFailureDiagnostics({
    page,
    step: { action: "click", selector: "#pay" },
    index: 0,
    viewport: { width: 480, height: 320 },
    outDir: path.join(dir, "may"),
    code: "STEP_TIMEOUT",
    baseHint: "should not appear as retry",
    executionState: "may_have_executed",
    currentMayHaveExecuted: true,
  });
  assert.equal(mayDiag.diagnostics.coveredBy?.selector, "#mask");
  assert.deepEqual(mayDiag.diagnostics.execution, {
    state: "may_have_executed",
    priorActionsExecuted: false,
    currentActionExecuted: false,
    currentActionAttempted: true,
    executedStepCount: 0,
  });
  assert.match(mayDiag.hint, /may already have taken effect/i);
  assert.match(mayDiag.hint, /#mask/);
  assert.match(mayDiag.hint, /before sharing publicly/i);
  assert.doesNotMatch(mayDiag.hint, /before retrying|retry record|Retry:|tabretake run/i);

  const execDiag = await collectStepFailureDiagnostics({
    page,
    step: { action: "click", selector: "#missing" },
    index: 1,
    viewport: { width: 480, height: 320 },
    outDir: path.join(dir, "exec"),
    code: "TARGET_NOT_FOUND",
    baseHint: "should not appear as retry",
    executionState: "executed",
    priorActionsExecuted: true,
  });
  assert.deepEqual(execDiag.diagnostics.execution, {
    state: "executed",
    priorActionsExecuted: true,
    currentActionExecuted: false,
    currentActionAttempted: false,
    executedStepCount: 0,
  });
  assert.match(execDiag.hint, /^Earlier browser actions already ran\./);
  assert.match(execDiag.hint, /before sharing publicly/i);
  assert.doesNotMatch(execDiag.hint, /before retrying|retry record|Retry:|tabretake run/i);

  const bothExecDiag = await collectStepFailureDiagnostics({
    page,
    step: { id: "up_btn", action: "upload", selector: "#pay", file: "dummy.txt" },
    index: 1,
    viewport: { width: 480, height: 320 },
    outDir: path.join(dir, "both-exec"),
    code: "UPLOAD_NO_CHOOSER",
    baseHint: "should not appear as retry",
    executionState: "executed",
    priorActionsExecuted: true,
    currentActionExecuted: true,
    executedSteps: [{ index: 0, action: "goto", stepId: "nav_1" }, { index: 1, action: "upload", stepId: "up_btn" }],
  });
  assert.deepEqual(bothExecDiag.diagnostics.execution, {
    state: "executed",
    priorActionsExecuted: true,
    currentActionExecuted: true,
    currentActionAttempted: true,
    executedStepCount: 2,
    executedStepIds: ["nav_1", "up_btn"],
  });
  assert.match(bothExecDiag.hint, /^Earlier browser actions and this step's action already ran\./);
  assert.doesNotMatch(bothExecDiag.hint, /may also have taken effect|before retrying|retry record|Retry:|tabretake run/i);

  const safeDiag = await collectStepFailureDiagnostics({
    page,
    step: { action: "click", selector: "#pay" },
    index: 0,
    viewport: { width: 480, height: 320 },
    outDir: path.join(dir, "safe"),
    code: "STEP_TIMEOUT",
    baseHint: "fallback",
    executionState: "none",
  });
  assert.deepEqual(safeDiag.diagnostics.execution, {
    state: "none",
    priorActionsExecuted: false,
    currentActionExecuted: false,
    currentActionAttempted: false,
    executedStepCount: 0,
  });
  assert.match(safeDiag.hint, /Target is covered by #mask; wait for or dismiss the covering element before retrying\./);
});

test("password values matching JSON literals or keys redact locator strings without breaking failure diagnostics or recovery", { timeout: 90000 }, async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "tabretake-diag-json-pw-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const server = createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(`<!doctype html>
      <button id="prep" type="button">Prep</button>
      <input type="password" value="true">
      <input type="password" value="selector">
      <input type="password" value="pw&quot;quote}">`);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}/`;

  const storyPath = path.join(dir, "story.json");
  await writeFile(storyPath, JSON.stringify({
    url,
    variables: { row: "true" },
    viewport: { width: 480, height: 320 },
    initialWait: 0,
    tail: 50,
    steps: [
      { id: "prep_click", action: "click", selector: "#prep", strictTarget: true, pause: 0 },
      {
        id: "fail_click",
        action: "click",
        within: { selector: "li", matchText: "{{row}}" },
        role: "button",
        name: 'Save pw"quote}',
        strictTarget: true,
        timeout: 200,
        pause: 0,
      },
    ],
  }));

  await assert.rejects(
    exec(process.execPath, [cli, "record", "--config", storyPath, "--out", path.join(dir, "out"), "--json"], {
      windowsHide: true,
      timeout: CLI_TIMEOUT,
    }),
    (error) => {
      assert.equal(error.code, 1);
      const report = parseCliJson(error.stdout, "json-literal-password", error);
      assert.equal(report.ok, false);
      assert.equal(report.error.code, "TARGET_AMBIGUOUS");
      assert.deepEqual(report.error.recovery, { actionsExecuted: true });
      const d = report.error.diagnostics;
      assert.equal(d.locator.strictTarget, true);
      assert.equal(d.locator.within.selector, "li");
      assert.equal(d.locator.within.matchText, "[REDACTED]");
      assert.equal(d.locator.name, "Save [REDACTED]");
      assert.equal(d.originalLocator.strictTarget, true);
      assert.equal(d.originalLocator.within.matchText, "{{row}}");
      assert.equal(d.execution.state, "executed");
      assert.equal(d.execution.priorActionsExecuted, true);
      assert.ok(!`${error.stdout}${error.stderr}`.includes('pw"quote}'));
      return true;
    },
  );
});
