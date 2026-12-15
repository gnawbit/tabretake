import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { EventEmitter } from "node:events";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { diagnose } from "../scripts/doctor.mjs";
import { DEFAULT_MEDIA_TIMEOUT_MS, getFfmpegPath, getMediaTimeout, run as runMedia } from "../scripts/lib/ffmpeg.mjs";
import { findCjkFont, findFont } from "../scripts/lib/fonts.mjs";
import { supportsNodeVersion, version } from "../scripts/lib/metadata.mjs";
import { setup } from "../scripts/setup.mjs";
import { commandError } from "../scripts/lib/report.mjs";

const exec = promisify(execFile);
const root = fileURLToPath(new URL("../", import.meta.url));
const run = (args, dir = root, env = process.env) => exec(process.execPath, [path.join(dir, "bin/tabretake.mjs"), ...args], {
  cwd: os.tmpdir(), env, windowsHide: true, timeout: 60000,
});

test("unsupported Node is diagnosed before loading native dependencies", async () => {
  for (const value of ["18.20.0", "20.0.0", "20.9.0"]) assert.equal(supportsNodeVersion(value), false);
  for (const value of ["20.10.0", "20.19.0", "22.0.0", "24.18.0"]) assert.equal(supportsNodeVersion(value), true);
  const report = await diagnose({
    nodeVersion: "20.9.0",
    load: () => assert.fail("dependencies should not load on unsupported Node"),
    run: () => assert.fail("media binaries should not run on unsupported Node"),
  });
  assert.equal(report.ok, false);
  assert.deepEqual(report.checks.map((check) => check.id), ["node"]);
});

test("version and capabilities work outside the checkout", async () => {
  assert.equal((await run(["--version"])).stdout.trim(), version);
  const { stdout, stderr } = await run(["capabilities", "--json"]);
  const result = JSON.parse(stdout);
  assert.equal(stderr, "");
  assert.equal(result.version, version);
  assert.equal(result.schemaVersion, 1);
  assert.equal(result.commands.setup.json, true);
  assert.equal(result.commands.setup.options.proxy.type, "string");
  assert.equal(result.commands.doctor.json, true);
  assert.equal(result.commands.record.json, true);
  assert.equal(result.commands.record.options.scale.type, "string");
  assert.equal(result.commands.run.json, true);
  assert.equal(result.commands.capture.json, true);
  assert.equal(result.commands.mark.json, true);
  assert.equal(result.commands.render.options["zoom-duration"].type, "string");
  for (const name of ["run", "render", "capture"]) {
    assert.equal(result.commands[name].options.readme.default, false);
    assert.equal(result.commands[name].options["max-size"].type, "string");
  }
  assert.ok(result.outputs.includes("md"));
});

test("doctor JSON is a single report and rejects unknown arguments", async () => {
  const result = await run(["doctor", "--json"]).catch((error) => error);
  const report = JSON.parse(result.stdout);
  // Node 20.10 emits this warning when Sharp loads its JSON metadata.
  const stderr = result.stderr.replace(
    /^\(node:\d+\) ExperimentalWarning: Importing JSON modules is an experimental feature and might change at any time\r?\n(?:\(Use `node --trace-warnings \.\.\.` to show where the warning was created\)\r?\n)?/gm,
    "",
  );
  assert.equal(stderr, "");
  assert.equal(report.version, version);
  assert.equal(report.checks.length, 9);
  assert.ok(report.checks.some(c => c.id === "font.korean" && !c.required));
  assert.equal(report.ok, report.summary.errors === 0);
  assert.equal(result.code || 0, report.ok ? 0 : 1);
  await assert.rejects(run(["doctor", "--json", "--unknown"]), (error) => {
    assert.equal(error.code, 1);
    assert.equal(JSON.parse(error.stdout).error.code, "ERR_PARSE_ARGS_UNKNOWN_OPTION");
    assert.equal(error.stderr, "");
    return true;
  });
  await assert.rejects(run(["plan", "--url", "http://127.0.0.1:1"]), (error) => {
    assert.equal(error.code, 1);
    assert.match(error.stderr, /^Error: Could not open the target page\.\r?\nHint: /);
    assert.doesNotMatch(error.stderr, /\n\s+at /);
    return true;
  });
});

test("missing optional fonts warn; failed native binaries block readiness", async () => {
  const options = { fonts: { latin: () => null, cjk: () => null } };
  const report = await diagnose(options);
  assert.equal(report.summary.warnings, 3);
  assert.ok(report.checks.filter((c) => c.id.startsWith("font.")).every((c) => !c.required));
  assert.equal(report.ok, report.checks.every((c) => c.status !== "error"));
  const broken = await diagnose({ ...options, run: async () => { throw new Error("Cannot execute binary"); } });
  assert.equal(broken.ok, false);
  for (const id of ["ffmpeg", "ffprobe"]) {
    const check = broken.checks.find((c) => c.id === id);
    assert.equal(check.status, "error");
    assert.match(check.hint, /--include=optional/);
  }
});

test("doctor detects missing system libraries even with Chromium installed", async () => {
  const report = await diagnose({ checkBrowser: async () => {
    throw commandError("BROWSER_DEPS_MISSING", "Browser failed to start", { hint: "Run tabretake setup --with-deps." });
  } });
  const check = report.checks.find((c) => c.id === "chromium");
  assert.equal(check.status, "error");
  assert.match(check.hint, /setup --with-deps/);
});

test("an installation with no dependencies can still diagnose itself", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "tabretake-diagnostics-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const name of ["bin", "scripts", "package.json"]) {
    await cp(path.join(root, name), path.join(dir, name), { recursive: true });
  }
  assert.equal((await run(["--version"], dir)).stdout.trim(), version);
  assert.ok(JSON.parse((await run(["capabilities", "--json"], dir)).stdout).commands.doctor);
  const env = { ...process.env, PATH: dir, TABRETAKE_FFMPEG_PATH: "", TABRETAKE_FFPROBE_PATH: "" };
  await assert.rejects(run(["doctor", "--json"], dir, env), (error) => {
    const report = JSON.parse(error.stdout);
    assert.equal(error.code, 1);
    assert.equal(error.stderr, "");
    assert.equal(report.summary.errors, 5);
    for (const id of ["ffmpeg", "ffprobe", "chromium", "sharp", "config-validator"]) {
      assert.equal(report.checks.find((c) => c.id === id).status, "error");
    }
    return true;
  });
  await exec(process.execPath, ["--input-type=module", "-e", `
    import assert from "node:assert/strict";
    import path from "node:path";
    import { writeFileSync } from "node:fs";
    const { getMediaPath } = await import(process.argv[1]);
    for (const tool of ["ffmpeg", "ffprobe"]) {
      const envKey = "TABRETAKE_" + tool.toUpperCase() + "_PATH";
      delete process.env[envKey];
      assert.throws(() => getMediaPath(tool), { code: "MEDIA_BINARY_MISSING" });
      const systemBinary = path.join(process.env.PATH, tool + (process.platform === "win32" ? ".exe" : ""));
      writeFileSync(systemBinary, "", { mode: 0o755 });
      assert.equal(getMediaPath(tool), systemBinary);
      process.env[envKey] = "/custom/" + tool;
      assert.equal(getMediaPath(tool), "/custom/" + tool);
    }
  `, pathToFileURL(path.join(dir, "scripts/lib/ffmpeg.mjs")).href], { env, timeout: 10000 });
});

function fakeSpawn(emitFn) {
  const calls = [];
  const spawn = (cmd, args, opts) => {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    calls.push({ cmd, args, opts });
    queueMicrotask(() => emitFn(child));
    return child;
  };
  return { spawn, calls };
}

test("setup forwards proxy and --with-deps and classifies network/permission failures", async () => {
  const sink = new PassThrough();
  let progress = "";
  sink.on("data", (chunk) => { progress += chunk; });
  const ok = fakeSpawn((child) => {
    child.stdout.end("Downloading Chromium...\n");
    child.stderr.end();
    child.emit("close", 0, null);
  });
  await setup(["--with-deps", "--proxy", "http://127.0.0.1:8080"], {
    spawn: ok.spawn, env: {}, stdout: sink, stderr: sink,
    checkBrowser: async () => {},
  });
  assert.deepEqual(ok.calls[0].args.slice(1), ["install", "chromium", "--with-deps"]);
  assert.equal(ok.calls[0].opts.env.HTTPS_PROXY, "http://127.0.0.1:8080");
  assert.equal(ok.calls[0].opts.env.http_proxy, "http://127.0.0.1:8080");
  await assert.rejects(
    setup([], {
      spawn: ok.spawn, env: {}, stdout: sink, stderr: sink,
      checkBrowser: async () => { throw commandError("BROWSER_DEPS_MISSING", "Missing system libraries"); },
    }),
    { code: "BROWSER_DEPS_MISSING" },
  );
  await assert.rejects(
    setup(["--proxy", "   "], { spawn: ok.spawn, env: {}, stdout: sink, stderr: sink }),
    { code: "INVALID_CONFIG" },
  );

  const netFail = fakeSpawn((child) => {
    child.stderr.write("\x1b[31mError: Failed to download Chromium, caused by\n");
    child.stderr.write("Request to https://user:secret@cdn.playwright.dev/ failed: connect ETIMED");
    child.stderr.end("OUT 1.2.3.4\n");
    child.stdout.end("Error: Download failure, code=1\n");
    child.emit("close", 1, null);
  });
  await assert.rejects(
    setup([], { spawn: netFail.spawn, env: {}, stdout: sink, stderr: sink }),
    (error) => {
      assert.equal(error.code, "CHROMIUM_SETUP_FAILED");
      assert.match(error.message, /exit 1.*connect ETIMEDOUT/);
      assert.doesNotMatch(error.message, /secret/);
      assert.match(error.hint, /PLAYWRIGHT_DOWNLOAD_HOST=https:\/\/cdn\.npmmirror\.com\/binaries\/playwright/);
      return true;
    },
  );
  assert.doesNotMatch(progress, /user:secret/, "streamed progress must redact proxy credentials");

  const permFail = fakeSpawn((child) => {
    child.stdout.end();
    child.stderr.end("Error: EACCES: permission denied, mkdir '/root/.cache/ms-playwright'\n");
    child.emit("close", 1, null);
  });
  await assert.rejects(
    setup([], { spawn: permFail.spawn, env: {}, stdout: sink, stderr: sink }),
    (error) => {
      assert.equal(error.code, "CHROMIUM_SETUP_FAILED");
      assert.match(error.message, /EACCES: permission denied/);
      assert.match(error.hint, /PLAYWRIGHT_BROWSERS_PATH/);
      return true;
    },
  );
});

test("font discovery honors WINDIR on Windows and fc-match fallback on Linux", () => {
  const winFont = findFont({
    platform: "win32",
    env: { WINDIR: "D:\\Windows" },
    exists: (p) => p === "D:/Windows/Fonts/segoeui.ttf",
  });
  assert.equal(winFont, "D:/Windows/Fonts/segoeui.ttf");

  const linuxCjk = findCjkFont({
    platform: "linux",
    exists: (p) => p === "/custom/fonts/NotoSansCJK.ttc",
    fcMatch: (pattern) => (pattern.includes("zh-cn") ? "/custom/fonts/NotoSansCJK.ttc" : null),
  });
  assert.equal(linuxCjk, "/custom/fonts/NotoSansCJK.ttc");
});

test("media runner enforces timeouts and doctor supports FFmpeg path overrides", async () => {
  await assert.rejects(
    runMedia(process.execPath, ["-e", "setTimeout(() => {}, 10000)"], { capture: true, timeoutMs: 120 }),
    (error) => {
      assert.equal(error.code, "MEDIA_TIMEOUT");
      assert.match(error.message, /^(?:node|node\.exe) timed out after/);
      assert.doesNotMatch(error.message, /[\\/]/, "timeout messages must not leak the full binary path");
      assert.match(error.hint, /TABRETAKE_MEDIA_TIMEOUT_MS/);
      return true;
    },
  );

  assert.equal(getMediaTimeout({ TABRETAKE_MEDIA_TIMEOUT_MS: "900000" }), 900000);
  assert.equal(getMediaTimeout({ TABRETAKE_MEDIA_TIMEOUT_MS: " 2500 " }), 2500);
  assert.equal(getMediaTimeout({ TABRETAKE_MEDIA_TIMEOUT_MS: "nope" }), DEFAULT_MEDIA_TIMEOUT_MS);
  assert.equal(getMediaTimeout({ TABRETAKE_MEDIA_TIMEOUT_MS: "-5" }), DEFAULT_MEDIA_TIMEOUT_MS);
  assert.equal(getMediaTimeout({}), DEFAULT_MEDIA_TIMEOUT_MS);

  const prevFfmpeg = process.env.TABRETAKE_FFMPEG_PATH;
  process.env.TABRETAKE_FFMPEG_PATH = "/custom/ffmpeg";
  try {
    const report = await diagnose({
      checkBrowser: async () => {},
      run: async (file) => ({ stdout: file === "/custom/ffmpeg" ? "ffmpeg version 7.1-custom" : "ffprobe version 7.1", stderr: "" }),
      fonts: { latin: () => "Arial", cjk: ({ korean } = {}) => korean ? null : "SimHei" },
    });
    assert.equal(report.checks.find(c => c.id === "font.cjk").status, "ok");
    assert.equal(report.checks.find(c => c.id === "font.korean").status, "warning");
    const ffmpegCheck = report.checks.find((c) => c.id === "ffmpeg");
    assert.equal(ffmpegCheck.status, "ok");
    assert.match(ffmpegCheck.detail, /7\.1-custom \(override\)/);
  } finally {
    if (prevFfmpeg === undefined) delete process.env.TABRETAKE_FFMPEG_PATH;
    else process.env.TABRETAKE_FFMPEG_PATH = prevFfmpeg;
  }
});

test("run verifies media executables before opening the story and doctor identifies a mismatched override", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "tabretake-media-preflight-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let requests = 0;
  const server = createServer((_req, res) => {
    requests++;
    res.end("<button>Save</button>");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const config = path.join(dir, "story.json");
  await writeFile(config, JSON.stringify({
    url: `http://127.0.0.1:${server.address().port}`, steps: [{ action: "click", text: "Save" }],
  }));
  for (const [override, code] of [
    [path.join(dir, "absent-ffprobe"), "MEDIA_BINARY_MISSING"],
    [getFfmpegPath(), "MEDIA_FAILED"],
  ]) {
    await assert.rejects(run(["run", "--config", config, "--out", dir, "--json"], root, {
      ...process.env, TABRETAKE_FFPROBE_PATH: override,
    }), (error) => {
      const report = JSON.parse(error.stdout);
      assert.equal(report.error.code, code);
      assert.match(report.error.hint, /TABRETAKE_FFPROBE_PATH/);
      return true;
    });
    assert.equal(requests, 0);
  }
  const report = await diagnose({
    run: async () => ({ stdout: "", stderr: "ffmpeg version sample\nmore output" }),
    checkBrowser: async () => {},
  });
  assert.equal(report.checks.find((c) => c.id === "ffmpeg").detail.replace(" (override)", ""), "ffmpeg version sample");
  assert.equal(report.checks.find((c) => c.id === "ffprobe").status, "error");
});

test("a timed-out media process is escalated to SIGKILL when SIGTERM is ignored", {
  skip: process.platform === "win32" ? "Windows has no SIGTERM semantics; kill() already terminates" : false,
}, async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "tabretake-sigkill-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const pidFile = path.join(dir, "pid.txt");
  const script = [
    `process.on("SIGTERM", () => {});`,
    `require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));`,
    "setInterval(() => {}, 1000);",
  ].join(" ");

  await assert.rejects(
    runMedia(process.execPath, ["-e", script], { capture: true, timeoutMs: 800 }),
    { code: "MEDIA_TIMEOUT" },
  );

  const pid = Number((await readFile(pidFile, "utf8")).trim());
  assert.ok(pid > 0);
  const deadline = Date.now() + 4500;
  let alive = true;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
    } catch (error) {
      if (error?.code === "ESRCH") {
        alive = false;
        break;
      }
      throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.equal(alive, false, "the child must be killed after the SIGTERM grace period");
});
