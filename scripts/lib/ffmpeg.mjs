import { execFile, spawn } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { promisify } from "node:util";
import { commandError } from "./report.mjs";
import { optionalInstallHint } from "./optional-dependencies.mjs";

const require = createRequire(import.meta.url);
const exec = promisify(execFile);
export const DEFAULT_MEDIA_TIMEOUT_MS = 300_000;

export function mediaBinaryHint(tool) {
  const envKey = `TABRETAKE_${tool.toUpperCase()}_PATH`;
  return `Install ${tool} on PATH or set ${envKey} to its executable. ${optionalInstallHint}`;
}

export function getMediaPath(tool) {
  const override = process.env[`TABRETAKE_${tool.toUpperCase()}_PATH`];
  if (override) return override;
  try {
    return require(`@${tool}-installer/${tool}`).path;
  } catch {
    const file = process.platform === "win32" ? `${tool}.exe` : tool;
    for (const entry of (process.env.PATH || "").split(path.delimiter)) {
      const dir = entry.replace(/^"(.*)"$/, "$1");
      if (!path.isAbsolute(dir)) continue;
      const candidate = path.join(dir, file);
      try {
        if (!statSync(candidate).isFile()) continue;
        accessSync(candidate, constants.X_OK);
        return candidate;
      } catch { /* Try the next PATH entry. */ }
    }
    throw commandError("MEDIA_BINARY_MISSING", `Could not find a bundled or system ${tool} executable.`, {
      hint: mediaBinaryHint(tool),
    });
  }
}

export function getFfmpegPath() {
  return getMediaPath("ffmpeg");
}

export function getFfprobePath() {
  return getMediaPath("ffprobe");
}

const runVersion = (file) => exec(file, ["-version"], { windowsHide: true, timeout: 10000, killSignal: "SIGKILL" });

export async function checkMediaBinary(tool, probeVersion = runVersion) {
  const file = getMediaPath(tool);
  let output;
  try {
    const { stdout, stderr } = await probeVersion(file);
    output = `${stdout}\n${stderr}`;
  } catch (cause) {
    throw commandError(cause.code === "ENOENT" ? "MEDIA_BINARY_MISSING" : "MEDIA_FAILED",
      `Could not run ${tool} -version.`, { hint: mediaBinaryHint(tool), cause });
  }
  const version = output.split(/\r?\n/).find((line) => line.startsWith(`${tool} version `));
  if (!version) {
    throw commandError("MEDIA_FAILED", `The configured ${tool} executable did not report a ${tool} version.`, {
      hint: mediaBinaryHint(tool),
    });
  }
  return version.trim();
}

/** Media timeout, overridable per run via TABRETAKE_MEDIA_TIMEOUT_MS. */
export function getMediaTimeout(env = process.env) {
  const raw = String(env.TABRETAKE_MEDIA_TIMEOUT_MS ?? "").trim();
  if (!raw) return DEFAULT_MEDIA_TIMEOUT_MS;
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? value : DEFAULT_MEDIA_TIMEOUT_MS;
}

const baseName = (bin) => path.basename(String(bin)) || String(bin);

const timeoutLabel = (ms) => (ms >= 1000 ? `${Math.round(ms / 1000)}s` : `${Math.round(ms)}ms`);

export function run(bin, args, { capture = false, timeoutMs = getMediaTimeout() } = {}) {
  return new Promise((resolve, reject) => {
    const label = baseName(bin);
    const child = spawn(bin, args, {
      windowsHide: true,
      stdio: ["ignore", capture ? "pipe" : "inherit", "pipe"],
    });

    const chunks = [];
    let stderr = "";
    let settled = false;
    let killTimer = null;
    let timeoutTimer = null;

    const terminate = () => {
      if (child.exitCode !== null) return;
      try { child.kill("SIGTERM"); } catch { /* already gone */ }
      // Kept referenced on purpose: a CLI that exits right after reporting
      // MEDIA_TIMEOUT must not leave an ffmpeg child running.
      killTimer = setTimeout(() => {
        killTimer = null;
        if (child.exitCode === null) {
          try { child.kill("SIGKILL"); } catch { /* already gone */ }
        }
      }, 2000);
    };

    // Timers are only cleared once the child is reaped, so the SIGKILL
    // escalation still fires while a timed-out process shuts down.
    const cleanup = () => {
      if (timeoutTimer) clearTimeout(timeoutTimer);
      timeoutTimer = null;
    };

    timeoutTimer = Number.isFinite(timeoutMs) && timeoutMs > 0
      ? setTimeout(() => {
          if (settled) return;
          settled = true;
          terminate();
          cleanup();
          reject(commandError(
            "MEDIA_TIMEOUT",
            `${label} timed out after ${timeoutLabel(timeoutMs)} while processing media.`,
            {
              hint: "Set TABRETAKE_MEDIA_TIMEOUT_MS (milliseconds) to raise the limit, or shorten the source video.",
              timeoutMs,
            },
          ));
        }, timeoutMs)
      : null;
    timeoutTimer?.unref?.();

    if (child.stdout) child.stdout.on("data", (d) => chunks.push(d));
    child.stderr.on("data", (d) => (stderr += d.toString()));
    child.on("error", (error) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (killTimer) clearTimeout(killTimer);
      reject(commandError("MEDIA_FAILED", `${label} could not be started: ${error.message}`, {
        hint: "Run tabretake doctor to verify the media binaries, or set TABRETAKE_FFMPEG_PATH / TABRETAKE_FFPROBE_PATH.",
      }));
    });
    child.on("close", (code) => {
      cleanup();
      if (killTimer) clearTimeout(killTimer);
      if (settled) return;
      settled = true;
      const bytes = Buffer.concat(chunks);
      const stdout = capture === "buffer" ? bytes : bytes.toString();
      if (code === 0) return resolve({ stdout, stderr });
      reject(new Error(`${label} exited with code ${code}\n${stderr.slice(-4000) || stdout.slice(-4000)}`));
    });
  });
}

export function ffmpeg(args, options = {}) {
  return run(getFfmpegPath(), ["-y", "-hide_banner", "-loglevel", "error", ...args], {
    capture: true,
    ...options,
  });
}

export async function probe(file, options = {}) {
  const { stdout } = await run(
    getFfprobePath(),
    ["-v", "error", "-print_format", "json", "-show_format", "-show_streams", file],
    { capture: true, ...options },
  );
  return JSON.parse(stdout);
}

export async function probeVideoMeta(file) {
  const info = await probe(file);
  const stream = (info.streams || []).find((s) => s.codec_type === "video");
  const width = Number(stream?.width || 0);
  const height = Number(stream?.height || 0);
  const duration = Number(info.format?.duration || 0);
  if (!width || !height || !duration) {
    throw new Error(`Could not read video metadata: ${file}`);
  }
  return { width, height, duration, hasAudio: info.streams.some(s => s.codec_type === "audio") };
}
