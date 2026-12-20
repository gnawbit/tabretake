const clamp = (value, min, max) => Math.min(Math.max(value, min), max);
const ease = (progress) => (1 - Math.cos(Math.PI * clamp(progress, 0, 1))) / 2;
const number = (value) => Number(value.toFixed(8)).toString();

export function planCamera({
  events, durationSec, videoW, videoH, contentW, contentH,
  scale = 1, zoom = 1.28, focusZoom, transition = 0.35, readme = false, explicitZoom = false, portrait = false,
}) {
  if (transition > 0) transition = Math.max(transition, 1 / 30);
  // Work at twice the output size so integer crop positions move in half pixels.
  const width = contentW * 2;
  const height = contentH * 2;
  const fit = Math.min(width / videoW, height / videoH);
  const sourceW = Math.max(1, Math.round(videoW * fit));
  const sourceH = Math.max(1, Math.round(videoH * fit));
  const left = Math.floor((width - sourceW) / 2);
  const top = Math.floor((height - sourceH) / 2);
  const baseZoom = Math.max(width / sourceW, height / sourceH);
  if (baseZoom * Math.max(zoom, focusZoom ?? zoom) > 10) {
    throw new Error("Zoom is too large for this video aspect ratio; reduce --zoom");
  }

  const overview = { z: baseZoom, x: left + sourceW / 2, y: top + sourceH / 2 };
  const cssToX = scale * sourceW / videoW;
  const cssToY = scale * sourceH / videoH;
  // A portrait recording or a page already shown at full CSS width needs
  // context more than another push-in on each control.
  const keepContext = portrait && !explicitZoom && (videoW < videoH || videoW / scale <= contentW);
  const moves = [];
  const cropped = [];
  let lastOrdinary;
  const actions = events.filter((event) => (
    Number.isFinite(event.t) && event.t >= 0 && event.t < durationSec * 1000 &&
    (event.zoom === false || (Number.isFinite(event.x) && Number.isFinite(event.y)))
  )).sort((a, b) => a.t - b.t);
  for (const [index, event] of actions.entries()) {
    let start = event.t / 1000;
    const previous = moves.at(-1);
    const ordinary = event.zoom !== false && !["focus", "mark"].includes(event.action);
    const rapid = ordinary && event.t - lastOrdinary < 600;
    lastOrdinary = ordinary ? event.t : undefined;
    const inShot = fraction => previous &&
      Math.abs(left + event.x * cssToX - previous.to.x) <= width * fraction / previous.to.z &&
      Math.abs(top + event.y * cssToY - previous.to.y) <= height * fraction / previous.to.z;
    if (readme && rapid && inShot(0.4)) continue;
    // Keep an open menu still until the option is selected. Only defer an
    // overview move if the target is already in shot and the return has time.
    const prior = actions[index - 1];
    if (readme && transition > 0 && event.zoom === false && event.tEnd > event.t &&
        ["click", "select"].includes(event.action) && prior?.action === "click" && prior.zoom !== false &&
        event.t - (prior.tEnd ?? prior.t) <= 1000 && previous.to.z > baseZoom && inShot(0.48) &&
        event.tEnd + transition * 1000 <= (actions[index + 1]?.t ?? durationSec * 1000)) {
      start = event.tEnd / 1000;
    }
    const from = previous ? Object.fromEntries(["z", "x", "y"].map((key) => [
      key, previous.from[key] + (previous.to[key] - previous.from[key]) *
        (transition === 0 ? 1 : ease((start - previous.start) / transition)),
    ])) : overview;
    const isFocus = event.action === "focus";
    const target = isFocus ? event.focusBounds : undefined;
    const bounds = explicitZoom ? undefined : target;
    const requested = baseZoom * (isFocus ? (focusZoom ?? zoom) : zoom);
    // Leave a small margin around the visible target when the default focus can fit it.
    const fitted = bounds ? Math.max(baseZoom, Math.min(requested,
      width / ((bounds.width + 24) * cssToX), height / ((bounds.height + 24) * cssToY))) : requested;
    const z = keepContext && (ordinary || fitted < baseZoom * zoom) ? baseZoom : fitted;
    const x = bounds ? bounds.x + bounds.width / 2 : event.x;
    const y = bounds ? bounds.y + bounds.height / 2 : event.y;
    const to = event.zoom === false ? overview : {
      z,
      x: clamp(left + x * cssToX, left + width / z / 2, left + sourceW - width / z / 2),
      y: clamp(top + y * cssToY, top + height / z / 2, top + sourceH - height / z / 2),
    };
    if (target) {
      const dx = Math.abs(left + (target.x + target.width / 2) * cssToX - to.x);
      const dy = Math.abs(top + (target.y + target.height / 2) * cssToY - to.y);
      if (dx + target.width * cssToX / 2 > width / (2 * to.z) + 1 ||
          dy + target.height * cssToY / 2 > height / (2 * to.z) + 1) cropped.push(event.t);
    }
    moves.push({ start, from, to });
  }
  return { transition, width, height, sourceW, sourceH, left, top, baseZoom, overview, moves, cropped, cssToX, cssToY };
}

export function buildCameraFilter(options) {
  const { videoOffset = 0, durationSec, contentW, contentH } = options;
  const { transition, width, height, sourceW, sourceH, left, top, baseZoom, overview, moves, cropped,
    cssToX, cssToY } = planCamera(options);

  // Fast path: when source matches content aspect and no zoom/pan occurs, skip 2x zoompan.
  const isStaticOverview =
    Math.abs(baseZoom - 1) < 0.01 &&
    moves.every(move => Math.abs(move.to.z - 1) < 1e-6);

  // Same eased camera as zoompan, in output pixels. Caption placement also
  // needs intermediate frames and interrupted moves, not just the destination.
  function project(event, seconds) {
    const move = moves.findLast(m => m.start <= seconds);
    const progress = !move || !transition ? 1 : ease((seconds - move.start) / transition);
    const at = key => move ? move.from[key] + (move.to[key] - move.from[key]) * progress : overview[key];
    const z = at("z");
    const sx = isStaticOverview ? contentW * (options.scale ?? 1) / options.videoW : cssToX * z / 2;
    const sy = isStaticOverview ? contentH * (options.scale ?? 1) / options.videoH : cssToY * z / 2;
    const box = event.focusBounds ?? { x: event.x, y: event.y, width: 0, height: 0 };
    return {
      x: box.x * sx + (isStaticOverview ? 0 : contentW / 2 + (left - at("x")) * z / 2),
      y: box.y * sy + (isStaticOverview ? 0 : contentH / 2 + (top - at("y")) * z / 2),
      width: box.width * sx, height: box.height * sy,
    };
  }

  if (isStaticOverview) {
    return {
      moves, cropped, project,
      filter: [
        `trim=start=${number(videoOffset)}:end=${number(videoOffset + durationSec)}`,
        "setpts=PTS-STARTPTS",
        "fps=30",
        `scale=${contentW}:${contentH}:flags=lanczos`,
        "setsar=1",
      ].join(","),
    };
  }

  const expression = (key) => moves.reduce((prior, move) => {
    const progress = `(1-cos(PI*clip((on/30-${number(move.start)})/${number(transition)},0,1)))/2`;
    const value = transition === 0 ? number(move.to[key]) :
      `${number(move.from[key])}+(${number(move.to[key] - move.from[key])})*(${progress})`;
    return `if(gte(on/30,${number(move.start)}),${value},${prior})`;
  }, number(overview[key]));

  return {
    moves, cropped, project,
    filter: [
      `trim=start=${number(videoOffset)}:end=${number(videoOffset + durationSec)}`,
      "setpts=PTS-STARTPTS", "fps=30", "format=yuv444p",
      `scale=${sourceW}:${sourceH}:flags=lanczos`,
      `pad=${width}:${height}:${left}:${top}`,
      `zoompan=z='${expression("z")}':x='(${expression("x")})-iw/zoom/2':` +
        `y='(${expression("y")})-ih/zoom/2':d=1:s=${contentW}x${contentH}:fps=30`,
      "setsar=1",
    ].join(","),
  };
}
