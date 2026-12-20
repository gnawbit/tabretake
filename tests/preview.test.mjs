import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { existsSync } from "node:fs";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

const exec = promisify(execFile);
const cli = fileURLToPath(new URL("../bin/tabretake.mjs", import.meta.url));

test("record focuses a unique final wait or changed status without another action", { timeout: 90000 }, async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "tabretake-result-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let saves = 0;
  const server = createServer((req, res) => {
    if (req.url === "/saved") saves++;
    res.setHeader("Content-Type", "text/html");
    res.end(`<button onclick="fetch('/saved'); message.textContent='Private receipt'; card.hidden=false">Save</button>
      <div id="message" role="status" style="position:absolute;left:12px;top:80px;width:160px;height:40px">Pending</div>
      <div id="card" hidden style="position:absolute;left:300px;top:200px;width:240px;height:60px">Done</div>
      <p>Duplicate</p><p>Duplicate</p>`);
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const config = path.join(dir, "story.json");
  const run = async (...extra) => {
    const steps = [{ action: "click", selector: "button", pause: 90 }, ...extra];
    await writeFile(config, JSON.stringify({ url: `http://127.0.0.1:${server.address().port}/`,
      viewport: { width: 640, height: 480 }, initialWait: 0, tail: 1100, steps }));
    await exec(process.execPath, [cli, "record", "--config", config, "--out", dir, "--json"],
      { windowsHide: true, timeout: 30000 });
    const raw = await readFile(path.join(dir, "record.json"), "utf8");
    assert.doesNotMatch(raw, /Private receipt/);
    const record = JSON.parse(raw);
    assert.deepEqual(record.config.steps, steps);
    return record;
  };
  const status = await run();
  assert.deepEqual(status.events.map(e => e.action), ["click", "focus"]);
  assert.deepEqual(status.events[1].focusBounds, { x: 12, y: 80, width: 160, height: 40 });
  assert.ok(status.events[1].t >= status.events[0].tEnd);
  assert.ok(status.duration * 1000 - status.events[1].t >= 800);
  const waited = await run({ action: "waitFor", selector: "#card", pause: 0 });
  assert.deepEqual(waited.events[1].focusBounds, { x: 300, y: 200, width: 240, height: 60 });
  assert.equal((await run({ action: "waitFor", text: "Duplicate", pause: 0 })).events.length, 1);
  assert.equal(saves, 3);
});

test("story overrides reuse exact scoped targets across takes", { timeout: 90000 }, async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "tabretake-variables-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const title = '新任务 "A=B"';
  const previous = ["Default task", `${title} extra`];
  const dragged = [];
  let visits = 0;
  const server = createServer((req, res) => {
    const url = new URL(req.url, "http://fixture.local");
    if (url.pathname === "/dragged") {
      dragged.push(url.searchParams.get("title"));
      res.end();
      return;
    }
    if (url.pathname !== "/") { res.writeHead(404).end(); return; }
    visits += 1;
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.end(`<!doctype html>
      <input id="title"><button id="add">Add</button><aside></aside><div id="list"></div>
      <script>
        const list = document.querySelector('#list');
        const input = document.querySelector('#title');
        const add = (title, hidden = false) => {
          const card = document.createElement('article');
          card.innerHTML = '<span></span><small> Details</small>';
          card.firstChild.textContent = title;
          card.firstChild.hidden = hidden;
          card.addEventListener('mousedown', () => fetch('/dragged?title=' + encodeURIComponent(hidden ? 'hidden: ' + title : title)));
          list.append(card);
        };
        document.querySelector('aside').textContent = ${JSON.stringify(title)};
        ${JSON.stringify(previous)}.forEach((value) => add(value));
        add(${JSON.stringify(title)}, true);
        document.querySelector('#add').onclick = () => setTimeout(() => add(input.value), 80);
      </script>`);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const config = path.join(dir, "story.json");
  const story = {
    url: `http://127.0.0.1:${server.address().port}`,
    variables: { task: "Default task" },
    initialWait: 0,
    tail: 50,
    steps: [
      { action: "type", selector: "#title", value: "{{task}}", pause: 0 },
      { action: "click", selector: "#add", pause: 0 },
      { action: "waitFor", selector: "#list article", matchText: "{{task}}", timeout: 2000, pause: 0 },
      { action: "drag", selector: "#list article", matchText: "{{task}}", dx: 20, pause: 0 },
      { action: "focus", selector: "#list article", matchText: "{{task}}", pause: 0 },
    ],
  };
  const source = JSON.stringify(story);
  await writeFile(config, source);
  const invoke = (command, ...args) => exec(process.execPath, [cli, command, "--config", config, "--json", ...args], {
    cwd: dir, windowsHide: true, timeout: 30000,
  });
  assert.equal(JSON.parse((await invoke("validate")).stdout).ok, true);
  for (const args of [["--var", "missing=x"], ["--var", "task=x", "--var", "task=y"], ["--var", "task="]]) {
    await assert.rejects(invoke("preview", "--headless", ...args), (error) => {
      const report = JSON.parse(error.stdout);
      assert.equal(report.error.code, "INVALID_STORY_VARIABLE");
      assert.ok(!`${error.stdout}${error.stderr}`.includes("=x"));
      return true;
    });
  }
  // Human-readable CLI surfaces the exact variable / story field path without echoing override values.
  for (const [cmd, extraArgs, expectedPattern] of [
    ["preview", ["--headless", "--var", "missing=secret-val"], /\/variables Story variable missing is not declared\./],
    ["record", ["--var", "task="], /\/steps\/2\/matchText Expanded text must contain a non-whitespace character\./],
    ["run", ["--no-gif", "--var", "missing=secret-val"], /\/variables Story variable missing is not declared\./],
  ]) {
    await assert.rejects(
      exec(process.execPath, [cli, cmd, "--config", config, ...extraArgs], { cwd: dir, windowsHide: true, timeout: 30000 }),
      (error) => {
        assert.match(error.stderr, expectedPattern);
        assert.ok(!error.stderr.includes("secret-val"), "override values must never be echoed");
        return true;
      },
    );
  }
  assert.equal(visits, 0);
  assert.equal(JSON.parse((await invoke("preview", "--headless")).stdout).ok, true);
  assert.equal(JSON.parse((await invoke("preview", "--headless", "--var", `task=${title}`)).stdout).ok, true);
  assert.deepEqual(dragged, ["Default task", title]);
  assert.equal(await readFile(config, "utf8"), source);

  story.steps[0].value = "{{missing}}";
  await writeFile(config, JSON.stringify(story));
  await assert.rejects(invoke("validate"), (error) => {
    assert.equal(JSON.parse(error.stdout).errors[0].path, "/steps/0/value");
    return true;
  });
});

// On slow or loaded runners the CLI child can be killed before it prints its
// --json result, leaving stdout empty; report the raw output instead of
// failing with a bare "Unexpected end of JSON input".
function parseCliJson(raw, context) {
  try {
    return JSON.parse(raw ?? "");
  } catch {
    assert.fail(`${context}: CLI output was not valid JSON (${raw ? `${raw.length} bytes` : "empty"}): ${String(raw ?? "").slice(0, 400)}`);
  }
}

test("record follows keyboard focus across Tab and a disappearing nested editor", { timeout: 60000 }, async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "tabretake-key-camera-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const server = createServer((req, res) => {
    res.setHeader("Content-Type", "text/html");
    if (req.url === "/editor") {
      res.end(`<div id="host"></div><script>
        const root = host.attachShadow({mode:"open"});
        root.innerHTML = '<input id="field" style="position:absolute;left:10px;top:5px;width:80px;height:20px;box-sizing:border-box">';
        root.querySelector("input").onkeydown = event => { if (event.key === "Enter") event.target.remove(); };
      </script>`);
      return;
    }
    res.end(`<button id="a" style="position:absolute;left:10px;top:10px;width:60px;height:20px">One</button>
      <button id="b" style="position:absolute;left:200px;top:20px;width:80px;height:40px">Two</button>
      <iframe src="/editor" style="position:absolute;left:35px;top:75px;border:0"></iframe>`);
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const config = path.join(dir, "story.json");
  await writeFile(config, JSON.stringify({
    url: `http://127.0.0.1:${server.address().port}/`, viewport: { width: 640, height: 480 },
    initialWait: 0, tail: 0, steps: [
      { action: "press", key: "Escape", pause: 0 },
      { action: "click", selector: "#a", pause: 0 },
      { action: "press", key: "Tab", pause: 0 },
      { action: "press", key: "Shift+Tab", pause: 0 },
      { action: "type", frame: "iframe", selector: "#field", value: "Release", pause: 0 },
      { action: "press", key: "Enter", pause: 0 },
    ],
  }));
  await exec(process.execPath, [cli, "record", "--config", config, "--out", dir, "--json"], { windowsHide: true, timeout: 50000 });
  const { events } = JSON.parse(await readFile(path.join(dir, "record.json"), "utf8"));
  assert.deepEqual(events.filter(e => e.action === "press").map(e => [e.x, e.y]), [
    [320, 240], [240, 40], [40, 20], [85, 90],
  ]);
});

test("preview executes the story and preserves existing recordings, including on failure", { timeout: 180000 }, async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "tabretake-preview-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let clicks = 0;
  const server = createServer((req, res) => {
    if (req.url === "/click") clicks++;
    res.setHeader("Content-Type", "text/html");
    res.end('<button onclick="fetch(\'/click\')">Create</button><div id="result" style="margin-top:900px;height:80px">Result</div>');
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const story = { url: `http://127.0.0.1:${server.address().port}`, viewport:{width:640,height:480}, initialWait:0, tail:0,
    steps:[{action:"click",text:"Create",pause:50},{action:"focus",selector:"#result",pause:0,caption:"Result",captionDuration:3.45}] };
  const config = path.join(dir, "story.json");
  const out = path.join(dir, "output");
  await mkdir(path.join(out, "raw"), {recursive:true});
  await writeFile(path.join(out, "raw/keep.webm"), "existing recording");
  await writeFile(config, JSON.stringify(story));
  const run = (command) => exec(process.execPath, [cli, command, "--config", config, "--out", out, "--json", ...(command === "preview" ? ["--headless"] : [])], {windowsHide:true, timeout:60000});
  const result = parseCliJson((await run("preview")).stdout, "preview");
  assert.equal(result.command, "preview");
  assert.equal(result.stepCount, 2);
  assert.deepEqual(result.artifacts, []);
  assert.equal(clicks, 1);
  assert.deepEqual(await readdir(out), ["raw"]);
  assert.equal(await readFile(path.join(out, "raw/keep.webm"), "utf8"), "existing recording");
  story.steps.push({action:"focus",selector:"#missing",timeout:180});
  await writeFile(config, JSON.stringify(story));
  await assert.rejects(run("preview"), (error) => {
    const report = parseCliJson(error.stdout, "preview failure");
    assert.equal(report.command, "preview");
    assert.equal(report.error.code, "TARGET_NOT_FOUND");
    assert.equal(report.error.step.index, 2);
    assert.equal(report.error.diagnostics.snapshotPath, path.join(out, "diagnostics", "step-3-snapshot.txt"));
    assert.equal(report.error.diagnostics.screenshotPath, path.join(out, "diagnostics", "step-3-failure.png"));
    return true;
  });
  assert.deepEqual((await readdir(path.join(out, "diagnostics"))).sort(), ["step-3-failure.png", "step-3-snapshot.txt"]);
  assert.equal(await readFile(path.join(out, "raw/keep.webm"), "utf8"), "existing recording");
  story.steps.pop();
  await writeFile(config, JSON.stringify(story));
  await run("record");
  const timeline = JSON.parse(await readFile(path.join(out,"record.json"),"utf8"));
  const button = timeline.events[0];
  assert.equal(button.x, button.focusBounds.x + button.focusBounds.width / 2);
  assert.equal(button.y, button.focusBounds.y + button.focusBounds.height / 2);
  const focus = timeline.events[1];
  assert.equal(focus.action,"focus");
  assert.equal(focus.captionDuration, 3.45);
  assert.ok(focus.y > 0 && focus.y < 480, "measure after scrolling into view");
  assert.ok(focus.focusBounds.width > 0 && focus.focusBounds.height > 0);
  assert.equal(focus.x, focus.focusBounds.x + focus.focusBounds.width / 2);
  assert.equal(focus.t,focus.tEnd);
  assert.equal(clicks,3, "focus does not click its target");
});

test("preview, record, and run perform full-story static preflight before login, browser launch, and any GET/POST", { timeout: 90000 }, async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "tabretake-preflight-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  let gets = 0;
  let posts = 0;
  const server = createServer((req, res) => {
    if (req.method === "GET") gets += 1;
    if (req.method === "POST") posts += 1;
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.end('<!doctype html><button id="first" onclick="fetch(\'/mutate\',{method:\'POST\',keepalive:true})">First</button>');
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}/`;

  const cases = [
    {
      name: "within-null",
      step1: { action: "click", within: null, role: "button", name: "Delete" },
      hintPattern: /within: null/,
    },
    {
      name: "manual-upload",
      step1: {
        action: "focus",
        within: null,
        selector: "#doc",
        matchText: "Manual step required: replace this placeholder with an upload step and pass --allow-upload before replay",
      },
      hintPattern: /--allow-upload/,
    },
    {
      name: "strict-positional",
      step1: { action: "click", selector: "ul > li:nth-child(1) > button", strictTarget: true },
      hintPattern: /strictTarget/,
    },
    {
      name: "strict-within-positional",
      step1: { action: "click", within: "li:nth-of-type(1)", selector: "button", strictTarget: true },
      hintPattern: /strictTarget/,
    },
    {
      name: "manual-iframe-placeholder",
      step1: {
        action: "focus",
        within: null,
        selector: "#act",
        matchText: "Manual step required: iframe click (Act) skipped automatic targeting because its iframe selector could not be resolved reliably; set frame and restore this step before replay",
      },
      hintPattern: /frame selector/i,
      hintForbidden: /--allow-upload/,
      messagePattern: /unresolved iframe interaction/i,
      messageForbidden: /unsupported native input|file upload/i,
    },
    {
      name: "legacy-li-positional",
      step1: { action: "click", selector: "ul > li:nth-of-type(1) > button" },
      hintPattern: /li\/tr :nth-of-type/,
    },
    {
      name: "legacy-tr-positional",
      step1: { action: "click", selector: "tbody > tr.row:nth-of-type(2) > td > button" },
      hintPattern: /li\/tr :nth-of-type/,
    },
  ];

  for (const item of cases) {
    const storyPath = path.join(dir, `${item.name}.json`);
    await writeFile(storyPath, JSON.stringify({
      url,
      viewport: { width: 480, height: 320 },
      initialWait: 0,
      tail: 50,
      steps: [
        { action: "click", selector: "#first", pause: 0 },
        item.step1,
      ],
    }));

    for (const cmd of ["preview", "record", "run"]) {
      const out = path.join(dir, `out-${item.name}-${cmd}`);
      const baseArgs = [cli, cmd, "--config", storyPath, "--out", out];
      if (cmd === "preview") baseArgs.push("--headless");
      if (cmd === "run") baseArgs.push("--no-gif");

      for (const asJson of [true, false]) {
        await assert.rejects(
          exec(process.execPath, [...baseArgs, ...(asJson ? ["--json"] : [])], {
            cwd: dir, windowsHide: true, timeout: 30000,
          }),
          (error) => {
            assert.equal(error.code, 1);
            if (asJson) {
              const report = parseCliJson(error.stdout, `${cmd} ${item.name}`);
              assert.equal(report.ok, false);
              assert.equal(report.error.code, "CAPTURE_INCOMPLETE");
              assert.deepEqual(report.error.step, { index: 1, action: item.step1.action, path: "/steps/1" });
              assert.equal(report.error.recovery, undefined);
              if (item.messagePattern) assert.match(report.error.message, item.messagePattern);
              if (item.messageForbidden) assert.doesNotMatch(report.error.message, item.messageForbidden);
              assert.match(report.error.hint, item.hintPattern);
              if (item.hintForbidden) assert.doesNotMatch(report.error.hint, item.hintForbidden);
              assert.doesNotMatch(report.error.hint, /Retry:|tabretake (?:run|record|preview)/i);
            } else {
              assert.match(error.stderr, /Error:/);
              if (item.messagePattern) assert.match(error.stderr, item.messagePattern);
              if (item.messageForbidden) assert.doesNotMatch(error.stderr, item.messageForbidden);
              assert.match(error.stderr, item.hintPattern);
              if (item.hintForbidden) assert.doesNotMatch(error.stderr, item.hintForbidden);
              assert.doesNotMatch(error.stderr, /Retry:|tabretake (?:run|record|preview)/i);
            }
            return true;
          },
        );
      }
      assert.equal(existsSync(out), false, `${cmd} must not create output directory on preflight failure`);
    }
  }

  // Verify preflight also stops BEFORE interactive loginAndSave and launchBrowser for preview, record, and run.
  const hookPath = path.join(dir, "preflight-hook.mjs");
  const runnerPath = path.join(dir, "preflight-runner.mjs");
  const loginLog = path.join(dir, "calls.log");
  await writeFile(hookPath, `
    let logFile = "";
    export function initialize(data) { logFile = data.loginLog; }
    export async function load(url, context, nextLoad) {
      const result = await nextLoad(url, context);
      if (url.endsWith("/scripts/lib/browser.mjs")) {
        const src = typeof result.source === "string" ? result.source : Buffer.from(result.source).toString("utf8");
        const injected = 'import { appendFileSync as __pfLog } from "node:fs";\\n' + src
          .replace("export async function loginAndSave(", "export async function loginAndSave(")
          .replace("const browser = await launchBrowser({ headless: false", "__pfLog(" + JSON.stringify(logFile) + ", \\"login\\\\n\\"); const browser = await launchBrowser({ headless: false")
          .replace("const mode = browser || \\"auto\\";", "__pfLog(" + JSON.stringify(logFile) + ", \\"launch\\\\n\\"); const mode = browser || \\"auto\\";");
        return { ...result, source: injected };
      }
      return result;
    }
  `);
  const recordUrl = new URL("../scripts/record.mjs", import.meta.url).href;
  const runUrl = new URL("../scripts/run.mjs", import.meta.url).href;
  await writeFile(runnerPath, `
    import { register } from "node:module";
    const payload = JSON.parse(process.argv[2]);
    register(${JSON.stringify(pathToFileURL(hookPath).href)}, { data: { loginLog: payload.loginLog } });
    const { executeRecord } = await import(${JSON.stringify(recordUrl)});
    const { runPipeline } = await import(${JSON.stringify(runUrl)});
    const reporter = { log() {}, warn() {} };
    try {
      if (payload.mode === "run") await runPipeline(payload.values, { reporter });
      else await executeRecord(payload.values, { command: payload.mode, reporter });
      console.log(JSON.stringify({ ok: true }));
    } catch (error) {
      console.log(JSON.stringify({ ok: false, code: error.code, step: error.step, recovery: error.recovery }));
      process.exitCode = 1;
    }
  `);

  const loginStory = path.join(dir, "within-null.json");
  for (const mode of ["preview", "record", "run"]) {
    const out = path.join(dir, `login-out-${mode}`);
    let parsed;
    await assert.rejects(
      exec(process.execPath, [
        runnerPath,
        JSON.stringify({
          mode,
          loginLog,
          values: { config: loginStory, out, login: true, headless: true, "no-gif": true },
        }),
      ], { cwd: dir, windowsHide: true, timeout: 30000 }),
      (error) => {
        parsed = JSON.parse(String(error.stdout).trim());
        return true;
      },
    );
    assert.equal(parsed.ok, false);
    assert.equal(parsed.code, "CAPTURE_INCOMPLETE");
    assert.equal(parsed.step?.index, 1);
    assert.equal(parsed.recovery, undefined);
    assert.equal(existsSync(out), false);
  }
  assert.equal(existsSync(loginLog), false, "preflight must reject before loginAndSave or launchBrowser ever run");
  assert.equal(gets, 0, "full-story static preflight must make 0 GET requests");
  assert.equal(posts, 0, "full-story static preflight must make 0 POST requests");
});
