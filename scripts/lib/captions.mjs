import path from "node:path";
import { loadSharp } from "./optional-dependencies.mjs";
import { createTitleFontPicker } from "./fonts.mjs";
import { commandError } from "./report.mjs";
import { hexToRgb } from "./themes.mjs";

const escapeMarkup = (text) => String(text).replace(/&/g, "&amp;")
  .replace(/</g, "&lt;").replace(/>/g, "&gt;");

async function writeTextLayer(sharp, rendered, { box, background, light, file, width, y, start, end }) {
  const left = box * 2;
  const w = rendered.info.width + left * 2;
  const h = rendered.info.height + box * 2;
  // Limit the radius on wrapped captions so the first and last lines keep their padding.
  const radius = Math.min((h - 2) / 2, left * 1.25);
  const { r, g, b, alpha } = background;
  const plate = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}">
    <rect x="1" y="1" width="${w - 2}" height="${h - 2}" rx="${radius}"
      fill="rgb(${r},${g},${b})" fill-opacity="${alpha}"
      stroke="${light ? "black" : "white"}" stroke-opacity="${light ? 0.12 : 0.18}" stroke-width="1.6"/>
  </svg>`);
  await sharp(plate).composite([{ input: rendered.data, top: box, left }]).png().toFile(file);
  return { file, start, end, x: Math.floor((width - w) / 2), y, width: w, height: h };
}

// Keep a single position for each hold, including camera motion and later
// uncaptioned actions. Prefer a nearby gap below the control over a jump upward.
export function placeFullscreenCaptions(layers, events, camera, fixed, height = 1920, result) {
  const warnings = [];
  const targets = events.filter(e => Number.isFinite(e.x) && Number.isFinite(e.y)).sort((a, b) => a.t - b.t);
  let index = -1;
  for (const layer of layers) {
    // A wrapped phone caption can reach the bottom even with no controls.
    if (!fixed) layer.y = Math.min(layer.y, height - 96 - layer.height);
    // Mark disallowed top edges. Storage is bounded by the output height.
    const blocked = new Uint8Array(height);
    const upcoming = new Uint8Array(height);
    let conflict;
    if (result && layer.end > result.start) {
      for (const { top, bottom } of result.bands) {
        blocked.fill(1, Math.max(0, Math.floor(top - layer.height - 24)), Math.ceil(bottom + 24));
      }
      if (blocked[layer.y]) conflict = Math.round(Math.max(layer.start, result.start) * 1000);
    }
    for (let frame = Math.ceil(layer.start * 30); frame / 30 < layer.end; frame++) {
      const seconds = frame / 30;
      while (targets[index + 1]?.t <= seconds * 1000) index++;
      if (index < 0) continue;
      // The pointer can still be leaving the previous control during an approach.
      const first = index > 0 && seconds * 1000 < targets[index].tEnd ? index - 1 : index;
      // The next button can already be visible when the caption switches.
      // Its earlier position is only an estimate, so give active targets priority.
      const next = targets[index + 1];
      const anticipate = next?.t <= layer.end * 1000 + 1 &&
        ["click", "dblclick", "select", "hover", "type", "upload"].includes(next.action);
      const last = anticipate ? index + 1 : index;
      for (let i = first; i <= last; i++) {
        const box = camera.project(targets[i], seconds);
        const padding = targets[i].focusBounds ? 32 : 96;
        if (box.x + box.width + padding <= layer.x || box.x - padding >= layer.x + layer.width) continue;
        const from = Math.floor(box.y - padding - layer.height);
        const to = Math.ceil(box.y + box.height + padding);
        if (to > 0) (i > index ? upcoming : blocked).fill(1, Math.max(0, from), to);
      }
      if (blocked[layer.y]) conflict ??= Math.round(seconds * 1000);
    }
    if (conflict === undefined && !upcoming[layer.y]) continue;
    if (!fixed) {
      let fallback;
      search: for (let d = 0; d < height; d += 2) {
        for (const y of [layer.y + d, layer.y - d]) {
          if (y < 96 || y + layer.height > height - 96 || blocked[y]) continue;
          fallback ??= y;
          if (!upcoming[y]) { fallback = y; break search; }
        }
      }
      layer.y = fallback ?? layer.y;
    }
    if (blocked[layer.y]) {
      warnings.push({ code: "CAPTION_TARGET_OVERLAP", layout: "vertical", timeMs: conflict });
    }
  }
  return warnings;
}

async function fitLabel(sharp, label, available) {
  const { text, field, family, color, size, minSize } = label;
  const hint = field.startsWith("vertical.titleLines")
    ? "Shorten the title or split it across two vertical.titleLines entries."
    : "Shorten the text in " + field + ".";
  const tooLong = () => commandError("PORTRAIT_TEXT_TOO_LONG", field + " does not fit the portrait safe area.", { hint });
  const minimum = Math.min(minSize, size);
  const markup = `<span foreground="${color.replace("0x", "#")}">${escapeMarkup(text)}</span>`;
  let current = size;
  // Measure the same pixels we composite. Keep the user's size when it fits.
  while (true) {
    const image = sharp({ text: { text: markup, font: `${family} ${current}`, rgba: true, dpi: 72 } });
    let width;
    try {
      ({ width } = await image.metadata());
    } catch (error) {
      // Pango can reject extremely wide surfaces before returning their width.
      if (!/too big|too large/i.test(error.message)) throw error;
      width = Infinity;
    }
    if (width <= available) {
      const { data, info } = await image.png().toBuffer({ resolveWithObject: true });
      if (info.width <= available) return { data, ...info, size: current };
      width = info.width;
    }
    if (current <= minimum) throw tooLong();
    current = Math.max(minimum, Math.min(current - 1, Math.floor(current * available / width)));
  }
}

function fontWarning(layout, field, reason) {
  const hint = reason === "missing-korean-font"
    ? "Check Hangul or install Malgun Gothic, Apple SD Gothic Neo or Noto Sans CJK."
    : reason === "missing-cjk-font" ? "Check the text or install Noto Sans CJK."
    : "Check that Hangul and the Chinese or Japanese characters are visible.";
  return { code: "FONT_FALLBACK", ...(layout && { layout: layout.key }), field, reason, hint };
}

export async function createPortraitLayer({ labels, layout, cjkFont, theme, file, durationSec }) {
  const sharp = await loadSharp();
  const pick = createTitleFontPicker(cjkFont);
  const overlays = [], warnings = [];
  const { width, height } = layout;
  for (const label of labels) {
    const { field, size, box = 0, alpha = 0 } = label;
    if (!label.text.trim()) continue;
    const selected = pick(label.text);
    if (selected.fallback) warnings.push(fontWarning(layout, field, selected.fallback));
    const rendered = await fitLabel(sharp, { ...label, ...selected }, width - 2 * (40 + box));
    if (rendered.size < size) warnings.push({
      code: "PORTRAIT_TEXT_RESIZED", layout: layout.key, field, requestedSize: size, size: rendered.size,
      hint: "Shorten the text if the reduced size is hard to read.",
    });
    const left = Math.floor((width - rendered.width) / 2);
    const top = Math.round(label.y);
    if (top < box || top + rendered.height + box > height) {
      throw commandError("PORTRAIT_TEXT_OUT_OF_BOUNDS", field + " extends outside the portrait frame.", {
        hint: "Check the vertical position, line breaks and font size.",
      });
    }
    if (box) overlays.push({
      input: { create: { width: rendered.width + 2 * box, height: rendered.height + 2 * box,
        channels: 4, background: { ...hexToRgb(theme.accent), alpha } } },
      left: left - box, top: top - box,
    });
    overlays.push({ input: rendered.data, left, top });
  }
  if (!overlays.length) return { layers: [], warnings };
  await sharp({ create: { width, height, channels: 4, background: "transparent" } })
    .composite(overlays).png().toFile(file);
  return { layers: [{ file, start: 0, end: durationSec, x: 0, y: 0 }], warnings };
}

export function captionStartMs(event) {
  const end = event.tEnd ?? event.t;
  // Follow the pointer into the next control, but skip long actionability waits.
  if (["click", "dblclick", "select", "hover"].includes(event.action)) {
    // Keep at least half of a short custom hold after the interaction.
    const leadMs = Math.min(600, (event.captionDuration ?? 2.8) * 500);
    return Math.max(event.t, end - leadMs);
  }
  return end;
}

// Plan only visible holds. Both layouts and the report use the same font
// decision, including when simultaneous captions replace each other.
export function planCaptions(events, durationSec, cjkFont) {
  const pick = createTitleFontPicker(cjkFont);
  const captions = events.map((event) => ({
    text: String(event.caption || ""), start: captionStartMs(event) / 1000, duration: event.captionDuration ?? 2.8,
  }))
    .filter(({ text, start }) => text.trim() && Number.isFinite(start) && start >= 0 && start < durationSec)
    .sort((a, b) => a.start - b.start);
  const specs = [];
  const warnings = new Map();
  for (let i = 0; i < captions.length; i++) {
    const { text, start, duration } = captions[i];
    const end = Math.min(captions[i + 1]?.start ?? durationSec, start + duration, durationSec);
    if (end <= start) continue;
    const selected = pick(text);
    specs.push({ index: i, text: selected.text, family: selected.family, start, end });
    const reason = selected.fallback;
    if (reason && !warnings.has(reason)) {
      warnings.set(reason, { ...fontWarning(null, "caption", reason), timeMs: Math.round(start * 1000) });
    }
  }
  return { specs, warnings: [...warnings.values()] };
}

export async function createCaptionLayers({
  events, durationSec, font, cjkFont, layout, assetsDir, theme, specs,
}) {
  if (!font) return [];
  const sharp = await loadSharp();
  const fg = theme?.caption?.fg || "white";
  const bg = theme?.caption?.bg || { r: 11, g: 15, b: 25, alpha: 0.74 };
  const { y, size, box, width, height } = layout.caption;
  specs ??= planCaptions(events, durationSec, cjkFont).specs;
  return Promise.all(specs.map(async ({ index, text, family, start, end }) => {
    const options = {
      text: `<span foreground="${fg}">${escapeMarkup(text)}</span>`,
      font: `${family} ${size}`,
      width: width - box * 4, align: "centre", rgba: true, wrap: "word-char",
    };
    let rendered = await sharp({ text: { ...options, dpi: 72 } }).png().toBuffer({ resolveWithObject: true });
    if (rendered.info.height > height - box * 2) {
      rendered = await sharp({ text: { ...options, height: height - box * 2 } }).png().toBuffer({ resolveWithObject: true });
      if (rendered.info.textAutofitDpi < 48) {
        throw new Error(`Caption at ${start.toFixed(2)}s is too long for ${layout.key}; shorten it or split it across steps`);
      }
    }
    const file = path.join(assetsDir, `caption-${layout.key}-${index}.png`);
    return writeTextLayer(sharp, rendered, { box, background: bg, light: theme?.light, file, width: layout.width, y, start, end });
  }));
}

// End card for the last seconds of a portrait video: a solid panel in the
// brand background with up to four centred lines, the first one larger.
export async function createOutroLayer({ outro, layout, cjkFont, theme, file, durationSec, lastMove }) {
  const lines = Array.isArray(outro?.lines) ? outro.lines.slice(0, 4).map(String) : [];
  if (!lines.some((line) => line.trim())) return { layers: [], warnings: [] };
  const sharp = await loadSharp();
  const pick = createTitleFontPicker(cjkFont);
  const warnings = [];
  const { width, height } = layout;
  const c = theme.chrome;
  const rendered = [];
  for (const [i, text] of lines.entries()) {
    if (!text.trim()) continue;
    const field = `vertical.outro.lines[${i}]`;
    const selected = pick(text);
    if (selected.fallback) warnings.push(fontWarning(layout, field, selected.fallback));
    const size = i === 0 ? 96 : 64;
    const color = i === 0 ? c.text : theme.light ? theme.accent : c.text;
    const label = await fitLabel(sharp, { field, ...selected, color, size, minSize: i === 0 ? 48 : 36 }, width - 80);
    if (label.size < size) warnings.push({
      code: "PORTRAIT_TEXT_RESIZED", layout: layout.key, field, requestedSize: size, size: label.size,
      hint: "Shorten the text if the reduced size is hard to read.",
    });
    rendered.push(label);
  }
  const gap = 34;
  const total = rendered.reduce((sum, r) => sum + r.height, 0) + gap * (rendered.length - 1);
  let top = Math.round((height - total) / 2);
  const overlays = rendered.map((r) => {
    const overlay = { input: r.data, left: Math.floor((width - r.width) / 2), top };
    top += r.height + gap;
    return overlay;
  });
  await sharp({ create: { width, height, channels: 4, background: { ...hexToRgb(theme.background), alpha: 1 } } })
    .composite(overlays).png().toFile(file);
  const requestedSeconds = outro.seconds ?? 2.5;
  // Keep the last focus visible for half a second after the pan. Respect
  // the minimum card length unless the clip itself is shorter than a second.
  const limit = Math.min(requestedSeconds, durationSec / 2);
  const available = lastMove?.isFocus
    ? Math.round((durationSec - lastMove.start - lastMove.duration - 0.5) * 1000) / 1000
    : Infinity;
  const seconds = Math.min(limit, Math.max(0.5, available));
  if (seconds < requestedSeconds) warnings.push({
    code: "OUTRO_SHORTENED", layout: layout.key, field: "vertical.outro.seconds", requestedSeconds, seconds,
    hint: seconds < limit
      ? "The end card was shortened for the final focus. Extend the recording for a longer card."
      : "The end card is limited to half the clip. Extend the recording for a longer card.",
  });
  if (seconds > available) warnings.push({
    code: "OUTRO_COVERS_FOCUS", layout: layout.key, field: "vertical.outro.seconds",
    timeMs: Math.round(lastMove.start * 1000),
    hint: "The final focus has less than half a second before the end card. Extend the recording or remove the card.",
  });
  return { layers: [{ file, start: durationSec - seconds, end: durationSec, x: 0, y: 0 }], warnings };
}
