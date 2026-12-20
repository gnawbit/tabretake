import { lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { acquirePublishLock } from "./publish-lock.mjs";
import { commandError } from "./report.mjs";

export async function beginTake(outDir) {
  await mkdir(outDir, { recursive: true });
  return mkdtemp(path.join(outDir, ".tabretake-take-"));
}

const exportFile = /^(?:demo-(?:16x9|9x16)\.mp4|demo(?:-9x16)?\.gif|poster(?:-9x16)?\.png)$/;
const manifest = "last-success.json";
const reviewFiles = new Set(["review.png", "review-9x16.png", "report.json", "embed.md"]);

async function previousTake(outDir) {
  let previous = [];
  try {
    previous = JSON.parse(await readFile(path.join(outDir, manifest), "utf8")).artifacts || [];
  } catch (error) { if (error.code !== "ENOENT") throw error; }
  const owned = new Set(previous.filter(item => ["review", "report", "embed"].includes(item.kind)).map(item => item.path));
  return { previous, owned };
}

function outputConflict(file) {
  return commandError("OUTPUT_CONFLICT", `Refusing to overwrite unrelated ${file}. Choose a different output directory.`);
}

async function sameOutputPath(dest, input) {
  const resolvedDest = path.resolve(dest);
  const resolvedInput = path.resolve(input);
  if (path.relative(resolvedDest, resolvedInput) === "") return true;
  const [destStat, inputStat] = await Promise.all([
    stat(resolvedDest).catch(() => null),
    stat(resolvedInput).catch(() => null),
  ]);
  return Boolean(destStat && inputStat && destStat.dev === inputStat.dev && destStat.ino === inputStat.ino);
}

// Fail before opening a browser or rendering if an input would be overwritten by take outputs.
export async function checkTakeInputConflicts(outDir, inputs, { writesRecord = false } = {}) {
  const reserved = writesRecord ? ["record.json", manifest] : [manifest];
  for (const file of reserved) {
    const dest = path.join(outDir, file);
    for (const input of inputs) {
      if (input && await sameOutputPath(dest, input)) {
        throw commandError(
          "OUTPUT_CONFLICT",
          `The story or config input uses ${file}, which would be overwritten by this take. Rename it or choose a different --out directory.`,
        );
      }
    }
  }
}

// Fail before repeating app actions. publishTake rechecks ownership under the writer lock.
export async function checkReadmeOutputs(outDir, vertical, inputs) {
  const { owned } = await previousTake(outDir);
  for (const file of reviewFiles) {
    if (!vertical && file === "review-9x16.png") continue;
    const dest = path.join(outDir, file);
    for (const input of inputs) {
      if (input && await sameOutputPath(dest, input)) {
        throw commandError("OUTPUT_CONFLICT", `The story or a screenshot uses ${file}. Rename it before exporting README assets.`);
      }
    }
    const info = await lstat(dest).catch(error => { if (error.code !== "ENOENT") throw error; });
    if (info && (!info.isFile() || !owned.has(file))) throw outputConflict(file);
  }
}

// Keep unrelated files in --out (including --out .). The manifest is installed
// last, under the same writer lock as its artifacts. Roll back failed renames
// on a best-effort basis without deleting unrecovered backups.
export async function publishTake(stage, outDir, artifacts) {
  const entries = artifacts.map(artifact => {
    const file = path.relative(stage, artifact.path);
    if (!file || file === ".." || file.startsWith(".." + path.sep) || path.isAbsolute(file)) {
      throw new Error("Take artifacts must be inside the output directory.");
    }
    return { ...artifact, path: file.split(path.sep).join("/") };
  });
  const files = new Set(entries.map(entry => entry.path));
  for (const asset of await readdir(path.join(stage, "assets"))) files.add("assets/" + asset);
  await writeFile(path.join(stage, manifest), JSON.stringify({ artifacts: entries }, null, 2) + "\n", { flag: "wx" });
  const lock = await acquirePublishLock(outDir);
  const changes = [];
  let backups = null;
  let publishFailure = null;
  try {
    const { previous, owned } = await previousTake(outDir);
    const obsolete = previous.map(item => item.path).filter(file =>
      (exportFile.test(file) || (reviewFiles.has(file) && owned.has(file))) && !files.has(file));
    backups = await mkdtemp(path.join(stage, ".previous-"));
    for (const file of [...new Set([...files, ...obsolete, manifest])]) {
      const dest = path.join(outDir, file);
      await mkdir(path.dirname(dest), { recursive: true });
      const info = await lstat(dest).catch(error => { if (error.code !== "ENOENT") throw error; });
      if (info && !info.isFile()) throw new Error(`Expected a regular output file: ${dest}`);
      if (info && reviewFiles.has(file) && !owned.has(file) &&
          entries.some(entry => entry.path === file && entry.kind !== "screenshot")) {
        throw outputConflict(file);
      }
      const source = path.join(stage, file);
      const change = { file, dest, source };
      if (info) {
        const backup = path.join(backups, file);
        await mkdir(path.dirname(backup), { recursive: true });
        await rename(dest, backup);
        change.backup = backup;
      }
      changes.push(change);
      if (files.has(file) || file === manifest) {
        await rename(source, dest);
        change.installed = true;
      }
    }
  } catch (error) {
    const rollbackFailures = [];
    const unrecoveredBackups = [];
    for (const { file, dest, source, installed, backup } of changes.reverse()) {
      if (installed) {
        try {
          await rename(dest, source);
        } catch (rollbackError) {
          rollbackFailures.push({ file, step: "revert-new", dest, error: rollbackError });
        }
      }
      if (backup) {
        try {
          await rename(backup, dest);
        } catch (rollbackError) {
          rollbackFailures.push({ file, step: "restore-backup", dest, backup, error: rollbackError });
          unrecoveredBackups.push({ file, dest, backup });
        }
      }
    }
    if (rollbackFailures.length > 0) {
      const summary = unrecoveredBackups.length
        ? `${unrecoveredBackups.length} backup file(s) could not be restored and remain preserved at ${backups}`
        : `${rollbackFailures.length} file(s) could not be reverted cleanly; staged files remain at ${stage}`;
      const recoveryHint = unrecoveredBackups.length
        ? `Copy the preserved backup file(s) from ${backups} back into ${outDir} to restore the previous take: ${unrecoveredBackups.map(item => item.file).join(", ")}.`
        : `Inspect ${outDir}, backup directory ${backups}, and stage directory ${stage} before retrying.`;
      publishFailure = commandError(
        "PUBLISH_ROLLBACK_FAILED",
        `Publish failed (${error.message}) and rollback did not fully complete: ${summary}.`,
        {
          hint: recoveryHint,
          preserveStage: true,
          stage: "render",
          recovery: {
            backupDir: backups,
            stageDir: stage,
            files: unrecoveredBackups.map(({ file, dest, backup }) => ({ file, dest, backup })),
          },
          cause: error,
        },
      );
    } else {
      if (backups) await rm(backups, { recursive: true, force: true }).catch(() => {});
      publishFailure = error;
    }
  }

  const cleanupFailures = [];
  try {
    await lock.release();
  } catch (cleanupError) {
    cleanupFailures.push({ path: lock.lockFile, error: cleanupError });
  }

  if (publishFailure) {
    if (cleanupFailures.length > 0) {
      const note = `Also failed to release publish lock at ${lock.lockFile}: ${cleanupFailures[0].error.message}`;
      publishFailure.hint = [publishFailure.hint, note].filter(Boolean).join("\n");
    }
    throw publishFailure;
  }

  try {
    await rm(stage, { recursive: true, force: true });
  } catch (cleanupError) {
    cleanupFailures.push({ path: stage, error: cleanupError });
  }

  if (cleanupFailures.length > 0) {
    const leftoverPaths = cleanupFailures.map((item) => item.path);
    const reasons = cleanupFailures.map((item) => `${item.path}: ${item.error.message}`).join("; ");
    throw commandError(
      "OUTPUT_CLEANUP_FAILED",
      `Published take to ${outDir}, but failed to clean up temporary output files (${reasons}).`,
      {
        hint: `The new take is already published in ${outDir}. Remove the leftover path(s) manually before the next run: ${leftoverPaths.join(", ")}.`,
        published: true,
        preserveStage: true,
        stage: "render",
        recovery: {
          outputDir: outDir,
          leftoverPaths,
        },
      },
    );
  }

  return entries.map(entry => ({ ...entry, path: path.join(outDir, entry.path) }));
}
