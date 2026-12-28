import { execFileSync } from "node:child_process";
import { appendFileSync, mkdtempSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

export function storyArgs(workspace, story, readme, vertical) {
  if (!story || isAbsolute(story)) throw Error("Expected a workspace-relative story");
  const root = realpathSync(workspace);
  const full = realpathSync(resolve(root, story));
  const rel = relative(root, full);
  if (isAbsolute(rel) || rel.startsWith(".." + sep) || !statSync(full).isFile()) {
    throw Error("Story must be a file inside the workspace");
  }
  const flags = ["run", "--config", full, "--json"];
  for (const [value, flag] of [[readme, "--readme"], [vertical, "--vertical"]]) {
    if (value === "true") flags.push(flag);
    else if (value !== "false") throw Error(flag + " expects true or false");
  }
  return flags;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { GITHUB_WORKSPACE, STORY_PATH, INCLUDE_README, INCLUDE_VERTICAL, RUNNER_TEMP, GITHUB_OUTPUT } = process.env;
  const args = storyArgs(GITHUB_WORKSPACE, STORY_PATH, INCLUDE_README, INCLUDE_VERTICAL);
  const dir = mkdtempSync(join(RUNNER_TEMP, "tabretake-"));
  const out = join(dir, "output");
  const cli = process.argv[2];
  // Keep CLI output (including story URLs and failure details) out of the public job log.
  try {
    execFileSync(process.execPath, [cli, ...args, "--out", out], { cwd: GITHUB_WORKSPACE, stdio: "pipe" });
  } catch (error) {
    const code = [error.stdout, error.stderr].map(buffer => {
      try { return JSON.parse(String(buffer)).error?.code; } catch { return null; }
    }).find(value => /^[A-Z_]{2,64}$/.test(value ?? ""));
    throw Error("TabRetake failed" + (code ? " (" + code + ")" : "") + ". Check the app and run the story locally.");
  }
  const gif = join(out, "demo.gif");
  if (!statSync(gif).size) throw Error("Empty GIF");
  appendFileSync(GITHUB_OUTPUT, `directory=${out}\ngif=${gif}\n`);
}
