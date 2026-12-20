import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { link, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { buildCapturedStory, capture, runCaptureSession, runCapturedStory } from "../scripts/capture.mjs";
import { inspectConfig } from "../scripts/lib/config.mjs";
import { executeRecord } from "../scripts/record.mjs";

const exec = promisify(execFile);
const cli = fileURLToPath(new URL("../bin/tabretake.mjs", import.meta.url));

test("captured stories preserve phone and HiDPI scales on replay", () => {
  for (const scale of [1, 2, 3]) {
    const story = buildCapturedStory({ url: "https://example.com", scale, viewport: { width: 360, height: 640 } });
    assert.equal(story.scale ?? 1, scale);
  }
});

test("capture binds repeated controls to the item across reordering and fails closed on ambiguity", { timeout: 60000 }, async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "tabretake-list-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let rows = ["Alpha", "Beta"];
  let indexed = false;
  const hits = [];
  const server = createServer((req, res) => {
    if (req.url.startsWith("/open/")) {
      hits.push(req.url.slice(6));
      return res.writeHead(204).end();
    }
    res.setHeader("Content-Type", "text/html");
    res.end("<main><ul>" + rows.map((name, i) =>
      `<li ${indexed ? `id="row-${i}"` : ""}><span>${i + 1}</span><span>${name}</span>
        <button ${indexed ? `data-testid="open-${i}"` : ""} onclick="fetch('/open/${name}')">Open</button></li>`
    ).join("") + "</ul></main>");
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}/`;
  const capture = () => runCaptureSession({ url, headless: true, onReady: async ({ page }) => {
    await page.getByRole("button", { name: "Open" }).first().click();
    await page.locator("#__tabretake_capture_hud").locator("#save").click();
  } });
  const { story } = await capture();
  assert.ok(story.steps[0].within.includes("Alpha"));
  const config = path.join(dir, "story.json");
  const save = () => writeFile(config, JSON.stringify({ ...story, initialWait: 0, tail: 150 }));
  const replay = () => executeRecord({ config, headless: true, out: dir }, { command: "preview" });
  await save();
  rows.reverse();
  hits.length = 0;
  await replay();
  assert.deepEqual(hits, ["Alpha"]);
  for (const replacement of [["Beta"], ["Alpha", "Alpha"]]) {
    rows = replacement;
    if (replacement.length === 1) story.steps[0].timeout = 180;
    else delete story.steps[0].timeout;
    await save();
    await assert.rejects(replay, { code: "TARGET_AMBIGUOUS" });
  }
  story.steps = [{ action: "click", selector: "body > main > ul > li:nth-of-type(1) > button" }];
  await save();
  await assert.rejects(replay, { code: "TARGET_AMBIGUOUS" });
  assert.deepEqual(hits, ["Alpha"]);
  indexed = true;
  rows = ["Alpha", "Beta"];
  story.steps = (await capture()).story.steps;
  await save();
  rows.reverse();
  hits.length = 0;
  await replay();
  assert.deepEqual(hits, ["Alpha"]);
});

test("capture recognizes a unique spreadsheet address from both table headers", { timeout: 30000 }, async (t) => {
  const server = createServer((req, res) => {
    res.setHeader("Content-Type", "text/html");
    res.end(`<table><tr><td></td><td>A</td><td>B</td></tr>
      <tr><td>1</td><td><input id="A1"></td><td><input id="B9"></td></tr>
      <tr><td>2</td><td><input id="A2"></td><td><input id="B2"></td></tr></table>
      <input id="A2">`);
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}/`;
  const { story } = await runCaptureSession({ url, headless: true, onReady: async ({ page }) => {
    for (const id of ["A1", "B9", "A2", "B2"]) await page.locator("table #" + id).fill("12");
    await page.locator("#__tabretake_capture_hud #save").click();
  } });
  const fields = story.steps.filter(step => step.action === "type");
  assert.deepEqual(fields.map(step => step.selector), ["#A1", "#B9", "#A2", "#B2"]);
  assert.deepEqual(fields.map(step => step.within), [undefined, null, null, undefined]);
});

test("buildCapturedStory coalesces click+type, click+select, and clamps pauses", () => {
  const story = buildCapturedStory({
    url: "https://example.com/app",
    viewport: { width: 1280, height: 720 },
    preset: "daylight",
    scale: 2,
    rawEvents: [
      { action: "click", selector: "#title", isInput: true, label: "Title", at: 1000 },
      { action: "type", selector: "#title", value: "Q", label: "Title", at: 1100 },
      { action: "type", selector: "#title", value: "Q4", label: "Title", at: 1250 },
      { action: "click", selector: "#plan", isSelect: true, label: "Plan", at: 1700 },
      { action: "select", selector: "#plan", value: "pro", label: "Pro", at: 1900 },
      { action: "click", role: "button", name: "Create", at: 6500 },
    ],
  });

  assert.equal(inspectConfig(story, { kind: "story" }).ok, true);
  assert.equal(story.scale, 2);
  assert.equal(story.brand.preset, "daylight");
  assert.deepEqual(story.steps.map((s) => s.action), ["type", "select", "click"]);
  assert.equal(story.steps[0].value, "Q4");
  assert.equal(story.steps[0].pause, 700);
  assert.equal(story.steps[1].value, "pro");
  assert.equal(story.steps[1].pause, 3000);
  assert.equal(story.steps[2].role, "button");
  assert.equal(story.steps[2].name, "Create");
  assert.deepEqual(story.steps.map(step => step.caption), ["Title", "Pro", "Create"]);
  const localized = buildCapturedStory({ url: "https://example.com", rawEvents: [
    { action: "click", role: "button", name: "保存", at: 0 },
    { action: "click", role: "button", name: "Open", caption: "Review the saved note", at: 1400 },
  ] });
  assert.deepEqual(localized.steps.map(step => step.caption), ["保存", "Review the saved note"]);

  const empty = buildCapturedStory({ url: "https://example.com", rawEvents: [] });
  assert.equal(inspectConfig(empty, { kind: "story" }).ok, true);
  assert.deepEqual(empty.steps, [{ action: "wait", ms: 1500 }]);

  // Double-click coalesces preceding click events on the same target and keeps frame metadata
  const dbl = buildCapturedStory({
    url: "https://example.com",
    rawEvents: [
      { action: "click", selector: "label.todo", frame: "iframe#app", label: "Buy milk", at: 1000 },
      { action: "click", selector: "label.todo", frame: "iframe#app", label: "Buy milk", at: 1080 },
      { action: "dblclick", selector: "label.todo", frame: "iframe#app", label: "Buy milk", at: 1120 },
      { action: "type", selector: "input.edit", frame: "iframe#app", value: "Buy oat milk", at: 2000 },
    ],
  });
  assert.equal(inspectConfig(dbl, { kind: "story" }).ok, true);
  assert.deepEqual(dbl.steps.map((s) => s.action), ["dblclick", "type"]);
  assert.equal(dbl.steps[0].frame, "iframe#app");
  assert.equal(dbl.steps[0].pause, 1000);
  assert.equal(dbl.steps[1].frame, "iframe#app");

  // Form Enter press should suppress immediate synthetic detail=0 submit click
  const formEnter = buildCapturedStory({
    url: "https://example.com",
    rawEvents: [
      { action: "type", selector: "#todo", value: "Ship release", at: 1000 },
      { action: "press", key: "Enter", at: 1100 },
      { action: "click", selector: "#submit", syntheticDetail0: true, at: 1120 },
    ],
  });
  assert.deepEqual(formEnter.steps.map((s) => s.action), ["type", "press"]);
});

test("native select commands keep their order without replaying a popup closing click", () => {
  const { steps } = buildCapturedStory({ url: "https://example.org", rawEvents: [
    { action: "select", selector: "#edit", value: "undo", at: 100 },
    { action: "click", selector: "#edit", isSelect: true, at: 101 },
    { action: "select", selector: "#edit", value: "redo", at: 400 },
    { action: "click", selector: "#edit", isSelect: true, at: 900 },
  ] });
  assert.deepEqual(steps.map(step => step.value || step.action), ["undo", "redo", "click"]);
});

test("capture and replay a labeled setting, floating field, SVG note and animated focus", { timeout: 30000 }, async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "tabretake-editor-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const observations = [];
  const server = createServer((req, res) => {
    if (req.url.startsWith("/note?")) {
      observations.push(new URL(req.url, "http://localhost").search);
      return res.writeHead(204).end();
    }
    res.setHeader("Content-Type", "text/html");
    res.end(`<style>
      .field { position:relative; width:180px }
      .field input { height:32px; width:100%; box-sizing:border-box }
      .field label { position:absolute; top:0; left:0; width:100%; height:18px }
      @keyframes drift { to { transform:translateX(25px) } }
      #result { width:60px; animation:drift .6s infinite alternate linear }
      </style>
      <label for="grid">Show grid</label><input type="checkbox" id="grid">
      <div class="field"><label for="tempo">Tempo</label><input id="tempo"></div>
      <section>
        <div class="tools"><button onclick="window.order='reversed'">Reverse</button></div>
        <div class="tools"><button onclick="window.order+='-restored'"><i aria-hidden="true">undo</i></button></div>
      </section>
      <svg width="160" height="90" id="notes" style="border:3px solid"></svg>
      <div id="result">Melody</div>
      <script>notes.onclick = e => fetch('/note?grid='+grid.checked+'&tempo='+tempo.value+'&order='+window.order+'&x='+e.offsetX+'&y='+e.offsetY);</script>`);
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}/`;
  const { story } = await runCaptureSession({ url, headless: true, onReady: async ({ page }) => {
    await page.locator('label[for="grid"]').click();
    await page.locator("#tempo").fill("126");
    await page.getByRole("button", { name: "Reverse" }).click();
    await page.getByText("undo", { exact: true }).click();
    await page.locator("#notes").click({ position: { x: 18, y: 32 } });
    await page.locator("#__tabretake_capture_hud #focus").click();
    await page.locator("#result").click({ force: true });
    await page.locator("#__tabretake_capture_hud #save").click();
  } });
  assert.deepEqual(story.steps.map(step => step.action), ["click", "type", "click", "click", "click", "focus"]);
  assert.deepEqual(story.steps[4].position, { x: 18, y: 32 });
  story.steps.at(-1).timeout = 1000;
  const config = path.join(dir, "story.json");
  await writeFile(config, JSON.stringify(story));
  await executeRecord({ config, headless: true, out: dir }, { command: "preview" });
  assert.deepEqual(observations, Array(2).fill("?grid=true&tempo=126&order=reversed-restored&x=18&y=32"));
});

test("runCaptureSession captures interactions, skips passwords, and supports focus mode", { timeout: 30000 }, async (t) => {
  const secret = "super-secret-pass-999";
  const server = createServer((_req, res) => {
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.end(`<!doctype html>
      <title>Capture fixture</title>
      <input id="name" name="project-name" placeholder="Project">
      <input id="secret" type="password" aria-label="Password">
      <select id="tier" aria-label="Tier" size="2">
        <option value="free" selected>Free</option>
        <option value="team">Team</option>
      </select>
      <button id="go">Launch</button>
      <div id="result" tabindex="0" style="margin-top:20px;padding:12px">Result box</div>
      <script>
        document.getElementById("tier").dispatchEvent(new Event("change", { bubbles: true }));
        for (const type of ["pointerdown", "mousedown", "pointerup", "mouseup", "click", "focus"]) {
          document.getElementById("result").addEventListener(type, e => e.target.dataset.activated = type);
        }
        document.getElementById("go").addEventListener("click", () => {
          document.getElementById("result").textContent = "Created: " + document.getElementById("name").value;
        });
      </script>`);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}/`;

  const result = await runCaptureSession({
    url,
    headless: true,
    preset: "slate",
    viewport: { width: 390, height: 844 },
    onReady: async ({ page }) => {
      await page.click("#name");
      await page.type("#name", "Draft");
      // Undo should pop the entire logical type step (all 5 keystrokes at once)
      await page.locator("#__tabretake_capture_hud").evaluate((host) => {
        host.shadowRoot.getElementById("undo").click();
      });
      await page.waitForTimeout(50);
      await page.fill("#name", "");
      await page.type("#name", "Alpha");
      await page.click("#secret");
      await page.type("#secret", secret);
      // An inline listbox keeps this trusted change independent of platform popup shortcuts.
      const tier = page.locator("#tier");
      assert.equal(await tier.inputValue(), "free");
      await tier.press("ArrowDown");
      assert.equal(await tier.inputValue(), "team");
      await page.click("#go");
      const hud = page.locator("#__tabretake_capture_hud");
      const focus = hud.locator("#focus");
      await focus.click();
      assert.equal(await focus.getAttribute("aria-pressed"), "true");
      assert.ok(await hud.locator("button").evaluateAll((buttons) => buttons.every((button) => {
        const { left, right } = button.getBoundingClientRect();
        return left >= 0 && right <= window.innerWidth;
      })), "all capture controls must fit inside a narrow viewport");
      await page.click("#result");
      assert.equal(await page.locator("#result").getAttribute("data-activated"), null);
      assert.equal(await page.evaluate(() => document.activeElement.id), "go");
      await page.locator("#name").focus();
      await page.keyboard.press("Tab");
      await page.keyboard.press("Shift+Tab");
      await hud.getByRole("button", { name: "Save & Finish" }).click();
    },
  });

  assert.equal(result.discarded, false);
  assert.equal(result.passwordSkipped, true);
  assert.equal(inspectConfig(result.story, { kind: "story" }).ok, true);
  const serialized = JSON.stringify(result.story);
  assert.equal(serialized.includes(secret), false, "password must never be stored in captured story");
  assert.deepEqual(result.story.steps.map((s) => s.action), ["type", "select", "click", "focus", "press", "press"]);
  assert.deepEqual(result.story.steps.slice(-2).map((s) => s.key), ["Tab", "Shift+Tab"]);
  assert.equal(result.story.steps[0].selector, 'input[name="project-name"]');
  assert.equal(result.story.steps[0].value, "Alpha");
  assert.equal(result.story.steps[1].selector, "#tier");
  assert.equal(result.story.steps[1].value, "team");
  assert.equal(result.story.steps[2].role, "button");
  assert.equal(result.story.steps[2].name, "Launch");
  assert.equal(result.story.steps[3].selector, "#result");
});

test("runCaptureSession captures dblclick edits and replays them end-to-end", { timeout: 45000 }, async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "tabretake-capture-dbl-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const savedValues = [];
  const server = createServer((req, res) => {
    const reqUrl = new URL(req.url, "http://localhost");
    if (reqUrl.pathname === "/save") {
      savedValues.push(reqUrl.searchParams.get("v"));
      res.writeHead(204).end();
      return;
    }
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.end(`<!doctype html>
      <title>Double click fixture</title>
      <ul class="todo-list">
        <li id="item-1">
          <label id="item-label">Draft note</label>
          <input id="item-edit" style="display:none" aria-label="Edit item">
        </li>
      </ul>
      <script>
        const label = document.getElementById("item-label");
        const edit = document.getElementById("item-edit");
        label.addEventListener("dblclick", () => {
          label.style.display = "none";
          edit.style.display = "inline-block";
          edit.value = label.textContent;
          edit.focus();
        });
        edit.addEventListener("keydown", (e) => {
          if (e.key === "Enter") {
            label.textContent = edit.value;
            edit.style.display = "none";
            label.style.display = "inline-block";
            fetch("/save?v=" + encodeURIComponent(edit.value));
          }
        });
      </script>`);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}/`;

  const result = await runCaptureSession({
    url,
    headless: true,
    onReady: async ({ page }) => {
      await page.dblclick("#item-label");
      await page.fill("#item-edit", "");
      await page.type("#item-edit", "Final release note");
      await page.keyboard.press("Enter");
      await page.locator("#__tabretake_capture_hud").evaluate((host) => {
        host.shadowRoot.getElementById("save").click();
      });
    },
  });

  assert.equal(inspectConfig(result.story, { kind: "story" }).ok, true);
  assert.deepEqual(result.story.steps.map((s) => s.action), ["dblclick", "type", "press"]);
  assert.equal(result.story.steps[0].selector, "#item-label");

  savedValues.length = 0;
  const storyPath = path.join(dir, "dbl.json");
  await writeFile(storyPath, JSON.stringify(result.story, null, 2));
  await executeRecord({ config: storyPath, headless: true }, { command: "preview" });
  assert.deepEqual(savedValues, ["Final release note"]);
});

test("capture replays off-center canvas strokes and explicit HTML drops", { timeout: 45000 }, async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "tabretake-capture-drag-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const results = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url, "http://localhost");
    if (url.pathname === "/result") {
      results.push(JSON.parse(url.searchParams.get("value")));
      res.writeHead(204).end();
      return;
    }
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.end(`<!doctype html>
      <canvas id="board" width="240" height="160" style="border:2px solid;display:block"></canvas>
      <div role="button" id="tile" draggable="true" style="width:90px;padding:8px">Place tile</div>
      <div id="slot" style="width:200px;height:100px;background:#eee">Target</div>
      <script>
        const board = document.getElementById("board");
        const saveResult = (value) => fetch("/result?value=" + encodeURIComponent(JSON.stringify(value)));
        const positions = [];
        board.addEventListener("pointerdown", (event) => positions.push([event.offsetX, event.offsetY]));
        board.addEventListener("pointermove", (event) => {
          if (event.buttons === 1) positions.push([event.offsetX, event.offsetY]);
        });
        board.addEventListener("pointerup", () => saveResult(positions));
        const tile = document.getElementById("tile");
        const slot = document.getElementById("slot");
        tile.addEventListener("dragstart", (event) => event.dataTransfer.setData("text/plain", "tile"));
        slot.addEventListener("dragover", (event) => event.preventDefault());
        slot.addEventListener("drop", (event) => {
          event.preventDefault();
          saveResult(event.dataTransfer.getData("text/plain"));
        });
      </script>`);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}/`;
  const { story } = await runCaptureSession({
    url,
    headless: true,
    onReady: async ({ page }) => {
      const box = await page.locator("#board").boundingBox();
      await page.mouse.move(box.x + 42, box.y + 62);
      await page.mouse.down();
      await page.mouse.move(box.x + 73, box.y + 92);
      await page.mouse.move(box.x + 122, box.y + 32);
      const stroke = page.waitForResponse((response) => response.url().includes("/result"));
      await page.mouse.up();
      await stroke;
      const drop = page.waitForResponse((response) => response.url().includes("/result"));
      const source = await page.locator("#tile").boundingBox();
      const dest = await page.locator("#slot").boundingBox();
      await page.mouse.move(source.x + 30, source.y + 14);
      await page.mouse.down();
      await page.mouse.move(dest.x + 60, dest.y + 51, { steps: 24 });
      await page.mouse.up();
      await drop;
      await page.locator("#__tabretake_capture_hud").getByRole("button", { name: "Save & Finish" }).click();
    },
  });
  assert.deepEqual(story.steps.map(({ action }) => action), ["drag", "drag"]);
  assert.deepEqual(story.steps[0].from, { x: 40, y: 60 });
  assert.ok(story.steps[0].waypoints.some(({ x, y }) => x === 31 && y === 30));
  assert.equal(story.steps[1].name, "Place tile");
  const storyPath = path.join(dir, "drag.json");
  await writeFile(storyPath, JSON.stringify(story));
  await executeRecord({ config: storyPath, headless: true }, { command: "preview" });
  assert.equal(results.length, 4);
  assert.deepEqual(results[2][0], [40, 60]);
  assert.ok(results[2].some(([x, y]) => x === 71 && y === 90));
  assert.ok(results[2].some(([x, y]) => x === 120 && y === 30));
  assert.equal(results[3], "tile");
});

test("Shift+Enter on a focused native button activates it only once per take", { timeout: 45000 }, async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "tabretake-button-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const clicks = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url, "http://localhost");
    if (url.pathname === "/publish") {
      clicks.push(url.searchParams.get("detail"));
      return res.writeHead(204).end();
    }
    res.setHeader("Content-Type", "text/html");
    res.end('<button autofocus onclick="fetch(\'/publish?detail=\' + event.detail)">Publish</button>');
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const { story } = await runCaptureSession({
    url: `http://127.0.0.1:${server.address().port}/`, headless: true,
    onReady: async ({ page }) => {
      await page.getByRole("button", { name: "Publish" }).focus();
      const submitted = page.waitForResponse(response => new URL(response.url()).pathname === "/publish");
      await page.keyboard.press("Shift+Enter");
      await submitted;
      await page.locator("#__tabretake_capture_hud #save").click();
    },
  });
  assert.deepEqual(story.steps.map(step => step.key || step.action), ["Shift+Enter"]);
  const config = path.join(dir, "story.json");
  await writeFile(config, JSON.stringify(story));
  await executeRecord({ config, headless: true }, { command: "preview" });
  assert.deepEqual(clicks, ["0", "0"]);
});

test("capture replays a multiline note and preserves the editor's commit shortcuts", { timeout: 45000 }, async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "tabretake-note-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const submitted = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url, "http://localhost");
    if (url.pathname === "/notes") {
      submitted.push(JSON.parse(url.searchParams.get("values")));
      return res.writeHead(204).end();
    }
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.end(`<textarea id="first" hidden></textarea><textarea id="second" hidden></textarea>
      <script>
        window.addEventListener("keydown", event => {
          if (event.key === "F2") { first.hidden = false; first.focus(); }
          if (event.key !== "Enter") return;
          if (event.ctrlKey && event.target === first) {
            event.preventDefault(); second.hidden = false; second.focus();
          } else if (event.shiftKey && event.target === second) {
            event.preventDefault();
            fetch("/notes?values=" + encodeURIComponent(JSON.stringify([first.value, second.value])));
          }
        });
      </script>`);
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const { story } = await runCaptureSession({
    url: `http://127.0.0.1:${server.address().port}/`, headless: true,
    onReady: async ({ page }) => {
      await page.keyboard.press("F2");
      await page.keyboard.type("Review");
      await page.keyboard.press("Enter");
      await page.keyboard.insertText("检查字幕");
      await page.keyboard.press("Shift+Enter");
      await page.keyboard.type("Confirm");
      await page.keyboard.press("Control+Enter");
      await page.keyboard.type("Ship");
      const saved = page.waitForResponse(response => new URL(response.url()).pathname === "/notes");
      await page.keyboard.press("Shift+Enter");
      await saved;
      await page.locator("#__tabretake_capture_hud #save").click();
    },
  });
  const note = "Review\n检查字幕\nConfirm";
  assert.deepEqual(story.steps.map(s => s.key || s.value), ["F2", note, "Control+Enter", "Ship", "Shift+Enter"]);
  const config = path.join(dir, "story.json");
  await writeFile(config, JSON.stringify(story));
  await executeRecord({ config, headless: true }, { command: "preview" });
  assert.deepEqual(submitted, [[note, "Ship"], [note, "Ship"]]);
});

test("capture replays the exact single and double-click points on a bordered canvas", { timeout: 45000 }, async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "tabretake-canvas-click-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const clicks = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url, "http://localhost");
    if (url.pathname === "/point") {
      clicks.push(JSON.parse(url.searchParams.get("points")));
      return res.writeHead(204).end();
    }
    res.setHeader("Content-Type", "text/html");
    res.end(`<button><canvas id="canvas" style="border:5px solid"></canvas></button>
      <script>
        const points = [];
        for (const type of ["click", "dblclick"]) {
          canvas.addEventListener(type, e => {
            points.push([type, e.offsetX, e.offsetY].join(","));
            if (type === "dblclick") fetch("/point?points=" + encodeURIComponent(JSON.stringify(points)));
          });
        }
      </script>`);
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const { story } = await runCaptureSession({
    url: `http://127.0.0.1:${server.address().port}/`, headless: true,
    onReady: async ({ page }) => {
      const canvas = page.locator("#canvas");
      await canvas.click({ position: { x: 12, y: 20 } });
      const received = page.waitForResponse(response => new URL(response.url()).pathname === "/point");
      await canvas.dblclick({ position: { x: 90, y: 70 } });
      await received;
      await page.locator("#__tabretake_capture_hud").getByRole("button", { name: "Save & Finish" }).click();
    },
  });
  assert.deepEqual(story.steps.map(({ action, selector, position }) => [action, selector, position]), [
    ["click", "#canvas", { x: 12, y: 20 }],
    ["dblclick", "#canvas", { x: 90, y: 70 }],
  ]);
  const expected = ["click,12,20", "click,90,70", "click,90,70", "dblclick,90,70"];
  assert.deepEqual(clicks, [expected]);
  clicks.length = 0;
  const config = path.join(dir, "story.json");
  await writeFile(config, JSON.stringify(story));
  await executeRecord({ config, headless: true }, { command: "preview" });
  assert.deepEqual(clicks, [expected]);
});

test("capture replays editor-managed input and a button with a regenerated ID", { timeout: 45000 }, async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "tabretake-capture-editor-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const submitted = [];
  let pageLoads = 0;
  const server = createServer((req, res) => {
    const url = new URL(req.url, "http://localhost");
    if (url.pathname === "/save") {
      submitted.push(url.searchParams.get("value"));
      res.writeHead(204).end();
      return;
    }
    if (url.pathname !== "/") {
      res.writeHead(404).end();
      return;
    }
    const buttonId = `save-${++pageLoads}`;
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.end(`<!doctype html>
      <section id="editor-pane"><div class="editor">
        <div class="editor-value" role="textbox" contenteditable="true" style="min-height:32px"></div>
      </div></section>
      <section id="output-pane"><div class="editor"><div class="editor-value" role="textbox"></div></div></section>
      <button id="${buttonId}" aria-label="Save memo">Save</button>
      <script>
        const editor = document.querySelector("#editor-pane .editor-value");
        editor.addEventListener("focus", () => editor.parentElement.classList.add("focused"));
        editor.addEventListener("beforeinput", (event) => {
          if (event.inputType !== "insertText" || event.data === null) return;
          event.preventDefault();
          editor.textContent += event.data;
        });
        document.getElementById("${buttonId}").addEventListener("click", () => {
          fetch("/save?value=" + encodeURIComponent(editor.textContent));
        });
      </script>`);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}/`;

  const { story } = await runCaptureSession({
    url,
    headless: true,
    onReady: async ({ page }) => {
      const editor = page.locator("#editor-pane").getByRole("textbox");
      await editor.click();
      await editor.pressSequentially("Release memo");
      const saved = page.waitForResponse((response) => new URL(response.url()).pathname === "/save");
      await page.getByRole("button", { name: "Save memo" }).click();
      await saved;
      await page.locator("#__tabretake_capture_hud").getByRole("button", { name: "Save & Finish" }).click();
    },
  });

  assert.deepEqual(story.steps.map(({ action }) => action), ["type", "click"]);
  assert.equal(story.steps[0].value, "Release memo");
  assert.equal(story.steps[0].caption, undefined);
  assert.equal(story.steps[0].selector, "#editor-pane div.editor-value");
  assert.equal(story.steps[1].role, "button");
  assert.equal(story.steps[1].name, "Save memo");
  const storyPath = path.join(dir, "memo.json");
  await writeFile(storyPath, JSON.stringify(story));
  await executeRecord({ config: storyPath, headless: true }, { command: "preview" });
  assert.equal(pageLoads, 2);
  assert.deepEqual(submitted, ["Release memo", "Release memo"]);
});

test("captures text in an iframe rewritten by the app and removed on save", { timeout: 45000 }, async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "tabretake-capture-rewritten-frame-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const saved = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url, "http://localhost");
    if (url.pathname === "/save") {
      saved.push({ body: url.searchParams.get("body"), cursor: url.searchParams.get("cursor") });
      res.writeHead(204).end();
      return;
    }
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.end(`<!doctype html><button id="open">Create editor</button><button id="save">Save draft</button>
      <script>
        let frame;
        document.getElementById("open").addEventListener("click", () => {
          frame = document.createElement("iframe");
          frame.id = "notes";
          document.body.append(frame);
          const editorDoc = frame.contentDocument;
          editorDoc.open();
          editorDoc.write('<!doctype html><textarea id="note"></textarea>');
          editorDoc.close();
        });
        document.getElementById("save").addEventListener("click", () => {
          const doc = frame.contentDocument;
          const result = new URLSearchParams({ body: doc.getElementById("note").value,
            cursor: Boolean(doc.getElementById("__tabretake_cursor")) });
          fetch("/save?" + result);
          frame.remove();
        });
      </script>`);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}/`;
  const { story } = await runCaptureSession({
    url,
    headless: true,
    onReady: async ({ page }) => {
      await page.getByRole("button", { name: "Create editor" }).click();
      await page.frameLocator("#notes").locator("#note").fill("Keep the draft body");
      const response = page.waitForResponse((item) => new URL(item.url()).pathname === "/save");
      await page.getByRole("button", { name: "Save draft" }).click();
      await response;
      await page.locator("#__tabretake_capture_hud").getByRole("button", { name: "Save & Finish" }).click();
    },
  });
  assert.deepEqual(story.steps.map(({ action }) => action), ["click", "type", "click"]);
  assert.equal(story.steps[1].frame, "#notes");
  assert.equal(story.steps[1].value, "Keep the draft body");
  const storyPath = path.join(dir, "draft.json");
  await writeFile(storyPath, JSON.stringify(story));
  await executeRecord({ config: storyPath, headless: true }, { command: "preview" });
  assert.deepEqual(saved, [
    { body: "Keep the draft body", cursor: "false" },
    { body: "Keep the draft body", cursor: "true" },
  ]);
});

test("runCaptureSession captures nested iframe interactions without duplicating HUD and replays them", { timeout: 45000 }, async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "tabretake-capture-frame-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const submitted = [];
  let generation = 0;
  const server = createServer((req, res) => {
    const reqUrl = new URL(req.url, "http://localhost");
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    if (reqUrl.pathname === "/save") {
      submitted.push(reqUrl.searchParams.get("task"));
      res.writeHead(204).end();
      return;
    }
    if (reqUrl.pathname === "/inner") {
      const fieldId = `task-input-${++generation}`;
      res.end(`<!doctype html>
        <input id="${fieldId}" placeholder="Embedded task">
        <button id="add-btn" type="button">Add task</button>
        <div id="status"></div>
        <script>
          document.getElementById("add-btn").addEventListener("click", () => {
            const val = document.getElementById("${fieldId}").value;
            document.getElementById("status").textContent = "Saved: " + val;
            fetch("/save?task=" + encodeURIComponent(val));
          });
        </script>`);
      return;
    }
    res.end(`<!doctype html>
      <title>Iframe Host</title>
      <iframe id="embed" src="/inner" style="width:640px;height:360px;border:0"></iframe>`);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}/`;

  let childHudCount = -1;
  let hostHudText = "";
  const result = await runCaptureSession({
    url,
    headless: true,
    onReady: async ({ page }) => {
      const frame = page.frameLocator("#embed");
      childHudCount = await frame.locator("#__tabretake_capture_hud").count();
      await frame.getByPlaceholder("Embedded task").click();
      await frame.getByPlaceholder("Embedded task").type("Inside frame");
      await frame.locator("#add-btn").click();
      await page.waitForTimeout(80);
      hostHudText = await page.locator("#__tabretake_capture_hud").evaluate((host) => {
        return host.shadowRoot.getElementById("count").textContent;
      });
      await page.locator("#__tabretake_capture_hud").evaluate((host) => {
        host.shadowRoot.getElementById("save").click();
      });
    },
  });

  assert.equal(childHudCount, 0, "HUD must not mount inside child iframes");
  assert.match(hostHudText, /2 steps/);
  assert.equal(inspectConfig(result.story, { kind: "story" }).ok, true);
  assert.deepEqual(result.story.steps.map((s) => s.action), ["type", "click"]);
  assert.equal(result.story.steps[0].selector, 'input[placeholder="Embedded task"]');
  assert.equal(result.story.steps[0].frame, "#embed");
  assert.equal(result.story.steps[1].frame, "#embed");

  submitted.length = 0;
  const storyPath = path.join(dir, "iframe.json");
  await writeFile(storyPath, JSON.stringify(result.story, null, 2));
  await executeRecord({ config: storyPath, headless: true }, { command: "preview" });
  assert.deepEqual(submitted, ["Inside frame"]);
});

test("capture writes a portable frame selector for cross-origin iframes", { timeout: 45000 }, async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "tabretake-capture-xorigin-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const clicks = [];
  const innerServer = createServer((req, res) => {
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    if (req.url === "/increment") {
      clicks.push(1);
      res.writeHead(204).end();
      return;
    }
    res.end(`<!doctype html>
      <button id="go" type="button">Embedded action</button>
      <script>document.getElementById("go").addEventListener("click", () => fetch("/increment"));</script>`);
  });
  await new Promise((resolve) => innerServer.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => innerServer.close(resolve)));
  const innerUrl = `http://127.0.0.1:${innerServer.address().port}/`;

  const hostServer = createServer((req, res) => {
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.end(`<!doctype html>
      <title>Cross-origin host</title>
      <iframe src="${innerUrl}inner" style="width:520px;height:220px;border:0"></iframe>`);
  });
  await new Promise((resolve) => hostServer.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => hostServer.close(resolve)));

  const result = await runCaptureSession({
    url: `http://127.0.0.1:${hostServer.address().port}/`,
    headless: true,
    onReady: async ({ page }) => {
      await page.frameLocator("iframe").locator("#go").click();
      await page.waitForTimeout(120);
      await page.locator("#__tabretake_capture_hud").evaluate((host) => {
        host.shadowRoot.getElementById("save").click();
      });
    },
  });

  assert.deepEqual(result.story.steps.map((step) => step.action), ["click"]);
  const frameSelector = result.story.steps[0].frame;
  assert.equal(frameSelector, 'iframe[src*="/inner"]', "an absolute src is matched by path, not by origin");
  assert.doesNotMatch(frameSelector, /127\.0\.0\.1|localhost/, "the origin must not leak into the selector");

  const storyPath = path.join(dir, "xorigin.json");
  await writeFile(storyPath, JSON.stringify(result.story, null, 2));
  await executeRecord({ config: storyPath, headless: true }, { command: "preview" });
  assert.equal(clicks.length, 2, "the captured frame selector must replay inside the iframe");
});

test("capture omits within:null for unique controls in unlabeled li/article while keeping ambiguity and table guards", { timeout: 60000 }, async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "tabretake-capture-item1-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let reversed = false;
  const submitted = [];
  const server = createServer((req, res) => {
    const reqUrl = new URL(req.url, "http://localhost");
    if (reqUrl.pathname === "/submit") {
      submitted.push(Object.fromEntries(reqUrl.searchParams.entries()));
      return res.writeHead(204).end();
    }
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    const menuItems = [
      '<li><button type="button" onclick="window.lastAction=\'export\'">Export</button></li>',
      '<li><button type="button" onclick="window.lastAction=\'settings\'">Settings</button></li>',
      '<li><input name="work_email" placeholder="Work email"></li>',
      '<li><input id="workspace-slug" aria-label="Workspace slug"></li>',
    ];
    const articles = [
      `<article>
        <input name="headline" placeholder="Headline">
        <textarea aria-label="Summary"></textarea>
        <select name="visibility" size="2"><option value="draft" selected>Draft</option><option value="public">Public</option></select>
        <button type="button" onclick="fetch('/submit?' + new URLSearchParams({
          action: window.lastAction || '',
          email: document.querySelector('[name=work_email]').value,
          slug: document.getElementById('workspace-slug').value,
          headline: document.querySelector('[name=headline]').value,
          summary: document.querySelector('textarea').value,
          visibility: document.querySelector('select[name=visibility]').value
        }))">Publish</button>
      </article>`,
      '<article><button type="button" onclick="window.lastAction=\'archive\'">Archive</button></article>',
    ];
    if (reversed) {
      menuItems.reverse();
      articles.reverse();
    }
    res.end(`<!doctype html>
      <ul id="toolbar">${menuItems.join("")}</ul>
      <section id="cards">${articles.join("")}</section>
      <ul id="ambiguous-list">
        <li id="row-0"><button type="button" data-testid="open-0" class="primary">Open</button><input id="note-0" data-testid="field-0" name="items[0].note" placeholder="Note"></li>
        <li id="row-1"><button type="button" data-testid="open-1">Open</button><input id="note-1" data-testid="field-1" name="items[1].note" placeholder="Note"></li>
        <li><input type="email" class="only-email"></li>
        <li><input type="text"></li>
      </ul>
      <table id="grid">
        <tr><td>1</td><td><button type="button">Row Action</button></td><td><input name="row_qty"></td></tr>
        <tr><td>2</td><td><ul><li><button type="button">Nested Table Action</button></li></ul></td><td></td></tr>
      </table>`);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}/`;

  // 1. Unique named buttons and unique stable fields in unlabeled li/article replay safely even after reordering.
  const { story } = await runCaptureSession({
    url,
    headless: true,
    onReady: async ({ page }) => {
      await page.getByRole("button", { name: "Export" }).click();
      await page.locator('input[name="work_email"]').fill("demo@example.test");
      await page.locator("#workspace-slug").fill("tabretake");
      await page.locator('input[name="headline"]').fill("Release 0.7.3");
      await page.locator('textarea[aria-label="Summary"]').fill("Stable locators");
      await page.locator('select[name="visibility"]').press("ArrowDown");
      const done = page.waitForResponse((response) => new URL(response.url()).pathname === "/submit");
      await page.getByRole("button", { name: "Publish" }).click();
      await done;
      await page.locator("#__tabretake_capture_hud #save").click();
    },
  });

  assert.equal(inspectConfig(story, { kind: "story" }).ok, true);
  assert.equal(story.steps.every((step) => !("within" in step)), true, "unique controls in unlabeled li/article must not emit within:null");
  assert.equal(story.steps.every((step) => step.strictTarget === true), true, "auto-exempted unique controls and fields in unlabeled li/article must serialize strictTarget:true");
  assert.deepEqual(story.steps.map((step) => step.action), ["click", "type", "type", "type", "type", "select", "click"]);

  const storyPath = path.join(dir, "unique-li-article.json");
  await writeFile(storyPath, JSON.stringify({ ...story, initialWait: 0, tail: 50 }, null, 2));
  reversed = true;
  submitted.length = 0;
  await executeRecord({ config: storyPath, headless: true, out: dir }, { command: "preview" });
  assert.deepEqual(submitted, [{
    action: "export",
    email: "demo@example.test",
    slug: "tabretake",
    headline: "Release 0.7.3",
    summary: "Stable locators",
    visibility: "public",
  }]);

  // 2. Ambiguous/indexed list controls, loose-only fields, and table rows MUST keep within:null and fail closed.
  reversed = false;
  const guarded = await runCaptureSession({
    url,
    headless: true,
    onReady: async ({ page }) => {
      await page.locator('[data-testid="open-0"]').click();
      await page.locator('[data-testid="field-0"]').fill("ambiguous");
      await page.locator("input.only-email").fill("loose@example.test");
      await page.getByRole("button", { name: "Row Action" }).click();
      await page.locator('input[name="row_qty"]').fill("5");
      await page.getByRole("button", { name: "Nested Table Action" }).click();
      await page.locator("#__tabretake_capture_hud #save").click();
    },
  });
  assert.equal(guarded.story.steps.length, 6);
  for (const [index, step] of guarded.story.steps.entries()) {
    assert.equal(step.within, null, `guarded step ${index + 1} (${step.selector || step.name}) must keep within:null`);
    assert.equal("strictTarget" in step, false, `guarded step ${index + 1} must not set strictTarget`);
    const singlePath = path.join(dir, `guarded-${index}.json`);
    await writeFile(singlePath, JSON.stringify({ ...guarded.story, initialWait: 0, tail: 20, steps: [step] }));
    await assert.rejects(
      executeRecord({ config: singlePath, headless: true, out: dir }, { command: "preview" }),
      { code: "TARGET_AMBIGUOUS" },
    );
  }
});

test("capture serializes async iframe resolution across steps, undo, finish, and skips unresolved frames", { timeout: 60000 }, async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "tabretake-capture-item2-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const hits = [];
  const server = createServer((req, res) => {
    const reqUrl = new URL(req.url, "http://localhost");
    if (reqUrl.pathname === "/hit") {
      hits.push(reqUrl.searchParams.get("where"));
      return res.writeHead(204).end();
    }
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    if (reqUrl.pathname === "/frame") {
      return res.end(`<!doctype html>
        <button id="act" type="button" onclick="fetch('/hit?where=frame-act')">Action</button>
        <button id="self-close" type="button" onclick="fetch('/hit?where=frame-close'); window.frameElement?.remove();">Self Close</button>`);
    }
    res.end(`<!doctype html>
      <iframe id="child" src="/frame" style="width:280px;height:140px"></iframe>
      <button id="act" type="button" onclick="fetch('/hit?where=main-act')">Action</button>
      <button id="host-first" type="button" onclick="fetch('/hit?where=host-first')">Host First</button>
      <button id="host-next" type="button" onclick="fetch('/hit?where=host-next')">Host Next</button>
      <button id="self-close" type="button" onclick="fetch('/hit?where=main-self-close')">Self Close</button>`);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}/`;

  // 1. Controllable delay: cross-frame order (iframe -> main) must not invert, and immediate finish must wait for in-flight frame resolution.
  const ordered = await runCaptureSession({
    url,
    headless: true,
    onReady: async ({ page }) => {
      const child = page.frames().find((frame) => frame !== page.mainFrame());
      const orig = child.frameElement.bind(child);
      let release;
      const gate = new Promise((resolve) => { release = resolve; });
      child.frameElement = async () => {
        await gate;
        return orig();
      };
      await page.frameLocator("#child").locator("#act").click();
      await page.locator("#host-next").click();
      const saveClick = page.locator("#__tabretake_capture_hud #save").click();
      setTimeout(release, 120);
      await saveClick;
    },
  });
  assert.deepEqual(
    ordered.story.steps.map((step) => [step.frame || "main", step.name]),
    [["#child", "Action"], ["main", "Host Next"]],
  );
  const orderedPath = path.join(dir, "ordered.json");
  await writeFile(orderedPath, JSON.stringify({ ...ordered.story, initialWait: 0, tail: 50 }, null, 2));
  hits.length = 0;
  await executeRecord({ config: orderedPath, headless: true, out: dir }, { command: "preview" });
  assert.deepEqual(hits, ["frame-act", "host-next"]);

  // 2. Controllable delay: undo right after an in-flight iframe step must pop the iframe step, not the earlier main step.
  const undone = await runCaptureSession({
    url,
    headless: true,
    onReady: async ({ page }) => {
      const child = page.frames().find((frame) => frame !== page.mainFrame());
      const orig = child.frameElement.bind(child);
      let release;
      const gate = new Promise((resolve) => { release = resolve; });
      child.frameElement = async () => {
        await gate;
        return orig();
      };
      await page.locator("#host-first").click();
      await page.frameLocator("#child").locator("#act").click();
      await page.locator("#__tabretake_capture_hud #undo").click();
      const saveClick = page.locator("#__tabretake_capture_hud #save").click();
      setTimeout(release, 120);
      await saveClick;
    },
  });
  assert.deepEqual(
    undone.story.steps.map((step) => [step.frame || "main", step.name]),
    [["main", "Host First"]],
  );

  // 3. Controllable delay: immediate finish after a single delayed iframe step must wait and keep the step.
  const immediateFinish = await runCaptureSession({
    url,
    headless: true,
    onReady: async ({ page }) => {
      const child = page.frames().find((frame) => frame !== page.mainFrame());
      const orig = child.frameElement.bind(child);
      child.frameElement = async () => {
        await new Promise((resolve) => setTimeout(resolve, 140));
        return orig();
      };
      await page.frameLocator("#child").locator("#act").click();
      await page.locator("#__tabretake_capture_hud #save").click();
    },
  });
  assert.deepEqual(
    immediateFinish.story.steps.map((step) => [step.action, step.frame, step.name]),
    [["click", "#child", "Action"]],
  );

  // 4. Real page immediate operations (no artificial delay, no waitForTimeout) preserve order and replay cleanly.
  const realImmediate = await runCaptureSession({
    url,
    headless: true,
    onReady: async ({ page }) => {
      await page.frameLocator("#child").locator("#act").click();
      await page.locator("#host-next").click();
      await page.locator("#__tabretake_capture_hud #save").click();
    },
  });
  assert.deepEqual(
    realImmediate.story.steps.map((step) => [step.frame || "main", step.name]),
    [["#child", "Action"], ["main", "Host Next"]],
  );
  const realPath = path.join(dir, "real-immediate.json");
  await writeFile(realPath, JSON.stringify({ ...realImmediate.story, initialWait: 0, tail: 50 }, null, 2));
  hits.length = 0;
  await executeRecord({ config: realPath, headless: true, out: dir }, { command: "preview" });
  assert.deepEqual(hits, ["frame-act", "host-next"]);

  // 5. Unresolved iframe must warn and skip instead of writing a frame-less step that clicks the main page.
  const warnings = [];
  let hudNote = "";
  const unresolved = await runCaptureSession({
    url,
    headless: true,
    reporter: { log() {}, warn(msg) { warnings.push(msg); } },
    onReady: async ({ page }) => {
      const child = page.frames().find((frame) => frame !== page.mainFrame());
      child.frameElement = async () => null;
      await page.frameLocator("#child").locator("#act").click();
      await page.locator("#host-next").click();
      hudNote = await page.locator("#__tabretake_capture_hud").evaluate((host) => host.shadowRoot.getElementById("note").textContent);
      await page.locator("#__tabretake_capture_hud #save").click();
    },
  });
  assert.ok(warnings.some((msg) => /iframe|frame/i.test(msg)), "unresolved iframe must emit a warning");
  assert.match(hudNote, /iframe|frame/i);
  assert.deepEqual(
    unresolved.story.steps.map((step) => [step.frame || "main", step.name]),
    [["main", "Host Next"]],
    "unresolved iframe interaction must not produce a frame-less step targeting the main page",
  );
  const unresolvedPath = path.join(dir, "unresolved.json");
  await writeFile(unresolvedPath, JSON.stringify({ ...unresolved.story, initialWait: 0, tail: 50 }, null, 2));
  hits.length = 0;
  await executeRecord({ config: unresolvedPath, headless: true, out: dir }, { command: "preview" });
  assert.deepEqual(hits, ["host-next"]);
});

test("capture replays range via pointer/keyboard, ignores canceled pickers, and blocks empty replay after unsupported input/file changes", { timeout: 90000 }, async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "tabretake-capture-item3-"));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const states = [];
  const server = createServer((req, res) => {
    const reqUrl = new URL(req.url, "http://localhost");
    if (reqUrl.pathname === "/state") {
      states.push(Object.fromEntries(reqUrl.searchParams.entries()));
      return res.writeHead(204).end();
    }
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.end(`<!doctype html>
      <input id="title" name="title" placeholder="Title">
      <input id="vol" type="range" min="0" max="100" step="1" value="20" style="width:200px;border:2px solid #999;padding:4px">
      <input id="gain" type="range" min="0" max="100" step="1" value="10" style="width:200px">
      <input id="tint" type="color" value="#112233">
      <input id="day" type="date">
      <input id="clock" type="time">
      <input id="when" type="datetime-local">
      <input id="month" type="month">
      <input id="week" type="week">
      <label for="doc">Attach file</label>
      <input id="doc" type="file">
      <button id="submit" type="button">Apply</button>
      <script>
        submit.onclick = () => fetch('/state?' + new URLSearchParams({
          title: title.value,
          vol: vol.value,
          gain: gain.value,
          tint: tint.value,
          day: day.value,
          clock: clock.value,
          when: when.value,
          month: month.value,
          week: week.value,
          doc: doc.value,
        }));
      </script>`);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));
  const url = `http://127.0.0.1:${server.address().port}/`;
  const secretFileName = "private-invoice-9981.txt";
  const sampleFile = path.join(dir, secretFileName);
  await writeFile(sampleFile, "demo-only");

  // 1. Happy path: range click+keyboard+drag replays cleanly, and canceling date/file selection does NOT insert a guard step.
  const cancelWarnings = [];
  const { story: rangeStory } = await runCaptureSession({
    url,
    headless: true,
    reporter: { log() {}, warn(msg) { cancelWarnings.push(msg); } },
    onReady: async ({ page }) => {
      await page.locator("#title").fill("Audio Mix");

      // Range 1: click on track + keyboard ArrowRight x 2
      const volBox = await page.locator("#vol").boundingBox();
      await page.mouse.click(volBox.x + volBox.width * 0.65, volBox.y + volBox.height / 2);
      await page.keyboard.press("ArrowRight");
      await page.keyboard.press("ArrowRight");

      // Range 2: drag thumb horizontally
      const gainBox = await page.locator("#gain").boundingBox();
      await page.mouse.move(gainBox.x + gainBox.width * 0.12, gainBox.y + gainBox.height / 2);
      await page.mouse.down();
      await page.mouse.move(gainBox.x + gainBox.width * 0.8, gainBox.y + gainBox.height / 2, { steps: 10 });
      await page.mouse.up();

      // Open/cancel unsupported pickers and file chooser without changing values
      await page.locator("#day").click();
      await page.locator("#tint").fill("#112233");
      const chooserPromise = page.waitForEvent("filechooser");
      await page.locator('label[for="doc"]').click();
      const chooser = await chooserPromise;
      await chooser.setFiles([]);

      // Undo after changing an unsupported input must remove the guard step cleanly
      await page.locator("#day").fill("2026-11-15");
      await page.locator("#__tabretake_capture_hud #undo").click();
      await page.locator("#day").fill("");
      await page.locator("#__tabretake_capture_hud #undo").click();

      const submitted = page.waitForResponse((response) => new URL(response.url()).pathname === "/state");
      await page.locator("#submit").click();
      await submitted;
      await page.locator("#__tabretake_capture_hud #save").click();
    },
  });

  assert.equal(inspectConfig(rangeStory, { kind: "story" }).ok, true);
  assert.deepEqual(
    rangeStory.steps.map((step) => step.action),
    ["type", "click", "press", "press", "drag", "click"],
    "canceling date/color/file selection must not add guard or broken click steps",
  );
  assert.equal(cancelWarnings.length, 1, "canceled pickers must not emit incomplete-capture warnings; only the undone date change warns once");
  assert.match(cancelWarnings[0], /date/i);
  assert.ok(rangeStory.steps[1].position, "range track click must capture position");
  assert.equal(rangeStory.steps[2].key, "ArrowRight");
  assert.equal(rangeStory.steps[3].key, "ArrowRight");
  assert.equal(rangeStory.steps[4].selector, "#gain");
  assert.ok(rangeStory.steps[4].from && rangeStory.steps[4].dx > 0, "range drag must capture from and dx");

  const capturedState = states[0];
  assert.ok(Number(capturedState.vol) > 50, `expected captured vol > 50, got ${capturedState.vol}`);
  assert.ok(Number(capturedState.gain) > 50, `expected captured gain > 50, got ${capturedState.gain}`);

  const rangePath = path.join(dir, "range-only.json");
  await writeFile(rangePath, JSON.stringify({ ...rangeStory, initialWait: 0, tail: 50 }, null, 2));
  states.length = 0;
  await executeRecord({ config: rangePath, headless: true, out: path.join(dir, "out-range") }, { command: "preview" });
  assert.equal(states.length, 1);
  assert.equal(states[0].title, capturedState.title);
  assert.equal(states[0].vol, capturedState.vol, "replayed range click+keyboard must reach the exact captured value");
  assert.equal(states[0].gain, capturedState.gain, "replayed range drag must reach the exact captured value");
  assert.equal(states[0].tint, "#112233");
  assert.equal(states[0].day, "");
  assert.equal(states[0].clock, "");
  assert.equal(states[0].doc, "");

  // 2. Actual value changes on unsupported native inputs & file upload emit valid blocking placeholders before submit without leaking values/filenames.
  const warnings = [];
  const hudNotes = [];
  const { story } = await runCaptureSession({
    url,
    headless: true,
    reporter: { log() {}, warn(msg) { warnings.push(msg); } },
    onReady: async ({ page }) => {
      const readNote = () => page.locator("#__tabretake_capture_hud").evaluate((host) => host.shadowRoot.getElementById("note").textContent);
      await page.locator("#tint").fill("#33aa55");
      hudNotes.push(await readNote());
      await page.locator("#day").fill("2026-12-20");
      hudNotes.push(await readNote());
      await page.locator("#clock").fill("14:30");
      hudNotes.push(await readNote());
      await page.locator("#when").fill("2026-12-20T14:30");
      await page.locator("#month").fill("2026-12");
      await page.locator("#week").fill("2026-W51");
      await page.locator("#doc").setInputFiles(sampleFile);
      hudNotes.push(await readNote());

      const submitted = page.waitForResponse((response) => new URL(response.url()).pathname === "/state");
      await page.locator("#submit").click();
      await submitted;
      await page.locator("#__tabretake_capture_hud #save").click();
    },
  });

  assert.equal(inspectConfig(story, { kind: "story" }).ok, true, "draft story with manual placeholders must remain schema-valid");
  const serialized = JSON.stringify(story);
  for (const leaked of [secretFileName, "fakepath", "#33aa55", "2026-12-20", "14:30", "2026-12", "2026-W51"]) {
    assert.equal(serialized.includes(leaked), false, `captured story must never leak ${leaked}`);
  }
  assert.equal(story.steps.some((step) => step.action === "upload"), false, "capture must not auto-generate upload steps");
  assert.equal(story.steps.some((step) => step.action === "type" && ["#tint", "#day", "#clock", "#when", "#month", "#week", "#doc"].includes(step.selector)), false,
    "unsupported native inputs and file inputs must never be recorded as type steps");
  assert.deepEqual(
    story.steps.map((step) => [step.action, step.selector || step.name, "within" in step ? step.within : "none"]),
    [
      ["focus", "#tint", null],
      ["focus", "#day", null],
      ["focus", "#clock", null],
      ["focus", "#when", null],
      ["focus", "#month", null],
      ["focus", "#week", null],
      ["focus", "#doc", null],
      ["click", "Apply", "none"],
    ],
  );
  for (const guard of story.steps.slice(0, 7)) {
    assert.match(guard.matchText, /^Manual step required:/);
    assert.match(guard.caption, /^Manual step required:/);
  }
  assert.match(story.steps[6].matchText, /upload step.*--allow-upload/i);
  assert.ok(warnings.some((msg) => /color/i.test(msg)), "color input must emit a warning");
  assert.ok(warnings.some((msg) => /date/i.test(msg)), "date input must emit a warning");
  assert.ok(warnings.some((msg) => /time/i.test(msg)), "time input must emit a warning");
  assert.ok(warnings.some((msg) => /upload|--allow-upload/i.test(msg)), "file input must emit a manual upload hint");
  assert.ok(hudNotes.some((note) => /upload|--allow-upload/i.test(note)), "HUD must show manual upload guidance for file input");

  const draftPath = path.join(dir, "incomplete-draft.json");
  await writeFile(draftPath, JSON.stringify({ ...story, initialWait: 0, tail: 50 }, null, 2));
  states.length = 0;

  // Direct preview, record, and run must all stop at the first guard step with 0 submissions.
  for (const [label, args] of [
    ["preview", ["preview", "--headless", "--config", draftPath, "--out", path.join(dir, "out-preview"), "--json"]],
    ["record", ["record", "--config", draftPath, "--out", path.join(dir, "out-record"), "--json"]],
    ["run", ["run", "--config", draftPath, "--out", path.join(dir, "out-run"), "--no-gif", "--json"]],
  ]) {
    await assert.rejects(
      exec(process.execPath, [cli, ...args], { cwd: dir, windowsHide: true, timeout: 60000 }),
      (error) => {
        const report = JSON.parse(error.stdout);
        assert.equal(report.ok, false, `${label} must fail`);
        assert.equal(report.error.code, "TARGET_AMBIGUOUS", `${label} must stop on manual placeholder guard`);
        assert.equal(report.error.step?.index, 0);
        assert.match(report.error.diagnostics?.locator?.matchText || "", /^Manual step required:/);
        return true;
      },
    );
  }
  assert.equal(states.length, 0, "direct preview/record/run must never reach submit and send empty data");

  // capture --run must stop BEFORE replay without suggesting direct re-run.
  const runWarnings = [];
  await assert.rejects(
    runCapturedStory(
      { "media-out": path.join(dir, "out-capture-run"), "no-gif": true },
      { storyPath: draftPath, reporter: { log() {}, warn(m) { runWarnings.push(m); } } },
    ),
    (error) => {
      assert.equal(error.code, "CAPTURE_INCOMPLETE");
      assert.equal(error.stage, "capture");
      assert.equal(error.recovery, undefined, "capture --run must not attach a direct rerun recovery command");
      assert.doesNotMatch(error.hint || "", /Retry:\s*tabretake run/i);
      assert.match(error.hint || "", /Story saved:/);
      assert.match(error.hint || "", /--allow-upload/);
      return true;
    },
  );
  assert.equal(runWarnings.length, 0, "capture --run must stop before issuing replay warning");
  assert.equal(states.length, 0, "capture --run must stop before launching replay");
});

test("capture excludes script-dispatched clicks while preserving real mouse, keyboard, label, dblclick, Enter, and iframe clicks", { timeout: 90000 }, async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "tabretake-capture-trusted-"));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const hits = [];
  const server = createServer((req, res) => {
    const reqUrl = new URL(req.url, "http://localhost");
    if (reqUrl.pathname === "/hit") {
      hits.push(reqUrl.searchParams.get("k"));
      return res.writeHead(204).end();
    }
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    if (reqUrl.pathname === "/inner") {
      return res.end(`<!doctype html>
        <button id="f-proxy" type="button" onclick="document.getElementById('f-confirm').click()">Frame Quick</button>
        <button id="f-confirm" type="button" onclick="fetch('/hit?k=frame-save',{keepalive:true})">Frame Confirm</button>`);
    }
    res.end(`<!doctype html>
      <button id="proxy" type="button" onclick="document.getElementById('confirm').click()">Quick save</button>
      <button id="proxy-async" type="button" onclick="setTimeout(() => document.getElementById('confirm').click(), 20)">Async save</button>
      <button id="proxy-label" type="button" onclick="document.getElementById('confirm-label').click()">Label proxy</button>
      <label id="confirm-label" for="confirm">Confirm label</label>
      <button id="confirm" type="button" onclick="fetch('/hit?k=save',{keepalive:true})">Confirm</button>
      <label for="opt"><span>Enable option</span></label><input id="opt" type="checkbox" onchange="fetch('/hit?k=cb:'+this.checked,{keepalive:true})">
      <button id="space-btn" type="button" onclick="document.getElementById('confirm').click()">Space trigger</button>
      <div id="dbl" tabindex="0" style="padding:8px" ondblclick="fetch('/hit?k=dbl',{keepalive:true})">Double target</div>
      <form id="enter-form" onsubmit="event.preventDefault(); document.getElementById('confirm').click()">
        <input id="enter-field" name="note">
        <button id="enter-submit" type="submit">Submit form</button>
      </form>
      <iframe id="embed" src="/inner" style="width:320px;height:120px;border:0"></iframe>`);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));
  const url = `http://127.0.0.1:${server.address().port}/`;

  // 1. Single Quick save -> Confirm.click() must capture 1 step and send 1 request on formal record.
  hits.length = 0;
  const quick = await runCaptureSession({
    url,
    headless: true,
    onReady: async ({ page }) => {
      const done = page.waitForResponse((r) => new URL(r.url()).pathname === "/hit");
      await page.locator("#proxy").click();
      await done;
      await page.locator("#__tabretake_capture_hud #save").click();
    },
  });
  assert.deepEqual(hits, ["save"]);
  assert.equal(quick.story.steps.length, 1);
  assert.equal(quick.story.steps[0].action, "click");
  assert.equal(quick.story.steps[0].name, "Quick save");

  const quickPath = path.join(dir, "quick-save.json");
  await writeFile(quickPath, JSON.stringify({ ...quick.story, initialWait: 0, tail: 100 }, null, 2));
  hits.length = 0;
  await executeRecord({ config: quickPath, headless: true, out: path.join(dir, "out-quick") }, { command: "record" });
  assert.deepEqual(hits, ["save"], "formal record of Quick save must send exactly one request");

  // 2. Async proxy, label proxy, real label click, keyboard Space, real dblclick, form Enter, and iframe proxy all stay exact.
  hits.length = 0;
  const full = await runCaptureSession({
    url,
    headless: true,
    onReady: async ({ page }) => {
      const waitHit = () => page.waitForResponse((r) => new URL(r.url()).pathname === "/hit");
      let p = waitHit();
      await page.locator("#proxy-async").click();
      await p;

      p = waitHit();
      await page.locator("#proxy-label").click();
      await p;

      p = waitHit();
      await page.locator('label[for="opt"]').click();
      await p;

      p = waitHit();
      await page.locator("#space-btn").focus();
      await page.keyboard.press("Space");
      await p;

      p = waitHit();
      await page.locator("#dbl").dblclick();
      await p;

      // Script-dispatched dblclick must be ignored by capture (still hits live handler, not recorded as a step).
      p = waitHit();
      await page.locator("#dbl").evaluate((el) => el.dispatchEvent(new MouseEvent("dblclick", { bubbles: true })));
      await p;

      await page.locator("#enter-field").fill("ship");
      p = waitHit();
      await page.keyboard.press("Enter");
      await p;

      p = waitHit();
      await page.frameLocator("#embed").locator("#f-proxy").click();
      await p;

      await page.locator("#__tabretake_capture_hud #save").click();
    },
  });

  // Live run had 1 extra synthetic dblclick hit injected directly via evaluate; replay only runs captured user actions.
  const expectedReplayHits = ["save", "save", "cb:true", "save", "dbl", "save", "frame-save"];
  assert.deepEqual(hits, ["save", "save", "cb:true", "save", "dbl", "dbl", "save", "frame-save"]);
  assert.equal(full.story.steps.some((step) => step.name === "Confirm" || step.name === "Frame Confirm"), false,
    "script-dispatched Confirm clicks must never appear in captured steps");
  assert.deepEqual(
    full.story.steps.map((step) => [step.action, step.frame || "main", step.name || step.selector || step.key]),
    [
      ["click", "main", "Async save"],
      ["click", "main", "Label proxy"],
      ["click", "main", "#opt"],
      ["click", "main", "Space trigger"],
      ["dblclick", "main", "#dbl"],
      ["type", "main", 'input[name="note"]'],
      ["press", "main", "Enter"],
      ["click", "#embed", "Frame Quick"],
    ],
  );

  const fullPath = path.join(dir, "full-trusted.json");
  await writeFile(fullPath, JSON.stringify({ ...full.story, initialWait: 0, tail: 150 }, null, 2));
  hits.length = 0;
  await executeRecord({ config: fullPath, headless: true, out: path.join(dir, "out-full") }, { command: "record" });
  assert.deepEqual(hits, expectedReplayHits, "formal record must reproduce every real user request exactly once");
});

test("buildCapturedStory serializes strictTarget:true and coalesces consecutive manual placeholders", () => {
  const placeholder = {
    action: "focus",
    within: null,
    selector: "#tint",
    matchText: "Manual step required: native color input changed during capture; replace this step before replay",
    caption: "Manual step required: native color input changed during capture; replace this step before replay",
    manualRequired: "unsupported-input",
    inputType: "color",
  };
  const draft = buildCapturedStory({
    url: "https://example.com",
    rawEvents: [
      { ...placeholder, at: 100 },
      { ...placeholder, at: 120 },
      { action: "click", role: "button", name: "Save", at: 300 },
    ],
  });
  assert.equal(inspectConfig(draft, { kind: "story" }).ok, true);
  assert.deepEqual(draft.steps.map((step) => [step.action, "within" in step ? step.within : "none", step.selector || step.name]), [
    ["focus", null, "#tint"],
    ["click", "none", "Save"],
  ]);

  const strict = buildCapturedStory({
    url: "https://example.com",
    rawEvents: [
      { action: "click", role: "button", name: "Export", strictTarget: true, at: 100 },
      { action: "type", selector: 'input[name="work_email"]', value: "demo@example.test", strictTarget: true, at: 400 },
    ],
  });
  assert.equal(strict.steps[0].strictTarget, true);
  assert.equal(strict.steps[1].strictTarget, true);
});

test("capture drains queued steps and undo across finish(false), page close, and disconnect while keeping discard immediate", { timeout: 60000 }, async (t) => {
  const server = createServer((req, res) => {
    const reqUrl = new URL(req.url, "http://localhost");
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    if (reqUrl.pathname === "/frame") {
      return res.end('<!doctype html><button id="act" type="button">Action</button>');
    }
    res.end(`<!doctype html>
      <iframe id="child" src="/frame" style="width:240px;height:120px"></iframe>
      <button id="host-first" type="button">Host First</button>
      <button id="host-next" type="button">Host Next</button>`);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}/`;

  // 1. onReady finish(false) must drain queued main-frame steps behind a delayed iframe resolution.
  const onReadyStep = await runCaptureSession({
    url,
    headless: true,
    onReady: async ({ page, finish }) => {
      const child = page.frames().find((frame) => frame !== page.mainFrame());
      const orig = child.frameElement.bind(child);
      let release;
      const gate = new Promise((resolve) => { release = resolve; });
      child.frameElement = async () => {
        await gate;
        return orig();
      };
      await page.frameLocator("#child").locator("#act").click();
      await page.locator("#host-next").click();
      await page.evaluate(() => true);
      finish(false);
      setTimeout(release, 80);
    },
  });
  assert.equal(onReadyStep.discarded, false);
  assert.deepEqual(
    onReadyStep.story.steps.map((step) => [step.frame || "main", step.name]),
    [["#child", "Action"], ["main", "Host Next"]],
  );

  // 2. onReady finish(false) must drain a queued undo behind a delayed iframe resolution.
  const onReadyUndo = await runCaptureSession({
    url,
    headless: true,
    onReady: async ({ page, finish }) => {
      const child = page.frames().find((frame) => frame !== page.mainFrame());
      const orig = child.frameElement.bind(child);
      let release;
      const gate = new Promise((resolve) => { release = resolve; });
      child.frameElement = async () => {
        await gate;
        return orig();
      };
      await page.locator("#host-first").click();
      await page.frameLocator("#child").locator("#act").click();
      await page.locator("#__tabretake_capture_hud #undo").click();
      await page.evaluate(() => true);
      finish(false);
      setTimeout(release, 80);
    },
  });
  assert.equal(onReadyUndo.discarded, false);
  assert.deepEqual(
    onReadyUndo.story.steps.map((step) => [step.frame || "main", step.name]),
    [["main", "Host First"]],
  );

  // 3. Closing the page while HUD sync is stalled must not hang and must keep queued main-frame steps.
  const closeDuringHud = await runCaptureSession({
    url,
    headless: true,
    onReady: async ({ page }) => {
      const origEvaluate = page.evaluate.bind(page);
      let markHudPaused;
      const hudPaused = new Promise((resolve) => { markHudPaused = resolve; });
      page.evaluate = (...args) => {
        if (args[1] && typeof args[1] === "object" && "count" in args[1]) {
          markHudPaused();
          return new Promise(() => {});
        }
        return origEvaluate(...args);
      };
      await page.frameLocator("#child").locator("#act").click();
      await hudPaused;
      await page.locator("#host-next").click();
      await origEvaluate(() => true);
      await page.close();
    },
  });
  assert.equal(closeDuringHud.discarded, false);
  assert.deepEqual(
    closeDuringHud.story.steps.map((step) => [step.frame || "main", step.name]),
    [["#child", "Action"], ["main", "Host Next"]],
  );

  // 4. Closing the page while iframe resolution is stalled must not hang and must still keep already-queued main-frame steps.
  const closeDuringResolve = await runCaptureSession({
    url,
    headless: true,
    onReady: async ({ page }) => {
      const child = page.frames().find((frame) => frame !== page.mainFrame());
      let markFramePaused;
      const framePaused = new Promise((resolve) => { markFramePaused = resolve; });
      child.frameElement = () => {
        markFramePaused();
        return new Promise(() => {});
      };
      await page.frameLocator("#child").locator("#act").click();
      await framePaused;
      await page.locator("#host-next").click();
      await page.evaluate(() => true);
      await page.close();
    },
  });
  assert.equal(closeDuringResolve.discarded, false);
  assert.deepEqual(
    closeDuringResolve.story.steps.map((step) => [step.frame || "main", step.name]),
    [["main", "Host Next"]],
  );

  // 5. Browser disconnect while HUD sync is stalled must not hang and must keep queued main-frame steps.
  const disconnectDuringHud = await runCaptureSession({
    url,
    headless: true,
    onReady: async ({ page }) => {
      const origEvaluate = page.evaluate.bind(page);
      let markHudPaused;
      const hudPaused = new Promise((resolve) => { markHudPaused = resolve; });
      page.evaluate = (...args) => {
        if (args[1] && typeof args[1] === "object" && "count" in args[1]) {
          markHudPaused();
          return new Promise(() => {});
        }
        return origEvaluate(...args);
      };
      await page.frameLocator("#child").locator("#act").click();
      await hudPaused;
      await page.locator("#host-next").click();
      await origEvaluate(() => true);
      await page.context().browser().close();
    },
  });
  assert.equal(disconnectDuringHud.discarded, false);
  assert.deepEqual(
    disconnectDuringHud.story.steps.map((step) => [step.frame || "main", step.name]),
    [["#child", "Action"], ["main", "Host Next"]],
  );

  // 6. Discard must remain immediate and return discarded:true even when iframe resolution is stalled.
  const discardedRun = await runCaptureSession({
    url,
    headless: true,
    onReady: async ({ page, finish }) => {
      const child = page.frames().find((frame) => frame !== page.mainFrame());
      child.frameElement = () => new Promise(() => {});
      await page.frameLocator("#child").locator("#act").click();
      await page.locator("#host-next").click();
      finish(true);
    },
  });
  assert.equal(discardedRun.discarded, true);
  assert.equal(discardedRun.story, null);
});

test("capture rejects output and auth-state path conflicts before opening a browser or overwriting files", { timeout: 30000 }, async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "tabretake-capture-preflight-"));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

  let serverHits = 0;
  const server = createServer((_req, res) => {
    serverHits += 1;
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.end("<!doctype html><button>Save</button>");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));
  const url = `http://127.0.0.1:${server.address().port}/`;

  const mediaOut = path.join(dir, "media");
  await mkdir(mediaOut, { recursive: true });
  const posterPath = path.join(mediaOut, "poster.png");
  const verticalPosterPath = path.join(mediaOut, "poster-9x16.png");
  const recordingPath = path.join(mediaOut, "recording.webm");
  const gifPath = path.join(mediaOut, "demo.gif");
  const reportPath = path.join(mediaOut, "report.json");
  const authPath = path.join(dir, "auth.json");
  const authHardlink = path.join(dir, "auth-alias.json");

  const fakePoster = "EXISTING-POSTER-PNG";
  const fakeVerticalPoster = "EXISTING-VERTICAL-POSTER";
  const fakeRecording = "EXISTING-RECORDING";
  const fakeGif = "EXISTING-GIF";
  const fakeReport = "UNRELATED-REPORT";
  const fakeAuth = JSON.stringify({ cookies: [{ name: "sid", value: "demo" }], origins: [] });

  await writeFile(posterPath, fakePoster);
  await writeFile(verticalPosterPath, fakeVerticalPoster);
  await writeFile(recordingPath, fakeRecording);
  await writeFile(gifPath, fakeGif);
  await writeFile(reportPath, fakeReport);
  await writeFile(authPath, fakeAuth);
  await link(authPath, authHardlink);

  let loginOpens = 0;
  let sessionOpens = 0;
  let runCalls = 0;
  const spyDeps = {
    loginAndSave: async () => {
      loginOpens += 1;
      throw new Error("loginAndSave must not be called on conflict");
    },
    runCaptureSession: async () => {
      sessionOpens += 1;
      throw new Error("runCaptureSession must not be called on conflict");
    },
    runCapturedStory: async () => {
      runCalls += 1;
      throw new Error("runCapturedStory must not be called on conflict");
    },
  };

  // 1. --force --run with --out colliding against planned record/render/vertical/readme outputs.
  const conflictArgLists = [
    ["--url", url, "--force", "--run", "--no-gif", "--media-out", mediaOut, "--out", posterPath],
    ["--url", url, "--force", "--run", "--no-gif", "--media-out", mediaOut, "--out", path.join(mediaOut, "..", "media", "poster.png")],
    ["--url", url, "--force", "--run", "--no-gif", "--media-out", mediaOut, "--out", recordingPath],
    ["--url", url, "--force", "--run", "--media-out", mediaOut, "--out", gifPath],
    ["--url", url, "--force", "--run", "--vertical", "--no-gif", "--media-out", mediaOut, "--out", verticalPosterPath],
    ["--url", url, "--force", "--run", "--readme", "--media-out", mediaOut, "--out", path.join(mediaOut, "story.json")],
    // --storage-state colliding with --out (exact path and hardlink alias, with and without --run).
    ["--url", url, "--force", "--storage-state", authPath, "--out", authPath],
    ["--url", url, "--force", "--storage-state", authPath, "--out", authHardlink],
    ["--url", url, "--force", "--run", "--no-gif", "--media-out", mediaOut, "--storage-state", authPath, "--out", authPath],
    // --storage-state colliding with a planned media output under --run.
    ["--url", url, "--force", "--run", "--no-gif", "--media-out", mediaOut, "--storage-state", posterPath, "--out", path.join(dir, "ok-story.json")],
  ];

  for (const args of conflictArgLists) {
    await assert.rejects(capture(args, spyDeps), { code: "OUTPUT_CONFLICT" });
  }

  // 2. --force --login with --save-state colliding with --out (explicit, hardlink, and media-out poster).
  const origIsTTYDescriptor = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
  Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
  try {
    for (const args of [
      ["--url", url, "--force", "--login", "--out", path.resolve("auth.json")],
      ["--url", url, "--force", "--login", "--save-state", authPath, "--out", authPath],
      ["--url", url, "--force", "--login", "--save-state", authPath, "--out", authHardlink],
      ["--url", url, "--force", "--login", "--run", "--no-gif", "--media-out", mediaOut, "--save-state", posterPath, "--out", path.join(dir, "ok-story.json")],
    ]) {
      await assert.rejects(capture(args, spyDeps), { code: "OUTPUT_CONFLICT" });
    }
  } finally {
    if (origIsTTYDescriptor) Object.defineProperty(process.stdin, "isTTY", origIsTTYDescriptor);
    else delete process.stdin.isTTY;
  }

  // 3. Obsolete export from previous manifest is also protected when --no-gif is passed.
  await writeFile(
    path.join(mediaOut, "last-success.json"),
    JSON.stringify({ artifacts: [{ kind: "gif", path: "demo.gif" }] }),
  );
  await assert.rejects(
    capture(["--url", url, "--force", "--run", "--no-gif", "--media-out", mediaOut, "--out", gifPath], spyDeps),
    { code: "OUTPUT_CONFLICT" },
  );

  // Confirm ZERO browser launches, ZERO login flows, ZERO server hits, and ALL files preserved byte-for-byte.
  assert.equal(loginOpens, 0);
  assert.equal(sessionOpens, 0);
  assert.equal(runCalls, 0);
  assert.equal(serverHits, 0);
  assert.equal(await readFile(posterPath, "utf8"), fakePoster);
  assert.equal(await readFile(verticalPosterPath, "utf8"), fakeVerticalPoster);
  assert.equal(await readFile(recordingPath, "utf8"), fakeRecording);
  assert.equal(await readFile(gifPath, "utf8"), fakeGif);
  assert.equal(await readFile(reportPath, "utf8"), fakeReport);
  assert.equal(await readFile(authPath, "utf8"), fakeAuth);

  // 4. Non-conflicting paths proceed normally and preserve auth state.
  const okStoryPath = path.join(mediaOut, "story.json");
  let capturedCount = 0;
  let replayCount = 0;
  const savedOut = await capture(
    ["--url", url, "--force", "--run", "--no-gif", "--media-out", mediaOut, "--storage-state", authPath, "--out", okStoryPath],
    {
      runCaptureSession: async () => {
        capturedCount += 1;
        return {
          discarded: false,
          story: buildCapturedStory({ url, rawEvents: [{ action: "click", selector: "button", at: 100 }] }),
        };
      },
      runCapturedStory: async () => {
        replayCount += 1;
        return { artifacts: [], duration: 1, posterAt: 0.5, eventCount: 1 };
      },
    },
  );
  assert.equal(savedOut, okStoryPath);
  assert.equal(capturedCount, 1);
  assert.equal(replayCount, 1);
  assert.equal(await readFile(authPath, "utf8"), fakeAuth);
  assert.equal(await readFile(posterPath, "utf8"), fakePoster);
});
