import { spawn as nodeSpawn } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";
import { parseCommand } from "./lib/options.mjs";
import { commandError, createReporter } from "./lib/report.mjs";

const require = createRequire(import.meta.url);
const ANSI_RE = /\x1b\[[0-9;?]*[a-zA-Z]/g;
const MAX_TAIL_LINES = 40;
const NETWORK_RE = /ETIMEDOUT|ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|EPIPE|ERR_CONNECTION|ERR_TIMED_OUT|socket hang up|timed out|timeout|server returned code \d+|status code (?:403|404|407|429|500|502|503|504)|fetch failed/i;
const PERMISSION_RE = /EACCES|EPERM|EROFS|permission denied|read-only|sudo:/i;
const DEPS_RE = /--with-deps|apt-get|dnf|yum|zypper|missing dependencies|Host system is missing/i;
const FALLBACK_ERR_RE = /Failed to download|Download failure|^Error:/i;
const PROP_DUMP_RE = /^(?:errno|code|syscall|address|port):/i;

function redactProxyCredentials(line) {
  return line.replace(/(\b(?:https?|socks[45]h?):\/\/)[^/?#\s]*@/gi, "$1***@");
}

function sanitizeLine(line) {
  return redactProxyCredentials(line).replace(ANSI_RE, "").trim();
}

function summarizeFailure(lines, statusLabel) {
  const cleaned = lines.map(sanitizeLine).filter(Boolean);
  const matched =
    [...cleaned].reverse().find((line) => !PROP_DUMP_RE.test(line) && (NETWORK_RE.test(line) || PERMISSION_RE.test(line) || DEPS_RE.test(line))) ||
    [...cleaned].reverse().find((line) => NETWORK_RE.test(line) || PERMISSION_RE.test(line) || DEPS_RE.test(line)) ||
    [...cleaned].reverse().find((line) => FALLBACK_ERR_RE.test(line));
  const detail = matched || cleaned.at(-1);
  const joined = cleaned.join("\n");

  let hint;
  if (PERMISSION_RE.test(joined)) {
    hint = "Check write permissions for the Playwright browser cache, or set PLAYWRIGHT_BROWSERS_PATH to a writable directory.";
  } else if (DEPS_RE.test(joined)) {
    hint = "On Linux, run tabretake setup --with-deps with permission to install browser system libraries.";
  } else {
    hint = "If downloading Chromium timed out or failed, retry with --proxy <url> or a mirror (e.g. PLAYWRIGHT_DOWNLOAD_HOST=https://cdn.npmmirror.com/binaries/playwright), or install Chrome / Edge for automatic fallback.";
  }

  return commandError(
    "CHROMIUM_SETUP_FAILED",
    detail ? `Chromium setup failed (${statusLabel}): ${detail}` : `Chromium setup failed (${statusLabel}).`,
    { hint }
  );
}

function collectTail(tail, target) {
  function writeLine(line, newline) {
    const safe = redactProxyCredentials(line);
    target.write(safe + newline);
    if (safe.trim()) {
      tail.push(safe);
      if (tail.length > MAX_TAIL_LINES) tail.shift();
    }
  }
  let remainder = "";
  return {
    push(chunk) {
      const lines = (remainder + String(chunk)).split(/\r?\n/);
      remainder = lines.pop() ?? "";
      for (const line of lines) writeLine(line, "\n");
    },
    flush() {
      if (remainder) writeLine(remainder, "");
      remainder = "";
    },
  };
}

export async function setup(argv, {
  spawn = nodeSpawn,
  env = process.env,
  stdout = process.stdout,
  stderr = process.stderr,
  checkBrowser = async () => (await import("./lib/browser.mjs")).verifyBrowser("chromium"),
} = {}) {
  const { values } = parseCommand("setup", argv);
  if (values.proxy !== undefined && !values.proxy.trim()) {
    throw commandError("INVALID_CONFIG", "Provide a non-empty --proxy URL.", {
      hint: "Example: --proxy http://127.0.0.1:8080",
    });
  }

  const cli = path.join(path.dirname(require.resolve("playwright/package.json")), "cli.js");
  const args = [cli, "install", "chromium"];
  if (values["with-deps"]) args.push("--with-deps");

  const childEnv = { ...env };
  if (values.proxy) {
    const proxyUrl = values.proxy.trim();
    for (const key of ["HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy"]) {
      childEnv[key] = proxyUrl;
    }
  }

  const tail = [];
  const stdoutCollector = collectTail(tail, values.json ? stderr : stdout);
  const stderrCollector = collectTail(tail, stderr);

  await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, {
      stdio: ["inherit", "pipe", "pipe"],
      windowsHide: true,
      env: childEnv,
    });
    child.stdout?.setEncoding("utf8").on("data", stdoutCollector.push);
    child.stderr?.setEncoding("utf8").on("data", stderrCollector.push);
    child.once("error", (err) => reject(summarizeFailure([err?.message || String(err)], "spawn error")));
    child.once("close", (code, signal) => {
      stdoutCollector.flush();
      stderrCollector.flush();
      if (code === 0) resolve();
      else reject(summarizeFailure(tail, signal || `exit ${code}`));
    });
  });

  await checkBrowser();

  const reporter = createReporter("setup", values.json);
  reporter.log("Chromium is ready. Run tabretake demo to make your first video.");
  await reporter.success({ artifacts: [], withDeps: Boolean(values["with-deps"]) });
}
