import { ffmpeg } from "./ffmpeg.mjs";
import { resultStep } from "./result-focus.mjs";

// A small luminance grid keeps analysis independent of the device scale.
// Compare the pre-action image with settled samples. Ignore pointer-sized
// changes, ongoing motion and broad scene changes rather than guessing a result.
const W = 144, H = 256;
export function changedBands(before, settled, middle, end = middle) {
  if ([before, settled, middle, end].some(frame => frame.length !== W * H)) return;
  const groups = [];
  const movement = new Uint16Array(H);
  let moving = 0;
  for (let y = 0; y < H; y++) {
    let count = 0, detail = false;
    for (let x = 0; x < W; x++) {
      const i = y * W + x;
      if (Math.abs(end[i] - settled[i]) > 14 || Math.abs(end[i] - middle[i]) > 14) {
        movement[y]++;
        moving++;
      } else if (Math.abs(before[i] - end[i]) >= 32) {
        count++;
        // A dismissed panel can leave blank space beside an unchanged label.
        // Require contrast at the change itself, not elsewhere in the row.
        if ((x > 0 && Math.abs(end[i] - end[i - 1]) >= 28) ||
            (x + 1 < W && Math.abs(end[i] - end[i + 1]) >= 28)) detail = true;
      }
    }
    if (count < 3 || !detail) continue;
    const last = groups.at(-1);
    if (!last || y - last.bottom > 10) groups.push({ top: y, bottom: y, pixels: count });
    else {
      last.bottom = y;
      last.pixels += count;
    }
  }
  // A counter or spinner may occupy far less than 1% of the page. Exclude
  // its band without losing a settled result elsewhere.
  const stable = groups.filter(({ pixels, top, bottom }) => {
    if (pixels < 64 || bottom - top < 3) return false;
    let local = 0;
    for (let y = top; y <= bottom; y++) local += movement[y];
    return local < 12;
  });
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
  const end = duration - 0.2;
  const times = [last.t / 1000 - 0.06, start, (start + end) / 2, end];
  const frames = [];
  // Seek across long waits. For nearby samples decode once and select the
  // first frame crossing each timestamp, even in variable-rate recordings.
  while (times.length) {
    const first = times.shift();
    const select = ["isnan(prev_selected_t)"];
    while (times.length && times[0] - first <= 4) {
      const t = (times.shift() - first).toFixed(6);
      select.push(`gte(t,${t})*lt(prev_selected_t,${t})`);
    }
    const { stdout } = await ffmpeg([
      "-ss", (videoOffset + first).toFixed(6), "-t", "5", "-i", videoPath, "-frames:v", String(select.length),
      "-vf", `select='${select.join("+")}',scale=${W}:${H}:flags=area`,
      "-vsync", "0", "-pix_fmt", "gray", "-f", "rawvideo", "-",
    ], { capture: "buffer" });
    if (stdout.length !== select.length * W * H) return;
    for (let i = 0; i < stdout.length; i += W * H) frames.push(stdout.subarray(i, i + W * H));
  }
  const bands = changedBands(...frames);
  if (bands) return { start, bands };
}
