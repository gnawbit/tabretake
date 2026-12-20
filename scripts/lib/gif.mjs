import path from "node:path";
import { mkdtemp, rename, rm, stat } from "node:fs/promises";
import { ffmpeg } from "./ffmpeg.mjs";
import { commandError } from "./report.mjs";

const profiles = [
  { width: 960, fps: 15, colors: 128 },
  { width: 960, fps: 12, colors: 128 },
  { width: 860, fps: 10, colors: 128, temporal: 6 },
  { width: 860, fps: 8, colors: 96, temporal: 6 },
  { width: 860, fps: 8, colors: 64, temporal: 6 },
  { width: 720, fps: 8, colors: 96, temporal: 6 },
];

export async function encodeGif(video, file, { width, fps, colors, temporal = 3 }) {
  // Suppress small codec fluctuations before choosing the shared palette.
  // Ordered dithering adds texture to otherwise uniform UI panels.
  await ffmpeg([
    "-i", video, "-vf",
    `fps=${fps},scale=${width}:-1:flags=lanczos,hqdn3d=1:1:${temporal}:${temporal},` +
    `split[s0][s1];[s0]palettegen=max_colors=${colors}[p];[s1][p]paletteuse=dither=none:diff_mode=rectangle`,
    "-loop", "0", file,
  ]);
}

export async function optimizeGif(video, file, sourceWidth, limit, encode = encodeGif) {
  const targetBytes = limit ?? 2000000;
  const strict = limit !== undefined;
  const dir = await mkdtemp(path.join(path.dirname(file), ".gif-"));
  let best;
  const seen = new Set();
  try {
    for (const profile of profiles) {
      const options = { ...profile, width: Math.min(sourceWidth, profile.width) };
      const key = JSON.stringify(options);
      if (seen.has(key)) continue;
      seen.add(key);
      const candidate = path.join(dir, seen.size + ".gif");
      await encode(video, candidate, options);
      const bytes = (await stat(candidate)).size;
      if (!bytes) throw commandError("MEDIA_FAILED", "GIF encoder returned an empty file.");
      if (!best || bytes < best.bytes) best = { bytes, candidate, options };
      if (bytes <= targetBytes) break;
    }
    const withinTarget = best.bytes <= targetBytes;
    if (strict && !withinTarget) {
      throw commandError("GIF_SIZE_EXCEEDED",
        `The smallest GIF was ${best.bytes} bytes, above the ${targetBytes} byte limit.`, {
          budget: { targetBytes, smallestBytes: best.bytes },
          hint: "Raise --max-size or omit it to use the soft target and render again.",
        });
    }
    await rename(best.candidate, file);
    const { width, fps, colors } = best.options;
    return { gifBytes: best.bytes, targetBytes, strict, withinTarget, width, fps, colors, attempts: seen.size };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
