import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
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

test("capture replays named controls across regenerated UUIDs and reordered fields", { timeout: 30000 }, async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "tabretake-uuid-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const hits = [];
  let reverse = false;
  const server = createServer((req, res) => {
    if (req.url.startsWith("/save?")) {
      hits.push(req.url);
      return res.writeHead(204).end();
    }
    const id = randomUUID();
    const fields = ["East", "West"].map(name =>
      `<label><span>${name}</span><input type="number" placeholder="0" id="${name}-${id}"
        data-cy="qty-${id}-${name}" onchange="fetch('/save?${name}='+this.value)"></label>`);
    res.setHeader("Content-Type", "text/html");
    res.end(`<main id="view-${id}">
      <button data-testid="edit-${id}" data-test="${id.toUpperCase()}">Edit</button>
      ${(reverse ? fields.reverse() : fields).join("")}
      <button data-testid="done">Done</button></main>`);
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}/`;
  const { story } = await runCaptureSession({ url, headless: true, onReady: async ({ page, finish }) => {
    await page.getByRole("button", { name: "Edit" }).click();
    await page.getByLabel("West").fill("37");
    await Promise.all([page.waitForResponse(/\/save\?/), page.getByText("Done").click()]);
    finish();
  } });
  assert.doesNotMatch(JSON.stringify(story.steps), /[a-f0-9]{8}-[a-f0-9]{4}-/i);
  assert.equal(story.steps[0].name, "Edit");
  assert.equal(story.steps[1].role, "spinbutton");
  assert.equal(story.steps[1].name, "West");
  assert.equal(story.steps[1].caption, "West");
  assert.equal(story.steps.at(-1).selector, '[data-testid="done"]');
  reverse = true;
  hits.length = 0;
  const config = path.join(dir, "story.json");
  await writeFile(config, JSON.stringify(story));
  await executeRecord({ config, headless: true, out: dir }, { command: "preview" });
  assert.deepEqual(hits, ["/save?West=37"]);
});

test("UUID controls use stable row labels and refuse ambiguous actions", { timeout: 30000 }, async t => {
  const server = createServer((req, res) => {
    res.setHeader("Content-Type", "text/html");
    res.end(`<ul id="list-${randomUUID()}">${["North", "South"].map(name =>
      `<li data-id="${randomUUID()}"><span>${name}</span><button data-test="go-${randomUUID()}">Go</button></li>`
    ).join("")}</ul>
    <button data-testid="remove-${randomUUID()}">Remove</button>
    <button data-testid="remove-${randomUUID()}">Remove</button>`);
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}/`;
  const { story } = await runCaptureSession({ url, headless: true, onReady: async ({ page, finish }) => {
    await page.getByText("Go", { exact: true }).last().click();
    await page.getByText("Remove").first().click();
    finish();
  } });
  assert.match(story.steps[0].within, /South/);
  assert.equal(story.steps[0].name, "Go");
  assert.equal(story.steps[1].within, null);
  assert.doesNotMatch(JSON.stringify(story.steps), /[a-f0-9]{8}-[a-f0-9]{4}-/i);
});

test("capture binds repeated controls to the item across reordering and fails closed on ambiguity", { timeout: 60000 }, async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "tabretake-list-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let rows = ["Alpha", "Beta"];
  let indexed = false;
  let requestCount = 0;
  const hits = [];
  const server = createServer((req, res) => {
    requestCount += 1;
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
  const requestsBeforeLegacy = requestCount;
  await assert.rejects(replay, { code: "CAPTURE_INCOMPLETE" });
  assert.equal(requestCount, requestsBeforeLegacy, "legacy positional li:nth-of-type without within must fail before browser launch");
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
      (error) => {
        assert.equal(error.code, "CAPTURE_INCOMPLETE");
        assert.equal(error.step?.index, 0);
        assert.equal(error.recovery, undefined);
        return true;
      },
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

  // 5. Unresolved iframe must warn and insert an in-place manual placeholder instead of dropping the step or targeting the main page.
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
  assert.equal(inspectConfig(unresolved.story, { kind: "story" }).ok, true);
  assert.equal(unresolved.story.steps.length, 2, "unresolved iframe step must remain in-place as a manual guard");
  assert.equal(unresolved.story.steps[0].action, "focus");
  assert.equal(unresolved.story.steps[0].within, null);
  assert.equal("frame" in unresolved.story.steps[0], false);
  assert.equal("strictTarget" in unresolved.story.steps[0], false);
  assert.match(unresolved.story.steps[0].matchText || "", /^Manual step required: iframe/i);
  assert.match(unresolved.story.steps[0].caption || "", /^Manual step required: iframe/i);
  assert.deepEqual(
    [unresolved.story.steps[1].frame || "main", unresolved.story.steps[1].name],
    ["main", "Host Next"],
  );
  const unresolvedPath = path.join(dir, "unresolved.json");
  await writeFile(unresolvedPath, JSON.stringify({ ...unresolved.story, initialWait: 0, tail: 50 }, null, 2));
  hits.length = 0;
  await assert.rejects(
    executeRecord({ config: unresolvedPath, headless: true, out: dir }, { command: "preview" }),
    (error) => {
      assert.equal(error.code, "CAPTURE_INCOMPLETE");
      assert.equal(error.step?.index, 0);
      assert.equal(error.recovery, undefined);
      return true;
    },
  );
  await assert.rejects(
    runCapturedStory(
      { "media-out": path.join(dir, "out-unresolved"), "no-gif": true },
      { storyPath: unresolvedPath, reporter: { log() {}, warn() {} } },
    ),
    (error) => {
      assert.equal(error.code, "CAPTURE_INCOMPLETE");
      assert.equal(error.stage, "capture");
      assert.equal(error.recovery, undefined);
      return true;
    },
  );
  assert.deepEqual(hits, [], "unresolved iframe draft must block replay with zero main-page hits");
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

  // Direct preview, record, and run must all stop synchronously before browser launch with 0 submissions.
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
        assert.equal(report.error.code, "CAPTURE_INCOMPLETE", `${label} must stop synchronously on incomplete story preflight`);
        assert.equal(report.error.step?.index, 0);
        assert.equal(report.error.recovery, undefined, `${label} must not attach a direct rerun recovery command`);
        assert.match(report.error.hint || "", /Manual step required:/);
        assert.match(report.error.hint || "", /--allow-upload/);
        assert.doesNotMatch(report.error.hint || "", /Retry(?: with|:)\s*tabretake run\b/i);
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
      assert.doesNotMatch(error.hint || "", /Retry(?: with|:)\s*tabretake run\b/i);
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

  // 4. Closing the page while iframe resolution is stalled must not hang, must insert an in-place iframe guard, and must keep queued main-frame steps.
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
  assert.equal(inspectConfig(closeDuringResolve.story, { kind: "story" }).ok, true);
  assert.equal(closeDuringResolve.story.steps.length, 2);
  assert.equal(closeDuringResolve.story.steps[0].action, "focus");
  assert.equal(closeDuringResolve.story.steps[0].within, null);
  assert.equal("frame" in closeDuringResolve.story.steps[0], false);
  assert.equal("strictTarget" in closeDuringResolve.story.steps[0], false);
  assert.match(closeDuringResolve.story.steps[0].matchText || "", /^Manual step required: iframe/i);
  assert.deepEqual(
    [closeDuringResolve.story.steps[1].frame || "main", closeDuringResolve.story.steps[1].name],
    ["main", "Host Next"],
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

test("capture preserves pre-interaction frame identity across self-delete, nested outer-delete, mousedown/capture-phase delete, cross-origin delete, and guards stalled/unresolvable frames without false steps", { timeout: 120000 }, async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "tabretake-capture-frame-life-"));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

  const hits = [];
  let hitWaiters = [];
  const waitForHit = (expected, timeoutMs = 5000) => {
    if (hits.includes(expected)) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Timed out waiting for hit ${expected}`)), timeoutMs);
      hitWaiters.push((where) => {
        if (where === expected) {
          clearTimeout(timer);
          resolve();
          return true;
        }
        return false;
      });
    });
  };
  const recordHit = (where) => {
    hits.push(where);
    hitWaiters = hitWaiters.filter((fn) => !fn(where));
  };

  const xOriginServer = createServer((req, res) => {
    const reqUrl = new URL(req.url, "http://127.0.0.1");
    if (reqUrl.pathname === "/xhit") {
      recordHit(reqUrl.searchParams.get("where"));
      return res.writeHead(204).end();
    }
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.end(`<!doctype html>
      <button id="x-del" type="button" onclick="fetch('/xhit?where=xorigin-del',{keepalive:true}); window.parent.postMessage('close-xframe','*');">Cross Delete</button>`);
  });
  await new Promise((resolve) => xOriginServer.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => { xOriginServer.closeAllConnections(); xOriginServer.close(resolve); }));
  const xOriginBase = `http://127.0.0.1:${xOriginServer.address().port}`;

  const server = createServer((req, res) => {
    const reqUrl = new URL(req.url, "http://127.0.0.1");
    if (reqUrl.pathname === "/hit") {
      recordHit(reqUrl.searchParams.get("where"));
      return res.writeHead(204).end();
    }
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    if (reqUrl.pathname === "/self-frame") {
      return res.end(`<!doctype html>
        <button id="self-del" type="button" onclick="fetch('/hit?where=self-del',{keepalive:true}); window.frameElement?.remove();">Self Delete</button>`);
    }
    if (reqUrl.pathname === "/nested-inner") {
      return res.end(`<!doctype html>
        <button id="del-outer" type="button" onclick="fetch('/hit?where=nested-del-outer',{keepalive:true}); window.top.document.getElementById('outer')?.remove();">Delete Outer</button>`);
    }
    if (reqUrl.pathname === "/nested-outer") {
      return res.end(`<!doctype html>
        <iframe id="inner" src="/nested-inner" style="width:260px;height:100px;border:0"></iframe>`);
    }
    if (reqUrl.pathname === "/md-frame") {
      return res.end(`<!doctype html>
        <button id="md-del" type="button" onmousedown="fetch('/hit?where=mousedown-del',{keepalive:true}); window.frameElement?.remove();">MouseDown Delete</button>`);
    }
    if (reqUrl.pathname === "/cap-frame") {
      return res.end(`<!doctype html>
        <button id="cap-del" type="button">Capture Delete</button>
        <script>
          document.addEventListener("click", (e) => {
            if (e.target && e.target.id === "cap-del") {
              fetch('/hit?where=capture-click-del', { keepalive: true });
              window.frameElement?.remove();
            }
          }, true);
        </script>`);
    }
    if (reqUrl.pathname === "/cap-win-frame") {
      return res.end(`<!doctype html>
        <button id="cap-win-del" type="button">Window Capture Delete</button>
        <script>
          window.addEventListener("click", (e) => {
            if (e.target && e.target.id === "cap-win-del") {
              fetch('/hit?where=window-capture-del', { keepalive: true });
              window.frameElement?.remove();
            }
          }, true);
        </script>`);
    }
    if (reqUrl.pathname === "/plain-frame") {
      return res.end(`<!doctype html><button id="act" type="button" onclick="fetch('/hit?where=frame-act',{keepalive:true})">Action</button>`);
    }
    if (reqUrl.pathname === "/self-delete") {
      return res.end(`<!doctype html>
        <iframe id="child" src="/self-frame" style="width:280px;height:120px"></iframe>
        <button id="host-next" type="button" onclick="fetch('/hit?where=host-next',{keepalive:true})">Host Next</button>`);
    }
    if (reqUrl.pathname === "/nested") {
      return res.end(`<!doctype html>
        <iframe id="outer" src="/nested-outer" style="width:300px;height:140px"></iframe>
        <button id="host-next" type="button" onclick="fetch('/hit?where=host-next',{keepalive:true})">Host Next</button>`);
    }
    if (reqUrl.pathname === "/mousedown") {
      return res.end(`<!doctype html>
        <iframe id="md-child" src="/md-frame" style="width:280px;height:120px"></iframe>
        <button id="host-next" type="button" onclick="fetch('/hit?where=host-next',{keepalive:true})">Host Next</button>`);
    }
    if (reqUrl.pathname === "/capture-click") {
      return res.end(`<!doctype html>
        <iframe id="cap-child" src="/cap-frame" style="width:280px;height:120px"></iframe>
        <button id="host-next" type="button" onclick="fetch('/hit?where=host-next',{keepalive:true})">Host Next</button>`);
    }
    if (reqUrl.pathname === "/capture-win-click") {
      return res.end(`<!doctype html>
        <iframe id="cap-win-child" src="/cap-win-frame" style="width:280px;height:120px"></iframe>
        <button id="host-next" type="button" onclick="fetch('/hit?where=host-next',{keepalive:true})">Host Next</button>`);
    }
    if (reqUrl.pathname === "/xorigin-delete") {
      return res.end(`<!doctype html>
        <iframe src="${xOriginBase}/xframe" style="width:280px;height:120px"></iframe>
        <button id="host-next" type="button" onclick="fetch('/hit?where=host-next',{keepalive:true})">Host Next</button>
        <script>
          window.addEventListener("message", (e) => {
            if (e.data === "close-xframe") document.querySelector("iframe")?.remove();
          });
        </script>`);
    }
    if (reqUrl.pathname === "/unrelated-churn") {
      return res.end(`<!doctype html>
        <iframe id="ad-frame" src="/plain-frame" style="width:200px;height:80px"></iframe>
        <iframe id="drag-frame" src="/plain-frame" style="width:200px;height:80px"></iframe>
        <button id="host-only" type="button" onclick="fetch('/hit?where=host-only',{keepalive:true})">Host Only</button>
        <script>
          setTimeout(() => document.getElementById("ad-frame")?.remove(), 60);
        </script>`);
    }
    if (reqUrl.pathname === "/dup-unnamed-frames") {
      return res.end(`<!doctype html>
        <iframe src="/plain-frame" style="width:200px;height:80px"></iframe>
        <iframe src="/plain-frame" style="width:200px;height:80px"></iframe>
        <button id="host-next" type="button" onclick="fetch('/hit?where=host-next',{keepalive:true})">Host Next</button>`);
    }
    res.end(`<!doctype html>
      <iframe id="child" src="/plain-frame" style="width:280px;height:120px"></iframe>
      <button id="act" type="button" onclick="fetch('/hit?where=main-act',{keepalive:true})">Action</button>
      <button id="host-next" type="button" onclick="fetch('/hit?where=host-next',{keepalive:true})">Host Next</button>`);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));
  const base = `http://127.0.0.1:${server.address().port}`;

  const replayAndCheck = async (name, story, expectedHits) => {
    const cfg = path.join(dir, `${name}.json`);
    await writeFile(cfg, JSON.stringify({ ...story, initialWait: 0, tail: 80 }, null, 2));
    hits.length = 0;
    hitWaiters = [];
    await executeRecord({ config: cfg, headless: true, out: path.join(dir, `out-${name}`) }, { command: "preview" });
    assert.deepEqual(hits, expectedHits, `${name}: replayed hits must match`);
  };

  // 1. Self-deleting iframe on click
  hits.length = 0;
  hitWaiters = [];
  const selfDel = await runCaptureSession({
    url: `${base}/self-delete`,
    headless: true,
    onReady: async ({ page }) => {
      const p = waitForHit("self-del");
      await page.frameLocator("#child").locator("#self-del").click();
      await p;
      await page.locator("#host-next").click();
      await page.locator("#__tabretake_capture_hud #save").click();
    },
  });
  assert.deepEqual(selfDel.story.steps.map((s) => [s.frame || "main", s.name]), [["#child", "Self Delete"], ["main", "Host Next"]]);
  await replayAndCheck("self-delete", selfDel.story, ["self-del", "host-next"]);

  // 2. Nested iframe deletes outer iframe
  hits.length = 0;
  hitWaiters = [];
  const nestedDel = await runCaptureSession({
    url: `${base}/nested`,
    headless: true,
    onReady: async ({ page }) => {
      const p = waitForHit("nested-del-outer");
      await page.frameLocator("#outer").frameLocator("#inner").locator("#del-outer").click();
      await p;
      await page.locator("#host-next").click();
      await page.locator("#__tabretake_capture_hud #save").click();
    },
  });
  assert.deepEqual(nestedDel.story.steps.map((s) => [s.frame || "main", s.name]), [[["#outer", "#inner"], "Delete Outer"], ["main", "Host Next"]]);
  await replayAndCheck("nested-delete", nestedDel.story, ["nested-del-outer", "host-next"]);

  // 3. mousedown deletes iframe before click fires: unconfirmed click must NOT be fabricated;
  // insert an in-place Manual step required iframe guard and block replay pre-launch with 0 hits.
  hits.length = 0;
  hitWaiters = [];
  const mdDel = await runCaptureSession({
    url: `${base}/mousedown`,
    headless: true,
    onReady: async ({ page }) => {
      const p = waitForHit("mousedown-del");
      await page.frameLocator("#md-child").locator("#md-del").click();
      await p;
      await page.locator("#host-next").click();
      await page.locator("#__tabretake_capture_hud #save").click();
    },
  });
  assert.equal(mdDel.story.steps.length, 2);
  assert.equal(mdDel.story.steps[0].action, "focus");
  assert.equal(mdDel.story.steps[0].within, null);
  assert.match(mdDel.story.steps[0].matchText || "", /^Manual step required: iframe/i);
  assert.equal(mdDel.story.steps[1].name, "Host Next");
  const mdCfg = path.join(dir, "mousedown-guard.json");
  await writeFile(mdCfg, JSON.stringify({ ...mdDel.story, initialWait: 0, tail: 50 }, null, 2));
  hits.length = 0;
  await assert.rejects(
    executeRecord({ config: mdCfg, headless: true, out: path.join(dir, "out-md-guard") }, { command: "preview" }),
    { code: "CAPTURE_INCOMPLETE" },
  );
  assert.deepEqual(hits, [], "guarded mousedown-delete story must not execute any replay hits");

  // 4a. document capture-phase click deletes iframe (capture + full replay)
  hits.length = 0;
  hitWaiters = [];
  const capDel = await runCaptureSession({
    url: `${base}/capture-click`,
    headless: true,
    onReady: async ({ page }) => {
      const p = waitForHit("capture-click-del");
      await page.frameLocator("#cap-child").locator("#cap-del").click();
      await p;
      await page.locator("#host-next").click();
      await page.locator("#__tabretake_capture_hud #save").click();
    },
  });
  assert.deepEqual(capDel.story.steps.map((s) => [s.frame || "main", s.name]), [["#cap-child", "Capture Delete"], ["main", "Host Next"]]);
  await replayAndCheck("capture-delete", capDel.story, ["capture-click-del", "host-next"]);

  // 4b. window capture-phase click deletes iframe before any document listener (capture + full replay)
  hits.length = 0;
  hitWaiters = [];
  const capWinDel = await runCaptureSession({
    url: `${base}/capture-win-click`,
    headless: true,
    onReady: async ({ page }) => {
      const p = waitForHit("window-capture-del");
      await page.frameLocator("#cap-win-child").locator("#cap-win-del").click();
      await p;
      await page.locator("#host-next").click();
      await page.locator("#__tabretake_capture_hud #save").click();
    },
  });
  assert.deepEqual(hits, ["window-capture-del", "host-next"]);
  assert.deepEqual(capWinDel.story.steps.map((s) => [s.frame || "main", s.name]), [["#cap-win-child", "Window Capture Delete"], ["main", "Host Next"]]);
  await replayAndCheck("capture-win-delete", capWinDel.story, ["window-capture-del", "host-next"]);

  // 5. Cross-origin iframe deletes itself via parent postMessage
  hits.length = 0;
  hitWaiters = [];
  const xDel = await runCaptureSession({
    url: `${base}/xorigin-delete`,
    headless: true,
    onReady: async ({ page }) => {
      const p = waitForHit("xorigin-del");
      await page.frameLocator('iframe[src*="/xframe"]').locator("#x-del").click();
      await p;
      await page.locator("#host-next").click();
      await page.locator("#__tabretake_capture_hud #save").click();
    },
  });
  assert.deepEqual(xDel.story.steps.map((s) => [s.frame || "main", s.name]), [['iframe[src*="/xframe"]', "Cross Delete"], ["main", "Host Next"]]);
  await replayAndCheck("xorigin-delete", xDel.story, ["xorigin-del", "host-next"]);

  // 6. Unrelated iframe removal and canceled pointerdown dragged out onto host must NOT fabricate steps
  hits.length = 0;
  hitWaiters = [];
  const churn = await runCaptureSession({
    url: `${base}/unrelated-churn`,
    headless: true,
    onReady: async ({ page }) => {
      await page.waitForTimeout(120);
      const box = await page.frameLocator("#drag-frame").locator("#act").boundingBox();
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      await page.mouse.down();
      await page.mouse.move(box.x + 500, box.y + 300);
      await page.mouse.up();
      await page.evaluate(() => document.getElementById("drag-frame")?.remove());
      await page.waitForTimeout(60);
      await page.locator("#host-only").click();
      await page.locator("#__tabretake_capture_hud #save").click();
    },
  });
  assert.deepEqual(churn.story.steps.map((s) => [s.frame || "main", s.name]), [["main", "Host Only"]]);

  // 7. Stalled frame resolution on browser disconnect & late finish(false) must NOT hang and must insert Manual step required guard
  for (const trigger of ["disconnect", "late-finish"]) {
    const res = await runCaptureSession({
      url: `${base}/`,
      headless: true,
      onReady: async ({ page, finish }) => {
        const child = page.frames().find((f) => f !== page.mainFrame());
        let markPaused;
        const paused = new Promise((resolve) => { markPaused = resolve; });
        child.frameElement = () => {
          markPaused();
          return new Promise(() => {});
        };
        await page.frameLocator("#child").locator("#act").click();
        await paused;
        await page.locator("#host-next").click();
        await page.evaluate(() => true);
        if (trigger === "disconnect") {
          await page.context().browser().close();
        } else {
          setTimeout(() => finish(false), 120);
        }
      },
    });
    assert.equal(res.discarded, false);
    assert.equal(res.story.steps.length, 2, `${trigger}: must keep guard + Host Next`);
    assert.equal(res.story.steps[0].action, "focus");
    assert.equal(res.story.steps[0].within, null);
    assert.match(res.story.steps[0].matchText || "", /^Manual step required: iframe/i);
    assert.equal(res.story.steps[1].name, "Host Next");
  }

  // 8. Duplicate unnamed iframes cannot be identified without ordinal -> insert in-place iframe guard and mark incomplete
  const dupFrames = await runCaptureSession({
    url: `${base}/dup-unnamed-frames`,
    headless: true,
    onReady: async ({ page }) => {
      await page.frameLocator("iframe").nth(1).locator("#act").click();
      await page.locator("#host-next").click();
      await page.locator("#__tabretake_capture_hud #save").click();
    },
  });
  assert.equal(dupFrames.story.steps.length, 2);
  assert.equal(dupFrames.story.steps[0].action, "focus");
  assert.equal(dupFrames.story.steps[0].within, null);
  assert.match(dupFrames.story.steps[0].matchText || "", /^Manual step required: iframe/i);
  assert.equal(dupFrames.story.steps[1].name, "Host Next");
});

test("capture locates controls by true accessible name or stable unique identity, blocks distractor and ordinal misclicks, and keeps simple stories working", { timeout: 120000 }, async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "tabretake-capture-accname-"));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const hits = [];
  let hideExactAdd = false;

  const server = createServer((req, res) => {
    const reqUrl = new URL(req.url, "http://127.0.0.1");
    if (reqUrl.pathname === "/hit") {
      hits.push(reqUrl.searchParams.get("k"));
      return res.writeHead(204).end();
    }
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    const helper = `<script>function hit(k){fetch('/hit?k='+encodeURIComponent(k),{keepalive:true})}</script>`;
    if (reqUrl.pathname === "/happy") {
      return res.end(`<!doctype html>${helper}
        <style>
          .sr-only{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0}
          .prefix::before { content: "New "; }
          .alt-empty::before { content: "★ " / ""; }
        </style>
        <button onclick="hit('ah-save')"><span aria-hidden="true">★</span> Save</button>
        <button onclick="hit('save-all')">Save all</button>
        <button onclick="hit('svg-settings')"><svg viewBox="0 0 16 16"><title>Settings</title><rect width="16" height="16"/></svg></button>
        <button onclick="hit('svg-ah')"><svg aria-hidden="true"><title>Noise</title></svg> Export</button>
        <button class="prefix" onclick="hit('new-item')">Item</button>
        <button onclick="hit('plain-item')">Item</button>
        <button class="alt-empty" onclick="hit('fav')">Favorite</button>
        <button onclick="hit('multi-icon')"><i aria-hidden="true">star</i><i aria-hidden="true">check</i></button>
        <button onclick="hit('single-icon')"><i aria-hidden="true">star</i></button>
        <button onclick="hit('sr-alpha')"><i aria-hidden="true">delete</i><span class="sr-only">Delete Alpha</span></button>
        <button onclick="hit('sr-beta')"><i aria-hidden="true">delete</i><span class="sr-only">Delete Beta</span></button>
        <span id="l-billing" hidden>Billing</span>
        <button id="lby-self" aria-labelledby="lby-self l-billing" onclick="hit('lby-del-billing')">Delete</button>
        <ul id="items">
          <li><span>Alpha</span><button onclick="hit('li-alpha')"><span aria-hidden="true">✕</span> Remove</button><button onclick="hit('li-alpha-all')">Remove all</button></li>
          <li><span>Beta</span><button onclick="hit('li-beta')"><span aria-hidden="true">✕</span> Remove</button><button onclick="hit('li-beta-all')">Remove all</button></li>
        </ul>
        <table id="invoices">
          <tr><td>Invoice 101</td><td><button onclick="hit('inv-101')"><svg><title>Download</title></svg></button></td></tr>
          <tr><td>Invoice 102</td><td><button onclick="hit('inv-102')"><svg><title>Download</title></svg></button></td></tr>
        </table>
        <div role="row"><span>Team Gamma</span><button onclick="hit('aria-row-gamma')">Open</button></div>
        <div role="row"><span>Team Delta</span><button onclick="hit('aria-row-delta')">Open</button></div>`);
    }
    if (reqUrl.pathname === "/collisions") {
      return res.end(`<!doctype html>${helper}
        <span id="l-dup" hidden>Confirm</span>
        <button onclick="hit('wrong-svg')"><svg><title>Duplicate</title></svg></button>
        <button data-target="dup-text" onclick="hit('right-text')">Duplicate</button>
        <button aria-labelledby="l-dup" onclick="hit('wrong-lby')">Other</button>
        <button data-target="confirm-text" onclick="hit('right-confirm')">Confirm</button>
        <button onclick="hit('multi')"><i aria-hidden="true">bolt</i><i aria-hidden="true">plus</i></button>
        <button data-target="single-bolt" onclick="hit('single')"><i aria-hidden="true">bolt</i></button>
        <div>
          <button onclick="hit('nameless-1')"><svg width="16" height="16"><rect width="16" height="16"/></svg></button>
          <button data-target="nameless-2" onclick="hit('nameless-2')"><svg width="16" height="16"><circle cx="8" cy="8" r="8"/></svg></button>
        </div>`);
    }
    if (reqUrl.pathname === "/add-all") {
      return res.end(`<!doctype html>${helper}
        <button onclick="hit('add-all')">Add all</button>
        <button ${hideExactAdd ? "hidden" : ""} onclick="hit('add')">Add</button>`);
    }
    res.end("<!doctype html>ok");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));
  const base = `http://127.0.0.1:${server.address().port}`;

  // 1. Happy path across aria-hidden+text, svg title, CSS ::before/alt, multi-icon, sr-only, aria-labelledby, list, table, and ARIA row
  const happy = await runCaptureSession({
    url: `${base}/happy`,
    headless: true,
    onReady: async ({ page }) => {
      await page.getByRole("button", { name: "Save", exact: true }).click();
      await page.getByRole("button", { name: "Settings", exact: true }).click();
      await page.getByRole("button", { name: "Export", exact: true }).click();
      await page.getByRole("button", { name: "New Item", exact: true }).click();
      await page.getByRole("button", { name: "Item", exact: true }).click();
      await page.getByRole("button", { name: "Favorite", exact: true }).click();
      await page.locator("button:has([aria-hidden='true']:text-is('star')):has([aria-hidden='true']:text-is('check'))").click();
      await page.getByRole("button", { name: "Delete Beta", exact: true }).click();
      await page.getByRole("button", { name: "Delete Billing", exact: true }).click();
      await page.locator("#items li").nth(1).getByRole("button", { name: "Remove", exact: true }).click();
      await page.locator("#invoices tr").nth(1).getByRole("button", { name: "Download", exact: true }).click();
      await page.locator('[role="row"]').nth(1).getByRole("button", { name: "Open", exact: true }).click();
      await page.locator("#__tabretake_capture_hud #save").click();
    },
  });
  assert.equal(inspectConfig(happy.story, { kind: "story" }).ok, true);
  assert.equal(happy.story.steps.every((s) => s.strictTarget === true), true);
  assert.deepEqual(
    happy.story.steps.slice(0, 9).map((s) => s.name || s.selector),
    [
      "Save",
      "Settings",
      "Export",
      "New Item",
      "Item",
      "Favorite",
      'button:has([aria-hidden="true"]:text-is("star")):has([aria-hidden="true"]:text-is("check"))',
      "Delete Beta",
      "Delete Billing",
    ],
  );
  assert.equal(happy.story.steps[9].name, "Remove");
  assert.match(happy.story.steps[9].within, /Beta/);
  assert.equal(happy.story.steps[10].name, "Download");
  assert.match(happy.story.steps[10].within, /Invoice 102/);
  assert.equal(happy.story.steps[11].name, "Open");
  assert.match(happy.story.steps[11].within, /role="row"/);

  const happyPath = path.join(dir, "happy.json");
  await writeFile(happyPath, JSON.stringify({ ...happy.story, initialWait: 0, tail: 50 }, null, 2));
  hits.length = 0;
  await executeRecord({ config: happyPath, headless: true, out: path.join(dir, "out-happy") }, { command: "preview" });
  assert.deepEqual(hits, [
    "ah-save", "svg-settings", "svg-ah", "new-item", "plain-item", "fav",
    "multi-icon", "sr-beta", "lby-del-billing", "li-beta", "inv-102", "aria-row-delta",
  ]);

  // 2. Collisions & nameless duplicates must fail closed (positional + strictTarget -> blocked with 0 hits)
  for (const attr of ["dup-text", "confirm-text", "single-bolt", "nameless-2"]) {
    const res = await runCaptureSession({
      url: `${base}/collisions`,
      headless: true,
      onReady: async ({ page }) => {
        await page.locator(`button[data-target="${attr}"]`).click();
        await page.locator("#__tabretake_capture_hud #save").click();
      },
    });
    assert.equal(res.story.steps.length, 1);
    assert.equal(res.story.steps[0].strictTarget, true);
    assert.match(res.story.steps[0].selector || "", /:nth-of-type\(/);
    const cfg = path.join(dir, `collision-${attr}.json`);
    await writeFile(cfg, JSON.stringify({ ...res.story, initialWait: 0, tail: 30 }, null, 2));
    hits.length = 0;
    await assert.rejects(
      executeRecord({ config: cfg, headless: true, out: path.join(dir, `out-${attr}`) }, { command: "preview" }),
      (error) => {
        assert.equal(error.code, "CAPTURE_INCOMPLETE");
        assert.equal(error.step?.index, 0);
        assert.equal(error.recovery, undefined);
        return true;
      },
    );
    await assert.rejects(
      runCapturedStory(
        { "media-out": path.join(dir, `out-run-${attr}`), "no-gif": true },
        { storyPath: cfg, reporter: { log() {}, warn() {} } },
      ),
      { code: "CAPTURE_INCOMPLETE", stage: "capture" },
    );
    assert.deepEqual(hits, [], `${attr} collision must produce zero misclicks`);
  }

  // 3. Top-level Add vs Add all: captured story sets strictTarget:true and NEVER misclicks Add all when Add disappears
  hideExactAdd = false;
  const addRes = await runCaptureSession({
    url: `${base}/add-all`,
    headless: true,
    onReady: async ({ page }) => {
      await page.getByRole("button", { name: "Add", exact: true }).click();
      await page.locator("#__tabretake_capture_hud #save").click();
    },
  });
  assert.equal(addRes.story.steps[0].strictTarget, true);
  assert.equal(addRes.story.steps[0].role, "button");
  assert.equal(addRes.story.steps[0].name, "Add");
  const addPath = path.join(dir, "add-strict.json");
  const addStory = { ...addRes.story, initialWait: 0, tail: 50 };
  await writeFile(addPath, JSON.stringify(addStory));
  hits.length = 0;
  await executeRecord({ config: addPath, headless: true, out: path.join(dir, "out-add-ok") }, { command: "preview" });
  assert.deepEqual(hits, ["add"]);

  hideExactAdd = true;
  // Only the missing-target case needs a short locator timeout.
  await writeFile(addPath, JSON.stringify({ ...addStory, steps: [{ ...addStory.steps[0], timeout: 250 }] }));
  hits.length = 0;
  await assert.rejects(
    executeRecord({ config: addPath, headless: true, out: path.join(dir, "out-add-miss") }, { command: "preview" }),
    { code: "TARGET_NOT_FOUND" },
  );
  assert.deepEqual(hits, [], "captured Add must NEVER misclick Add all");

  // 4. Hand-written simple story without strictTarget stays usable
  hideExactAdd = false;
  const simplePath = path.join(dir, "simple-handwritten.json");
  await writeFile(simplePath, JSON.stringify({
    url: `${base}/add-all`,
    viewport: { width: 640, height: 480 },
    initialWait: 0,
    tail: 30,
    steps: [{ action: "click", name: "Add", pause: 50 }],
  }));
  hits.length = 0;
  await executeRecord({ config: simplePath, headless: true, out: path.join(dir, "out-simple") }, { command: "preview" });
  assert.deepEqual(hits, ["add"]);
});

test("captureToFile checks extraOutputs conflicts for login state directory, render assets, and non-run outputs", { timeout: 30000 }, async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "tabretake-capture-extra-out-"));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const mediaOut = path.join(dir, "media");
  const existingDir = path.join(dir, "existing-dir");
  await mkdir(path.join(mediaOut, "assets"), { recursive: true });
  await mkdir(existingDir, { recursive: true });
  await writeFile(
    path.join(mediaOut, "last-success.json"),
    JSON.stringify({ artifacts: [{ kind: "gif", path: "demo.gif" }] }),
  );

  let loginOpens = 0;
  let sessionOpens = 0;
  const spyDeps = {
    loginAndSave: async () => { loginOpens += 1; throw new Error("loginAndSave must not run"); },
    runCaptureSession: async () => { sessionOpens += 1; throw new Error("runCaptureSession must not run"); },
    runCapturedStory: async () => { throw new Error("runCapturedStory must not run"); },
  };
  const url = "http://127.0.0.1:1/";
  const origIsTTY = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
  Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
  try {
    const conflicts = [
      // Non-run directory and overlap conflicts
      ["--url", url, "--force", "--out", existingDir],
      ["--url", url, "--force", "--login", "--save-state", existingDir, "--out", path.join(dir, "s1.json")],
      ["--url", url, "--force", "--login", "--save-state", path.join(dir, "nest"), "--out", path.join(dir, "nest", "story.json")],
      ["--url", url, "--force", "--login", "--save-state", path.join(dir, "nest2", "auth.json"), "--out", path.join(dir, "nest2")],
      // Run conflicts with render assets, mediaOut directory/parent, and obsolete exports
      ["--url", url, "--force", "--login", "--run", "--no-gif", "--media-out", mediaOut, "--save-state", path.join(mediaOut, "assets", "auth.json"), "--out", path.join(dir, "s2.json")],
      ["--url", url, "--force", "--login", "--run", "--no-gif", "--media-out", mediaOut, "--save-state", path.join(mediaOut, "assets"), "--out", path.join(dir, "s3.json")],
      ["--url", url, "--force", "--run", "--no-gif", "--media-out", mediaOut, "--out", path.join(mediaOut, "assets", "story.json")],
      ["--url", url, "--force", "--login", "--run", "--no-gif", "--media-out", mediaOut, "--save-state", mediaOut, "--out", path.join(dir, "s4.json")],
      ["--url", url, "--force", "--login", "--run", "--no-gif", "--media-out", mediaOut, "--save-state", dir, "--out", path.join(dir, "s5.json")],
      ["--url", url, "--force", "--login", "--run", "--no-gif", "--media-out", mediaOut, "--save-state", path.join(mediaOut, "demo.gif"), "--out", path.join(dir, "s6.json")],
    ];
    for (const args of conflicts) {
      await assert.rejects(capture(args, spyDeps), { code: "OUTPUT_CONFLICT" }, `expected OUTPUT_CONFLICT for ${args.join(" ")}`);
    }
    assert.equal(loginOpens, 0);
    assert.equal(sessionOpens, 0);

    // Non-run valid distinct paths succeed and mark incomplete drafts without Next:
    const draftOut = path.join(dir, "sub", "draft.json");
    const loginOut = path.join(dir, "session.json");
    const logged = [];
    const origLog = console.log;
    const origErr = console.error;
    console.log = (...a) => logged.push(["out", a.join(" ")]);
    console.error = (...a) => logged.push(["err", a.join(" ")]);
    try {
      await capture(
        ["--url", url, "--force", "--login", "--save-state", loginOut, "--out", draftOut],
        {
          loginAndSave: async (_u, opts) => opts.statePath,
          runCaptureSession: async () => ({
            discarded: false,
            story: buildCapturedStory({
              url,
              rawEvents: [{ action: "click", selector: "button:nth-of-type(2)", strictTarget: true, at: 100 }],
            }),
          }),
        },
      );
    } finally {
      console.log = origLog;
      console.error = origErr;
    }
    assert.ok(JSON.parse(await readFile(draftOut, "utf8")).steps[0].strictTarget === true);
    assert.equal(logged.some(([, line]) => /Next(?: with|:)\s*tabretake run\b/i.test(line)), false, "incomplete draft must not print Next:");
    assert.equal(logged.some(([ch, line]) => ch === "err" && /manual completion|incomplete/i.test(line)), true);
  } finally {
    if (origIsTTY) Object.defineProperty(process.stdin, "isTTY", origIsTTY);
    else delete process.stdin.isTTY;
  }
});

test("runCapturedStory blocks incomplete stories before replay and only offers rerun when safe before side effects", { timeout: 30000 }, async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "tabretake-run-captured-safe-"));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const hits = [];
  const server = createServer((req, res) => {
    if (req.url === "/mutate") {
      hits.push("mutate");
      return res.writeHead(204).end();
    }
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.end('<!doctype html><button id="go" onclick="fetch(\'/mutate\',{keepalive:true})">Go</button>');
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));
  const url = `http://127.0.0.1:${server.address().port}/`;

  // 1. Failure on step 1 AFTER step 0 already mutated server state must NOT suggest Retry: tabretake run
  const afterMutatePath = path.join(dir, "after-mutate.json");
  await writeFile(afterMutatePath, JSON.stringify({
    url,
    viewport: { width: 480, height: 320 },
    initialWait: 0,
    tail: 50,
    steps: [
      { action: "click", selector: "#go", pause: 50 },
      { action: "click", selector: "#missing-after-mutate", timeout: 180, pause: 50 },
    ],
  }));
  hits.length = 0;
  await assert.rejects(
    runCapturedStory(
      { "media-out": path.join(dir, "out-mutate"), "no-gif": true },
      { storyPath: afterMutatePath, reporter: { log() {}, warn() {} } },
    ),
    (error) => {
      assert.equal(error.code, "TARGET_NOT_FOUND");
      assert.equal(error.step?.index, 1);
      assert.equal(error.recovery?.command, undefined, "must not suggest rerun after step 0 already ran");
      assert.equal(error.recovery?.args, undefined);
      assert.equal(
        error.recovery?.actionsExecuted === true || error.recovery?.actionsMayHaveExecuted === true,
        true,
        "recovery must mark actionsExecuted or actionsMayHaveExecuted",
      );
      assert.equal(error.recovery?.storyPath, afterMutatePath);
      assert.doesNotMatch(error.hint || "", /Retry(?: with|:)\s*tabretake run\b/i);
      assert.match(error.hint || "", /Story saved:/);
      return true;
    },
  );
  assert.deepEqual(hits, ["mutate"]);

  // 2. Incomplete story with within:null (non-placeholder) or strictTarget positional selector is rejected pre-replay
  for (const [name, step] of [
    ["within-null", { action: "click", within: null, selector: "button" }],
    ["strict-nth", { action: "click", selector: "div > button:nth-of-type(2)", strictTarget: true }],
  ]) {
    const p = path.join(dir, `${name}.json`);
    await writeFile(p, JSON.stringify({ url, viewport: { width: 480, height: 320 }, steps: [step] }));
    hits.length = 0;
    await assert.rejects(
      runCapturedStory(
        { "media-out": path.join(dir, `out-${name}`), "no-gif": true },
        { storyPath: p, reporter: { log() {}, warn() {} } },
      ),
      (error) => {
        assert.equal(error.code, "CAPTURE_INCOMPLETE");
        assert.equal(error.stage, "capture");
        assert.equal(error.step?.index, 0);
        assert.equal(error.recovery, undefined);
        assert.doesNotMatch(error.hint || "", /Retry(?: with|:)\s*tabretake run\b/i);
        return true;
      },
    );
    assert.deepEqual(hits, []);
  }

  // 3. Safe failure BEFORE first action executes (step 0 TARGET_NOT_FOUND) keeps retryable run recovery
  const safeFailPath = path.join(dir, "safe-step0.json");
  await writeFile(safeFailPath, JSON.stringify({
    url,
    viewport: { width: 480, height: 320 },
    initialWait: 0,
    tail: 30,
    steps: [{ action: "click", selector: "#never-there", timeout: 180, pause: 30 }],
  }));
  hits.length = 0;
  await assert.rejects(
    runCapturedStory(
      { "media-out": path.join(dir, "out-safe0"), "no-gif": true },
      { storyPath: safeFailPath, reporter: { log() {}, warn() {} } },
    ),
    (error) => {
      assert.equal(error.code, "TARGET_NOT_FOUND");
      assert.equal(error.stage, "replay");
      assert.equal(error.recovery?.command, "run");
      assert.ok(Array.isArray(error.recovery?.args));
      assert.equal(error.recovery?.storyPath, safeFailPath);
      assert.deepEqual(error.recovery.args.slice(0, 2), ["--config", safeFailPath]);
      // Windows short paths (RUNNER~1) use the shell-safe JSON argument form.
      assert.match(error.hint || "", /Retry(?: with|:)\s*tabretake run\b/i);
      assert.match(error.hint || "", /Story saved:/);
      return true;
    },
  );
  assert.deepEqual(hits, []);

  // 4. Non-run capture --json on incomplete story saves draft, reports incomplete:true, and omits Next:
  const jsonDraftPath = path.join(dir, "json-draft.json");
  const stdoutLines = [];
  const stderrLines = [];
  const origLog = console.log;
  const origErr = console.error;
  console.log = (...a) => stdoutLines.push(a.join(" "));
  console.error = (...a) => stderrLines.push(a.join(" "));
  try {
    await capture(
      ["--url", url, "--force", "--json", "--out", jsonDraftPath],
      {
        runCaptureSession: async () => ({
          discarded: false,
          story: buildCapturedStory({
            url,
            rawEvents: [{
              action: "focus",
              within: null,
              selector: "iframe",
              matchText: "Manual step required: iframe click could not be resolved reliably",
              caption: "Manual step required: iframe click could not be resolved reliably",
              at: 100,
            }],
          }),
        }),
      },
    );
  } finally {
    console.log = origLog;
    console.error = origErr;
  }
  const jsonReport = JSON.parse(stdoutLines.at(-1));
  assert.equal(jsonReport.ok, true);
  assert.equal(jsonReport.incomplete, true);
  assert.equal(jsonReport.manualStepCount, 1);
  assert.equal(stderrLines.some((line) => /Next(?: with|:)\s*tabretake run\b/i.test(line)), false);
  assert.equal(stderrLines.some((line) => /manual completion/i.test(line)), true);

  // 5. Pre-browser errors carrying error.step (UPLOAD_FILE_MISSING, OUTPUT_CONFLICT on screenshot) stay retryable
  const missingUploadPath = path.join(dir, "missing-upload.json");
  await writeFile(missingUploadPath, JSON.stringify({
    url,
    viewport: { width: 480, height: 320 },
    steps: [
      { action: "click", selector: "#go" },
      { action: "upload", selector: "#file", file: "does-not-exist.txt" },
    ],
  }));
  hits.length = 0;
  await assert.rejects(
    runCapturedStory(
      { "media-out": path.join(dir, "out-missing-upload"), "no-gif": true, "allow-upload": ["does-not-exist.txt"] },
      { storyPath: missingUploadPath, reporter: { log() {}, warn() {} } },
    ),
    (error) => {
      assert.equal(error.code, "UPLOAD_FILE_MISSING");
      assert.equal(error.step?.index, 1);
      assert.equal(error.recovery?.command, "run");
      assert.equal(error.recovery?.actionsMayHaveExecuted, undefined);
      assert.equal(error.recovery?.storyPath, missingUploadPath);
      return true;
    },
  );
  assert.deepEqual(hits, []);

  const shotConflictDir = path.join(dir, "shot-conflict");
  const shotStoryPath = path.join(dir, "shot-conflict.json");
  await writeFile(shotStoryPath, JSON.stringify({
    url,
    viewport: { width: 480, height: 320 },
    steps: [
      { action: "click", selector: "#go" },
      { action: "screenshot", file: "record.json" },
    ],
  }));
  hits.length = 0;
  await assert.rejects(
    runCapturedStory(
      { "media-out": shotConflictDir, "no-gif": true },
      { storyPath: shotStoryPath, reporter: { log() {}, warn() {} } },
    ),
    (error) => {
      assert.equal(error.code, "OUTPUT_CONFLICT");
      assert.equal(error.step?.index, 1);
      assert.equal(error.recovery?.command, "run");
      assert.equal(error.recovery?.actionsMayHaveExecuted, undefined);
      return true;
    },
  );
  assert.deepEqual(hits, []);
});

test("capture guards transferred/ambiguous iframes, never fabricates detach clicks, preserves slow/label/late steps, and keeps step order", { timeout: 120000 }, async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "tabretake-capture-r4-frames-"));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

  const hits = [];
  let hitWaiters = [];
  const recordHit = (k) => {
    hits.push(k);
    hitWaiters = hitWaiters.filter((fn) => !fn(k));
  };
  const waitForHit = (expected, timeoutMs = 5000) => {
    if (hits.includes(expected)) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Timed out waiting for hit ${expected}`)), timeoutMs);
      hitWaiters.push((k) => {
        if (k === expected) { clearTimeout(timer); resolve(); return true; }
        return false;
      });
    });
  };

  const xServer = createServer((req, res) => {
    const u = new URL(req.url, "http://127.0.0.1");
    if (u.pathname === "/xhit") {
      recordHit(u.searchParams.get("k"));
      return res.writeHead(204).end();
    }
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    if (u.pathname === "/xf-click") {
      return res.end(`<!doctype html>
        <button id="xbtn" type="button" onclick="fetch('/xhit?k=click-' + encodeURIComponent(window.name || 'unnamed'), {keepalive:true}); window.parent.postMessage('del-first', '*');">Cross Click</button>`);
    }
    res.end(`<!doctype html>
      <button id="xbtn" type="button" onmousedown="fetch('/xhit?k=md-' + encodeURIComponent(window.name || 'unnamed'), {keepalive:true}); window.parent.postMessage('del-first', '*');">Cross Down</button>`);
  });
  await new Promise((resolve) => xServer.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => { xServer.closeAllConnections(); xServer.close(resolve); }));
  const xBase = `http://127.0.0.1:${xServer.address().port}`;

  const server = createServer((req, res) => {
    const u = new URL(req.url, "http://127.0.0.1");
    if (u.pathname === "/hit") {
      recordHit(u.searchParams.get("k"));
      return res.writeHead(204).end();
    }
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    const s = `<script>function hit(k){fetch('/hit?k='+encodeURIComponent(k),{keepalive:true})}</script>`;

    if (u.pathname === "/same-src-frame") {
      return res.end(`<!doctype html>${s}
        <button id="act" type="button" onclick="hit(window.frameElement?.dataset.tag || 'X'); window.frameElement?.remove();">Do Slot</button>`);
    }
    if (u.pathname === "/id-transfer") {
      return res.end(`<!doctype html>${s}
        <button id="swap" type="button" onclick="
          const a = document.getElementById('active-slot');
          a.removeAttribute('id');
          const b = document.createElement('iframe');
          b.id = 'active-slot';
          b.dataset.tag = 'B';
          b.src = '/same-src-frame';
          b.style = 'width:200px;height:60px';
          document.body.append(b);
        ">Swap</button>
        <iframe id="active-slot" data-tag="A" src="/same-src-frame" style="width:200px;height:60px"></iframe>`);
    }
    if (u.pathname === "/xname-transfer-md" || u.pathname === "/xname-transfer-click") {
      const targetPath = u.pathname.endsWith("-click") ? "/xf-click" : "/xf-md";
      return res.end(`<!doctype html>${s}
        <button id="swap" type="button" onclick="
          const a = document.querySelector('iframe[name=slot]');
          a.removeAttribute('name');
          const b = document.createElement('iframe');
          b.name = 'slot';
          b.src = '${xBase}${targetPath}';
          b.style = 'width:200px;height:60px';
          document.body.append(b);
        ">Swap</button>
        <iframe name="slot" src="${xBase}${targetPath}" style="width:200px;height:60px"></iframe>
        <script>
          window.addEventListener('message', (e) => {
            if (e.data === 'del-first') document.querySelector('iframe:not([name])')?.remove();
          });
        </script>`);
    }
    if (u.pathname === "/nested-inner") {
      return res.end(`<!doctype html>${s}
        <button id="del-inner" type="button" onclick="hit('inner'); window.top.document.querySelectorAll('iframe')[1]?.remove();">Inner Delete</button>`);
    }
    if (u.pathname === "/nested-outer-same") {
      return res.end(`<!doctype html><iframe id="inner" src="/nested-inner" style="width:180px;height:60px"></iframe>`);
    }
    if (u.pathname === "/nested-prepend") {
      return res.end(`<!doctype html>${s}
        <button id="prepend" type="button" onclick="
          const dup = document.createElement('iframe');
          dup.src = '/nested-outer-same';
          dup.style = 'width:200px;height:80px';
          document.body.prepend(dup);
        ">Add Outer</button>
        <iframe src="/nested-outer-same" style="width:200px;height:80px"></iframe>`);
    }
    if (u.pathname === "/ephemeral-frame") {
      return res.end(`<!doctype html>${s}<button id="danger" type="button" onclick="hit('danger')">Danger</button>`);
    }
    if (u.pathname === "/unrelated-remove") {
      return res.end(`<!doctype html>${s}
        <iframe id="ephemeral" src="/ephemeral-frame" style="width:200px;height:60px"></iframe>
        <button id="host-only" type="button" onclick="hit('host-only')">Host Only</button>`);
    }
    if (u.pathname === "/slow-frame") {
      return res.end(`<!doctype html>${s}
        <button id="slow-del" type="button" onmouseup="hit('slow-del'); window.frameElement?.remove();">Slow Delete</button>`);
    }
    if (u.pathname === "/slow-press") {
      return res.end(`<!doctype html>${s}
        <iframe id="slow-f" src="/slow-frame" style="width:200px;height:60px"></iframe>
        <button id="next" type="button" onclick="hit('next')">Next</button>`);
    }
    if (u.pathname === "/label-frame") {
      return res.end(`<!doctype html>${s}
        <label id="lbl" for="cb" onmouseup="hit('lbl-del'); window.frameElement?.remove();">Accept</label>
        <input id="cb" type="checkbox">`);
    }
    if (u.pathname === "/label-press") {
      return res.end(`<!doctype html>${s}
        <iframe id="lbl-f" src="/label-frame" style="width:200px;height:60px"></iframe>
        <button id="next" type="button" onclick="hit('next')">Next</button>`);
    }
    if (u.pathname === "/late-step") {
      return res.end(`<!doctype html>${s}<input id="late-note" type="text">`);
    }
    if (u.pathname === "/f1") {
      return res.end(`<!doctype html>${s}<button id="b1" type="button" onclick="hit('click-1')">Act 1</button>`);
    }
    if (u.pathname === "/f2") {
      return res.end(`<!doctype html>${s}<button id="b2" type="button" onmousedown="hit('last'); window.frameElement?.remove();">Last Delete</button>`);
    }
    if (u.pathname === "/order-f1-mid-f2") {
      return res.end(`<!doctype html>${s}
        <iframe id="f1" src="/f1" style="width:180px;height:60px"></iframe>
        <button id="mid" type="button" onclick="hit('mid')">Middle</button>
        <iframe id="f2" src="/f2" style="width:180px;height:60px"></iframe>`);
    }
    res.end("<!doctype html>ok");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));
  const base = `http://127.0.0.1:${server.address().port}`;

  const assertBlockedNoHits = async (name, story) => {
    const cfg = path.join(dir, `${name}.json`);
    await writeFile(cfg, JSON.stringify({ ...story, initialWait: 0, tail: 50 }, null, 2));
    hits.length = 0;
    hitWaiters = [];
    await assert.rejects(
      executeRecord({ config: cfg, headless: true, out: path.join(dir, `out-${name}`) }, { command: "preview" }),
      { code: "CAPTURE_INCOMPLETE" },
    );
    assert.deepEqual(hits, [], `${name}: blocked story must produce zero replay hits`);
  };

  // P1-1a: same-origin id transferred to sibling B -> must guard incomplete and never misclick B
  hits.length = 0;
  hitWaiters = [];
  const idTransfer = await runCaptureSession({
    url: `${base}/id-transfer`,
    headless: true,
    onReady: async ({ page }) => {
      await page.locator("#swap").click();
      await page.waitForSelector('iframe[data-tag="B"]');
      await page.frameLocator('iframe[data-tag="A"]').locator("#act").click();
      await waitForHit("A");
      await page.locator("#__tabretake_capture_hud #save").click();
    },
  });
  assert.deepEqual(hits, ["A"]);
  assert.equal(idTransfer.story.steps.length, 2);
  assert.equal(idTransfer.story.steps[1].within, null);
  assert.notEqual(idTransfer.story.steps[1].frame, "#active-slot");
  assert.match(idTransfer.story.steps[1].matchText || "", /^Manual step required: iframe/i);
  await assertBlockedNoHits("id-transfer", idTransfer.story);

  // P1-1b: cross-origin name transferred to identical-URL sibling B (both onclick and onmousedown)
  for (const mode of ["click", "md"]) {
    hits.length = 0;
    hitWaiters = [];
    const xTransfer = await runCaptureSession({
      url: `${base}/xname-transfer-${mode}`,
      headless: true,
      onReady: async ({ page }) => {
        await page.locator("#swap").click();
        await page.waitForFunction(() => document.querySelectorAll("iframe").length === 2);
        await page.waitForTimeout(120);
        const box = await page.frameLocator("iframe:not([name])").locator("#xbtn").boundingBox();
        await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
        await page.mouse.down();
        await page.waitForTimeout(60);
        await page.mouse.up();
        await page.waitForFunction(() => document.querySelectorAll("iframe").length === 1);
        await page.locator("#__tabretake_capture_hud #save").click();
      },
    });
    assert.equal(xTransfer.story.steps.length, 2, `xname-${mode}: expected 2 steps`);
    assert.equal(xTransfer.story.steps[1].within, null);
    assert.notEqual(xTransfer.story.steps[1].frame, 'iframe[name="slot"]');
    assert.match(xTransfer.story.steps[1].matchText || "", /^Manual step required: iframe/i);
    await assertBlockedNoHits(`xname-${mode}`, xTransfer.story);
  }

  // P1-1c: nested outer becomes ambiguous after prepending same-src sibling outer
  hits.length = 0;
  hitWaiters = [];
  const nestedAmbig = await runCaptureSession({
    url: `${base}/nested-prepend`,
    headless: true,
    onReady: async ({ page }) => {
      await page.locator("#prepend").click();
      await page.waitForFunction(() => document.querySelectorAll("iframe").length === 2);
      await page.frameLocator("iframe").nth(1).frameLocator("#inner").locator("#del-inner").click();
      await waitForHit("inner");
      await page.locator("#__tabretake_capture_hud #save").click();
    },
  });
  assert.deepEqual(hits, ["inner"]);
  assert.equal(nestedAmbig.story.steps.length, 2);
  assert.equal(nestedAmbig.story.steps[1].within, null);
  assert.match(nestedAmbig.story.steps[1].matchText || "", /^Manual step required: iframe/i);
  await assertBlockedNoHits("nested-prepend", nestedAmbig.story);

  // P1-2: mouse.down() + unrelated host remove() must NOT fabricate a real click on Danger
  hits.length = 0;
  hitWaiters = [];
  const unconfirmed = await runCaptureSession({
    url: `${base}/unrelated-remove`,
    headless: true,
    onReady: async ({ page }) => {
      const box = await page.frameLocator("#ephemeral").locator("#danger").boundingBox();
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      await page.mouse.down();
      await page.waitForTimeout(50);
      await page.evaluate(() => document.getElementById("ephemeral")?.remove());
      await page.mouse.up();
      await page.locator("#host-only").click();
      await page.locator("#__tabretake_capture_hud #save").click();
    },
  });
  assert.deepEqual(hits, ["host-only"]);
  assert.equal(unconfirmed.story.steps.some((st) => st.action === "click" && st.name === "Danger"), false);
  assert.equal(unconfirmed.story.steps.length, 2);
  assert.equal(unconfirmed.story.steps[0].within, null);
  assert.match(unconfirmed.story.steps[0].matchText || "", /^Manual step required: iframe/i);
  assert.equal(unconfirmed.story.steps[1].name, "Host Only");
  await assertBlockedNoHits("unrelated-remove", unconfirmed.story);

  // P1-3a: slow 900ms hold + onmouseup self-delete must keep in-place guard (never drop)
  hits.length = 0;
  hitWaiters = [];
  const slowPress = await runCaptureSession({
    url: `${base}/slow-press`,
    headless: true,
    onReady: async ({ page }) => {
      const box = await page.frameLocator("#slow-f").locator("#slow-del").boundingBox();
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      await page.mouse.down();
      await page.waitForTimeout(900);
      await page.mouse.up();
      await waitForHit("slow-del");
      await page.locator("#next").click();
      await page.locator("#__tabretake_capture_hud #save").click();
    },
  });
  assert.deepEqual(hits, ["slow-del", "next"]);
  assert.equal(slowPress.story.steps.length, 2);
  assert.equal(slowPress.story.steps[0].within, null);
  assert.match(slowPress.story.steps[0].matchText || "", /^Manual step required: iframe/i);
  assert.equal(slowPress.story.steps[1].name, "Next");
  await assertBlockedNoHits("slow-press", slowPress.story);

  // P1-3b: <label for="cb"> onmouseup self-delete must keep in-place guard (never drop)
  hits.length = 0;
  hitWaiters = [];
  const labelPress = await runCaptureSession({
    url: `${base}/label-press`,
    headless: true,
    onReady: async ({ page }) => {
      await page.frameLocator("#lbl-f").locator("#lbl").click();
      await waitForHit("lbl-del");
      await page.locator("#next").click();
      await page.locator("#__tabretake_capture_hud #save").click();
    },
  });
  assert.deepEqual(hits, ["lbl-del", "next"]);
  assert.equal(labelPress.story.steps.length, 2);
  assert.equal(labelPress.story.steps[0].within, null);
  assert.match(labelPress.story.steps[0].matchText || "", /^Manual step required: iframe/i);
  assert.equal(labelPress.story.steps[1].name, "Next");
  await assertBlockedNoHits("label-press", labelPress.story);

  // P1-3c: late in-flight non-pressToken step arriving right as finish(false) starts is preserved
  const lateStep = await runCaptureSession({
    url: `${base}/late-step`,
    headless: true,
    onReady: async ({ page, finish }) => {
      await page.locator("#late-note").click();
      await page.keyboard.type("kept");
      await page.keyboard.press("Enter");
      finish(false);
    },
  });
  assert.deepEqual(lateStep.story.steps.map((s) => s.action), ["type", "press"]);
  assert.equal(lateStep.story.steps[0].value, "kept");
  assert.equal(lateStep.story.steps[1].key, "Enter");

  // Simulate finish reaching Node just ahead of a key report from the same browser turn.
  const inTransit = await runCaptureSession({
    url: `${base}/late-step`,
    headless: true,
    onReady: async ({ page, finish }) => {
      await page.exposeFunction("__finishNow", () => finish(false));
      await page.evaluate(() => {
        const send = window.__tabretakeCaptureReport;
        window.__tabretakeCaptureReport = (payload) => {
          if (payload.action === "press") void window.__finishNow();
          return send(payload);
        };
      });
      await page.locator("#late-note").fill("kept");
      await page.keyboard.press("Enter");
    },
  });
  assert.deepEqual(inTransit.story.steps.map((step) => step.action), ["type", "press"]);
  assert.equal(inTransit.story.steps[1].key, "Enter");

  // P1-4: f1 (slow resolve) -> Middle -> f2 (mousedown self-delete) preserves exact chronological order
  hits.length = 0;
  hitWaiters = [];
  const ordered = await runCaptureSession({
    url: `${base}/order-f1-mid-f2`,
    headless: true,
    onReady: async ({ page }) => {
      const f1 = page.frames().find((f) => f.url().endsWith("/f1"));
      const orig = f1.frameElement.bind(f1);
      let release;
      const gate = new Promise((resolve) => { release = resolve; });
      f1.frameElement = async () => { await gate; return orig(); };
      await page.frameLocator("#f1").locator("#b1").click();
      await page.locator("#mid").click();
      await page.frameLocator("#f2").locator("#b2").click();
      await waitForHit("last");
      setTimeout(release, 120);
      await page.locator("#__tabretake_capture_hud #save").click();
    },
  });
  assert.equal(ordered.story.steps.length, 3);
  assert.equal(ordered.story.steps[0].frame, "#f1");
  assert.equal(ordered.story.steps[0].name, "Act 1");
  assert.equal(ordered.story.steps[1].name, "Middle");
  assert.equal(ordered.story.steps[2].within, null);
  assert.match(ordered.story.steps[2].matchText || "", /^Manual step required: iframe/i);
});

test("capture matches Playwright AccName for inline icons, presentation roles, inert duplicates, transient classes, and uppercase rows", { timeout: 120000 }, async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "tabretake-capture-r4-locators-"));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

  const hits = [];
  let activeOnSecond = false;
  let reverseRows = false;
  const img = "data:image/gif;base64,R0lGODlhAQABAAAAACw=";

  const server = createServer((req, res) => {
    const u = new URL(req.url, "http://127.0.0.1");
    if (u.pathname === "/hit") {
      hits.push(u.searchParams.get("k"));
      return res.writeHead(204).end();
    }
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    const s = `<script>function hit(k){fetch('/hit?k='+encodeURIComponent(k),{keepalive:true})}</script>`;
    if (u.pathname === "/active-migrate") {
      return res.end(`<!doctype html>${s}
        <button class="btn${activeOnSecond ? "" : " active"}" data-which="1" onclick="hit('btn-1')">Save</button>
        <button class="btn${activeOnSecond ? " active" : ""}" data-which="2" onclick="hit('btn-2')">Save</button>`);
    }
    if (u.pathname === "/card-active") {
      const cards = [
        `<div class="card${activeOnSecond ? "" : " active"}"><span>Alpha</span><button onclick="hit('card-alpha')">Open</button></div>`,
        `<div class="card${activeOnSecond ? " active" : ""}"><span>Beta</span><button onclick="hit('card-beta')">Open</button></div>`,
      ];
      if (reverseRows) cards.reverse();
      return res.end(`<!doctype html>${s}<section>${cards.join("")}</section>`);
    }
    if (u.pathname === "/parity") {
      const rows = [
        `<li><span style="text-transform:uppercase">Alpha</span><button onclick="hit('row-alpha')">Open</button></li>`,
        `<li><span style="text-transform:uppercase">Beta</span><button onclick="hit('row-beta')">Open</button></li>`,
      ];
      if (reverseRows) rows.reverse();
      return res.end(`<!doctype html>${s}
        <style>.ib::before { content: "+"; display: inline-block; }</style>
        <button id="svg-ns" onclick="hit('svg-ns')"><svg viewBox="0 0 10 10"><title>Gear</title></svg>Settings</button>
        <button id="img-ns" onclick="hit('img-ns')"><img alt="Trash" src="${img}">Delete</button>
        <button id="ib-tip" onclick="hit('ib-tip')"><span style="display:inline-block" title="Tip"></span>Go</button>
        <button id="ib-pseudo" onclick="hit('ib-pseudo')"><i class="ib"></i>Push</button>
        <button id="pres-aria" onclick="hit('pres-aria')"><svg role="presentation" aria-label="Badge"><title>T</title></svg>Alerts</button>
        <button id="pres-img" onclick="hit('pres-img')"><img role="presentation" alt="Icon" src="${img}">Keep</button>
        <button id="plain-keep" onclick="hit('plain-keep')">Keep</button>
        <button id="pres-span" onclick="hit('pres-span')"><span role="presentation" title="Tip"></span>Hold</button>
        <button id="plain-hold" onclick="hit('plain-hold')">Hold</button>
        <main inert><button onclick="hit('inert-dup')">InertDup</button></main>
        <button id="live-dup" onclick="hit('live-dup')">InertDup</button>
        <ul id="upper-rows">${rows.join("")}</ul>`);
    }
    res.end("<!doctype html>ok");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));
  const base = `http://127.0.0.1:${server.address().port}`;

  // 1. Transient .active must NOT produce non-positional button.btn.active that silently misclicks btn-2
  activeOnSecond = false;
  const activeRes = await runCaptureSession({
    url: `${base}/active-migrate`,
    headless: true,
    onReady: async ({ page }) => {
      await page.locator('button[data-which="1"]').click();
      await page.locator("#__tabretake_capture_hud #save").click();
    },
  });
  assert.doesNotMatch(activeRes.story.steps[0].selector || "", /\.active\b/);
  assert.match(activeRes.story.steps[0].selector || "", /:nth-of-type\(/);
  assert.equal(activeRes.story.steps[0].strictTarget, true);
  activeOnSecond = true;
  const activeCfg = path.join(dir, "active-migrate.json");
  await writeFile(activeCfg, JSON.stringify({ ...activeRes.story, initialWait: 0, tail: 50 }, null, 2));
  hits.length = 0;
  await assert.rejects(
    executeRecord({ config: activeCfg, headless: true, out: path.join(dir, "out-active") }, { command: "preview" }),
    { code: "CAPTURE_INCOMPLETE" },
  );
  assert.deepEqual(hits, [], "migrating .active must never misclick btn-2");

  // 2. Repeated div.card.active still binds to its item label across reordering + .active migration
  activeOnSecond = false;
  reverseRows = false;
  const cardRes = await runCaptureSession({
    url: `${base}/card-active`,
    headless: true,
    onReady: async ({ page }) => {
      await page.locator(".card").first().getByRole("button", { name: "Open" }).click();
      await page.locator("#__tabretake_capture_hud #save").click();
    },
  });
  assert.match(cardRes.story.steps[0].within || "", /Alpha/);
  activeOnSecond = true;
  reverseRows = true;
  const cardCfg = path.join(dir, "card-active.json");
  await writeFile(cardCfg, JSON.stringify({ ...cardRes.story, initialWait: 0, tail: 50 }, null, 2));
  hits.length = 0;
  await executeRecord({ config: cardCfg, headless: true, out: path.join(dir, "out-card") }, { command: "preview" });
  assert.deepEqual(hits, ["card-alpha"]);

  // 3. Inline svg/img no-space, inline-block title & ::before spacing, presentation+aria-label, and uppercase row label
  reverseRows = false;
  const parityRes = await runCaptureSession({
    url: `${base}/parity`,
    headless: true,
    onReady: async ({ page }) => {
      await page.locator("#svg-ns").click();
      await page.locator("#img-ns").click();
      await page.locator("#ib-tip").click();
      await page.locator("#ib-pseudo").click();
      await page.locator("#pres-aria").click();
      await page.locator("#upper-rows li").nth(1).getByRole("button", { name: "Open" }).click();
      await page.locator("#__tabretake_capture_hud #save").click();
    },
  });
  assert.deepEqual(
    parityRes.story.steps.slice(0, 5).map((st) => st.name),
    ["GearSettings", "TrashDelete", "Tip Go", "+ Push", "BadgeAlerts"],
  );
  assert.match(parityRes.story.steps[5].within || "", /Beta/);
  assert.doesNotMatch(parityRes.story.steps[5].within || "", /BETA/);
  reverseRows = true;
  const parityCfg = path.join(dir, "parity.json");
  await writeFile(parityCfg, JSON.stringify({ ...parityRes.story, initialWait: 0, tail: 50 }, null, 2));
  hits.length = 0;
  await executeRecord({ config: parityCfg, headless: true, out: path.join(dir, "out-parity") }, { command: "preview" });
  assert.deepEqual(hits, ["svg-ns", "img-ns", "ib-tip", "ib-pseudo", "pres-aria", "row-beta"]);

  // 4. role="presentation" (img alt, span title) and [inert] duplicates are detected as collisions (never assumed unique by role+name)
  const collRes = await runCaptureSession({
    url: `${base}/parity`,
    headless: true,
    onReady: async ({ page }) => {
      await page.locator("#plain-keep").click();
      await page.locator("#plain-hold").click();
      await page.locator("#live-dup").click();
      await page.locator("#__tabretake_capture_hud #save").click();
    },
  });
  assert.equal(collRes.story.steps[0].role, undefined, "plain-keep collides with img[role=presentation] Keep");
  assert.equal(collRes.story.steps[1].role, undefined, "plain-hold collides with span[role=presentation] Hold");
  assert.equal(collRes.story.steps[2].role, undefined, "live-dup collides with [inert] InertDup");
});

test("capture allows refreshing same-path login state and rejects regular-file parent paths before browser launch", { timeout: 30000 }, async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "tabretake-capture-r4-preflight-"));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const url = "http://127.0.0.1:1/";

  const authPath = path.join(dir, "auth.json");
  const storyOut = path.join(dir, "story.json");
  await writeFile(authPath, JSON.stringify({ cookies: [], origins: [] }));
  const fileParent = path.join(dir, "not-a-dir");
  await writeFile(fileParent, "plain file");

  const origIsTTY = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
  Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
  try {
    // P1-6a: --login --storage-state X --save-state X refreshes same-path login state cleanly
    let loginCalls = 0;
    let sessionCalls = 0;
    await capture(
      ["--url", url, "--force", "--login", "--storage-state", authPath, "--save-state", authPath, "--out", storyOut],
      {
        loginAndSave: async (_u, opts) => { loginCalls += 1; return opts.statePath; },
        runCaptureSession: async () => {
          sessionCalls += 1;
          return { discarded: false, story: buildCapturedStory({ url, rawEvents: [] }) };
        },
      },
    );
    assert.equal(loginCalls, 1);
    assert.equal(sessionCalls, 1);

    // P1-6b: regular-file parent path rejected BEFORE login or browser session opens
    let opened = 0;
    const denyDeps = {
      loginAndSave: async () => { opened += 1; throw new Error("loginAndSave must not run"); },
      runCaptureSession: async () => { opened += 1; throw new Error("runCaptureSession must not run"); },
    };
    for (const args of [
      ["--url", url, "--force", "--out", path.join(fileParent, "demo.json")],
      ["--url", url, "--force", "--login", "--save-state", path.join(fileParent, "auth.json"), "--out", path.join(dir, "ok.json")],
      ["--url", url, "--force", "--run", "--no-gif", "--media-out", path.join(dir, "media"), "--out", path.join(fileParent, "demo.json")],
    ]) {
      await assert.rejects(capture(args, denyDeps), { code: "OUTPUT_CONFLICT" }, `expected OUTPUT_CONFLICT for ${args.join(" ")}`);
    }
    assert.equal(opened, 0);
  } finally {
    if (origIsTTY) Object.defineProperty(process.stdin, "isTTY", origIsTTY);
    else delete process.stdin.isTTY;
  }
});

test("capture blocks popup tabs without hanging on primary close, keeps verified frame on immediate close, and handles out-of-bounds dblclick", { timeout: 60000 }, async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "tabretake-capture-r4-p2-"));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const hits = [];
  const server = createServer((req, res) => {
    const u = new URL(req.url, "http://127.0.0.1");
    if (u.pathname === "/hit") {
      hits.push(u.searchParams.get("k"));
      return res.writeHead(204).end();
    }
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    const s = `<script>function hit(k){fetch('/hit?k='+encodeURIComponent(k),{keepalive:true})}</script>`;
    if (u.pathname === "/popup-target") {
      return res.end(`<!doctype html>${s}<button id="pop-btn" type="button" onclick="hit('popup')">Popup Action</button>`);
    }
    if (u.pathname === "/popup-host") {
      return res.end(`<!doctype html>${s}
        <a id="open-pop" href="/popup-target" target="_blank">Open Popup</a>
        <button id="main-btn" type="button" onclick="hit('main')">Main Action</button>`);
    }
    if (u.pathname === "/child-frame") {
      return res.end(`<!doctype html>${s}<button id="child-act" type="button" onclick="hit('child')">Child Act</button>`);
    }
    if (u.pathname === "/close-after-iframe") {
      return res.end(`<!doctype html>${s}<iframe id="child" src="/child-frame" style="width:240px;height:80px"></iframe>`);
    }
    res.end("<!doctype html><button id=\"ok\">OK</button>");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));
  const base = `http://127.0.0.1:${server.address().port}`;

  // P2-1a: popup click emits popup placeholder (not iframe), blocks replay, and primary page close ends capture promptly
  hits.length = 0;
  const popupRes = await runCaptureSession({
    url: `${base}/popup-host`,
    headless: true,
    onReady: async ({ page, context }) => {
      const [popup] = await Promise.all([
        context.waitForEvent("page"),
        page.locator("#open-pop").click(),
      ]);
      await popup.waitForLoadState("domcontentloaded");
      await popup.locator("#pop-btn").click();
      await page.close();
    },
  });
  assert.equal(popupRes.discarded, false);
  const popGuard = popupRes.story.steps.find((st) => st.within === null);
  assert.ok(popGuard, `expected popup manual guard: ${JSON.stringify(popupRes.story.steps)}`);
  assert.doesNotMatch(popGuard.matchText || "", /\biframe\b/i);
  assert.match(popGuard.matchText || "", /popup tab/i);
  const popCfg = path.join(dir, "popup.json");
  await writeFile(popCfg, JSON.stringify({ ...popupRes.story, initialWait: 0, tail: 50 }, null, 2));
  hits.length = 0;
  await assert.rejects(
    executeRecord({ config: popCfg, headless: true, out: path.join(dir, "out-popup") }, { command: "preview" }),
    { code: "CAPTURE_INCOMPLETE" },
  );
  assert.deepEqual(hits, []);

  // P2-1b: normal same-origin iframe click immediately followed by page.close() preserves frame: "#child"
  hits.length = 0;
  const immediateClose = await runCaptureSession({
    url: `${base}/close-after-iframe`,
    headless: true,
    onReady: async ({ page }) => {
      await page.frameLocator("#child").locator("#child-act").click();
      await page.close();
    },
  });
  assert.equal(immediateClose.discarded, false);
  assert.equal(immediateClose.story.steps.length, 1);
  assert.equal(immediateClose.story.steps[0].frame, "#child");
  assert.equal(immediateClose.story.steps[0].name, "Child Act");

  // A closing page can reject frameElement evaluation before Playwright
  // marks the frame detached. Use only the verified click-time snapshot.
  const closeDuringLookup = await runCaptureSession({
    url: `${base}/close-after-iframe`,
    headless: true,
    onReady: async ({ page }) => {
      const child = page.frames().find(frame => frame !== page.mainFrame());
      const closed = page.waitForEvent("close");
      child.frameElement = async () => {
        await closed;
        throw new Error("Target page, context or browser has been closed");
      };
      await page.frameLocator("#child").locator("#child-act").click();
      await page.close();
    },
  });
  assert.deepEqual(closeDuringLookup.story.steps.map(({ action, frame, name }) => [action, frame, name]), [
    ["click", "#child", "Child Act"],
  ]);

  // P2-2: out-of-bounds dblclick on documentElement causes zero ReferenceError pageerrors
  const pageErrors = [];
  await runCaptureSession({
    url: `${base}/`,
    headless: true,
    onReady: async ({ page }) => {
      page.on("pageerror", (err) => pageErrors.push(err.message));
      const client = await page.context().newCDPSession(page);
      await client.send("Input.dispatchMouseEvent", { type: "mousePressed", x: -5, y: -5, button: "left", clickCount: 1 });
      await client.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: -5, y: -5, button: "left", clickCount: 1 });
      await client.send("Input.dispatchMouseEvent", { type: "mousePressed", x: -5, y: -5, button: "left", clickCount: 2 });
      await client.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: -5, y: -5, button: "left", clickCount: 2 });
      await page.waitForTimeout(50);
      await page.locator("#__tabretake_capture_hud #save").click();
    },
  });
  assert.deepEqual(pageErrors, []);
});
