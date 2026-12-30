import assert from "node:assert/strict";
import { createServer } from "node:http";
import { after, before, test } from "node:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { recordTail, resultStep, uniqueWaitBounds, watchStatus } from "../scripts/lib/result-focus.mjs";
import { assertStoryComplete, findIncompleteSteps, incompleteStoryHint } from "../scripts/lib/story-preflight.mjs";
import {
  clickAndType, dragBy, findFirstMatchingLocator, findSystemBrowser, hover, installCursor, launchBrowser, moveAndClick, openRecordedPage, resolveLocator, selectOption,
} from "../scripts/lib/browser.mjs";

let browser;
before(async () => { browser = await launchBrowser({}); });
after(async () => { await browser?.close(); });

test("automatic results respect manual framing, short tails and uncertain announcements", async t => {
  const click = { action: "click" };
  for (const steps of [
    [{ ...click, zoom: false }], [click, { action: "focus" }], [click, { action: "waitFor", url: "/next" }],
    [{ ...click, zoom: false }, { action: "wait", ms: 100 }, { action: "waitFor", selector: "#status" }],
    [click, { action: "waitFor", selector: "#status", zoom: false }], [{ action: "press", key: "Tab" }],
  ]) assert.equal(resultStep(steps, 1200, 0.35), undefined);
  assert.equal(resultStep([click], 300, 0.35), undefined);
  assert.equal(resultStep([click, { action: "wait", ms: 500 }], 1200, 0.35), click);
  const page = await browser.newPage();
  t.after(() => page.close());
  await page.setContent('<output>Idle</output><div role="alert"></div>');
  const read = await watchStatus(page);
  assert.equal(await read(), undefined);
  await page.locator("output").evaluate(el => { el.value = "Saved"; });
  await page.locator("div").evaluate(el => { el.textContent = "Network unavailable"; });
  assert.equal(await read(), undefined);
  await page.locator("div").evaluate(el => { el.hidden = true; });
  assert.ok((await read()).width > 0);
  await page.locator("output").evaluate(el => { el.value = "Failed"; });
  assert.equal(await read(), undefined);

  const box = { x: 20, y: 30, width: 120, height: 40 };
  for (const final of [undefined, { ...box, y: 40 }, { ...box, x: -1 }]) {
    const samples = [box, final];
    assert.equal(await recordTail(page, 0, Date.now(), page.viewportSize(), async () => samples.shift()), undefined);
  }
  assert.equal(await recordTail(page, 0, Date.now(), page.viewportSize(), async () => ({ ...box, y: 5000 })), undefined);
});

test("a busy page does not lose a unique result or wait for a missing one", async t => {
  const page = await browser.newPage();
  t.after(() => page.close());
  await page.setContent('<output>Saved</output>');
  const target = page.locator("output");
  // A long task can delay the query even though the result is already visible.
  const busy = page.evaluate(() => {
    const end = performance.now() + 250;
    while (performance.now() < end) {}
  });
  const [, box] = await Promise.all([busy, uniqueWaitBounds(target)]);
  assert.ok(box.width > 0);
  await page.evaluate(() => document.body.append(document.querySelector("output").cloneNode(true)));
  assert.equal(await uniqueWaitBounds(target), undefined);
  await page.evaluate(() => document.body.replaceChildren());
  assert.equal(await uniqueWaitBounds(target), undefined);
});

test("automatic result shots skip covered or transparent wait targets", async t => {
  const page = await browser.newPage();
  t.after(() => page.close());
  await page.setContent(`<main><output>Saved</output></main><div style="position:fixed;inset:0;background:white"></div>`);
  const target = page.locator("output");
  assert.equal(await uniqueWaitBounds(target), undefined);
  await page.locator("div").evaluate(el => el.remove());
  assert.ok((await uniqueWaitBounds(target)).width > 0);
  const read = await watchStatus(page);
  await page.locator("main").evaluate(el => { el.style.opacity = "0"; });
  await target.evaluate(el => { el.value = "Updated"; });
  assert.equal(await uniqueWaitBounds(target), undefined);
  assert.equal(await read(), undefined);
});

test("clicks approach from the drag endpoint before reaching the target", async t => {
  const page = await browser.newPage({ viewport: { width: 1200, height: 400 } });
  t.after(() => page.close());
  await page.setContent(`<div style="width:200px;height:200px"></div>
    <button style="position:absolute;left:1000px;top:100px;width:100px">Go</button>
    <script>
      window.path = [];
      onmousemove = e => path.push([e.clientX, performance.now()]);
      onmousedown = () => window.down = path.length;
    </script>`);
  const end = await dragBy(page, page.locator("div"), 60, 0, 4, 0);
  await page.evaluate(() => { window.path = []; });
  await moveAndClick(page, page.locator("button"), 0);
  const points = await page.evaluate(() => window.path.slice(0, window.down));
  const xs = points.map(([x]) => x);
  assert.ok(new Set(xs).size >= 4, "expected intermediate positions before pressing");
  assert.ok(xs[0] >= end.x && xs[0] < 500);
  assert.deepEqual(xs, xs.toSorted((a, b) => a - b));
  assert.equal(xs.at(-1), 1050);
  assert.ok(points.at(-1)[1] - points[0][1] >= 200);
});

test("slow form navigation cannot submit again when the next page has the same button", async t => {
  let saves = 0;
  const server = createServer((req, res) => {
    res.setHeader("Content-Type", "text/html");
    const reply = () => res.end('<form method="post" action="/save"><button>Save</button></form>');
    if (req.method === "POST" && ++saves === 1) setTimeout(reply, 2100);
    else reply();
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const page = await browser.newPage();
  t.after(() => page.close());
  await page.goto(`http://127.0.0.1:${server.address().port}/`);
  await moveAndClick(page, page.locator("button"), 0, 10000);
  assert.equal(new URL(page.url()).pathname, "/save");
  assert.equal(saves, 1);
});

test("a timeout after dispatch is never retried as a click or forced double click", async t => {
  const page = await browser.newPage();
  t.after(() => page.close());
  await page.setContent("<button>Save</button>");
  for (const clickCount of [1, 2]) {
    const button = page.locator("button");
    const method = clickCount === 1 ? "click" : "dblclick";
    const perform = button[method].bind(button);
    let attempts = 0;
    button[method] = async opts => {
      if (opts.trial) return perform(opts);
      attempts++;
      throw Object.assign(new Error(clickCount === 1 ? "navigation timeout" : "element is not stable"),
        { name: "TimeoutError" });
    };
    await assert.rejects(moveAndClick(page, button, 0, 5000, { clickCount }), { name: "TimeoutError" });
    assert.equal(attempts, 1);
  }
});

test("a hover animation starting after a successful stability check still receives a single click", async t => {
  const page = await browser.newPage();
  t.after(() => page.close());
  await page.setContent(`<style>
    @keyframes shake { from { transform: translateX(-6px) } to { transform: translateX(6px) } }
    button.moving:hover { animation: shake 0.5s linear infinite }
  </style><button style="width:160px" onmouseenter="this.classList.add('moving')" onclick="window.hits++">Save</button>
  <script>window.hits = 0</script>`);
  const button = page.locator("button");
  await moveAndClick(page, button, 0, 3000);
  assert.equal(await page.evaluate(() => window.hits), 1);
});

test("moving iframe controls receive the requested clicks without a dwell between press and release", async t => {
  const page = await browser.newPage();
  t.after(() => page.close());
  await page.setContent('<iframe style="width:640px;height:140px"></iframe>');
  const frame = page.frames()[1];
  await frame.setContent(`<style>
    @keyframes slide { to { transform: translateX(40px) } }
    button { position:relative; left:0; width:32px; height:32px; animation:slide 1s linear infinite alternate }
    button:active { left:64px; transition:left 40ms step-end }
  </style><button>+</button>
  <script>
    window.hits = [];
    for (const type of ["click", "dblclick"]) document.querySelector("button")
      .addEventListener(type, e => window.hits.push([e.type, e.detail, e.isTrusted]));
  </script>`);
  const button = frame.locator("button");
  // Move between the DOM hit test and the compositor measurement, without
  // depending on the speed of the browser or its transport to the test runner.
  const measure = button.boundingBox.bind(button);
  let displaced = false;
  button.boundingBox = async options => {
    if (!displaced) {
      displaced = true;
      await button.evaluate(el => { el.style.marginLeft = "120px"; });
    }
    return measure(options);
  };
  await moveAndClick(page, button, 0, 5000);
  assert.ok(displaced);
  assert.deepEqual(await frame.evaluate(() => window.hits), [["click", 1, true]]);
  await moveAndClick(page, button, 0, 5000, { clickCount: 2 });
  assert.deepEqual(await frame.evaluate(() => window.hits.slice(1)), [
    ["click", 1, true], ["click", 2, true], ["dblclick", 2, true],
  ]);
});

test("a moving button lost on pointerdown fails without retrying or reporting a successful click", async t => {
  const page = await browser.newPage();
  t.after(() => page.close());
  await page.setContent(`<style>
    @keyframes pulse { to { transform: translateX(2px) } }
    button:hover { animation:pulse 0.5s linear infinite }
  </style><button onpointerdown="this.remove()">Save</button>
  <script>window.presses = 0; onpointerdown = () => window.presses++;</script>`);
  await assert.rejects(moveAndClick(page, page.locator("button"), 0, 3000), {
    code: "STEP_FAILED", clickAttempted: true, actionMayHaveExecuted: true,
  });
  assert.equal(await page.evaluate(() => window.presses), 1);
});

test("a pause in a looping iframe animation cannot skip the wait for a delayed overlay", async t => {
  const page = await browser.newPage();
  t.after(() => page.close());
  await page.setContent('<iframe></iframe><button hidden style="position:fixed;inset:0;width:100%;height:100%">Cover</button>');
  const frame = page.frames()[1];
  await frame.setContent(`<style>
    @keyframes move { to { transform:translateX(20px) } }
    button { animation:move 2s steps(2) infinite }
  </style><button onclick="parent.hits++">Pay</button>`);
  await page.evaluate(() => {
    window.hits = 0;
    document.querySelector("button").onclick = () => window.hits++;
    setTimeout(() => { document.querySelector("button").hidden = false; }, 600);
  });
  await assert.rejects(moveAndClick(page, frame.locator("button"), 0, 2600), /covered/);
  assert.equal(await page.evaluate(() => window.hits), 0);
});

test("unstable controls cannot bypass a disabled parent or an overlay at the click point", async t => {
  const page = await browser.newPage();
  t.after(() => page.close());
  for (const covered of [false, true]) {
    await page.setContent(`<style>
      @keyframes shake { from { transform: translateX(0px) } to { transform: translateX(24px) } }
      button { width: 160px; height: 40px; animation: shake 0.12s linear infinite; }
    </style><div ${covered ? "" : 'aria-disabled="true"'}><button onclick="window.hits++">Save</button></div>
    ${covered ? '<aside style="position:fixed;inset:0 auto auto 0;width:48px;height:48px;z-index:10"></aside>' : ""}
    <script>window.hits = 0;</script>`);
    const button = page.locator("button");
    await assert.rejects(moveAndClick(page, button, 0, 350, { position: { x: 10, y: 10 } }), /disabled|covered|not stable/);
    assert.equal(await page.evaluate(() => window.hits), 0, "an unsafe click was dispatched");
  }
});

test("an unstable hover fallback measures the final position before navigation", async t => {
  const page = await browser.newPage();
  t.after(() => page.close());
  await page.setContent(`<style>
    @keyframes pulse { from { transform: translateX(0px) } to { transform: translateX(0.01px) } }
    button:hover { animation: pulse 0.5s linear infinite; }
  </style><button style="position:absolute;left:40px;top:40px;width:200px;height:40px"
    onmouseenter="this.style.left='300px'"
    onclick="window.hit=event.clientX;this.remove()">Go</button>`);
  const button = page.locator("button");
  const point = await moveAndClick(page, button, 0, 3000);
  assert.equal(point.x, 400);
  assert.equal(point.x, await page.evaluate(() => window.hit));
});

test("the cursor fades when idle, wakes on click and stays visible during a drag", async t => {
  const page = await browser.newPage();
  t.after(() => page.close());
  await installCursor(page);
  await page.goto("data:text/html,<button>Play</button>");
  const cursor = page.locator("#__tabretake_cursor");
  const opacity = () => cursor.evaluate(el => getComputedStyle(el).opacity);
  await page.mouse.move(24, 20);
  await cursor.waitFor({ state: "attached" });
  await page.waitForFunction(() => getComputedStyle(document.querySelector("#__tabretake_cursor")).opacity === "0");
  await page.mouse.down();
  assert.equal(await opacity(), "1");
  await page.mouse.move(100, 90);
  await page.waitForTimeout(1150);
  assert.equal(await opacity(), "1");
  await page.mouse.up();
  await page.waitForFunction(() => getComputedStyle(document.querySelector("#__tabretake_cursor")).opacity === "0");
  await page.mouse.move(220, 180);
  assert.equal(await opacity(), "1");
});

for (const field of ["text", "name"]) {
  test(`${field} selects an exact link before a partial button`, async (t) => {
    const page = await browser.newPage();
    t.after(() => page.close());
    await page.setContent(`<!doctype html>
      <button onclick="document.querySelector('#todo').remove()">Clear completed</button>
      <a href="#completed">Completed</a>
      <div id="todo">Write release notes</div>`);

    const locator = await resolveLocator(page, { [field]: "Completed" });
    await moveAndClick(page, locator, 0);
    assert.equal(await page.locator("#todo").count(), 1, "Filtering must not clear the task");
    assert.equal(new URL(page.url()).hash, "#completed");
  });
}

test("a partial button label precedes an exact noninteractive modal heading", async (t) => {
  const page = await browser.newPage();
  t.after(() => page.close());
  await page.setContent(`<!doctype html>
    <button id="open" onclick="document.querySelector('#modal').style.opacity='1';this.dataset.opened='true'">
      <span>+</span> New project
    </button>
    <div id="modal" aria-hidden="true" style="opacity:0;pointer-events:none">
      <h2 id="heading">New project</h2>
    </div>`);
  assert.equal(await page.locator("#heading").isVisible(), true,
    "Opacity alone does not make the heading invisible to locator checks");
  const locator = await resolveLocator(page, { text: "New project" });
  assert.equal(await locator.getAttribute("id"), "open");
  await moveAndClick(page, locator, 0, 2000);
  assert.equal(await page.locator("#open").getAttribute("data-opened"), "true");
});

test("an explicit role prefers exact names and never falls back to another role", async (t) => {
  const page = await browser.newPage();
  t.after(() => page.close());
  await page.setContent(`<!doctype html>
    <button id="partial">Clear completed</button>
    <button id="exact">Completed</button>
    <a href="#other">Other</a>`);
  const exact = await resolveLocator(page, { role: "button", name: "Completed" });
  assert.equal(await exact.getAttribute("id"), "exact");
  await assert.rejects(resolveLocator(page, { role: "link", text: "Completed" }), {
    code: "TARGET_NOT_FOUND",
  });
  await page.locator("a").evaluate(element => { element.textContent = "Completed items"; });
  const partial = await resolveLocator(page, { role: "link", name: "Completed" });
  assert.equal(await partial.getAttribute("href"), "#other", "A partial match must stay within the requested role");
});

test("an explicit selector takes precedence over exact names and roles", async (t) => {
  const page = await browser.newPage();
  t.after(() => page.close());
  await page.setContent(`<!doctype html>
    <button id="chosen">Clear completed</button>
    <a href="#completed">Completed</a>`);
  const locator = await resolveLocator(page, {
    selector: "#chosen", role: "link", name: "Completed", text: "Completed",
  });
  assert.equal(await locator.getAttribute("id"), "chosen");
});

test("hidden exact matches allow visible partial matches and retain first-visible ordering", async (t) => {
  const page = await browser.newPage();
  t.after(() => page.close());
  await page.setContent(`<!doctype html>
    <a hidden href="#hidden">Completed</a>
    <button hidden>Completed tasks</button>
    <button id="first">Completed items</button>
    <button id="second">Completed projects</button>`);
  const partial = await resolveLocator(page, { text: "Completed" });
  assert.equal(await partial.getAttribute("id"), "first");
  await page.locator("#first, #second").evaluateAll(elements => {
    for (const element of elements) element.textContent = "Completed";
  });
  const exact = await resolveLocator(page, { name: "Completed" });
  assert.equal(await exact.getAttribute("id"), "first");
});

for (const location of ["visible", "below fold", "scroll container"]) {
  for (const action of ["click", "type", "hover", "drag"]) {
    test(`${action} reaches a target ${location}`, { timeout: 15000 }, async (t) => {
      const page = await browser.newPage({ viewport: { width: 640, height: 480 } });
      t.after(() => page.close());
      const tag = action === "type" ? "input" : "button";
      const margin = location === "visible" ? 16 : 1200;
      const container = location === "scroll container"
        ? "height:240px;overflow:auto" : "";
      await page.setContent(`<!doctype html>
        <div id="container" style="${container}">
          <${tag} id="target" style="display:block;margin-top:${margin}px;width:120px;height:60px"></${tag}>
          <div style="height:1000px"></div>
        </div>`);
      await page.evaluate(() => {
        const target = document.querySelector("#target");
        target.addEventListener("click", () => { target.dataset.clicked = "true"; });
        target.addEventListener("pointerenter", () => { target.dataset.hovered = "true"; });
        target.addEventListener("pointerdown", (event) => {
          const start = { x: event.clientX, y: event.clientY };
          window.addEventListener("pointerup", (end) => {
            window.dragDelta = { x: end.clientX - start.x, y: end.clientY - start.y };
          }, { once: true });
        });
      });

      const locator = await resolveLocator(page, { selector: "#target" });
      let point;
      if (action === "click") {
        point = await moveAndClick(page, locator, 0);
        assert.equal(await locator.getAttribute("data-clicked"), "true");
      } else if (action === "type") {
        point = await clickAndType(page, locator, "Release demo", 0);
        assert.equal(await locator.inputValue(), "Release demo");
      } else if (action === "hover") {
        point = await hover(page, locator, 0);
        assert.equal(await locator.getAttribute("data-hovered"), "true");
      } else {
        point = await dragBy(page, locator, 20, 12, 3, 0);
        assert.deepEqual(await page.evaluate(() => window.dragDelta), { x: 20, y: 12 });
      }

      assert.ok(point.x >= 0 && point.x < 640, "event x must be inside the recorded viewport");
      assert.ok(point.y >= 0 && point.y < 480, "event y must be inside the recorded viewport");
    });
  }
}

test("launchBrowser falls back to system chrome/msedge when bundled Chromium cannot start", async () => {
  const calls = [];
  const fakeBrowser = { close: async () => {} };
  const result = await launchBrowser({
    browser: "auto",
    launch: async (opts) => {
      calls.push(opts.channel || "chromium");
      if (opts.channel === "msedge") return fakeBrowser;
      throw new Error("missing channel");
    },
  });
  assert.equal(result, fakeBrowser);
  assert.deepEqual(calls, ["chromium", "chrome", "msedge"]);

  await assert.rejects(
    launchBrowser({ browser: "safari" }),
    /Unsupported --browser/,
  );

  await assert.rejects(
    launchBrowser({
      browser: "auto",
      launch: async ({ channel }) => {
        throw new Error(`Chromium distribution '${channel}' is not found at /missing`);
      },
    }),
    (err) => err.code === "BROWSER_MISSING" && /tabretake setup/.test(err.hint),
  );

  await assert.rejects(
    launchBrowser({
      browser: "auto",
      launch: async ({ channel }) => {
        if (channel === "chrome") throw new Error("error while loading shared libraries: libnss3.so");
        throw new Error("Chromium distribution 'msedge' is not found");
      },
    }),
    (err) => err.code === "BROWSER_DEPS_MISSING" && /--with-deps/.test(err.hint),
  );

  await assert.rejects(
    launchBrowser({
      browser: "chromium",
      launch: async () => {
        throw new Error("Executable doesn't exist at /missing/chromium");
      },
    }),
    (err) => err.code === "BROWSER_MISSING" && /Playwright Chromium is not installed/.test(err.message) && /tabretake setup/.test(err.hint),
  );

  await assert.rejects(
    launchBrowser({
      browser: "chrome",
      launch: async () => {
        throw new Error("Chromium distribution 'chrome' is not found");
      },
    }),
    (err) => err.code === "BROWSER_MISSING" && /Google Chrome/.test(err.message),
  );

  await assert.rejects(
    launchBrowser({
      browser: "auto",
      launch: async ({ channel }) => {
        if (channel === "chrome") throw new Error("EACCES permission denied");
        throw new Error("Chromium distribution 'msedge' is not found");
      },
    }),
    /EACCES permission denied/,
  );
});

test("findSystemBrowser detects installed Chrome or Edge paths across platforms", () => {
  const win = findSystemBrowser({
    platform: "win32",
    env: { LOCALAPPDATA: "C:\\Users\\Demo\\AppData\\Local" },
    exists: (p) => p.endsWith("msedge.exe"),
  });
  assert.equal(win?.channel, "msedge");

  const mac = findSystemBrowser({
    platform: "darwin",
    exists: (p) => p.includes("Google Chrome.app"),
  });
  assert.equal(mac?.channel, "chrome");

  const fromPath = findSystemBrowser({
    platform: "win32",
    env: { PATH: "D:\\Portable\\ChromeBin;C:\\Tools" },
    exists: (p) => p === "D:\\Portable\\ChromeBin\\chrome.exe",
  });
  assert.deepEqual(fromPath, { channel: "chrome", path: "D:\\Portable\\ChromeBin\\chrome.exe" });

  const edgeOnly = findSystemBrowser({
    platform: "linux",
    env: { PATH: "/custom/bin" },
    exists: (p) => p === "/custom/bin/google-chrome" || p === "/custom/bin/microsoft-edge",
    channel: "msedge",
  });
  assert.deepEqual(edgeOnly, { channel: "msedge", path: "/custom/bin/microsoft-edge" });
});

test("launchBrowser falls back to detected system executablePath when Playwright channel misses", async () => {
  const attempts = [];
  const fakeBrowser = { close: async () => {} };
  const result = await launchBrowser({
    browser: "auto",
    systemBrowser: ({ channel }) => (channel === "chrome" ? { channel: "chrome", path: "/custom/bin/google-chrome" } : null),
    launch: async (opts) => {
      attempts.push({ channel: opts.channel || null, executablePath: opts.executablePath || null });
      if (opts.executablePath === "/custom/bin/google-chrome") return fakeBrowser;
      throw new Error(`Chromium distribution '${opts.channel}' is not found at /opt/google/chrome/chrome`);
    },
  });
  assert.equal(result, fakeBrowser);
  assert.deepEqual(attempts, [
    { channel: null, executablePath: null },
    { channel: "chrome", executablePath: null },
    { channel: null, executablePath: "/custom/bin/google-chrome" },
  ]);

  const explicitAttempts = [];
  const explicit = await launchBrowser({
    browser: "msedge",
    systemBrowser: ({ channel }) => (channel === "msedge" ? { channel: "msedge", path: "/custom/bin/microsoft-edge" } : null),
    launch: async (opts) => {
      explicitAttempts.push({ channel: opts.channel || null, executablePath: opts.executablePath || null });
      if (opts.executablePath === "/custom/bin/microsoft-edge") return fakeBrowser;
      throw new Error("Chromium distribution 'msedge' is not found");
    },
  });
  assert.equal(explicit, fakeBrowser);
  assert.deepEqual(explicitAttempts, [
    { channel: "msedge", executablePath: null },
    { channel: null, executablePath: "/custom/bin/microsoft-edge" },
  ]);

  await assert.rejects(
    launchBrowser({
      browser: "chrome",
      systemBrowser: () => ({ channel: "chrome", path: "/custom/bin/google-chrome" }),
      launch: async () => {
        throw new Error("error while loading shared libraries: libnss3.so");
      },
    }),
    (err) => err.code === "BROWSER_DEPS_MISSING",
  );
});

test("openRecordedPage seeds missing Playwright ffmpeg from bundled ffmpeg and retries", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "tabretake-ffmpeg-seed-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const source = path.join(dir, "bundled-ffmpeg");
  const target = path.join(dir, "pw-cache", "ffmpeg-win64.exe");
  await writeFile(source, "ffmpeg-binary-bytes");

  let attempts = 0;
  const fakePage = { id: "page" };
  const result = await openRecordedPage({}, {}, {
    ffmpegPath: source,
    makeContext: async () => ({
      close: async () => {},
      newPage: async () => {
        attempts += 1;
        if (attempts === 1) {
          throw new Error(`Executable doesn't exist at ${target}\nVideo rendering requires ffmpeg binary.`);
        }
        return fakePage;
      },
    }),
  });
  assert.equal(attempts, 2);
  assert.equal(result.page, fakePage);
  assert.equal(await readFile(target, "utf8"), "ffmpeg-binary-bytes");

  // A concurrent process can finish seeding the cache after newPage fails.
  await writeFile(target, "concurrent install");
  attempts = 0;
  await openRecordedPage({}, {}, {
    ffmpegPath: source,
    makeContext: async () => ({
      close: async () => {},
      newPage: async () => {
        if (++attempts === 1) throw new Error(`Executable doesn't exist at ${target}\nVideo rendering requires ffmpeg binary.`);
        return fakePage;
      },
    }),
  });
  assert.equal(await readFile(target, "utf8"), "concurrent install");

  const blocked = path.join(source, "ffmpeg");
  await assert.rejects(openRecordedPage({}, {}, {
    ffmpegPath: source,
    makeContext: async () => ({
      close: async () => {},
      newPage: async () => {
        throw new Error(`Executable doesn't exist at ${blocked}\nVideo rendering requires ffmpeg binary.`);
      },
    }),
  }), (error) => error.code === "BROWSER_CACHE_UNWRITABLE" && /PLAYWRIGHT_BROWSERS_PATH/.test(error.hint));
});

test("selectOption selects by value or label and installCursor follows theme accent", async (t) => {
  const page = await browser.newPage({ viewport: { width: 640, height: 480 } });
  t.after(() => page.close());
  await installCursor(page, { accent: "#10b981" });
  await page.goto(`data:text/html,${encodeURIComponent(`<!doctype html>
    <select id="plan">
      <option value="basic">Basic Plan</option>
      <option value="pro">Pro Plan</option>
    </select>`)}`);

  const hasEmeraldRipple = await page.evaluate(() =>
    [...document.querySelectorAll("style")].some((s) => s.textContent.includes("rgba(16,185,129")),
  );
  assert.equal(hasEmeraldRipple, true);

  const locator = await resolveLocator(page, { selector: "#plan" });
  await selectOption(page, locator, "Pro Plan", 0);
  assert.equal(await locator.inputValue(), "pro");
  await selectOption(page, locator, "basic", 0);
  assert.equal(await locator.inputValue(), "basic");
});

test("installCursor follows the pointer into a cross-origin iframe and hides the top cursor", { timeout: 45000 }, async (t) => {
  const inner = `<!doctype html><body style="margin:0"><button id="go" style="margin:40px 60px">Go</button></body>`;
  const innerServer = createServer((req, res) => {
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.end(inner);
  });
  await new Promise((resolve) => innerServer.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => innerServer.close(resolve)));
  const innerUrl = `http://127.0.0.1:${innerServer.address().port}/`;

  const hostServer = createServer((req, res) => {
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.end(`<!doctype html><body style="margin:0">
      <h1 style="margin:8px">Host</h1>
      <iframe id="embed" src="${innerUrl}" style="width:400px;height:240px;border:0;display:block"></iframe>
    </body>`);
  });
  await new Promise((resolve) => hostServer.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => hostServer.close(resolve)));

  const page = await browser.newPage({ viewport: { width: 900, height: 600 } });
  t.after(() => page.close());
  await installCursor(page, { accent: "#6c5ce7" });
  await page.goto(`http://127.0.0.1:${hostServer.address().port}/`);
  await page.waitForTimeout(300);

  const childFrame = page.frames().find((frame) => frame.url().startsWith(innerUrl));
  assert.ok(childFrame, "the cross-origin iframe must be visible to Playwright");
  const topOpacity = () => page.evaluate(() => document.getElementById("__tabretake_cursor").style.opacity);
  const childCursor = () => childFrame.evaluate(() => {
    const cursor = document.getElementById("__tabretake_cursor");
    return { opacity: cursor.style.opacity, transform: cursor.style.transform };
  });

  assert.equal(await topOpacity(), "1", "the top cursor is visible before any interaction");

  const box = await page.locator("#embed").boundingBox();
  await page.mouse.move(box.x + 120, box.y + 80, { steps: 6 });
  await page.waitForTimeout(150);

  assert.equal(await topOpacity(), "0", "the top cursor hides once the pointer is over the iframe");
  const inside = await childCursor();
  assert.equal(inside.opacity, "1", "the iframe draws its own cursor");
  assert.equal(inside.transform, "translate(118px, 78px)");

  await page.mouse.down();
  await page.mouse.up();
  await page.waitForTimeout(80);
  assert.equal(
    await childFrame.evaluate(() => document.getElementById("__tabretake_ripple")?.style.left),
    "120px",
    "the click ripple is drawn inside the iframe at the pointer position",
  );

  await page.mouse.move(700, 470, { steps: 6 });
  await page.waitForTimeout(150);
  assert.equal(await topOpacity(), "1", "the top cursor returns when the pointer leaves the iframe");
  assert.equal((await childCursor()).opacity, "0", "the iframe cursor hides again");
});

test("resolveLocator waits for late-mounted and revealed targets while preserving priority and error codes", async (t) => {
  const page = await browser.newPage();
  t.after(() => page.close());
  await page.setContent(`<!doctype html>
    <div id="mount"></div>
    <button id="reveal" hidden>Reveal me</button>
    <div id="priority"></div>
    <script>
      setTimeout(() => {
        const btn = document.createElement("button");
        btn.id = "late";
        btn.textContent = "Late button";
        document.getElementById("mount").append(btn);
      }, 220);
      setTimeout(() => {
        document.getElementById("reveal").hidden = false;
      }, 220);
      setTimeout(() => {
        document.getElementById("priority").innerHTML =
          '<button id="partial">Clear completed</button><a id="exact" href="#completed">Completed</a>';
      }, 220);
    </script>`);

  const late = await resolveLocator(page, { selector: "#late" }, { timeout: 2000 });
  assert.equal(await late.getAttribute("id"), "late");

  const revealed = await resolveLocator(page, { selector: "#reveal" }, { timeout: 2000 });
  assert.equal(await revealed.getAttribute("id"), "reveal");

  const exactLink = await resolveLocator(page, { text: "Completed" }, { timeout: 2000 });
  assert.equal(await exactLink.getAttribute("id"), "exact");

  const start = Date.now();
  await assert.rejects(
    resolveLocator(page, { selector: "#never-appears" }, { timeout: 200 }),
    { code: "TARGET_NOT_FOUND" },
  );
  const elapsed = Date.now() - start;
  assert.ok(elapsed >= 160 && elapsed < 1500, `expected bounded wait around 200ms, got ${elapsed}ms`);
});

test("resolveLocator waits for within async empty list, stops fast on real ambiguity, and keeps diagnostic lookups instant", async (t) => {
  const page = await browser.newPage();
  t.after(() => page.close());
  await page.setContent(`<!doctype html>
    <ul id="rows"></ul>
    <script>
      setTimeout(() => {
        document.getElementById("rows").innerHTML =
          '<li><span>Beta</span><button data-item="Beta">Open</button></li>' +
          '<li><span>Alpha</span><button data-item="Alpha">Open</button></li>';
      }, 250);
    </script>`);

  const alphaBtn = await resolveLocator(
    page,
    { within: 'li:has-text("Alpha")', selector: "button" },
    { timeout: 2000 },
  );
  assert.equal(await alphaBtn.getAttribute("data-item"), "Alpha");

  // Duplicate matching items -> real ambiguity must stop immediately without consuming timeout.
  await page.evaluate(() => {
    document.getElementById("rows").innerHTML =
      '<li><span>Alpha</span><button>Open</button></li>' +
      '<li><span>Alpha</span><button>Open</button></li>';
  });
  let start = Date.now();
  await assert.rejects(
    resolveLocator(page, { within: 'li:has-text("Alpha")', selector: "button" }, { timeout: 5000 }),
    { code: "TARGET_AMBIGUOUS" },
  );
  assert.ok(Date.now() - start < 1500, "duplicate within items must fail immediately without waiting for timeout");

  // Single matching item with duplicate visible controls -> real ambiguity must stop immediately.
  await page.evaluate(() => {
    document.getElementById("rows").innerHTML =
      '<li><span>Alpha</span><button>Open</button><button>Open</button></li>';
  });
  start = Date.now();
  await assert.rejects(
    resolveLocator(page, { within: 'li:has-text("Alpha")', selector: "button" }, { timeout: 5000 }),
    { code: "TARGET_AMBIGUOUS" },
  );
  assert.ok(Date.now() - start < 1500, "duplicate controls inside within item must fail immediately");

  // Diagnostic helper must never wait on step.timeout when within has 0 matches.
  start = Date.now();
  const diag = await findFirstMatchingLocator(page, {
    within: 'li:has-text("Missing")',
    selector: "button",
    timeout: 5000,
  });
  assert.equal(diag, null);
  assert.ok(Date.now() - start < 1000, "diagnostic lookup must not wait for step.timeout");
});

test("selectOption waits for async options by value or label and blocks covered selects safely", async (t) => {
  const page = await browser.newPage({ viewport: { width: 640, height: 480 } });
  t.after(() => page.close());
  await page.setContent(`<!doctype html>
    <select id="plan" style="position:absolute;left:40px;top:40px;width:160px;height:36px">
      <option value="loading">Loading...</option>
    </select>
    <div id="overlay" onclick="window.overlayHits = (window.overlayHits || 0) + 1"
      style="position:fixed;inset:0;background:rgba(0,0,0,0.2);z-index:10"></div>
    <script>
      window.overlayHits = 0;
    </script>`);

  const select = page.locator("#plan");

  // Permanently covered select must reject with TimeoutError and never mutate value or click overlay.
  await page.evaluate(() => {
    const opt = document.createElement("option");
    opt.value = "pro";
    opt.textContent = "Pro Plan";
    document.getElementById("plan").append(opt);
  });
  await assert.rejects(selectOption(page, select, "pro", 0, 220), { name: "TimeoutError" });
  assert.equal(await select.inputValue(), "loading", "covered select must not change value");
  assert.equal(await page.evaluate(() => window.overlayHits), 0, "covered select must not click overlay");

  // Temporarily covered + shifted select + async option by value and label.
  await page.evaluate(() => {
    const el = document.getElementById("plan");
    el.innerHTML = '<option value="loading">Loading...</option>';
    setTimeout(() => {
      document.getElementById("overlay")?.remove();
      el.style.left = "300px";
    }, 240);
    setTimeout(() => {
      const a = document.createElement("option");
      a.value = "team";
      a.textContent = "  Team Plan  ";
      const b = document.createElement("option");
      b.value = "enterprise";
      b.textContent = "Enterprise";
      el.append(a, b);
    }, 420);
  });

  const point = await selectOption(page, select, "Team Plan", 0, 3000);
  assert.equal(await select.inputValue(), "team");
  assert.equal(point.x, 380, "selectOption should measure the final position after overlay clears");
  assert.equal(await page.evaluate(() => window.overlayHits), 0);

  // Async option by value.
  await page.evaluate(() => {
    setTimeout(() => {
      const c = document.createElement("option");
      c.value = "custom-val";
      c.textContent = "Custom Label";
      document.getElementById("plan").append(c);
    }, 220);
  });
  await selectOption(page, select, "custom-val", 0, 2000);
  assert.equal(await select.inputValue(), "custom-val");

  // Missing option after timeout still reports TARGET_NOT_FOUND.
  await assert.rejects(selectOption(page, select, "does-not-exist", 0, 200), {
    code: "TARGET_NOT_FOUND",
  });
});

test("strictTarget enforces exact unique visible targets, guards mid-wait list changes, and keeps legacy stories working", async (t) => {
  const page = await browser.newPage({ viewport: { width: 640, height: 480 } });
  t.after(() => page.close());

  // 1. Prepended duplicate Open row: fail fast with TARGET_AMBIGUOUS and zero clicks.
  await page.setContent(`<!doctype html>
    <ul id="list">
      <li><button onclick="window.hits.push('new')">Open</button></li>
      <li><button onclick="window.hits.push('original')">Open</button></li>
    </ul>
    <script>window.hits = [];</script>`);
  let start = Date.now();
  await assert.rejects(
    resolveLocator(page, { role: "button", name: "Open", strictTarget: true }, { timeout: 3000 }),
    { code: "TARGET_AMBIGUOUS" },
  );
  assert.ok(Date.now() - start < 1500, "strictTarget ambiguity must stop immediately without consuming timeout");
  assert.deepEqual(await page.evaluate(() => window.hits), []);
  assert.equal(
    await findFirstMatchingLocator(page, { role: "button", name: "Open", strictTarget: true, timeout: 3000 }),
    null,
    "diagnostic lookup must return null immediately on ambiguity",
  );
  // Legacy hand-written story without strictTarget still selects the first visible match.
  const legacyDup = await resolveLocator(page, { role: "button", name: "Open" });
  await moveAndClick(page, legacyDup, 0);
  assert.deepEqual(await page.evaluate(() => window.hits), ["new"]);

  // 2. Open all visible before late exact Open: strictTarget waits and clicks exact Open.
  await page.setContent(`<!doctype html>
    <button onclick="window.hits.push('all')">Open all</button>
    <button id="target" hidden onclick="window.hits.push('exact')">Open</button>
    <script>
      window.hits = [];
      setTimeout(() => { document.getElementById("target").hidden = false; }, 320);
    </script>`);
  const hiddenDiag = await findFirstMatchingLocator(page, { selector: "#target", strictTarget: true });
  assert.equal(await hiddenDiag?.getAttribute("id"), "target", "diagnostic lookup finds a unique hidden exact selector match");
  const exactLoc = await resolveLocator(page, { role: "button", name: "Open", strictTarget: true }, { timeout: 2000 });
  await moveAndClick(page, exactLoc, 0);
  assert.deepEqual(await page.evaluate(() => window.hits), ["exact"]);

  // When only a partial match exists and exact never appears, strictTarget returns TARGET_NOT_FOUND.
  await page.setContent(`<!doctype html>
    <button onclick="window.hits.push('all')">Open all</button>
    <script>window.hits = [];</script>`);
  assert.equal(await findFirstMatchingLocator(page, { role: "button", name: "Open", strictTarget: true }), null);
  await assert.rejects(
    resolveLocator(page, { role: "button", name: "Open", strictTarget: true }, { timeout: 180 }),
    { code: "TARGET_NOT_FOUND" },
  );
  assert.deepEqual(await page.evaluate(() => window.hits), []);
  // Legacy story without strictTarget still falls back to partial match.
  const legacyPartial = await resolveLocator(page, { role: "button", name: "Open" });
  await moveAndClick(page, legacyPartial, 0);
  assert.deepEqual(await page.evaluate(() => window.hits), ["all"]);

  // 3. Reordering + hidden duplicate: strictTarget ignores hidden copies and tracks reordered unique controls/fields.
  await page.setContent(`<!doctype html>
    <ul id="rows">
      <li hidden><button onclick="window.hits.push('hidden')">Open</button><input name="work_email" value="hidden"></li>
      <li><button onclick="window.hits.push('other')">Other</button></li>
      <li><button onclick="window.hits.push('original')">Open</button><input name="work_email"></li>
    </ul>
    <script>window.hits = [];</script>`);
  await page.evaluate(() => {
    const rows = document.getElementById("rows");
    rows.prepend(rows.lastElementChild);
  });
  const reorderedBtn = await resolveLocator(page, { role: "button", name: "Open", strictTarget: true }, { timeout: 1000 });
  await moveAndClick(page, reorderedBtn, 0);
  assert.deepEqual(await page.evaluate(() => window.hits), ["original"]);
  const uniqueField = await resolveLocator(page, { selector: 'input[name="work_email"]', strictTarget: true }, { timeout: 1000 });
  await clickAndType(page, uniqueField, "demo@example.test", 0);
  assert.equal(await uniqueField.inputValue(), "demo@example.test");
  // Unhiding the duplicate field makes strictTarget reject with TARGET_AMBIGUOUS.
  await page.evaluate(() => { document.querySelector("#rows li[hidden]").hidden = false; });
  await assert.rejects(
    resolveLocator(page, { selector: 'input[name="work_email"]', strictTarget: true }, { timeout: 1000 }),
    { code: "TARGET_AMBIGUOUS" },
  );

  // 4. Role-less name/text strictTarget rejects button+link ambiguity and rejects positional nth selectors.
  await page.setContent(`<!doctype html>
    <button>Open</button>
    <a href="#open">Open</a>
    <button id="quoted"><span>:nth-child(1)</span></button>`);
  await assert.rejects(
    resolveLocator(page, { name: "Open", strictTarget: true }, { timeout: 500 }),
    { code: "TARGET_AMBIGUOUS" },
  );
  for (const selector of ["article:nth-of-type(1) button", "div:nth-child(1) > button", "button >> nth=0", ":nth-match(button, 1)"]) {
    await assert.rejects(
      resolveLocator(page, { selector, strictTarget: true }, { timeout: 500 }),
      { code: "TARGET_AMBIGUOUS" },
      `positional selector ${selector} must fail under strictTarget`,
    );
  }
  const quotedLoc = await resolveLocator(page, { selector: 'button:has(span:text-is(":nth-child(1)"))', strictTarget: true }, { timeout: 500 });
  assert.equal(await quotedLoc.getAttribute("id"), "quoted");

  // 5. List changes while waiting for a disabled target:
  // 5a) Prepended duplicate while original is disabled -> TARGET_AMBIGUOUS and zero clicks.
  await page.setContent(`<!doctype html>
    <ul id="u"><li><button id="orig" disabled onclick="window.hits.push('original')">Open</button></li></ul>
    <script>
      window.hits = [];
      setTimeout(() => {
        const li = document.createElement("li");
        li.innerHTML = '<button onclick="window.hits.push(\\'new\\')">Open</button>';
        document.getElementById("u").prepend(li);
      }, 180);
      setTimeout(() => { document.getElementById("orig").disabled = false; }, 600);
    </script>`);
  const disabledStrict = await resolveLocator(page, { role: "button", name: "Open", strictTarget: true }, { timeout: 2000 });
  await assert.rejects(moveAndClick(page, disabledStrict, 0, 2000), { code: "TARGET_AMBIGUOUS" });
  assert.deepEqual(await page.evaluate(() => window.hits), [], "duplicate appearing during disabled wait must produce zero clicks");

  // 5b) Hidden duplicate becoming visible while original is disabled -> TARGET_AMBIGUOUS and zero clicks.
  await page.setContent(`<!doctype html>
    <ul id="u">
      <li id="dup" hidden><button onclick="window.hits.push('dup')">Open</button></li>
      <li><button id="orig" disabled onclick="window.hits.push('original')">Open</button></li>
    </ul>
    <script>
      window.hits = [];
      setTimeout(() => { document.getElementById("dup").hidden = false; }, 180);
    </script>`);
  const hiddenThenDup = await resolveLocator(page, { role: "button", name: "Open", strictTarget: true }, { timeout: 2000 });
  await assert.rejects(moveAndClick(page, hiddenThenDup, 0, 2000), { code: "TARGET_AMBIGUOUS" });
  assert.deepEqual(await page.evaluate(() => window.hits), []);

  // 5c) List reorders while disabled (target remains unique) -> clicks original at its new position.
  await page.setContent(`<!doctype html>
    <ul id="u" style="list-style:none;padding:0;margin:0">
      <li id="orig-row"><button id="orig" disabled style="height:40px" onclick="window.hits.push('original')">Open</button></li>
      <li id="other-row"><button style="height:80px">Other</button></li>
    </ul>
    <script>
      window.hits = [];
      setTimeout(() => {
        const u = document.getElementById("u");
        u.append(document.getElementById("orig-row"));
      }, 150);
      setTimeout(() => { document.getElementById("orig").disabled = false; }, 320);
    </script>`);
  const reorderedDisabled = await resolveLocator(page, { role: "button", name: "Open", strictTarget: true }, { timeout: 2000 });
  const clickPt = await moveAndClick(page, reorderedDisabled, 0, 2000);
  assert.deepEqual(await page.evaluate(() => window.hits), ["original"]);
  assert.ok(clickPt.y >= 80, `expected updated click coordinate after reorder, got y=${clickPt.y}`);

  // 5d) Duplicate select appearing while waiting for async option -> TARGET_AMBIGUOUS immediately.
  await page.setContent(`<!doctype html>
    <div id="host"><select name="plan"><option value="loading">Loading</option></select></div>
    <script>
      setTimeout(() => {
        const dup = document.createElement("select");
        dup.name = "plan";
        dup.innerHTML = '<option value="pro">Pro</option>';
        document.getElementById("host").append(dup);
      }, 160);
    </script>`);
  const strictSelect = await resolveLocator(page, { selector: 'select[name="plan"]', strictTarget: true }, { timeout: 2000 });
  start = Date.now();
  await assert.rejects(selectOption(page, strictSelect, "pro", 0, 3000), { code: "TARGET_AMBIGUOUS" });
  assert.ok(Date.now() - start < 1500, "selectOption ambiguity must stop fast without waiting for full timeout");
});

test("clickAndType fails safely on focus loss without leaking characters across main page, iframes, special chars, and formatting controls", { timeout: 45000 }, async (t) => {
  const page = await browser.newPage({ viewport: { width: 640, height: 480 } });
  t.after(() => page.close());

  // 1. Main page: focus stolen after 2 chars -> STEP_FAILED, zero leak into #other.
  await page.setContent(`<!doctype html>
    <label>Title<input id="title" oninput="if(this.value.length===2)document.querySelector('#other').focus()"></label>
    <input id="other">`);
  await assert.rejects(clickAndType(page, page.locator("#title"), "abcdef", 0), { code: "STEP_FAILED" });
  assert.equal(await page.locator("#title").inputValue(), "ab");
  assert.equal(await page.locator("#other").inputValue(), "", "remaining characters must never leak into #other");

  // 2. Focus stolen immediately on focus (before first char) -> zero leak into #other.
  await page.setContent(`<!doctype html>
    <input id="title" onfocus="document.querySelector('#other').focus()">
    <input id="other">`);
  await assert.rejects(clickAndType(page, page.locator("#title"), "abcdef", 0), { code: "STEP_FAILED" });
  assert.equal(await page.locator("#title").inputValue(), "");
  assert.equal(await page.locator("#other").inputValue(), "");

  // 3. Auto-advance on the FINAL character (nothing left to type) succeeds without false failure.
  await page.setContent(`<!doctype html>
    <input id="month" oninput="if(this.value.length===2)document.querySelector('#year').focus()">
    <input id="year">
    <input id="cjk-auto" oninput="if(this.value.length===2)document.querySelector('#cjk-next').focus()">
    <input id="cjk-next">
    <input id="digits">
    <script>
      document.getElementById("digits").addEventListener("keydown", (event) => {
        if (event.key.length === 1 && !/\\d/.test(event.key)) event.preventDefault();
      });
    </script>`);
  await clickAndType(page, page.locator("#month"), "12", 0);
  assert.equal(await page.locator("#month").inputValue(), "12");
  assert.equal(await page.locator("#year").inputValue(), "");
  await clickAndType(page, page.locator("#cjk-auto"), "甲乙", 0);
  assert.equal(await page.locator("#cjk-auto").inputValue(), "甲乙");
  assert.equal(await page.locator("#cjk-next").inputValue(), "");
  await clickAndType(page, page.locator("#digits"), "1a2b", 0);
  assert.equal(await page.locator("#digits").inputValue(), "12");

  // 3b. keydown focus steal during dispatch (exact repro: a.onkeydown -> b.focus() on 'c') blocks 'c' from leaking on both 'abc' and 'abcdef', and cleans up temporary listeners.
  for (const sample of ["abc", "abcdef"]) {
    await page.setContent(`<!doctype html>
      <input id="a">
      <input id="b">
      <script>(() => {
        window.bInputs = 0;
        const a = document.getElementById("a");
        const b = document.getElementById("b");
        a.onkeydown = (e) => { if (e.key === "c") b.focus(); };
        b.addEventListener("input", () => { window.bInputs += 1; });
      })();</script>`);
    await assert.rejects(clickAndType(page, page.locator("#a"), sample, 0), { code: "STEP_FAILED" });
    assert.equal(await page.locator("#a").inputValue(), "ab", `input #a for ${sample}`);
    assert.equal(await page.locator("#b").inputValue(), "", `input #b must have zero leaked chars for ${sample}`);
    assert.equal(await page.evaluate(() => window.bInputs), 0, `input #b must receive zero input events for ${sample}`);
    // Verify temporary beforeinput/keypress/keyup guards were removed cleanly after failure.
    await clickAndType(page, page.locator("#b"), "xyz", 0);
    assert.equal(await page.locator("#b").inputValue(), "xyz", "subsequent typing into #b must work after guard cleanup");
  }

  // 3c. Shadow DOM keydown focus steal -> zero leak into sibling shadow input and clean guard disposal.
  await page.setContent(`<!doctype html><div id="host"></div><script>(() => {
    const root = document.getElementById("host").attachShadow({ mode: "open" });
    root.innerHTML = '<input id="sa"><input id="sb">';
    const sa = root.getElementById("sa");
    const sb = root.getElementById("sb");
    sa.onkeydown = (e) => { if (e.key === "c") sb.focus(); };
  })();</script>`);
  await assert.rejects(clickAndType(page, page.locator("#sa"), "abc", 0), { code: "STEP_FAILED" });
  assert.equal(await page.locator("#sa").inputValue(), "ab");
  assert.equal(await page.locator("#sb").inputValue(), "");
  await clickAndType(page, page.locator("#sb"), "ok", 0);
  assert.equal(await page.locator("#sb").inputValue(), "ok");

  // 4. Blur or disable mid-typing -> STEP_FAILED immediately.
  await page.setContent(`<!doctype html>
    <input id="blur-field" oninput="if(this.value.length===2)this.blur()">
    <input id="disable-field" oninput="if(this.value.length===2)this.disabled=true">`);
  await assert.rejects(clickAndType(page, page.locator("#blur-field"), "abcdef", 0), { code: "STEP_FAILED" });
  assert.equal(await page.locator("#blur-field").inputValue(), "ab");
  await assert.rejects(clickAndType(page, page.locator("#disable-field"), "abcdef", 0), { code: "STEP_FAILED" });
  assert.equal(await page.locator("#disable-field").inputValue(), "ab");

  // 5. Async focus steal during non-ASCII typing (CJK) -> zero leak into #other.
  await page.setContent(`<!doctype html>
    <input id="cjk" oninput="if(this.value.length===2)setTimeout(()=>document.querySelector('#other').focus(),10)">
    <input id="other">`);
  await assert.rejects(clickAndType(page, page.locator("#cjk"), "甲乙丙丁", 0), { code: "STEP_FAILED" });
  assert.equal(await page.locator("#cjk").inputValue(), "甲乙");
  assert.equal(await page.locator("#other").inputValue(), "", "non-ASCII characters must not leak into #other");

  // 6. Normal typing, special characters, multiline textarea, formatting input, contenteditable beforeinput, and typing cadence.
  await page.setContent(`<!doctype html>
    <input id="special">
    <textarea id="multi"></textarea>
    <input id="phone">
    <div id="ed" contenteditable="true" role="textbox" style="min-height:24px;border:1px solid #ccc"></div>
    <script>
      document.getElementById("phone").addEventListener("input", (event) => {
        const digits = event.target.value.replace(/\\D/g, "").slice(0, 10);
        event.target.value = digits.length > 6
          ? "(" + digits.slice(0, 3) + ") " + digits.slice(3, 6) + "-" + digits.slice(6)
          : digits.length > 3 ? "(" + digits.slice(0, 3) + ") " + digits.slice(3) : digits;
      });
      const ed = document.getElementById("ed");
      ed.addEventListener("beforeinput", (event) => {
        if (event.inputType !== "insertText" || event.data === null) return;
        event.preventDefault();
        ed.textContent += event.data;
      });
    </script>`);
  const specialSample = 'A+B "100%" !@#$_[]{}<>?/\\~` 中文 🚀';
  const startSpecial = Date.now();
  await clickAndType(page, page.locator("#special"), specialSample, 0);
  const specialElapsed = Date.now() - startSpecial;
  assert.equal(await page.locator("#special").inputValue(), specialSample);
  assert.ok(specialElapsed >= 900, `typing cadence should remain paced (~45ms/char), got ${specialElapsed}ms`);

  await clickAndType(page, page.locator("#multi"), "Line 1\nLine 2", 0);
  assert.equal(await page.locator("#multi").inputValue(), "Line 1\nLine 2");

  await clickAndType(page, page.locator("#phone"), "4155550199", 0);
  assert.equal(await page.locator("#phone").inputValue(), "(415) 555-0199");

  await clickAndType(page, page.locator("#ed"), "Custom editor", 0);
  assert.equal(await page.locator("#ed").textContent(), "Custom editor");

  // 7. Cross-origin and same-origin iframes: normal typing works; focus theft inside iframe, iframe->host, host->iframe, and iframe->sibling all fail with zero leak.
  const crossServer = createServer((req, res) => {
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.end(`<!doctype html>
      <input id="xo-ok">
      <input id="xo-steal" oninput="if(this.value.length===2)document.querySelector('#xo-other').focus()">
      <input id="xo-kd">
      <input id="xo-other">
      <input id="xo-post" oninput="if(this.value.length===2)window.parent.postMessage('steal-focus','*')">
      <script>
        document.getElementById("xo-kd").onkeydown = (e) => { if (e.key === "c") document.getElementById("xo-other").focus(); };
      </script>`);
  });
  await new Promise((resolve) => crossServer.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => crossServer.close(resolve)));
  const crossUrl = `http://127.0.0.1:${crossServer.address().port}/`;

  const hostServer = createServer((req, res) => {
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    if (req.url === "/frame-a") {
      res.end(`<!doctype html>
        <input id="a-to-host" oninput="if(this.value.length===2)window.top.document.querySelector('#host-other').focus()">
        <input id="a-kd-host">
        <input id="a-to-sib" oninput="if(this.value.length===2)window.top.document.querySelector('#frame-b').contentDocument.querySelector('#b-other').focus()">
        <script>
          document.getElementById("a-kd-host").onkeydown = (e) => { if (e.key === "c") window.top.document.querySelector("#host-other").focus(); };
        </script>`);
      return;
    }
    if (req.url === "/frame-b") {
      res.end(`<!doctype html><input id="b-other">`);
      return;
    }
    res.end(`<!doctype html>
      <input id="host-title" oninput="if(this.value.length===2)document.querySelector('#frame-b').contentDocument.querySelector('#b-other').focus()">
      <input id="host-kd">
      <input id="host-other">
      <iframe id="frame-a" src="/frame-a" style="width:280px;height:80px;border:0"></iframe>
      <iframe id="frame-b" src="/frame-b" style="width:280px;height:60px;border:0"></iframe>
      <iframe id="frame-xo" src="${crossUrl}" style="width:280px;height:100px;border:0"></iframe>
      <script>
        document.getElementById("host-kd").onkeydown = (e) => { if (e.key === "c") document.querySelector("#frame-b").contentDocument.querySelector("#b-other").focus(); };
        window.addEventListener("message", (event) => {
          if (event.data === "steal-focus") document.querySelector("#host-other").focus();
        });
      </script>`);
  });
  await new Promise((resolve) => hostServer.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => hostServer.close(resolve)));

  await page.goto(`http://127.0.0.1:${hostServer.address().port}/`);

  // Cross-origin iframe normal typing (including special chars).
  const xoFrame = page.frameLocator("#frame-xo");
  await clickAndType(page, xoFrame.locator("#xo-ok"), "XO +1 中文", 0);
  assert.equal(await xoFrame.locator("#xo-ok").inputValue(), "XO +1 中文");

  // Cross-origin iframe internal focus steal (oninput and onkeydown).
  await assert.rejects(clickAndType(page, xoFrame.locator("#xo-steal"), "abcdef", 0), { code: "STEP_FAILED" });
  assert.equal(await xoFrame.locator("#xo-steal").inputValue(), "ab");
  assert.equal(await xoFrame.locator("#xo-other").inputValue(), "");
  await assert.rejects(clickAndType(page, xoFrame.locator("#xo-kd"), "abc", 0), { code: "STEP_FAILED" });
  assert.equal(await xoFrame.locator("#xo-kd").inputValue(), "ab");
  assert.equal(await xoFrame.locator("#xo-other").inputValue(), "");

  // Cross-origin iframe -> host focus steal via postMessage.
  await assert.rejects(clickAndType(page, xoFrame.locator("#xo-post"), "abcdef", 0), { code: "STEP_FAILED" });
  assert.equal(await page.locator("#host-other").inputValue(), "");

  // Same-origin iframe -> host focus steal (oninput and onkeydown on final char).
  const frameA = page.frameLocator("#frame-a");
  await assert.rejects(clickAndType(page, frameA.locator("#a-to-host"), "abcdef", 0), { code: "STEP_FAILED" });
  assert.equal(await frameA.locator("#a-to-host").inputValue(), "ab");
  assert.equal(await page.locator("#host-other").inputValue(), "");
  await assert.rejects(clickAndType(page, frameA.locator("#a-kd-host"), "abc", 0), { code: "STEP_FAILED" });
  assert.equal(await frameA.locator("#a-kd-host").inputValue(), "ab");
  assert.equal(await page.locator("#host-other").inputValue(), "");

  // Same-origin iframe -> sibling iframe focus steal.
  const frameB = page.frameLocator("#frame-b");
  await assert.rejects(clickAndType(page, frameA.locator("#a-to-sib"), "abcdef", 0), { code: "STEP_FAILED" });
  assert.equal(await frameA.locator("#a-to-sib").inputValue(), "ab");
  assert.equal(await frameB.locator("#b-other").inputValue(), "");

  // Host -> iframe focus steal (oninput and onkeydown on final char).
  await assert.rejects(clickAndType(page, page.locator("#host-title"), "abcdef", 0), { code: "STEP_FAILED" });
  assert.equal(await page.locator("#host-title").inputValue(), "ab");
  assert.equal(await frameB.locator("#b-other").inputValue(), "");
  await assert.rejects(clickAndType(page, page.locator("#host-kd"), "abc", 0), { code: "STEP_FAILED" });
  assert.equal(await page.locator("#host-kd").inputValue(), "ab");
  assert.equal(await frameB.locator("#b-other").inputValue(), "");
  // Verify guards across frames were cleaned up so typing in both host and iframe works afterward.
  await clickAndType(page, frameB.locator("#b-other"), "clean", 0);
  assert.equal(await frameB.locator("#b-other").inputValue(), "clean");
});

test("story-preflight identifies within:null, manual placeholders, strictTarget positional, and legacy li/tr positional selectors without false positives", () => {
  const normalStory = {
    url: "https://example.com",
    steps: [
      { action: "click", selector: "div:nth-child(2) > button" },
      { action: "click", selector: "button >> nth=0" },
      { action: "click", selector: 'button:has(span:text-is(":nth-child(1)"))', strictTarget: true },
      { action: "click", selector: 'button:has(span:text-is("li:nth-of-type(1)"))' },
      { action: "click", frame: "iframe:nth-of-type(2)", role: "button", name: "Save", strictTarget: true },
      { action: "click", within: 'li:has-text("Alpha")', role: "button", name: "Open", strictTarget: true },
      { action: "click", within: 'section:has-text("Alpha")', selector: "li:nth-of-type(1) > button" },
      { action: "focus", selector: "#status", matchText: "Saved successfully" },
    ],
  };
  assert.deepEqual(findIncompleteSteps(normalStory), []);
  assert.equal(assertStoryComplete(normalStory, "normal.json"), normalStory);
  assert.deepEqual(findIncompleteSteps(null), []);
  assert.deepEqual(findIncompleteSteps({}), []);

  const draftStory = {
    url: "https://example.com",
    steps: [
      { action: "click", selector: "#safe-first" },
      { action: "click", within: null, role: "button", name: "Row Action" },
      {
        action: "focus",
        within: null,
        selector: "#doc",
        matchText: "Manual step required: replace this placeholder with an upload step and pass --allow-upload before replay",
      },
      { action: "focus", selector: "#day", matchText: "Manual step required: native date input changed during capture" },
      { action: "click", selector: "article:nth-of-type(1) button", strictTarget: true },
      { action: "click", within: "li:nth-last-child(1)", selector: "button", strictTarget: true },
      { action: "click", selector: "button >> nth=0", strictTarget: true },
      { action: "click", selector: ":nth-match(button, 1)", strictTarget: true },
      { action: "click", selector: "ul > li:nth-of-type(1) > button" },
      { action: "click", selector: "tbody > tr.item:nth-of-type(2) > td > button" },
    ],
  };
  const found = findIncompleteSteps(draftStory);
  assert.deepEqual(found.map((entry) => entry.index), [1, 2, 3, 4, 5, 6, 7, 8, 9]);
  for (const entry of found) {
    assert.deepEqual(Object.keys(entry).sort(), ["index", "step"]);
    assert.equal(entry.step, draftStory.steps[entry.index]);
  }
  const hint = incompleteStoryHint("draft.json", found);
  assert.match(hint, /--allow-upload/);
  assert.match(hint, /within: null/);
  assert.match(hint, /strictTarget/);
  assert.match(hint, /li\/tr :nth-of-type/);
  assert.match(hint, /Story saved: "draft\.json"/);
  assert.doesNotMatch(hint, /Retry:|tabretake (?:run|record|preview)/i);

  assert.throws(
    () => assertStoryComplete(draftStory, "draft.json"),
    (error) => {
      assert.equal(error.code, "CAPTURE_INCOMPLETE");
      assert.deepEqual(error.step, { index: 1, action: "click", path: "/steps/1" });
      assert.equal(error.recovery, undefined);
      assert.equal(error.hint, hint);
      return true;
    },
  );

  // Manual placeholder diagnostics distinguish iframe, native input, upload, custom, and mixed cases accurately.
  const iframeStep = {
    action: "focus",
    within: null,
    selector: "#act",
    matchText: "Manual step required: iframe click (Act) skipped automatic targeting because its iframe selector could not be resolved reliably; set frame and restore this step before replay",
  };
  const uploadStep = {
    action: "focus",
    within: null,
    selector: "#doc",
    matchText: "Manual step required: replace this placeholder with an upload step and pass --allow-upload before replay",
  };
  const nativeStep = {
    action: "focus",
    selector: "#day",
    matchText: "Manual step required: native date input changed during capture; replace this step before replay",
  };
  const customStep = {
    action: "focus",
    selector: "#custom",
    matchText: "Manual step required: custom interaction",
  };
  const placeholderCases = [
    {
      name: "iframe-only",
      steps: [iframeStep],
      msgMatch: /unresolved iframe interaction/i,
      msgNotMatch: /unsupported native input|file upload/i,
      hintMatch: /frame selector/i,
      hintNotMatch: /--allow-upload/,
    },
    {
      name: "iframe+upload",
      steps: [iframeStep, uploadStep],
      msgMatch: /unresolved iframe interaction and file upload/i,
      msgNotMatch: /unsupported native input/i,
      hintMatch: /frame selector[\s\S]*--allow-upload/i,
    },
    {
      name: "iframe+native",
      steps: [iframeStep, nativeStep],
      msgMatch: /unresolved iframe interaction and unsupported native input/i,
      msgNotMatch: /file upload/i,
      hintMatch: /frame selector/i,
      hintNotMatch: /--allow-upload/,
    },
    {
      name: "iframe+native+upload",
      steps: [iframeStep, nativeStep, uploadStep],
      msgMatch: /unresolved iframe interaction, unsupported native input, and file upload/i,
      hintMatch: /frame selector[\s\S]*--allow-upload/i,
    },
    {
      name: "iframe+within-null",
      steps: [iframeStep, { action: "click", role: "button", name: "Delete", within: null }],
      msgMatch: /incomplete step\(s\) requiring manual completion/i,
      msgNotMatch: /unsupported native input|file upload/i,
      hintMatch: /frame selector[\s\S]*within: null/i,
      hintNotMatch: /--allow-upload/,
    },
    {
      name: "upload-only",
      steps: [uploadStep],
      msgMatch: /for file upload/i,
      msgNotMatch: /unresolved iframe|unsupported native input/i,
      hintMatch: /--allow-upload/,
      hintNotMatch: /frame selector/i,
    },
    {
      name: "native-only",
      steps: [nativeStep],
      msgMatch: /for unsupported native input/i,
      msgNotMatch: /unresolved iframe|file upload/i,
      hintNotMatch: /--allow-upload|frame selector/i,
    },
    {
      name: "custom-only",
      steps: [customStep],
      msgMatch: /manual placeholder step\(s\) requiring manual completion/i,
      msgNotMatch: /unresolved iframe|unsupported native input|file upload/i,
      hintNotMatch: /--allow-upload|frame selector/i,
    },
  ];
  for (const tc of placeholderCases) {
    assert.throws(
      () => assertStoryComplete({ url: "https://example.com", steps: tc.steps }, `${tc.name}.json`),
      (error) => {
        assert.equal(error.code, "CAPTURE_INCOMPLETE", tc.name);
        assert.equal(error.recovery, undefined, tc.name);
        if (tc.msgMatch) assert.match(error.message, tc.msgMatch, `${tc.name} message`);
        if (tc.msgNotMatch) assert.doesNotMatch(error.message, tc.msgNotMatch, `${tc.name} message`);
        if (tc.hintMatch) assert.match(error.hint, tc.hintMatch, `${tc.name} hint`);
        if (tc.hintNotMatch) assert.doesNotMatch(error.hint, tc.hintNotMatch, `${tc.name} hint`);
        assert.doesNotMatch(error.hint, /Retry:|tabretake (?:run|record|preview)/i, `${tc.name} hint`);
        return true;
      },
    );
  }
});

test("browser action helpers distinguish pre-action, may-have-executed, and executed failure states and avoid trial click side effects", async (t) => {
  const page = await browser.newPage({ viewport: { width: 640, height: 480 } });
  t.after(() => page.close());

  // 1. Covered target before pointer move -> neither actionMayHaveExecuted nor actionExecuted, and 0 mouseenter / window clicks.
  await page.setContent(`<!doctype html>
    <button id="btn" onmouseenter="window.enters++" style="position:absolute;left:20px;top:20px;width:120px;height:40px">Save</button>
    <input id="inp" onmouseenter="window.enters++" style="position:absolute;left:20px;top:80px;width:120px;height:30px">
    <select id="sel" onmouseenter="window.enters++" style="position:absolute;left:20px;top:130px;width:120px;height:30px"><option value="a">A</option></select>
    <div id="cover" style="position:fixed;inset:0;z-index:10;background:rgba(0,0,0,0.2)">Cover</div>
    <script>
      window.enters = 0;
      window.winClicks = 0;
      window.addEventListener("click", () => { window.winClicks++; }, true);
    </script>`);
  for (const action of [
    () => moveAndClick(page, page.locator("#btn"), 0, 180),
    () => clickAndType(page, page.locator("#inp"), "abc", 0, 180),
    () => selectOption(page, page.locator("#sel"), "a", 0, 180),
    () => dragBy(page, page.locator("#btn"), 30, 0, 4, 0, 180),
    () => hover(page, page.locator("#btn"), 0, 180),
  ]) {
    await assert.rejects(action(), (err) => {
      assert.equal(err.name, "TimeoutError");
      assert.equal(err.clickAttempted, undefined);
      assert.equal(err.actionMayHaveExecuted, undefined);
      assert.equal(err.actionExecuted, undefined);
      return true;
    });
  }
  assert.equal(await page.evaluate(() => window.enters), 0, "pre-covered targets must not receive mouseenter");
  assert.equal(await page.evaluate(() => window.winClicks), 0, "pre-covered targets must not trigger window capture clicks");

  // 2. Dispatch timeout in moveAndClick / selectOption -> actionMayHaveExecuted:true, single attempt.
  await page.setContent(`<!doctype html>
    <button id="btn">Save</button>
    <select id="sel"><option value="a">A</option></select>`);
  const btn = page.locator("#btn");
  let clickAttempts = 0;
  btn.click = async () => {
    clickAttempts += 1;
    throw Object.assign(new Error("post timeout"), { name: "TimeoutError" });
  };
  await assert.rejects(moveAndClick(page, btn, 0, 3000), (err) => {
    assert.equal(err.name, "TimeoutError");
    assert.equal(err.clickAttempted, true);
    assert.equal(err.actionMayHaveExecuted, true);
    return true;
  });
  assert.equal(clickAttempts, 1);

  // Strict ambiguity BEFORE pointer move stays safe (actionMayHaveExecuted === undefined).
  await page.setContent(`<button class="dup">Save</button><button class="dup">Save</button>`);
  await assert.rejects(moveAndClick(page, page.locator(".dup"), 0, 500), (err) => {
    assert.equal(err.code, "TARGET_AMBIGUOUS");
    assert.equal(err.actionMayHaveExecuted, undefined);
    return true;
  });

  // Strict ambiguity AFTER pointer move (mouseenter appended duplicate) marks actionMayHaveExecuted:true.
  await page.mouse.move(0, 0);
  await page.setContent(`<div id="host" style="padding:120px 0 0 120px"><button class="dup" onmouseenter="if(!this.dataset.d){this.dataset.d='1';document.getElementById('host').insertAdjacentHTML('beforeend','<button class=dup>Save</button>');}">Save</button></div>`);
  await assert.rejects(moveAndClick(page, page.locator(".dup"), 0, 1500), (err) => {
    assert.equal(err.code, "TARGET_AMBIGUOUS");
    assert.equal(err.actionMayHaveExecuted, true);
    return true;
  });

  await page.setContent(`<select id="sel"><option value="a">A</option></select>`);
  const sel = page.locator("#sel");
  sel.selectOption = async () => {
    throw Object.assign(new Error("select timeout"), { name: "TimeoutError" });
  };
  await assert.rejects(selectOption(page, sel, "a", 0, 3000), (err) => {
    assert.equal(err.name, "TimeoutError");
    assert.equal(err.actionMayHaveExecuted, true);
    return true;
  });

  // 3. clickAndType focus loss -> actionExecuted:true + safeMessage:true; strict violation on fill after onfocus -> TARGET_AMBIGUOUS + actionExecuted:true.
  await page.setContent(`<!doctype html>
    <input id="a" oninput="if(this.value.length===1)document.getElementById('b').focus()">
    <input id="b">`);
  await assert.rejects(clickAndType(page, page.locator("#a"), "abc", 0), (err) => {
    assert.equal(err.code, "STEP_FAILED");
    assert.equal(err.safeMessage, true);
    assert.equal(err.actionExecuted, true);
    assert.match(err.message, /lost focus/i);
    return true;
  });

  await page.setContent(`<!doctype html>
    <div id="host"><input class="field" onfocus="if(!this.dataset.f){this.dataset.f='1';window.focused=(window.focused||0)+1;document.getElementById('host').insertAdjacentHTML('beforeend','<input class=field>')}"></div>`);
  await assert.rejects(clickAndType(page, page.locator("input.field"), "hello", 0), (err) => {
    assert.equal(err.code, "TARGET_AMBIGUOUS");
    assert.equal(err.actionExecuted, true);
    return true;
  });
  assert.equal(await page.evaluate(() => window.focused), 1);

  await page.setContent(`<!doctype html><input id="late-input" value="old">`);
  const lateInput = page.locator("#late-input");
  const click = lateInput.click.bind(lateInput);
  let focused = false;
  lateInput.click = async (options) => {
    await click(options);
    focused = await lateInput.evaluate(el => el === document.activeElement);
    // Return a successful click after the original budget expires. Don't race
    // Playwright's own click timeout by blocking the browser's event loop.
    await page.waitForTimeout(options.timeout);
  };
  await clickAndType(page, lateInput, "typed-ok", 0, 1800);
  assert.equal(focused, true);
  assert.equal(await lateInput.inputValue(), "typed-ok");

  // 4. Pointer approach triggering mouseenter + mask timeout marks actionMayHaveExecuted:true across hover/type/select/drag.
  // Leave enough time to reach mouseenter before the overlay causes the timeout.
  const maskTimeout = 1500;
  for (const [label, html, runAction] of [
    ["hover", `<button id="t" onmouseenter="window.m=(window.m||0)+1;document.getElementById('mask').style.display='block'">H</button><div id="mask" style="display:none;position:fixed;inset:0;z-index:10">M</div>`, (p) => hover(p, p.locator("#t"), 0, maskTimeout)],
    ["type", `<input id="t" onmouseenter="window.m=(window.m||0)+1;document.getElementById('mask').style.display='block'"><div id="mask" style="display:none;position:fixed;inset:0;z-index:10">M</div>`, (p) => clickAndType(p, p.locator("#t"), "x", 0, maskTimeout)],
    ["select", `<select id="t" onmouseenter="window.m=(window.m||0)+1;document.getElementById('mask').style.display='block'"><option value="a">A</option></select><div id="mask" style="display:none;position:fixed;inset:0;z-index:10">M</div>`, (p) => selectOption(p, p.locator("#t"), "a", 0, maskTimeout)],
    ["drag", `<button id="t" onmouseenter="window.m=(window.m||0)+1;document.getElementById('mask').style.display='block'">D</button><div id="mask" style="display:none;position:fixed;inset:0;z-index:10">M</div>`, (p) => dragBy(p, p.locator("#t"), 20, 0, 4, 0, maskTimeout)],
  ]) {
    const p = await browser.newPage({ viewport: { width: 480, height: 320 } });
    try {
      await p.setContent(html);
      await assert.rejects(runAction(p), (err) => {
        assert.equal(err.name, "TimeoutError", `${label} expected TimeoutError`);
        assert.equal(err.actionMayHaveExecuted, true, `${label} must mark actionMayHaveExecuted after mouseenter`);
        return true;
      });
      assert.equal(await p.evaluate(() => window.m), 1, `${label} mouseenter should fire once`);
    } finally {
      await p.close();
    }
  }

  // 5. Window capture click listener targets: no spurious trial clicks on any helper.
  const expectedTargetClicks = {
    moveAndClick: ["go"],
    clickAndType: ["inp"],
    selectOption: [],
    hover: [],
    dragBy: [],
  };
  for (const [name, runAction] of [
    ["moveAndClick", (p) => moveAndClick(p, p.locator("#go"), 0, 2000)],
    ["clickAndType", (p) => clickAndType(p, p.locator("#inp"), "ok", 0, 2000)],
    ["selectOption", (p) => selectOption(p, p.locator("#sel"), "b", 0, 2000)],
    ["hover", (p) => hover(p, p.locator("#go"), 0, 2000)],
    ["dragBy", (p) => dragBy(p, p.locator("#go"), 80, 0, 3, 0, 2000)],
  ]) {
    const p = await browser.newPage({ viewport: { width: 480, height: 320 } });
    try {
      await p.setContent(`<!doctype html>
        <button id="go" style="width:40px;height:24px">Go</button>
        <input id="inp">
        <select id="sel"><option value="a">A</option><option value="b">B</option></select>
        <script>
          window.__winClickTargets = [];
          window.addEventListener("click", (e) => {
            if (e.target && e.target.id) window.__winClickTargets.push(e.target.id);
          }, true);
        </script>`);
      await runAction(p);
      assert.deepEqual(
        await p.evaluate(() => window.__winClickTargets),
        expectedTargetClicks[name],
        `${name} window capture click targets`,
      );
    } finally {
      await p.close();
    }
  }
});

test("animated iframe targets verify every outer frame layer before forced dispatch and fail closed on overlays or unverifiable transforms", { timeout: 90000 }, async (t) => {
  const server = createServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    res.setHeader("Content-Type", "text/html; charset=utf-8");

    if (url.pathname === "/inner") {
      const anim = url.searchParams.get("anim") || "linear-transform";
      const hoverMask = url.searchParams.get("hoverMask") === "1";
      const style = anim === "linear-left"
        ? `@keyframes slide { from { left: 20px } to { left: 48px } }
           #pay { position: absolute; top: 30px; left: 20px; width: 160px; height: 44px; animation: slide 0.25s linear infinite; }`
        : anim === "raf"
          ? `#pay { position: absolute; top: 30px; left: 20px; width: 160px; height: 44px; }`
          : `@keyframes slide { from { transform: translateX(0px) } to { transform: translateX(28px) } }
             #pay { position: absolute; top: 30px; left: 20px; width: 160px; height: 44px; animation: slide 0.25s linear infinite; }`;
      res.end(`<!doctype html><html><head><style>body{margin:0}${style}</style></head><body>
        <button id="pay" onclick="window.payHits++; window.top.postMessage({type:'pay'},'*')">Pay</button>
        <script>
          window.payHits = 0; window.winClicks = 0;
          window.addEventListener("click", () => { window.winClicks++; }, true);
          const btn = document.getElementById("pay");
          if (${JSON.stringify(anim === "raf")}) {
            let x = 0;
            const tick = () => { x = (x + 3) % 30; btn.style.transform = "translateX(" + x + "px)"; requestAnimationFrame(tick); };
            requestAnimationFrame(tick);
          }
          if (${JSON.stringify(hoverMask)}) {
            btn.addEventListener("mouseenter", () => window.top.postMessage({ type: "show-mask" }, "*"));
          }
        </script>
      </body></html>`);
      return;
    }

    if (url.pathname === "/outer") {
      const anim = url.searchParams.get("anim") || "linear-transform";
      const delayMs = Number(url.searchParams.get("delayMs") || 0);
      const hoverMask = url.searchParams.get("hoverMask") === "1";
      const noCover = url.searchParams.get("noCover") === "1";
      const coverStyle = url.searchParams.get("partial") === "left"
        ? "position:fixed;left:0;top:0;width:170px;height:180px;z-index:99;opacity:0.4"
        : "position:fixed;inset:0;width:100%;height:100%;z-index:99;opacity:0.4";
      const frameStyle = url.searchParams.get("offset") === "1"
        ? "margin:24px 0 0 32px;border:16px solid #444;padding:12px;transform:translate(18px,14px);width:320px;height:160px;display:block"
        : url.searchParams.get("rotate") === "1"
          ? "margin:40px;border:0;transform:rotate(12deg);width:320px;height:160px;display:block"
          : "border:0;width:320px;height:160px;display:block";
      const hidden = noCover || delayMs > 0 || hoverMask;
      res.end(`<!doctype html><html><body style="margin:0">
        <iframe id="child" src="/inner?anim=${encodeURIComponent(anim)}&hoverMask=${hoverMask ? "1" : "0"}" style="${frameStyle}"></iframe>
        <button id="outer-cover" style="${coverStyle};display:${hidden ? "none" : "block"}" onclick="window.outerHits++">Outer Cover</button>
        <script>
          window.outerHits = 0; window.payHits = 0;
          window.addEventListener("message", (e) => {
            if (e.data?.type === "pay") window.payHits++;
            if (e.data?.type === "show-mask") document.getElementById("outer-cover").style.display = "block";
          });
          if (${delayMs} > 0) setTimeout(() => { document.getElementById("outer-cover").style.display = "block"; }, ${delayMs});
        </script>
      </body></html>`);
      return;
    }

    if (url.pathname === "/nested-mid") {
      const midCover = url.searchParams.get("midCover") === "1";
      res.end(`<!doctype html><html><body style="margin:0">
        <iframe id="inner" src="/inner?anim=linear-transform" style="margin:12px;border:8px solid #666;padding:6px;width:280px;height:140px;display:block"></iframe>
        ${midCover ? '<button id="mid-cover" style="position:fixed;inset:0;width:100%;height:100%;z-index:50;opacity:0.4" onclick="window.top.postMessage({type:\'mid\'},\'*\')">Mid Cover</button>' : ""}
      </body></html>`);
      return;
    }

    if (url.pathname === "/nested-top") {
      const topCover = url.searchParams.get("topCover") === "1";
      const midCover = url.searchParams.get("midCover") === "1";
      res.end(`<!doctype html><html><body style="margin:0">
        <iframe id="outer" src="/nested-mid?midCover=${midCover ? "1" : "0"}" style="margin:10px;border:10px solid #333;padding:8px;width:360px;height:220px;display:block"></iframe>
        ${topCover ? '<button id="top-cover" style="position:fixed;inset:0;width:100%;height:100%;z-index:99;opacity:0.4" onclick="window.topHits++">Top Cover</button>' : ""}
        <script>
          window.topHits = 0; window.midHits = 0; window.payHits = 0;
          window.addEventListener("message", (e) => {
            if (e.data?.type === "pay") window.payHits++;
            if (e.data?.type === "mid") window.midHits++;
          });
        </script>
      </body></html>`);
      return;
    }
    res.statusCode = 404;
    res.end("not found");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;

  // 1. P1: Continuous linear animation in iframe covered by outer fixed inset:0 z-index:99 button (timeout > 1500ms stabilityBudget).
  for (const [label, q, expectedRe] of [
    ["outer-fixed-transform", "anim=linear-transform", /covered/],
    ["outer-fixed-left", "anim=linear-left", /covered/],
    ["outer-fixed-raf", "anim=raf", /covered/],
    ["delayed-outer-180ms", "anim=linear-transform&delayMs=180", /covered/],
    ["delayed-outer-1520ms", "anim=linear-transform&delayMs=1520", /covered/],
    ["hover-triggered-outer-on-anim", "anim=linear-transform&hoverMask=1", /covered/],
    ["rotated-iframe-unverifiable", "anim=linear-transform&rotate=1&noCover=1", /unverifiable/],
  ]) {
    const page = await browser.newPage({ viewport: { width: 640, height: 480 } });
    try {
      await page.goto(`${base}/outer?${q}`);
      await assert.rejects(
        moveAndClick(page, page.frameLocator("#child").locator("#pay"), 0, 2600),
        (err) => {
          assert.equal(err.name, "TimeoutError", label);
          assert.match(err.message, expectedRe, label);
          if (label === "hover-triggered-outer-on-anim") {
            assert.equal(err.actionMayHaveExecuted, true, `${label} approached before outer mask`);
          }
          return true;
        },
      );
      assert.deepEqual(
        await page.evaluate(() => ({ outerHits: window.outerHits, payHits: window.payHits })),
        { outerHits: 0, payHits: 0 },
        `${label} must never force-click outer overlay or hidden target`,
      );
    } finally {
      await page.close();
    }
  }

  // 2. Nested 2-level iframe covered by either top or middle overlay.
  for (const [label, q] of [
    ["nested-top-cover", "topCover=1&midCover=0"],
    ["nested-mid-cover", "topCover=0&midCover=1"],
  ]) {
    const page = await browser.newPage({ viewport: { width: 640, height: 480 } });
    try {
      await page.goto(`${base}/nested-top?${q}`);
      await assert.rejects(
        moveAndClick(page, page.frameLocator("#outer").frameLocator("#inner").locator("#pay"), 0, 2600),
        /covered/,
      );
      assert.deepEqual(
        await page.evaluate(() => ({ topHits: window.topHits, midHits: window.midHits, payHits: window.payHits })),
        { topHits: 0, midHits: 0, payHits: 0 },
        label,
      );
    } finally {
      await page.close();
    }
  }

  // 3. Uncovered animations (transform, left, rAF) click #pay exactly once with 1 window capture click.
  for (const anim of ["linear-transform", "linear-left", "raf"]) {
    const page = await browser.newPage({ viewport: { width: 640, height: 480 } });
    try {
      await page.goto(`${base}/outer?anim=${anim}&noCover=1`);
      await moveAndClick(page, page.frameLocator("#child").locator("#pay"), 0, 3200);
      assert.equal(await page.evaluate(() => window.outerHits), 0, `${anim} outerHits`);
      assert.deepEqual(
        await page.frameLocator("#child").locator("body").evaluate(() => ({ payHits: window.payHits, winClicks: window.winClicks })),
        { payHits: 1, winClicks: 1 },
        `${anim} uncovered`,
      );
    } finally {
      await page.close();
    }
  }

  // 4. Offset/border/padding/translate iframe: covered position rejected with 0 hits, uncovered position clicks once.
  {
    const page = await browser.newPage({ viewport: { width: 640, height: 480 } });
    try {
      await page.goto(`${base}/outer?anim=linear-transform&offset=1&partial=left`);
      await assert.rejects(
        moveAndClick(page, page.frameLocator("#child").locator("#pay"), 0, 2600, { position: { x: 10, y: 10 } }),
        /covered/,
      );
      assert.equal(await page.evaluate(() => window.outerHits), 0);
      assert.deepEqual(
        await page.frameLocator("#child").locator("body").evaluate(() => ({ payHits: window.payHits, winClicks: window.winClicks })),
        { payHits: 0, winClicks: 0 },
      );
      await moveAndClick(page, page.frameLocator("#child").locator("#pay"), 0, 3200, { position: { x: 110, y: 20 } });
      assert.equal(await page.evaluate(() => window.outerHits), 0);
      assert.deepEqual(
        await page.frameLocator("#child").locator("body").evaluate(() => ({ payHits: window.payHits, winClicks: window.winClicks })),
        { payHits: 1, winClicks: 1 },
      );
    } finally {
      await page.close();
    }
  }
});

test("tall, wide, and nested-scroll iframes scroll the exact target point into view and block covered targets with zero events", { timeout: 90000 }, async (t) => {
  const server = createServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    res.setHeader("Content-Type", "text/html; charset=utf-8");

    if (url.pathname === "/child") {
      const top = Number(url.searchParams.get("top") || 1200);
      const left = Number(url.searchParams.get("left") || 40);
      const h = Number(url.searchParams.get("h") || 1500);
      const w = Number(url.searchParams.get("w") || 560);
      res.end(`<!doctype html><html><body style="margin:0;width:${w}px;height:${h}px;position:relative">
        <button id="target" style="position:absolute;top:${top}px;left:${left}px;width:120px;height:40px"
          onmouseenter="window.enters++"
          onclick="window.hits++; window.top.postMessage({type:'hit'},'*')">Target</button>
        <input id="inp" style="position:absolute;top:${top + 60}px;left:${left}px;width:120px;height:28px">
        <script>
          window.hits = 0; window.enters = 0; window.winClicks = 0;
          window.addEventListener("click", () => { window.winClicks++; }, true);
        </script>
      </body></html>`);
      return;
    }

    if (url.pathname === "/parent") {
      const h = Number(url.searchParams.get("h") || 1500);
      const w = Number(url.searchParams.get("w") || 560);
      const top = Number(url.searchParams.get("top") || 1200);
      const left = Number(url.searchParams.get("left") || 40);
      const cover = url.searchParams.get("cover") === "1";
      const scroller = url.searchParams.get("scroller") === "1";
      const iframeHtml = `<iframe id="tall" src="/child?h=${h}&w=${w}&top=${top}&left=${left}" style="width:${w}px;height:${h}px;border:0;display:block"></iframe>`;
      res.end(`<!doctype html><html><body style="margin:0">
        ${scroller ? `<div id="wrap" style="width:420px;height:300px;overflow:auto;margin:20px;border:4px solid #333">${iframeHtml}</div>` : iframeHtml}
        ${cover ? '<button id="cover" style="position:fixed;inset:0;width:100%;height:100%;z-index:99;opacity:0.4" onclick="window.coverHits++">Cover</button>' : ""}
        <script>
          window.hits = 0; window.coverHits = 0;
          window.addEventListener("message", (e) => { if (e.data?.type === "hit") window.hits++; });
        </script>
      </body></html>`);
      return;
    }

    if (url.pathname === "/nested-mid") {
      res.end(`<!doctype html><html><body style="margin:0">
        <div style="width:460px;height:360px;overflow:auto;border:2px solid #555">
          <iframe id="inner" src="/child?h=1500&w=1500&top=1200&left=1200" style="width:1500px;height:1500px;border:0;display:block"></iframe>
        </div>
      </body></html>`);
      return;
    }

    if (url.pathname === "/nested-top") {
      const cover = url.searchParams.get("cover") === "1";
      res.end(`<!doctype html><html><body style="margin:0">
        <div style="width:520px;height:380px;overflow:auto;margin:16px">
          <iframe id="outer" src="/nested-mid" style="width:1000px;height:1000px;border:6px solid #333;padding:4px;display:block"></iframe>
        </div>
        ${cover ? '<button id="cover" style="position:fixed;inset:0;width:100%;height:100%;z-index:99;opacity:0.4" onclick="window.coverHits++">Cover</button>' : ""}
        <script>
          window.hits = 0; window.coverHits = 0;
          window.addEventListener("message", (e) => { if (e.data?.type === "hit") window.hits++; });
        </script>
      </body></html>`);
      return;
    }

    res.statusCode = 404;
    res.end("not found");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;

  // 1. Uncovered tall, wide, container-scrolled, and 2-level nested-scroll iframes click exactly once.
  for (const [label, urlPath, getFrame] of [
    ["tall-1500-top1200", "/parent?h=1500&w=560&top=1200&left=40", (p) => p.frameLocator("#tall")],
    ["wide-1500-left1200", "/parent?h=400&w=1500&top=60&left=1200", (p) => p.frameLocator("#tall")],
    ["container-tall-wide", "/parent?h=1500&w=1500&top=1200&left=1200&scroller=1", (p) => p.frameLocator("#tall")],
    ["nested-scroll-iframes", "/nested-top", (p) => p.frameLocator("#outer").frameLocator("#inner")],
  ]) {
    const page = await browser.newPage({ viewport: { width: 640, height: 480 } });
    try {
      await page.goto(`${base}${urlPath}`);
      const frame = getFrame(page);
      await moveAndClick(page, frame.locator("#target"), 0, 3000);
      assert.deepEqual(
        await frame.locator("body").evaluate(() => ({ hits: window.hits, winClicks: window.winClicks })),
        { hits: 1, winClicks: 1 },
        `${label} exact single click without trial side effects`,
      );
      await page.waitForFunction(() => window.hits === 1, null, { timeout: 1000 });
      if (label === "tall-1500-top1200") {
        await hover(page, frame.locator("#target"), 0, 2000);
        await clickAndType(page, frame.locator("#inp"), "ok", 0, 3000);
        assert.equal(await frame.locator("#inp").inputValue(), "ok");
        assert.equal(await frame.locator("body").evaluate(() => window.winClicks), 2);
      }
    } finally {
      await page.close();
    }
  }

  // 2. Covered tall and nested-scroll iframes fail pre-action with zero events (0 cover, 0 target, 0 mouseenter, 0 winClicks).
  for (const [label, urlPath, getFrame] of [
    ["tall-covered", "/parent?h=1500&w=560&top=1200&left=40&cover=1", (p) => p.frameLocator("#tall")],
    ["nested-covered", "/nested-top?cover=1", (p) => p.frameLocator("#outer").frameLocator("#inner")],
  ]) {
    const page = await browser.newPage({ viewport: { width: 640, height: 480 } });
    try {
      await page.goto(`${base}${urlPath}`);
      const frame = getFrame(page);
      await frame.locator("#target").waitFor({ state: "visible", timeout: 5000 });
      await assert.rejects(
        moveAndClick(page, frame.locator("#target"), 0, 500),
        (err) => {
          assert.equal(err.name, "TimeoutError", label);
          assert.match(err.message, /covered/, label);
          assert.equal(err.actionMayHaveExecuted, undefined, label);
          return true;
        },
      );
      assert.deepEqual(
        await page.evaluate(() => ({ hits: window.hits, coverHits: window.coverHits })),
        { hits: 0, coverHits: 0 },
        `${label} outer`,
      );
      assert.deepEqual(
        await frame.locator("body").evaluate(() => ({ hits: window.hits, enters: window.enters, winClicks: window.winClicks })),
        { hits: 0, enters: 0, winClicks: 0 },
        `${label} inner zero events`,
      );
    } finally {
      await page.close();
    }
  }
});
