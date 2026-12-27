import { randomUUID } from "node:crypto";
import { lstat, open, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { commandError } from "./report.mjs";

export const LOCK_FILE_NAME = ".tabretake-publish.lock";
export const RECLAIM_LOCK_NAME = ".tabretake-publish.reclaim.lock";
const READ_RETRY_DELAY_MS = 30;
const MAX_READ_RETRIES = 3;
const MAX_ACQUIRE_ATTEMPTS = 4;

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function isProcessAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code === "ESRCH") return false;
    // EPERM or unknown errors mean the process may still exist; never treat as dead.
    return true;
  }
}

function parseLockMetadata(raw) {
  if (!raw || !raw.trim()) return null;
  try {
    const data = JSON.parse(raw);
    if (
      data &&
      typeof data === "object" &&
      !Array.isArray(data) &&
      Number.isInteger(data.pid) &&
      data.pid > 0 &&
      typeof data.host === "string" &&
      data.host.length > 0 &&
      typeof data.token === "string" &&
      data.token.length > 0
    ) {
      return data;
    }
  } catch {
    return null;
  }
  return null;
}

function isStaleMetadata(meta) {
  if (!meta) return false;
  if (meta.host !== os.hostname()) return false;
  if (meta.pid === process.pid) return false;
  return !isProcessAlive(meta.pid);
}

async function readLockFile(lockFile, retries = MAX_READ_RETRIES, { readFileFn = readFile, lstatFn = lstat } = {}) {
  for (let attempt = 0; attempt < retries; attempt += 1) {
    const linkInfo = await lstatFn(lockFile).catch((error) => {
      if (error.code === "ENOENT") return null;
      return { error };
    });
    if (linkInfo?.error) return { missing: false, meta: null, error: linkInfo.error };
    if (linkInfo && !linkInfo.isFile()) {
      // Never follow symlinks or treat directories at a lock path as absent or stale.
      return { missing: false, meta: null, nonRegular: true };
    }
    let raw;
    try {
      raw = await readFileFn(lockFile, "utf8");
    } catch (error) {
      if (error.code === "ENOENT") {
        const afterInfo = await lstatFn(lockFile).catch(() => null);
        if (afterInfo) return { missing: false, meta: null, nonRegular: true };
        return { missing: true, meta: null };
      }
      return { missing: false, meta: null, error };
    }
    const meta = parseLockMetadata(raw);
    if (meta) return { missing: false, meta };
    // A brand-new lock file may still be mid-write by an active holder.
    if (attempt + 1 < retries) await delay(READ_RETRY_DELAY_MS);
  }
  return { missing: false, meta: null };
}

function preflightOutputBusyError(resolvedOutDir, lockFile, meta, outFlag) {
  let hint;
  if (meta && meta.host === os.hostname()) {
    hint = `Process ${meta.pid} holds ${lockFile}. Wait for it to finish or pass a different ${outFlag} directory. No browser actions ran in this run.`;
  } else if (meta) {
    hint = `Lock ${lockFile} is held by host ${meta.host} (PID ${meta.pid}). Wait for it to finish, pass a different ${outFlag} directory, or remove it manually if that host is no longer publishing. No browser actions ran in this run.`;
  } else {
    hint = `Wait for the active publish to finish, pass a different ${outFlag} directory, or remove ${lockFile} manually if no TabRetake process is running. No browser actions ran in this run.`;
  }
  return commandError("OUTPUT_BUSY", "Another take is publishing to this output directory.", {
    stage: "preflight",
    hint,
    recovery: {
      actionsExecuted: false,
      targetOutputDir: resolvedOutDir,
    },
  });
}

function preflightReclaimBusyError(resolvedOutDir, reclaimFile, lockFile, outFlag) {
  return commandError(
    "OUTPUT_BUSY",
    "Another take is publishing or recovering the publish lock for this output directory.",
    {
      stage: "preflight",
      hint: `Wait for it to finish, pass a different ${outFlag} directory, or if no TabRetake process is running, remove ${reclaimFile} and ${lockFile} manually. No browser actions ran in this run.`,
      recovery: {
        actionsExecuted: false,
        targetOutputDir: resolvedOutDir,
      },
    },
  );
}

export async function preflightPublishLock(outDir, { fs, outFlag = "--out" } = {}) {
  const fileOps = {
    readFileFn: fs?.readFile || readFile,
    lstatFn: fs?.lstat || lstat,
  };
  const resolvedOutDir = path.resolve(outDir);
  const lockFile = path.join(resolvedOutDir, LOCK_FILE_NAME);
  const inspected = await readLockFile(lockFile, MAX_READ_RETRIES, fileOps);
  if (!inspected.missing && !isStaleMetadata(inspected.meta)) {
    throw preflightOutputBusyError(resolvedOutDir, lockFile, inspected.meta, outFlag);
  }
  // Never delete a stale lock during read-only preflight; leave atomic reclamation
  // to acquirePublishLock, and always respect an active or leftover reclaim lock
  // (including the brief window right after a reclaimer unlinks the stale main lock).
  const reclaimFile = path.join(resolvedOutDir, RECLAIM_LOCK_NAME);
  const reclaim = await readLockFile(reclaimFile, 1, fileOps);
  if (reclaim.missing) return;
  await delay(READ_RETRY_DELAY_MS);
  const recheckedReclaim = await readLockFile(reclaimFile, 1, fileOps);
  if (!recheckedReclaim.missing) {
    throw preflightReclaimBusyError(resolvedOutDir, reclaimFile, lockFile, outFlag);
  }
  // If the reclaimer just completed and acquired a fresh live lock, catch it now.
  const recheckedMain = await readLockFile(lockFile, MAX_READ_RETRIES, fileOps);
  if (!recheckedMain.missing && !isStaleMetadata(recheckedMain.meta)) {
    throw preflightOutputBusyError(resolvedOutDir, lockFile, recheckedMain.meta, outFlag);
  }
}

function outputBusyError(lockFile, meta) {
  let hint;
  if (meta && meta.host === os.hostname()) {
    hint = `Process ${meta.pid} holds ${lockFile}. Wait for it to finish before retrying.`;
  } else if (meta) {
    hint = `Lock ${lockFile} is held by host ${meta.host} (PID ${meta.pid}). Wait for it to finish or remove it manually if that host is no longer publishing.`;
  } else {
    hint = `Wait for the active publish to finish, or remove ${lockFile} manually if no TabRetake process is running.`;
  }
  return commandError("OUTPUT_BUSY", "Another take is publishing to this output directory.", { hint });
}

function reclaimBusyError(reclaimFile, lockFile) {
  return commandError(
    "OUTPUT_BUSY",
    "Another take is publishing or recovering the publish lock for this output directory.",
    {
      hint: `Wait for it to finish, or if no TabRetake process is running, remove ${reclaimFile} and ${lockFile} manually.`,
    },
  );
}

async function openExclusiveWithPayload(filePath, payload) {
  const existing = await lstat(filePath).catch((error) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (existing) {
    throw Object.assign(new Error(`Lock file already exists: ${filePath}`), { code: "EEXIST" });
  }
  const handle = await open(filePath, "wx");
  let handleInfo = null;
  try {
    handleInfo = await handle.stat({ bigint: true });
    if (!handleInfo.isFile()) {
      throw Object.assign(new Error(`Lock file is not a regular file: ${filePath}`), { code: "EEXIST" });
    }
    await handle.writeFile(JSON.stringify(payload) + "\n", "utf8");
    return handle;
  } catch (error) {
    await handle.close().catch(() => {});
    if (handleInfo) {
      const currentInfo = await lstat(filePath, { bigint: true }).catch(() => null);
      if (
        currentInfo &&
        currentInfo.isFile() &&
        (!handleInfo.ino || (currentInfo.dev === handleInfo.dev && currentInfo.ino === handleInfo.ino))
      ) {
        await rm(filePath, { force: true }).catch(() => {});
      }
    }
    throw error;
  }
}

async function removeIfOwned(filePath, expectedToken) {
  const current = await readLockFile(filePath, 1);
  if (current.missing) return;
  if (current.error) throw current.error;
  if (current.meta && current.meta.token === expectedToken) {
    try {
      await rm(filePath);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
}

async function tryReclaimStaleLock(outDir, lockFile, staleMeta) {
  const reclaimFile = path.join(outDir, RECLAIM_LOCK_NAME);
  const reclaimPayload = {
    pid: process.pid,
    host: os.hostname(),
    token: randomUUID(),
    createdAt: Date.now(),
  };

  let reclaimHandle = null;
  try {
    reclaimHandle = await openExclusiveWithPayload(reclaimFile, reclaimPayload);
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    // Never auto-delete an existing reclaim lock; wait briefly for an active reclaimer
    // to finish, and otherwise fail conservatively with explicit manual cleanup paths.
    await delay(READ_RETRY_DELAY_MS);
    const existing = await readLockFile(reclaimFile, 1);
    if (existing.missing) return false;
    throw reclaimBusyError(reclaimFile, lockFile);
  }

  try {
    const current = await readLockFile(lockFile, 1);
    if (current.missing) return true;
    if (
      !current.meta ||
      current.meta.token !== staleMeta.token ||
      current.meta.pid !== staleMeta.pid ||
      !isStaleMetadata(current.meta)
    ) {
      // Another live process replaced the lock before we reclaimed it; never touch it.
      return false;
    }
    try {
      await rm(lockFile);
    } catch (error) {
      if (error.code === "ENOENT") return true;
      throw commandError("OUTPUT_BUSY", `Could not clear stale publish lock at ${lockFile}: ${error.message}`, {
        hint: `Remove ${lockFile} manually and retry.`,
        cause: error,
      });
    }
    return true;
  } finally {
    await reclaimHandle.close().catch(() => {});
    await removeIfOwned(reclaimFile, reclaimPayload.token).catch(() => {});
  }
}

export async function acquirePublishLock(outDir) {
  const lockFile = path.join(outDir, LOCK_FILE_NAME);
  const reclaimFile = path.join(outDir, RECLAIM_LOCK_NAME);
  const payload = {
    pid: process.pid,
    host: os.hostname(),
    token: randomUUID(),
    createdAt: Date.now(),
  };

  let lastMeta = null;
  for (let attempt = 0; attempt < MAX_ACQUIRE_ATTEMPTS; attempt += 1) {
    const activeReclaim = await readLockFile(reclaimFile, 1);
    if (!activeReclaim.missing) {
      await delay(READ_RETRY_DELAY_MS);
      const recheckedReclaim = await readLockFile(reclaimFile, 1);
      if (!recheckedReclaim.missing) {
        throw reclaimBusyError(reclaimFile, lockFile);
      }
    }
    let handle;
    try {
      handle = await openExclusiveWithPayload(lockFile, payload);
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      const inspected = await readLockFile(lockFile);
      if (inspected.missing) continue;
      lastMeta = inspected.meta;
      if (!isStaleMetadata(inspected.meta)) {
        throw outputBusyError(lockFile, inspected.meta);
      }
      await tryReclaimStaleLock(outDir, lockFile, inspected.meta);
      continue;
    }

    let released = false;
    return {
      lockFile,
      token: payload.token,
      async release() {
        if (released) return;
        released = true;
        let closeError = null;
        try {
          await handle.close();
        } catch (error) {
          closeError = error;
        }
        // Only remove the lock file if it still contains our exact token.
        await removeIfOwned(lockFile, payload.token);
        if (closeError) throw closeError;
      },
    };
  }

  throw outputBusyError(lockFile, lastMeta);
}
