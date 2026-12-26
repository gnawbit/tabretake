import { parseArgs } from "node:util";
import { commandError } from "./report.mjs";

const authOptions = {
  login: { type: "boolean", default: false },
  "storage-state": { type: "string" },
  "save-state": { type: "string" },
};

const browserOptions = {
  proxy: { type: "string" },
  viewport: { type: "string" },
  browser: { type: "string", default: "auto" },
};

const renderStyleOptions = {
  readme: { type: "boolean", default: false },
  "max-size": { type: "string" },
  "no-gif": { type: "boolean", default: false },
  "no-captions": { type: "boolean", default: false },
  vertical: { type: "boolean", default: false },
  zoom: { type: "string" },
  "vertical-zoom": { type: "string" },
  "zoom-duration": { type: "string" },
  "poster-at": { type: "string" },
  preset: { type: "string" },
};

const recordOptions = {
  json: { type: "boolean", default: false },
  config: { type: "string" },
  url: { type: "string" },
  out: { type: "string" },
  ...authOptions,
  ...browserOptions,
  headed: { type: "boolean", default: false },
  scale: { type: "string" },
  cursor: { type: "string" },
  var: { type: "string", multiple: true },
  "allow-upload": { type: "string", multiple: true },
};

export const commandOptions = {
  setup: {
    "with-deps": { type: "boolean", default: false },
    proxy: { type: "string" },
    json: { type: "boolean", default: false },
  },
  init: {
    json: { type: "boolean", default: false },
    url: { type: "string" },
    out: { type: "string", default: "demo.json" },
    auto: { type: "boolean", default: false },
    browser: { type: "string", default: "auto" },
    preset: { type: "string" },
  },
  plan: {
    json: { type: "boolean", default: false },
    url: { type: "string" },
    out: { type: "string", default: "plan.json" },
    ...authOptions,
    ...browserOptions,
    headless: { type: "boolean", default: true },
  },
  record: recordOptions,
  run: {
    ...recordOptions,
    ...renderStyleOptions,
  },
  capture: {
    json: { type: "boolean", default: false },
    url: { type: "string" },
    out: { type: "string", default: "demo.json" },
    ...authOptions,
    ...browserOptions,
    scale: { type: "string" },
    cursor: { type: "string" },
    force: { type: "boolean", default: false },
    run: { type: "boolean", default: false },
    "media-out": { type: "string" },
    ...renderStyleOptions,
  },
  mark: {
    json: { type: "boolean", default: false },
    video: { type: "string" },
    out: { type: "string", default: "story-video.json" },
    preset: { type: "string" },
    port: { type: "string", default: "0" },
    "media-out": { type: "string" },
    "no-open": { type: "boolean", default: false },
  },
  render: {
    json: { type: "boolean", default: false },
    config: { type: "string" },
    video: { type: "string" },
    out: { type: "string" },
    ...renderStyleOptions,
  },
  serve: {
    port: { type: "string", default: "4173" },
    dir: { type: "string" },
  },
  demo: {
    out: { type: "string", default: "demo" },
    port: { type: "string", default: "0" },
    story: { type: "string", default: "onboarding" },
    browser: { type: "string", default: "auto" },
    preset: { type: "string" },
  },
  doctor: { json: { type: "boolean", default: false } },
  capabilities: { json: { type: "boolean", default: false } },
  validate: { config: { type: "string" }, json: { type: "boolean", default: false } },
};

commandOptions.preview = {
  ...commandOptions.record,
  headless: { type: "boolean", default: false },
};

export function parseCommand(command, argv) {
  const parsed = parseArgs({ args: argv, options: commandOptions[command], strict: true, allowPositionals: false });
  const { values } = parsed;
  if (values.readme && (values["no-gif"] || (command === "capture" && !values.run))) {
    throw commandError("INVALID_CONFIG", "--readme requires GIF export and capture requires --run.");
  }
  if (values["max-size"] !== undefined) {
    if (!values.readme) throw commandError("INVALID_CONFIG", "--max-size requires --readme.");
    parseSize(values["max-size"]);
  }
  if (values.cursor !== undefined) {
    parseCursor(values.cursor);
  }
  return parsed;
}

const units = { KB: 1000, MB: 1000000, KIB: 1024, MIB: 1048576 };

export function parseSize(value) {
  const match = /^(\d+)(?:\.(\d+))?\s*(Ki?B|Mi?B)$/i.exec(value.trim());
  if (match) {
    // Round down exactly, including decimal limits such as 1.001KB.
    const [, whole, fraction = "", unit] = match;
    const bytes = BigInt(whole + fraction) * BigInt(units[unit.toUpperCase()]) / 10n ** BigInt(fraction.length);
    if (bytes > 0 && bytes <= Number.MAX_SAFE_INTEGER) return Number(bytes);
  }
  throw commandError("INVALID_CONFIG", "--max-size must specify a positive byte budget in KB, MB, KiB or MiB, e.g. 2MB.");
}

export function parseViewport(value, fallback = { width: 1440, height: 810 }) {
  if (value === undefined) return fallback;
  if (!/^[1-9]\d*x[1-9]\d*$/.test(value)) {
    throw new Error("--viewport must be WIDTHxHEIGHT with positive integers");
  }
  const [width, height] = value.split("x").map(Number);
  return { width, height };
}

export function parseHttpUrl(raw, missingMessage = "Provide --url https://your-app.com") {
  if (!raw) throw new Error(missingMessage);
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("Use a complete http:// or https:// URL");
  }
  if (!["http:", "https:"].includes(url.protocol)) {
    throw new Error("Use a complete http:// or https:// URL");
  }
  return url;
}

export function parseScale(cliValue, fallback = 1) {
  const scale = cliValue === undefined
    ? fallback
    : (String(cliValue).trim() === "" ? NaN : Number(cliValue));
  if (scale !== 1 && scale !== 2 && scale !== 3) {
    throw commandError("INVALID_CONFIG", "scale / --scale must be 1, 2 or 3", {
      hint: "Choose 1 (standard), 2 (HiDPI Retina) or 3 (phone, e.g. a 360x640 viewport for a 1080x1920 portrait video).",
    });
  }
  return scale;
}

export const VALID_CURSORS = new Set(["arrow", "touch", "none"]);

export function parseCursor(cliValue, fallback = "arrow") {
  const raw = cliValue === undefined ? (fallback ?? "arrow") : String(cliValue).trim().toLowerCase();
  if (!VALID_CURSORS.has(raw)) {
    throw commandError("INVALID_CONFIG", 'cursor / --cursor must be "arrow", "touch", or "none"', {
      hint: 'Choose "arrow" (default desktop cursor), "touch" (visual touch dot), or "none" (hidden pointer).',
    });
  }
  return raw;
}
