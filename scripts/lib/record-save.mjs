import { randomUUID } from "node:crypto";
import { copyFile, lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { acquirePublishLock } from "./publish-lock.mjs";
import { commandError } from "./report.mjs";
import { beginTake } from "./take.mjs";

const defaultFsOps = {
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
};

export function createFsOps(overrides) {
  return overrides ? { ...defaultFsOps, ...overrides } : defaultFsOps;
}

function isInsideDir(baseDir, targetPath) {
  const rel = path.relative(baseDir, targetPath);
  return Boolean(rel) && rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel);
}

async function resolveCanonicalKey(targetPath, fs) {
  const resolved = path.resolve(targetPath);
  let current = resolved;
  const tail = [];
  while (true) {
    try {
      const real = await fs.realpath(current);
      const full = tail.length ? path.join(real, ...tail) : real;
      return process.platform === "win32" || process.platform === "darwin" ? full.toLowerCase() : full;
    } catch (error) {
      if (error.code !== "ENOENT" && error.code !== "ENOTDIR") {
        return process.platform === "win32" || process.platform === "darwin" ? resolved.toLowerCase() : resolved;
      }
      const parent = path.dirname(current);
      if (parent === current) {
        return process.platform === "win32" || process.platform === "darwin" ? resolved.toLowerCase() : resolved;
      }
      tail.unshift(path.basename(current));
      current = parent;
    }
  }
}

export async function pathsReferToSameFile(a, b, fs = defaultFsOps) {
  const [statA, statB] = await Promise.all([
    fs.stat(a).catch(() => null),
    fs.stat(b).catch(() => null),
  ]);
  if (statA && statB && statA.dev === statB.dev && statA.ino === statB.ino && statA.ino !== 0) {
    return true;
  }
  const [keyA, keyB] = await Promise.all([
    resolveCanonicalKey(a, fs),
    resolveCanonicalKey(b, fs),
  ]);
  return keyA === keyB;
}

export async function assertNoOutputConflicts({ configPath, outDir, steps, fs = defaultFsOps }) {
  const recordPath = path.join(outDir, "record.json");
  const recordingPath = path.join(outDir, "recording.webm");
  if (configPath) {
    if (await pathsReferToSameFile(configPath, recordPath, fs)) {
      throw commandError("OUTPUT_CONFLICT", "Refusing to overwrite the input story config at record.json.", {
        hint: "Choose a different --out directory or rename the input story file before recording.",
      });
    }
    if (await pathsReferToSameFile(configPath, recordingPath, fs)) {
      throw commandError("OUTPUT_CONFLICT", "Refusing to overwrite the input story config at recording.webm.", {
        hint: "Choose a different --out directory or rename the input story file before recording.",
      });
    }
  }

  for (const step of steps) {
    if (step.action !== "screenshot" || !step.file) continue;
    const dest = path.join(outDir, step.file);
    if (configPath && await pathsReferToSameFile(configPath, dest, fs)) {
      throw commandError("OUTPUT_CONFLICT", `Screenshot ${step.file} would overwrite the input story config.`, {
        hint: "Choose a different screenshot path or output directory.",
      });
    }
    if (await pathsReferToSameFile(dest, recordPath, fs) || await pathsReferToSameFile(dest, recordingPath, fs)) {
      throw commandError("OUTPUT_CONFLICT", `Screenshot ${step.file} conflicts with recording output files.`, {
        hint: "Choose a screenshot filename other than record.json or recording.webm.",
      });
    }
  }
}

export async function assertNonEmptyFile(filePath, label, fs = defaultFsOps) {
  let info;
  try {
    info = await fs.lstat(filePath);
  } catch (error) {
    throw commandError("RECORD_SAVE_FAILED", `${label} is missing: ${filePath}`, { cause: error });
  }
  if (!info.isFile()) {
    throw commandError("RECORD_SAVE_FAILED", `${label} is not a regular file: ${filePath}`);
  }
  if (!(info.size > 0)) {
    throw commandError("RECORD_SAVE_FAILED", `${label} is empty (0 bytes): ${filePath}`);
  }
  return info.size;
}

export async function assertValidRecordJson(filePath, fs = defaultFsOps) {
  await assertNonEmptyFile(filePath, "Timeline record.json", fs);
  let parsed;
  try {
    parsed = JSON.parse(await fs.readFile(filePath, "utf8"));
  } catch (error) {
    throw commandError("RECORD_SAVE_FAILED", `Timeline record.json is invalid JSON: ${filePath}`, { cause: error });
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || typeof parsed.video !== "string" || !parsed.video || !Array.isArray(parsed.events)) {
    throw commandError("RECORD_SAVE_FAILED", `Timeline record.json is malformed: ${filePath}`);
  }
  return parsed;
}

async function moveFile(from, to, fs) {
  try {
    await fs.rename(from, to);
  } catch (error) {
    if (error.code !== "EXDEV") throw error;
    const tmp = `${to}.${randomUUID()}.tmp`;
    try {
      await fs.copyFile(from, tmp);
      await fs.rename(tmp, to);
    } catch (copyErr) {
      await fs.rm(tmp, { force: true }).catch(() => {});
      throw copyErr;
    }
    await fs.rm(from, { force: true }).catch(() => {});
  }
}

export async function stageVideoFile(rawVideoPath, targetPath, fs = defaultFsOps) {
  await assertNonEmptyFile(rawVideoPath, "Raw recorded video", fs);
  await fs.mkdir(path.dirname(targetPath), { recursive: true });
  const tmp = path.join(path.dirname(targetPath), `.${path.basename(targetPath)}.${randomUUID()}.tmp`);
  try {
    await fs.copyFile(rawVideoPath, tmp);
    await assertNonEmptyFile(tmp, "Staged video recording.webm", fs);
    await fs.rename(tmp, targetPath);
  } catch (error) {
    await fs.rm(tmp, { force: true }).catch(() => {});
    throw error;
  }
}

export async function stageRecordJsonFile(record, targetPath, fs = defaultFsOps) {
  await fs.mkdir(path.dirname(targetPath), { recursive: true });
  const tmp = path.join(path.dirname(targetPath), `.${path.basename(targetPath)}.${randomUUID()}.tmp`);
  try {
    await fs.writeFile(tmp, JSON.stringify(record, null, 2), "utf8");
    await assertValidRecordJson(tmp, fs);
    await fs.rename(tmp, targetPath);
  } catch (error) {
    await fs.rm(tmp, { force: true }).catch(() => {});
    throw error;
  }
}

export function buildSaveFailureError(cause, { stageDir, recordPath, videoPath, rawVideoPath, backupDir, rollbackErrors = [], partialStageFiles = [] } = {}) {
  const notes = [];
  if (stageDir && recordPath && videoPath) {
    notes.push(`Complete new recording preserved in ${stageDir} (timeline: ${recordPath}, video: ${videoPath}).`);
  } else if (stageDir && videoPath) {
    notes.push(`New recording video preserved in ${stageDir} (video: ${videoPath}).`);
  } else if (videoPath) {
    notes.push(`New recording video preserved at ${videoPath}.`);
  } else if (stageDir && partialStageFiles.length > 0) {
    notes.push(`Partial staged files remain in ${stageDir} (${partialStageFiles.join(", ")}).`);
  }
  if (rawVideoPath) {
    notes.push(`Raw Playwright video preserved at ${rawVideoPath}.`);
  }
  if (backupDir && rollbackErrors.length > 0) {
    notes.push(`Rollback was incomplete; unique backup of previous files kept in ${backupDir}.`);
  }
  const detail = cause?.message || String(cause);
  const preserveCode = cause?.code === "OUTPUT_BUSY" || cause?.code === "OUTPUT_CONFLICT";
  const code = preserveCode ? cause.code : "RECORD_SAVE_FAILED";
  const message = preserveCode
    ? detail
    : `Failed to save recording outputs: ${detail}`;
  const hint = [cause?.hint, ...notes].filter(Boolean).join(" ");
  const recoverableTimeline = Boolean(recordPath && videoPath);
  return commandError(code, message, {
    cause,
    hint: hint || "Check disk space and permissions for the output directory, then retry.",
    ...(recoverableTimeline ? { recovery: { command: "render", args: ["--config", recordPath] } } : {}),
  });
}

export async function createRecordStage(outDir, fs = defaultFsOps) {
  const dir = await beginTake(outDir);
  const screenshots = new Map();
  let externalCounter = 0;

  return {
    dir,
    recordingPath: path.join(dir, "recording.webm"),
    recordPath: path.join(dir, "record.json"),
    async prepareScreenshot(stepFile) {
      const dest = path.join(outDir, stepFile || `shot-${Date.now()}.png`);
      let staged;
      if (isInsideDir(outDir, dest)) {
        staged = path.join(dir, path.relative(outDir, dest));
      } else {
        externalCounter += 1;
        staged = path.join(dir, ".external", `${externalCounter}-${path.basename(dest)}`);
      }
      await fs.mkdir(path.dirname(staged), { recursive: true });
      const key = await resolveCanonicalKey(dest, fs);
      screenshots.set(key, { staged, dest, kind: "screenshot" });
      return { staged, dest };
    },
    getScreenshots() {
      return [...screenshots.values()];
    },
    async cleanup() {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
    },
  };
}

export async function publishRecordStage({ stage, outDir, configPath, fs = defaultFsOps, acquireLock = acquirePublishLock }) {
  const destVideo = path.join(outDir, "recording.webm");
  const destRecord = path.join(outDir, "record.json");
  const screenshotEntries = stage.getScreenshots();

  // Validate every staged artifact (JSON and non-JSON) before acquiring the lock or mutating outDir.
  try {
    await assertNonEmptyFile(stage.recordingPath, "Staged video recording.webm", fs);
    for (const shot of screenshotEntries) {
      await assertNonEmptyFile(shot.staged, `Staged screenshot ${path.basename(shot.dest)}`, fs);
    }
    await assertValidRecordJson(stage.recordPath, fs);
  } catch (error) {
    const stageVideoValid = await assertNonEmptyFile(stage.recordingPath, "Staged video recording.webm", fs)
      .then(() => true)
      .catch(() => false);
    throw buildSaveFailureError(error, {
      stageDir: stage.dir,
      videoPath: stageVideoValid ? stage.recordingPath : undefined,
    });
  }

  const entries = [
    { staged: stage.recordingPath, dest: destVideo, kind: "video" },
    ...screenshotEntries,
    { staged: stage.recordPath, dest: destRecord, kind: "timeline" },
  ];

  let lock;
  try {
    lock = await acquireLock(outDir);
  } catch (error) {
    throw buildSaveFailureError(error, {
      stageDir: stage.dir,
      recordPath: stage.recordPath,
      videoPath: stage.recordingPath,
    });
  }

  let backupDir = null;
  const changes = [];
  const rollbackErrors = [];
  let primaryError = null;
  try {
    backupDir = await fs.mkdtemp(path.join(stage.dir, ".previous-"));

    // Pre-check destinations before moving any file.
    for (const entry of entries) {
      if (configPath && await pathsReferToSameFile(configPath, entry.dest, fs)) {
        throw commandError("OUTPUT_CONFLICT", `Refusing to overwrite the input story config at ${entry.dest}.`);
      }
      const info = await fs.lstat(entry.dest).catch((error) => {
        if (error.code === "ENOENT") return null;
        throw error;
      });
      if (info && !info.isFile()) {
        throw new Error(`Expected a regular output file: ${entry.dest}`);
      }
    }

    for (const entry of entries) {
      await fs.mkdir(path.dirname(entry.dest), { recursive: true });
      const info = await fs.lstat(entry.dest).catch((error) => {
        if (error.code === "ENOENT") return null;
        throw error;
      });
      if (info && !info.isFile()) {
        throw new Error(`Expected a regular output file: ${entry.dest}`);
      }
      const change = { staged: entry.staged, dest: entry.dest, backup: null, installed: false };
      if (info) {
        const backup = path.join(backupDir, `${changes.length}-${path.basename(entry.dest)}`);
        await moveFile(entry.dest, backup, fs);
        change.backup = backup;
      }
      changes.push(change);
      await moveFile(entry.staged, entry.dest, fs);
      change.installed = true;
    }
  } catch (error) {
    for (const change of [...changes].reverse()) {
      if (change.installed) {
        try {
          await moveFile(change.dest, change.staged, fs);
          change.installed = false;
        } catch (rbErr) {
          rollbackErrors.push({ step: "restore-staged", dest: change.dest, error: rbErr });
        }
      }
      if (change.backup && !change.installed) {
        try {
          await moveFile(change.backup, change.dest, fs);
        } catch (rbErr) {
          rollbackErrors.push({ step: "restore-backup", dest: change.dest, backup: change.backup, error: rbErr });
        }
      }
    }
    if (backupDir && rollbackErrors.length === 0) {
      await fs.rm(backupDir, { recursive: true, force: true }).catch(() => {});
    }
    const stageVideoValid = await assertNonEmptyFile(stage.recordingPath, "Staged video recording.webm", fs)
      .then(() => true)
      .catch(() => false);
    const stageRecordValid = await assertValidRecordJson(stage.recordPath, fs)
      .then(() => true)
      .catch(() => false);
    const partialStageFiles = [];
    if (stageRecordValid && !stageVideoValid) partialStageFiles.push(`timeline: ${stage.recordPath}`);
    for (const change of changes) {
      if (change.installed) partialStageFiles.push(`unrolled output still at ${change.dest}`);
    }
    primaryError = buildSaveFailureError(error, {
      stageDir: stage.dir,
      recordPath: stageVideoValid && stageRecordValid ? stage.recordPath : undefined,
      videoPath: stageVideoValid ? stage.recordingPath : undefined,
      backupDir,
      rollbackErrors,
      partialStageFiles,
    });
    throw primaryError;
  } finally {
    if (primaryError) {
      try {
        await lock.release();
      } catch (releaseErr) {
        primaryError.hint = [
          primaryError.hint,
          `Publish lock cleanup also failed (${releaseErr.message}); remove ${lock.lockFile} manually if no TabRetake process is running.`,
        ].filter(Boolean).join(" ");
      }
    } else {
      await lock.release();
    }
  }

  await stage.cleanup();
  return {
    recordingPath: destVideo,
    recordPath: destRecord,
    screenshots: screenshotEntries.map(({ dest }) => ({ kind: "screenshot", path: dest })),
  };
}
