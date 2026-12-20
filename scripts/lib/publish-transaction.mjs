import { randomUUID } from "node:crypto";
import { copyFile, lstat, mkdir, mkdtemp, readdir, readFile, readlink, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { commandError } from "./report.mjs";

export const defaultFsOps = {
  copyFile: (...args) => copyFile(...args),
  lstat: (...args) => lstat(...args),
  mkdir: (...args) => mkdir(...args),
  mkdtemp: (...args) => mkdtemp(...args),
  readdir: (...args) => readdir(...args),
  readFile: (...args) => readFile(...args),
  readlink: (...args) => readlink(...args),
  realpath: (...args) => realpath(...args),
  rename: (...args) => rename(...args),
  rm: (...args) => rm(...args),
  stat: (...args) => stat(...args),
  writeFile: (...args) => writeFile(...args),
};

export function createFsOps(overrides) {
  return overrides ? { ...defaultFsOps, ...overrides } : defaultFsOps;
}

export async function moveFile(
  from,
  to,
  fs = defaultFsOps,
  { removeSource = "strict", onDestinationWritten } = {},
) {
  try {
    await fs.rename(from, to);
    onDestinationWritten?.();
  } catch (error) {
    if (error.code !== "EXDEV") throw error;
    const tmp = path.join(path.dirname(to), `.${path.basename(to)}.${randomUUID()}.tmp`);
    try {
      await fs.copyFile(from, tmp);
      await fs.rename(tmp, to);
      onDestinationWritten?.();
    } catch (copyErr) {
      await fs.rm(tmp, { force: true }).catch(() => {});
      throw copyErr;
    }
    try {
      await fs.rm(from, { force: true });
    } catch (rmErr) {
      if (removeSource === "strict" && rmErr.code !== "ENOENT") throw rmErr;
    }
  }
}

export async function backupFile(dest, backup, fs = defaultFsOps) {
  let backupWritten = false;
  try {
    await moveFile(dest, backup, fs, {
      removeSource: "strict",
      onDestinationWritten: () => {
        backupWritten = true;
      },
    });
  } catch (error) {
    if (backupWritten) {
      await fs.rm(backup, { force: true }).catch(() => {});
    }
    throw error;
  }
}

export async function rollbackPublishChanges(
  changes,
  { backupDir = null, fs = defaultFsOps, revertStep = "revert-new" } = {},
) {
  const rollbackFailures = [];
  const unrecoveredBackups = [];
  const incompleteFiles = [];

  for (const change of [...changes].reverse()) {
    let revertFailed = false;
    if (change.installed) {
      try {
        await moveFile(change.dest, change.source, fs, { removeSource: "strict" });
        change.installed = false;
      } catch (rollbackError) {
        revertFailed = true;
        rollbackFailures.push({
          file: change.file,
          step: revertStep,
          dest: change.dest,
          source: change.source,
          ...(change.backup ? { backup: change.backup } : {}),
          error: rollbackError,
        });
      }
    }

    if (change.backup && !change.installed) {
      try {
        await moveFile(change.backup, change.dest, fs, { removeSource: "best-effort" });
      } catch (rollbackError) {
        rollbackFailures.push({
          file: change.file,
          step: "restore-backup",
          dest: change.dest,
          backup: change.backup,
          error: rollbackError,
        });
        const entry = {
          file: change.file,
          dest: change.dest,
          backup: change.backup,
          step: "restore-backup",
        };
        unrecoveredBackups.push(entry);
        incompleteFiles.push(entry);
      }
    } else if (change.backup && change.installed) {
      // Never clobber an unrolled output at dest with its backup; keep both intact and report both paths.
      const entry = {
        file: change.file,
        dest: change.dest,
        backup: change.backup,
        source: change.source,
        step: revertStep,
      };
      unrecoveredBackups.push(entry);
      incompleteFiles.push(entry);
    } else if (revertFailed) {
      incompleteFiles.push({
        file: change.file,
        dest: change.dest,
        source: change.source,
        step: revertStep,
      });
    }
  }

  const preservedBackupDir = backupDir && unrecoveredBackups.length > 0 ? backupDir : null;
  if (backupDir && !preservedBackupDir) {
    await fs.rm(backupDir, { recursive: true, force: true }).catch(() => {});
  }

  return {
    rollbackFailures,
    unrecoveredBackups,
    incompleteFiles,
    preservedBackupDir,
  };
}

export function formatIncompleteRollbackNotes({ backupDir, incompleteFiles = [] }) {
  const notes = [];
  const withBackups = incompleteFiles.filter((item) => item.backup);
  const unrolled = incompleteFiles.filter((item) => item.source);
  if (withBackups.length > 0) {
    const mappings = withBackups.map((item) => `${item.backup} -> ${item.dest}`).join(", ");
    notes.push(`Preserved backup file(s) in ${backupDir}: ${mappings}.`);
  }
  if (unrolled.length > 0) {
    const destPaths = unrolled.map((item) => item.dest).join(", ");
    notes.push(`Unrolled output path(s) still at destination: ${destPaths}.`);
  }
  return notes;
}

export async function finalizePublish({
  lock,
  outDir,
  stageDir,
  stage,
  cleanupStage,
  publishFailure = null,
}) {
  const cleanupFailures = [];
  try {
    await lock.release();
  } catch (cleanupError) {
    cleanupFailures.push({ path: lock.lockFile, error: cleanupError });
  }

  if (publishFailure) {
    if (cleanupFailures.length > 0) {
      const note = `Also failed to release publish lock at ${lock.lockFile} (${cleanupFailures[0].error.message}); remove it manually if no TabRetake process is running.`;
      publishFailure.hint = [publishFailure.hint, note].filter(Boolean).join("\n");
    }
    throw publishFailure;
  }

  try {
    await cleanupStage();
  } catch (cleanupError) {
    cleanupFailures.push({ path: stageDir, error: cleanupError });
  }

  if (cleanupFailures.length > 0) {
    const leftoverPaths = cleanupFailures.map((item) => item.path);
    const reasons = cleanupFailures.map((item) => `${item.path}: ${item.error.message}`).join("; ");
    throw commandError(
      "OUTPUT_CLEANUP_FAILED",
      `Published outputs to ${outDir}, but failed to clean up temporary output files (${reasons}).`,
      {
        hint: `The new outputs are already published in ${outDir}. Remove the leftover path(s) manually before the next run: ${leftoverPaths.join(", ")}.`,
        published: true,
        preserveStage: true,
        stage,
        recovery: {
          outputDir: outDir,
          leftoverPaths,
        },
        cause: cleanupFailures[0].error,
      },
    );
  }
}
