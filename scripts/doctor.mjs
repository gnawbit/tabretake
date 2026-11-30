import { existsSync } from "node:fs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { findSystemBrowser } from "./lib/system-browser.mjs";
import { findCjkFont, findFont } from "./lib/fonts.mjs";
import { parseCommand } from "./lib/options.mjs";
import { nodeRange, schemaVersion, supportsNodeVersion, version } from "./lib/metadata.mjs";

const exec = promisify(execFile);
const reinstall = "Reinstall CLI dependencies (from source: npm ci).";

// Load native dependencies separately so broken installs still produce a report.
export async function diagnose({
  nodeVersion = process.versions.node,
  load = (name) => import(name),
  exists = existsSync,
  run = (file) => exec(file, ["-version"], { windowsHide: true, timeout: 10000 }),
  fonts = { latin: findFont, cjk: findCjkFont },
  systemBrowser = () => findSystemBrowser({ exists }),
} = {}) {
  const checks = [];
  async function check(id, required, hint, probe) {
    try {
      checks.push({ id, required, status: "ok", detail: await probe() });
    } catch (error) {
      checks.push({ id, required, status: required ? "error" : "warning", detail: error.message, hint });
    }
  }
  await check("node", true, `Install Node.js ${nodeRange}.`, () => {
    if (!supportsNodeVersion(nodeVersion)) throw new Error(`Unsupported Node.js ${nodeVersion}`);
    return nodeVersion;
  });
  for (const [id, envKey] of [["ffmpeg", "TABRETAKE_FFMPEG_PATH"], ["ffprobe", "TABRETAKE_FFPROBE_PATH"]]) {
    await check(id, true, reinstall, async () => {
      const override = process.env[envKey];
      const file = override || (await load(`@${id}-installer/${id}`)).default.path;
      if (!file || !exists(file)) throw new Error(override ? `Override executable not found: ${file}` : "Executable not found");
      const { stdout, stderr } = await run(file);
      const summary = (stdout || stderr).split("\n")[0].trim();
      return override ? `${summary} (override)` : summary;
    });
  }
  await check("chromium", true, "Run tabretake setup (or install Chrome/Edge for automatic fallback).", async () => {
    const { chromium } = await load("playwright");
    const file = chromium.executablePath();
    if (exists(file)) {
      return "Executable found; browser launch and system libraries are not tested.";
    }
    const fallback = systemBrowser();
    if (fallback) {
      return `Using system ${fallback.channel} fallback; run tabretake setup for pinned Chromium.`;
    }
    throw new Error("Chromium executable not found and no Chrome/Edge fallback detected");
  });
  await check("sharp", true, reinstall, async () => {
    const { default: sharp } = await load("sharp");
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
