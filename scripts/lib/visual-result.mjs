import { ffmpeg } from "./ffmpeg.mjs";
import { resultStep } from "./result-focus.mjs";

// A small luminance grid keeps analysis independent of the device scale.
// Compare the pre-action image with two settled samples. Ignore pointer-sized
// changes, ongoing motion and broad scene changes rather than guessing a result.
const W = 144, H = 256;
export function changedBands(before, settled, end) {
  if ([before, settled, end].some(frame => frame.length !== W * H)) return;
  const groups = [];
  let moving = 0;
  for (let y = 0; y < H; y++) {
    let count = 0;
    for (let x = 0; x < W; x++) {
      const i = y * W + x;
      if (Math.abs(end[i] - settled[i]) > 14) moving++;
      else if (Math.abs(before[i] - end[i]) >= 32) count++;
    }
    if (count < 3) continue;
    // A dismissed popover can expose blank space. Only emphasize rows
    // that still contain detail, not the former extent of the popover.
    const row = end.subarray(y * W, (y + 1) * W);
    if (Math.max(...row) - Math.min(...row) < 28) continue;
    const last = groups.at(-1);
    if (!last || y - last.bottom > 10) groups.push({ top: y, bottom: y, pixels: count });
    else {
      last.bottom = y;
      last.pixels += count;
    }
  }
  const stable = groups.filter(g => g.pixels >= 64 && g.bottom - g.top >= 3);
  if (moving > W * H * 0.01 || !stable.length || stable.length > 2) return;
  const bands = stable.map(({ top, bottom }) => ({
    top: Math.max(0, top - 12) / H, bottom: Math.min(H, bottom + 10) / H,
  }));
  if (bands.length === 2 && bands[1].top - bands[0].bottom < 0.06) {
    bands[0].bottom = bands.pop().bottom;
  }
  if (bands.reduce((sum, band) => sum + band.bottom - band.top, 0) > 0.6) return;
  return bands;
}

// Only use screen-relative bands when the phone page stays in overview.
// Manual shots and DOM result bounds always take precedence.
export async function visualResult(record, videoPath, videoOffset, duration) {
  const steps = record.config?.steps;
  const events = record.events || [];
  const last = events.at(-1);
  if (!Array.isArray(steps) || !last || last.zoom === false ||
      !["click", "dblclick", "select", "press"].includes(last.action) ||
      events.some(e => e.action === "focus" || e.action === "mark")) return;
  const start = (last.tEnd + 550) / 1000;
  const tail = duration - start;
  if (!Number.isFinite(start) || tail < 0.8 || !(last.t >= 100) ||
      resultStep(steps, tail * 1000, 0)?.action !== last.action) return;
  const frames = [];
  for (const time of [last.t / 1000 - 0.06, start, duration - 0.2]) {
    const { stdout } = await ffmpeg([
      "-ss", (videoOffset + time).toFixed(6), "-i", videoPath, "-frames:v", "1",
      "-vf", `scale=${W}:${H}:flags=area`, "-pix_fmt", "gray", "-f", "rawvideo", "-",
    ], { capture: "buffer" });
    frames.push(stdout);
  }
  const bands = changedBands(...frames);
  if (bands) return { start, bands };
}
