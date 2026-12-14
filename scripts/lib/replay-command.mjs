import path from "node:path";

export function captureReplayCommand(values, { storyPath, recordPath, storageState, next = false }) {
  const command = recordPath ? "render" : "run";
  const displayPath = (file) => {
    if (!next) return path.resolve(file);
    const relative = (path.relative(process.cwd(), file) || ".").split(path.sep).join("/");
    return relative.startsWith("-") ? "./" + relative : relative;
  };
  const args = ["--config", displayPath(recordPath || storyPath)];
  if (!recordPath && (!next || values["media-out"])) args.push("--out", displayPath(values["media-out"] || "demo"));
  if (next || values.vertical) args.push("--vertical");
  for (const flag of ["no-gif", "no-captions", "readme"]) {
    if (values[flag]) args.push(`--${flag}`);
  }
  for (const flag of ["zoom", "vertical-zoom", "zoom-duration", "poster-at", "preset", "max-size"]) {
    if (values[flag] !== undefined) args.push(`--${flag}`, values[flag]);
  }
  if (!recordPath && storageState) args.push("--storage-state", displayPath(storageState));
  if (!recordPath && values.browser && values.browser !== "auto") args.push("--browser", values.browser);

  const label = next ? "Next" : "Retry";
  const safeToQuote = args.every((arg) => /^[\p{L}\p{N} ._/:\\-]+$/u.test(arg));
  const line = safeToQuote
    ? `${label}: tabretake ${command} ${args.map((arg) => arg.includes(" ") ? `"${arg}"` : arg).join(" ")}`
    : `${label} with tabretake ${command} and these arguments: ${JSON.stringify(args)}`;
  const hint = !recordPath && values.proxy ? line + "\nPass your original --proxy setting again if needed." : line;
  return { command, args, hint };
}
