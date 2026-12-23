import path from "node:path";
import { readFile, writeFile } from "node:fs/promises";
import { loadSharp } from "./optional-dependencies.mjs";

const end = event => event.tEnd ?? event.t;

export function reviewTimes(events, last) {
  const selected = [0];
  function add(ms) {
    const time = Math.min(ms, last);
    if (selected.length < 6 && selected.every(other => Math.abs(other - time) >= 250)) selected.push(time);
  }
  if (last > 0) selected.push(last);
  const focus = events.filter(event => event.action === "focus").at(-1);
  if (focus) add(end(focus) + 450);
  // Cover the whole take even when actions cluster near the beginning.
  for (const fraction of [0.5, 0.2, 0.8, 0.35, 0.65]) {
    const wanted = fraction * last;
    const nearest = events.map(event => end(event) + 350)
      .sort((a, b) => Math.abs(wanted - a) - Math.abs(wanted - b))[0];
    if (Math.abs(nearest - wanted) < last / 5) add(nearest);
    if (selected.length < 6 && selected.every(t => Math.abs(wanted - t) > last / 10)) add(wanted);
  }
  return selected.sort((a, b) => a - b);
}

export function layoutWarnings(results, captionWarnings = []) {
  const warnings = [...captionWarnings];
  for (const { layout, cropped, warnings: renderWarnings = [] } of results) {
    warnings.push(...renderWarnings);
    for (const timeMs of cropped) warnings.push({ code: "FOCUS_TARGET_CROPPED", layout, timeMs });
  }
  return warnings;
}

export function reviewWarnings({ events, durationMs, results, captionsUnavailable, captionWarnings, browser }) {
  const warnings = layoutWarnings(results, captionWarnings);
  if (!results[0].gif.withinTarget) warnings.unshift({ code: "GIF_SIZE_EXCEEDED" });
  if (events.length && durationMs - end(events.at(-1)) < 1000) warnings.push({ code: "FINAL_HOLD_TOO_SHORT" });
  for (let i = 1; i < events.length; i++) {
    const start = end(events[i - 1]);
    if (events[i].t - start > 3000) warnings.push({ code: "LONG_ACTION_GAP", timeMs: start, gapMs: events[i].t - start });
  }
  if (browser && events.length > 1 && !events.some(e => e.action === "focus") && results.some(r => !r.visualFocus)) {
    warnings.push({ code: "MISSING_RESULT_FOCUS" });
  }
  if (captionsUnavailable) warnings.push({ code: "CAPTIONS_UNAVAILABLE" });
  return warnings;
}

async function sheet(gifPath, output, events, portrait) {
  const sharp = await loadSharp();
  // libvips may cache open files and prevent a take from being renamed on Windows.
  const gif = await readFile(gifPath);
  const { delay, pages } = await sharp(gif).metadata();
  // Use actual GIF timestamps: centisecond rounding makes frame delays variable.
  const starts = [0];
  for (let i = 1; i < pages; i++) starts.push(starts[i - 1] + delay[i - 1]);
  const times = reviewTimes(events, starts.at(-1));
  const frames = [...new Set(times.map(ms => starts.findLastIndex(start => start <= ms)))];
  const columns = Math.min(portrait ? 3 : 2, frames.length);
  const width = portrait ? 288 : 640, height = portrait ? 512 : 360;
  const layers = [];
  for (const [i, page] of frames.entries()) {
    const left = (i % columns) * width, top = Math.floor(i / columns) * (height + 32);
    const input = await sharp(gif, { page }).resize(width, height, { fit: "contain" }).png().toBuffer();
    const label = Buffer.from(`<svg width="120" height="32" xmlns="http://www.w3.org/2000/svg">
      <text x="10" y="22" font-family="sans-serif" font-size="16" fill="white">${(starts[page] / 1000).toFixed(2)} s</text></svg>`);
    layers.push({ input, left, top }, { input: label, left, top: top + height });
  }
  const png = await sharp({ create: { width: columns * width, height: Math.ceil(frames.length / columns) * (height + 32),
    channels: 3, background: "#192232" } }).composite(layers).png().toBuffer();
  await writeFile(output, png, { flag: "wx" });
  return frames.map(i => starts[i]);
}

export async function writeReview({ stage, record, duration, results, captionsUnavailable, captionWarnings }) {
  const durationMs = Math.round(duration * 1000);
  const events = (record.events || []).filter(e => e.t >= 0 && e.t < durationMs).sort((a, b) => a.t - b.t);
  const warnings = reviewWarnings({ events, durationMs, results, captionsUnavailable, captionWarnings,
    browser: Array.isArray(record.config?.steps) });
  const reviews = [], artifacts = [];
  for (const result of results) {
    const portrait = result.layout === "vertical";
    const name = portrait ? "review-9x16.png" : "review.png";
    const file = path.join(stage, name);
    const timesMs = await sheet(result.artifacts.find(a => a.kind === "gif").path, file, events, portrait);
    reviews.push({ layout: result.layout, path: name, timesMs, cameraMoves: result.moves.length,
      ...(result.visualFocus && { visualFocus: result.visualFocus }) });
    artifacts.push({ kind: "review", layout: result.layout, path: file });
  }
  const report = { schemaVersion: 1, duration, readme: results[0].gif, warnings, reviews };
  const reportPath = path.join(stage, "report.json"), embedPath = path.join(stage, "embed.md");
  await writeFile(reportPath, JSON.stringify(report, null, 2) + "\n", { flag: "wx" });
  await writeFile(embedPath, "![Product walkthrough](./demo.gif)\n\n[![Watch the walkthrough](./poster.png)](./demo-16x9.mp4)\n", { flag: "wx" });
  artifacts.push({ kind: "report", path: reportPath }, { kind: "embed", path: embedPath });
  return { artifacts, warnings, reviews };
}
