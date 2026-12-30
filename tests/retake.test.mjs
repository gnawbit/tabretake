import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { buildCapturedStory, runCaptureSession } from "../scripts/capture.mjs";
import { inspectConfig } from "../scripts/lib/config.mjs";
import { probeVideoMeta } from "../scripts/lib/ffmpeg.mjs";
import { assignStableStepIds } from "../scripts/lib/story-preflight.mjs";
import { executeRecord } from "../scripts/record.mjs";
import { ranges } from "../examples/video-pipeline/cut.mjs";

const exec = promisify(execFile);
const cli = fileURLToPath(new URL("../bin/tabretake.mjs", import.meta.url));
const rootDir = fileURLToPath(new URL("../", import.meta.url));

async function fixture(t, html) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "tabretake-retake-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const server = createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end(html);
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const config = path.join(dir, "story.json");
  const out = path.join(dir, "take");
  const url = `http://127.0.0.1:${server.address().port}/`;
  return {
    url, out,
    async record(story, overrides = []) {
      await writeFile(config, JSON.stringify({
        url, viewport: { width: 640, height: 480 }, initialWait: 0, tail: 200, ...story,
      }));
      await executeRecord({ config, out, var: overrides }, { reporter: { log() {} } });
      return JSON.parse(await readFile(path.join(out, "record.json"), "utf8"));
    },
  };
}

test("step IDs are optional, unique across actions, and checked before navigation", async () => {
  const wait = { action: "wait", ms: 10 };
  const story = { url: "http://127.0.0.1:1", steps: [wait, wait] };
  assert.ok(inspectConfig(story).ok);
  for (const id of ["", " ", "a b", "{{name}}", 1]) {
    assert.equal(inspectConfig({ ...story, steps: [{ ...wait, id }] }).ok, false);
  }
  const duplicate = { ...story, steps: [{ ...wait, id: "next" }, { id: "next", action: "click", text: "Go" }] };
  assert.deepEqual(inspectConfig(duplicate).errors.map(e => e.path), ["/steps/1/id"]);
  assert.ok(inspectConfig({ video: "legacy.webm", events: [{ t: 0 }] }).ok);
  assert.equal(inspectConfig({ video: "a.webm", events: [{ t: 0, stepId: "go" }],
    checkpoints: [{ stepId: "go", action: "waitFor", t: 12 }] }).ok, false);
});

test("record keeps action IDs and a separate checkpoint before the waitFor pause", async t => {
  const app = await fixture(t, `<button onclick="setTimeout(() => document.querySelector('p').hidden=false, 350)">Save</button>
    <p hidden>Saved successfully</p>`);
  const take = await app.record({ steps: [
    { id: "intro", action: "wait", ms: 20 },
    { id: "save", action: "click", role: "button", name: "Save", pause: 0 },
    { id: "saved", action: "waitFor", text: "Saved successfully", pause: 500 },
  ] });
  assert.deepEqual(inspectConfig(take).errors, []);
  assert.deepEqual(take.events.map(e => e.stepId), ["save"]);
  assert.deepEqual(take.checkpoints.map(c => [c.stepId, c.action]), [["intro", "wait"], ["saved", "waitFor"]]);
  const saved = take.checkpoints[1].t;
  assert.ok(take.checkpoints[0].t <= take.events[0].t);
  assert.ok(saved >= take.events[0].tEnd);
  assert.ok(take.duration * 1000 - saved >= 480);
});

const item = { selector: "li", matchText: "{{task}}" };
const complete = { id: "complete", action: "click", role: "checkbox", within: item, pause: 0 };

test("structured rows require declared variables, a selector and exact visible text", () => {
  const story = { url: "https://example.com", steps: [complete] };
  assert.deepEqual(inspectConfig(story).errors.map(e => e.path), ["/steps/0/within/matchText"]);
  for (const within of [{}, { selector: "li" }, { ...item, matchText: " " }, { ...item, selector: "" }]) {
    assert.equal(inspectConfig({ ...story, variables: { task: "one" }, steps: [{ ...complete, within }] }).ok, false);
  }
});

test("new task text scopes a reordered row and duplicates stop before any click", async t => {
  const app = await fixture(t, `<input id="task"><ul>
    <li><span>Old</span><input type="checkbox"></li>
    <li><span hidden>Target</span><input type="checkbox"></li>
    </ul><output></output>
    <script>
      const list = document.querySelector("ul");
      document.querySelector("#task").onkeydown = e => {
        if (e.key !== "Enter") return;
        const row = list.firstElementChild.cloneNode(true);
        row.querySelector("span").textContent = e.target.value;
        list.prepend(row);
        list.append(list.firstElementChild);
      };
      list.onchange = e => document.querySelector("output").textContent =
        "Done " + e.target.parentElement.querySelector("span").textContent;
    </script>`);
  const story = { variables: { task: "Old" }, steps: [
    { action: "type", selector: "#task", value: "{{task}}", pause: 0 },
    { action: "press", key: "Enter", pause: 0 },
    complete,
    { id: "done", action: "waitFor", text: "Done {{task}}", timeout: 2500, pause: 0 },
  ] };
  const name = "发布 'v2' \"[x]\" >> #old";
  const take = await app.record(story, ["task=" + name]);
  assert.deepEqual(inspectConfig(take).errors, []);
  assert.equal(take.events[2].stepId, "complete");
  assert.equal(take.config.steps[2].within.matchText, "{{task}}");
  await assert.rejects(app.record(story, ["task= "]), { code: "INVALID_STORY_VARIABLE" });
  await assert.rejects(app.record(story), error => {
    assert.equal(error.code, "TARGET_AMBIGUOUS");
    assert.equal(error.step.stepId, "complete");
    assert.equal(error.diagnostics.matchingRows, 2);
    assert.deepEqual(error.diagnostics.candidates, []);
    assert.equal(error.recovery.actionsExecuted, true);
    assert.equal(error.recovery.command, undefined);
    return true;
  });
  assert.deepEqual(JSON.parse(await readFile(path.join(app.out, "record.json"), "utf8")), take);
  for (const within of [{ ...item, selector: "li:nth-child(1)" }, item]) {
    const selector = within === item ? "input:nth-of-type(1)" : "input";
    await assert.rejects(app.record({ variables: story.variables, steps: [{ ...complete, within, selector }] }),
      { code: "CAPTURE_INCOMPLETE" });
  }
});

test("renamed buttons report scoped alternatives without clicking, then keep their ID after repair", async t => {
  const app = await fixture(t, `<button>Outside</button><input type="password" value="private-123">
    <ul><li><span>Alpha</span>
      <button hidden>Hidden</button><button onclick="document.querySelector('output').textContent='Complete'">Confirm</button>
      <button>private-123</button>
    </li></ul><output></output>`);
  const click = { id: "save", action: "click", role: "button", name: "Save", strictTarget: true, pause: 0,
    within: { selector: "li", matchText: "Alpha" }, timeout: 400 };
  await assert.rejects(app.record({ steps: [click] }), error => {
    assert.equal(error.step.stepId, "save");
    assert.equal(error.diagnostics.locator.name, "Save");
    assert.equal(error.diagnostics.matchingRows, 1);
    assert.deepEqual(error.diagnostics.candidates, [{ role: "button", name: "Confirm" }]);
    assert.equal(error.recovery, undefined);
    assert.match(error.hint, /review/i);
    return true;
  });
  const take = await app.record({ steps: [
    { action: "wait", ms: 50 }, { ...click, name: "Confirm", timeout: 5000 },
    { action: "waitFor", text: "Complete", timeout: 2500 },
  ] });
  assert.equal(take.events[0].stepId, "save");
});

test("named actions default to exact unique controls and leave legacy matching intact", async t => {
  const app = await fixture(t, `<button>Save draft</button><button>Go</button><button>Go</button>`);
  const step = { action: "click", role: "button", name: "Save", pause: 0 };
  const click = { ...step, id: "submit", timeout: 1200 };
  await assert.rejects(app.record({ steps: [click] }), { code: "TARGET_NOT_FOUND" });
  await assert.rejects(app.record({ steps: [{ ...click, name: "Go" }] }), { code: "TARGET_AMBIGUOUS" });
  await assert.rejects(app.record({ steps: [{ ...click, selector: "button:nth-child(1)" }] }),
    { code: "CAPTURE_INCOMPLETE" });
  const take = await app.record({ steps: [step, { ...click, strictTarget: false, timeout: 5000 }] });
  assert.equal(take.events.length, 2);
});

test("named waits never mark partial or ambiguous results as successful", async t => {
  const app = await fixture(t, "<output>Not saved</output><p>Done</p><p>Done</p><button>Save</button>");
  const wait = { action: "waitFor", id: "saved", text: "Saved", timeout: 600, pause: 0 };
  await assert.rejects(app.record({ steps: [wait] }), error => {
    assert.equal(error.code, "STEP_TIMEOUT");
    assert.equal(error.diagnostics.resolved, null);
    return true;
  });
  await assert.rejects(app.record({ steps: [{ ...wait, text: "Done" }] }), error => {
    assert.equal(error.code, "TARGET_AMBIGUOUS");
    assert.match(error.message, /waitFor/);
    assert.doesNotMatch(error.message, /strictTarget|within/);
    assert.equal(error.diagnostics.candidates, undefined);
    return true;
  });
  for (const extra of [{ selector: "output" }, { url: "**/*" }]) {
    assert.equal(inspectConfig({ url: "https://example.com", steps: [{ ...wait, ...extra }] }).ok, false);
  }
  const take = await app.record({ steps: [{ action: "waitFor", text: "Saved", pause: 0 }] });
  assert.equal(take.checkpoints?.length ?? 0, 0);
});

test("repair candidates and snapshots omit mirrored passwords from open shadow roots and frames", async t => {
  const app = await fixture(t, `<div id="widget"></div>
    <iframe srcdoc='<input type="password" value="frame-pass">'></iframe>
    <button>frame-pass</button><button>Try again</button>
    <script>
      document.querySelector("#widget").attachShadow({ mode: "open" }).innerHTML =
        '<input type="password" value="shadow   pass"><button>shadow pass</button>';
    </script>`);
  const step = { id: "save", action: "click", role: "button", name: "Missing", timeout: 500 };
  const error = await app.record({ steps: [step] }).catch(e => e);
  assert.equal(error.code, "TARGET_NOT_FOUND");
  assert.deepEqual(error.diagnostics.candidates, [{ role: "button", name: "Try again" }]);
  const snapshot = await readFile(error.diagnostics.snapshotPath, "utf8");
  assert.doesNotMatch(snapshot, /shadow\s+pass|frame-pass/);
});

test("explicit zero waits and navigation pauses do not shift the next checkpoint", async t => {
  const app = await fixture(t, "<p>Ready</p>");
  const take = await app.record({ steps: [
    { id: "ready", action: "goto", url: app.url, pause: 0 },
    { id: "now", action: "wait", ms: 0 },
    { id: "next", action: "wait", ms: 0 },
  ] });
  const [ready, now, next] = take.checkpoints;
  assert.ok(now.t - ready.t < 450);
  assert.ok(next.t - now.t < 450);
});

test("capture auto-binds verified new input values across row actions and focus, and replays with --var", { timeout: 60000 }, async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "tabretake-cap-var-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let items = [{ title: "归档旧草稿", done: false }];
  let prependNew = false;
  const actions = [];
  const server = createServer((req, res) => {
    const u = new URL(req.url, "http://127.0.0.1");
    if (req.method === "POST" && u.pathname === "/add") {
      let body = "";
      req.on("data", c => { body += c; });
      req.on("end", () => {
        const { title } = JSON.parse(body);
        const entry = { title, done: false };
        if (prependNew) items.unshift(entry);
        else items.push(entry);
        actions.push({ type: "add", title });
        res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(items));
      });
      return;
    }
    if (req.method === "POST" && u.pathname === "/toggle") {
      let body = "";
      req.on("data", c => { body += c; });
      req.on("end", () => {
        const { idx } = JSON.parse(body);
        items[idx].done = !items[idx].done;
        actions.push({ type: "toggle", title: items[idx].title, done: items[idx].done });
        res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(items));
      });
      return;
    }
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end(`<!doctype html>
      <form id="f"><input aria-label="新增任务" placeholder="输入虚构任务名"><button type="submit">添加</button></form>
      <ul id="tasks"></ul>
      <script>
        const list = document.getElementById("tasks");
        const input = document.querySelector("input");
        function render(rows) {
          list.innerHTML = "";
          rows.forEach((row, idx) => {
            const li = document.createElement("li");
            const span = document.createElement("span");
            span.textContent = row.title;
            const btn = document.createElement("button");
            btn.type = "button";
            btn.textContent = "完成";
            btn.onclick = async () => render(await (await fetch("/toggle", { method: "POST", body: JSON.stringify({ idx }) })).json());
            li.append(span, btn);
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
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}/`;

  const captured = await runCaptureSession({
    url,
    headless: true,
    onReady: async ({ page }) => {
      await page.getByRole("textbox", { name: "新增任务" }).click();
      await page.keyboard.type("发布 0.8 候选");
      await Promise.all([
        page.waitForResponse(r => r.url().endsWith("/add")),
        page.getByRole("button", { name: "添加" }).click(),
      ]);
      const row = page.locator("#tasks > li").filter({ hasText: "发布 0.8 候选" });
      await Promise.all([
        page.waitForResponse(r => r.url().endsWith("/toggle")),
        row.getByRole("button", { name: "完成" }).click(),
      ]);
      await page.locator("#__tabretake_capture_hud").locator("#focus").click();
      await row.click();
      await page.locator("#__tabretake_capture_hud").locator("#save").click();
    },
  });

  const { story, variableBindings, variableHints } = captured;
  assert.deepEqual(variableHints, []);
  assert.equal(variableBindings.length, 1);
  assert.deepEqual(story.variables, { item: "发布 0.8 候选" });
  assert.equal(story.steps[0].value, "{{item}}");
  assert.deepEqual(story.steps[2].within, { selector: "#tasks > li", matchText: "{{item}}" });
  assert.deepEqual(story.steps[3].within, { selector: "#tasks > li", matchText: "{{item}}" });
  assert.match(story.steps[3].caption, /\{\{item\}\}/);

  // Without editing the story at all, retain the old item, prepend new items, and override --var once:
  items = [{ title: "发布 0.8 候选", done: true }, { title: "归档旧草稿", done: false }];
  prependNew = true;
  actions.length = 0;
  const storyPath = path.join(dir, "captured.json");
  await writeFile(storyPath, JSON.stringify({ ...story, initialWait: 0, tail: 100 }));
  const nextTitle = "核对 '0.8' \"[RC]\" >> #new";
  const out = path.join(dir, "take-next");
  await executeRecord({ config: storyPath, out, var: [`item=${nextTitle}`] }, { reporter: { log() {} } });
  assert.deepEqual(actions, [
    { type: "add", title: nextTitle },
    { type: "toggle", title: nextTitle, done: true },
  ]);
  const take = JSON.parse(await readFile(path.join(out, "record.json"), "utf8"));
  assert.ok(take.events.at(-1).caption.includes(nextTitle));
});

test("capture conservatively skips variable binding on pre-existing text, ambiguity, sensitive inputs, and template characters", async t => {
  const server = createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end(`<!doctype html>
      <input id="search" aria-label="Search">
      <input id="token" name="api_token" aria-label="API token">
      <ul id="list">
        <li><span>Existing Row</span><button type="button">Open</button></li>
      </ul>
      <script>
        const list = document.getElementById("list");
        document.getElementById("token").onchange = (e) => {
          const li = document.createElement("li");
          li.innerHTML = "<span></span><button type='button'>Open</button>";
          li.querySelector("span").textContent = e.target.value;
          list.appendChild(li);
        };
      </script>`);
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}/`;

  // 1. Pre-existing row with same text before typing (e.g. search/filter or duplicate seed row)
  const preExisting = await runCaptureSession({
    url,
    headless: true,
    onReady: async ({ page, finish }) => {
      await page.locator("#search").click();
      await page.keyboard.type("Existing Row");
      await page.locator("#list > li").first().getByRole("button", { name: "Open" }).click();
      finish();
    },
  });
  assert.equal(preExisting.story.variables, undefined);
  assert.equal(typeof preExisting.story.steps[1].within, "string");
  assert.ok(preExisting.variableHints.some(h => /already existed/i.test(h)));

  // 2. Sensitive input field (api_token)
  const sensitive = await runCaptureSession({
    url,
    headless: true,
    onReady: async ({ page, finish }) => {
      await page.locator("#token").click();
      await page.keyboard.type("CustomTokenLabel");
      await page.keyboard.press("Tab");
      await page.locator("#list > li").last().getByRole("button", { name: "Open" }).click();
      finish();
    },
  });
  assert.equal(sensitive.story.variables, undefined);
  assert.ok(sensitive.variableHints.some(h => /sensitive/i.test(h)));
  assert.ok(!sensitive.variableHints.some(h => h.includes("CustomTokenLabel")));

  // 3. Synthetic checks: duplicate type inputs, unrelated same-text control, and {{...}} special chars
  const dupInputs = buildCapturedStory({
    url: "https://example.com",
    rawEvents: [
      { action: "type", selector: "#a", value: "New Item", existedBeforeInput: false, at: 100 },
      { action: "type", selector: "#b", value: "New Item", existedBeforeInput: false, at: 200 },
      {
        action: "click",
        within: 'li:has(> span:text-is("New Item"))',
        rowMatch: { selector: "li", matchText: "New Item" },
        role: "button",
        name: "Done",
        strictTarget: true,
        at: 400,
      },
    ],
  });
  assert.equal(dupInputs.variables, undefined);
  assert.equal(typeof dupInputs.steps[2].within, "string");

  const unrelatedBtn = buildCapturedStory({
    url: "https://example.com",
    rawEvents: [
      { action: "type", selector: "#a", value: "Archive", existedBeforeInput: false, at: 100 },
      { action: "click", role: "button", name: "Archive", strictTarget: true, at: 250 },
      {
        action: "click",
        within: 'li:has(> span:text-is("Archive"))',
        rowMatch: { selector: "li", matchText: "Archive" },
        role: "button",
        name: "Open",
        strictTarget: true,
        at: 400,
      },
    ],
  });
  assert.equal(unrelatedBtn.variables, undefined);

  const templateBraces = buildCapturedStory({
    url: "https://example.com",
    rawEvents: [
      { action: "type", selector: "#a", value: "Hello {{world}}", existedBeforeInput: false, at: 100 },
      {
        action: "click",
        within: 'li:has(> span:text-is("Hello {{world}}"))',
        rowMatch: { selector: "li", matchText: "Hello {{world}}" },
        role: "button",
        name: "Open",
        strictTarget: true,
        at: 400,
      },
    ],
  });
  assert.equal(templateBraces.variables, undefined);

  // Standalone literal {{foo}} in capture (alone or alongside another list step) never crashes buildCapturedStory
  const standaloneTemplateCapture = buildCapturedStory({
    url: "https://example.com",
    rawEvents: [
      { action: "type", selector: "#tpl", value: "{{standalone_tag}}", existedBeforeInput: false, at: 100 },
      { action: "type", selector: "#item", value: "Valid Task", existedBeforeInput: false, at: 200 },
      {
        action: "click",
        within: 'li:has(> span:text-is("Valid Task"))',
        rowMatch: { selector: "li", matchText: "Valid Task" },
        role: "button",
        name: "Open",
        strictTarget: true,
        at: 500,
      },
    ],
  });
  assert.equal(standaloneTemplateCapture.variables, undefined);

  // >40-char input item pinned with focus binds fullLabel into focus caption instead of leaving a 40-char truncated prefix
  const longItem = "Finalize release candidate verification checklist 2026";
  const longFocusStory = buildCapturedStory({
    url: "https://example.com",
    rawEvents: [
      { action: "type", selector: "#item", value: longItem, existedBeforeInput: false, at: 100 },
      {
        action: "focus",
        within: `li:has(> span:text-is(${JSON.stringify(longItem)}))`,
        rowMatch: { selector: "li", matchText: longItem },
        selector: "span",
        label: longItem.slice(0, 40),
        fullLabel: longItem,
        at: 500,
      },
    ],
  });
  assert.deepEqual(longFocusStory.variables, { item: longItem });
  assert.equal(longFocusStory.steps[1].caption, "{{item}}");
});

test("static preflight rejects selector placeholders and invalid/undeclared variables with structured fixes across validate and CLI entrypoints", async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "tabretake-static-vars-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  // 1. String within placeholder trap -> structured fix converts directly to valid { selector, matchText }
  const trapStory = {
    url: "http://127.0.0.1:1/",
    variables: { task: "发布 0.8 候选" },
    steps: [
      { action: "type", selector: "#new", value: "{{task}}" },
      { action: "click", role: "button", name: "添加" },
      { action: "click", within: '#tasks > li:has(> span:text-is("{{task}}"))', role: "button", name: "完成" },
    ],
  };
  const trapRes = inspectConfig(trapStory);
  assert.equal(trapRes.ok, false);
  assert.equal(trapRes.errors.length, 1);
  assert.equal(trapRes.errors[0].path, "/steps/2/within");
  assert.equal(trapRes.errors[0].reason, "placeholder_in_string_within");
  assert.deepEqual(trapRes.errors[0].fix, {
    action: "replace",
    path: "/steps/2/within",
    value: { selector: "#tasks > li", matchText: "{{task}}" },
  });

  // Applying structured fix produces a valid config
  const repaired = structuredClone(trapStory);
  repaired.steps[2].within = trapRes.errors[0].fix.value;
  assert.equal(inspectConfig(repaired).ok, true);

  // Shared across validate, preview, record, and run before opening a browser
  const trapPath = path.join(dir, "trap.json");
  await writeFile(trapPath, JSON.stringify(trapStory));
  for (const cmd of [
    ["validate", "--config", trapPath, "--json"],
    ["preview", "--config", trapPath, "--headless", "--json"],
    ["record", "--config", trapPath, "--out", path.join(dir, "out-rec"), "--json"],
    ["run", "--config", trapPath, "--out", path.join(dir, "out-run"), "--json"],
  ]) {
    await assert.rejects(
      exec(process.execPath, [cli, ...cmd], { windowsHide: true, timeout: 15000 }),
      error => {
        const parsed = JSON.parse(error.stdout);
        assert.equal(parsed.ok, false);
        const issues = parsed.errors || parsed.error?.issues || [];
        assert.ok(issues.some(i => i.path === "/steps/2/within" && i.fix?.value?.matchText === "{{task}}"), cmd.join(" "));
        return true;
      },
    );
  }

  // 2. Selector / within.selector / frame / url / name placeholders & invalid/undeclared variables
  const badCases = [
    [
      { url: "https://example.com", variables: { task: "A" }, steps: [{ action: "waitFor", selector: 'li:text-is("{{task}}")' }] },
      "/steps/0/selector",
      "placeholder_in_selector",
    ],
    [
      { url: "https://example.com", variables: { task: "A" }, steps: [{ action: "click", within: { selector: "li.{{task}}", matchText: "{{task}}" }, role: "button", name: "Go" }] },
      "/steps/0/within/selector",
      "placeholder_in_selector",
    ],
    [
      { url: "https://example.com", variables: { f: "embed" }, steps: [{ action: "click", frame: "iframe#{{f}}", role: "button", name: "Go" }] },
      "/steps/0/frame",
      "placeholder_in_frame_selector",
    ],
    [
      { url: "https://example.com/{{org}}", variables: { org: "acme" }, steps: [{ action: "wait", ms: 10 }] },
      "/url",
      "placeholder_in_url",
    ],
    [
      { url: "https://example.com", variables: { task: "A" }, steps: [{ action: "click", role: "button", name: "Delete {{task}}" }] },
      "/steps/0/name",
      "placeholder_in_name",
    ],
    [
      { url: "https://example.com", variables: { task: "A" }, steps: [{ action: "click", text: "Delete {{task}}" }] },
      "/steps/0/text",
      "placeholder_in_text",
    ],
    [
      { url: "https://example.com", variables: { task: "A" }, steps: [{ action: "select", selector: "#plan", value: "{{missing_plan}}" }] },
      "/steps/0/value",
      "undeclared_variable",
    ],
    [
      { url: "https://example.com", variables: { task: "A" }, steps: [{ action: "type", selector: "#in", value: "{{undeclared_task}}" }] },
      "/steps/0/value",
      "undeclared_variable",
    ],
    [
      { url: "https://example.com", steps: [{ action: "click", within: { selector: "li", matchText: "{{undeclared_task}}" }, role: "button", name: "Open" }] },
      "/steps/0/within/matchText",
      "undeclared_variable",
    ],
    [
      { url: "https://example.com", variables: { task: "A" }, steps: [{ action: "type", selector: "#in", value: "{{task-name}}" }] },
      "/steps/0/value",
      "invalid_variable_placeholder",
    ],
    [
      { url: "https://example.com", variables: { "bad-key": "private-val" }, steps: [{ action: "wait", ms: 10 }] },
      "/variables/bad-key",
      "invalid_variable_name",
    ],
    [
      { url: "https://example.com", variables: { count: 42 }, steps: [{ action: "wait", ms: 10 }] },
      "/variables/count",
      "invalid_variable_default_type",
    ],
  ];
  for (const [cfg, expectedPath, expectedReason] of badCases) {
    const res = inspectConfig(cfg);
    assert.equal(res.ok, false, JSON.stringify(cfg));
    const hit = res.errors.find(e => e.path === expectedPath);
    assert.ok(hit, `Expected error at ${expectedPath}, got ${JSON.stringify(res.errors)}`);
    assert.equal(hit.reason, expectedReason);
    assert.ok(hit.fix && typeof hit.fix === "object", `Expected structured fix on ${expectedPath}`);
    assert.ok(!JSON.stringify(res).includes("private-val"));
  }

  // 3. Respect valid literals, legacy stories, and reasonable constant associations without hard rejection
  assert.equal(inspectConfig({
    url: "https://example.com",
    steps: [
      { action: "type", selector: "textarea", value: '{"json": true, "expr": "${{ secrets.TOKEN }}", "tpl": "{{ user.name }}"}' },
      { action: "click", within: { selector: "li", matchText: "Constant Row" }, role: "button", name: "Open" },
    ],
  }).ok, true);

  // Legacy / captured story without /variables typing standalone "{{undeclared_task}}" stays valid literal + emits structured warning
  const legacyStandalone = inspectConfig({
    url: "https://example.com",
    steps: [{ action: "type", selector: "#in", value: "{{undeclared_task}}" }],
  });
  assert.equal(legacyStandalone.ok, true);
  assert.equal(legacyStandalone.warnings?.[0]?.code, "POTENTIAL_UNDECLARED_VARIABLE");
  assert.equal(legacyStandalone.warnings?.[0]?.fix?.path, "/variables/undeclared_task");

  // Literal {{foo}} typing via single-pass variable value works cleanly
  assert.equal(inspectConfig({
    url: "https://example.com",
    variables: { raw_tag: "{{foo}}" },
    steps: [{ action: "type", selector: "textarea", value: "{{raw_tag}}" }],
  }).ok, true);

  // Partial edit with constant string within matching variable default -> ok:true (not hard-rejected!) + advisory warning with fix
  const constantAssoc = inspectConfig({
    url: "https://example.com",
    variables: { task: "private-default-row" },
    steps: [
      { action: "type", selector: "#new", value: "{{task}}" },
      { action: "click", within: '#tasks > li:has(> span:text-is("private-default-row"))', role: "button", name: "Done" },
    ],
  });
  assert.equal(constantAssoc.ok, true);
  assert.equal(constantAssoc.warnings?.length, 1);
  assert.equal(constantAssoc.warnings[0].code, "CONSTANT_WITHIN_MATCHES_VARIABLE_DEFAULT");
  assert.deepEqual(constantAssoc.warnings[0].fix.value, { selector: "#tasks > li", matchText: "{{task}}" });
  assert.ok(!JSON.stringify(constantAssoc.warnings).includes("private-default-row"));

  // Existing published showcase stories all remain valid
  for (const rel of [
    "site/todomvc/story.json",
    "site/vikunja/story.json",
    "site/memos/story.json",
    "site/daybreak/story.json",
    "docs/examples/2048/story.json",
    "docs/examples/orbit/desktop.json",
    "docs/examples/orbit/mobile.json",
  ]) {
    const parsed = JSON.parse(await readFile(path.join(rootDir, rel), "utf8"));
    assert.equal(inspectConfig(parsed).ok, true, rel);
  }
});

test("waitFor changed:true verifies before/after state transitions while keeping default visibility semantics", { timeout: 90000 }, async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "tabretake-wait-changed-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  // Static validation checks for changed / after
  assert.equal(inspectConfig({
    url: "https://example.com",
    steps: [{ action: "waitFor", text: "Saved", changed: true }],
  }).ok, false, "changed:true without a preceding action step must fail static validation");
  assert.equal(inspectConfig({
    url: "https://example.com",
    steps: [
      { id: "save", action: "click", text: "Save" },
      { action: "waitFor", text: "Saved", changed: true, after: "missing_id" },
    ],
  }).ok, false, "after referencing an unknown or later step ID must fail static validation");
  assert.equal(inspectConfig({
    url: "https://example.com",
    steps: [
      { id: "save", action: "click", text: "Save" },
      { action: "wait", ms: 50 },
      { id: "saved", action: "waitFor", text: "Saved", changed: true, after: "save" },
    ],
  }).ok, true);

  let mode = "delayed-fresh";
  const server = createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    const preSaved = ["stale-noop", "stale-inflight", "stale-inflight-eventual", "reappear-delayed", "reappear-fast", "stale-uppercase", "stale-opacity0", "fade-in-opacity", "stale-card-opacity0", "stale-card-sibling-mutate"].includes(mode);
    const pillStyle = mode === "stale-uppercase"
      ? "text-transform:uppercase"
      : (mode === "stale-opacity0" || mode === "fade-in-opacity" || mode === "stale-card-opacity0")
        ? "opacity:0"
        : "";
    const pillText = mode === "stale-uppercase" ? "Saved" : (preSaved ? "已保存" : "未保存草稿");
    const extraHeading = (mode === "stale-card-opacity0" || mode === "stale-card-sibling-mutate")
      ? '<h3 id="hdr">设置面板 v1</h3>'
      : "";
    res.end(`<!doctype html>
      <button id="save" type="button">保存设置</button>
      <div id="wrap">${extraHeading}<span id="pill" style="${pillStyle}">${pillText}</span></div>
      <p id="meta">初始</p>
      <script>
        const mode = ${JSON.stringify(mode)};
        const pill = document.getElementById("pill");
        const wrap = document.getElementById("wrap");
        const meta = document.getElementById("meta");
        document.getElementById("save").onclick = () => {
          if (mode === "delayed-fresh") {
            pill.textContent = "保存中…";
            setTimeout(() => { pill.textContent = "已保存"; }, 380);
          } else if (mode === "fast-sync") {
            pill.textContent = "已保存";
          } else if (mode === "stale-noop" || mode === "stale-uppercase" || mode === "stale-opacity0" || mode === "stale-card-opacity0") {
            meta.textContent = "校验拦截未保存";
          } else if (mode === "stale-card-sibling-mutate") {
            document.getElementById("hdr").textContent = "设置面板 v2（校验未通过）";
          } else if (mode === "fade-in-opacity") {
            setTimeout(() => { pill.style.opacity = "1"; }, 180);
          } else if (mode === "stale-inflight") {
            meta.textContent = "慢请求进行中但旧提示未清除";
            setTimeout(() => { meta.textContent = "后台完成但状态文字从未变化"; }, 900);
          } else if (mode === "stale-inflight-eventual") {
            meta.textContent = "慢请求进行中但旧提示未清除";
            setTimeout(() => {
              const fresh = document.createElement("span");
              fresh.textContent = "已保存";
              pill.replaceWith(fresh);
            }, 550);
          } else if (mode === "reappear-delayed") {
            pill.textContent = "保存中…";
            setTimeout(() => { pill.textContent = "已保存"; }, 320);
          } else if (mode === "reappear-fast") {
            pill.hidden = true;
            setTimeout(() => { pill.hidden = false; }, 25);
          } else if (mode === "duplicate") {
            pill.textContent = "已保存";
            const dup = document.createElement("span");
            dup.textContent = "已保存";
            wrap.appendChild(dup);
          } else if (mode === "timeout") {
            pill.textContent = "保存中…";
          }
        };
      </script>`);
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}/`;

  const runMode = async (nextMode, { changed = true, clickPause = 0, waitTimeout = 1500, outName = nextMode } = {}) => {
    mode = nextMode;
    const cfgPath = path.join(dir, `${outName}.json`);
    const outDir = path.join(dir, `out-${outName}`);
    await writeFile(cfgPath, JSON.stringify({
      url,
      viewport: { width: 640, height: 360 },
      initialWait: 0,
      tail: 100,
      steps: [
        { id: "save_click", action: "click", role: "button", name: "保存设置", pause: clickPause },
        {
          id: "save_done",
          action: "waitFor",
          text: "已保存",
          ...(changed ? { changed: true } : {}),
          pause: 0,
          timeout: waitTimeout,
        },
      ],
    }));
    await executeRecord({ config: cfgPath, out: outDir }, { reporter: { log() {} } });
    return JSON.parse(await readFile(path.join(outDir, "record.json"), "utf8"));
  };

  // 1. Default waitFor visibility semantics remain intact on pre-existing text
  const legacyVisible = await runMode("stale-noop", { changed: false, outName: "legacy-visible" });
  assert.equal(legacyVisible.checkpoints.length, 1);
  assert.equal(legacyVisible.checkpoints[0].changed, undefined);

  // 2. stale-noop and stale-inflight MUST NOT write premature checkpoints when changed:true
  await assert.rejects(
    runMode("stale-noop", { changed: true, waitTimeout: 450 }),
    error => error.code === "STEP_TIMEOUT" && /already visible before the action/i.test(error.message),
  );
  await assert.rejects(
    runMode("stale-inflight", { changed: true, waitTimeout: 450 }),
    error => error.code === "STEP_TIMEOUT" && /already visible before the action/i.test(error.message),
  );

  // 3. stale-inflight-eventual waits past the unchanged pre-existing badge until the actual 550ms replacement occurs
  const eventual = await runMode("stale-inflight-eventual", { changed: true, waitTimeout: 2000 });
  assert.deepEqual(inspectConfig(eventual).errors, []);
  const eventualCp = eventual.checkpoints.find(c => c.stepId === "save_done");
  assert.equal(eventualCp.changed, true);
  assert.ok(eventualCp.sinceT <= eventual.events[0].t);
  assert.ok(eventualCp.t - eventual.events[0].tEnd >= 450, `Expected observation after ~550ms save, got delta ${eventualCp.t - eventual.events[0].tEnd}ms`);

  // 4. Normal delayed completion
  const delayed = await runMode("delayed-fresh", { changed: true, waitTimeout: 2000 });
  assert.deepEqual(inspectConfig(delayed).errors, []);
  const delayedCp = delayed.checkpoints.find(c => c.stepId === "save_done");
  assert.equal(delayedCp.changed, true);
  assert.ok(delayedCp.t - delayed.events[0].tEnd >= 300);

  // 5. Fast synchronous completion inside click (even with click.pause = 200ms before waitFor starts!)
  const fast = await runMode("fast-sync", { changed: true, clickPause: 200, waitTimeout: 1500 });
  assert.deepEqual(inspectConfig(fast).errors, []);
  assert.equal(fast.checkpoints[0].changed, true);

  // 6. Old notice disappears then reappears (both delayed and fast 25ms blink inside click's 220ms pause)
  const reappearDelayed = await runMode("reappear-delayed", { changed: true, waitTimeout: 2000 });
  assert.ok(reappearDelayed.checkpoints[0].t - reappearDelayed.events[0].tEnd >= 240);
  const reappearFast = await runMode("reappear-fast", { changed: true, clickPause: 220, waitTimeout: 1500 });
  assert.equal(reappearFast.checkpoints[0].changed, true);

  // 7. Duplicate results -> TARGET_AMBIGUOUS
  await assert.rejects(
    runMode("duplicate", { changed: true, waitTimeout: 1000 }),
    { code: "TARGET_AMBIGUOUS" },
  );

  // 8. Genuine timeout -> STEP_TIMEOUT
  await assert.rejects(
    runMode("timeout", { changed: true, waitTimeout: 350 }),
    { code: "STEP_TIMEOUT" },
  );

  // 9. Pre-existing CSS text-transform:uppercase or opacity:0 never falsely passes changed:true, while opacity 0->1 fade-in succeeds
  const runWaitText = async (nextMode, waitText, waitTimeout = 450) => {
    mode = nextMode;
    const cfgPath = path.join(dir, `${nextMode}.json`);
    const outDir = path.join(dir, `out-${nextMode}`);
    await writeFile(cfgPath, JSON.stringify({
      url,
      viewport: { width: 640, height: 360 },
      initialWait: 0,
      tail: 100,
      steps: [
        { id: "save_click", action: "click", role: "button", name: "保存设置", pause: 0 },
        { id: "save_done", action: "waitFor", text: waitText, changed: true, pause: 0, timeout: waitTimeout },
      ],
    }));
    await executeRecord({ config: cfgPath, out: outDir }, { reporter: { log() {} } });
    return JSON.parse(await readFile(path.join(outDir, "record.json"), "utf8"));
  };
  await assert.rejects(runWaitText("stale-uppercase", "Saved", 450), { code: "STEP_TIMEOUT" });
  await assert.rejects(runWaitText("stale-opacity0", "已保存", 450), { code: "STEP_TIMEOUT" });
  const fadedIn = await runWaitText("fade-in-opacity", "已保存", 1500);
  assert.equal(fadedIn.checkpoints[0].changed, true);

  // 10. Scoped selector + matchText with opacity:0 descendant or unrelated sibling mutation inside container
  const runScopedCard = async (nextMode, waitTimeout = 450) => {
    mode = nextMode;
    const cfgPath = path.join(dir, `card-${nextMode}.json`);
    const outDir = path.join(dir, `out-card-${nextMode}`);
    await writeFile(cfgPath, JSON.stringify({
      url,
      viewport: { width: 640, height: 360 },
      initialWait: 0,
      tail: 100,
      steps: [
        { id: "save_click", action: "click", role: "button", name: "保存设置", pause: 0 },
        {
          id: "save_done",
          action: "waitFor",
          selector: "#wrap",
          matchText: "已保存",
          changed: true,
          pause: 0,
          timeout: waitTimeout,
        },
      ],
    }));
    await executeRecord({ config: cfgPath, out: outDir }, { reporter: { log() {} } });
    return JSON.parse(await readFile(path.join(outDir, "record.json"), "utf8"));
  };
  await assert.rejects(
    runScopedCard("stale-card-opacity0", 450),
    { code: "STEP_TIMEOUT" },
    "multi-child visible container with opacity:0 matchText child must not falsely pass changed:true on no-op",
  );
  await assert.rejects(
    runScopedCard("stale-opacity0", 450),
    { code: "STEP_TIMEOUT" },
    "single-child visible container with opacity:0 matchText child must not falsely pass changed:true on no-op",
  );
  await assert.rejects(
    runScopedCard("stale-card-sibling-mutate", 450),
    error => error.code === "STEP_TIMEOUT" && /already visible before the action/i.test(error.message),
    "mutating an unrelated sibling inside the container must not clear unchanged pre-existing matchText",
  );
  await assert.rejects(
    runScopedCard("stale-noop", 450),
    error => error.code === "STEP_TIMEOUT" && /already visible before the action/i.test(error.message),
  );
  const scopedFadedIn = await runScopedCard("fade-in-opacity", 1500);
  assert.equal(scopedFadedIn.checkpoints[0].changed, true);
  const scopedReappear = await runScopedCard("reappear-delayed", 2000);
  assert.equal(scopedReappear.checkpoints[0].changed, true);
});

test("failure diagnostics identify stepId, targetField, originalLocator, scoped candidates, execution state, and preserve prior run outputs without leaking input values", { timeout: 120000 }, async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "tabretake-diag-080-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  let renamed = false;
  const clicked = [];
  const pendingResps = [];
  t.after(() => { for (const r of pendingResps) r.end(); });
  const server = createServer((req, res) => {
    if (req.url === "/slow-post" && req.method === "POST") {
      pendingResps.push(res);
      return;
    }
    if (req.url === "/exec-cases") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<!doctype html>
        <title>Execution States</title>
        <button id="prep" type="button" onclick="fetch('/hit/prep')">Prep</button>
        <input id="blur-input" aria-label="Blur input" oninput="this.blur()">
        <form action="/slow-post" method="POST"><button id="slow-submit" type="submit">Submit slow</button></form>`);
      return;
    }
    if (req.url.startsWith("/hit/")) {
      clicked.push(decodeURIComponent(req.url.slice(5)));
      return res.writeHead(204).end();
    }
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(`<!doctype html>
      <title>Diagnostics 0.8</title>
      <input type="password" value="pw-hidden-999">
      <input id="ws-input" aria-label="${renamed ? "Workspace title" : "Project title"}" value="prefilled-private-data">
      <div role="textbox" aria-label="Custom editor">role-textbox-secret-value</div>
      <button id="create-btn" type="button" onclick="fetch('/hit/create')">Create</button>
      <ul id="items">
        <li><span>Alpha Row</span><span hidden>hidden-row-secret</span><div contenteditable="true">editable-cell-secret</div><button type="button" onclick="fetch('/hit/alpha')">${renamed ? "Confirm" : "Apply"}</button></li>
        <li><span>Beta Row</span><button type="button" onclick="fetch('/hit/beta')">${renamed ? "Confirm" : "Apply"}</button></li>
        <li><span>pw-hidden-999</span><button type="button">Apply</button></li>
      </ul>`);
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}/`;

  const storyPath = path.join(dir, "story.json");
  const outDir = path.join(dir, "published");
  const baseStory = {
    url,
    variables: { row: "Alpha Row" },
    viewport: { width: 640, height: 420 },
    initialWait: 0,
    tail: 150,
    steps: [
      { id: "fill_title", action: "type", role: "textbox", name: "Project title", value: "typed-private-data", pause: 0, timeout: 5000 },
      { id: "click_create", action: "click", role: "button", name: "Create", pause: 0, timeout: 5000 },
      {
        id: "apply_row",
        action: "click",
        within: { selector: "#items > li", matchText: "{{row}}" },
        role: "button",
        name: "Apply",
        pause: 0,
        timeout: 5000,
      },
    ],
  };
  await writeFile(storyPath, JSON.stringify(baseStory));

  // 1. Initial successful `run` creates published media artifacts
  await exec(process.execPath, [cli, "run", "--config", storyPath, "--out", outDir, "--no-captions", "--json"], {
    windowsHide: true,
    timeout: 90000,
  });
  const preservedFiles = ["demo-16x9.mp4", "demo.gif", "poster.png", "record.json", "recording.webm", "last-success.json"];
  const beforeBytes = await Promise.all(preservedFiles.map(f => readFile(path.join(outDir, f))));

  // 2. Missing row override after prior actions already ran -> reports targetField, originalLocator, rowCandidates, executedStepIds, and preserves outputs!
  await writeFile(storyPath, JSON.stringify({
    ...baseStory,
    steps: [baseStory.steps[0], baseStory.steps[1], { ...baseStory.steps[2], timeout: 500 }],
  }));
  clicked.length = 0;
  await assert.rejects(
    exec(process.execPath, [cli, "run", "--config", storyPath, "--var", "row=Nonexistent Row", "--out", outDir, "--no-captions", "--json"], {
      windowsHide: true,
      timeout: 60000,
    }),
    error => {
      const report = JSON.parse(error.stdout);
      assert.equal(report.ok, false);
      assert.equal(report.error.code, "TARGET_AMBIGUOUS");
      assert.equal(report.error.step.stepId, "apply_row");
      const d = report.error.diagnostics;
      assert.equal(d.stepId, "apply_row");
      assert.equal(d.targetField, "/steps/2/within/matchText");
      assert.equal(d.locator.within.matchText, "Nonexistent Row");
      assert.equal(d.originalLocator.within.matchText, "{{row}}");
      assert.equal(d.matchingRows, 0);
      assert.deepEqual(d.rowCandidates, ["Alpha Row", "Beta Row"]);
      assert.deepEqual(d.execution, {
        state: "executed",
        priorActionsExecuted: true,
        currentActionExecuted: false,
        currentActionAttempted: false,
        executedStepCount: 2,
        executedStepIds: ["fill_title", "click_create"],
      });
      assert.deepEqual(report.error.recovery, { actionsExecuted: true });
      assert.match(report.error.hint, /^Earlier browser actions already ran\./);
      assert.deepEqual(d.nextAction, {
        action: "narrow_locator_or_deduplicate_data",
        targetField: "/steps/2/within/matchText",
        preserveStepId: "apply_row",
        resetAppStateRequired: true,
        blindRetryAllowed: false,
      });
      const combined = `${error.stdout}\n${error.stderr}`;
      assert.ok(!combined.includes("pw-hidden-999"));
      assert.ok(!combined.includes("prefilled-private-data"));
      assert.ok(!combined.includes("typed-private-data"));
      assert.ok(!combined.includes("hidden-row-secret"));
      assert.ok(!combined.includes("editable-cell-secret"));
      assert.ok(!combined.includes("role-textbox-secret-value"));
      return true;
    },
  );
  // Only "create" ran before stopping at step 2; neither alpha nor beta row was guessed/clicked!
  assert.deepEqual(clicked, ["create"]);
  const afterBytes = await Promise.all(preservedFiles.map(f => readFile(path.join(outDir, f))));
  assert.ok(afterBytes.every((buf, idx) => buf.equals(beforeBytes[idx])), "failed retake must preserve prior published artifacts byte-for-byte");

  // 3. UI rename at step 0 (textbox label renamed, zero actions executed) -> reports textbox candidate without leaking input.value or step.value
  renamed = true;
  clicked.length = 0;
  await writeFile(storyPath, JSON.stringify({
    ...baseStory,
    steps: [{ ...baseStory.steps[0], timeout: 500 }, baseStory.steps[1], baseStory.steps[2]],
  }));
  await assert.rejects(
    exec(process.execPath, [cli, "record", "--config", storyPath, "--out", path.join(dir, "rec-renamed"), "--json"], {
      windowsHide: true,
      timeout: 60000,
    }),
    error => {
      const report = JSON.parse(error.stdout);
      assert.equal(report.error.code, "TARGET_NOT_FOUND");
      const d = report.error.diagnostics;
      assert.equal(d.stepId, "fill_title");
      assert.equal(d.targetField, "/steps/0/name");
      assert.deepEqual(d.candidates, [
        { role: "textbox", name: "Workspace title" },
        { role: "textbox", name: "Custom editor" },
      ]);
      assert.deepEqual(d.execution, {
        state: "none",
        priorActionsExecuted: false,
        currentActionExecuted: false,
        currentActionAttempted: false,
        executedStepCount: 0,
      });
      assert.equal(report.error.recovery, undefined);
      assert.deepEqual(d.nextAction, {
        action: "verify_candidates_and_update_locator",
        targetField: "/steps/0/name",
        preserveStepId: "fill_title",
        resetAppStateRequired: false,
        blindRetryAllowed: false,
      });
      const combined = `${error.stdout}\n${error.stderr}`;
      assert.ok(!combined.includes("pw-hidden-999"));
      assert.ok(!combined.includes("prefilled-private-data"));
      assert.ok(!combined.includes("typed-private-data"));
      assert.ok(!combined.includes("role-textbox-secret-value"));
      return true;
    },
  );
  assert.deepEqual(clicked, []);

  // 4. goto + upload (UPLOAD_NO_CHOOSER after target click) accurately marks execution.state === "executed" with both executed step IDs
  const uploadPath = path.join(dir, "dummy.txt");
  await writeFile(uploadPath, "fictional upload");
  const uploadFailStoryPath = path.join(dir, "upload-fail.json");
  await writeFile(uploadFailStoryPath, JSON.stringify({
    url,
    viewport: { width: 640, height: 420 },
    initialWait: 0,
    tail: 100,
    steps: [
      { id: "nav_reload", action: "goto", url, pause: 0 },
      { id: "bad_upload", action: "upload", role: "button", name: "Create", file: "dummy.txt", timeout: 800, pause: 0 },
    ],
  }));
  await assert.rejects(
    exec(process.execPath, [cli, "record", "--config", uploadFailStoryPath, "--allow-upload", "dummy.txt", "--out", path.join(dir, "rec-upload-fail"), "--json"], {
      windowsHide: true,
      timeout: 60000,
    }),
    error => {
      const report = JSON.parse(error.stdout);
      assert.equal(report.error.code, "UPLOAD_NO_CHOOSER");
      const d = report.error.diagnostics;
      assert.deepEqual(d.execution, {
        state: "executed",
        priorActionsExecuted: true,
        currentActionExecuted: true,
        currentActionAttempted: true,
        executedStepCount: 2,
        executedStepIds: ["nav_reload", "bad_upload"],
      });
      assert.deepEqual(report.error.recovery, { actionsExecuted: true });
      assert.equal(d.nextAction.resetAppStateRequired, true);
      assert.equal(d.nextAction.blindRetryAllowed, false);
      assert.match(report.error.hint, /^Earlier browser actions and this step's action already ran\./);
      return true;
    },
  );

  // 5. type losing focus mid-input confirms currentActionExecuted=true & currentActionAttempted=true without actionsMayHaveExecuted
  const typeBlurStoryPath = path.join(dir, "type-blur.json");
  await writeFile(typeBlurStoryPath, JSON.stringify({
    url: `${url}exec-cases`,
    viewport: { width: 640, height: 420 },
    initialWait: 0,
    tail: 100,
    steps: [
      { id: "type_blur", action: "type", selector: "#blur-input", value: "hello", timeout: 5000, pause: 0 },
    ],
  }));
  await assert.rejects(
    exec(process.execPath, [cli, "record", "--config", typeBlurStoryPath, "--out", path.join(dir, "rec-type-blur"), "--json"], {
      windowsHide: true,
      timeout: 60000,
    }),
    error => {
      const report = JSON.parse(error.stdout);
      assert.equal(report.error.code, "STEP_FAILED");
      const d = report.error.diagnostics;
      assert.deepEqual(d.execution, {
        state: "executed",
        priorActionsExecuted: false,
        currentActionExecuted: true,
        currentActionAttempted: true,
        executedStepCount: 1,
        executedStepIds: ["type_blur"],
      });
      assert.deepEqual(report.error.recovery, { actionsExecuted: true });
      assert.equal(d.nextAction.resetAppStateRequired, true);
      assert.equal(d.nextAction.blindRetryAllowed, false);
      assert.match(report.error.hint, /^Browser actions already ran during this step\./);
      return true;
    },
  );

  // 6. Uncertain dispatch (slow form submit timeout) marks currentActionExecuted=false & currentActionAttempted=true, preserving actionsMayHaveExecuted
  // Allow the browser to dispatch the POST before the deliberately unanswered request times out.
  const slowSubmit = { id: "slow_btn", action: "click", selector: "#slow-submit", timeout: 2500, pause: 0 };
  const slowFirstStoryPath = path.join(dir, "slow-first.json");
  await writeFile(slowFirstStoryPath, JSON.stringify({
    url: `${url}exec-cases`,
    viewport: { width: 640, height: 420 },
    initialWait: 0,
    tail: 100,
    steps: [slowSubmit],
  }));
  await assert.rejects(
    exec(process.execPath, [cli, "record", "--config", slowFirstStoryPath, "--out", path.join(dir, "rec-slow-first"), "--json"], {
      windowsHide: true,
      timeout: 60000,
    }),
    error => {
      const report = JSON.parse(error.stdout);
      const d = report.error.diagnostics;
      assert.deepEqual(d.execution, {
        state: "may_have_executed",
        priorActionsExecuted: false,
        currentActionExecuted: false,
        currentActionAttempted: true,
        executedStepCount: 0,
      });
      assert.deepEqual(report.error.recovery, { actionsMayHaveExecuted: true });
      assert.equal(d.nextAction.resetAppStateRequired, true);
      assert.equal(d.nextAction.blindRetryAllowed, false);
      assert.match(report.error.hint, /^This step's action may already have taken effect\./);
      return true;
    },
  );

  assert.equal(pendingResps.length, 1, "the first submit must reach the server exactly once");
  const slowSecondStoryPath = path.join(dir, "slow-second.json");
  await writeFile(slowSecondStoryPath, JSON.stringify({
    url: `${url}exec-cases`,
    viewport: { width: 640, height: 420 },
    initialWait: 0,
    tail: 100,
    steps: [
      { id: "prep_btn", action: "click", selector: "#prep", timeout: 5000, pause: 0 },
      slowSubmit,
    ],
  }));
  await assert.rejects(
    exec(process.execPath, [cli, "record", "--config", slowSecondStoryPath, "--out", path.join(dir, "rec-slow-second"), "--json"], {
      windowsHide: true,
      timeout: 60000,
    }),
    error => {
      const report = JSON.parse(error.stdout);
      const d = report.error.diagnostics;
      assert.deepEqual(d.execution, {
        state: "executed",
        priorActionsExecuted: true,
        currentActionExecuted: false,
        currentActionAttempted: true,
        executedStepCount: 1,
        executedStepIds: ["prep_btn"],
      });
      assert.deepEqual(report.error.recovery, { actionsExecuted: true, actionsMayHaveExecuted: true });
      assert.equal(d.nextAction.resetAppStateRequired, true);
      assert.equal(d.nextAction.blindRetryAllowed, false);
      assert.match(report.error.hint, /^Earlier browser actions already ran and this step's action may also have taken effect\./);
      return true;
    },
  );
  assert.equal(pendingResps.length, 2, "the second story must send exactly one more POST");
});

test("new captures generate data-free stable step IDs and preserve existing IDs across edits, step insertions, and control renames", { timeout: 60000 }, async t => {
  let buttonLabel = "Save";
  const server = createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(`<!doctype html>
      <input id="note" aria-label="Private note" placeholder="Enter note">
      <button id="draft" type="button">Save draft</button>
      <button id="submit" type="button" onclick="document.querySelector('output').textContent='Saved ok'">${buttonLabel}</button>
      <output></output>`);
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}/`;

  const { story } = await runCaptureSession({
    url,
    headless: true,
    onReady: async ({ page, finish }) => {
      await page.getByRole("textbox", { name: "Private note" }).click();
      await page.keyboard.type("ConfidentialProjectCode99");
      await page.getByRole("button", { name: "Save", exact: true }).click();
      finish();
    },
  });

  assert.deepEqual(story.steps.map(s => s.id), ["type_1", "click_1"]);
  for (const s of story.steps) {
    assert.doesNotMatch(s.id, /Confidential|Project|Save|note/i);
  }

  const dir = await mkdtemp(path.join(os.tmpdir(), "tabretake-stable-ids-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  // Record take 1 with captured IDs + appended result checkpoint
  const storyV1 = {
    ...story,
    initialWait: 0,
    tail: 800,
    steps: assignStableStepIds([
      ...story.steps.map(s => ({ ...s, pause: 50 })),
      { id: "saved_result", action: "waitFor", text: "Saved ok", changed: true, pause: 0 },
    ]),
  };
  assert.deepEqual(storyV1.steps.map(s => s.id), ["type_1", "click_1", "saved_result"]);
  const v1Path = path.join(dir, "v1.json");
  const outV1 = path.join(dir, "out-v1");
  await writeFile(v1Path, JSON.stringify(storyV1));
  await executeRecord({ config: v1Path, out: outV1 }, { reporter: { log() {} } });
  const recV1 = JSON.parse(await readFile(path.join(outV1, "record.json"), "utf8"));

  // Insert a new step before click_1 and rename "Save" -> "Confirm": existing IDs stay identical!
  buttonLabel = "Confirm";
  const editedSteps = assignStableStepIds([
    { action: "click", role: "button", name: "Save draft", strictTarget: true, pause: 50 },
    storyV1.steps[0],
    { ...storyV1.steps[1], name: "Confirm" },
    storyV1.steps[2],
  ]);
  assert.deepEqual(editedSteps.map(s => s.id), ["click_2", "type_1", "click_1", "saved_result"]);

  const v2Path = path.join(dir, "v2.json");
  const outV2 = path.join(dir, "out-v2");
  await writeFile(v2Path, JSON.stringify({ ...storyV1, steps: editedSteps }));
  await executeRecord({ config: v2Path, out: outV2 }, { reporter: { log() {} } });
  const recV2 = JSON.parse(await readFile(path.join(outV2, "record.json"), "utf8"));

  // Same segment specification referencing click_1 and saved_result cuts both takes cleanly
  const segments = [
    { stepId: "click_1", before: 0.05, after: 0.1 },
    { stepId: "saved_result", before: 0, after: 0.4 },
  ];
  const clips1 = ranges(recV1, segments, (recV1.videoOffset ?? 0) + recV1.duration);
  const clips2 = ranges(recV2, segments, (recV2.videoOffset ?? 0) + recV2.duration);
  assert.equal(clips1.length, 2);
  assert.equal(clips2.length, 2);
  assert.deepEqual(recV1.events.map(e => [e.stepId, e.label]), [
    ["type_1", "ConfidentialProjectCode99"],
    ["click_1", "Save"],
  ]);
  assert.deepEqual(recV2.events.map(e => [e.stepId, e.label]), [
    ["click_2", "Save draft"],
    ["type_1", "ConfidentialProjectCode99"],
    ["click_1", "Confirm"],
  ]);
  assert.ok(recV2.events[2].t >= recV2.events[1].tEnd && recV2.events[1].t >= recV2.events[0].tEnd);
  assert.ok(
    Math.abs(clips1[0].start - ((recV1.videoOffset ?? 0) + recV1.events[1].tEnd / 1000 - 0.05)) < 1e-6 &&
    Math.abs(clips2[0].start - ((recV2.videoOffset ?? 0) + recV2.events[2].tEnd / 1000 - 0.05)) < 1e-6,
    "inserted step shifts click_1 to the third event while preserving its anchor on the renamed Save/Confirm action",
  );

  // Explicit strictTarget: false on an event with an ID is preserved
  const nonStrict = buildCapturedStory({
    url: "https://example.com",
    rawEvents: [{ id: "legacy_btn", action: "click", role: "button", name: "Save", strictTarget: false, at: 100 }],
  });
  assert.equal(nonStrict.steps[0].id, "legacy_btn");
  assert.equal(nonStrict.steps[0].strictTarget, false);
});

test("cursor option supports arrow, touch dot, and hidden pointer across config, CLI, post-capture retakes, gestures, and 16:9 + 9:16 exports", { timeout: 150000 }, async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "tabretake-cursor-modes-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  let state = {
    touchEvents: 0,
    midHoverCount: 0,
    explicitHoverCount: 0,
    clicks: [],
    dragDeltaX: 0,
    maxScrollY: 0,
    cursorElModes: [],
    bodyCursorCss: "",
  };
  const resetState = () => {
    state = {
      touchEvents: 0,
      midHoverCount: 0,
      explicitHoverCount: 0,
      clicks: [],
      dragDeltaX: 0,
      maxScrollY: 0,
      cursorElModes: [],
      bodyCursorCss: "",
    };
  };

  const server = createServer((req, res) => {
    if (req.method === "POST" && req.url === "/telemetry") {
      let body = "";
      req.on("data", c => { body += c; });
      req.on("end", () => {
        const payload = JSON.parse(body);
        state.touchEvents += payload.touchEvents || 0;
        state.midHoverCount += payload.midHoverCount || 0;
        state.explicitHoverCount += payload.explicitHoverCount || 0;
        if (payload.click) state.clicks.push(payload.click);
        if (payload.dragDeltaX !== undefined) state.dragDeltaX = payload.dragDeltaX;
        if (payload.scrollY !== undefined) state.maxScrollY = Math.max(state.maxScrollY, payload.scrollY);
        if (payload.cursorMode !== undefined) state.cursorElModes.push(payload.cursorMode);
        if (payload.bodyCursorCss !== undefined) state.bodyCursorCss = payload.bodyCursorCss;
        res.writeHead(204).end();
      });
      return;
    }
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(`<!doctype html>
      <style>
        body { margin: 0; height: 1500px; background: #111827; color: #f9fafb; font-family: system-ui; cursor: crosshair; }
        #btn-start { position: absolute; left: 20px; top: 20px; width: 90px; height: 40px; }
        #mid-distractor { position: absolute; left: 210px; top: 130px; width: 180px; height: 90px; background: #374151; }
        #mid-distractor:hover { background: #ef4444; }
        #btn-end { position: absolute; left: 490px; top: 260px; width: 110px; height: 44px; }
        #hover-pill { position: absolute; left: 40px; top: 260px; width: 120px; height: 36px; background: #1f2937; }
        #drag-pad { position: absolute; left: 180px; top: 30px; width: 220px; height: 48px; background: #2563eb; }
      </style>
      <button id="btn-start" type="button">Start</button>
      <div id="mid-distractor">Distractor</div>
      <div id="hover-pill">Hover zone</div>
      <div id="drag-pad">Drag pad</div>
      <button id="btn-end" type="button">Finish</button>
      <script>
        const send = (data) => fetch("/telemetry", { method: "POST", body: JSON.stringify(data) });
        const inspectOverlay = () => {
          const el = document.getElementById("__tabretake_cursor");
          const ripple = document.getElementById("__tabretake_ripple");
          return {
            hasCursor: Boolean(el),
            dataMode: el?.dataset?.mode || (el ? "arrow" : "none"),
            hasRipple: Boolean(ripple),
          };
        };
        for (const t of ["touchstart", "touchmove", "touchend"]) {
          window.addEventListener(t, () => send({ touchEvents: 1 }), true);
        }
        document.getElementById("mid-distractor").addEventListener("mouseenter", () => send({ midHoverCount: 1 }));
        document.getElementById("hover-pill").addEventListener("mouseenter", () => send({ explicitHoverCount: 1 }));
        document.getElementById("btn-start").onclick = () => send({
          click: "start",
          cursorMode: inspectOverlay(),
          bodyCursorCss: getComputedStyle(document.body).cursor,
        });
        document.getElementById("btn-end").onclick = () => send({
          click: "end",
          cursorMode: inspectOverlay(),
        });
        let dragOriginX = null;
        const pad = document.getElementById("drag-pad");
        pad.addEventListener("mousedown", (e) => { dragOriginX = e.clientX; });
        window.addEventListener("mouseup", (e) => {
          if (dragOriginX !== null) {
            const dx = Math.round(e.clientX - dragOriginX);
            dragOriginX = null;
            if (Math.abs(dx) >= 20) send({ dragDeltaX: dx });
          }
        });
        window.addEventListener("scroll", () => send({ scrollY: Math.round(window.scrollY) }));
      </script>`);
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}/`;

  // 1. Capture with cursor: "touch" persists cursor in story.json for post-capture retakes
  const capRes = await runCaptureSession({
    url,
    cursor: "touch",
    viewport: { width: 640, height: 360 },
    headless: true,
    onReady: async ({ page, finish }) => {
      await page.getByRole("button", { name: "Start", exact: true }).click();
      await page.getByRole("button", { name: "Finish", exact: true }).click();
      finish();
    },
  });
  assert.equal(capRes.story.cursor, "touch");
  assert.equal(inspectConfig(capRes.story).ok, true);
  assert.equal(inspectConfig({ ...capRes.story, cursor: "invalid" }).ok, false);

  // Full gesture story exercising click, drag, hover (move), scroll, and zoom across 16:9 + 9:16 exports
  const fullStory = {
    ...capRes.story,
    initialWait: 0,
    tail: 250,
    steps: [
      { id: "c1", action: "click", role: "button", name: "Start", strictTarget: true, pause: 60 },
      { id: "c2", action: "click", role: "button", name: "Finish", strictTarget: true, pause: 60 },
      { id: "h1", action: "hover", selector: "#hover-pill", pause: 60 },
      { id: "d1", action: "drag", selector: "#drag-pad", dx: 80, dy: 0, steps: 8, pause: 60 },
      { id: "s1", action: "scroll", y: 280, pause: 250 },
    ],
  };
  const storyPath = path.join(dir, "gesture-story.json");
  await writeFile(storyPath, JSON.stringify(fullStory));

  // 2. Post-capture retake inherits story.cursor === "touch" without needing --cursor flag
  resetState();
  const touchOut = path.join(dir, "out-touch");
  await exec(process.execPath, [
    cli, "run", "--config", storyPath, "--out", touchOut, "--vertical", "--zoom", "1.35", "--no-captions", "--json",
  ], { windowsHide: true, timeout: 90000 });

  assert.equal(state.touchEvents, 0, "touch cursor mode is visual-only and must never emit fake TouchEvents");
  assert.deepEqual(state.clicks, ["start", "end"]);
  assert.ok(state.explicitHoverCount >= 1);
  assert.ok(state.dragDeltaX >= 65, `expected dragDeltaX >= 65, got ${state.dragDeltaX}`);
  assert.ok(state.maxScrollY >= 200, `expected scrollY >= 200, got ${state.maxScrollY}`);
  assert.equal(state.bodyCursorCss, "crosshair", "must not mutate target app CSS cursor");
  assert.ok(state.cursorElModes.every(m => m.hasCursor && m.dataMode === "touch" && m.hasRipple));

  const touchRec = JSON.parse(await readFile(path.join(touchOut, "record.json"), "utf8"));
  assert.equal(touchRec.cursor, "touch");
  assert.equal((await probeVideoMeta(path.join(touchOut, "demo-16x9.mp4"))).width, 1920);
  assert.equal((await probeVideoMeta(path.join(touchOut, "demo-9x16.mp4"))).height, 1920);

  // 3. CLI --cursor none overrides story.cursor === "touch", injects zero overlays, and leaves zero intermediate hover trail!
  resetState();
  const noneOut = path.join(dir, "out-none");
  await exec(process.execPath, [
    cli, "run", "--config", storyPath, "--cursor", "none", "--out", noneOut, "--vertical", "--zoom", "1.35", "--no-captions", "--json",
  ], { windowsHide: true, timeout: 90000 });

  assert.equal(state.touchEvents, 0);
  assert.deepEqual(state.clicks, ["start", "end"]);
  assert.equal(state.midHoverCount, 0, "hidden cursor mode must not glide an invisible pointer across intermediate distractors");
  assert.ok(state.explicitHoverCount >= 1, "explicit hover steps still trigger mouseenter on the target");
  assert.ok(state.dragDeltaX >= 65);
  assert.ok(state.maxScrollY >= 200);
  assert.equal(state.bodyCursorCss, "crosshair");
  assert.ok(state.cursorElModes.every(m => !m.hasCursor && m.dataMode === "none" && !m.hasRipple));

  const noneRec = JSON.parse(await readFile(path.join(noneOut, "record.json"), "utf8"));
  assert.equal(noneRec.cursor, "none");
  assert.equal((await probeVideoMeta(path.join(noneOut, "demo-16x9.mp4"))).width, 1920);
  assert.equal((await probeVideoMeta(path.join(noneOut, "demo-9x16.mp4"))).height, 1920);

  // 4. Reject --cursor when run targets an already-recorded record.json instead of a browser story
  await assert.rejects(
    exec(process.execPath, [cli, "run", "--config", path.join(noneOut, "record.json"), "--cursor", "touch", "--json"], {
      windowsHide: true, timeout: 15000,
    }),
    err => JSON.parse(err.stdout).error?.code === "INVALID_CONFIG",
  );
});
