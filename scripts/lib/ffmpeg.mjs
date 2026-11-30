import { spawn } from "node:child_process";
import ffmpegInstaller from "@ffmpeg-installer/ffmpeg";
import ffprobeInstaller from "@ffprobe-installer/ffprobe";

export const DEFAULT_MEDIA_TIMEOUT_MS = 300_000;

export function getFfmpegPath() {
  return process.env.TABRETAKE_FFMPEG_PATH || ffmpegInstaller.path;
}

export function getFfprobePath() {
  return process.env.TABRETAKE_FFPROBE_PATH || ffprobeInstaller.path;
}

export const FFMPEG = getFfmpegPath();

export function run(bin, args, { capture = false, timeoutMs = DEFAULT_MEDIA_TIMEOUT_MS, signal } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      return reject(Object.assign(new Error(`${bin} execution aborted`), { code: "MEDIA_ABORTED" }));
    }

    const child = spawn(bin, args, {
      windowsHide: true,
      stdio: ["ignore", capture ? "pipe" : "inherit", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    let settled = false;
    let killTimer = null;

    const terminate = () => {
      if (child.exitCode !== null || child.killed) return;
      try { child.kill("SIGTERM"); } catch { /* ignore */ }
      killTimer = setTimeout(() => {
        if (child.exitCode === null) {
          try { child.kill("SIGKILL"); } catch { /* ignore */ }
        }
      }, 2000);
      killTimer.unref?.();
    };

    const cleanup = () => {
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (killTimer) clearTimeout(killTimer);
      if (signal && onAbort) signal.removeEventListener("abort", onAbort);
    };

    const onAbort = () => {
      if (settled) return;
      settled = true;
      terminate();
      cleanup();
      reject(Object.assign(new Error(`${bin} execution aborted`), { code: "MEDIA_ABORTED" }));
    };

    if (signal) signal.addEventListener("abort", onAbort, { once: true });

    const timeoutTimer = Number.isFinite(timeoutMs) && timeoutMs > 0
      ? setTimeout(() => {
          if (settled) return;
          settled = true;
          terminate();
          cleanup();
          reject(Object.assign(
            new Error(`${bin} timed out after ${timeoutMs}ms`),
            { code: "MEDIA_TIMEOUT" },
          ));
        }, timeoutMs)
      : null;
    timeoutTimer?.unref?.();

    if (child.stdout) child.stdout.on("data", (d) => (stdout += d.toString()));
    child.stderr.on("data", (d) => (stderr += d.toString()));
    child.on("error", (error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (code === 0) return resolve({ stdout, stderr });
      reject(
        new Error(
          `${bin} exited with code ${code}\n${stderr.slice(-4000) || stdout.slice(-4000)}`,
        ),
      );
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
  return { width, height, duration };
}
