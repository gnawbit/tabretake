import assert from "node:assert/strict";
import { createServer } from "node:http";
import { after, before, test } from "node:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { recordTail, resultStep, uniqueWaitBounds, watchStatus } from "../scripts/lib/result-focus.mjs";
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

test("a hover animation starting after a successful trial still receives a single click", async t => {
  const page = await browser.newPage();
  t.after(() => page.close());
  await page.setContent(`<style>
    @keyframes shake { from { transform: translateX(-6px) } to { transform: translateX(6px) } }
    button.moving:hover { animation: shake 0.5s linear infinite }
  </style><button style="width:160px" onclick="window.hits++">Save</button>
  <script>window.hits = 0</script>`);
  const button = page.locator("button");
  await hover(page, button, 0);
  const click = button.click.bind(button);
  button.click = async options => {
    await click(options);
    if (options.trial) await button.evaluate(el => el.classList.add("moving"));
  };
  await moveAndClick(page, button, 0, 3000);
  assert.equal(await page.evaluate(() => window.hits), 1);
});

test("unstable controls cannot bypass a disabled parent or an overlay at the click point", async t => {
  const page = await browser.newPage();
  t.after(() => page.close());
  for (const covered of [false, true]) {
    await page.setContent(`<div><button style="width:160px;height:40px">Save</button></div>`);
    const button = page.locator("button");
    await hover(page, button, 0);
    button.click = async options => {
      assert.ok(options.trial, "an unsafe click was dispatched");
      await button.evaluate((el, covered) => {
        if (covered) el.insertAdjacentHTML("afterend", '<aside style="position:fixed;inset:0 auto auto 0;width:38px;height:48px"></aside>');
        else el.parentElement.setAttribute("aria-disabled", "true");
      }, covered);
      throw Object.assign(new Error("element is not stable"), { name: "TimeoutError" });
    };
    await assert.rejects(moveAndClick(page, button, 0, 2500, { position: { x: 10, y: 10 } }), /not stable/);
  }
});

test("an unstable hover fallback measures the final position before navigation", async t => {
  const page = await browser.newPage();
  t.after(() => page.close());
  await page.setContent(`<button style="position:absolute;left:40px;width:200px"
    onclick="window.hit=event.clientX;this.remove()">Go</button>`);
  const button = page.locator("button");
  await hover(page, button, 0);
  const click = button.click.bind(button);
  // Reproduce a layout shift at the end of the trial without a timer race.
  button.click = async options => {
    if (!options.trial) return click(options);
    await button.evaluate(el => { el.style.left = "300px"; });
    throw Object.assign(new Error("element is not stable"), { name: "TimeoutError" });
  };
  const point = await moveAndClick(page, button, 0);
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
