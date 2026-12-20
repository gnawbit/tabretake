import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { link, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { plan } from "../scripts/plan.mjs";

const exec = promisify(execFile);
const root = fileURLToPath(new URL("../", import.meta.url));

test("plan excludes password values from files and logs", { timeout: 120000 }, async (t) => {
  const out = await mkdtemp(path.join(os.tmpdir(), "tabretake-plan-"));
  t.after(() => rm(out, { recursive: true, force: true }));

  const secret = "dummy-password-for-regression";
  const server = createServer((_req, res) => {
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.end(`<!doctype html><title>Plan fixture</title>
      <input id="password" type="password" value="${secret}" aria-label="Account password">
      <input id="confirmation" type="PASSWORD" value="${secret}" placeholder="Confirm password">
      <input id="unlabelled" type="password" value="${secret}">
      <input id="project" value="Release demo">
      <div id="rich-editor" contenteditable="true" role="textbox" aria-label="Memo">Draft</div>
      <div id="plain-editor" contenteditable="plaintext-only">Plain draft</div>`);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const outputPath = path.join(out, "plan.json");
  const { stdout, stderr } = await exec(process.execPath, [
    "bin/tabretake.mjs", "plan",
    "--url", `http://127.0.0.1:${server.address().port}`,
    "--out", outputPath,
  ], { cwd: root, windowsHide: true, timeout: 60000 });

  const json = await readFile(outputPath, "utf8");
  assert.equal(json.includes(secret), false, "plan.json must not contain the password");
  assert.equal((stdout + stderr).includes(secret), false, "logs must not contain the password");

  const { elements } = JSON.parse(json);
  const label = (id) => elements.find((el) => el.selector === `#${id}`)?.text;
  assert.equal(label("password"), "Account password");
  assert.equal(label("confirmation"), "Confirm password");
  assert.equal(label("unlabelled"), "");
  assert.equal(label("project"), "Release demo");
  assert.equal(label("rich-editor"), "Memo");
  assert.equal(elements.filter((el) => el.selector === "#rich-editor").length, 1);
  assert.equal(label("plain-editor"), "Plain draft");
});

test("plan reports form labels and native select choices", { timeout: 120000 }, async (t) => {
  const out = await mkdtemp(path.join(os.tmpdir(), "tabretake-plan-labels-"));
  t.after(() => rm(out, { recursive: true, force: true }));
  const secret = "dummy-labelled-password-for-regression";
  const server = createServer((_req, res) => {
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.end(`<!doctype html><title>Form labels fixture</title>
      <style>label, input, select, textarea { display: block; margin: 4px; }</style>
      <label for="project"> 项目  名称 </label>
      <input id="project" name="project-name" value="Previous project">
      <span id="plan-title">发布方案</span><span id="plan-hint">请选择</span>
      <select id="plan" name="release-plan" aria-labelledby="plan-title missing-id plan-hint" aria-label="Lower priority">
        <option value="">选择方案</option>
        <option value="basic" label="基础版">Basic fallback</option>
        <option value="paused" disabled>暂停版</option>
        <optgroup label="Unavailable" disabled><option value="pro">专业版</option></optgroup>
      </select>
      <label> 简介 <textarea id="description">Existing description</textarea></label>
      <label>地区<select id="region"><option value="cn">中国</option></select></label>
      <input id="aria" aria-label=" 联系邮箱 " placeholder="Fallback" value="demo@example.com">
      <label for="password">账户密码</label><input id="password" type="password" value="${secret}">
      <label for="combined">联系</label><label for="combined">姓名</label><input id="combined">
      <input id="fallback" aria-labelledby="unknown" aria-label="备用名称">
      <select id="disabled" aria-label="不可用方案" disabled><option value="trial">试用版</option></select>
      <input id="placeholder" placeholder="No label fallback">`);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const outputPath = path.join(out, "plan.json");
  const { stdout, stderr } = await exec(process.execPath, [
    "bin/tabretake.mjs", "plan", "--json",
    "--url", `http://127.0.0.1:${server.address().port}`,
    "--out", outputPath,
  ], { cwd: root, windowsHide: true, timeout: 60000 });

  const result = JSON.parse(stdout);
  assert.equal(result.ok, true);
  const json = await readFile(outputPath, "utf8");
  assert.equal((json + stdout + stderr).includes(secret), false);
  const { elements } = JSON.parse(json);
  const byId = (id) => {
    const element = elements.find((el) => el.selector === `#${id}`);
    assert.ok(element, `Expected #${id} in plan`);
    return element;
  };
  for (const [id, label] of Object.entries({
    project: "项目 名称", plan: "发布方案 请选择", description: "简介", region: "地区",
    aria: "联系邮箱", password: "账户密码", combined: "联系 姓名", fallback: "备用名称",
    disabled: "不可用方案",
  })) {
    assert.equal(byId(id).label, label, `Label for #${id}`);
    assert.equal(byId(id).text, label, `Display text for #${id}`);
  }
  assert.equal(byId("project").name, "project-name");
  assert.equal(byId("plan").name, "release-plan");
  assert.deepEqual(byId("plan").options, [
    { label: "选择方案", value: "", disabled: false },
    { label: "基础版", value: "basic", disabled: false },
    { label: "暂停版", value: "paused", disabled: true },
    { label: "专业版", value: "pro", disabled: true },
  ]);
  assert.deepEqual(byId("disabled").options, [
    { label: "试用版", value: "trial", disabled: true },
  ]);
  assert.equal(byId("placeholder").label, "");
  assert.equal(byId("placeholder").text, "No label fallback");
  assert.equal("options" in byId("project"), false);
});

test("plan rejects login state overwrites, directory targets, and alias conflicts while keeping normal login working", { timeout: 120000 }, async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "tabretake-plan-conflicts-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  let hits = 0;
  const server = createServer((req, res) => {
    hits += 1;
    const authed = String(req.headers.cookie || "").includes("demo_session=fictional-cookie");
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.end(`<!doctype html><title>Plan auth fixture</title>
      <button id="public-btn">Public action</button>
      ${authed ? '<button id="authed-btn">Authenticated action</button>' : ""}`);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}/`;

  const loginLog = path.join(dir, "login-calls.log");
  const hookScript = path.join(dir, "plan-login-hook.mjs");
  const runnerScript = path.join(dir, "plan-login-runner.mjs");
  const planUrl = new URL("../scripts/plan.mjs", import.meta.url).href;

  await writeFile(hookScript, `
    let logFile = "";
    export function initialize(data) { logFile = data.loginLog; }
    export async function load(url, context, nextLoad) {
      const result = await nextLoad(url, context);
      if (url.endsWith("/scripts/lib/browser.mjs")) {
        const source = typeof result.source === "string" ? result.source : Buffer.from(result.source).toString("utf8");
        const marker = "export async function loginAndSave(";
        const idx = source.indexOf(marker);
        if (idx >= 0) {
          const stub = [
            'import { appendFile as __appendLoginLog, mkdir as __mkdirLogin, writeFile as __writeLoginState } from "node:fs/promises";',
            'export async function loginAndSave(targetUrl, { statePath = path.resolve("auth.json") } = {}) {',
            '  await __appendLoginLog(' + JSON.stringify(logFile) + ', statePath + "\\\\n");',
            '  await __mkdirLogin(path.dirname(statePath), { recursive: true });',
            '  const parsed = new URL(targetUrl);',
            '  await __writeLoginState(statePath, JSON.stringify({',
            '    cookies: [{ name: "demo_session", value: "fictional-cookie", domain: parsed.hostname, path: "/", expires: -1, httpOnly: false, secure: false, sameSite: "Lax" }],',
            '    origins: [{ origin: parsed.origin, localStorage: [{ name: "demo", value: "fictional" }] }],',
            '  }, null, 2));',
            '  return statePath;',
            '}',
          ].join("\\n");
          return { ...result, source: source.slice(0, idx) + stub };
        }
      }
      return result;
    }
  `);

  await writeFile(runnerScript, `
    import { register } from "node:module";
    const payload = JSON.parse(process.argv[2]);
    Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
    register(${JSON.stringify(pathToFileURL(hookScript).href)}, { data: { loginLog: payload.loginLog } });
    const { plan: runPlan } = await import(${JSON.stringify(planUrl)});
    try {
      await runPlan(payload.args);
      console.log(JSON.stringify({ ok: true }));
    } catch (error) {
      console.log(JSON.stringify({ ok: false, code: error.code || null, message: error.message }));
      process.exitCode = 1;
    }
  `);

  const invoke = async (cwd, args) => {
    await rm(loginLog, { force: true });
    const hitsBefore = hits;
    let rawOut = "";
    try {
      const { stdout } = await exec(process.execPath, [runnerScript, JSON.stringify({ args, loginLog })], {
        cwd, windowsHide: true, timeout: 60000,
      });
      rawOut = stdout;
    } catch (error) {
      rawOut = String(error.stdout ?? "");
      if (!rawOut.trim()) assert.fail(`plan runner failed without JSON: ${String(error.stderr ?? error.message)}`);
    }
    const calls = (await readFile(loginLog, "utf8").catch(() => "")).split(/\r?\n/).filter(Boolean);
    return { ...JSON.parse(rawOut.trim().split(/\r?\n/).at(-1)), loginCalls: calls.length, hitsDelta: hits - hitsBefore };
  };

  // 1) --login --out auth.json and explicit --save-state / hardlink / symlink / case aliases must fail before login or browser launch.
  const conflictDir = path.join(dir, "conflicts");
  const realSub = path.join(conflictDir, "real");
  const existingDir = path.join(conflictDir, "existing-dir");
  const dirLink = path.join(conflictDir, "dir-link");
  const shotDirHolder = path.join(conflictDir, "shot-is-dir");
  await mkdir(realSub, { recursive: true });
  await mkdir(existingDir, { recursive: true });
  await mkdir(path.join(shotDirHolder, "plan.png"), { recursive: true });
  await symlink(realSub, dirLink, process.platform === "win32" ? "junction" : "dir");

  const defaultAuth = path.join(conflictDir, "auth.json");
  const authHardlink = path.join(conflictDir, "auth-hardlink.json");
  const savedState = path.join(realSub, "session.json");
  const originalAuth = JSON.stringify({ cookies: [], origins: [{ origin: "http://fixture.invalid", localStorage: [{ name: "keep", value: "yes" }] }] });
  await writeFile(defaultAuth, originalAuth);
  await link(defaultAuth, authHardlink);
  await writeFile(savedState, originalAuth);

  const conflictCases = [
    ["--url", url, "--login", "--out", "auth.json"],
    ["--url", url, "--login", "--out", authHardlink],
    ["--url", url, "--login", "--save-state", savedState, "--out", savedState],
    ["--url", url, "--login", "--save-state", savedState, "--out", path.join(dirLink, "session.json")],
    ["--url", url, "--login", "--out", existingDir],
    ["--url", url, "--login", "--save-state", existingDir, "--out", path.join(conflictDir, "ok.json")],
    ["--url", url, "--out", existingDir],
    ["--url", url, "--out", dirLink],
    ["--url", url, "--out", path.join(shotDirHolder, "plan.json")],
    ["--url", url, "--out", path.join(conflictDir, "plan.png")],
    ["--url", url, "--login", "--out", path.join(conflictDir, "ok.json"), "--save-state", path.join(conflictDir, "plan.png")],
    ["--url", url, "--login", "--out", path.join(conflictDir, "sub", "plan.json"), "--save-state", path.join(conflictDir, "sub")],
    ["--url", url, "--storage-state", defaultAuth, "--out", defaultAuth],
    ["--url", url, "--storage-state", defaultAuth, "--out", authHardlink],
    ["--url", url, "--storage-state", path.join(conflictDir, "plan.png"), "--out", path.join(conflictDir, "plan.json")],
  ];
  if (process.platform === "win32" || process.platform === "darwin") {
    conflictCases.push(["--url", url, "--login", "--out", "AUTH.JSON"]);
  }

  for (const args of conflictCases) {
    const res = await invoke(conflictDir, args);
    assert.equal(res.ok, false, `Expected conflict for ${JSON.stringify(args)}`);
    assert.equal(res.code, "OUTPUT_CONFLICT", `Expected OUTPUT_CONFLICT for ${JSON.stringify(args)}, got ${res.code}: ${res.message}`);
    assert.equal(res.loginCalls, 0, `Must not invoke login on conflict: ${JSON.stringify(args)}`);
    assert.equal(res.hitsDelta, 0, `Must not open target URL on conflict: ${JSON.stringify(args)}`);
  }
  assert.equal(await readFile(defaultAuth, "utf8"), originalAuth);
  assert.equal(await readFile(savedState, "utf8"), originalAuth);
  assert.equal(existsSync(path.join(conflictDir, "plan.png")), false);
  assert.equal(existsSync(path.join(conflictDir, "sub")), false);

  // 2) Normal login flows work and preserve saved login state.
  // 2a: Default auth.json + default plan.json loads the saved cookie during plan extraction.
  const normDefault = path.join(dir, "normal-default");
  await mkdir(normDefault, { recursive: true });
  const resDefault = await invoke(normDefault, ["--url", url, "--login"]);
  assert.equal(resDefault.ok, true, `Default --login must succeed: ${resDefault.message}`);
  assert.equal(resDefault.loginCalls, 1);
  assert.equal(resDefault.hitsDelta, 1);
  const savedDefaultAuth = JSON.parse(await readFile(path.join(normDefault, "auth.json"), "utf8"));
  assert.equal(savedDefaultAuth.cookies[0]?.name, "demo_session");
  const defaultPlan = JSON.parse(await readFile(path.join(normDefault, "plan.json"), "utf8"));
  assert.ok(defaultPlan.elements.some((el) => el.selector === "#authed-btn"));
  assert.ok(existsSync(path.join(normDefault, "plan.png")));

  // 2b: Custom --save-state in nested dir + separate --out auth.json.
  const normCustom = path.join(dir, "normal-custom");
  await mkdir(normCustom, { recursive: true });
  const customState = path.join(normCustom, "state", "session.json");
  const customPlanPath = path.join(normCustom, "auth.json");
  const resCustom = await invoke(normCustom, ["--url", url, "--login", "--save-state", customState, "--out", customPlanPath]);
  assert.equal(resCustom.ok, true, `Separate --save-state and --out auth.json must succeed: ${resCustom.message}`);
  assert.equal(resCustom.loginCalls, 1);
  assert.equal(JSON.parse(await readFile(customState, "utf8")).cookies[0]?.name, "demo_session");
  assert.ok(JSON.parse(await readFile(customPlanPath, "utf8")).elements.some((el) => el.selector === "#authed-btn"));

  // 2c: Refreshing existing auth.json with --login --storage-state auth.json --save-state auth.json.
  const refreshState = path.join(normCustom, "refresh.json");
  await writeFile(refreshState, JSON.stringify({ cookies: [], origins: [] }));
  const resRefresh = await invoke(normCustom, [
    "--url", url, "--login", "--storage-state", refreshState, "--save-state", refreshState, "--out", path.join(normCustom, "refreshed-plan.json"),
  ]);
  assert.equal(resRefresh.ok, true, `Refreshing login state must succeed: ${resRefresh.message}`);
  assert.equal(JSON.parse(await readFile(refreshState, "utf8")).cookies[0]?.name, "demo_session");

  // 2d: Direct in-process call with injected deps rejects conflicts without calling loginAndSave.
  let injectedCalls = 0;
  const origIsTTY = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
  Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
  try {
    await assert.rejects(
      plan(["--url", url, "--login", "--save-state", customState, "--out", customState], {
        loginAndSave: async () => { injectedCalls += 1; return customState; },
      }),
      { code: "OUTPUT_CONFLICT" },
    );
  } finally {
    if (origIsTTY) Object.defineProperty(process.stdin, "isTTY", origIsTTY);
    else delete process.stdin.isTTY;
  }
  assert.equal(injectedCalls, 0);
});

test("plan rejects non-directory parent paths via preflightOutputConflicts without launching browser or login", { timeout: 60000 }, async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "tabretake-plan-parent-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const parentFile = path.join(dir, "not-a-dir");
  await writeFile(parentFile, "plain file");

  let loginCalls = 0;
  let browserCalls = 0;
  const deps = {
    loginAndSave: async () => { loginCalls += 1; throw new Error("must not call login"); },
    launchBrowser: async () => { browserCalls += 1; throw new Error("must not launch browser"); },
  };
  const origIsTTY = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
  Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
  try {
    for (const args of [
      ["--url", "http://127.0.0.1:1/", "--out", path.join(parentFile, "plan.json")],
      ["--url", "http://127.0.0.1:1/", "--login", "--out", path.join(dir, "ok.json"), "--save-state", path.join(parentFile, "nested", "auth.json")],
    ]) {
      await assert.rejects(plan(args, deps), { code: "OUTPUT_CONFLICT" });
    }
  } finally {
    if (origIsTTY) Object.defineProperty(process.stdin, "isTTY", origIsTTY);
    else delete process.stdin.isTTY;
  }
  assert.equal(loginCalls, 0);
  assert.equal(browserCalls, 0);
});

test("plan rejects non-http(s) and invalid URLs before login or browser launch", { timeout: 60000 }, async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "tabretake-plan-url-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  let loginCalls = 0;
  let browserCalls = 0;
  const deps = {
    loginAndSave: async () => { loginCalls += 1; throw new Error("must not enter login"); },
    launchBrowser: async () => { browserCalls += 1; throw new Error("must not launch browser"); },
  };
  const outFile = path.join(dir, "nested", "plan.json");
  const saveFile = path.join(dir, "auth-state", "auth.json");

  const origIsTTY = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
  Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
  try {
    for (const [args, pattern] of [
      [["--url", "file:///tmp/page.html", "--login", "--out", outFile, "--save-state", saveFile], /http:\/\/ or https:\/\//],
      [["--url", "file:///C:/nonexistent.html", "--out", outFile], /http:\/\/ or https:\/\//],
      [["--url", "javascript:alert(1)", "--login", "--out", outFile, "--save-state", saveFile], /http:\/\/ or https:\/\//],
      [["--url", "not-a-url", "--login", "--out", outFile, "--save-state", saveFile], /http:\/\/ or https:\/\//],
      [["--login", "--out", outFile, "--save-state", saveFile], /Missing --url/],
    ]) {
      await assert.rejects(plan(args, deps), pattern);
    }
  } finally {
    if (origIsTTY) Object.defineProperty(process.stdin, "isTTY", origIsTTY);
    else delete process.stdin.isTTY;
  }

  assert.equal(loginCalls, 0);
  assert.equal(browserCalls, 0);
  assert.equal(existsSync(path.dirname(outFile)), false);
  assert.equal(existsSync(path.dirname(saveFile)), false);

  await assert.rejects(
    exec(process.execPath, ["bin/tabretake.mjs", "plan", "--url", "file:///tmp/page.html", "--out", outFile], {
      cwd: root, windowsHide: true, timeout: 15000,
    }),
    (error) => {
      assert.equal(error.code, 1);
      assert.match(error.stderr, /http:\/\/ or https:\/\//);
      return true;
    },
  );
});

test("plan rejects dangling symlink aliases before login or browser launch", { timeout: 60000 }, async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "tabretake-plan-dangling-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const probeTarget = path.join(dir, "probe-target.json");
  const probeLink = path.join(dir, "probe-link.json");
  try {
    await symlink(probeTarget, probeLink, "file");
  } catch (error) {
    if (["EPERM", "EACCES"].includes(error?.code)) {
      t.skip("File symlink creation requires privilege on this platform");
      return;
    }
    throw error;
  }

  let hits = 0;
  const server = createServer((_req, res) => {
    hits += 1;
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.end("<button id='go'>Go</button>");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}/`;

  const loginLog = path.join(dir, "login-calls.log");
  const hookScript = path.join(dir, "dangling-login-hook.mjs");
  const runnerScript = path.join(dir, "dangling-login-runner.mjs");
  const planUrl = new URL("../scripts/plan.mjs", import.meta.url).href;

  await writeFile(hookScript, `
    let logFile = "";
    export function initialize(data) { logFile = data.loginLog; }
    export async function load(url, context, nextLoad) {
      const result = await nextLoad(url, context);
      if (url.endsWith("/scripts/lib/browser.mjs")) {
        const source = typeof result.source === "string" ? result.source : Buffer.from(result.source).toString("utf8");
        const marker = "export async function loginAndSave(";
        const idx = source.indexOf(marker);
        if (idx >= 0) {
          const stub = [
            'import { appendFile as __appendLoginLog, mkdir as __mkdirLogin, writeFile as __writeLoginState } from "node:fs/promises";',
            'export async function loginAndSave(targetUrl, { statePath = path.resolve("auth.json") } = {}) {',
            '  await __appendLoginLog(' + JSON.stringify(logFile) + ', statePath + "\\\\n");',
            '  await __mkdirLogin(path.dirname(statePath), { recursive: true });',
            '  await __writeLoginState(statePath, JSON.stringify({ cookies: [], origins: [{ origin: "http://fixture.invalid", localStorage: [{ name: "demo", value: "fictional" }] }] }, null, 2));',
            '  return statePath;',
            '}',
          ].join("\\n");
          return { ...result, source: source.slice(0, idx) + stub };
        }
      }
      return result;
    }
  `);

  await writeFile(runnerScript, `
    import { register } from "node:module";
    const payload = JSON.parse(process.argv[2]);
    Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
    register(${JSON.stringify(pathToFileURL(hookScript).href)}, { data: { loginLog: payload.loginLog } });
    const { plan: runPlan } = await import(${JSON.stringify(planUrl)});
    try {
      await runPlan(payload.args);
      console.log(JSON.stringify({ ok: true }));
    } catch (error) {
      console.log(JSON.stringify({ ok: false, code: error.code || null, message: error.message }));
      process.exitCode = 1;
    }
  `);

  const invoke = async (cwd, args) => {
    await rm(loginLog, { force: true });
    const hitsBefore = hits;
    let rawOut = "";
    try {
      const { stdout } = await exec(process.execPath, [runnerScript, JSON.stringify({ args, loginLog })], {
        cwd, windowsHide: true, timeout: 30000,
      });
      rawOut = stdout;
    } catch (error) {
      rawOut = String(error.stdout ?? "");
      if (!rawOut.trim()) assert.fail(`dangling runner failed without JSON: ${String(error.stderr ?? error.message)}`);
    }
    const calls = (await readFile(loginLog, "utf8").catch(() => "")).split(/\r?\n/).filter(Boolean);
    return { ...JSON.parse(rawOut.trim().split(/\r?\n/).at(-1)), loginCalls: calls.length, hitsDelta: hits - hitsBefore };
  };

  // 1) Dangling symlink plan.json -> auth.json (auth.json does not exist yet) must be blocked before login.
  const case1 = path.join(dir, "plan-to-auth");
  await mkdir(case1, { recursive: true });
  const auth1 = path.join(case1, "auth.json");
  const plan1 = path.join(case1, "plan.json");
  await symlink(auth1, plan1, "file");
  const res1 = await invoke(case1, ["--url", url, "--login", "--out", plan1]);
  assert.equal(res1.ok, false);
  assert.equal(res1.code, "OUTPUT_CONFLICT", `plan.json -> auth.json must fail with OUTPUT_CONFLICT, got ${res1.code}: ${res1.message}`);
  assert.equal(res1.loginCalls, 0);
  assert.equal(res1.hitsDelta, 0);
  assert.equal(existsSync(auth1), false);

  // 2) Dangling symlink plan.png -> auth.json must also be blocked before login.
  const case2 = path.join(dir, "shot-to-auth");
  await mkdir(case2, { recursive: true });
  const auth2 = path.join(case2, "auth.json");
  await symlink(auth2, path.join(case2, "plan.png"), "file");
  const res2 = await invoke(case2, ["--url", url, "--login", "--out", path.join(case2, "other.json")]);
  assert.equal(res2.ok, false);
  assert.equal(res2.code, "OUTPUT_CONFLICT");
  assert.equal(res2.loginCalls, 0);
  assert.equal(res2.hitsDelta, 0);
  assert.equal(existsSync(auth2), false);

  // 3) Reverse dangling symlink save-state -> plan.json must be blocked before login.
  const case3 = path.join(dir, "state-to-plan");
  await mkdir(case3, { recursive: true });
  const plan3 = path.join(case3, "plan.json");
  const state3 = path.join(case3, "state-link.json");
  await symlink(plan3, state3, "file");
  const res3 = await invoke(case3, ["--url", url, "--login", "--save-state", state3, "--out", plan3]);
  assert.equal(res3.ok, false);
  assert.equal(res3.code, "OUTPUT_CONFLICT");
  assert.equal(res3.loginCalls, 0);
  assert.equal(res3.hitsDelta, 0);
  assert.equal(existsSync(plan3), false);

  // 4) Symlink plan.json -> existing --storage-state input must not overwrite the input.
  const case4 = path.join(dir, "plan-to-storage-input");
  await mkdir(case4, { recursive: true });
  const existingState = path.join(case4, "existing-auth.json");
  const originalState = JSON.stringify({ cookies: [], origins: [] });
  await writeFile(existingState, originalState);
  const linkPlan4 = path.join(case4, "plan-link.json");
  await symlink(existingState, linkPlan4, "file");
  const res4 = await invoke(case4, ["--url", url, "--storage-state", existingState, "--out", linkPlan4]);
  assert.equal(res4.ok, false);
  assert.equal(res4.code, "OUTPUT_CONFLICT");
  assert.equal(res4.hitsDelta, 0);
  assert.equal(await readFile(existingState, "utf8"), originalState);
});
