import { mkdir, mkdtemp } from "node:fs/promises";
import path from "node:path";
import {
  EXPORT_FILE_RE,
  MANIFEST_FILE,
  REVIEW_FILES,
  normalizeKeyCase,
  readPreviousManifest,
} from "./output-paths.mjs";
import { acquirePublishLock } from "./publish-lock.mjs";
import {
  backupFile,
  createFsOps,
  defaultFsOps,
  finalizePublish,
  formatIncompleteRollbackNotes,
  moveFile,
  rollbackPublishChanges,
} from "./publish-transaction.mjs";
import { commandError } from "./report.mjs";

export async function beginTake(outDir) {
  await mkdir(outDir, { recursive: true });
  return mkdtemp(path.join(outDir, ".tabretake-take-"));
}

const exportFile = EXPORT_FILE_RE;
const manifest = MANIFEST_FILE;
const reviewFiles = REVIEW_FILES;

async function previousTake(outDir, fs) {
  return readPreviousManifest(outDir, fs);
}

function outputConflict(file) {
  return commandError("OUTPUT_CONFLICT", `Refusing to overwrite unrelated ${file}. Choose a different output directory.`);
}

async function inspectTakeDestination(dest, file, owned, entries, fs) {
  const info = await fs.lstat(dest).catch((error) => {
    if (error.code !== "ENOENT") throw error;
    return null;
  });
  if (info && !info.isFile()) throw new Error(`Expected a regular output file: ${dest}`);
  if (info && reviewFiles.has(file) && !owned.has(file) &&
      entries.some((entry) => entry.path === file && entry.kind !== "screenshot")) {
    throw outputConflict(file);
  }
  return info;
}

// Keep unrelated files in --out (including --out .). The manifest is installed
// last, under the same writer lock as its artifacts. Roll back failed moves
// on a best-effort basis without deleting unrecovered backups.
export async function publishTake(
  stage,
  outDir,
  artifacts,
  { fs: fsOverride, acquireLock = acquirePublishLock } = {},
) {
  const fs = fsOverride && fsOverride !== defaultFsOps ? createFsOps(fsOverride) : defaultFsOps;
  const entries = artifacts.map((artifact) => {
    const file = path.relative(stage, artifact.path);
    if (!file || file === ".." || file.startsWith(".." + path.sep) || path.isAbsolute(file)) {
      throw new Error("Take artifacts must be inside the output directory.");
    }
    return { ...artifact, path: file.split(path.sep).join("/") };
  });
  const seenArtifactKeys = new Set();
  for (const entry of entries) {
    const key = normalizeKeyCase(entry.path);
    if (seenArtifactKeys.has(key)) {
      throw commandError(
        "OUTPUT_CONFLICT",
        `Multiple take artifacts target the same output path (${entry.path}). Rename conflicting screenshots or outputs.`,
      );
    }
    seenArtifactKeys.add(key);
  }
  const files = new Set(entries.map((entry) => entry.path));
  for (const asset of await fs.readdir(path.join(stage, "assets"))) files.add("assets/" + asset);
  const fileKeys = new Set([...files].map(normalizeKeyCase));
  await fs.writeFile(path.join(stage, manifest), JSON.stringify({ artifacts: entries }, null, 2) + "\n", { flag: "wx" });
  const lock = await acquireLock(outDir);
  const changes = [];
  let backups = null;
  let publishFailure = null;
  try {
    const { previous, owned } = await previousTake(outDir, fs);
    const obsolete = previous.map((item) => item.path).filter((file) =>
      (exportFile.test(file) || (reviewFiles.has(file) && owned.has(file))) && !fileKeys.has(normalizeKeyCase(file)));
    const targets = [...new Set([...files, ...obsolete, manifest])];

    // Pre-check destinations under the writer lock before mutating outDir.
    for (const file of targets) {
      await inspectTakeDestination(path.join(outDir, file), file, owned, entries, fs);
    }

    backups = await fs.mkdtemp(path.join(stage, ".previous-"));
    for (const file of targets) {
      const dest = path.join(outDir, file);
      await fs.mkdir(path.dirname(dest), { recursive: true });
      const info = await inspectTakeDestination(dest, file, owned, entries, fs);
      const source = path.join(stage, file);
      const change = { file, dest, source, backup: null, installed: false };
      if (info) {
        const backup = path.join(backups, file);
        await fs.mkdir(path.dirname(backup), { recursive: true });
        await backupFile(dest, backup, fs);
        change.backup = backup;
      }
      changes.push(change);
      if (files.has(file) || file === manifest) {
        await moveFile(source, dest, fs, {
          removeSource: "strict",
          onDestinationWritten: () => {
            change.installed = true;
          },
        });
      }
    }
  } catch (error) {
    const { rollbackFailures, unrecoveredBackups, incompleteFiles, preservedBackupDir } =
      await rollbackPublishChanges(changes, { backupDir: backups, fs, revertStep: "revert-new" });
    if (rollbackFailures.length > 0) {
      const detailNotes = formatIncompleteRollbackNotes({ backupDir: preservedBackupDir, incompleteFiles });
      const summaryParts = [];
      if (unrecoveredBackups.length > 0) {
        summaryParts.push(`${unrecoveredBackups.length} backup file(s) remain preserved at ${preservedBackupDir}`);
      }
      const unrolledCount = incompleteFiles.filter((item) => item.source).length;
      if (unrolledCount > 0) {
        summaryParts.push(`${unrolledCount} output file(s) could not be reverted from ${outDir}`);
      }
      const summary = summaryParts.join("; ") || `${rollbackFailures.length} file(s) could not be reverted cleanly`;
      const guidance = preservedBackupDir
        ? `Restore the preserved backup file(s) from ${preservedBackupDir} into ${outDir} and inspect stage directory ${stage}; do not automatically replay browser actions or overwrite the preserved files.`
        : `Inspect ${outDir} and stage directory ${stage} manually; do not automatically replay browser actions or overwrite the preserved files.`;
      publishFailure = commandError(
        "PUBLISH_ROLLBACK_FAILED",
        `Publish failed (${error.message}) and rollback did not fully complete: ${summary}.`,
        {
          hint: [...detailNotes, guidance].join(" "),
          preserveStage: true,
          stage: "render",
          recovery: {
            outputDir: outDir,
            ...(preservedBackupDir ? { backupDir: preservedBackupDir } : {}),
            stageDir: stage,
            files: incompleteFiles,
          },
          cause: error,
        },
      );
    } else {
      publishFailure = error;
    }
  }

  await finalizePublish({
    lock,
    outDir,
    stageDir: stage,
    stage: "render",
    cleanupStage: () => fs.rm(stage, { recursive: true, force: true }),
    publishFailure,
  });

  return entries.map((entry) => ({ ...entry, path: path.join(outDir, entry.path) }));
}
