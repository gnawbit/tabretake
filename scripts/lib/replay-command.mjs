import path from "node:path";

const SAFE_ARG_RE = process.platform === "win32"
  ? /^[\p{L}\p{N} ._/:\\-]+$/u
  : /^[\p{L}\p{N} ._/:-]+$/u;

export function formatDisplayPath(file, { relative = false, cwd = process.cwd() } = {}) {
  if (!relative) return path.resolve(file);
  const rel = (path.relative(cwd, file) || ".").split(path.sep).join("/");
  return rel.startsWith("-") ? "./" + rel : rel;
}

export function formatReplayCommand(command, args, { label = "Retry" } = {}) {
  const safeToQuote = args.every((arg) => SAFE_ARG_RE.test(arg) && !arg.endsWith("\\"));
  const hint = safeToQuote
    ? `${label}: tabretake ${command} ${args.map((arg) => (arg.includes(" ") ? `"${arg}"` : arg)).join(" ")}`
    : `${label} with tabretake ${command} and these arguments: ${JSON.stringify(args)}`;
  return { command, args, hint };
}

export function renderRecordCommand(recordPath, { next = true, cwd = process.cwd() } = {}) {
  const args = ["--config", formatDisplayPath(recordPath, { relative: next, cwd })];
  return formatReplayCommand("render", args, { label: next ? "Next" : "Retry" });
}

export function captureReplayCommand(values = {}, { storyPath, recordPath, storageState, outDir, next = false } = {}) {
  const command = recordPath ? "render" : "run";
  const displayPath = (file) => formatDisplayPath(file, { relative: next });
  const args = ["--config", displayPath(recordPath || storyPath)];
  if (recordPath && outDir) args.push("--out", displayPath(outDir));
  else if (!recordPath && (!next || values["media-out"])) args.push("--out", displayPath(values["media-out"] || "demo"));
  if ((!recordPath && next) || values.vertical) args.push("--vertical");
  for (const flag of ["no-gif", "no-captions", "readme"]) {
    if (values[flag]) args.push(`--${flag}`);
  }
  for (const flag of ["zoom", "vertical-zoom", "zoom-duration", "poster-at", "preset", "max-size"]) {
    if (values[flag] !== undefined) args.push(`--${flag}`, values[flag]);
  }
  if (!recordPath && storageState) args.push("--storage-state", displayPath(storageState));
  if (!recordPath && values.browser && values.browser !== "auto") args.push("--browser", values.browser);
  if (!recordPath && values.cursor !== undefined) args.push("--cursor", values.cursor);

  const formatted = formatReplayCommand(command, args, { label: next ? "Next" : "Retry" });
  const hint = !recordPath && values.proxy
    ? `${formatted.hint}\nPass your original --proxy setting again if needed.`
    : formatted.hint;
  return { command, args, hint };
}
