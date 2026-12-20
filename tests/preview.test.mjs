import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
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
      assert.equal(JSON.parse(error.stdout).error.code, "INVALID_STORY_VARIABLE");
      return true;
    });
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
