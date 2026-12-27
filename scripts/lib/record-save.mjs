import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";
import {
  EXPORT_FILE_RE,
  isInsideDir,
  MANIFEST_FILE,
  normalizeKeyCase,
  pathsReferToSameFile as comparePathsReferToSameFile,
  preflightOutputConflicts,
  resolveCanonicalKey,
  resolvePathIdentity,
  REVIEW_FILES,
  samePathIdentity,
} from "./output-paths.mjs";
import { acquirePublishLock, LOCK_FILE_NAME, RECLAIM_LOCK_NAME } from "./publish-lock.mjs";
import {
  backupFile,
  createFsOps,
  defaultFsOps,
  finalizePublish,
  formatIncompleteRollbackNotes,
  moveFile,
  rollbackPublishChanges,
} from "./publish-transaction.mjs";
import { captureReplayCommand } from "./replay-command.mjs";
import { commandError } from "./report.mjs";
import { beginTake } from "./take.mjs";

export { createFsOps };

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

function sanitizeSaveCauseHint(cause) {
  if (!cause?.hint) return null;
  if (cause.code !== "OUTPUT_BUSY") return cause.hint;
  const cleaned = cause.hint
    .replace(/\s+before retrying\b/gi, "")
    .replace(/\s+and retry\b/gi, "")
    .replace(/\s+\./g, ".")
    .replace(/\.{2,}/g, ".")
    .trim();
  return cleaned || null;
}

function formatRenderOnlyHint(renderRecoveryHint) {
  return renderRecoveryHint
    .replace(/^Retry:/, "Render only:")
    .replace(/^Retry with\b/, "Render only with");
}

const RESERVED_RENDER_LOWER = new Set([
  MANIFEST_FILE.toLowerCase(),
  LOCK_FILE_NAME.toLowerCase(),
  RECLAIM_LOCK_NAME.toLowerCase(),
  ...[...REVIEW_FILES].map((file) => file.toLowerCase()),
]);

function pickFreshRecoveryDir(baseDir) {
  for (let i = 0; i < 16; i += 1) {
    const candidate = path.join(baseDir, `recovery-${randomUUID().slice(0, 8)}`);
    if (!existsSync(candidate)) return candidate;
  }
  return path.join(baseDir, `recovery-${randomUUID()}`);
}

function screenshotCollidesWithRenderOutputs(baseRenderDir, screenshotPaths) {
  for (const rawShot of screenshotPaths) {
    const resolvedShot = path.resolve(rawShot);
    if (!isInsideDir(baseRenderDir, resolvedShot)) continue;
    const relLower = path.relative(baseRenderDir, resolvedShot).split(path.sep).join("/").toLowerCase();
    const firstSeg = relLower.split("/")[0];
    if (
      EXPORT_FILE_RE.test(firstSeg) ||
      RESERVED_RENDER_LOWER.has(firstSeg) ||
      firstSeg === "assets"
    ) {
      return true;
    }
  }
  return false;
}

export function buildSaveFailureError(
  cause,
  {
    outDir,
    stageDir,
    recordPath,
    videoPath,
    rawVideoPath,
    screenshots = [],
    backupDir,
    rollbackErrors = [],
    incompleteFiles = [],
    partialStageFiles = [],
  } = {},
) {
  const screenshotPaths = screenshots.filter(Boolean);
  const recoverableTimeline = Boolean(recordPath && videoPath);
  const baseRenderDir = recoverableTimeline ? path.dirname(path.resolve(recordPath)) : null;
  const needsIsolatedRecoveryDir = Boolean(
    baseRenderDir && screenshotCollidesWithRenderOutputs(baseRenderDir, screenshotPaths),
  );
  const renderOutputDir = baseRenderDir
    ? (needsIsolatedRecoveryDir ? pickFreshRecoveryDir(baseRenderDir) : baseRenderDir)
    : null;
  const renderRecovery = recoverableTimeline
    ? captureReplayCommand({}, {
      recordPath,
      ...(needsIsolatedRecoveryDir ? { outDir: renderOutputDir } : {}),
    })
    : null;
  const resolvedTargetOutDir = outDir ? path.resolve(outDir) : null;
  const hasDistinctTargetDir = Boolean(resolvedTargetOutDir && renderOutputDir && resolvedTargetOutDir !== renderOutputDir);
  const hasRollbackIssues = incompleteFiles.length > 0 || rollbackErrors.length > 0;
  const hasBackupDir = Boolean(backupDir && hasRollbackIssues);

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
  if (hasRollbackIssues) {
    if (hasBackupDir) {
      notes.push(`Rollback was incomplete; unique backup of previous files kept in ${backupDir}.`);
    } else {
      notes.push("Rollback was incomplete.");
    }
    notes.push(...formatIncompleteRollbackNotes({ backupDir: hasBackupDir ? backupDir : null, incompleteFiles }));
  }
  if (renderRecovery) {
    if (cause?.code === "OUTPUT_BUSY") {
      notes.push(
        hasDistinctTargetDir
          ? `Do not replay browser actions; running the render-only command below writes isolated outputs into ${renderOutputDir} without modifying ${outDir} (original target output directory: ${outDir}; pass --out to write elsewhere once the lock clears).`
          : `Do not replay browser actions; running the render-only command below writes outputs into ${renderOutputDir} without re-recording.`,
      );
    } else {
      notes.push(
        hasDistinctTargetDir
          ? `You can render only from the preserved timeline without replaying browser actions; running the command below writes isolated outputs into ${renderOutputDir} without modifying ${outDir} (original target output directory: ${outDir}; pass --out to write elsewhere).`
          : `You can render only from the preserved timeline without replaying browser actions (outputs write to ${renderOutputDir}).`,
      );
    }
  } else {
    notes.push("No complete record.json timeline was saved; inspect the preserved media, check disk space and permissions, and check or reset app state before recording again.");
  }

  const detail = cause?.message || String(cause);
  const preserveCode = cause?.code === "OUTPUT_BUSY" || cause?.code === "OUTPUT_CONFLICT";
  const code = preserveCode ? cause.code : "RECORD_SAVE_FAILED";
  const message = preserveCode
    ? detail
    : `Failed to save recording outputs: ${detail}`;
  const causeHint = sanitizeSaveCauseHint(cause);
  const baseHint = [causeHint, ...notes].filter(Boolean).join(" ");
  const hint = renderRecovery ? `${baseHint}\n${formatRenderOnlyHint(renderRecovery.hint)}` : baseHint;

  const recovery = {
    actionsExecuted: true,
    ...(renderOutputDir ? { outputDir: renderOutputDir } : {}),
    ...(outDir && (!renderOutputDir || hasDistinctTargetDir) ? { targetOutputDir: outDir } : {}),
    ...(stageDir ? { stageDir } : {}),
    ...(recordPath ? { recordPath } : {}),
    ...(videoPath ? { videoPath } : {}),
    ...(rawVideoPath ? { rawVideoPath } : {}),
    ...(screenshotPaths.length > 0 ? { screenshots: screenshotPaths } : {}),
    ...(hasBackupDir ? { backupDir } : {}),
    ...(incompleteFiles.length > 0 ? { files: incompleteFiles } : {}),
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

export async function createRecordStage(outDir, stageFs = defaultFsOps) {
  const dir = await beginTake(outDir);
  const screenshots = new Map();
  const externalDir = path.join(dir, `.tabretake-external-${randomUUID()}`);
  const usedStagedKeys = new Set([
    normalizeKeyCase(path.resolve(dir, "recording.webm")),
    normalizeKeyCase(path.resolve(dir, "record.json")),
  ]);
  let externalCounter = 0;

  const allocateExternalStaged = (dest) => {
    externalCounter += 1;
    return path.join(externalDir, `${externalCounter}-${path.basename(dest)}`);
  };

  return {
    dir,
    recordingPath: path.join(dir, "recording.webm"),
    recordPath: path.join(dir, "record.json"),
    async prepareScreenshot(stepFile) {
      const dest = path.join(outDir, stepFile || `shot-${Date.now()}.png`);
      const key = await resolveCanonicalKey(dest, stageFs);
      const existing = screenshots.get(key);
      let staged = existing?.staged;
      if (!staged) {
        if (isInsideDir(outDir, dest)) {
          const candidate = path.join(dir, path.relative(outDir, dest));
          const candidateKey = normalizeKeyCase(path.resolve(candidate));
          staged = usedStagedKeys.has(candidateKey) ? allocateExternalStaged(dest) : candidate;
        } else {
          staged = allocateExternalStaged(dest);
        }
        usedStagedKeys.add(normalizeKeyCase(path.resolve(staged)));
      }
      await stageFs.mkdir(path.dirname(staged), { recursive: true });
      screenshots.set(key, { staged, dest, kind: "screenshot" });
      return { staged, dest };
    },
    getScreenshots() {
      return [...screenshots.values()];
    },
    async cleanup({ fs: cleanupFs, strict = false } = {}) {
      const activeFs = cleanupFs || stageFs;
      if (strict) {
        await activeFs.rm(dir, { recursive: true, force: true });
        return;
      }
      await activeFs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {});
    },
  };
}

export async function publishRecordStage({
  stage,
  outDir,
  configPath,
  fs: fsOverride,
  acquireLock = acquirePublishLock,
}) {
  const hasExplicitFs = Boolean(fsOverride && fsOverride !== defaultFsOps);
  const fs = hasExplicitFs ? createFsOps(fsOverride) : defaultFsOps;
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
      outDir,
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
      outDir,
      stageDir: stage.dir,
      recordPath: stage.recordPath,
      videoPath: stage.recordingPath,
      screenshots: screenshotEntries.map((shot) => shot.staged),
    });
  }

  let backupDir = null;
  const changes = [];
  let primaryError = null;
  try {
    // Pre-check destinations under the writer lock before moving any file.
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

    backupDir = await fs.mkdtemp(path.join(stage.dir, ".previous-"));

    for (const entry of entries) {
      await fs.mkdir(path.dirname(entry.dest), { recursive: true });
      const info = await fs.lstat(entry.dest).catch((error) => {
        if (error.code === "ENOENT") return null;
        throw error;
      });
      if (info && !info.isFile()) {
        throw new Error(`Expected a regular output file: ${entry.dest}`);
      }
      const file = isInsideDir(outDir, entry.dest)
        ? path.relative(outDir, entry.dest).split(path.sep).join("/")
        : entry.dest;
      const change = { file, staged: entry.staged, source: entry.staged, dest: entry.dest, backup: null, installed: false };
      if (info) {
        const backup = path.join(backupDir, `${changes.length}-${path.basename(entry.dest)}`);
        await backupFile(entry.dest, backup, fs);
        change.backup = backup;
      }
      changes.push(change);
      await moveFile(entry.staged, entry.dest, fs, {
        removeSource: "strict",
        onDestinationWritten: () => {
          change.installed = true;
        },
      });
    }
  } catch (error) {
    const { rollbackFailures, incompleteFiles, preservedBackupDir } =
      await rollbackPublishChanges(changes, { backupDir, fs, revertStep: "restore-staged" });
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
      outDir,
      stageDir: stage.dir,
      recordPath: stageVideoValid && stageRecordValid ? stage.recordPath : undefined,
      videoPath: stageVideoValid ? stage.recordingPath : undefined,
      screenshots: validScreenshots,
      backupDir: preservedBackupDir,
      rollbackErrors: rollbackFailures,
      incompleteFiles,
      partialStageFiles,
    });
  }

  await finalizePublish({
    lock,
    outDir,
    stageDir: stage.dir,
    stage: "save",
    cleanupStage: () => stage.cleanup({ strict: true, ...(hasExplicitFs ? { fs } : {}) }),
    publishFailure: primaryError,
  });

  return {
    recordingPath: destVideo,
    recordPath: destRecord,
    screenshots: screenshotEntries.map(({ dest }) => ({ kind: "screenshot", path: dest })),
  };
}
