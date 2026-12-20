import { lstat, readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { LOCK_FILE_NAME } from "./publish-lock.mjs";
import { commandError } from "./report.mjs";

export const MANIFEST_FILE = "last-success.json";
export const RECLAIM_LOCK_NAME = ".tabretake-publish.reclaim.lock";
export const EXPORT_FILE_RE = /^(?:demo-(?:16x9|9x16)\.mp4|demo(?:-9x16)?\.gif|poster(?:-9x16)?\.png)$/;
export const REVIEW_FILES = new Set(["review.png", "review-9x16.png", "report.json", "embed.md"]);
const GENERATED_ASSET_RE = /^assets\/(?:(?:background|frame)-(?:landscape|vertical)\.png|caption-(?:landscape|vertical)-\d+\.png|portrait-text\.png|outro\.png)$/;

const defaultFsOps = {
  lstat: (...args) => lstat(...args),
  readFile: (...args) => readFile(...args),
  realpath: (...args) => realpath(...args),
  stat: (...args) => stat(...args),
};

export function normalizeKeyCase(value) {
  return process.platform === "win32" || process.platform === "darwin" ? value.toLowerCase() : value;
}

export function isInsideDir(baseDir, targetPath) {
  const rel = path.relative(baseDir, targetPath);
  return Boolean(rel) && rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel);
}

export async function resolveCanonicalKey(targetPath, fs = defaultFsOps) {
  const resolved = path.resolve(targetPath);
  let current = resolved;
  const tail = [];
  while (true) {
    try {
      const real = await fs.realpath(current);
      const full = tail.length ? path.join(real, ...tail) : real;
      return normalizeKeyCase(full);
    } catch (error) {
      if (error.code !== "ENOENT" && error.code !== "ENOTDIR") {
        return normalizeKeyCase(resolved);
      }
      const parent = path.dirname(current);
      if (parent === current) {
        return normalizeKeyCase(resolved);
      }
      tail.unshift(path.basename(current));
      current = parent;
    }
  }
}

export async function resolvePathIdentity(targetPath, fs = defaultFsOps) {
  const resolved = path.resolve(targetPath);
  const [key, info] = await Promise.all([
    resolveCanonicalKey(resolved, fs),
    fs.stat(resolved, { bigint: true }).catch(() => null),
  ]);
  const hasInode = Boolean(info && info.ino);
  return {
    resolved,
    key,
    dev: hasInode ? info.dev : null,
    ino: hasInode ? info.ino : null,
  };
}

export function samePathIdentity(a, b) {
  if (a.key === b.key) return true;
  if (a.ino !== null && b.ino !== null && a.dev === b.dev && a.ino === b.ino) return true;
  return false;
}

export function pathsOverlapAsFileAndDir(a, b) {
  return samePathIdentity(a, b) || isInsideDir(a.key, b.key) || isInsideDir(b.key, a.key);
}

export async function pathsReferToSameFile(a, b, fs = defaultFsOps) {
  const [idA, idB] = await Promise.all([
    resolvePathIdentity(a, fs),
    resolvePathIdentity(b, fs),
  ]);
  return samePathIdentity(idA, idB);
}

export function resolveScreenshotPath(outDir, stepFile) {
  return path.join(path.resolve(outDir), stepFile);
}

export function escapesConfinedRoot(stepFile) {
  const stripped = String(stepFile).replace(/^[\\/]+/, "");
  if (!stripped) return true;
  const normalized = path.normalize(stripped);
  return (
    normalized === "." ||
    normalized === ".." ||
    normalized.startsWith(".." + path.sep) ||
    path.isAbsolute(normalized) ||
    /^[A-Za-z]:/.test(stripped)
  );
}

export function listPlannedOutputs({
  writesRecord = false,
  writesRender = false,
  vertical = false,
  noGif = false,
  readme = false,
} = {}) {
  const outputs = [];
  if (writesRecord) {
    outputs.push("recording.webm", "record.json");
  }
  if (writesRender) {
    outputs.push(MANIFEST_FILE, "demo-16x9.mp4", "poster.png");
    if (!noGif) outputs.push("demo.gif");
    if (vertical) {
      outputs.push("demo-9x16.mp4", "poster-9x16.png");
      if (!noGif) outputs.push("demo-9x16.gif");
    }
    if (readme && !noGif) {
      outputs.push("review.png", "report.json", "embed.md");
      if (vertical) outputs.push("review-9x16.png");
    }
  }
  if (writesRecord || writesRender) {
    outputs.push(LOCK_FILE_NAME, RECLAIM_LOCK_NAME);
  }
  return outputs;
}

export async function readPreviousManifest(outDir, fs = defaultFsOps) {
  let previous = [];
  try {
    previous = JSON.parse(await fs.readFile(path.join(outDir, MANIFEST_FILE), "utf8")).artifacts || [];
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  const owned = new Set(
    previous
      .filter((item) => ["review", "report", "embed"].includes(item.kind))
      .map((item) => item.path),
  );
  return { previous, owned };
}

function normalizeLabeledPaths(entries, defaultLabel) {
  const normalized = [];
  for (const entry of entries || []) {
    if (!entry) continue;
    if (typeof entry === "string") {
      normalized.push({ path: path.resolve(entry), label: defaultLabel });
    } else if (entry.path) {
      normalized.push({ path: path.resolve(entry.path), label: entry.label || defaultLabel });
    }
  }
  return normalized;
}

function isGeneratedAssetRelPath(relPosix) {
  return GENERATED_ASSET_RE.test(normalizeKeyCase(relPosix));
}

export async function preflightOutputConflicts({
  outDir,
  inputs = [],
  extraOutputs = [],
  steps = [],
  writesRecord = false,
  writesRender = false,
  vertical = false,
  noGif = false,
  readme = false,
  confineScreenshots = false,
  fs = defaultFsOps,
} = {}) {
  const resolvedOutDir = path.resolve(outDir);
  const outDirId = await resolvePathIdentity(resolvedOutDir, fs);
  const assetsDirId = writesRender
    ? await resolvePathIdentity(path.join(resolvedOutDir, "assets"), fs)
    : null;

  const normalizedInputs = normalizeLabeledPaths(inputs, "input file");
  const resolvedInputs = await Promise.all(
    normalizedInputs.map(async (item) => ({
      ...item,
      id: await resolvePathIdentity(item.path, fs),
    })),
  );

  const normalizedExtraOutputs = normalizeLabeledPaths(extraOutputs, "output file");
  const resolvedExtraOutputs = await Promise.all(
    normalizedExtraOutputs.map(async (item) => ({
      ...item,
      id: await resolvePathIdentity(item.path, fs),
    })),
  );

  const plannedNames = listPlannedOutputs({ writesRecord, writesRender, vertical, noGif, readme });
  const plannedOutputs = await Promise.all(
    plannedNames.map(async (name) => ({
      name,
      id: await resolvePathIdentity(path.join(resolvedOutDir, name), fs),
    })),
  );

  // 1. Check protected inputs against fixed outputs and render assets.
  for (const output of plannedOutputs) {
    for (const input of resolvedInputs) {
      if (pathsOverlapAsFileAndDir(output.id, input.id)) {
        throw commandError(
          "OUTPUT_CONFLICT",
          `Refusing to overwrite ${input.label} at ${output.name}. Choose a different --out directory or rename the input file.`,
          { hint: `Move or rename the input file so it does not collide with ${output.name}, or pass a different --out directory.` },
        );
      }
    }
  }

  if (writesRender && assetsDirId) {
    for (const input of resolvedInputs) {
      if (samePathIdentity(input.id, assetsDirId)) {
        throw commandError(
          "OUTPUT_CONFLICT",
          `Refusing to overwrite ${input.label} at assets. Choose a different --out directory or rename the input file.`,
          { hint: "Render writes temporary overlay layers into assets/; choose another --out directory or rename the input file." },
        );
      }
      if (isInsideDir(assetsDirId.key, input.id.key)) {
        const relPosix = path.relative(outDirId.key, input.id.key).split(path.sep).join("/");
        if (isGeneratedAssetRelPath(relPosix)) {
          throw commandError(
            "OUTPUT_CONFLICT",
            `Refusing to overwrite ${input.label} at ${relPosix}. Choose a different --out directory or rename the input file.`,
            { hint: "Move the input file outside render's generated assets/ files or choose another --out directory." },
          );
        }
      }
    }
  }

  // 1b. Check extra written outputs (e.g. --login --save-state / default auth.json) against directories, inputs, planned outputs, render assets, and each other.
  const seenExtraOutputs = [];
  for (const extraOut of resolvedExtraOutputs) {
    if (samePathIdentity(extraOut.id, outDirId) || isInsideDir(extraOut.id.key, outDirId.key)) {
      throw commandError(
        "OUTPUT_CONFLICT",
        `Refusing to write ${extraOut.label} at ${extraOut.path}, which targets the output directory or its parent.`,
        { hint: "Choose a regular file path for --save-state." },
      );
    }
    const existingInfo = await fs.stat(extraOut.path).catch(() => null);
    if (existingInfo && existingInfo.isDirectory()) {
      throw commandError(
        "OUTPUT_CONFLICT",
        `Refusing to write ${extraOut.label} at ${extraOut.path}, which is an existing directory.`,
        { hint: "Choose a file path for --save-state instead of a directory." },
      );
    }
    for (const input of resolvedInputs) {
      if (pathsOverlapAsFileAndDir(extraOut.id, input.id)) {
        throw commandError(
          "OUTPUT_CONFLICT",
          `Refusing to write ${extraOut.label} at ${path.basename(extraOut.path)}, which would overwrite ${input.label}. Choose a different --save-state path or rename the input file.`,
          { hint: "Pass a separate --save-state path (for example, --save-state session.json) so login state does not overwrite an input file." },
        );
      }
    }
    for (const output of plannedOutputs) {
      if (pathsOverlapAsFileAndDir(extraOut.id, output.id)) {
        throw commandError(
          "OUTPUT_CONFLICT",
          `The ${extraOut.label} conflicts with output ${output.name}. Choose a different --save-state path or --out directory.`,
          { hint: `Choose a --save-state path that does not collide with ${output.name}.` },
        );
      }
    }
    if (writesRender && assetsDirId && (samePathIdentity(extraOut.id, assetsDirId) || isInsideDir(assetsDirId.key, extraOut.id.key))) {
      throw commandError(
        "OUTPUT_CONFLICT",
        `The ${extraOut.label} conflicts with render assets directory. Choose a --save-state path outside assets/.`,
        { hint: "Store login state outside the internal assets/ folder." },
      );
    }
    for (const prev of seenExtraOutputs) {
      if (pathsOverlapAsFileAndDir(extraOut.id, prev.id)) {
        throw commandError(
          "OUTPUT_CONFLICT",
          `Multiple output files target the same path: ${extraOut.path}.`,
          { hint: "Use distinct output file paths." },
        );
      }
    }
    seenExtraOutputs.push(extraOut);
  }

  // 2. Check screenshot steps against outDir, inputs, fixed outputs, render assets, and each other.
  const seenScreenshots = [];
  const screenshotRelKeys = new Set();

  for (const [stepIndex, step] of (steps || []).entries()) {
    if (!step || step.action !== "screenshot" || !step.file) continue;
    const stepMeta = { index: stepIndex, action: "screenshot", path: `/steps/${stepIndex}` };
    const dest = resolveScreenshotPath(resolvedOutDir, step.file);
    const destId = await resolvePathIdentity(dest, fs);

    if (samePathIdentity(destId, outDirId)) {
      throw commandError(
        "OUTPUT_CONFLICT",
        `The screenshot "${step.file}" targets the output directory itself. Choose a file path inside the output directory.`,
        { step: stepMeta, hint: "Set screenshot.file to a filename such as shot.png." },
      );
    }

    if (confineScreenshots && (escapesConfinedRoot(step.file) || !isInsideDir(outDirId.key, destId.key))) {
      throw commandError(
        "OUTPUT_CONFLICT",
        `The screenshot "${step.file}" must stay inside the output directory for run.`,
        { step: stepMeta, hint: "Use a relative screenshot path inside --out without escaping parent directories or symlinks." },
      );
    }

    for (const input of resolvedInputs) {
      if (pathsOverlapAsFileAndDir(destId, input.id)) {
        throw commandError(
          "OUTPUT_CONFLICT",
          `The screenshot "${step.file}" would overwrite ${input.label}. Choose a different screenshot path or output directory.`,
          { step: stepMeta, hint: "Rename the screenshot file or choose a different --out directory." },
        );
      }
    }

    for (const output of plannedOutputs) {
      if (pathsOverlapAsFileAndDir(destId, output.id)) {
        throw commandError(
          "OUTPUT_CONFLICT",
          `The screenshot "${step.file}" conflicts with output ${output.name}. Rename the screenshot or choose a different path.`,
          { step: stepMeta, hint: `Choose a screenshot filename that does not collide with ${output.name}.` },
        );
      }
    }

    for (const extraOut of resolvedExtraOutputs) {
      if (pathsOverlapAsFileAndDir(destId, extraOut.id)) {
        throw commandError(
          "OUTPUT_CONFLICT",
          `The screenshot "${step.file}" conflicts with ${extraOut.label}. Choose a different screenshot path or --save-state path.`,
          { step: stepMeta, hint: "Use distinct filenames for story screenshots and --save-state." },
        );
      }
    }

    if (writesRender && assetsDirId && (samePathIdentity(destId, assetsDirId) || isInsideDir(assetsDirId.key, destId.key))) {
      throw commandError(
        "OUTPUT_CONFLICT",
        `The screenshot "${step.file}" conflicts with render assets directory. Choose a screenshot path outside assets/.`,
        { step: stepMeta, hint: "Store story screenshots outside the internal assets/ folder." },
      );
    }

    for (const prev of seenScreenshots) {
      if (pathsOverlapAsFileAndDir(destId, prev.id)) {
        throw commandError(
          "OUTPUT_CONFLICT",
          `Duplicate screenshot target: step ${stepIndex + 1} ("${step.file}") conflicts with step ${prev.stepIndex + 1} ("${prev.file}"). Use a unique filename for each screenshot.`,
          { step: stepMeta, hint: "Give each screenshot step a distinct output path." },
        );
      }
    }

    seenScreenshots.push({ file: step.file, stepIndex, id: destId });
    if (isInsideDir(outDirId.key, destId.key)) {
      screenshotRelKeys.add(normalizeKeyCase(path.relative(outDirId.key, destId.key).split(path.sep).join("/")));
    }
  }

  // 3. When rendering, protect inputs against obsolete export deletion and protect unrelated README files.
  if (writesRender) {
    const { previous, owned } = await readPreviousManifest(resolvedOutDir, fs);
    const currentOutputKeys = new Set([
      ...plannedNames.map((name) => normalizeKeyCase(name)),
      ...screenshotRelKeys,
    ]);

    for (const item of previous) {
      const file = item?.path;
      if (typeof file !== "string") continue;
      const isManagedObsolete =
        (EXPORT_FILE_RE.test(file) || (REVIEW_FILES.has(file) && owned.has(file))) &&
        !currentOutputKeys.has(normalizeKeyCase(file));
      if (!isManagedObsolete) continue;
      const obsoleteId = await resolvePathIdentity(path.join(resolvedOutDir, file), fs);
      for (const input of resolvedInputs) {
        if (samePathIdentity(obsoleteId, input.id)) {
          throw commandError(
            "OUTPUT_CONFLICT",
            `Refusing to remove ${input.label} at ${file} as an obsolete export from the previous take. Rename the input or choose a different --out directory.`,
            { hint: `Choose a different --out directory or rename the input file so ${file} is not deleted during publish.` },
          );
        }
      }
      for (const extraOut of resolvedExtraOutputs) {
        if (samePathIdentity(obsoleteId, extraOut.id)) {
          throw commandError(
            "OUTPUT_CONFLICT",
            `The ${extraOut.label} at ${file} would be removed as an obsolete export from the previous take. Choose a different --save-state path or --out directory.`,
            { hint: `Choose a different --save-state path or --out directory so ${file} is not removed during publish.` },
          );
        }
      }
    }

    if (readme && !noGif) {
      for (const file of REVIEW_FILES) {
        if (!vertical && file === "review-9x16.png") continue;
        const dest = path.join(resolvedOutDir, file);
        const info = await fs.lstat(dest).catch((error) => {
          if (error.code !== "ENOENT") throw error;
          return null;
        });
        if (info && (!info.isFile() || !owned.has(file))) {
          throw commandError(
            "OUTPUT_CONFLICT",
            `Refusing to overwrite unrelated ${file}. Choose a different output directory.`,
          );
        }
      }
    }
  }
}
