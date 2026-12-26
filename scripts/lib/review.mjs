import path from "node:path";
import { readFile, writeFile } from "node:fs/promises";
import { loadSharp } from "./optional-dependencies.mjs";

const end = (event) => event.tEnd ?? event.t;
const MIN_RESULT_HOLD_MS = 800;

function escapeXml(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

export function extractResultCheckpoints(checkpoints = []) {
  if (!Array.isArray(checkpoints)) return [];
  return checkpoints
    .filter((cp) => cp && cp.action === "waitFor" && Number.isFinite(cp.t) && cp.t >= 0 && (cp.stepId || cp.changed))
    .sort((a, b) => a.t - b.t);
}

function nextInterruptingEvent(events, afterMs) {
  return events.find((e) => Number.isFinite(e.t) && e.t > afterMs + 20 && e.action !== "focus");
}

function computeResultWindow(cp, { events = [], durationMs, portrait = false, outroStartMs } = {}) {
  const nextEv = nextInterruptingEvent(events, cp.t);
  const outroCap = portrait && Number.isFinite(outroStartMs) ? outroStartMs : Infinity;
  const nextCap = nextEv ? nextEv.t : Infinity;
  const effectiveEndMs = Math.min(durationMs, nextCap, outroCap);
  const holdMs = Math.max(0, Math.round(effectiveEndMs - cp.t));
  let cutReason = null;
  if (cp.t >= durationMs) cutReason = "after_clip_end";
  else if (effectiveEndMs === outroCap && outroCap < Math.min(durationMs, nextCap)) cutReason = "covered_by_outro";
  else if (effectiveEndMs === nextCap && nextCap < durationMs) cutReason = "interrupted_by_next_action";
  else cutReason = "clip_end_too_soon";
  return { effectiveEndMs: Math.max(cp.t, effectiveEndMs), holdMs, cutReason };
}

export function reviewTimes(events, last, checkpoints = []) {
  const results = extractResultCheckpoints(checkpoints).filter((cp) => cp.t <= last);
  const limit = Math.max(6, Math.min(10, 2 + results.length));
  const selected = [0];
  function add(ms, minGap = 250) {
    const time = Math.max(0, Math.min(ms, last));
    if (selected.length < limit && selected.every((other) => Math.abs(other - time) >= minGap)) {
      selected.push(time);
    }
  }
  if (last > 0) selected.push(last);
  for (const cp of results) {
    const { effectiveEndMs, holdMs } = computeResultWindow(cp, { events, durationMs: last });
    const settle = Math.min(250, Math.floor(holdMs * 0.4));
    const target = Math.min(Math.max(cp.t, effectiveEndMs - 40), cp.t + settle);
    add(target, 120);
  }
  const focus = events.filter((event) => event.action === "focus").at(-1);
  if (focus) add(end(focus) + 450);
  // Cover the whole take even when actions cluster near the beginning.
  for (const fraction of [0.5, 0.2, 0.8, 0.35, 0.65]) {
    const wanted = fraction * last;
    const nearest = events
      .map((event) => end(event) + 350)
      .sort((a, b) => Math.abs(wanted - a) - Math.abs(wanted - b))[0];
    if (nearest !== undefined && Math.abs(nearest - wanted) < last / 5) add(nearest);
    if (selected.length < 6 && selected.every((t) => Math.abs(wanted - t) > last / 10)) add(wanted);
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

function buildResultHoldWarnings({ resultCheckpoints, events, durationMs, results }) {
  const warnings = [];
  if (!resultCheckpoints.length) return warnings;
  const verticalResult = results.find((r) => r.layout === "vertical");
  const outroStartMs = verticalResult?.outroStartMs;

  for (const cp of resultCheckpoints) {
    const idFields = cp.stepId ? { stepId: cp.stepId } : { stepIndex: cp.stepIndex };
    const stepLabel = cp.stepId ? ` "${cp.stepId}"` : "";
    const baseWindow = computeResultWindow(cp, { events, durationMs, portrait: false });

    if (cp.t >= durationMs) {
      warnings.push({
        code: "RESULT_HOLD_TOO_SHORT",
        ...idFields,
        observedAtMs: cp.t,
        holdMs: 0,
        reason: "after_clip_end",
        hint: `Observed waitFor condition${stepLabel} falls at or after the clip end; increase pause or top-level tail and re-record.`,
      });
      continue;
    }

    if (baseWindow.holdMs < MIN_RESULT_HOLD_MS) {
      const hint = baseWindow.cutReason === "interrupted_by_next_action"
        ? `Observed waitFor condition${stepLabel} stays visible for only ${baseWindow.holdMs} ms before the next action; increase pause on${stepLabel || " this waitFor step"} (for example to 1000 ms) and re-record.`
        : `Observed waitFor condition${stepLabel} stays visible for only ${baseWindow.holdMs} ms before the clip ends; increase pause on${stepLabel || " this waitFor step"} or top-level tail (for example to 1200 ms) and re-record.`;
      warnings.push({
        code: "RESULT_HOLD_TOO_SHORT",
        ...idFields,
        observedAtMs: cp.t,
        holdMs: baseWindow.holdMs,
        reason: baseWindow.cutReason,
        hint,
      });
      continue;
    }

    if (verticalResult && Number.isFinite(outroStartMs)) {
      const portraitWindow = computeResultWindow(cp, {
        events,
        durationMs,
        portrait: true,
        outroStartMs,
      });
      if (portraitWindow.holdMs < MIN_RESULT_HOLD_MS) {
        warnings.push({
          code: "RESULT_HOLD_TOO_SHORT",
          layout: "vertical",
          ...idFields,
          observedAtMs: cp.t,
          holdMs: portraitWindow.holdMs,
          reason: "covered_by_outro",
          hint: `Portrait vertical.outro covers the observed state${stepLabel} after ${portraitWindow.holdMs} ms; shorten or remove vertical.outro and re-render record.json without browser replay, or extend tail and re-record.`,
        });
      }
    }
  }
  return warnings;
}

export function reviewWarnings({
  events,
  durationMs,
  results,
  captionsUnavailable,
  captionWarnings,
  browser,
  checkpoints = [],
}) {
  const warnings = layoutWarnings(results, captionWarnings);
  if (!results[0].gif.withinTarget) warnings.unshift({ code: "GIF_SIZE_EXCEEDED" });
  if (events.length && durationMs - end(events.at(-1)) < 1000) warnings.push({ code: "FINAL_HOLD_TOO_SHORT" });
  for (let i = 1; i < events.length; i++) {
    const start = end(events[i - 1]);
    if (events[i].t - start > 3000) warnings.push({ code: "LONG_ACTION_GAP", timeMs: start, gapMs: events[i].t - start });
  }
  const resultCheckpoints = extractResultCheckpoints(checkpoints);
  warnings.push(...buildResultHoldWarnings({ resultCheckpoints, events, durationMs, results }));
  if (browser && events.length > 1 && !events.some((e) => e.action === "focus") && results.some((r) => !r.visualFocus)) {
    warnings.push({ code: "MISSING_RESULT_FOCUS" });
  }
  if (captionsUnavailable) warnings.push({ code: "CAPTIONS_UNAVAILABLE" });
  return warnings;
}

function selectGifPageForResult(starts, cp, effectiveEndMs) {
  const lastIdx = starts.length - 1;
  if (lastIdx <= 0) return 0;
  const holdMs = Math.max(0, effectiveEndMs - cp.t);
  const settle = Math.min(250, Math.floor(holdMs * 0.4));
  const targetMs = Math.min(Math.max(cp.t, effectiveEndMs - 40), cp.t + settle);
  const upperBound = Math.max(cp.t, effectiveEndMs - 1);

  // Prefer a frame whose start timestamp is >= cp.t (so it never shows pre-result state)
  // and <= targetMs (settled inside the result's visible window).
  let chosen = -1;
  for (let i = 0; i < starts.length; i += 1) {
    if (starts[i] >= cp.t && starts[i] <= targetMs) chosen = i;
  }
  if (chosen >= 0) return chosen;

  // Otherwise pick the first frame starting in [cp.t, upperBound].
  for (let i = 0; i < starts.length; i += 1) {
    if (starts[i] >= cp.t && starts[i] <= upperBound) return i;
  }

  // If GIF frame cadence started slightly before cp.t and held across [cp.t, upperBound],
  // pick the frame active during targetMs (or the final frame if cp.t >= last start).
  const activeIdx = starts.findLastIndex((s) => s <= targetMs);
  return activeIdx >= 0 ? activeIdx : lastIdx;
}

async function sheet(gifPath, output, events, portrait, { resultCheckpoints = [], durationMs = 0, outroStartMs } = {}) {
  const sharp = await loadSharp();
  // libvips may cache open files and prevent a take from being renamed on Windows.
  const gif = await readFile(gifPath);
  const { delay, pages } = await sharp(gif).metadata();
  // Use actual GIF timestamps: centisecond rounding makes frame delays variable.
  const starts = [0];
  for (let i = 1; i < pages; i++) starts.push(starts[i - 1] + delay[i - 1]);
  const lastStart = starts.at(-1) ?? 0;
  const effectiveDurationMs = Math.max(durationMs, lastStart);

  const times = reviewTimes(events, lastStart, resultCheckpoints);
  const basePages = times.map((ms) => Math.max(0, starts.findLastIndex((start) => start <= ms)));

  const resultPageSelections = resultCheckpoints.map((cp) => {
    const win = computeResultWindow(cp, {
      events,
      durationMs: effectiveDurationMs,
      portrait,
      outroStartMs,
    });
    const pageIdx = selectGifPageForResult(starts, cp, win.effectiveEndMs);
    return { cp, pageIdx, holdMs: win.holdMs };
  });

  const frames = [...new Set([...basePages, ...resultPageSelections.map((r) => r.pageIdx)])].sort((a, b) => a - b);
  const columns = Math.min(portrait ? 3 : 2, frames.length);
  const width = portrait ? 288 : 640;
  const height = portrait ? 512 : 360;

  const markersByPage = new Map();
  for (const sel of resultPageSelections) {
    const tag = sel.cp.stepId ? `#${sel.cp.stepId}` : `wait#${(sel.cp.stepIndex ?? 0) + 1}`;
    const list = markersByPage.get(sel.pageIdx) || [];
    if (!list.includes(tag)) list.push(tag);
    markersByPage.set(sel.pageIdx, list);
  }

  const layers = [];
  const tilesByFrameIndex = [];
  for (const [i, page] of frames.entries()) {
    const col = i % columns;
    const row = Math.floor(i / columns);
    const left = col * width;
    const top = row * (height + 32);
    tilesByFrameIndex.push({ row, column: col, x: left, y: top, width, height });

    const input = await sharp(gif, { page }).resize(width, height, { fit: "contain" }).png().toBuffer();
    const tags = markersByPage.get(page);
    const timeLabel = `${(starts[page] / 1000).toFixed(2)} s`;
    const fullText = tags?.length ? `${timeLabel} · ${tags.join(", ").slice(0, 36)}` : timeLabel;
    const accentColor = tags?.length ? "#86efac" : "white";
    const label = Buffer.from(
      `<svg width="${width}" height="32" xmlns="http://www.w3.org/2000/svg">` +
      `<text x="10" y="22" font-family="sans-serif" font-size="15" fill="${accentColor}">${escapeXml(fullText)}</text></svg>`,
    );
    layers.push({ input, left, top }, { input: label, left, top: top + height });
  }
  const png = await sharp({
    create: {
      width: columns * width,
      height: Math.ceil(frames.length / columns) * (height + 32),
      channels: 3,
      background: "#192232",
    },
  }).composite(layers).png().toBuffer();
  await writeFile(output, png, { flag: "wx" });

  const timesMs = frames.map((idx) => starts[idx]);
  const resultFrames = resultPageSelections.map(({ cp, pageIdx, holdMs }) => {
    const frameIndex = frames.indexOf(pageIdx);
    return {
      ...(cp.stepId ? { stepId: cp.stepId } : { stepIndex: cp.stepIndex }),
      observedAtMs: cp.t,
      ...(cp.sinceT !== undefined ? { sinceT: cp.sinceT } : {}),
      changed: Boolean(cp.changed),
      holdMs,
      frameIndex,
      reviewTimeMs: starts[pageIdx],
      tile: tilesByFrameIndex[frameIndex],
    };
  });

  return { timesMs, resultFrames };
}

export async function writeReview({ stage, record, duration, results, captionsUnavailable, captionWarnings }) {
  const durationMs = Math.round(duration * 1000);
  const events = (record.events || []).filter((e) => e.t >= 0 && e.t < durationMs).sort((a, b) => a.t - b.t);
  const checkpoints = record.checkpoints || [];
  const resultCheckpoints = extractResultCheckpoints(checkpoints);
  const warnings = reviewWarnings({
    events,
    durationMs,
    results,
    captionsUnavailable,
    captionWarnings,
    browser: Array.isArray(record.config?.steps),
    checkpoints,
  });

  const reviews = [];
  const artifacts = [];
  for (const result of results) {
    const portrait = result.layout === "vertical";
    const name = portrait ? "review-9x16.png" : "review.png";
    const file = path.join(stage, name);
    const { timesMs, resultFrames } = await sheet(
      result.artifacts.find((a) => a.kind === "gif").path,
      file,
      events,
      portrait,
      {
        resultCheckpoints,
        durationMs,
        outroStartMs: result.outroStartMs,
      },
    );
    reviews.push({
      layout: result.layout,
      path: name,
      timesMs,
      cameraMoves: result.moves.length,
      ...(result.visualFocus && { visualFocus: result.visualFocus }),
      ...(resultFrames.length > 0 && { resultFrames }),
    });
    artifacts.push({ kind: "review", layout: result.layout, path: file });
  }

  const resultIndex = resultCheckpoints.map((cp, idx) => {
    const framesByLayout = {};
    let minHoldMs = Infinity;
    for (const rev of reviews) {
      const rf = rev.resultFrames?.[idx];
      if (!rf) continue;
      minHoldMs = Math.min(minHoldMs, rf.holdMs);
      framesByLayout[rev.layout] = {
        path: rev.path,
        frameIndex: rf.frameIndex,
        reviewTimeMs: rf.reviewTimeMs,
        holdMs: rf.holdMs,
        tile: rf.tile,
      };
    }
    return {
      ...(cp.stepId ? { stepId: cp.stepId } : { stepIndex: cp.stepIndex }),
      kind: "observed_wait_condition",
      observedAtMs: cp.t,
      ...(cp.sinceT !== undefined ? { sinceT: cp.sinceT } : {}),
      changed: Boolean(cp.changed),
      holdMs: Number.isFinite(minHoldMs) ? minHoldMs : 0,
      frames: framesByLayout,
    };
  });

  const report = {
    schemaVersion: 1,
    duration,
    readme: results[0].gif,
    warnings,
    ...(resultIndex.length > 0 ? { results: resultIndex } : {}),
    reviews,
  };
  const reportPath = path.join(stage, "report.json");
  const embedPath = path.join(stage, "embed.md");
  await writeFile(reportPath, JSON.stringify(report, null, 2) + "\n", { flag: "wx" });
  await writeFile(
    embedPath,
    "![Product walkthrough](./demo.gif)\n\n[![Watch the walkthrough](./poster.png)](./demo-16x9.mp4)\n",
    { flag: "wx" },
  );
  artifacts.push({ kind: "report", path: reportPath }, { kind: "embed", path: embedPath });
  return {
    artifacts,
    warnings,
    reviews,
    ...(resultIndex.length > 0 ? { results: resultIndex } : {}),
  };
}
