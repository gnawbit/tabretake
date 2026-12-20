import { randomUUID } from "node:crypto";
import { copyFile, lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  isInsideDir,
  pathsReferToSameFile as comparePathsReferToSameFile,
  preflightOutputConflicts,
  resolveCanonicalKey,
  resolvePathIdentity,
  samePathIdentity,
} from "./output-paths.mjs";
import { acquirePublishLock } from "./publish-lock.mjs";
import { captureReplayCommand } from "./replay-command.mjs";
import { commandError } from "./report.mjs";
import { beginTake } from "./take.mjs";

const defaultFsOps = {
  copyFile: (...args) => copyFile(...args),
  lstat: (...args) => lstat(...args),
  mkdir: (...args) => mkdir(...args),
  mkdtemp: (...args) => mkdtemp(...args),
  readFile: (...args) => readFile(...args),
  realpath: (...args) => realpath(...args),
  rename: (...args) => rename(...args),
  rm: (...args) => rm(...args),
  stat: (...args) => stat(...args),
  writeFile: (...args) => writeFile(...args),
};

export function createFsOps(overrides) {
  return overrides ? { ...defaultFsOps, ...overrides } : defaultFsOps;
}

export async function pathsReferToSameFile(a, b, fs = defaultFsOps) {
  return comparePathsReferToSameFile(a, b, fs);
}

export async function assertNoOutputConflicts({
  configPath,
  outDir,
  steps,
  inputs = [],
  extraOutputs = [],
  confineScreenshots = false,
  fs = defaultFsOps,
}) {
  await preflightOutputConflicts({
    outDir,
    inputs: [
      ...(configPath ? [{ path: configPath, label: "the input story config" }] : []),
      ...inputs,
    ],
    extraOutputs,
    steps,
    writesRecord: true,
    writesRender: false,
    confineScreenshots,
    fs,
  });
}

export async function existingNonEmptyFiles(paths, fs = defaultFsOps) {
  const existing = [];
  for (const filePath of paths || []) {
    if (!filePath) continue;
    const info = await fs.lstat(filePath).catch(() => null);
    if (info && info.isFile() && info.size > 0) existing.push(filePath);
  }
  return existing;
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

export function buildSaveFailureError(
  cause,
  {
    stageDir,
    recordPath,
    videoPath,
    rawVideoPath,
    screenshots = [],
    backupDir,
    rollbackErrors = [],
    partialStageFiles = [],
  } = {},
) {
  const screenshotPaths = screenshots.filter(Boolean);
  const recoverableTimeline = Boolean(recordPath && videoPath);
  const renderRecovery = recoverableTimeline ? captureReplayCommand({}, { recordPath }) : null;

  const notes = ["Browser actions already ran."];
  if (stageDir && recordPath && videoPath) {
    notes.push(`Complete new recording preserved in ${stageDir} (timeline: ${recordPath}, video: ${videoPath}).`);
  } else if (stageDir && videoPath) {
    notes.push(`New recording video preserved in ${stageDir} (video: ${videoPath}).`);
  } else if (videoPath) {
    notes.push(`New recording video preserved at ${videoPath}.`);
  } else if (stageDir && partialStageFiles.length > 0) {
    notes.push(`Partial staged files remain in ${stageDir} (${partialStageFiles.join(", ")}).`);
  } else if (stageDir) {
    notes.push(`Staging directory preserved at ${stageDir}.`);
  }
  if (rawVideoPath) {
    notes.push(`Raw Playwright video preserved at ${rawVideoPath}.`);
  }
  if (screenshotPaths.length > 0) {
    notes.push(`Captured screenshot(s) preserved at ${screenshotPaths.join(", ")}.`);
  }
  if (backupDir && rollbackErrors.length > 0) {
    notes.push(`Rollback was incomplete; unique backup of previous files kept in ${backupDir}.`);
  }
  if (renderRecovery) {
    notes.push("You can render from the preserved timeline without replaying browser actions.");
  } else {
    notes.push("No complete record.json timeline was saved; inspect the preserved media, check disk space and permissions, and check or reset app state before recording again.");
  }

  const detail = cause?.message || String(cause);
  const preserveCode = cause?.code === "OUTPUT_BUSY" || cause?.code === "OUTPUT_CONFLICT";
  const code = preserveCode ? cause.code : "RECORD_SAVE_FAILED";
  const message = preserveCode
    ? detail
    : `Failed to save recording outputs: ${detail}`;
  const baseHint = [cause?.hint, ...notes].filter(Boolean).join(" ");
  const hint = renderRecovery ? `${baseHint}\n${renderRecovery.hint}` : baseHint;

  const recovery = {
    actionsExecuted: true,
    ...(stageDir ? { stageDir } : {}),
    ...(recordPath ? { recordPath } : {}),
    ...(videoPath ? { videoPath } : {}),
    ...(rawVideoPath ? { rawVideoPath } : {}),
    ...(screenshotPaths.length > 0 ? { screenshots: screenshotPaths } : {}),
    ...(backupDir && rollbackErrors.length > 0 ? { backupDir } : {}),
    ...(partialStageFiles.length > 0 ? { partialStageFiles } : {}),
    ...(renderRecovery ? { command: renderRecovery.command, args: renderRecovery.args } : {}),
  };

  return commandError(code, message, {
    cause,
    stage: "save",
    preserveStage: true,
    hint,
    recovery,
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
    const validScreenshots = await existingNonEmptyFiles(screenshotEntries.map((shot) => shot.staged), fs);
    throw buildSaveFailureError(error, {
      stageDir: stage.dir,
      videoPath: stageVideoValid ? stage.recordingPath : undefined,
      screenshots: validScreenshots,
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
      screenshots: screenshotEntries.map((shot) => shot.staged),
    });
  }

  let backupDir = null;
  const changes = [];
  const rollbackErrors = [];
  let primaryError = null;
  try {
    backupDir = await fs.mkdtemp(path.join(stage.dir, ".previous-"));

    // Pre-check destinations before moving any file.
    const seenDestIds = [];
    for (const entry of entries) {
      if (configPath && await pathsReferToSameFile(configPath, entry.dest, fs)) {
        throw commandError("OUTPUT_CONFLICT", `Refusing to overwrite the input story config at ${entry.dest}.`);
      }
      const destId = await resolvePathIdentity(entry.dest, fs);
      if (seenDestIds.some((prev) => samePathIdentity(prev, destId))) {
        throw commandError("OUTPUT_CONFLICT", `Multiple recorded outputs target the same path: ${entry.dest}.`);
      }
      seenDestIds.push(destId);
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
    const validScreenshots = await existingNonEmptyFiles(screenshotEntries.map((shot) => shot.staged), fs);
    const partialStageFiles = [];
    if (stageRecordValid && !stageVideoValid) partialStageFiles.push(`timeline: ${stage.recordPath}`);
    for (const change of changes) {
      if (change.installed) partialStageFiles.push(`unrolled output still at ${change.dest}`);
    }
    primaryError = buildSaveFailureError(error, {
      stageDir: stage.dir,
      recordPath: stageVideoValid && stageRecordValid ? stage.recordPath : undefined,
      videoPath: stageVideoValid ? stage.recordingPath : undefined,
      screenshots: validScreenshots,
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
