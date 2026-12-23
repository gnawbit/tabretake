import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const exec = promisify(execFile);
const cli = fileURLToPath(new URL("../bin/tabretake.mjs", import.meta.url));

// A browser launch plus navigation can take 20s+ on a loaded CI runner, so the
// child budget stays well above the local happy path.
const CLI_TIMEOUT = 60000;

// On slow or loaded runners the CLI child can be killed before it prints its
// --json result, leaving stdout empty; report the raw output instead of
// failing with a bare "Unexpected end of JSON input".
function parseCliJson(raw, context, error) {
  try {
    return JSON.parse(raw ?? "");
  } catch {
    const killed = error?.killed ? " (child killed after its timeout budget)" : "";
    const stderr = String(error?.stderr ?? "").trim().split("\n").slice(-6).join(" | ");
    assert.fail(
      `${context}: CLI output was not valid JSON (${raw ? `${raw.length} bytes` : "empty"})${killed}: ` +
        `${String(raw ?? "").slice(0, 400)}${stderr ? ` stderr: ${stderr}` : ""}`,
    );
  }
}

test("record waits for clickable targets and rejects blocked clicks", { timeout: 180000 }, async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "tabretake-click-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const hits = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url, "http://localhost");
    if (url.pathname === "/hit") {
      hits.push(Object.fromEntries(url.searchParams));
      res.writeHead(204).end();
      return;
    }
    if (url.pathname === "/done") {
      res.end("<!doctype html><h1>Project created</h1>");
      return;
    }
    const variant = url.pathname.slice(1);
    const disabled = variant.includes("disabled") ? "disabled" : "";
    const covered = variant.includes("covered");
    const temporary = variant.startsWith("temporary");
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.end(`<!doctype html><title>Click fixture</title>
      <button id="private-target-selector" ${disabled}
        style="position:absolute;left:40px;top:40px;width:200px;height:80px">Create project</button>
      ${covered ? '<div id="overlay" style="position:absolute;inset:0;background:#ddd;z-index:2">Loading</div>' : ""}
      <script>
        const target = document.querySelector('button');
        const report = (kind, event) => fetch('/hit?case=${variant}&target=' + kind + '&x=' + event.clientX + '&y=' + event.clientY, { keepalive: true });
        target.addEventListener('click', (event) => {
          report('button', event);
          ${covered ? "location.href = '/done';" : "target.remove();"}
        });
        document.querySelector('#overlay')?.addEventListener('click', (event) => report('overlay', event));
        ${temporary ? "setTimeout(() => { target.disabled = false; target.style.left = '300px'; document.querySelector('#overlay')?.remove(); }, 1800);" : ""}
      </script>`);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));

  for (const variant of ["disabled", "covered", "temporary-disabled", "temporary-covered"]) {
    const temporary = variant.startsWith("temporary");
    const file = path.join(dir, `${variant}.json`);
    const out = path.join(dir, variant);
    await writeFile(file, JSON.stringify({
      url: `http://127.0.0.1:${server.address().port}/${variant}?private-query-value`,
      viewport: { width: 640, height: 480 }, initialWait: 0, tail: 150,
      steps: [{ action: "wait", ms: 1 }, {
        action: "click", selector: "#private-target-selector", pause: 0,
        timeout: temporary ? 5000 : 180,
      }],
    }));
    const run = () => exec(process.execPath, [cli, "record", "--config", file, "--out", out, "--json"], {
      windowsHide: true, timeout: CLI_TIMEOUT,
    });
    if (!temporary) {
      await assert.rejects(run(), (error) => {
        const result = parseCliJson(error.stdout, "blocked click record", error);
        assert.equal(error.code, 1);
        assert.equal(result.ok, false);
        assert.equal(result.error.code, "STEP_TIMEOUT");
        assert.deepEqual(result.error.step, { index: 1, action: "click", path: "/steps/1" });
        assert.equal(result.artifacts, undefined);
        assert.ok(!`${error.stdout}${error.stderr}`.includes("private-query-value"));
        assert.deepEqual(result.error.diagnostics.locator, { selector: "#private-target-selector" });
        assert.equal(result.error.diagnostics.resolved?.tag, "button");
        if (variant === "covered") {
          assert.equal(result.error.diagnostics.coveredBy?.selector, "#overlay");
        } else {
          assert.equal(result.error.diagnostics.coveredBy, null);
        }
        return true;
      });
      assert.equal(hits.filter((hit) => hit.case === variant).length, 0, "blocked clicks must not hit the overlay or target");
    } else {
      const result = parseCliJson((await run()).stdout, "clickable record");
      assert.equal(result.ok, true);
      assert.equal(result.eventCount, 1);
      const actual = hits.filter((hit) => hit.case === variant);
      assert.equal(actual.length, 1);
      assert.equal(actual[0].target, "button");
      const { events } = JSON.parse(await readFile(path.join(out, "record.json"), "utf8"));
      assert.equal(events[0].action, "click");
      assert.equal(events[0].x, Number(actual[0].x), "measure the target after it becomes actionable");
      assert.equal(events[0].y, Number(actual[0].y));
      assert.equal(events[0].x, 400, "record the target's new position after waiting");
    }
  }
});

test("record rejects covered type and drag targets with STEP_TIMEOUT", { timeout: 150000 }, async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "tabretake-type-drag-timeout-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let overlayClicks = 0;
  const server = createServer((req, res) => {
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    if (req.url === "/hit") {
      overlayClicks += 1;
      res.writeHead(204).end();
      return;
    }
    res.end(`<!doctype html>
      <input id="field" style="position:absolute;left:40px;top:40px;width:200px;height:40px">
      <button id="handle" style="position:absolute;left:40px;top:120px;width:80px;height:40px">Drag</button>
      <div id="overlay" onclick="fetch('/hit',{keepalive:true})"
        style="position:absolute;inset:0;background:rgba(0,0,0,0.2);z-index:2"></div>`);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const port = server.address().port;
  for (const [name, step] of [
    ["type", { action: "type", selector: "#field", value: "hello", timeout: 180, pause: 0 }],
    ["drag", { action: "drag", selector: "#handle", dx: 40, dy: 0, timeout: 180, pause: 0 }],
  ]) {
    const file = path.join(dir, `${name}.json`);
    await writeFile(file, JSON.stringify({
      url: `http://127.0.0.1:${port}/`,
      viewport: { width: 640, height: 480 },
      initialWait: 0,
      tail: 50,
      steps: [step],
    }));
    await assert.rejects(
      exec(process.execPath, [cli, "record", "--config", file, "--out", path.join(dir, name), "--json"], {
        windowsHide: true, timeout: CLI_TIMEOUT,
      }),
      (error) => {
        const result = parseCliJson(error.stdout, "covered record", error);
        assert.equal(error.code, 1);
        assert.equal(result.ok, false);
        assert.equal(result.error.code, "STEP_TIMEOUT");
        assert.equal(result.error.step.action, name);
        return true;
      },
    );
  }
  assert.equal(overlayClicks, 0, "blocked type/drag must not click the overlay");
});

test("record clicks buttons that start an infinite CSS animation on hover", { timeout: 120000 }, async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "tabretake-hover-anim-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const server = createServer((_req, res) => {
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.end(`<!doctype html>
      <style>
        @keyframes wiggle { 0%,100% { transform: rotate(0deg); } 50% { transform: rotate(6deg); } }
        #bell { position: absolute; left: 80px; top: 80px; width: 140px; height: 44px; }
        #bell:hover { animation: wiggle 0.2s linear infinite; }
      </style>
      <button id="bell" onclick="this.dataset.rung='true'">Ring Bell</button>`);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const file = path.join(dir, "bell.json");
  await writeFile(file, JSON.stringify({
    url: `http://127.0.0.1:${server.address().port}/`,
    viewport: { width: 640, height: 480 },
    initialWait: 0,
    tail: 50,
    steps: [{ action: "click", selector: "#bell", timeout: 4000, pause: 0 }],
  }));
  const { stdout } = await exec(process.execPath, [cli, "record", "--config", file, "--out", path.join(dir, "out"), "--json"], {
    windowsHide: true, timeout: CLI_TIMEOUT,
  });
  const result = parseCliJson(stdout, "hover record");
  assert.equal(result.ok, true);
  assert.equal(result.eventCount, 1);
});

test("record shares timeout across late target resolution, async within lists, and avoids duplicate submits", { timeout: 120000 }, async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "tabretake-replay-item1-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const hits = [];
  let posts = 0;
  let gatedClicks = 0;
  const server = createServer((req, res) => {
    const url = new URL(req.url, "http://localhost");
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    if (url.pathname === "/open") {
      hits.push(url.searchParams.get("item"));
      res.writeHead(204).end();
      return;
    }
    if (url.pathname === "/gated") {
      gatedClicks += 1;
      res.writeHead(204).end();
      return;
    }
    if (url.pathname === "/submit") {
      posts += 1;
      setTimeout(() => res.end("<!doctype html><h1>Submitted</h1>"), 1200);
      return;
    }
    if (url.pathname === "/budget") {
      res.end(`<!doctype html>
        <button id="start">Start</button>
        <div id="host"></div>
        <script>
          document.getElementById("start").addEventListener("click", () => {
            setTimeout(() => {
              document.getElementById("host").innerHTML =
                '<button id="late-gated" disabled onclick="fetch(\\'/gated\\',{keepalive:true})">Save</button>';
            }, 350);
            setTimeout(() => {
              const btn = document.getElementById("late-gated");
              if (btn) btn.disabled = false;
            }, 850);
          });
        </script>`);
      return;
    }
    res.end(`<!doctype html>
      <button id="load">Load workspace</button>
      <ul id="list"></ul>
      <div id="actions"></div>
      <script>
        document.getElementById("load").addEventListener("click", () => {
          setTimeout(() => {
            document.getElementById("list").innerHTML =
              '<li><span>Beta</span><button onclick="fetch(\\'/open?item=Beta\\')">Open</button></li>' +
              '<li><span>Alpha</span><button onclick="fetch(\\'/open?item=Alpha\\')">Open</button></li>';
          }, 300);
          setTimeout(() => {
            document.getElementById("actions").innerHTML =
              '<form method="post" action="/submit"><button id="late-submit">Submit</button></form>';
          }, 350);
        });
      </script>`);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  // Happy path: trigger async empty list with within + late-mounted submit button + slow POST (no duplicate submit).
  const okStory = path.join(dir, "ok.json");
  const okOut = path.join(dir, "out-ok");
  await writeFile(okStory, JSON.stringify({
    url: `${baseUrl}/`,
    viewport: { width: 640, height: 480 },
    initialWait: 0,
    tail: 50,
    steps: [
      { action: "click", selector: "#load", pause: 0 },
      { action: "click", within: 'li:has-text("Alpha")', selector: "button", timeout: 3000, pause: 0 },
      { action: "click", selector: "#late-submit", timeout: 5000, pause: 0 },
      { action: "waitFor", text: "Submitted", timeout: 3000, pause: 0 },
    ],
  }));
  const { stdout } = await exec(process.execPath, [cli, "record", "--config", okStory, "--out", okOut, "--json"], {
    windowsHide: true, timeout: CLI_TIMEOUT,
  });
  const okRes = parseCliJson(stdout, "late async record");
  assert.equal(okRes.ok, true);
  assert.deepEqual(hits, ["Alpha"]);
  assert.equal(posts, 1, "slow POST must be submitted exactly once");

  // Shared timeout budget: target mounts at 350ms disabled and enables at 850ms.
  // With a shared 600ms step timeout, it must time out instead of getting a fresh 600ms for actionability.
  const budgetStory = path.join(dir, "budget.json");
  const budgetOut = path.join(dir, "out-budget");
  await writeFile(budgetStory, JSON.stringify({
    url: `${baseUrl}/budget`,
    viewport: { width: 640, height: 480 },
    initialWait: 0,
    tail: 50,
    steps: [
      { action: "click", selector: "#start", pause: 0 },
      { action: "click", selector: "#late-gated", timeout: 600, pause: 0 },
    ],
  }));
  await assert.rejects(
    exec(process.execPath, [cli, "record", "--config", budgetStory, "--out", budgetOut, "--json"], {
      windowsHide: true, timeout: CLI_TIMEOUT,
    }),
    (error) => {
      const report = parseCliJson(error.stdout, "shared budget timeout", error);
      assert.equal(report.ok, false);
      assert.equal(report.error.code, "STEP_TIMEOUT");
      return true;
    },
  );
  assert.equal(gatedClicks, 0, "timed-out shared budget step must never click the target");
});

test("record waitFor matches first visible copy when hidden duplicates precede it", { timeout: 120000 }, async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "tabretake-waitfor-visible-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const server = createServer((req, res) => {
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    if (req.url === "/only-hidden") {
      res.end('<!doctype html><div class="toast" style="display:none">Done</div>');
      return;
    }
    res.end(`<!doctype html>
      <div class="toast" style="display:none">Old hidden toast</div>
      <div id="live-toast" class="toast" hidden>Saved toast</div>
      <span style="display:none">Operation complete</span>
      <p id="live-text" hidden>Operation complete</p>
      <script>
        setTimeout(() => {
          document.getElementById("live-toast").hidden = false;
          document.getElementById("live-text").hidden = false;
        }, 250);
      </script>`);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  const okFile = path.join(dir, "waitfor-ok.json");
  await writeFile(okFile, JSON.stringify({
    url: `${baseUrl}/`,
    viewport: { width: 640, height: 480 },
    initialWait: 0,
    tail: 50,
    steps: [
      { action: "waitFor", selector: ".toast", timeout: 2500, pause: 0 },
      { action: "waitFor", text: "Operation complete", timeout: 2500, pause: 0 },
    ],
  }));
  const { stdout } = await exec(process.execPath, [cli, "record", "--config", okFile, "--out", path.join(dir, "ok"), "--json"], {
    windowsHide: true, timeout: CLI_TIMEOUT,
  });
  assert.equal(parseCliJson(stdout, "waitFor first visible").ok, true);

  const failFile = path.join(dir, "waitfor-fail.json");
  await writeFile(failFile, JSON.stringify({
    url: `${baseUrl}/only-hidden`,
    viewport: { width: 640, height: 480 },
    initialWait: 0,
    tail: 50,
    steps: [{ action: "waitFor", selector: ".toast", timeout: 200, pause: 0 }],
  }));
  await assert.rejects(
    exec(process.execPath, [cli, "record", "--config", failFile, "--out", path.join(dir, "fail"), "--json"], {
      windowsHide: true, timeout: CLI_TIMEOUT,
    }),
    (error) => {
      const report = parseCliJson(error.stdout, "waitFor hidden only", error);
      assert.equal(report.ok, false);
      assert.equal(report.error.code, "STEP_TIMEOUT");
      assert.equal(report.error.diagnostics.resolved?.visible, false);
      return true;
    },
  );
});

test("record handles async select options and rejects covered selects with STEP_TIMEOUT", { timeout: 120000 }, async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "tabretake-select-async-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const events = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url, "http://localhost");
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    if (url.pathname === "/state") {
      events.push(Object.fromEntries(url.searchParams));
      res.writeHead(204).end();
      return;
    }
    const covered = url.pathname === "/covered";
    res.end(`<!doctype html>
      ${covered ? "" : '<button id="load-opts">Load plans</button>'}
      <select id="plan" style="position:absolute;left:40px;top:60px;width:160px;height:36px"
        onchange="fetch('/state?kind=change&val=' + encodeURIComponent(this.value), { keepalive: true })">
        <option value="init">Loading...</option>
      </select>
      ${covered ? '<div id="overlay" onclick="fetch(\'/state?kind=overlay\', { keepalive: true })" style="position:fixed;inset:0;background:rgba(0,0,0,0.25);z-index:10">Blocking</div>' : ""}
      <script>
        const sel = document.getElementById("plan");
        ${covered ? `
          const o = document.createElement("option");
          o.value = "pro";
          o.textContent = "Pro Plan";
          sel.append(o);
        ` : `
          document.getElementById("load-opts").addEventListener("click", () => {
            setTimeout(() => {
              const a = document.createElement("option");
              a.value = "pro";
              a.textContent = "Pro Plan";
              const b = document.createElement("option");
              b.value = "team";
              b.textContent = "Team Plan";
              sel.append(a, b);
            }, 700);
          });
        `}
      </script>`);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  const asyncFile = path.join(dir, "async.json");
  await writeFile(asyncFile, JSON.stringify({
    url: `${baseUrl}/async`,
    viewport: { width: 640, height: 480 },
    initialWait: 0,
    tail: 50,
    steps: [
      { action: "click", selector: "#load-opts", pause: 0 },
      { action: "select", selector: "#plan", value: "Pro Plan", timeout: 3000, pause: 0 },
      { action: "select", selector: "#plan", value: "team", timeout: 3000, pause: 0 },
    ],
  }));
  const { stdout } = await exec(process.execPath, [cli, "record", "--config", asyncFile, "--out", path.join(dir, "async"), "--json"], {
    windowsHide: true, timeout: CLI_TIMEOUT,
  });
  assert.equal(parseCliJson(stdout, "async select").ok, true);
  assert.deepEqual(events, [
    { kind: "change", val: "pro" },
    { kind: "change", val: "team" },
  ]);

  events.length = 0;
  const coveredFile = path.join(dir, "covered.json");
  await writeFile(coveredFile, JSON.stringify({
    url: `${baseUrl}/covered`,
    viewport: { width: 640, height: 480 },
    initialWait: 0,
    tail: 50,
    steps: [{ action: "select", selector: "#plan", value: "pro", timeout: 200, pause: 0 }],
  }));
  await assert.rejects(
    exec(process.execPath, [cli, "record", "--config", coveredFile, "--out", path.join(dir, "covered"), "--json"], {
      windowsHide: true, timeout: CLI_TIMEOUT,
    }),
    (error) => {
      const report = parseCliJson(error.stdout, "covered select", error);
      assert.equal(report.ok, false);
      assert.equal(report.error.code, "STEP_TIMEOUT");
      assert.equal(report.error.diagnostics.coveredBy?.selector, "#overlay");
      return true;
    },
  );
  assert.deepEqual(events, [], "covered select must not trigger change or click overlay");
});

test("record enforces strictTarget exact matching, rejects prepended and mid-wait duplicates, and keeps legacy stories working", { timeout: 180000 }, async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "tabretake-strict-target-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const hits = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    if (url.pathname === "/hit") {
      hits.push(url.searchParams.get("which"));
      res.writeHead(204).end();
      return;
    }
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    const helper = `<script>function hit(w){fetch('/hit?which='+encodeURIComponent(w),{keepalive:true})}</script>`;
    if (url.pathname === "/two-rows") {
      res.end(`<!doctype html>${helper}<ul><li><button onclick="hit('new')">Open</button></li><li><button onclick="hit('original')">Open</button></li></ul>`);
    } else if (url.pathname === "/late-exact") {
      res.end(`<!doctype html>${helper}
        <button id="start" onclick="setTimeout(()=>document.getElementById('target').hidden=false,350)">Start</button>
        <button onclick="hit('all')">Open all</button>
        <button id="target" hidden onclick="hit('exact')">Open</button>`);
    } else if (url.pathname === "/reordered-hidden") {
      res.end(`<!doctype html>${helper}<ul><li hidden><button onclick="hit('hidden')">Open</button></li><li><button onclick="hit('other')">Other</button></li><li><button onclick="hit('original')">Open</button></li></ul>`);
    } else if (url.pathname === "/disabled-dup") {
      res.end(`<!doctype html>${helper}
        <button id="start">Start</button>
        <ul id="u"><li><button id="orig" disabled onclick="hit('original')">Open</button></li></ul>
        <script>
          document.getElementById('start').addEventListener('click', () => {
            setTimeout(() => {
              const li = document.createElement('li');
              li.innerHTML = '<button onclick="hit(\\'new\\')">Open</button>';
              document.getElementById('u').prepend(li);
            }, 250);
            setTimeout(() => { document.getElementById('orig').disabled = false; }, 750);
          });
        </script>`);
    } else if (url.pathname === "/disabled-reorder") {
      res.end(`<!doctype html>${helper}
        <button id="start">Start</button>
        <ul id="u" style="list-style:none;padding:0;margin:0"><li id="a"><button id="orig" disabled style="height:40px" onclick="hit('original')">Open</button></li><li id="b"><button style="height:80px">Other</button></li></ul>
        <script>
          document.getElementById('start').addEventListener('click', () => {
            setTimeout(() => { document.getElementById('u').append(document.getElementById('a')); }, 180);
            setTimeout(() => { document.getElementById('orig').disabled = false; }, 420);
          });
        </script>`);
    } else {
      res.end("<!doctype html>ok");
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  const runStory = async (name, pathname, steps) => {
    const file = path.join(dir, `${name}.json`);
    const out = path.join(dir, name);
    await writeFile(file, JSON.stringify({
      url: `${baseUrl}${pathname}`,
      viewport: { width: 640, height: 480 },
      initialWait: 0,
      tail: 50,
      steps,
    }));
    return exec(process.execPath, [cli, "record", "--config", file, "--out", out, "--json"], {
      windowsHide: true, timeout: CLI_TIMEOUT,
    });
  };

  // 1. Prepended duplicate Open row -> TARGET_AMBIGUOUS, diagnostics include strictTarget:true, 0 requests.
  hits.length = 0;
  await assert.rejects(
    runStory("two-rows", "/two-rows", [{ action: "click", role: "button", name: "Open", strictTarget: true, timeout: 2500, pause: 0 }]),
    (error) => {
      const report = parseCliJson(error.stdout, "strictTarget two-rows", error);
      assert.equal(report.ok, false);
      assert.equal(report.error.code, "TARGET_AMBIGUOUS");
      assert.deepEqual(report.error.diagnostics.locator, { strictTarget: true, role: "button", name: "Open" });
      return true;
    },
  );
  assert.deepEqual(hits, [], "strictTarget ambiguity must produce zero clicks");

  // 2. Open all visible before exact Open -> waits and clicks exact Open once.
  hits.length = 0;
  const lateRes = parseCliJson(
    (await runStory("late-exact", "/late-exact", [
      { action: "click", selector: "#start", pause: 0 },
      { action: "click", role: "button", name: "Open", strictTarget: true, timeout: 3000, pause: 50 },
    ])).stdout,
    "strictTarget late-exact",
  );
  assert.equal(lateRes.ok, true);
  assert.deepEqual(hits, ["exact"]);

  // 3. Reordered list with hidden duplicate -> clicks original once.
  hits.length = 0;
  const hiddenRes = parseCliJson(
    (await runStory("reordered-hidden", "/reordered-hidden", [{ action: "click", role: "button", name: "Open", strictTarget: true, timeout: 2000, pause: 50 }])).stdout,
    "strictTarget reordered-hidden",
  );
  assert.equal(hiddenRes.ok, true);
  assert.deepEqual(hits, ["original"]);

  // 4. Duplicate row prepended while original is disabled -> TARGET_AMBIGUOUS, 0 requests.
  hits.length = 0;
  await assert.rejects(
    runStory("disabled-dup", "/disabled-dup", [
      { action: "click", selector: "#start", pause: 0 },
      { action: "click", role: "button", name: "Open", strictTarget: true, timeout: 2500, pause: 0 },
    ]),
    (error) => {
      const report = parseCliJson(error.stdout, "strictTarget disabled-dup", error);
      assert.equal(report.ok, false);
      assert.equal(report.error.code, "TARGET_AMBIGUOUS");
      return true;
    },
  );
  assert.deepEqual(hits, [], "mid-wait duplicate must produce zero clicks");

  // 5. Reordered while disabled (still unique) -> clicks original once.
  hits.length = 0;
  const reorderRes = parseCliJson(
    (await runStory("disabled-reorder", "/disabled-reorder", [
      { action: "click", selector: "#start", pause: 0 },
      { action: "click", role: "button", name: "Open", strictTarget: true, timeout: 2500, pause: 50 },
    ])).stdout,
    "strictTarget disabled-reorder",
  );
  assert.equal(reorderRes.ok, true);
  assert.deepEqual(hits, ["original"]);

  // 6. Legacy story without strictTarget still works on Open all + hidden Open.
  hits.length = 0;
  const legacyRes = parseCliJson(
    (await runStory("legacy", "/late-exact", [
      { action: "click", selector: "#start", pause: 0 },
      { action: "click", role: "button", name: "Open", timeout: 2000, pause: 50 },
    ])).stdout,
    "legacy non-strict",
  );
  assert.equal(legacyRes.ok, true);
  assert.deepEqual(hits, ["all"]);
});

test("record aborts type on focus theft without leaking to other inputs or submitting", { timeout: 180000 }, async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "tabretake-type-focus-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const submits = [];
  const otherLeaks = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    if (url.pathname === "/save") {
      submits.push(url.searchParams.get("v"));
      res.writeHead(204).end();
      return;
    }
    if (url.pathname === "/leak") {
      otherLeaks.push(url.searchParams.get("v"));
      res.writeHead(204).end();
      return;
    }
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    if (url.pathname === "/split-main") {
      res.end(`<!doctype html>
        <label>Title<input id="title" oninput="if(this.value.length===2)document.querySelector('#other').focus()"></label>
        <input id="other" oninput="fetch('/leak?v='+encodeURIComponent(this.value),{keepalive:true})">
        <button id="save" onclick="fetch('/save?v='+encodeURIComponent(document.querySelector('#title').value+'|'+document.querySelector('#other').value),{keepalive:true})">Save</button>`);
    } else if (url.pathname === "/split-keydown") {
      res.end(`<!doctype html>
        <input id="a">
        <input id="b" oninput="fetch('/leak?v='+encodeURIComponent(this.value),{keepalive:true})">
        <button id="save" onclick="fetch('/save?v='+encodeURIComponent(document.querySelector('#a').value+'|'+document.querySelector('#b').value),{keepalive:true})">Save</button>
        <script>document.getElementById('a').onkeydown = (e) => { if (e.key === 'c') document.getElementById('b').focus(); };</script>`);
    } else if (url.pathname === "/frame-steal") {
      res.end(`<!doctype html>
        <input id="inner-title" oninput="if(this.value.length===2)window.top.document.querySelector('#host-other').focus()">
        <input id="inner-kd">
        <button id="save" onclick="fetch('/save?v='+encodeURIComponent(document.querySelector('#inner-title').value+'|'+document.querySelector('#inner-kd').value+'|'+window.top.document.querySelector('#host-other').value),{keepalive:true})">Save</button>
        <script>document.getElementById('inner-kd').onkeydown = (e) => { if (e.key === 'c') window.top.document.querySelector('#host-other').focus(); };</script>`);
    } else if (url.pathname === "/split-iframe") {
      res.end(`<!doctype html>
        <input id="host-other" oninput="fetch('/leak?v='+encodeURIComponent(this.value),{keepalive:true})">
        <iframe id="embed" src="/frame-steal" style="width:420px;height:140px;border:0"></iframe>`);
    } else if (url.pathname === "/frame-ok") {
      res.end(`<!doctype html><input id="inner-ok">`);
    } else if (url.pathname === "/normal-ok") {
      res.end(`<!doctype html>
        <input id="formatted">
        <input id="month" oninput="if(this.value.length===2)document.querySelector('#year').focus()">
        <input id="year">
        <iframe id="embed" src="/frame-ok" style="width:320px;height:80px;border:0"></iframe>
        <button id="save">Save</button>
        <script>
          const f = document.getElementById("formatted");
          f.addEventListener("input", () => {
            const d = f.value.replace(/\\D/g, "").slice(0, 6);
            f.value = d.length > 3 ? d.slice(0, 3) + "-" + d.slice(3) : d;
          });
          document.getElementById("save").addEventListener("click", () => {
            const inner = document.getElementById("embed").contentDocument.getElementById("inner-ok").value;
            fetch('/save?v=' + encodeURIComponent(f.value + '|' + document.getElementById("month").value + '|' + document.getElementById("year").value + '|' + inner), { keepalive: true });
          });
        </script>`);
    } else {
      res.end("<!doctype html>ok");
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  const runStory = async (name, pathname, steps) => {
    const file = path.join(dir, `${name}.json`);
    const out = path.join(dir, name);
    await writeFile(file, JSON.stringify({
      url: `${baseUrl}${pathname}`,
      viewport: { width: 640, height: 480 },
      initialWait: 0,
      tail: 50,
      steps,
    }));
    return exec(process.execPath, [cli, "record", "--config", file, "--out", out, "--json"], {
      windowsHide: true, timeout: CLI_TIMEOUT,
    });
  };

  // 1. Main page focus steal: fails at step 0, zero leak into #other, zero /save requests.
  submits.length = 0;
  otherLeaks.length = 0;
  await assert.rejects(
    runStory("split-main", "/split-main", [
      { action: "type", selector: "#title", value: "abcdef", pause: 50 },
      { action: "click", selector: "#save", pause: 50 },
    ]),
    (error) => {
      const report = parseCliJson(error.stdout, "type split-main", error);
      assert.equal(report.ok, false);
      assert.equal(report.error.code, "STEP_FAILED");
      assert.match(report.error.message, /^Type target lost focus before typing finished\./);
      assert.ok(!report.error.message.includes("abcdef"));
      assert.deepEqual(report.error.step, { index: 0, action: "type", path: "/steps/0" });
      assert.deepEqual(report.error.recovery, { actionsExecuted: true });
      assert.doesNotMatch(report.error.hint, /Retry:|before retrying|retry record|tabretake run/i);
      return true;
    },
  );
  assert.deepEqual(otherLeaks, [], "#other must receive zero leaked characters");
  assert.deepEqual(submits, [], "save button must never be clicked after type focus loss");

  // 1b. Main page keydown focus steal on both 'abc' (final char) and 'abcdef': zero leak into #b, zero /save requests.
  for (const sample of ["abc", "abcdef"]) {
    submits.length = 0;
    otherLeaks.length = 0;
    await assert.rejects(
      runStory(`split-keydown-${sample}`, "/split-keydown", [
        { action: "type", selector: "#a", value: sample, pause: 30 },
        { action: "click", selector: "#save", pause: 50 },
      ]),
      (error) => {
        const report = parseCliJson(error.stdout, `type keydown ${sample}`, error);
        assert.equal(report.ok, false);
        assert.equal(report.error.code, "STEP_FAILED");
        assert.deepEqual(report.error.step, { index: 0, action: "type", path: "/steps/0" });
        return true;
      },
    );
    assert.deepEqual(otherLeaks, [], `#b must receive zero leaked characters on keydown steal (${sample})`);
    assert.deepEqual(submits, [], `save must never run after keydown steal (${sample})`);
  }

  // 2. Iframe -> host focus steal (oninput and onkeydown on final char): fails at step 0, zero leak into #host-other, zero /save requests.
  for (const [caseName, selector, sample] of [
    ["split-iframe", "#inner-title", "abcdef"],
    ["split-iframe-kd", "#inner-kd", "abc"],
  ]) {
    submits.length = 0;
    otherLeaks.length = 0;
    await assert.rejects(
      runStory(caseName, "/split-iframe", [
        { action: "type", frame: "#embed", selector, value: sample, pause: 50 },
        { action: "click", frame: "#embed", selector: "#save", pause: 50 },
      ]),
      (error) => {
        const report = parseCliJson(error.stdout, `type ${caseName}`, error);
        assert.equal(report.ok, false);
        assert.equal(report.error.code, "STEP_FAILED");
        assert.deepEqual(report.error.step, { index: 0, action: "type", path: "/steps/0" });
        return true;
      },
    );
    assert.deepEqual(otherLeaks, [], `#host-other must receive zero leaked characters (${caseName})`);
    assert.deepEqual(submits, [], `iframe save must never run after type focus loss (${caseName})`);
  }

  // 3. Normal formatted input + final-char auto-advance + iframe special-character input succeeds and submits once.
  submits.length = 0;
  const okRes = parseCliJson(
    (await runStory("normal-ok", "/normal-ok", [
      { action: "type", selector: "#formatted", value: "123456", pause: 0 },
      { action: "type", selector: "#month", value: "12", pause: 0 },
      { action: "type", selector: "#year", value: "26", pause: 0 },
      { action: "type", frame: "#embed", selector: "#inner-ok", value: 'A+B "中文" !', pause: 0 },
      { action: "click", selector: "#save", pause: 50 },
    ])).stdout,
    "normal formatted + iframe type",
  );
  assert.equal(okRes.ok, true);
  assert.deepEqual(submits, ['123-456|12|26|A+B "中文" !']);
});

test("record distinguishes safe pre-action failures from may-have-executed and executed side effects", { timeout: 180000 }, async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "tabretake-side-effects-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const slowPosts = [];
  const mutations = [];
  const server = createServer((req, res) => {
    const u = new URL(req.url, "http://127.0.0.1");
    if (u.pathname === "/slow-submit") {
      slowPosts.push(req.method);
      // Hold navigation open until the client times out after submitting.
      req.resume();
      return;
    }
    if (u.pathname === "/mutate") {
      mutations.push(u.searchParams.get("k"));
      res.writeHead(204).end();
      return;
    }
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    if (u.pathname === "/slow-form") {
      res.end(`<!doctype html><form method="post" action="/slow-submit"><button id="pay">Pay</button></form>`);
    } else if (u.pathname === "/late-mask") {
      res.end(`<!doctype html>
        <button id="pay" onmouseenter="setTimeout(() => { document.getElementById('mask').style.display='block'; }, 70)"
          onclick="fetch('/mutate?k=mask-click',{method:'POST',keepalive:true})">Pay</button>
        <div id="mask" style="display:none;position:fixed;inset:0;background:rgba(0,0,0,0.4);z-index:10">Processing</div>`);
    } else if (u.pathname === "/actions") {
      res.end(`<!doctype html>
        <button id="btn" onclick="fetch('/mutate?k=click',{method:'POST',keepalive:true})">Click</button>
        <input id="inp" autofocus onkeydown="if(event.key==='Enter')fetch('/mutate?k=press',{method:'POST',keepalive:true})">
        <select id="sel" onchange="fetch('/mutate?k=select:'+this.value,{method:'POST',keepalive:true})">
          <option value="a">Alpha</option>
          <option value="b">Beta</option>
        </select>
        <script>document.getElementById('inp').focus();</script>`);
    } else if (u.pathname === "/strict-onfocus") {
      res.end(`<!doctype html>
        <div id="host"><input class="field" onfocus="if(!this.dataset.fired){this.dataset.fired='1';fetch('/mutate?k=onfocus',{method:'POST',keepalive:true});document.getElementById('host').insertAdjacentHTML('beforeend','<input class=field>')}"></div>`);
    } else if (u.pathname === "/hover-mask") {
      res.end(`<!doctype html>
        <button id="target" onmouseenter="if(!this.dataset.h){this.dataset.h='1';fetch('/mutate?k=hover-post',{method:'POST',keepalive:true});document.getElementById('mask').style.display='block';}">Hover</button>
        <input id="inp" onmouseenter="if(!this.dataset.h){this.dataset.h='1';fetch('/mutate?k=type-hover',{method:'POST',keepalive:true});document.getElementById('mask').style.display='block';}">
        <select id="sel" onmouseenter="if(!this.dataset.h){this.dataset.h='1';fetch('/mutate?k=select-hover',{method:'POST',keepalive:true});document.getElementById('mask').style.display='block';}">
          <option value="a">Alpha</option><option value="b">Beta</option>
        </select>
        <div id="mask" style="display:none;position:fixed;inset:0;background:rgba(0,0,0,0.4);z-index:10">Mask</div>`);
    } else if (u.pathname === "/win-capture") {
      res.end(`<!doctype html>
        <button id="go">Go</button>
        <input id="inp">
        <select id="sel"><option value="a">A</option><option value="b">B</option></select>
        <script>
          window.addEventListener("click", (e) => {
            fetch('/mutate?k=winclick:' + (e.target?.id || e.target?.tagName), { method: 'POST', keepalive: true });
          }, true);
        </script>`);
    } else {
      res.end("<!doctype html><button id='only'>Only</button>");
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => {
    server.closeAllConnections?.();
    server.close(resolve);
  }));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  // 1. Slow form POST reaches server then times out -> single POST, actionsMayHaveExecuted:true, no retry hint in JSON or text.
  const slowFile = path.join(dir, "slow.json");
  await writeFile(slowFile, JSON.stringify({
    url: `${baseUrl}/slow-form`,
    viewport: { width: 480, height: 320 },
    initialWait: 0,
    tail: 50,
    steps: [{ action: "click", selector: "#pay", timeout: 2000, pause: 0 }],
  }));
  for (const asJson of [true, false]) {
    const before = slowPosts.length;
    await assert.rejects(
      exec(process.execPath, [cli, "record", "--config", slowFile, "--out", path.join(dir, `slow-${asJson}`), ...(asJson ? ["--json"] : [])], {
        windowsHide: true, timeout: CLI_TIMEOUT,
      }),
      (error) => {
        if (asJson) {
          const report = parseCliJson(error.stdout, "slow POST json", error);
          assert.equal(report.error.code, "STEP_TIMEOUT");
          assert.equal(report.error.diagnostics.snapshotPath, null);
          assert.equal(report.error.diagnostics.screenshotPath, null);
          assert.deepEqual(report.error.recovery, { actionsMayHaveExecuted: true });
          assert.equal(report.error.recovery.command, undefined);
          assert.equal(report.error.recovery.args, undefined);
          assert.doesNotMatch(report.error.hint, /Retry:|before retrying|retry record|tabretake run/i);
        } else {
          assert.match(error.stderr, /may already have taken effect/i);
          assert.doesNotMatch(error.stderr, /Retry:|before retrying|retry record|tabretake run/i);
        }
        return true;
      },
    );
    assert.equal(slowPosts.length - before, 1, "timed-out slow form POST must never auto-retry");
  }

  // 2. Late overlay appearing after trial causes unknown dispatch outcome -> actionsMayHaveExecuted:true + coveredBy + no retry hint.
  const maskFile = path.join(dir, "late-mask.json");
  await writeFile(maskFile, JSON.stringify({
    url: `${baseUrl}/late-mask`,
    viewport: { width: 480, height: 320 },
    initialWait: 0,
    tail: 50,
    steps: [{ action: "click", selector: "#pay", timeout: 1500, pause: 0 }],
  }));
  await assert.rejects(
    exec(process.execPath, [cli, "record", "--config", maskFile, "--out", path.join(dir, "out-mask"), "--json"], {
      windowsHide: true, timeout: CLI_TIMEOUT,
    }),
    (error) => {
      const report = parseCliJson(error.stdout, "late mask", error);
      assert.equal(report.error.code, "STEP_TIMEOUT");
      assert.deepEqual(report.error.recovery, { actionsMayHaveExecuted: true });
      assert.equal(report.error.diagnostics?.coveredBy?.selector, "#mask");
      assert.match(report.error.hint, /#mask/);
      assert.doesNotMatch(report.error.hint, /Retry:|before retrying|retry record|tabretake run/i);
      return true;
    },
  );

  // 3. Prior step click/press/select executes, then step 1 fails -> actionsExecuted:true, no retry hint in JSON or text.
  for (const [label, step0] of [
    ["click", { action: "click", selector: "#btn", pause: 0 }],
    ["press", { action: "press", key: "Enter", pause: 0 }],
    ["select", { action: "select", selector: "#sel", value: "b", pause: 0 }],
  ]) {
    const file = path.join(dir, `prior-${label}.json`);
    await writeFile(file, JSON.stringify({
      url: `${baseUrl}/actions`,
      viewport: { width: 480, height: 320 },
      initialWait: 0,
      tail: 50,
      steps: [step0, { action: "click", selector: "#missing", timeout: 180, pause: 0 }],
    }));
    await assert.rejects(
      exec(process.execPath, [cli, "record", "--config", file, "--out", path.join(dir, `out-prior-${label}`), "--json"], {
        windowsHide: true, timeout: CLI_TIMEOUT,
      }),
      (error) => {
        const report = parseCliJson(error.stdout, `prior-${label}`, error);
        assert.equal(report.error.code, "TARGET_NOT_FOUND");
        assert.equal(report.error.step.index, 1);
        assert.deepEqual(report.error.recovery, { actionsExecuted: true });
        assert.doesNotMatch(report.error.hint, /Retry:|before retrying|retry record|tabretake run/i);
        return true;
      },
    );
  }
  assert.ok(mutations.includes("click"));
  assert.ok(mutations.includes("press"), "press step must actually focus #inp and emit the Enter POST");
  assert.ok(mutations.includes("select:b"));

  // 3b. strictTarget input onfocus POST + duplicate same-class input -> TARGET_AMBIGUOUS with actionsExecuted:true, no retry.
  const strictFocusFile = path.join(dir, "strict-onfocus.json");
  await writeFile(strictFocusFile, JSON.stringify({
    url: `${baseUrl}/strict-onfocus`,
    viewport: { width: 480, height: 320 },
    initialWait: 0,
    tail: 50,
    steps: [{ action: "type", selector: "input.field", value: "hello", strictTarget: true, pause: 0 }],
  }));
  await assert.rejects(
    exec(process.execPath, [cli, "record", "--config", strictFocusFile, "--out", path.join(dir, "out-strict-onfocus"), "--json"], {
      windowsHide: true, timeout: CLI_TIMEOUT,
    }),
    (error) => {
      const report = parseCliJson(error.stdout, "strict-onfocus", error);
      assert.equal(report.error.code, "TARGET_AMBIGUOUS");
      assert.deepEqual(report.error.recovery, { actionsExecuted: true });
      assert.doesNotMatch(report.error.hint, /Retry:|before retrying|retry record|tabretake run/i);
      return true;
    },
  );
  assert.equal(mutations.filter((m) => m === "onfocus").length, 1);

  // 3c. hover / type / select pointer approach triggering mouseenter POST + mask -> actionsMayHaveExecuted:true, no retry.
  for (const [label, step, expectedKey] of [
    ["hover", { action: "hover", selector: "#target", timeout: 1500, pause: 0 }, "hover-post"],
    ["type", { action: "type", selector: "#inp", value: "abc", timeout: 1500, pause: 0 }, "type-hover"],
    ["select", { action: "select", selector: "#sel", value: "b", timeout: 1500, pause: 0 }, "select-hover"],
  ]) {
    const file = path.join(dir, `mouseenter-${label}.json`);
    await writeFile(file, JSON.stringify({
      url: `${baseUrl}/hover-mask`,
      viewport: { width: 480, height: 320 },
      initialWait: 0,
      tail: 50,
      steps: [step],
    }));
    await assert.rejects(
      exec(process.execPath, [cli, "record", "--config", file, "--out", path.join(dir, `out-me-${label}`), "--json"], {
        windowsHide: true, timeout: CLI_TIMEOUT,
      }),
      (error) => {
        const report = parseCliJson(error.stdout, `mouseenter-${label}`, error);
        assert.equal(report.error.code, "STEP_TIMEOUT");
        assert.deepEqual(report.error.recovery, { actionsMayHaveExecuted: true });
        assert.equal(report.error.diagnostics?.coveredBy?.selector, "#mask");
        assert.doesNotMatch(report.error.hint, /Retry:|before retrying|retry record|tabretake run/i);
        return true;
      },
    );
    assert.equal(mutations.filter((m) => m === expectedKey).length, 1);
  }

  // 3d. Window capture click listener fires once for click, once for type, and zero times for select/hover/drag.
  const winCapFile = path.join(dir, "win-capture.json");
  await writeFile(winCapFile, JSON.stringify({
    url: `${baseUrl}/win-capture`,
    viewport: { width: 480, height: 320 },
    initialWait: 0,
    tail: 50,
    steps: [
      { action: "hover", selector: "#go", pause: 0 },
      { action: "select", selector: "#sel", value: "b", pause: 0 },
      { action: "click", selector: "#go", pause: 0 },
      { action: "type", selector: "#inp", value: "hi", pause: 0 },
    ],
  }));
  const winCapRes = parseCliJson(
    (await exec(process.execPath, [cli, "record", "--config", winCapFile, "--out", path.join(dir, "out-wincap"), "--json"], {
      windowsHide: true, timeout: CLI_TIMEOUT,
    })).stdout,
    "win-capture",
  );
  assert.equal(winCapRes.ok, true);
  assert.deepEqual(
    mutations.filter((m) => m.startsWith("winclick:")),
    ["winclick:go", "winclick:inp"],
    "only real click and type focus clicks should trigger window capture click listeners",
  );

  // Leave time for visibility and stability checks on busy runners. This
  // case must reach the option lookup before its deadline expires.
  const missingOptFile = path.join(dir, "missing-opt.json");
  const beforeMissingOption = mutations.length;
  await writeFile(missingOptFile, JSON.stringify({
    url: `${baseUrl}/actions`,
    viewport: { width: 480, height: 320 },
    initialWait: 0,
    tail: 50,
    steps: [{ action: "select", selector: "#sel", value: "missing-option", timeout: 1500, pause: 0 }],
  }));
  await assert.rejects(
    exec(process.execPath, [cli, "record", "--config", missingOptFile, "--out", path.join(dir, "out-missing-opt"), "--json"], {
      windowsHide: true, timeout: CLI_TIMEOUT,
    }),
    (error) => {
      const report = parseCliJson(error.stdout, "missing-opt", error);
      assert.equal(report.error.code, "TARGET_NOT_FOUND");
      assert.equal(report.error.recovery, undefined, "pre-action failure must stay safely retryable");
      assert.match(report.error.message, /^Could not find a matching option for select step\./);
      return true;
    },
  );
  assert.equal(mutations.length, beforeMissingOption, "a missing option must not trigger a change");
});

test("preview blocks outer-covered animated iframe targets and clicks deep targets in tall iframes once", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "tabretake-iframe-r4-"));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const events = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    if (req.method === "POST" && url.pathname === "/hit") {
      events.push(url.searchParams.get("who") || "unknown");
      res.statusCode = 200;
      res.end("ok");
      return;
    }
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    if (url.pathname === "/anim-child") {
      res.end(`<!doctype html><html><head><style>
        body{margin:0}
        @keyframes slide { from { transform: translateX(0px) } to { transform: translateX(28px) } }
        #pay { position:absolute; top:30px; left:20px; width:160px; height:44px; animation: slide 0.25s linear infinite; }
      </style></head><body>
        <button id="pay" onclick="fetch('/hit?who=pay',{method:'POST'})">Pay</button>
      </body></html>`);
      return;
    }
    if (url.pathname === "/anim-outer") {
      res.end(`<!doctype html><html><body style="margin:0">
        <iframe id="child" src="/anim-child" style="border:0;width:320px;height:160px;display:block"></iframe>
        <button id="cover" style="position:fixed;inset:0;width:100%;height:100%;z-index:99;opacity:0.4" onclick="fetch('/hit?who=outer',{method:'POST'})">Cover</button>
      </body></html>`);
      return;
    }
    if (url.pathname === "/tall-child") {
      res.end(`<!doctype html><html><body style="margin:0;width:560px;height:1500px;position:relative">
        <button id="deep" style="position:absolute;top:1200px;left:40px;width:120px;height:40px"
          onclick="fetch('/hit?who=deep',{method:'POST'})">Deep</button>
        <script>
          window.addEventListener("click", () => fetch('/hit?who=winclick', { method: 'POST' }), true);
        </script>
      </body></html>`);
      return;
    }
    if (url.pathname === "/tall-outer") {
      res.end(`<!doctype html><html><body style="margin:0">
        <iframe id="tall" src="/tall-child" style="border:0;width:560px;height:1500px;display:block"></iframe>
      </body></html>`);
      return;
    }
    res.statusCode = 404;
    res.end("not found");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  const coveredStory = path.join(dir, "covered-anim.json");
  await writeFile(coveredStory, JSON.stringify({
    url: `${baseUrl}/anim-outer`,
    viewport: { width: 640, height: 480 },
    initialWait: 0,
    tail: 50,
    steps: [{ action: "click", frame: "#child", selector: "#pay", timeout: 2400, pause: 0 }],
  }));
  await assert.rejects(
    exec(process.execPath, [cli, "preview", "--headless", "--config", coveredStory, "--out", path.join(dir, "out-covered"), "--json"], {
      windowsHide: true, timeout: CLI_TIMEOUT,
    }),
    (error) => {
      const report = parseCliJson(error.stdout, "covered animated iframe", error);
      assert.equal(report.ok, false);
      assert.equal(report.error.code, "STEP_TIMEOUT");
      assert.equal(report.error.recovery, undefined);
      return true;
    },
  );
  assert.deepEqual(events, [], "outer-covered animated iframe target must produce zero clicks");

  const tallStory = path.join(dir, "tall-iframe.json");
  await writeFile(tallStory, JSON.stringify({
    url: `${baseUrl}/tall-outer`,
    viewport: { width: 640, height: 480 },
    initialWait: 0,
    tail: 50,
    steps: [{ action: "click", frame: "#tall", selector: "#deep", timeout: 4000, pause: 0 }],
  }));
  const tallRes = parseCliJson(
    (await exec(process.execPath, [cli, "preview", "--headless", "--config", tallStory, "--out", path.join(dir, "out-tall"), "--json"], {
      windowsHide: true, timeout: CLI_TIMEOUT,
    })).stdout,
    "tall iframe",
  );
  assert.equal(tallRes.ok, true);
  assert.deepEqual(events.sort(), ["deep", "winclick"], "deep tall-iframe target must click once without trial click side effects");
});
