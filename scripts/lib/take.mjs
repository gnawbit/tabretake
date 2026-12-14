import { lstat, mkdir, mkdtemp, open, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { commandError } from "./report.mjs";

export async function beginTake(outDir) {
  await mkdir(outDir, { recursive: true });
  return mkdtemp(path.join(outDir, ".tabretake-take-"));
}

const exportFile = /^(?:demo-(?:16x9|9x16)\.mp4|demo(?:-9x16)?\.gif|poster(?:-9x16)?\.png)$/;
const manifest = "last-success.json";
const reviewFile = /^(?:review(?:-9x16)?\.png|report\.json|embed\.md)$/;

// Keep unrelated files in --out (including --out .). The manifest is installed
// last, under the same writer lock as its artifacts. Roll back failed renames.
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
  const lockFile = path.join(outDir, ".tabretake-publish.lock");
  const lock = await open(lockFile, "wx").catch(error => {
    if (error.code === "EEXIST") throw commandError("OUTPUT_BUSY", "Another take is publishing to this output directory.");
    throw error;
  });
  const changes = [];
  try {
    let previous = [];
    try {
      previous = JSON.parse(await readFile(path.join(outDir, manifest), "utf8")).artifacts || [];
    } catch (error) { if (error.code !== "ENOENT") throw error; }
    const owned = new Set(previous.filter(item => ["review", "report", "embed"].includes(item.kind)).map(item => item.path));
    const obsolete = previous.map(item => item.path).filter(file =>
      (exportFile.test(file) || (reviewFile.test(file) && owned.has(file))) && !files.has(file));
    const backups = await mkdtemp(path.join(stage, ".previous-"));
    for (const file of [...new Set([...files, ...obsolete, manifest])]) {
      const dest = path.join(outDir, file);
      await mkdir(path.dirname(dest), { recursive: true });
      const info = await lstat(dest).catch(error => { if (error.code !== "ENOENT") throw error; });
      if (info && !info.isFile()) throw new Error(`Expected a regular output file: ${dest}`);
      if (info && reviewFile.test(file) && !owned.has(file) &&
          entries.some(entry => entry.path === file && entry.kind !== "screenshot")) {
        throw commandError("OUTPUT_CONFLICT", `Refusing to overwrite unrelated ${file}. Choose a different output directory.`);
      }
      const source = path.join(stage, file);
      const change = { dest, source };
      if (info) {
        const backup = path.join(backups, String(changes.length));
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
    for (const { dest, source, installed, backup } of changes.reverse()) {
      if (installed) await rename(dest, source);
      if (backup) await rename(backup, dest);
    }
    throw error;
  } finally {
    await lock.close();
    await rm(lockFile);
  }
  await rm(stage, { recursive: true, force: true });
  return entries.map(entry => ({ ...entry, path: path.join(outDir, entry.path) }));
}
