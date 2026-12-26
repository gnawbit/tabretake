import { mkdir, rm } from "node:fs/promises";
import path from "node:path";
import { parseCommand, parseSize } from "./lib/options.mjs";
import { encodeGif, optimizeGif } from "./lib/gif.mjs";
import { layoutWarnings, writeReview } from "./lib/review.mjs";
import { loadSharp } from "./lib/optional-dependencies.mjs";
import { checkMediaBinary, ffmpeg, probeVideoMeta } from "./lib/ffmpeg.mjs";
import { findCjkFont, findFont } from "./lib/fonts.mjs";
import { buildCameraFilter } from "./lib/camera.mjs";
import { visualResult } from "./lib/visual-result.mjs";
import { planCaptions, createCaptionLayers, createOutroLayer, createPortraitLayer, placeFullscreenCaptions } from "./lib/captions.mjs";
import { assertConfig, readConfig } from "./lib/config.mjs";
import { commandError, createReporter } from "./lib/report.mjs";
import { preflightOutputConflicts } from "./lib/output-paths.mjs";
import { beginTake, publishTake } from "./lib/take.mjs";
import { hexToRgb, resolveTheme } from "./lib/themes.mjs";

const LAYOUTS = {
  landscape: {
    key: "landscape",
    width: 1920,
    height: 1080,
    maxContentWidth: 1728,
    frame: { type: "browser" },
    caption: { y: 976, size: 41, box: 16, width: 1520, height: 130 },
    title: null,
    watermark: null,
    video: "demo-16x9.mp4",
    gif: "demo.gif",
    poster: "poster.png",
    gifWidth: 960,
    gifFps: 15,
  },
  vertical: {
    key: "vertical",
    width: 1080,
    height: 1920,
    content: { x: 40, y: 620, w: 1000, h: 562 },
    frame: { type: "card", x: 24, y: 604, w: 1032, h: 594 },
    caption: { y: 1420, size: 42, box: 20, width: 960, height: 220 },
    title: { pillY: 180, domainY: 230, size: 30 },
    watermark: { y: 1800, size: 18 },
    video: "demo-9x16.mp4",
    gif: "demo-9x16.gif",
    poster: "poster-9x16.png",
    gifWidth: 540,
    gifFps: 12,
  },
};

function landscapeLayout(videoW, videoH, frameMode, captions) {
  const layout = LAYOUTS.landscape;
  // Size the entire take once. A wrapped caption must never move the video mid-shot.
  const tallest = captions.reduce((max, layer) => Math.max(max, layer.height), 0);
  const captionY = Math.min(layout.caption.y, layout.height - 24 - tallest);
  for (const layer of captions) layer.y = captionY;
  const top = frameMode === "none" ? 40 : frameMode === "phone" ? 64 : 88;
  const gap = frameMode === "phone" && videoW <= videoH ? 48 : 24;
  const available = captionY - gap - top;
  const fit = Math.min(layout.maxContentWidth / videoW, available / videoH);
  const w = Math.max(2, Math.round(videoW * fit / 2) * 2);
  const h = Math.max(2, Math.round(videoH * fit / 2) * 2);
  const x = (layout.width - w) / 2;
  const y = Math.floor(top + (available - h) / 2);
  return {
    ...layout,
    caption: { ...layout.caption, y: captionY },
    content: { x, y, w, h },
    frame: { ...layout.frame, x: x - 16, y: y - 52, w: w + 32, h: h + 52 },
  };
}

function verticalChromeBottom(layout, vertical = {}) {
  if (!layout.title) return 0;
  const hasTitleLines = Array.isArray(vertical.titleLines) && vertical.titleLines.length > 0;
  const lineCount = hasTitleLines ? Math.min(2, vertical.titleLines.length) : 1;
  const titleSize = Number(vertical.titleSize || (hasTitleLines ? 52 : 30));
  const startY = Number(vertical.titleY ?? layout.title.pillY + (hasTitleLines ? 70 : 50));
  let bottom = startY + (lineCount - 1) * (titleSize + 18) + titleSize;
  if (vertical.subtitle) {
    const subtitleSize = Number(vertical.subtitleSize || 26);
    const subtitleY = startY + lineCount * (titleSize + 18) + Number(vertical.subtitleGap ?? 8);
    bottom = subtitleY + subtitleSize;
  }
  return Math.ceil(bottom + 12);
}

export function verticalLayout(videoW, videoH, frameMode = "auto", vertical = {}, browser = false) {
  const layout = LAYOUTS.vertical;
  // An unbranded phone take can use the entire canvas. Fit rather than
  // cover so taller phones retain both edges and wider ones keep their sides.
  if (browser && videoW < videoH && frameMode === "auto" && !Object.keys(vertical).length) {
    const fit = Math.min(layout.width / videoW, layout.height / videoH);
    const w = Math.max(2, Math.round(videoW * fit / 2) * 2);
    const h = Math.max(2, Math.round(videoH * fit / 2) * 2);
    return {
      ...layout, fullscreen: true,
      content: { x: (layout.width - w) / 2, y: (layout.height - h) / 2, w, h },
      caption: { ...layout.caption, y: 1660, size: 52, height: 260 },
      title: null, watermark: null,
    };
  }
  if (vertical.layout === "fullscreen") {
    // The recording fills the whole 9:16 frame (cropped around the camera target when the
    // source is wider), captions sit over its lower part, and no title chrome is drawn.
    return {
      ...layout,
      fullscreen: true,
      content: { x: 0, y: 0, w: layout.width, h: layout.height },
      frame: { ...layout.frame, type: "none", x: 0, y: 0, w: layout.width, h: layout.height },
      caption: { ...layout.caption, y: Number(vertical.captionY ?? 1480), size: 52, height: 260 },
      title: null,
      watermark: null,
    };
  }
  // Fit the source between branding and captions instead of cropping a phone
  // recording into the landscape card. Keep the existing 16:9 card geometry.
  const inset = frameMode === "phone" ? 18 : frameMode === "none" ? 0 : 16;
  const bar = frameMode === "browser" ? 52 : inset;
  const bottom = layout.caption.y - 12 - inset;
  // A custom title can sit below the card. Never push the recording out of
  // the frame to make room for text placed there.
  const minY = vertical.titleY >= bottom ? bar : verticalChromeBottom(layout, vertical) + bar;
  const maxHeight = Math.min(frameMode === "phone" ? 800 : 900, Math.max(200, bottom - minY));
  const centerY = frameMode === "phone" ? 920 : layout.content.y + layout.content.h / 2;
  const fit = Math.min(layout.content.w / videoW, maxHeight / videoH);
  const w = Math.max(2, Math.floor(videoW * fit / 2) * 2);
  const h = Math.max(2, Math.floor(videoH * fit / 2) * 2);
  const x = (layout.width - w) / 2;
  const y = Math.min(bottom - h, Math.max(minY, centerY - h / 2));
  return {
    ...layout,
    content: { x, y, w, h },
    frame: { ...layout.frame, x: x - 16, y: y - bar, w: w + 32, h: h + bar + inset },
  };
}

function mix(hex, target, amount) {
  const a = hexToRgb(hex);
  const b = hexToRgb(target);
  const c = (k) => Math.round(a[k] + (b[k] - a[k]) * amount);
  return `#${[c("r"), c("g"), c("b")]
    .map((v) => v.toString(16).padStart(2, "0"))
    .join("")}`;
}

function escapeXml(s) {
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

export async function checkRenderDependencies() {
  await loadSharp();
  await Promise.all([checkMediaBinary("ffmpeg"), checkMediaBinary("ffprobe")]);
}

async function writeSvgLayer(svg, file) {
  const sharp = await loadSharp();
  await sharp(Buffer.from(svg)).png().toFile(file);
}

async function makeBackground(file, theme, layout) {
  const base = theme.background || "#070A12";
  const accent = theme.accent || "#6C5CE7";
  const light = Boolean(theme.light);
  const glass = theme.preset === "glass";
  const shade = glass ? "#999999" : "#94A3B8";
  const dark = light ? mix(base, shade, glass ? 0.25 : 0.14) : mix(base, "#000000", 0.35);
  const lighter = light ? mix(base, "#FFFFFF", 0.55) : mix(base, "#FFFFFF", 0.08);
  const gridColor = light ? "#000000" : "#ffffff";
  const gridOpacity = glass ? "0" : light ? "0.035" : "0.03";
  const glowOpacity = glass ? "0.06" : light ? "0.14" : "0.3";
  const glowMidOpacity = glass ? "0.02" : light ? "0.04" : "0.07";
  const glow2Opacity = glass ? "0" : light ? "0.08" : "0.14";
  const grid = layout.key === "vertical" ? 40 : 44;

  const svg = `
<svg xmlns="http://www.w3.org/2000/svg" width="${layout.width}" height="${layout.height}">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="${lighter}"/>
      <stop offset="0.55" stop-color="${base}"/>
      <stop offset="1" stop-color="${dark}"/>
    </linearGradient>
    <radialGradient id="glow" cx="50%" cy="0%" r="75%">
      <stop offset="0" stop-color="${accent}" stop-opacity="${glowOpacity}"/>
      <stop offset="0.55" stop-color="${accent}" stop-opacity="${glowMidOpacity}"/>
      <stop offset="1" stop-color="${accent}" stop-opacity="0"/>
    </radialGradient>
    <radialGradient id="glow2" cx="50%" cy="100%" r="60%">
      <stop offset="0" stop-color="${accent}" stop-opacity="${glow2Opacity}"/>
      <stop offset="1" stop-color="${accent}" stop-opacity="0"/>
    </radialGradient>
    <pattern id="grid" width="${grid}" height="${grid}" patternUnits="userSpaceOnUse">
      <path d="M${grid} 0H0V${grid}" fill="none" stroke="${gridColor}" stroke-opacity="${gridOpacity}" stroke-width="1"/>
    </pattern>
  </defs>
  <rect width="100%" height="100%" fill="url(#bg)"/>
  <rect width="100%" height="100%" fill="url(#glow)"/>
  <rect width="100%" height="100%" fill="url(#glow2)"/>
  <rect width="100%" height="100%" fill="url(#grid)"/>
</svg>`;

  await writeSvgLayer(svg, file);
}

// A frameless landscape still needs the background at the four rounded corners.
async function makeWindowEdge(file, bgPath, layout, theme) {
  const sharp = await loadSharp();
  const { x, y, w, h } = layout.content;
  const rect = attrs => Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${layout.width}" height="${layout.height}">
    <rect x="${x}" y="${y}" width="${w}" height="${h}" rx="28" ${attrs}/>
  </svg>`);
  const shadow = await sharp(rect(`fill="black" fill-opacity="${theme.light ? 0.16 : 0.48}" transform="translate(0 14)"`))
    .blur(24).png().toBuffer();
  await sharp(bgPath).ensureAlpha().composite([
    { input: shadow },
    { input: rect('fill="white"'), blend: "dest-out" },
    { input: rect(`fill="none" stroke="${theme.light ? "black" : "white"}" stroke-opacity="${theme.light ? 0.12 : 0.21}" stroke-width="2"`) },
  ]).png().toFile(file);
}

async function makeBrowserFrame(file, hostname, layout, theme) {
  const url = escapeXml(hostname || "your-app.com");
  const { x, y, w, h } = layout.frame;
  const { x: cx, y: cy, w: cw, h: ch } = layout.content;
  const bar = cy - y;
  const f = theme.frame;
  const [closeColor, minimizeColor, maximizeColor] = theme.preset === "glass"
    ? ["#8E8E8E", "#AAAAAA", "#C4C4C4"]
    : ["#FF5F57", "#FEBC2E", "#28C840"];
  const r = 8;
  const addressWidth = Math.max(0, Math.min(560, w - 128));
  const address = addressWidth >= 120 ? `
  <clipPath id="address-clip"><rect x="${x + 114}" y="${y + 13}" width="${addressWidth - 20}" height="26"/></clipPath>
  <rect x="${x + 104}" y="${y + 13}" width="${addressWidth}" height="26" rx="13" fill="${f.addressBg}" stroke="${f.addressBorder}"/>
  <text clip-path="url(#address-clip)" x="${x + 122}" y="${y + 30}" font-family="Arial, Segoe UI, sans-serif" font-size="12.5" fill="${f.addressText}">${url}</text>` : "";

  const svg = `
<svg xmlns="http://www.w3.org/2000/svg" width="${layout.width}" height="${layout.height}">
  <defs>
    <filter id="shadow" x="-20%" y="-20%" width="140%" height="140%">
      <feDropShadow dx="0" dy="22" stdDeviation="28" flood-color="#000000" flood-opacity="${f.shadowAlpha}"/>
    </filter>
    <mask id="content-cutout">
      <rect width="${layout.width}" height="${layout.height}" fill="white"/>
      <path d="M${cx} ${cy}H${cx + cw}V${cy + ch - r}a${r} ${r} 0 0 1 -${r} ${r}H${cx + r}a${r} ${r} 0 0 1 -${r} -${r}Z" fill="black"/>
    </mask>
  </defs>
  <g mask="url(#content-cutout)">
  <rect x="${x}" y="${y}" width="${w}" height="${h}" rx="18" fill="${f.bar}" filter="url(#shadow)" opacity="${theme.light ? 0.85 : 0.25}"/>
  <rect x="${x}" y="${y}" width="${w}" height="${h}" rx="18" fill="${f.bar}"/>
  <path d="M${x} ${y + 18}a18 18 0 0 1 18-18h${w - 36}a18 18 0 0 1 18 18v${bar - 18}H${x}z" fill="${f.bar}"/>
  <rect x="${x}" y="${y}" width="${w}" height="${h}" rx="18" fill="none" stroke="${f.border}" stroke-width="1.5"/>
  <path d="M${x} ${y + bar}H${x + w}" stroke="${f.divider}" stroke-width="1"/>
  <circle cx="${x + 32}" cy="${y + bar / 2}" r="5.5" fill="${closeColor}"/>
  <circle cx="${x + 54}" cy="${y + bar / 2}" r="5.5" fill="${minimizeColor}"/>
  <circle cx="${x + 76}" cy="${y + bar / 2}" r="5.5" fill="${maximizeColor}"/>
  ${address}
  <rect x="${x + 1}" y="${y + 1}" width="${w - 2}" height="${h - 2}" rx="17" fill="none" stroke="#ffffff" stroke-opacity="${f.edgeOpacity}"/>
  </g>
</svg>`;

  await writeSvgLayer(svg, file);
}

async function makeCardFrame(file, layout, theme) {
  const { x, y, w, h } = layout.frame;
  const { x: cx, y: cy, w: cw, h: ch } = layout.content;
  const f = theme.frame;

  const svg = `
<svg xmlns="http://www.w3.org/2000/svg" width="${layout.width}" height="${layout.height}">
  <defs>
    <filter id="shadow" x="-30%" y="-30%" width="160%" height="160%">
      <feDropShadow dx="0" dy="26" stdDeviation="34" flood-color="#000000" flood-opacity="${f.shadowAlpha}"/>
    </filter>
    <linearGradient id="edge" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="#ffffff" stop-opacity="${theme.light ? 0.8 : 0.16}"/>
      <stop offset="1" stop-color="#ffffff" stop-opacity="0.02"/>
    </linearGradient>
    <mask id="content-cutout">
      <rect width="${layout.width}" height="${layout.height}" fill="white"/>
      <rect x="${cx}" y="${cy}" width="${cw}" height="${ch}" rx="12" fill="black"/>
    </mask>
  </defs>
  <g mask="url(#content-cutout)">
  <rect x="${x}" y="${y}" width="${w}" height="${h}" rx="22" fill="${f.bar}" filter="url(#shadow)" opacity="${theme.light ? 0.75 : 0.3}"/>
  <rect x="${x}" y="${y}" width="${w}" height="${h}" rx="22" fill="${f.bar}"/>
  <rect x="${x}" y="${y}" width="${w}" height="${h}" rx="22" fill="none" stroke="${f.border}" stroke-width="1.5"/>
  <rect x="${x + 1.5}" y="${y + 1.5}" width="${w - 3}" height="${h - 3}" rx="20.5" fill="none" stroke="url(#edge)" stroke-width="1"/>
  <path d="M${x + 24} ${y + 1.5}H${x + w - 24}" stroke="#ffffff" stroke-opacity="0.10" stroke-width="1"/>
  </g>
</svg>`;

  await writeSvgLayer(svg, file);
}

async function makePhoneFrame(file, layout, theme, vertical = {}) {
  const { x: cx, y: cy, w: cw, h: ch } = layout.content;
  const f = theme.frame;
  const padX = 16;
  const minTop = layout.title ? verticalChromeBottom(layout, vertical) : 16;
  const padTop = Math.min(34, Math.max(0, cy - minTop));
  const maxBottom = layout.caption ? Math.max(16, layout.caption.y - 12 - (cy + ch)) : 34;
  const padBottom = Math.min(34, maxBottom);
  const x = cx - padX;
  const y = cy - padTop;
  const w = cw + padX * 2;
  const h = ch + padTop + padBottom;
  const speakerW = Math.min(72, Math.max(36, Math.round(cw * 0.14)));
  const topDetails = padTop >= 12 ? `
    <rect x="${cx + (cw - speakerW) / 2}" y="${y + padTop / 2 - 2.5}" width="${speakerW}" height="5" rx="2.5" fill="${f.addressBorder}"/>
    <circle cx="${cx + cw / 2 + speakerW / 2 + 12}" cy="${y + padTop / 2}" r="3" fill="${f.addressBorder}"/>` : "";

  const svg = `
<svg xmlns="http://www.w3.org/2000/svg" width="${layout.width}" height="${layout.height}">
  <defs>
    <filter id="shadow" x="-30%" y="-30%" width="160%" height="160%">
      <feDropShadow dx="0" dy="28" stdDeviation="36" flood-color="#000000" flood-opacity="${f.shadowAlpha}"/>
    </filter>
    <mask id="content-cutout">
      <rect width="${layout.width}" height="${layout.height}" fill="white"/>
      <rect x="${cx}" y="${cy}" width="${cw}" height="${ch}" rx="20" fill="black"/>
    </mask>
  </defs>
  <g mask="url(#content-cutout)">
    <rect x="${x}" y="${y}" width="${w}" height="${h}" rx="38" fill="${f.bar}" filter="url(#shadow)" opacity="${theme.light ? 0.85 : 0.4}"/>
    <rect x="${x}" y="${y}" width="${w}" height="${h}" rx="38" fill="${f.bar}"/>
    <rect x="${x}" y="${y}" width="${w}" height="${h}" rx="38" fill="none" stroke="${f.border}" stroke-width="2"/>
    <rect x="${cx - 1}" y="${cy - 1}" width="${cw + 2}" height="${ch + 2}" rx="20" fill="none" stroke="${f.divider}" stroke-width="1"/>${topDetails}
  </g>
</svg>`;

  await writeSvgLayer(svg, file);
}

async function buildVerticalChrome({ font, cjkFont, hostname, layout, vertical, theme, assetsDir, durationSec }) {
  if (!font || !layout.title) return { layers: [], warnings: [] };
  const c = theme.chrome;
  const labels = [{
    field: "vertical.badge", text: vertical.badge || "PRODUCT DEMO", size: 20, minSize: 18,
    color: c.text, y: layout.title.pillY, box: 12, alpha: c.badgeBoxAlpha,
  }];
  const custom = Array.isArray(vertical.titleLines) && vertical.titleLines.length > 0;
  const lines = custom ? vertical.titleLines.slice(0, 2) : [hostname || "your-app.com"];
  const size = Number(vertical.titleSize || (custom ? 52 : 30));
  const startY = Number(vertical.titleY ?? layout.title.pillY + (custom ? 70 : 50));
  lines.forEach((text, i) => labels.push({
    field: custom ? `vertical.titleLines[${i}]` : "displayUrl", text, size, minSize: 28,
    color: c.text, y: startY + i * (size + 18),
  }));
  if (vertical.subtitle) labels.push({
    field: "vertical.subtitle", text: vertical.subtitle, size: Number(vertical.subtitleSize || 26),
    minSize: 20, color: c.muted, y: startY + lines.length * (size + 18) + Number(vertical.subtitleGap ?? 8),
  });
  if (vertical.cta) labels.push({
    field: "vertical.cta", text: vertical.cta, size: Number(vertical.ctaSize || 28),
    minSize: 20, color: c.ctaText, y: Number(vertical.ctaY ?? 1740), box: 18, alpha: 0.92,
  });
  if (vertical.watermark !== false && layout.watermark) labels.push({
    field: "vertical.watermark", text: "TabRetake", size: layout.watermark.size,
    minSize: layout.watermark.size, color: c.watermark, y: layout.watermark.y,
  });
  return createPortraitLayer({ labels, layout, cjkFont, theme,
    file: path.join(assetsDir, "portrait-text.png"), durationSec });
}

async function resultShade(file, { w, h, x, y }, { bands, start }, end) {
  // Soften the boundaries and keep the original pixels of every changed band.
  const stops = [[0, 0.28]];
  for (const { top, bottom } of bands) {
    stops.push([Math.max(0, top - 0.03), 0.28], [top, 0], [bottom, 0], [Math.min(1, bottom + 0.03), 0.28]);
  }
  await writeSvgLayer(`<svg width="${w}" height="${h}" xmlns="http://www.w3.org/2000/svg">
    <linearGradient id="shade" x1="0" x2="0" y1="0" y2="1">
      ${stops.map(([offset, alpha]) => `<stop offset="${offset}" stop-color="#101828" stop-opacity="${alpha}"/>`).join("")}
    </linearGradient><rect width="100%" height="100%" fill="url(#shade)"/></svg>`, file);
  return { file, x, y, start, end, fadeIn: true };
}

async function renderLayout({
  layout,
  record,
  theme,
  videoPath,
  outDir,
  videoW,
  videoH,
  durationSec,
  videoOffset,
  zoom,
  focusZoom,
  zoomDuration,
  font,
  cjkFont,
  captionSpecs,
  hostname,
  noGif,
  readme,
  limit,
  explicitZoom,
  visualFocus,
  posterAt,
}) {
  const logs = [];
  const logLine = (msg) => logs.push(msg);

  const artifacts = [];
  const assetsDir = path.join(outDir, "assets");
  await mkdir(assetsDir, { recursive: true });

  const bgPath = path.join(assetsDir, `background-${layout.key}.png`);
  const framePath = path.join(assetsDir, `frame-${layout.key}.png`);
  const frameMode = record.config?.brand?.frame || "auto";
  const captions = await createCaptionLayers({
    specs: captionSpecs, font, layout, assetsDir,
    theme: layout.fullscreen && !theme.light
      ? { ...theme, caption: { ...theme.caption, bg: { ...theme.caption.bg, alpha: 0.76 } } }
      : theme,
  });
  if (layout.key === "landscape") layout = landscapeLayout(videoW, videoH, frameMode, captions);
  const camera = buildCameraFilter({
    readme, explicitZoom, portrait: layout.key === "vertical",
    events: record.events || [],
    durationSec,
    videoW,
    videoH,
    scale: Number(record.scale || 1),
    zoom,
    focusZoom,
    transition: zoomDuration,
    videoOffset,
    contentW: layout.content.w,
    contentH: layout.content.h,
  });

  let captionWarnings = [];
  if (layout.fullscreen) {
    const { x, y, h } = layout.content;
    const captionCamera = {
      project(event, time) {
        const box = camera.project(event, time);
        return { ...box, x: box.x + x, y: box.y + y };
      },
    };
    const result = visualFocus && {
      start: visualFocus.start,
      bands: visualFocus.bands.map(b => ({ top: y + h * b.top, bottom: y + h * b.bottom })),
    };
    captionWarnings = placeFullscreenCaptions(captions, record.events || [], captionCamera,
      record.config?.vertical?.captionY != null, layout.height, result);
  }
  const hasFrame = layout.key === "landscape" || (frameMode !== "none" && !layout.fullscreen);
  const background = makeBackground(bgPath, theme, layout);
  async function drawFrame() {
    if (!hasFrame) return;
    if (frameMode === "none") {
      await background;
      return makeWindowEdge(framePath, bgPath, layout, theme);
    }
    if (frameMode === "phone" && (layout.key === "vertical" || videoW <= videoH)) {
      return makePhoneFrame(framePath, layout, theme, record.config?.vertical || {});
    }
    if (frameMode === "browser" || (frameMode === "auto" && layout.frame.type === "browser")) {
      return makeBrowserFrame(framePath, hostname, layout, theme);
    }
    return makeCardFrame(framePath, layout, theme);
  }
  const [, , chrome, outro] = await Promise.all([
    background,
    drawFrame(),
    buildVerticalChrome({
      font, cjkFont, hostname, layout, vertical: record.config?.vertical || {}, theme, assetsDir, durationSec,
    }),
    layout.key === "vertical" && font
      ? createOutroLayer({
        outro: record.config?.vertical?.outro, layout, cjkFont, theme,
        file: path.join(assetsDir, "outro.png"), durationSec, lastMove: camera.moves.at(-1),
      })
      : { layers: [], warnings: [] },
  ]);
  const layers = [...captions, ...chrome.layers, ...outro.layers];
  if (visualFocus) {
    layers.unshift(await resultShade(path.join(assetsDir, `result-${layout.key}.png`),
      layout.content, visualFocus, durationSec));
  }
  const graph = [
    `[0:v]scale=${layout.width}:${layout.height}[bg]`,
    `[1:v]${camera.filter}[base]`,
    `[bg][base]overlay=${layout.content.x}:${layout.content.y}:format=auto[${hasFrame ? "comp" : "out"}]`,
  ];
  if (hasFrame) graph.push(`[comp][2:v]overlay=0:0[out]`);
  const layerInputOffset = hasFrame ? 3 : 2;
  // With only portrait text over an unframed recording, forcing 4:2:0 here
  // also rounds the upstream recording's odd x/y coordinates down.
  const layerFormat = !hasFrame && captions.length === 0 ? "format=auto:" : "";
  let lastLayer = "out";
  layers.forEach((layer, i) => {
    let input = `[${i + layerInputOffset}:v]`;
    if (layer.fadeIn) {
      // Fade only the short overlay. The last alpha frame holds until the end.
      graph.push(`${input}loop=loop=6:size=1:start=0,fade=in:n=6:alpha=1,setpts=PTS+${layer.start}/TB[shade]`);
      input = "[shade]";
    }
    graph.push(`[${lastLayer}]${input}overlay=${layer.x}:${layer.y}:` +
      `${layerFormat}enable='gte(t,${layer.start})*lt(t,${layer.end})'[caption${i}]`);
    lastLayer = `caption${i}`;
  });
  graph.push(`[${lastLayer}]null[v]`);

  const outputPath = path.join(outDir, layout.video);
  await ffmpeg([
    "-loop", "1", "-framerate", "30", "-i", bgPath,
    "-i", videoPath,
    ...(hasFrame ? ["-i", framePath] : []),
    ...layers.flatMap((layer) => ["-i", layer.file]),
    "-filter_complex", graph.join(";"),
    "-map", "[v]",
    "-an",
    "-r", "30",
    "-c:v", "libx264",
    "-preset", "medium",
    "-crf", "18",
    "-pix_fmt", "yuv420p",
    "-movflags", "+faststart",
    "-t", durationSec.toFixed(3),
    outputPath,
  ]);

  logLine(`Video: ${outputPath}`);
  artifacts.push({ kind: "video", path: outputPath, layout: layout.key, width: layout.width, height: layout.height });

  let gif;
  if (!noGif) {
    const gifPath = path.join(outDir, layout.gif);
    if (readme && layout.key === "landscape") {
      gif = await optimizeGif(outputPath, gifPath, videoW, limit);
      logLine(`README GIF: ${gif.gifBytes} bytes, ${gif.width}px, ${gif.fps} fps, ${gif.colors} colors`);
    } else {
      await encodeGif(outputPath, gifPath, { width: layout.gifWidth, fps: layout.gifFps, colors: 128 });
    }
    logLine(`GIF:   ${gifPath}`);
    artifacts.push({ kind: "gif", path: gifPath, layout: layout.key });
  }

  const posterPath = path.join(outDir, layout.poster);
  await ffmpeg([
    "-ss", posterAt.toFixed(6),
    "-i", outputPath,
    "-frames:v", "1",
    "-q:v", "2",
    posterPath,
  ]);
  logLine(`Poster: ${posterPath} (${posterAt.toFixed(2)}s)`);
  artifacts.push({ kind: "poster", path: posterPath, layout: layout.key });

  return { layout: layout.key, outputPath, moves: camera.moves, cropped: camera.cropped,
    ...(outro.layers[0] ? { outroStartMs: Math.round(outro.layers[0].start * 1000) } : {}),
    warnings: [...captionWarnings, ...chrome.warnings, ...outro.warnings], visualFocus, artifacts, logs, gif };
}

async function hasSourceFrameAt(videoPath, videoOffset) {
  const { stdout } = await ffmpeg([
    "-ss", videoOffset.toFixed(6),
    "-i", videoPath,
    "-map", "0:v:0",
    "-an",
    "-frames:v", "1",
    "-f", "framemd5",
    "-",
  ]);
  return stdout.split(/\r?\n/).some((line) => line && !line.startsWith("#"));
}

function marksToEvents(marks, videoW, videoH) {
  return marks
    .map((mark) => {
      const t = Number(mark.t || 0) * 1000;
      const hold = Number(mark.duration ?? 0.6);
      const x = Number(mark.x ?? 0.5);
      const y = Number(mark.y ?? 0.5);

      return {
        t,
        tEnd: t + hold * 1000,
        action: "mark",
        x: x <= 1 ? x * videoW : x,
        y: y <= 1 ? y * videoH : y,
        caption: mark.caption || "",
        captionDuration: mark.captionDuration,
        zoom: mark.zoom !== false,
        label: mark.label || "",
      };
    })
    .sort((a, b) => a.t - b.t);
}

export async function executeRender(values, {
  reporter = createReporter("render", Boolean(values?.json)), dependenciesChecked = false, takeDir, recordedArtifacts = [],
} = {}) {
  if (!values.config) throw new Error("Missing --config");

  const configPath = path.resolve(values.config);
  const raw = assertConfig(await readConfig(configPath));
  if (!dependenciesChecked) await checkRenderDependencies();
  const videoOverride = values.video ? path.resolve(values.video) : null;
  const isMarkConfig = Array.isArray(raw.marks) && (videoOverride || raw.video);

  let record;
  let outDir;
  let videoPath;
  let videoMeta = null;

  const renderPreflight = (targetOutDir, targetInputs) => preflightOutputConflicts({
    outDir: targetOutDir,
    inputs: targetInputs,
    writesRecord: false,
    writesRender: true,
    vertical: Boolean(values.vertical),
    noGif: Boolean(values["no-gif"]),
    readme: Boolean(values.readme && !values["no-gif"]),
  });

  if (isMarkConfig) {
    videoPath = videoOverride || path.resolve(path.dirname(configPath), raw.video);
    outDir = values.out ? path.resolve(values.out) : path.resolve(raw.out || "demo");
    if (!takeDir) {
      await renderPreflight(outDir, [
        { path: configPath, label: "the config input" },
        { path: videoPath, label: "the source video input" },
      ]);
    }
    videoMeta = await probeVideoMeta(videoPath);

    record = {
      config: raw,
      url: raw.url || raw.displayUrl || "screen-recording",
      viewport: raw.viewport || { width: videoMeta.width, height: videoMeta.height },
      scale: 1,
      video: videoPath,
      videoOffset: 0,
      duration: Number(raw.duration || videoMeta.duration),
      events: marksToEvents(raw.marks, videoMeta.width, videoMeta.height),
    };
  } else {
    record = raw;
    outDir = values.out ? path.resolve(values.out) : path.dirname(configPath);
    let recordDir = path.dirname(configPath);
    let extraRecordInput = null;

    if (!raw.video) {
      outDir = values.out ? path.resolve(values.out) : path.resolve(raw.out || "demo");
      if (!takeDir) {
        await renderPreflight(outDir, [{ path: configPath, label: "the config input" }]);
      }
      const recordPath = path.join(outDir, "record.json");
      record = assertConfig(await readConfig(recordPath), { kind: "record" });
      recordDir = outDir;
      extraRecordInput = { path: recordPath, label: "the recorded timeline input" };
    }

    videoPath = path.isAbsolute(record.video)
      ? record.video
      : path.resolve(recordDir, record.video);

    if (!takeDir) {
      await renderPreflight(outDir, [
        { path: configPath, label: "the config input" },
        ...(extraRecordInput ? [extraRecordInput] : []),
        { path: videoPath, label: "the source video input" },
      ]);
    }
  }

  const hostname =
    record.config?.displayUrl ||
    (() => {
      try {
        return new URL(record.url).hostname;
      } catch {
        return "your-app.com";
      }
    })();

  const { width: videoW, height: videoH, duration: videoDurationSec, hasAudio } =
    videoMeta || (await probeVideoMeta(videoPath));
  if (hasAudio) reporter.warn("This recording contains audio. Exported MP4s are silent.");

  const rawOffset = record.videoOffset ?? 0;
  const videoOffset = typeof rawOffset === "number" ? rawOffset : Number(rawOffset);
  if (!Number.isFinite(videoOffset) || videoOffset < 0 || videoOffset >= videoDurationSec) {
    throw commandError(
      "INVALID_VIDEO_OFFSET",
      `videoOffset (${Number.isFinite(videoOffset) ? videoOffset.toFixed(3) : rawOffset}s) must be at least 0 and less than video duration (${videoDurationSec.toFixed(3)}s).`,
      { hint: "Re-record the story or lower videoOffset in record.json so it falls inside the source video." },
    );
  }
  if (videoOffset > 0 && !(await hasSourceFrameAt(videoPath, videoOffset))) {
    throw commandError(
      "INVALID_VIDEO_OFFSET",
      `videoOffset (${videoOffset.toFixed(3)}s) falls after the last video frame in ${path.basename(videoPath)} (duration ${videoDurationSec.toFixed(3)}s).`,
      { hint: "Re-record the story or lower videoOffset in record.json so at least one source frame remains." },
    );
  }
  const timelineDuration = Number(record.duration || videoDurationSec - videoOffset);
  const durationSec = Math.max(
    0.5,
    Math.min(timelineDuration, videoDurationSec - videoOffset),
  );

  const requestedPoster = values["poster-at"] === undefined
    ? record.config?.posterAt
    : (values["poster-at"].trim() === "" ? NaN : Number(values["poster-at"]));
  if (requestedPoster !== undefined && (
    typeof requestedPoster !== "number" || !Number.isFinite(requestedPoster) ||
    requestedPoster < 0 || requestedPoster >= durationSec
  )) {
    throw new Error(`posterAt / --poster-at must be a number from 0 up to (but not including) ${durationSec.toFixed(3)} seconds`);
  }
  // Select an existing 30 fps output frame, including for very short clips.
  const posterAt = Math.floor((requestedPoster ?? (
    durationSec - Math.min(0.5, durationSec / 10)
  )) * 30) / 30;

  const zoom = Number(values.zoom ?? 1.28);
  if (!Number.isFinite(zoom) || zoom < 1 || zoom > 10) {
    throw new Error("--zoom must be a number between 1 and 10");
  }
  const verticalZoom = values["vertical-zoom"] === undefined
    ? (record.config?.vertical?.zoom ?? zoom)
    : Number(values["vertical-zoom"]);
  if (!Number.isFinite(verticalZoom) || verticalZoom < 1 || verticalZoom > 10) {
    throw new Error("vertical.zoom / --vertical-zoom must be a number between 1 and 10");
  }
  const useDefaultPortraitFocus = videoW > videoH && values.zoom === undefined &&
    values["vertical-zoom"] === undefined && record.config?.vertical?.zoom === undefined;
  const zoomDuration = values["zoom-duration"] === undefined
    ? record.config?.zoomDuration
    : (values["zoom-duration"].trim() === "" ? NaN : Number(values["zoom-duration"]));
  if (zoomDuration !== undefined && (!Number.isFinite(zoomDuration) || zoomDuration < 0)) {
    throw new Error("zoomDuration / --zoom-duration must be a non-negative number of seconds");
  }
  const font = values["no-captions"] ? null : findFont();
  const cjkFont = values["no-captions"] ? null : findCjkFont();
  const captions = planCaptions(values["no-captions"] ? [] : record.events || [], durationSec, cjkFont);

  const theme = resolveTheme(record.config?.brand, values.preset);
  const frameMode = record.config?.brand?.frame || "auto";

  const layouts = [LAYOUTS.landscape];
  if (values.vertical) layouts.push(verticalLayout(videoW, videoH, frameMode, record.config?.vertical || {},
    !isMarkConfig && Array.isArray(record.config?.steps)));
  const visualFocus = videoW < videoH && values.zoom === undefined
    ? await visualResult(record, videoPath, videoOffset, durationSec)
    : undefined;

  const stage = takeDir || await beginTake(outDir);
  const settled = await Promise.allSettled(layouts.map((layout) => renderLayout({
    layout,
    record,
    visualFocus: layout.key === "landscape" || (values["vertical-zoom"] === undefined &&
      !Object.keys(record.config?.vertical || {}).length) ? visualFocus : undefined,
    theme,
    videoPath,
    outDir: stage,
    videoW,
    videoH,
    durationSec,
    videoOffset,
    zoom: layout.key === "vertical" ? verticalZoom : zoom,
    focusZoom: layout.key === "vertical" && useDefaultPortraitFocus ? 1.8 : undefined,
    zoomDuration,
    font,
    cjkFont,
    captionSpecs: captions.specs,
    hostname,
    noGif: values["no-gif"],
    readme: values.readme,
    explicitZoom: values.zoom !== undefined || (layout.key === "vertical" && !useDefaultPortraitFocus &&
      (values["vertical-zoom"] !== undefined || record.config?.vertical?.zoom !== undefined)),
    limit: values["max-size"] === undefined ? undefined : parseSize(values["max-size"]),
    posterAt,
  })));
  const failed = settled.find(result => result.status === "rejected");
  if (failed) {
    if (!takeDir) await rm(stage, { recursive: true, force: true }).catch(() => {});
    throw failed.reason;
  }
  const results = settled.map(result => result.value);
  const readme = results[0].gif;
  if (!values["no-captions"] && !font && values.vertical) {
    results[1].warnings.push({ code: "PORTRAIT_TEXT_UNAVAILABLE", layout: "vertical", field: "vertical",
      hint: "Portrait text was skipped. Install a system font and run tabretake doctor." });
  }
  const captionWarnings = font ? captions.warnings : [];
  const captionsUnavailable = (!font && captions.specs.length > 0) ||
    captionWarnings.some(w => w.reason === "missing-korean-font" || w.reason === "missing-cjk-font");
  let review, artifacts;
  try {
    if (readme) {
      review = await writeReview({ stage, record, duration: durationSec, results, captionsUnavailable, captionWarnings });
    }
    artifacts = await publishTake(stage, outDir, [
      ...recordedArtifacts, ...results.flatMap(result => result.artifacts), ...(review?.artifacts || []),
    ]);
  } catch (error) {
    if (!takeDir && !error?.preserveStage) {
      await rm(stage, { recursive: true, force: true }).catch(() => {});
    }
    throw error;
  }
  const warnings = review?.warnings ?? layoutWarnings(results, captionWarnings);
  if (!review && captionsUnavailable) warnings.push({ code: "CAPTIONS_UNAVAILABLE" });
  for (const warning of warnings) {
    if (warning.code === "CAPTIONS_UNAVAILABLE") reporter.warn("CAPTIONS_UNAVAILABLE: Check caption fonts with tabretake doctor.");
    else if (warning.code === "CAPTION_TARGET_OVERLAP") {
      reporter.warn(`CAPTION_TARGET_OVERLAP (vertical, ${warning.timeMs} ms): Check vertical.captionY or use the portrait card.`);
    } else if (warning.code === "FOCUS_TARGET_CROPPED") {
      reporter.warn(`${warning.code} (${warning.layout}, ${warning.timeMs} ms): Reduce zoom or match the recording aspect ratio to the output.`);
    } else if (warning.code === "RESULT_HOLD_TOO_SHORT") {
      const ref = [warning.layout, warning.stepId || `${warning.observedAtMs} ms`].filter(Boolean).join(", ");
      reporter.warn(`${warning.code} (${ref}): ${warning.hint}`);
    } else if (warning.field === "caption") reporter.warn(`${warning.code} (caption, ${warning.timeMs} ms): ${warning.hint}`);
    else if (warning.field) reporter.warn(`${warning.code} (${warning.field}): ${warning.hint}`);
    else reporter.warn("README review: " + warning.code);
  }
  if (review) {
    reporter.log(`Review: ${path.join(outDir, "report.json")} (open review.png before publishing)`);
  }
  for (const result of results) result.logs.forEach(line => reporter.log(line.replaceAll(stage, outDir)));
  const last = results.at(-1) || null;

  reporter.log(
    `\nDone. ${last?.moves.length || 0} camera move(s), ${durationSec.toFixed(1)}s` +
      (values.vertical ? ", 16:9 + 9:16" : "") +
      ".\n",
  );
  return {
    summary: { duration: durationSec, posterAt, artifacts,
      ...(readme && { readme, reviews: review.reviews, ...(review.results && { results: review.results }) }),
      ...((readme || warnings.length) && { warnings }) },
    outputPath: path.join(outDir, path.basename(last.outputPath)),
  };
}

export async function render(argv) {
  const { values } = parseCommand("render", argv);
  const reporter = createReporter("render", values.json);
  const result = await executeRender(values, { reporter });
  await reporter.success(result.summary);
  return result.outputPath;
}
