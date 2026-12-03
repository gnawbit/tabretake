import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { getMediaPath, mediaBinaryHint } from "./lib/ffmpeg.mjs";
import { loadSharp, optionalInstallHint } from "./lib/optional-dependencies.mjs";
import { findCjkFont, findFont } from "./lib/fonts.mjs";
import { parseCommand } from "./lib/options.mjs";
import { nodeRange, schemaVersion, supportsNodeVersion, version } from "./lib/metadata.mjs";

const exec = promisify(execFile);
const reinstall = "Reinstall with optional dependencies (npm install --include=optional, or npm ci --include=optional from source).";

// Load native dependencies separately so broken installs still produce a report.
export async function diagnose({
  nodeVersion = process.versions.node,
  load = (name) => import(name),
  run = (file) => exec(file, ["-version"], { windowsHide: true, timeout: 10000 }),
  fonts = { latin: findFont, cjk: findCjkFont },
  checkBrowser = async () => (await load("./lib/browser.mjs")).verifyBrowser(),
} = {}) {
  const checks = [];
  async function check(id, required, hint, probe) {
    try {
      checks.push({ id, required, status: "ok", detail: await probe() });
    } catch (error) {
      checks.push({
        id,
        required,
        status: required ? "error" : "warning",
        detail: error?.message || String(error),
        hint: error?.hint || hint,
      });
    }
  }
  await check("node", true, `Install Node.js ${nodeRange}. Node.js 22 or 24 is recommended.`, () => {
    if (!supportsNodeVersion(nodeVersion)) throw new Error(`Unsupported Node.js ${nodeVersion}`);
    return nodeVersion;
  });
  if (checks[0].status === "error") {
    return { schemaVersion, version, ok: false, checks, summary: { errors: 1, warnings: 0 } };
  }
  for (const [id, envKey] of [["ffmpeg", "TABRETAKE_FFMPEG_PATH"], ["ffprobe", "TABRETAKE_FFPROBE_PATH"]]) {
    await check(id, true, mediaBinaryHint(id), async () => {
      const override = process.env[envKey];
      const { stdout, stderr } = await run(getMediaPath(id));
      const summary = (stdout || stderr).split("\n")[0].trim();
      return override ? `${summary} (override)` : summary;
    });
  }
  await check("chromium", true, "Run tabretake setup (or tabretake setup --with-deps on Linux). If Playwright is missing, reinstall the CLI.", async () => {
    await checkBrowser();
    return "Headless browser launched successfully";
  });
  await check("sharp", true, optionalInstallHint, async () => {
    const sharp = await loadSharp(load);
    await sharp({ create: { width: 1, height: 1, channels: 4, background: "white" } }).png().toBuffer();
    return sharp.versions?.sharp || "Image encoding passed";
  });
  await check("config-validator", true, reinstall, async () => {
    const { inspectConfig } = await load("./lib/config.mjs");
    if (!inspectConfig({ marks: [] }).ok) throw new Error("Config schema could not be validated");
    return "Config schema loaded";
  });
  await check("font.latin", false, "Install Arial, Segoe UI or DejaVu Sans; captions may otherwise be skipped.", () => {
    if (!fonts.latin()) throw new Error("Caption font not found");
    return "Caption font found";
  });
  await check("font.cjk", false, "For Chinese captions, install Microsoft YaHei, PingFang or Noto Sans CJK.", () => {
    if (!fonts.cjk()) throw new Error("CJK font not found");
    return "CJK font found";
  });
  const errors = checks.filter((check) => check.status === "error").length;
  const warnings = checks.filter((check) => check.status === "warning").length;
  return { schemaVersion, version, ok: errors === 0, checks, summary: { errors, warnings } };
}

export async function doctor(argv = []) {
  const { values } = parseCommand("doctor", argv);
  const report = await diagnose();
  if (values.json) console.log(JSON.stringify(report));
  else {
    console.log(`\ntabretake doctor (${version})\n`);
    for (const check of report.checks) {
      console.log(`${check.status.toUpperCase().padEnd(7)} ${check.id.padEnd(14)} ${check.detail}`);
      if (check.hint) console.log(`        -> ${check.hint}`);
    }
    console.log(`\n${report.summary.errors} error(s), ${report.summary.warnings} warning(s).\n`);
  }
  if (!report.ok) process.exitCode = 1;
  return report;
}
