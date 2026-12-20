import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { buildCapturedStory, runCaptureSession } from "../scripts/capture.mjs";
import { inspectConfig } from "../scripts/lib/config.mjs";
import { executeRecord } from "../scripts/record.mjs";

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
