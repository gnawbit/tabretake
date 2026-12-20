import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { buildAutoSteps } from "../scripts/init.mjs";
import {
  UNSUPPORTED_NATIVE_INPUT_TYPES,
  isUnsupportedNativeInput,
  isUnsupportedNativeInputType,
} from "../scripts/lib/native-controls.mjs";

const exec = promisify(execFile);
const cli = fileURLToPath(new URL("../bin/tabretake.mjs", import.meta.url));
const run = (args, cwd) => exec(process.execPath, [cli, ...args], {
  cwd, windowsHide: true, timeout: 60000,
});

async function tempDir(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "tabretake-init-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test("init creates a story that record can use", { timeout: 120000 }, async (t) => {
  const dir = await tempDir(t);
  const server = createServer((_req, res) => {
    res.setHeader("Content-Type", "text/html");
    res.end("<!doctype html><title>Starter fixture</title><h1>Ready to record</h1>");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}/?view=demo#start`;
  const config = path.join("my stories", "starter.json");
  await run(["init", "--url", url, "--out", config], dir);
  const story = JSON.parse(await readFile(path.join(dir, config), "utf8"));
  assert.equal(story.url, url);
  assert.equal(story.displayUrl, new URL(url).host);

  await run(["record", "--config", config, "--out", "output"], dir);
  const record = JSON.parse(await readFile(path.join(dir, "output", "record.json"), "utf8"));
  assert.equal(record.url, url);
  assert.ok(record.duration >= 1, "starter must produce a usable recording");
  assert.ok((await stat(path.join(dir, "output", record.video))).size > 0);
});

test("init preserves an existing story", async (t) => {
  const dir = await tempDir(t);
  const original = '{"steps":[{"action":"wait","ms":3000}]}\n';
  await writeFile(path.join(dir, "demo.json"), original);
  await assert.rejects(run(["init", "--url", "https://example.com"], dir), (error) => {
    assert.match(error.stderr, /already exists/);
    return true;
  });
  assert.equal(await readFile(path.join(dir, "demo.json"), "utf8"), original);
});

test("init requires a valid web URL before creating a file", async (t) => {
  const dir = await tempDir(t);
  for (const args of [[], ["--url", "not-a-url"], ["--url", "file:///tmp/page.html"]]) {
    await assert.rejects(run(["init", ...args], dir));
  }
  await assert.rejects(stat(path.join(dir, "demo.json")), { code: "ENOENT" });
});

test("init with --auto discovers interactive elements and builds a multi-step story", { timeout: 120000 }, async (t) => {
  const dir = await tempDir(t);
  const server = createServer((_req, res) => {
    res.setHeader("Content-Type", "text/html");
    res.end(`<!doctype html>
      <title>Interactive App</title>
      <input type="text" name="task" placeholder="Type here">
      <button type="button">Submit Task</button>
    `);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}`;
  const config = path.join(dir, "auto.json");
  await run(["init", "--url", url, "--out", config, "--auto"], dir);
  const story = JSON.parse(await readFile(config, "utf8"));
  assert.equal(story.url, url + "/");
  assert.ok(story.steps.length > 2, "must generate multiple interactive steps");
  assert.ok(story.steps.some((s) => s.action === "type" && s.value === "Test drive"));
  assert.ok(story.steps.some((s) => s.action === "click"));
});

test("init --auto fills type-appropriate sample values for email, url and number inputs", { timeout: 120000 }, async (t) => {
  const dir = await tempDir(t);
  const server = createServer((_req, res) => {
    res.setHeader("Content-Type", "text/html");
    res.end(`<!doctype html>
      <main>
        <form>
          <input id="email" type="email" name="email" placeholder="Work email">
          <input id="qty" type="number" name="qty" placeholder="Seats">
          <input id="site" type="url" name="site" placeholder="Homepage">
          <button type="submit">Continue</button>
        </form>
      </main>`);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}`;
  const config = path.join(dir, "typed.json");
  await run(["init", "--url", url, "--out", config, "--auto"], dir);
  const story = JSON.parse(await readFile(config, "utf8"));
  const emailStep = story.steps.find((s) => s.selector === "#email");
  assert.equal(emailStep?.value, "demo@example.com");
});

test("init --auto skips range inputs, disabled controls, covered overlays and external links", { timeout: 120000 }, async (t) => {
  const dir = await tempDir(t);
  const server = createServer((_req, res) => {
    res.setHeader("Content-Type", "text/html");
    res.end(`<!doctype html>
      <main>
        <input id="speed" type="range" min="1" max="5" value="2" aria-label="Speed">
        <button id="disabled-btn" type="button" disabled>Disabled action</button>
        <a id="external-link" href="https://example.org/docs">External docs</a>
        <div style="position:relative;width:140px;height:40px">
          <button id="covered-btn" type="button" style="width:140px;height:40px">Hidden behind overlay</button>
          <div style="position:absolute;inset:0;z-index:2"></div>
        </div>
        <button id="real-btn" type="button">Run action</button>
      </main>`);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}`;
  const config = path.join(dir, "filtered.json");
  await run(["init", "--url", url, "--out", config, "--auto"], dir);
  const story = JSON.parse(await readFile(config, "utf8"));
  assert.equal(story.steps.some((s) => s.selector === "#speed"), false);
  assert.equal(story.steps.some((s) => s.selector === "#disabled-btn"), false);
  assert.equal(story.steps.some((s) => s.selector === "#external-link"), false);
  assert.equal(story.steps.some((s) => s.selector === "#covered-btn"), false);
  assert.ok(story.steps.some((s) => s.action === "click" && s.selector === "#real-btn"));
});

test("init --auto prioritizes primary controls over sidebar hash links and destructive actions", { timeout: 120000 }, async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "tabretake-init-smart-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const server = createServer((_req, res) => {
    res.setHeader("Content-Type", "text/html");
    res.end(`<!doctype html>
      <aside>
        <nav>
          <a href="#">Overview</a>
          <a href="#">Projects</a>
        </nav>
        <button type="button">Log out</button>
      </aside>
      <header>
        <input type="search" placeholder="Search...">
        <button id="new-project" class="primary-button">New project</button>
      </header>
      <main>
        <button class="danger">Delete workspace</button>
      </main>`);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}`;
  const config = path.join(dir, "smart.json");
  await run(["init", "--url", url, "--out", config, "--auto"], dir);
  const story = JSON.parse(await readFile(config, "utf8"));
  const clickTargets = story.steps.filter((s) => s.action === "click").map((s) => s.selector);
  assert.ok(clickTargets.includes("#new-project"), `expected #new-project in ${JSON.stringify(story.steps)}`);
  assert.equal(story.steps.some((s) => /Overview|Log out|Delete/.test(s.caption || "")), false);
  // Ensure no consecutive duplicate wait steps at tail
  assert.notEqual(story.steps.at(-2)?.action, "wait");
  assert.deepEqual(story.steps.at(-1), { action: "wait", ms: 1200 });
});

test("init --auto surfaces browser setup hint when falling back without a browser", async (t) => {
  const dir = await tempDir(t);
  const preload = `
    import { chromium } from ${JSON.stringify(import.meta.resolve("playwright"))};
    chromium.executablePath = () => "/missing/chromium";
    chromium.launch = async () => { throw new Error("Executable doesn't exist at /missing/chromium"); };
  `;
  const config = path.join(dir, "fallback.json");
  const { stderr } = await exec(process.execPath, [
    "--import", `data:text/javascript,${encodeURIComponent(preload)}`,
    cli, "init", "--url", "https://example.com", "--out", config, "--auto",
  ], { cwd: dir, windowsHide: true, timeout: 15000 });
  assert.match(stderr, /tabretake setup/);
  const story = JSON.parse(await readFile(config, "utf8"));
  assert.deepEqual(story.steps, [{ action: "wait", ms: 1500 }]);
});

test("init --auto appends Enter press when text input has no submit button", { timeout: 120000 }, async (t) => {
  const dir = await tempDir(t);
  const created = [];
  const server = createServer((req, res) => {
    const reqUrl = new URL(req.url, "http://localhost");
    if (reqUrl.pathname === "/add") {
      created.push(reqUrl.searchParams.get("v"));
      res.writeHead(204).end();
      return;
    }
    res.setHeader("Content-Type", "text/html");
    res.end(`<!doctype html>
      <header>
        <input class="new-todo" placeholder="What needs to be done?">
      </header>
      <script>
        document.querySelector(".new-todo").addEventListener("keydown", (e) => {
          if (e.key === "Enter") fetch("/add?v=" + encodeURIComponent(e.target.value));
        });
      </script>`);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}`;
  const config = path.join(dir, "todo-auto.json");
  await run(["init", "--url", url, "--out", config, "--auto"], dir);
  const story = JSON.parse(await readFile(config, "utf8"));
  assert.deepEqual(story.steps.map((s) => s.action), ["wait", "type", "press", "wait"]);
  assert.equal(story.steps[2].key, "Enter");

  await run(["preview", "--config", config, "--headless", "--json"], dir);
  assert.deepEqual(created, ["Test drive"]);
});

test("init --auto does not generate type steps for unsupported native picker inputs", { timeout: 120000 }, async (t) => {
  // 1) Unit check on native-controls helper and buildAutoSteps (case/whitespace insensitive).
  for (const type of ["color", "date", "time", "datetime-local", "month", "week", " DATE ", "Time", "DateTime-Local"]) {
    assert.equal(isUnsupportedNativeInputType(type), true, `Expected ${type} to be unsupported`);
    assert.equal(isUnsupportedNativeInput({ tag: "input", type }), true);
  }
  assert.equal(UNSUPPORTED_NATIVE_INPUT_TYPES.size, 6);
  for (const type of ["text", "email", "url", "number", "tel", "search", ""]) {
    assert.equal(isUnsupportedNativeInputType(type), false, `Expected ${type} to remain supported`);
  }
  assert.equal(isUnsupportedNativeInput({ tag: "button", type: "date" }), false);

  const onlyUnsupported = buildAutoSteps([
    { tag: "input", type: "DATE", selector: "#d", label: "Due", _hints: { inMain: true, inForm: true, required: true } },
    { tag: "input", type: " time ", selector: "#t", label: "Time", _hints: { inMain: true, inForm: true, required: true } },
    { tag: "input", type: "datetime-local", selector: "#dt", label: "When", _hints: { inMain: true, inForm: true } },
    { tag: "input", type: "month", selector: "#m", label: "Month", _hints: { inMain: true, inForm: true } },
    { tag: "input", type: "week", selector: "#w", label: "Week", _hints: { inMain: true, inForm: true } },
    { tag: "input", type: "color", selector: "#c", label: "Tint", _hints: { inMain: true, inForm: true } },
  ]);
  assert.deepEqual(onlyUnsupported, [{ action: "wait", ms: 1500 }]);

  // 2) Real browser E2E: mixed form with unsupported pickers + supported text input & submit.
  const dir = await tempDir(t);
  const submitted = [];
  const server = createServer((req, res) => {
    const reqUrl = new URL(req.url, "http://localhost");
    if (reqUrl.pathname === "/submit") {
      submitted.push({
        title: reqUrl.searchParams.get("title"),
        due: reqUrl.searchParams.get("due"),
        alarm: reqUrl.searchParams.get("alarm"),
      });
      res.writeHead(204).end();
      return;
    }
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    if (reqUrl.pathname === "/only-pickers") {
      res.end(`<!doctype html><main><form>
        <label for="d">Due</label><input id="d" type="date" required>
        <label for="t">Start</label><input id="t" type="time" required>
        <label for="dt">Slot</label><input id="dt" type="datetime-local">
        <label for="m">Month</label><input id="m" type="month">
        <label for="w">Week</label><input id="w" type="week">
        <label for="c">Color</label><input id="c" type="color" value="#6c5ce7">
      </form></main>`);
      return;
    }
    res.end(`<!doctype html><main><form id="f" novalidate>
      <label for="due">Due date</label><input id="due" type="date" name="due" required>
      <label for="alarm">Alarm time</label><input id="alarm" type="time" name="alarm" required>
      <label for="sched">Schedule</label><input id="sched" type="datetime-local" name="sched">
      <label for="billing">Billing month</label><input id="billing" type="month" name="billing">
      <label for="sprint">Sprint week</label><input id="sprint" type="week" name="sprint">
      <label for="tint">Accent color</label><input id="tint" type="color" name="tint" value="#6c5ce7">
      <label for="title">Release title</label><input id="title" type="text" name="title" placeholder="Release title" required>
      <button id="save" type="submit">Save release</button>
    </form>
    <script>
      document.getElementById("f").addEventListener("submit", (e) => {
        e.preventDefault();
        const params = new URLSearchParams({
          title: document.getElementById("title").value,
          due: document.getElementById("due").value,
          alarm: document.getElementById("alarm").value,
        });
        fetch("/submit?" + params.toString());
      });
    </script></main>`);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  const mixedConfig = path.join(dir, "mixed.json");
  await run(["init", "--url", baseUrl, "--out", mixedConfig, "--auto"], dir);
  const mixedStory = JSON.parse(await readFile(mixedConfig, "utf8"));
  for (const badSelector of ["#due", "#alarm", "#sched", "#billing", "#sprint", "#tint"]) {
    assert.equal(
      mixedStory.steps.some((step) => step.selector === badSelector),
      false,
      `Must skip unsupported native picker ${badSelector}`,
    );
  }
  assert.ok(mixedStory.steps.some((step) => step.action === "type" && step.selector === "#title"));
  assert.ok(mixedStory.steps.some((step) => step.action === "click" && step.selector === "#save"));
  await run(["preview", "--config", mixedConfig, "--headless", "--json"], dir);
  assert.deepEqual(submitted, [{ title: "Test drive", due: "", alarm: "" }]);

  const pickersOnlyConfig = path.join(dir, "pickers-only.json");
  await run(["init", "--url", `${baseUrl}/only-pickers`, "--out", pickersOnlyConfig, "--auto"], dir);
  const pickersOnlyStory = JSON.parse(await readFile(pickersOnlyConfig, "utf8"));
  assert.deepEqual(pickersOnlyStory.steps, [{ action: "wait", ms: 1500 }]);
  await run(["preview", "--config", pickersOnlyConfig, "--headless", "--json"], dir);
});

test("init --auto rejects existing output and invalid preset before launching a browser or requesting the URL", { timeout: 120000 }, async (t) => {
  const dir = await tempDir(t);
  let hits = 0;
  const server = createServer((_req, res) => {
    hits += 1;
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.end('<!doctype html><main><input id="name" placeholder="Name"><button id="go">Go</button></main>');
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}/`;

  const launchLog = path.join(dir, "browser-launches.log");
  const preload = `
    import { appendFileSync } from "node:fs";
    import { chromium } from ${JSON.stringify(import.meta.resolve("playwright"))};
    const origLaunch = chromium.launch.bind(chromium);
    chromium.launch = async (...args) => {
      appendFileSync(${JSON.stringify(launchLog)}, "launch\\n");
      return origLaunch(...args);
    };
  `;
  const runGuarded = (args) => exec(process.execPath, [
    "--import", `data:text/javascript,${encodeURIComponent(preload)}`,
    cli, ...args,
  ], { cwd: dir, windowsHide: true, timeout: 60000 });

  // 1) Existing file target must reject before launching browser or sending GET.
  const existingFile = path.join(dir, "existing.json");
  const original = '{"steps":[{"action":"wait","ms":500}]}\n';
  await writeFile(existingFile, original);
  await assert.rejects(runGuarded(["init", "--url", url, "--auto", "--out", existingFile]), (error) => {
    assert.match(error.stderr, /already exists/);
    return true;
  });
  assert.equal(await readFile(existingFile, "utf8"), original);

  // 2) Existing directory target (and symlink/junction to directory) must fail with OUTPUT_CONFLICT before browser or GET.
  const existingDir = path.join(dir, "existing-dir");
  const dirLink = path.join(dir, "dir-link");
  await mkdir(existingDir, { recursive: true });
  await symlink(existingDir, dirLink, process.platform === "win32" ? "junction" : "dir");
  for (const dirTarget of [existingDir, dirLink]) {
    await assert.rejects(runGuarded(["init", "--url", url, "--auto", "--out", dirTarget, "--json"]), (error) => {
      assert.equal(error.code, 1);
      const report = JSON.parse(error.stdout);
      assert.equal(report.ok, false);
      assert.equal(report.command, "init");
      assert.equal(report.error.code, "OUTPUT_CONFLICT");
      return true;
    });
  }

  // 3) Dangling symlink target (when symlinks are allowed) must reject without overwriting or creating target.
  const danglingTarget = path.join(dir, "never-created.json");
  const danglingLink = path.join(dir, "dangling.json");
  let symlinkCreated = false;
  try {
    await symlink(danglingTarget, danglingLink, "file");
    symlinkCreated = true;
  } catch (error) {
    if (!["EPERM", "EACCES"].includes(error?.code)) throw error;
  }
  if (symlinkCreated) {
    await assert.rejects(runGuarded(["init", "--url", url, "--auto", "--out", danglingLink, "--json"]), (error) => {
      assert.equal(error.code, 1);
      const report = JSON.parse(error.stdout);
      assert.equal(report.ok, false);
      assert.match(report.error.message, /already exists/);
      return true;
    });
    assert.equal(existsSync(danglingTarget), false);
  }

  // 4) Invalid --preset must reject before launching browser or sending GET.
  const badPresetOut = path.join(dir, "bad-preset.json");
  await assert.rejects(runGuarded(["init", "--url", url, "--auto", "--preset", "not-a-preset", "--out", badPresetOut]), (error) => {
    assert.match(error.stderr, /Unknown brand preset/);
    return true;
  });
  assert.equal(existsSync(badPresetOut), false);

  assert.equal(hits, 0, "Invalid init --auto inputs must make 0 HTTP requests");
  assert.equal(existsSync(launchLog), false, "Invalid init --auto inputs must perform 0 browser launches");

  // 5) Regular valid init --auto path continues working normally.
  const validOut = path.join(dir, "nested", "valid.json");
  await run(["init", "--url", url, "--auto", "--preset", "daylight", "--out", validOut], dir);
  assert.equal(hits, 1);
  const story = JSON.parse(await readFile(validOut, "utf8"));
  assert.equal(story.brand.preset, "daylight");
  assert.ok(story.steps.some((step) => step.action === "type" && step.selector === "#name"));
});

test("init rejects non-directory parent paths with OUTPUT_CONFLICT before launching a browser or requesting the URL", { timeout: 60000 }, async (t) => {
  const dir = await tempDir(t);
  let hits = 0;
  const server = createServer((_req, res) => {
    hits += 1;
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.end('<!doctype html><button id="go">Go</button>');
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}/`;

  const parentFile = path.join(dir, "existing-file");
  await writeFile(parentFile, "plain file");
  const launchLog = path.join(dir, "browser-launches.log");
  const directChild = path.join(parentFile, "demo.json");
  const nestedChild = path.join(parentFile, "nested", "demo.json");

  // Guard both chromium.launch and POSIX-style ENOTDIR on lstat so preflightOutputConflicts must win before lstat runs.
  const preload = `
    import { appendFileSync } from "node:fs";
    import fs from "node:fs/promises";
    import { syncBuiltinESMExports } from "node:module";
    import { chromium } from ${JSON.stringify(import.meta.resolve("playwright"))};
    const origLaunch = chromium.launch.bind(chromium);
    chromium.launch = async (...args) => {
      appendFileSync(${JSON.stringify(launchLog)}, "launch\\n");
      return origLaunch(...args);
    };
    const origLstat = fs.lstat;
    const directTarget = ${JSON.stringify(directChild)};
    fs.lstat = async (p, ...rest) => {
      if (String(p) === directTarget) {
        const err = new Error("ENOTDIR: not a directory, lstat");
        err.code = "ENOTDIR";
        throw err;
      }
      return origLstat(p, ...rest);
    };
    syncBuiltinESMExports();
  `;

  for (const target of [directChild, nestedChild]) {
    await assert.rejects(
      exec(process.execPath, [
        "--import", `data:text/javascript,${encodeURIComponent(preload)}`,
        cli, "init", "--url", url, "--auto", "--out", target, "--json",
      ], { cwd: dir, windowsHide: true, timeout: 30000 }),
      (error) => {
        assert.equal(error.code, 1);
        const report = JSON.parse(error.stdout);
        assert.equal(report.ok, false);
        assert.equal(report.command, "init");
        assert.equal(report.error.code, "OUTPUT_CONFLICT");
        return true;
      },
    );
  }
  assert.equal(hits, 0, "Non-directory parent paths must make 0 HTTP requests");
  assert.equal(existsSync(launchLog), false, "Non-directory parent paths must perform 0 browser launches");
  assert.equal(await readFile(parentFile, "utf8"), "plain file");
});
