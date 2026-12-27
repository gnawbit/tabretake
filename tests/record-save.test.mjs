import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { copyFile, link, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { pathsReferToSameFile, preflightOutputConflicts } from "../scripts/lib/output-paths.mjs";
import { acquirePublishLock } from "../scripts/lib/publish-lock.mjs";
import { createRecordStage, publishRecordStage, stageRecordJsonFile, stageVideoFile } from "../scripts/lib/record-save.mjs";
import { errorReport } from "../scripts/lib/report.mjs";
import { executeRecord } from "../scripts/record.mjs";

const exec = promisify(execFile);
const cli = fileURLToPath(new URL("../bin/tabretake.mjs", import.meta.url));
const silentReporter = { log() {}, warn() {} };

async function startFixtureServer(t) {
  let visits = 0;
  const server = createServer((_req, res) => {
    visits += 1;
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.end(`<!doctype html>
      <title>Record Save Fixture</title>
      <button id="go" onclick="document.getElementById('status').textContent='Done'">Go</button>
      <div id="status">Idle</div>`);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return {
    url: `http://127.0.0.1:${server.address().port}/`,
    getVisits: () => visits,
  };
}

async function listFilesRecursive(dir) {
  const found = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) found.push(...await listFilesRecursive(full));
    else found.push(full);
  }
  return found;
}

test("failing standalone record preserves existing screenshots, video, and timeline", { timeout: 90000 }, async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "tabretake-recsave-item1-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { url } = await startFixtureServer(t);

  const outDir = path.join(dir, "out");
  await mkdir(path.join(outDir, "shots"), { recursive: true });
  await writeFile(path.join(outDir, "shots", "hero.png"), "OLD_SCREENSHOT_BYTES");
  await writeFile(path.join(outDir, "recording.webm"), "OLD_VIDEO_BYTES");
  await writeFile(path.join(outDir, "record.json"), JSON.stringify({ old: true }));

  const storyPath = path.join(dir, "story.json");
  await writeFile(storyPath, JSON.stringify({
    url,
    viewport: { width: 480, height: 320 },
    initialWait: 0,
    tail: 50,
    steps: [
      { action: "click", selector: "#go", pause: 0 },
      { action: "screenshot", file: "shots/hero.png" },
      { action: "click", selector: "#does-not-exist", timeout: 180, pause: 0 },
    ],
  }));

  await assert.rejects(
    executeRecord({ config: storyPath, out: outDir }, { reporter: silentReporter }),
    (error) => {
      assert.equal(error.code, "TARGET_NOT_FOUND");
      assert.equal(error.diagnostics?.snapshotPath, path.join(outDir, "diagnostics", "step-3-snapshot.txt"));
      assert.equal(error.diagnostics?.screenshotPath, path.join(outDir, "diagnostics", "step-3-failure.png"));
      return true;
    },
  );

  assert.equal(await readFile(path.join(outDir, "shots", "hero.png"), "utf8"), "OLD_SCREENSHOT_BYTES");
  assert.equal(await readFile(path.join(outDir, "recording.webm"), "utf8"), "OLD_VIDEO_BYTES");
  assert.deepEqual(JSON.parse(await readFile(path.join(outDir, "record.json"), "utf8")), { old: true });
  const leftoverStages = (await readdir(outDir)).filter((name) => name.startsWith(".tabretake-"));
  assert.deepEqual(leftoverStages, [], "failed step must clean up incomplete staging directories");
});

test("real filesystem failure on record.json or recording.webm never corrupts old video or deletes raw recording", { timeout: 90000 }, async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "tabretake-recsave-item2os-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { url } = await startFixtureServer(t);

  const storyPath = path.join(dir, "story.json");
  await writeFile(storyPath, JSON.stringify({
    url,
    viewport: { width: 480, height: 320 },
    initialWait: 0,
    tail: 50,
    steps: [{ action: "click", selector: "#go", pause: 0 }],
  }));

  // Real EISDIR when record.json path is a directory -> old recording.webm must stay intact & new recording preserved!
  const outBlockedJson = path.join(dir, "out-blocked-json");
  await mkdir(path.join(outBlockedJson, "record.json"), { recursive: true });
  await writeFile(path.join(outBlockedJson, "recording.webm"), "OLD_VIDEO_INTACT");

  let jsonBlockedErr;
  await assert.rejects(
    executeRecord({ config: storyPath, out: outBlockedJson }, { reporter: silentReporter }),
    (error) => {
      jsonBlockedErr = error;
      return true;
    },
  );
  assert.equal(await readFile(path.join(outBlockedJson, "recording.webm"), "utf8"), "OLD_VIDEO_INTACT",
    "old recording.webm must not be overwritten when record.json cannot be saved");
  const preservedAfterJsonErr = (await listFilesRecursive(outBlockedJson)).filter(
    (file) => file.endsWith(".webm") && file !== path.join(outBlockedJson, "recording.webm"),
  );
  assert.ok(preservedAfterJsonErr.length >= 1, "new recorded video must be preserved when record.json save fails");
  assert.ok((await stat(preservedAfterJsonErr[0])).size > 100);
  assert.ok(`${jsonBlockedErr.message}\n${jsonBlockedErr.hint}`.includes(path.dirname(preservedAfterJsonErr[0])));

  // Real EISDIR when recording.webm path is a directory -> raw video must NOT be deleted!
  const outBlockedVideo = path.join(dir, "out-blocked-video");
  await mkdir(path.join(outBlockedVideo, "recording.webm"), { recursive: true });
  let videoBlockedErr;
  await assert.rejects(
    executeRecord({ config: storyPath, out: outBlockedVideo }, { reporter: silentReporter }),
    (error) => {
      videoBlockedErr = error;
      return true;
    },
  );
  const preservedAfterVideoErr = (await listFilesRecursive(outBlockedVideo)).filter((file) => file.endsWith(".webm"));
  assert.ok(preservedAfterVideoErr.length >= 1, "raw video must be preserved when recording.webm target cannot be replaced");
  assert.ok((await stat(preservedAfterVideoErr[0])).size > 100);
  assert.ok(`${videoBlockedErr.message}\n${videoBlockedErr.hint}`.includes(path.dirname(preservedAfterVideoErr[0])));
});

test("copyFile and record.json failures preserve old outputs and recoverable new media across standalone and run takeDir", { timeout: 120000 }, async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "tabretake-recsave-item2a-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { url } = await startFixtureServer(t);

  const storyPath = path.join(dir, "story.json");
  await writeFile(storyPath, JSON.stringify({
    url,
    viewport: { width: 480, height: 320 },
    initialWait: 0,
    tail: 50,
    steps: [
      { action: "click", selector: "#go", pause: 0 },
      { action: "screenshot", file: "shot.png" },
    ],
  }));

  // 2a-1: Standalone copyFile failure mid-stream -> old outputs untouched, raw video preserved & reported.
  const outCopyFail = path.join(dir, "out-copy-fail");
  await mkdir(outCopyFail, { recursive: true });
  await writeFile(path.join(outCopyFail, "recording.webm"), "OLD_VIDEO");
  await writeFile(path.join(outCopyFail, "record.json"), JSON.stringify({ version: "old" }));
  await writeFile(path.join(outCopyFail, "shot.png"), "OLD_SHOT");

  let copyErr;
  await assert.rejects(
    executeRecord({ config: storyPath, out: outCopyFail }, {
      reporter: silentReporter,
      fsOps: {
        async copyFile(_src, dest) {
          await writeFile(dest, "PARTIAL");
          throw Object.assign(new Error("Simulated disk full during copyFile"), { code: "ENOSPC" });
        },
      },
    }),
    (error) => {
      copyErr = error;
      return true;
    },
  );
  assert.equal(copyErr.code, "RECORD_SAVE_FAILED");
  assert.equal(await readFile(path.join(outCopyFail, "recording.webm"), "utf8"), "OLD_VIDEO");
  assert.deepEqual(JSON.parse(await readFile(path.join(outCopyFail, "record.json"), "utf8")), { version: "old" });
  assert.equal(await readFile(path.join(outCopyFail, "shot.png"), "utf8"), "OLD_SHOT");
  const preservedRaw = (await listFilesRecursive(outCopyFail)).filter(
    (file) => file.endsWith(".webm") && file !== path.join(outCopyFail, "recording.webm"),
  );
  assert.ok(preservedRaw.length >= 1, "raw Playwright video must be preserved when copyFile fails");
  assert.ok((await stat(preservedRaw[0])).size > 0, "preserved raw video must be non-empty");
  assert.ok(`${copyErr.message}\n${copyErr.hint}`.includes(preservedRaw[0]), "error must report exact preserved raw video path");

  // 2a-2: Standalone record.json write failure -> old outputs untouched, staged video + screenshot preserved.
  const outJsonFail = path.join(dir, "out-json-fail");
  await mkdir(outJsonFail, { recursive: true });
  await writeFile(path.join(outJsonFail, "recording.webm"), "OLD_VIDEO");
  await writeFile(path.join(outJsonFail, "record.json"), JSON.stringify({ version: "old" }));
  await writeFile(path.join(outJsonFail, "shot.png"), "OLD_SHOT");

  let writeErr;
  await assert.rejects(
    executeRecord({ config: storyPath, out: outJsonFail }, {
      reporter: silentReporter,
      fsOps: {
        async writeFile(file, data, options) {
          if (path.basename(file).includes("record.json")) {
            throw Object.assign(new Error("Simulated write failure for record.json"), { code: "EIO" });
          }
          return writeFile(file, data, options);
        },
      },
    }),
    (error) => {
      writeErr = error;
      return true;
    },
  );
  assert.equal(writeErr.code, "RECORD_SAVE_FAILED");
  assert.equal(await readFile(path.join(outJsonFail, "recording.webm"), "utf8"), "OLD_VIDEO");
  assert.deepEqual(JSON.parse(await readFile(path.join(outJsonFail, "record.json"), "utf8")), { version: "old" });
  assert.equal(await readFile(path.join(outJsonFail, "shot.png"), "utf8"), "OLD_SHOT");
  const stagedVideos = (await listFilesRecursive(outJsonFail)).filter(
    (file) => file.endsWith("recording.webm") && file !== path.join(outJsonFail, "recording.webm"),
  );
  assert.equal(stagedVideos.length, 1, "staged complete video must be preserved when record.json write fails");
  assert.ok((await stat(stagedVideos[0])).size > 100);
  assert.ok(`${writeErr.message}\n${writeErr.hint}`.includes(path.dirname(stagedVideos[0])));

  // 2a-3: Run mode (confineScreenshots: true, isolated takeDir) copyFile failure preserves raw video in takeDir.
  const takeDir = await mkdtemp(path.join(dir, ".tabretake-take-"));
  let runCopyErr;
  await assert.rejects(
    executeRecord({ config: storyPath, out: takeDir }, {
      reporter: silentReporter,
      confineScreenshots: true,
      fsOps: {
        async copyFile(_src, dest) {
          await writeFile(dest, "PARTIAL");
          throw Object.assign(new Error("Simulated copyFile failure under run"), { code: "ENOSPC" });
        },
      },
    }),
    (error) => {
      runCopyErr = error;
      return true;
    },
  );
  assert.equal(runCopyErr.code, "RECORD_SAVE_FAILED");
  assert.equal(existsSync(path.join(takeDir, "recording.webm")), false, "partial recording.webm must not be installed");
  const runPreserved = (await listFilesRecursive(takeDir)).filter((file) => file.endsWith(".webm"));
  assert.ok(runPreserved.length >= 1, "raw video inside takeDir must be preserved when copyFile fails under run");
  assert.ok((await stat(runPreserved[0])).size > 100);
  assert.ok(`${runCopyErr.message}\n${runCopyErr.hint}`.includes(runPreserved[0]));
});

test("transactional commit rolls back on mid-commit failure, keeps unique backup on rollback error, and preserves stage on busy lock", { timeout: 120000 }, async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "tabretake-recsave-item2b-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { url } = await startFixtureServer(t);

  const storyPath = path.join(dir, "story.json");
  await writeFile(storyPath, JSON.stringify({
    url,
    viewport: { width: 480, height: 320 },
    initialWait: 0,
    tail: 50,
    steps: [
      { action: "click", selector: "#go", pause: 0 },
      { action: "screenshot", file: "shot.png" },
    ],
  }));

  // 2b-1: Commit fails when installing record.json AFTER recording.webm & shot.png were already swapped.
  const outCommitFail = path.join(dir, "out-commit-fail");
  await mkdir(outCommitFail, { recursive: true });
  await writeFile(path.join(outCommitFail, "recording.webm"), "OLD_VIDEO");
  await writeFile(path.join(outCommitFail, "record.json"), JSON.stringify({ take: 1 }));
  await writeFile(path.join(outCommitFail, "shot.png"), "OLD_SHOT");

  let commitErr;
  await assert.rejects(
    executeRecord({ config: storyPath, out: outCommitFail }, {
      reporter: silentReporter,
      fsOps: {
        async rename(from, to) {
          if (to === path.join(outCommitFail, "record.json") && !from.includes(".previous-")) {
            throw Object.assign(new Error("Simulated rename failure on record.json"), { code: "EACCES" });
          }
          return rename(from, to);
        },
      },
    }),
    (error) => {
      commitErr = error;
      return true;
    },
  );
  assert.equal(commitErr.code, "RECORD_SAVE_FAILED");
  // Old outputs must be completely rolled back.
  assert.equal(await readFile(path.join(outCommitFail, "recording.webm"), "utf8"), "OLD_VIDEO");
  assert.deepEqual(JSON.parse(await readFile(path.join(outCommitFail, "record.json"), "utf8")), { take: 1 });
  assert.equal(await readFile(path.join(outCommitFail, "shot.png"), "utf8"), "OLD_SHOT");
  // Complete recoverable new take must remain in preserved stage directory.
  const stages = (await readdir(outCommitFail)).filter((name) => name.startsWith(".tabretake-take-"));
  assert.equal(stages.length, 1);
  const stageDir = path.join(outCommitFail, stages[0]);
  assert.ok((await stat(path.join(stageDir, "recording.webm"))).size > 100);
  assert.ok((await stat(path.join(stageDir, "shot.png"))).size > 100);
  const stagedRecord = JSON.parse(await readFile(path.join(stageDir, "record.json"), "utf8"));
  assert.equal(stagedRecord.video, "recording.webm");
  assert.ok(`${commitErr.message}\n${commitErr.hint}`.includes(stageDir));
  assert.equal(commitErr.recovery?.outputDir, stageDir);
  assert.equal(commitErr.recovery?.targetOutputDir, outCommitFail);
  assert.equal(commitErr.recovery?.command, "render");
  assert.deepEqual(commitErr.recovery?.args, ["--config", path.join(stageDir, "record.json")]);
  assert.ok(commitErr.hint.includes(outCommitFail));

  // 2b-2: Partial rollback failure preserves unique backup directory without deleting backups.
  const outRbFail = path.join(dir, "out-rollback-fail");
  await mkdir(outRbFail, { recursive: true });
  await writeFile(path.join(outRbFail, "recording.webm"), "OLD_VIDEO_RB");
  await writeFile(path.join(outRbFail, "record.json"), JSON.stringify({ take: 1 }));
  await writeFile(path.join(outRbFail, "shot.png"), "OLD_SHOT_RB");

  let rbErr;
  await assert.rejects(
    executeRecord({ config: storyPath, out: outRbFail }, {
      reporter: silentReporter,
      fsOps: {
        async rename(from, to) {
          if (to === path.join(outRbFail, "record.json") && !from.includes(".previous-")) {
            throw Object.assign(new Error("Simulated commit failure"), { code: "EACCES" });
          }
          if (from.includes(".previous-") && to === path.join(outRbFail, "recording.webm")) {
            throw Object.assign(new Error("Simulated rollback failure"), { code: "EBUSY" });
          }
          return rename(from, to);
        },
      },
    }),
    (error) => {
      rbErr = error;
      return true;
    },
  );
  assert.equal(rbErr.code, "RECORD_SAVE_FAILED");
  const rbStages = (await readdir(outRbFail)).filter((name) => name.startsWith(".tabretake-take-"));
  assert.equal(rbStages.length, 1);
  const rbStageDir = path.join(outRbFail, rbStages[0]);
  const backupDirs = (await readdir(rbStageDir)).filter((name) => name.startsWith(".previous-"));
  assert.equal(backupDirs.length, 1, "unique backup directory must be retained when rollback partially fails");
  const backupDir = path.join(rbStageDir, backupDirs[0]);
  const backedUpFiles = await readdir(backupDir);
  assert.ok(backedUpFiles.some((name) => name.includes("recording.webm")));
  const backedUpContent = await readFile(path.join(backupDir, backedUpFiles.find((n) => n.includes("recording.webm"))), "utf8");
  assert.equal(backedUpContent, "OLD_VIDEO_RB");
  assert.ok(`${rbErr.message}\n${rbErr.hint}`.includes(backupDir));

  // 2b-3a: Early active publish lock stops at preflight before browser launch, preserving old files and last-success.json.
  const outBusyEarly = path.join(dir, "out-busy-early");
  await mkdir(outBusyEarly, { recursive: true });
  await writeFile(path.join(outBusyEarly, "recording.webm"), "OLD_VIDEO_BUSY_EARLY");
  await writeFile(path.join(outBusyEarly, "record.json"), JSON.stringify({ take: 1 }));
  await writeFile(path.join(outBusyEarly, "demo-16x9.mp4"), "OLD_EXPORT_BUSY_EARLY");
  const earlyManifest = JSON.stringify({ artifacts: [{ kind: "video", path: "demo-16x9.mp4" }] });
  await writeFile(path.join(outBusyEarly, "last-success.json"), earlyManifest);
  const earlyLock = await acquirePublishLock(outBusyEarly);
  try {
    let earlyErr;
    await assert.rejects(
      executeRecord({ config: storyPath, out: outBusyEarly }, { reporter: silentReporter }),
      (error) => {
        earlyErr = error;
        return true;
      },
    );
    assert.equal(earlyErr.code, "OUTPUT_BUSY");
    assert.equal(earlyErr.stage, "preflight");
    assert.deepEqual(earlyErr.recovery, { actionsExecuted: false, targetOutputDir: outBusyEarly });
    assert.equal(earlyErr.recovery.command, undefined);
    assert.match(earlyErr.hint, /No browser actions ran in this run\./);
    assert.match(earlyErr.hint, /--out/);
    assert.equal(await readFile(path.join(outBusyEarly, "recording.webm"), "utf8"), "OLD_VIDEO_BUSY_EARLY");
    assert.deepEqual(JSON.parse(await readFile(path.join(outBusyEarly, "record.json"), "utf8")), { take: 1 });
    assert.equal(await readFile(path.join(outBusyEarly, "demo-16x9.mp4"), "utf8"), "OLD_EXPORT_BUSY_EARLY");
    assert.equal(await readFile(path.join(outBusyEarly, "last-success.json"), "utf8"), earlyManifest);
    assert.deepEqual((await readdir(outBusyEarly)).filter((name) => name.startsWith(".tabretake-take-")), []);
  } finally {
    await earlyLock.release();
  }

  // 2b-3b: Late publish lock acquired after preflight and before save returns save-stage OUTPUT_BUSY, leaves old files and manifest untouched, and preserves new stage.
  const outBusyLate = path.join(dir, "out-busy-late");
  await mkdir(outBusyLate, { recursive: true });
  await writeFile(path.join(outBusyLate, "recording.webm"), "OLD_VIDEO_BUSY_LATE");
  await writeFile(path.join(outBusyLate, "record.json"), JSON.stringify({ take: 1 }));
  await writeFile(path.join(outBusyLate, "demo-16x9.mp4"), "OLD_EXPORT_BUSY_LATE");
  const lateManifest = JSON.stringify({ artifacts: [{ kind: "video", path: "demo-16x9.mp4" }] });
  await writeFile(path.join(outBusyLate, "last-success.json"), lateManifest);
  let lateLock = null;
  const lateServer = createServer(async (_req, res) => {
    if (!lateLock) lateLock = await acquirePublishLock(outBusyLate);
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.end(`<!doctype html><button id="go" onclick="document.getElementById('status').textContent='Done'">Go</button><div id="status">Idle</div>`);
  });
  await new Promise((resolve) => lateServer.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => lateServer.close(resolve)));
  const lateStoryPath = path.join(dir, "story-late-lock.json");
  await writeFile(lateStoryPath, JSON.stringify({
    url: `http://127.0.0.1:${lateServer.address().port}/`,
    viewport: { width: 480, height: 320 },
    initialWait: 0,
    tail: 50,
    steps: [
      { action: "click", selector: "#go", pause: 0 },
      { action: "screenshot", file: "shot.png" },
    ],
  }));
  try {
    let lateErr;
    await assert.rejects(
      executeRecord({ config: lateStoryPath, out: outBusyLate }, { reporter: silentReporter }),
      (error) => {
        lateErr = error;
        return true;
      },
    );
    assert.equal(lateErr.code, "OUTPUT_BUSY");
    assert.equal(lateErr.stage, "save");
    assert.equal(lateErr.recovery?.actionsExecuted, true);
    assert.equal(lateErr.recovery?.command, "render");
    assert.equal(await readFile(path.join(outBusyLate, "recording.webm"), "utf8"), "OLD_VIDEO_BUSY_LATE");
    assert.deepEqual(JSON.parse(await readFile(path.join(outBusyLate, "record.json"), "utf8")), { take: 1 });
    assert.equal(await readFile(path.join(outBusyLate, "demo-16x9.mp4"), "utf8"), "OLD_EXPORT_BUSY_LATE");
    assert.equal(await readFile(path.join(outBusyLate, "last-success.json"), "utf8"), lateManifest);
    const busyStages = (await readdir(outBusyLate)).filter((name) => name.startsWith(".tabretake-take-"));
    assert.equal(busyStages.length, 1, "new recording stage must be preserved when publish lock is busy");
    assert.ok(`${lateErr.message}\n${lateErr.hint}`.includes(path.join(outBusyLate, busyStages[0])));
  } finally {
    await lateLock?.release();
  }
});

test("empty video or screenshot files and input story colliding with record.json are rejected safely", { timeout: 120000 }, async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "tabretake-recsave-item3-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { url, getVisits } = await startFixtureServer(t);

  // 3-1: Input story path collides with outDir/record.json -> refused before launching browser.
  const collisionDir = path.join(dir, "collision");
  await mkdir(collisionDir, { recursive: true });
  const collidingStoryPath = path.join(collisionDir, "record.json");
  const originalStory = JSON.stringify({
    url,
    viewport: { width: 480, height: 320 },
    initialWait: 0,
    tail: 50,
    steps: [{ action: "click", selector: "#go", pause: 0 }],
  }, null, 2);
  await writeFile(collidingStoryPath, originalStory);

  await assert.rejects(
    executeRecord({ config: collidingStoryPath, out: collisionDir }, { reporter: silentReporter }),
    { code: "OUTPUT_CONFLICT" },
  );
  assert.equal(await readFile(collidingStoryPath, "utf8"), originalStory, "input story must remain intact");
  assert.equal(getVisits(), 0, "collision must fail before opening the browser");

  if (process.platform === "win32") {
    const upperPath = path.join(collisionDir, "RECORD.JSON");
    await assert.rejects(
      executeRecord({ config: upperPath, out: collisionDir }, { reporter: silentReporter }),
      { code: "OUTPUT_CONFLICT" },
    );
    assert.equal(await readFile(collidingStoryPath, "utf8"), originalStory);
    assert.equal(getVisits(), 0);
  }

  // 3-2: Empty video file protection (0-byte staged video must not replace existing outputs).
  const emptyVideoOut = path.join(dir, "out-empty-video");
  await mkdir(emptyVideoOut, { recursive: true });
  await writeFile(path.join(emptyVideoOut, "recording.webm"), "OLD_GOOD_VIDEO");
  await writeFile(path.join(emptyVideoOut, "record.json"), JSON.stringify({ good: true }));

  const validStory = path.join(dir, "story.json");
  await writeFile(validStory, JSON.stringify({
    url,
    viewport: { width: 480, height: 320 },
    initialWait: 0,
    tail: 50,
    steps: [
      { action: "click", selector: "#go", pause: 0 },
      { action: "screenshot", file: "shot.png" },
    ],
  }));

  await assert.rejects(
    executeRecord({ config: validStory, out: emptyVideoOut }, {
      reporter: silentReporter,
      fsOps: {
        async copyFile(_src, dest) {
          await writeFile(dest, "");
        },
      },
    }),
    { code: "RECORD_SAVE_FAILED" },
  );
  assert.equal(await readFile(path.join(emptyVideoOut, "recording.webm"), "utf8"), "OLD_GOOD_VIDEO");
  assert.deepEqual(JSON.parse(await readFile(path.join(emptyVideoOut, "record.json"), "utf8")), { good: true });

  // 3-3: Empty non-JSON (screenshot) file protection.
  const emptyShotOut = path.join(dir, "out-empty-shot");
  await mkdir(emptyShotOut, { recursive: true });
  await writeFile(path.join(emptyShotOut, "shot.png"), "OLD_GOOD_SHOT");
  await writeFile(path.join(emptyShotOut, "recording.webm"), "OLD_GOOD_VIDEO");
  await writeFile(path.join(emptyShotOut, "record.json"), JSON.stringify({ good: true }));

  await assert.rejects(
    executeRecord({ config: validStory, out: emptyShotOut }, {
      reporter: silentReporter,
      fsOps: {
        async lstat(target) {
          const info = await lstat(target);
          if (target.endsWith("shot.png") && target.includes(".tabretake-take-")) {
            return Object.assign(Object.create(Object.getPrototypeOf(info)), info, { size: 0, isFile: () => true });
          }
          return info;
        },
      },
    }),
    { code: "RECORD_SAVE_FAILED" },
  );
  assert.equal(await readFile(path.join(emptyShotOut, "shot.png"), "utf8"), "OLD_GOOD_SHOT");
  assert.equal(await readFile(path.join(emptyShotOut, "recording.webm"), "utf8"), "OLD_GOOD_VIDEO");
  assert.deepEqual(JSON.parse(await readFile(path.join(emptyShotOut, "record.json"), "utf8")), { good: true });
});

test("failed restore-staged omits false complete-stage recovery and preserves primary error over lock release failure", { timeout: 90000 }, async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "tabretake-recsave-truthful-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { url } = await startFixtureServer(t);

  const storyPath = path.join(dir, "story.json");
  await writeFile(storyPath, JSON.stringify({
    url,
    viewport: { width: 480, height: 320 },
    initialWait: 0,
    tail: 50,
    steps: [{ action: "click", selector: "#go", pause: 0 }],
  }));

  // 1) When restore-staged fails for recording.webm, stageDir does NOT contain recording.webm,
  // so error must not claim a complete re-renderable stage or emit a broken recovery command.
  const outRestoreFail = path.join(dir, "out-restore-staged-fail");
  await mkdir(outRestoreFail, { recursive: true });
  await writeFile(path.join(outRestoreFail, "recording.webm"), "OLD_VIDEO");
  await writeFile(path.join(outRestoreFail, "record.json"), JSON.stringify({ take: 1 }));

  let restoreErr;
  await assert.rejects(
    executeRecord({ config: storyPath, out: outRestoreFail }, {
      reporter: silentReporter,
      fsOps: {
        async rename(from, to) {
          if (to === path.join(outRestoreFail, "record.json") && !from.includes(".previous-")) {
            throw Object.assign(new Error("Simulated commit failure on record.json"), { code: "EACCES" });
          }
          if (from === path.join(outRestoreFail, "recording.webm") && to.includes(".tabretake-take-") && !to.includes(".previous-")) {
            throw Object.assign(new Error("Simulated restore-staged failure"), { code: "EBUSY" });
          }
          return rename(from, to);
        },
      },
    }),
    (error) => {
      restoreErr = error;
      return true;
    },
  );
  assert.equal(restoreErr.code, "RECORD_SAVE_FAILED");
  assert.equal(restoreErr.stage, "save");
  assert.equal(restoreErr.recovery?.actionsExecuted, true);
  assert.equal(restoreErr.recovery?.command, undefined, "must not emit render or run recovery command when stage video is missing");
  assert.equal(restoreErr.recovery?.args, undefined);
  assert.doesNotMatch(`${restoreErr.message}\n${restoreErr.hint}`, /Complete new recording preserved|tabretake render|tabretake run/);
  assert.match(restoreErr.hint, /actions already ran/i);
  const stages = (await readdir(outRestoreFail)).filter((name) => name.startsWith(".tabretake-take-"));
  assert.equal(stages.length, 1);
  const stageDir = path.join(outRestoreFail, stages[0]);
  assert.equal(restoreErr.recovery?.stageDir, stageDir);
  assert.equal(existsSync(path.join(stageDir, "recording.webm")), false);
  const backupDirs = (await readdir(stageDir)).filter((name) => name.startsWith(".previous-"));
  assert.equal(backupDirs.length, 1);
  assert.equal(restoreErr.recovery?.backupDir, path.join(stageDir, backupDirs[0]));
  assert.ok(`${restoreErr.message}\n${restoreErr.hint}`.includes(path.join(stageDir, backupDirs[0])));

  // 2) lock.release() failure must never mask the primary publish error.
  const outLockReleaseFail = path.join(dir, "out-lock-release-fail");
  await mkdir(outLockReleaseFail, { recursive: true });
  await writeFile(path.join(outLockReleaseFail, "recording.webm"), "OLD_VIDEO");
  await writeFile(path.join(outLockReleaseFail, "record.json"), JSON.stringify({ take: 1 }));
  const rawDummy = path.join(dir, "dummy.webm");
  await writeFile(rawDummy, "NEW_VIDEO_BYTES");
  const stage = await createRecordStage(outLockReleaseFail);
  await stageVideoFile(rawDummy, stage.recordingPath);
  await stageRecordJsonFile({ video: "recording.webm", events: [] }, stage.recordPath);

  let maskedCheckErr;
  await assert.rejects(
    publishRecordStage({
      stage,
      outDir: outLockReleaseFail,
      configPath: storyPath,
      acquireLock: async () => ({
        lockFile: path.join(outLockReleaseFail, ".tabretake-publish.lock"),
        async release() {
          throw Object.assign(new Error("Simulated lock release failure"), { code: "EPERM" });
        },
      }),
      fs: {
        copyFile,
        lstat,
        mkdir,
        mkdtemp,
        readFile,
        realpath: (p) => Promise.resolve(path.resolve(p)),
        rm,
        stat,
        writeFile,
        async rename(from, to) {
          if (to === path.join(outLockReleaseFail, "record.json") && !from.includes(".previous-")) {
            throw Object.assign(new Error("Primary commit failure"), { code: "EIO" });
          }
          return rename(from, to);
        },
      },
    }),
    (error) => {
      maskedCheckErr = error;
      return true;
    },
  );
  assert.equal(maskedCheckErr.code, "RECORD_SAVE_FAILED", "primary save error must not be masked by lock.release()");
  assert.match(maskedCheckErr.message, /Primary commit failure/);
  assert.match(maskedCheckErr.hint, /Simulated lock release failure/);
});

test("leading-slash screenshot paths stay inside outDir matching path.join semantics", { timeout: 90000 }, async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "tabretake-recsave-slash-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { url } = await startFixtureServer(t);

  const outDir = path.join(dir, "out");
  await mkdir(outDir, { recursive: true });
  const storyPath = path.join(dir, "story.json");
  await writeFile(storyPath, JSON.stringify({
    url,
    viewport: { width: 480, height: 320 },
    initialWait: 0,
    tail: 50,
    steps: [
      { action: "click", selector: "#go", pause: 0 },
      { action: "screenshot", file: "/nested/slash-shot.png" },
    ],
  }));

  const expectedShot = path.join(outDir, "nested", "slash-shot.png");
  const result = await executeRecord({ config: storyPath, out: outDir }, {
    reporter: silentReporter,
    fsOps: {
      async mkdir(target, options) {
        const rel = path.relative(dir, path.resolve(target));
        assert.ok(!rel.startsWith("..") && !path.isAbsolute(rel), `refusing out-of-tree mkdir at ${target}`);
        return mkdir(target, options);
      },
      async rename(from, to) {
        const rel = path.relative(dir, path.resolve(to));
        assert.ok(!rel.startsWith("..") && !path.isAbsolute(rel), `refusing out-of-tree rename to ${to}`);
        return rename(from, to);
      },
    },
  });
  assert.ok(result.summary.artifacts.some((a) => a.kind === "screenshot" && a.path === expectedShot),
    `expected screenshot artifact at ${expectedShot}, got ${JSON.stringify(result.summary.artifacts)}`);
  assert.ok((await stat(expectedShot)).size > 100);

  // Leading-slash "/record.json" resolves inside outDir and must be rejected as OUTPUT_CONFLICT.
  const conflictStory = path.join(dir, "conflict.json");
  await writeFile(conflictStory, JSON.stringify({
    url,
    viewport: { width: 480, height: 320 },
    initialWait: 0,
    tail: 50,
    steps: [{ action: "screenshot", file: "/record.json" }],
  }));
  await assert.rejects(
    executeRecord({ config: conflictStory, out: outDir }, { reporter: silentReporter }),
    { code: "OUTPUT_CONFLICT" },
  );
});

test("save failures emit accurate save stage, recovery metadata, and render-only recovery when timeline is intact", { timeout: 120000 }, async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "tabretake-recsave-recovery-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { url, getVisits } = await startFixtureServer(t);

  const storyPath = path.join(dir, "story.json");
  await writeFile(storyPath, JSON.stringify({
    url,
    viewport: { width: 480, height: 320 },
    initialWait: 0,
    tail: 80,
    steps: [
      { action: "click", selector: "#go", pause: 20 },
      { action: "screenshot", file: "shot.png" },
    ],
  }));

  // 1) ENOSPC writing temp record.json: both human-readable and --json CLI modes report save stage,
  //    video/stage/screenshot locations, actions already ran, and NO command/args or retry run hint.
  for (const mode of ["text", "json"]) {
    const out = path.join(dir, `enospc-${mode}`);
    const preload = `
      import fs from "node:fs/promises";
      import path from "node:path";
      import { syncBuiltinESMExports } from "node:module";
      const origWriteFile = fs.writeFile;
      fs.writeFile = async (...args) => {
        if (path.basename(String(args[0])).startsWith(".record.json.")) {
          throw Object.assign(new Error("simulated disk full"), { code: "ENOSPC" });
        }
        return origWriteFile(...args);
      };
      syncBuiltinESMExports();
    `;
    const cliArgs = [
      "--import", `data:text/javascript,${encodeURIComponent(preload)}`,
      cli, "record", "--config", storyPath, "--out", out,
      ...(mode === "json" ? ["--json"] : []),
    ];
    await assert.rejects(
      exec(process.execPath, cliArgs, { cwd: dir, windowsHide: true, timeout: 60000 }),
      (error) => {
        assert.equal(error.code, 1);
        if (mode === "json") {
          const parsed = JSON.parse(error.stdout);
          assert.equal(parsed.ok, false);
          assert.equal(parsed.error.code, "RECORD_SAVE_FAILED");
          assert.equal(parsed.error.recovery.actionsExecuted, true);
          assert.equal(parsed.error.recovery.command, undefined);
          assert.equal(parsed.error.recovery.args, undefined);
          assert.ok(parsed.error.recovery.stageDir && existsSync(parsed.error.recovery.stageDir));
          assert.ok(parsed.error.recovery.videoPath && existsSync(parsed.error.recovery.videoPath));
          assert.equal(parsed.error.recovery.screenshots?.length, 1);
          assert.ok(existsSync(parsed.error.recovery.screenshots[0]));
          assert.match(parsed.error.hint, /Browser actions already ran/);
          assert.ok(parsed.error.hint.includes(parsed.error.recovery.videoPath));
          assert.doesNotMatch(parsed.error.hint, /Retry:|tabretake run|tabretake render/);
        } else {
          assert.match(error.stderr, /Error: Failed to save recording outputs: simulated disk full/);
          assert.match(error.stderr, /Hint: .*Browser actions already ran/);
          assert.match(error.stderr, /recording\.webm/);
          assert.doesNotMatch(error.stderr, /Retry:|tabretake run|tabretake render/);
        }
        return true;
      },
    );
  }

  // 2a) Active lock before browser launch stops at preflight with zero page visits and preserves old files + manifest.
  const outBusyEarly = path.join(dir, "busy-early-preflight");
  await mkdir(outBusyEarly, { recursive: true });
  await writeFile(path.join(outBusyEarly, "demo-16x9.mp4"), "OLD_EARLY_EXPORT");
  const earlyManifest = JSON.stringify({ artifacts: [{ kind: "video", path: "demo-16x9.mp4" }] });
  await writeFile(path.join(outBusyEarly, "last-success.json"), earlyManifest);
  const visitsBeforeEarly = getVisits();
  const earlyLock = await acquirePublishLock(outBusyEarly);
  let earlyBusyErr;
  try {
    await assert.rejects(
      executeRecord({ config: storyPath, out: outBusyEarly }, { reporter: silentReporter }),
      (error) => {
        earlyBusyErr = error;
        return true;
      },
    );
  } finally {
    await earlyLock.release();
  }
  assert.equal(getVisits(), visitsBeforeEarly, "early busy lock must reject before opening the browser");
  assert.equal(earlyBusyErr.code, "OUTPUT_BUSY");
  assert.equal(earlyBusyErr.stage, "preflight");
  assert.deepEqual(earlyBusyErr.recovery, { actionsExecuted: false, targetOutputDir: outBusyEarly });
  assert.equal(earlyBusyErr.recovery.command, undefined);
  assert.match(earlyBusyErr.hint, /No browser actions ran in this run\./);
  assert.doesNotMatch(earlyBusyErr.hint, /before retrying|and retry|\bRetry:/i);
  assert.equal(await readFile(path.join(outBusyEarly, "demo-16x9.mp4"), "utf8"), "OLD_EARLY_EXPORT");
  assert.equal(await readFile(path.join(outBusyEarly, "last-success.json"), "utf8"), earlyManifest);
  assert.deepEqual((await readdir(outBusyEarly)).filter((n) => n.startsWith(".tabretake-take-")), []);

  // 2b) Late busy lock acquired after preflight and before save: preserves complete staged timeline and provides render-only recovery without hitting the page again.
  const outBusy = path.join(dir, "busy-render-recovery");
  await mkdir(outBusy, { recursive: true });
  await writeFile(path.join(outBusy, "demo-16x9.mp4"), "OLD_BUSY_EXPORT");
  const lateManifest = JSON.stringify({ artifacts: [{ kind: "video", path: "demo-16x9.mp4" }] });
  await writeFile(path.join(outBusy, "last-success.json"), lateManifest);
  let lateVisits = 0;
  let lock = null;
  const lateServer = createServer(async (_req, res) => {
    lateVisits += 1;
    if (!lock) lock = await acquirePublishLock(outBusy);
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.end(`<!doctype html><button id="go" onclick="document.getElementById('status').textContent='Done'">Go</button><div id="status">Idle</div>`);
  });
  await new Promise((resolve) => lateServer.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => lateServer.close(resolve)));
  const lateStoryPath = path.join(dir, "late-story.json");
  await writeFile(lateStoryPath, JSON.stringify({
    url: `http://127.0.0.1:${lateServer.address().port}/`,
    viewport: { width: 480, height: 320 },
    initialWait: 0,
    tail: 80,
    steps: [
      { action: "click", selector: "#go", pause: 20 },
      { action: "screenshot", file: "shot.png" },
    ],
  }));
  let busyErr;
  try {
    await assert.rejects(
      executeRecord({ config: lateStoryPath, out: outBusy }, { reporter: silentReporter }),
      (error) => {
        busyErr = error;
        return true;
      },
    );
  } finally {
    await lock?.release();
  }
  assert.equal(lateVisits, 1);
  assert.equal(busyErr.code, "OUTPUT_BUSY");
  assert.equal(busyErr.stage, "save");
  assert.equal(busyErr.recovery?.actionsExecuted, true);
  assert.equal(busyErr.recovery?.outputDir, busyErr.recovery?.stageDir);
  assert.equal(busyErr.recovery?.targetOutputDir, outBusy);
  assert.equal(busyErr.recovery?.command, "render");
  assert.deepEqual(busyErr.recovery?.args, ["--config", busyErr.recovery.recordPath]);
  assert.ok(existsSync(busyErr.recovery.recordPath));
  assert.ok(existsSync(busyErr.recovery.videoPath));
  assert.match(busyErr.hint, /Browser actions already ran/);
  assert.match(busyErr.hint, /tabretake render (?:--config |and these arguments: \["--config",)/);
  assert.doesNotMatch(busyErr.hint, /tabretake run/);
  assert.doesNotMatch(busyErr.hint, /before retrying|and retry|\bRetry:/i);
  assert.ok(busyErr.hint.includes(busyErr.recovery.stageDir), "OUTPUT_BUSY hint must mention actual isolated outputDir (stageDir)");
  assert.ok(busyErr.hint.includes(outBusy), "OUTPUT_BUSY hint must also note original target outputDir");
  assert.equal(await readFile(path.join(outBusy, "demo-16x9.mp4"), "utf8"), "OLD_BUSY_EXPORT");
  assert.equal(await readFile(path.join(outBusy, "last-success.json"), "utf8"), lateManifest);
  const jsonInfo = errorReport("record", busyErr).error;
  assert.equal(jsonInfo.recovery.command, "render");
  assert.equal(jsonInfo.recovery.recordPath, busyErr.recovery.recordPath);
  assert.equal(jsonInfo.recovery.outputDir, busyErr.recovery.stageDir);
  assert.equal(jsonInfo.recovery.targetOutputDir, outBusy);

  // Execute the exact recovery command WITHOUT --out and confirm isolated landing in recovery.outputDir without touching outBusy.
  const { stdout: isolatedStdout } = await exec(
    process.execPath,
    [cli, busyErr.recovery.command, ...busyErr.recovery.args, "--no-gif", "--no-captions", "--json"],
    { cwd: dir, windowsHide: true, timeout: 60000 },
  );
  assert.equal(JSON.parse(isolatedStdout).ok, true);
  assert.equal(lateVisits, 1, "isolated render recovery must not replay browser actions");
  assert.ok((await stat(path.join(busyErr.recovery.outputDir, "demo-16x9.mp4"))).size > 100);
  assert.equal(await readFile(path.join(outBusy, "demo-16x9.mp4"), "utf8"), "OLD_BUSY_EXPORT", "isolated recovery must not overwrite previous exports in outBusy");
  assert.equal(await readFile(path.join(outBusy, "last-success.json"), "utf8"), lateManifest, "isolated recovery must not modify last-success.json in outBusy");

  // Render directly from the preserved staged timeline without touching the server again.
  const recoveredOut = path.join(dir, "recovered-render");
  const { stdout } = await exec(
    process.execPath,
    [cli, busyErr.recovery.command, ...busyErr.recovery.args, "--out", recoveredOut, "--no-gif", "--no-captions", "--json"],
    { cwd: dir, windowsHide: true, timeout: 60000 },
  );
  assert.equal(JSON.parse(stdout).ok, true);
  assert.equal(lateVisits, 1, "render-only recovery must not replay browser actions");
});

test("record and preview preflight reject duplicate screenshots, input overwrites, and path aliases while respecting mode differences", { timeout: 90000 }, async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "tabretake-recsave-modes-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { url, getVisits } = await startFixtureServer(t);

  const makeStory = (steps) => JSON.stringify({
    url,
    viewport: { width: 480, height: 320 },
    initialWait: 0,
    tail: 40,
    steps,
  }, null, 2);

  // 1) Duplicate screenshots (relative & case alias) rejected before browser in both record and preview.
  const dupStory = path.join(dir, "dup.json");
  await writeFile(dupStory, makeStory([
    { action: "click", selector: "#go", pause: 0 },
    { action: "screenshot", file: "shot.png" },
    { action: "screenshot", file: "sub/../shot.png" },
  ]));
  await assert.rejects(executeRecord({ config: dupStory, out: path.join(dir, "out-dup-rec") }, { reporter: silentReporter }), { code: "OUTPUT_CONFLICT" });
  await assert.rejects(executeRecord({ config: dupStory, out: path.join(dir, "out-dup-prev"), headless: true }, { command: "preview", reporter: silentReporter }), { code: "OUTPUT_CONFLICT" });

  if (process.platform === "win32" || process.platform === "darwin") {
    const caseDupStory = path.join(dir, "case-dup.json");
    await writeFile(caseDupStory, makeStory([
      { action: "screenshot", file: "Shot.png" },
      { action: "screenshot", file: "shot.png" },
    ]));
    await assert.rejects(executeRecord({ config: caseDupStory, out: path.join(dir, "out-case-dup") }, { reporter: silentReporter }), { code: "OUTPUT_CONFLICT" });
  }

  // 2) Story named recording.webm via junction/symlink alias rejected in record before browser, but allowed in preview (preview does not write recording.webm).
  const realOut = path.join(dir, "real-out");
  const aliasOut = path.join(dir, "alias-out");
  await mkdir(realOut, { recursive: true });
  await symlink(realOut, aliasOut, process.platform === "win32" ? "junction" : "dir");
  const storyNamedVideo = path.join(realOut, "recording.webm");
  const storyBody = makeStory([{ action: "click", selector: "#go", pause: 0 }]);
  await writeFile(storyNamedVideo, storyBody);
  await assert.rejects(executeRecord({ config: storyNamedVideo, out: aliasOut }, { reporter: silentReporter }), { code: "OUTPUT_CONFLICT" });
  assert.equal(await readFile(storyNamedVideo, "utf8"), storyBody);

  // 3) Preview rejects screenshot overwriting its own config file before browser.
  const previewShotDir = path.join(dir, "preview-shot");
  await mkdir(previewShotDir, { recursive: true });
  const previewConfig = path.join(previewShotDir, "story.png");
  const previewBody = makeStory([
    { action: "click", selector: "#go", pause: 0 },
    { action: "screenshot", file: "story.png" },
  ]);
  await writeFile(previewConfig, previewBody);
  await assert.rejects(
    executeRecord({ config: previewConfig, out: previewShotDir, headless: true }, { command: "preview", reporter: silentReporter }),
    { code: "OUTPUT_CONFLICT" },
  );
  assert.equal(await readFile(previewConfig, "utf8"), previewBody);
  assert.equal(getVisits(), 0, "all preflight rejections must occur before opening the browser");

  // 4) Mode differences: preview succeeds with config named recording.webm; standalone record succeeds with screenshot poster.png.
  await executeRecord({ config: storyNamedVideo, out: aliasOut, headless: true }, { command: "preview", reporter: silentReporter });
  assert.equal(await readFile(storyNamedVideo, "utf8"), storyBody);

  const posterShotStory = path.join(dir, "poster-shot.json");
  const posterShotOut = path.join(dir, "poster-shot-out");
  await writeFile(posterShotStory, makeStory([
    { action: "click", selector: "#go", pause: 0 },
    { action: "screenshot", file: "poster.png" },
  ]));
  const recResult = await executeRecord({ config: posterShotStory, out: posterShotOut }, { reporter: silentReporter });
  assert.ok(recResult.summary.artifacts.some((a) => a.kind === "screenshot" && a.path === path.join(posterShotOut, "poster.png")));
  assert.ok((await stat(path.join(posterShotOut, "poster.png"))).size > 100);
});

test("preflightOutputConflicts validates extraOutputs against inputs, directories, aliases, screenshots, and obsolete exports", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "tabretake-extra-outputs-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const outDir = path.join(dir, "out");
  await mkdir(outDir, { recursive: true });
  const storyPath = path.join(dir, "story.json");
  const hardlinkPath = path.join(dir, "story-hardlink.json");
  await writeFile(storyPath, "{}");
  await link(storyPath, hardlinkPath);

  const existingDir = path.join(dir, "existing-folder");
  await mkdir(existingDir, { recursive: true });

  for (const badExtra of [storyPath, hardlinkPath, outDir, dir, existingDir]) {
    await assert.rejects(
      preflightOutputConflicts({
        outDir,
        inputs: [{ path: storyPath, label: "the input story config" }],
        extraOutputs: [{ path: badExtra, label: "login state file" }],
        writesRecord: true,
        writesRender: true,
      }),
      { code: "OUTPUT_CONFLICT" },
    );
  }

  // Non-conflicting existing regular auth.json inside or outside outDir is allowed.
  const externalAuth = path.join(dir, "auth.json");
  const insideAuth = path.join(outDir, "auth.json");
  await writeFile(externalAuth, "{}");
  await writeFile(insideAuth, "{}");
  for (const okExtra of [externalAuth, insideAuth, path.join(dir, "new-auth.json")]) {
    await preflightOutputConflicts({
      outDir,
      inputs: [{ path: storyPath, label: "the input story config" }],
      extraOutputs: [{ path: okExtra, label: "login state file" }],
      writesRecord: true,
      writesRender: true,
    });
  }

  // Symlink/junction to existing directory and capture/plan reuse without outDir must reject cleanly with neutral wording.
  const dirLink = path.join(dir, "dir-link");
  await symlink(existingDir, dirLink, process.platform === "win32" ? "junction" : "dir");
  for (const badDirTarget of [existingDir, dirLink]) {
    await assert.rejects(
      preflightOutputConflicts({
        extraOutputs: [{ path: badDirTarget, label: "the plan file" }],
      }),
      (error) => {
        assert.equal(error.code, "OUTPUT_CONFLICT");
        assert.doesNotMatch(`${error.message}\n${error.hint}`, /--save-state/);
        return true;
      },
    );
  }

  // Nearest existing ancestor checks: regular-file ancestors (including nested & through directory junction) and dangling junctions must be rejected;
  // valid files under directory junctions and legal missing multi-level paths must be allowed.
  const regularAncestor = path.join(dir, "existing-file.txt");
  await writeFile(regularAncestor, "plain file");
  const fileInsideExistingDir = path.join(existingDir, "nested-file.txt");
  await writeFile(fileInsideExistingDir, "plain file inside dir");
  const tempJunctionTarget = path.join(dir, "temp-junction-target");
  const danglingLink = path.join(dir, "dangling-dir-link");
  await mkdir(tempJunctionTarget, { recursive: true });
  await symlink(tempJunctionTarget, danglingLink, process.platform === "win32" ? "junction" : "dir");
  await rm(tempJunctionTarget, { recursive: true, force: true });

  for (const badAncestorTarget of [
    path.join(regularAncestor, "auth.json"),
    path.join(regularAncestor, "nested", "deep", "auth.json"),
    path.join(dirLink, "nested-file.txt", "auth.json"),
    path.join(danglingLink, "auth.json"),
    path.join(danglingLink, "sub", "auth.json"),
  ]) {
    await assert.rejects(
      preflightOutputConflicts({
        extraOutputs: [{ path: badAncestorTarget, label: "login state file" }],
      }),
      { code: "OUTPUT_CONFLICT" },
    );
  }

  for (const validNestedTarget of [
    path.join(dirLink, "auth.json"),
    path.join(dirLink, "missing-a", "missing-b", "auth.json"),
    path.join(dir, "missing-1", "missing-2", "missing-3", "auth.json"),
  ]) {
    await preflightOutputConflicts({
      extraOutputs: [{ path: validNestedTarget, label: "login state file" }],
    });
  }

  // Plan-style reuse without outDir: rejects plan.json colliding with plan.png, auth.json, or storage-state; allows distinct files.
  const planFile = path.join(dir, "plan.json");
  const planShot = path.join(dir, "plan.png");
  const planAuth = path.join(dir, "plan-auth.json");
  await writeFile(planAuth, "{}");
  await assert.rejects(
    preflightOutputConflicts({
      inputs: [{ path: planAuth, label: "storage-state input" }],
      extraOutputs: [
        { path: planAuth, label: "the plan file" },
        { path: planShot, label: "the plan screenshot" },
      ],
    }),
    (error) => {
      assert.equal(error.code, "OUTPUT_CONFLICT");
      assert.doesNotMatch(`${error.message}\n${error.hint}`, /--save-state/);
      return true;
    },
  );
  await assert.rejects(
    preflightOutputConflicts({
      extraOutputs: [
        { path: planShot, label: "the plan file" },
        { path: planShot, label: "the plan screenshot" },
      ],
    }),
    { code: "OUTPUT_CONFLICT" },
  );
  await preflightOutputConflicts({
    inputs: [{ path: planAuth, label: "storage-state input" }],
    extraOutputs: [
      { path: planFile, label: "the plan file" },
      { path: planShot, label: "the plan screenshot" },
    ],
  });

  // Capture-style reuse with --run mediaOut: checks captured story file + login state against existing dirs, planned outputs, and obsolete exports.
  const mediaOut = path.join(dir, "capture-media");
  await mkdir(mediaOut, { recursive: true });
  await writeFile(path.join(mediaOut, "last-success.json"), JSON.stringify({
    artifacts: [{ kind: "gif", path: "demo.gif" }],
  }));
  for (const badCaptureOut of [existingDir, dirLink, mediaOut, path.join(mediaOut, "poster.png"), path.join(mediaOut, "demo.gif")]) {
    await assert.rejects(
      preflightOutputConflicts({
        outDir: mediaOut,
        inputs: [{ path: planAuth, label: "storage-state input" }],
        extraOutputs: [{ path: badCaptureOut, label: "the captured story file" }],
        writesRecord: true,
        writesRender: true,
        noGif: true,
      }),
      (error) => {
        assert.equal(error.code, "OUTPUT_CONFLICT");
        assert.doesNotMatch(`${error.message}\n${error.hint}`, /--save-state|The the /);
        return true;
      },
    );
  }
});

test("record CLI post-publish cleanup failures emit unified OUTPUT_CLEANUP_FAILED without rerun commands", { timeout: 90000 }, async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "tabretake-recsave-cleanup-cli-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { url } = await startFixtureServer(t);

  const storyPath = path.join(dir, "story.json");
  await writeFile(storyPath, JSON.stringify({
    url,
    viewport: { width: 320, height: 180 },
    initialWait: 0,
    tail: 50,
    steps: [{ action: "click", selector: "#go", pause: 0 }],
  }));

  for (const mode of ["lock", "stage", "both"]) {
    const out = path.join(dir, `out-${mode}`);
    await mkdir(out, { recursive: true });
    const preload = `
      import fs from "node:fs/promises";
      import path from "node:path";
      import { syncBuiltinESMExports } from "node:module";
      const origRm = fs.rm;
      const outDir = ${JSON.stringify(out)};
      const mode = ${JSON.stringify(mode)};
      fs.rm = async (target, opts) => {
        const t = String(target);
        if ((mode === "lock" || mode === "both") && t === path.join(outDir, ".tabretake-publish.lock")) {
          throw Object.assign(new Error("INJECTED_RECORD_LOCK_CLEANUP_FAIL"), { code: "EPERM" });
        }
        if ((mode === "stage" || mode === "both") && path.dirname(t) === outDir && path.basename(t).startsWith(".tabretake-take-")) {
          throw Object.assign(new Error("INJECTED_RECORD_STAGE_CLEANUP_FAIL"), { code: "EBUSY" });
        }
        return origRm(target, opts);
      };
      syncBuiltinESMExports();
    `;
    let detail;
    await assert.rejects(
      exec(process.execPath, [
        "--import", `data:text/javascript,${encodeURIComponent(preload)}`,
        cli, "record", "--config", storyPath, "--out", out, "--json",
      ], { cwd: dir, windowsHide: true, timeout: 60000 }),
      (error) => {
        detail = JSON.parse(error.stdout).error;
        return true;
      },
    );
    assert.equal(detail.code, "OUTPUT_CLEANUP_FAILED");
    assert.equal(detail.recovery?.outputDir, out);
    assert.equal(detail.recovery?.command, undefined);
    assert.equal(detail.recovery?.args, undefined);
    assert.doesNotMatch(detail.hint, /Retry:|tabretake run|tabretake render/);
    assert.ok(existsSync(path.join(out, "record.json")), `${mode}: record.json must already be published`);
    assert.ok(existsSync(path.join(out, "recording.webm")), `${mode}: recording.webm must already be published`);
    if (mode === "lock" || mode === "both") {
      assert.ok(detail.recovery.leftoverPaths.includes(path.join(out, ".tabretake-publish.lock")));
    }
    if (mode === "stage" || mode === "both") {
      assert.ok(detail.recovery.leftoverPaths.some((p) => path.dirname(p) === out && path.basename(p).startsWith(".tabretake-take-")));
    }
    if (mode === "lock") {
      const stages = (await readdir(out)).filter((n) => n.startsWith(".tabretake-take-"));
      assert.deepEqual(stages, [], "stage.dir must still be cleaned when only lock.release fails");
    }
  }
});

test("publishRecordStage incomplete rollback lists exact paths and stays safe under EXDEV cross-drive moves", { timeout: 90000 }, async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "tabretake-recsave-rb-exdev-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const baseFs = { copyFile, lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, stat, writeFile };

  // 1) Screenshot restore-staged fails while video rolls back cleanly: backup preserved, exact paths listed in files + hint, render recovery kept.
  const outShot = path.join(dir, "out-shot-rb");
  await mkdir(outShot, { recursive: true });
  await writeFile(path.join(outShot, "recording.webm"), "OLD_VID_S1");
  await writeFile(path.join(outShot, "shot.png"), "OLD_SHOT_S1");
  await writeFile(path.join(outShot, "record.json"), JSON.stringify({ video: "recording.webm", events: [] }));

  const stage1 = await createRecordStage(outShot);
  const raw1 = path.join(dir, "raw1.webm");
  await writeFile(raw1, "NEW_VID_S1");
  await stageVideoFile(raw1, stage1.recordingPath);
  const { staged: stagedShot1 } = await stage1.prepareScreenshot("shot.png");
  await writeFile(stagedShot1, "NEW_SHOT_S1");
  await stageRecordJsonFile({ video: "recording.webm", events: [] }, stage1.recordPath);

  let err1;
  await assert.rejects(
    publishRecordStage({
      stage: stage1,
      outDir: outShot,
      fs: {
        ...baseFs,
        async rename(from, to) {
          const s = String(from), d = String(to);
          if (d === path.join(outShot, "record.json") && !s.includes(".previous-")) {
            throw Object.assign(new Error("PRIMARY_SHOT_RB_FAIL"), { code: "EACCES" });
          }
          if (s === path.join(outShot, "shot.png") && d === stagedShot1) {
            throw Object.assign(new Error("SHOT_REVERT_FAIL"), { code: "EBUSY" });
          }
          return rename(from, to);
        },
      },
    }),
    (err) => { err1 = err; return true; },
  );
  assert.equal(err1.code, "RECORD_SAVE_FAILED");
  assert.equal(err1.cause?.message, "PRIMARY_SHOT_RB_FAIL");
  assert.equal(await readFile(path.join(outShot, "recording.webm"), "utf8"), "OLD_VID_S1");
  assert.equal(await readFile(path.join(outShot, "shot.png"), "utf8"), "NEW_SHOT_S1");
  const shotEntry = err1.recovery?.files?.find((item) => item.file === "shot.png");
  assert.ok(shotEntry?.backup && existsSync(shotEntry.backup));
  assert.equal(await readFile(shotEntry.backup, "utf8"), "OLD_SHOT_S1");
  assert.equal(shotEntry.dest, path.join(outShot, "shot.png"));
  assert.ok(err1.hint.includes(shotEntry.backup) && err1.hint.includes(shotEntry.dest));
  assert.equal(err1.recovery?.command, "render");
  assert.equal(err1.recovery?.recordPath, stage1.recordPath);

  // 2) Brand-new recording.webm fails restore-staged (no backup): empty backupDir omitted, broken render command omitted, exact dest path listed.
  const outFresh = path.join(dir, "out-fresh-rb");
  await mkdir(outFresh, { recursive: true });
  const stage2 = await createRecordStage(outFresh);
  await stageVideoFile(raw1, stage2.recordingPath);
  await stageRecordJsonFile({ video: "recording.webm", events: [] }, stage2.recordPath);
  let err2;
  await assert.rejects(
    publishRecordStage({
      stage: stage2,
      outDir: outFresh,
      fs: {
        ...baseFs,
        async rename(from, to) {
          const s = String(from), d = String(to);
          if (d === path.join(outFresh, "record.json")) {
            throw Object.assign(new Error("PRIMARY_FRESH_REC_FAIL"), { code: "EACCES" });
          }
          if (s === path.join(outFresh, "recording.webm") && d === stage2.recordingPath) {
            throw Object.assign(new Error("FRESH_VIDEO_REVERT_FAIL"), { code: "EBUSY" });
          }
          return rename(from, to);
        },
      },
    }),
    (err) => { err2 = err; return true; },
  );
  assert.equal(err2.code, "RECORD_SAVE_FAILED");
  assert.equal(err2.recovery?.backupDir, undefined);
  assert.equal(err2.recovery?.command, undefined);
  assert.deepEqual((await readdir(stage2.dir)).filter((n) => n.startsWith(".previous-")), []);
  assert.equal(err2.recovery?.files?.[0]?.dest, path.join(outFresh, "recording.webm"));
  assert.ok(err2.hint.includes(path.join(outFresh, "recording.webm")));

  // 3) Cross-drive EXDEV: clean commit + rollback when rm(dest) fails during EXDEV restore-staged is NOT swallowed.
  const outExdev = path.join(dir, "out-exdev");
  const extDir = path.join(dir, "external-drive");
  await mkdir(outExdev, { recursive: true });
  await mkdir(extDir, { recursive: true });
  await writeFile(path.join(extDir, "ext-shot.png"), "OLD_EXT_SHOT");
  const stage3 = await createRecordStage(outExdev);
  await stageVideoFile(raw1, stage3.recordingPath);
  const { staged: stagedExt } = await stage3.prepareScreenshot(path.relative(outExdev, path.join(extDir, "ext-shot.png")));
  await writeFile(stagedExt, "NEW_EXT_SHOT");
  await stageRecordJsonFile({ video: "recording.webm", events: [] }, stage3.recordPath);

  let commitFailed = false;
  let err3;
  await assert.rejects(
    publishRecordStage({
      stage: stage3,
      outDir: outExdev,
      fs: {
        ...baseFs,
        async rename(from, to) {
          const s = String(from), d = String(to);
          if (!commitFailed && d === path.join(outExdev, "record.json")) {
            commitFailed = true;
            throw Object.assign(new Error("PRIMARY_EXDEV_FAIL"), { code: "EIO" });
          }
          if (path.dirname(s) !== path.dirname(d) && (s.includes("ext-shot.png") || d.includes("ext-shot.png"))) {
            throw Object.assign(new Error("EXDEV"), { code: "EXDEV" });
          }
          return rename(from, to);
        },
        async rm(target, opts) {
          if (commitFailed && path.resolve(String(target)) === path.resolve(path.join(extDir, "ext-shot.png"))) {
            throw Object.assign(new Error("EXDEV_RM_DEST_LOCKED"), { code: "EBUSY" });
          }
          return rm(target, opts);
        },
      },
    }),
    (err) => { err3 = err; return true; },
  );
  assert.equal(err3.code, "RECORD_SAVE_FAILED");
  assert.equal(err3.cause?.message, "PRIMARY_EXDEV_FAIL");
  assert.ok(err3.recovery?.backupDir, "EXDEV rm(dest) failure must preserve backupDir");
  const extEntry = err3.recovery?.files?.find((item) => item.dest === path.join(extDir, "ext-shot.png"));
  assert.ok(extEntry?.backup && existsSync(extEntry.backup));
  assert.equal(await readFile(extEntry.backup, "utf8"), "OLD_EXT_SHOT");
  assert.equal(await readFile(path.join(extDir, "ext-shot.png"), "utf8"), "NEW_EXT_SHOT");

  // 4) Pre-save abort cleanup (strict: false) must never mask a primary step error with transient EBUSY.
  const abortOut = path.join(dir, "out-abort-ebusy");
  await mkdir(abortOut, { recursive: true });
  const abortStage = await createRecordStage(abortOut, {
    ...baseFs,
    async rm(target) {
      if (path.resolve(String(target)) === path.resolve(abortStage.dir)) {
        throw Object.assign(new Error("TRANSIENT_EBUSY"), { code: "EBUSY" });
      }
      return rm(target, { recursive: true, force: true });
    },
  });
  await abortStage.cleanup();
  await assert.rejects(abortStage.cleanup({ strict: true }), { code: "EBUSY" });
});

test("record-save OUTPUT_BUSY strips stale-lock retry wording and screenshots under .external do not collide with external paths", { timeout: 90000 }, async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "tabretake-recsave-ext-busy-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  // 1) OUTPUT_BUSY from stale lock clear failure ("and retry") must strip retry phrasing and report outputDir + render-only recovery.
  const busyOut = path.join(dir, "busy-stale-hint");
  await mkdir(busyOut, { recursive: true });
  const rawDummy = path.join(dir, "raw.webm");
  await writeFile(rawDummy, "VIDEO_BYTES");
  const busyStage = await createRecordStage(busyOut);
  await stageVideoFile(rawDummy, busyStage.recordingPath);
  await stageRecordJsonFile({ video: "recording.webm", events: [] }, busyStage.recordPath);
  let staleBusyErr;
  await assert.rejects(
    publishRecordStage({
      stage: busyStage,
      outDir: busyOut,
      acquireLock: async () => {
        throw Object.assign(new Error("Could not clear stale publish lock"), {
          code: "OUTPUT_BUSY",
          hint: `Remove ${path.join(busyOut, ".tabretake-publish.lock")} manually and retry.`,
        });
      },
    }),
    (err) => { staleBusyErr = err; return true; },
  );
  assert.equal(staleBusyErr.code, "OUTPUT_BUSY");
  assert.equal(staleBusyErr.recovery?.outputDir, busyStage.dir);
  assert.equal(staleBusyErr.recovery?.targetOutputDir, busyOut);
  assert.equal(staleBusyErr.recovery?.command, "render");
  assert.doesNotMatch(staleBusyErr.hint, /before retrying|and retry|\bRetry:/i);
  assert.ok(staleBusyErr.hint.includes(busyStage.dir));
  assert.ok(staleBusyErr.hint.includes(busyOut));
  assert.match(staleBusyErr.hint, /Render only(?:: tabretake render --config | with tabretake render and these arguments: \["--config",)/);

  // 2) End-to-end record with .external/1-shot.png, ../outside-8/shot.png, and ../outside-9/shot.png publishes distinct PNGs verbatim.
  const server = createServer((_req, res) => {
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.end(`<!doctype html>
      <body style="margin:0;padding:24px;font-family:sans-serif;background:#111;color:#fff">
        <button id="inc" onclick="document.getElementById('val').textContent='State ' + (++window._c)">Next</button>
        <div id="val" style="font-size:48px;margin-top:20px">State 0</div>
        <script>window._c = 0;</script>
      </body>`);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const caseRoot = path.join(dir, "e2e-ext");
  const outDir = path.join(caseRoot, "out");
  await mkdir(outDir, { recursive: true });
  const storyPath = path.join(caseRoot, "story.json");
  await writeFile(storyPath, JSON.stringify({
    url: `http://127.0.0.1:${server.address().port}/`,
    viewport: { width: 480, height: 320 },
    initialWait: 0,
    tail: 40,
    steps: [
      { action: "click", selector: "#inc", pause: 20 },
      { action: "screenshot", file: ".external/1-shot.png" },
      { action: "click", selector: "#inc", pause: 20 },
      { action: "screenshot", file: "../outside-8/shot.png" },
      { action: "click", selector: "#inc", pause: 20 },
      { action: "screenshot", file: "../outside-9/shot.png" },
    ],
  }));

  const recorded = await executeRecord({ config: storyPath, out: outDir }, { reporter: silentReporter });
  const p1 = path.join(outDir, ".external", "1-shot.png");
  const p2 = path.join(caseRoot, "outside-8", "shot.png");
  const p3 = path.join(caseRoot, "outside-9", "shot.png");
  for (const p of [p1, p2, p3]) {
    assert.ok(recorded.summary.artifacts.some((a) => a.kind === "screenshot" && a.path === p), `missing artifact ${p}`);
  }
  const [b1, b2, b3] = await Promise.all([readFile(p1), readFile(p2), readFile(p3)]);
  assert.ok(b1.length > 100 && b2.length > 100 && b3.length > 100);
  assert.equal(b1.equals(b2), false, ".external/1-shot.png and ../outside-8/shot.png must keep distinct captured images");
  assert.equal(b2.equals(b3), false, "../outside-8/shot.png and ../outside-9/shot.png must keep distinct captured images");
  assert.deepEqual((await readdir(outDir)).filter((n) => n.startsWith(".tabretake-")), []);

  // 3) File named .external inside outDir + ../outside-8/shot.png also stage independently and publish verbatim.
  const dotCaseRoot = path.join(dir, "dot-external-file");
  const dotOut = path.join(dotCaseRoot, "out");
  await mkdir(dotOut, { recursive: true });
  const dotStage = await createRecordStage(dotOut);
  await stageVideoFile(rawDummy, dotStage.recordingPath);
  const dotShot = await dotStage.prepareScreenshot(".external");
  await writeFile(dotShot.staged, "DOT_EXTERNAL_CONTENT");
  const extShot = await dotStage.prepareScreenshot("../outside-8/shot.png");
  await writeFile(extShot.staged, "OUTSIDE_8_CONTENT");
  await stageRecordJsonFile({ video: "recording.webm", events: [] }, dotStage.recordPath);
  await publishRecordStage({ stage: dotStage, outDir: dotOut });
  assert.equal(await readFile(path.join(dotOut, ".external"), "utf8"), "DOT_EXTERNAL_CONTENT");
  assert.equal(await readFile(path.join(dotCaseRoot, "outside-8", "shot.png"), "utf8"), "OUTSIDE_8_CONTENT");
});

test("preflightOutputConflicts and pathsReferToSameFile handle dangling symlinks, reverse links, aliases, loops, and dangling parents safely", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "tabretake-dangling-symlinks-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const dirLinkType = process.platform === "win32" ? "junction" : "dir";

  // 1) Dangling directory link parent (works on Windows via junction and POSIX via dir symlink).
  const targetDir = path.join(dir, "target-dir");
  const danglingParent = path.join(dir, "dangling-parent");
  await mkdir(targetDir, { recursive: true });
  await symlink(targetDir, danglingParent, dirLinkType);
  await rm(targetDir, { recursive: true, force: true });

  assert.equal(
    await pathsReferToSameFile(path.join(danglingParent, "plan.json"), path.join(targetDir, "plan.json")),
    true,
    "dangling parent link and its missing target directory must resolve to the same canonical path",
  );
  for (const extraOutputs of [
    [
      { path: path.join(danglingParent, "plan.json"), label: "the plan file" },
      { path: path.join(targetDir, "plan.json"), label: "login state file" },
    ],
    [
      { path: path.join(targetDir, "plan.json"), label: "the plan file" },
      { path: path.join(danglingParent, "plan.json"), label: "login state file" },
    ],
    [{ path: path.join(danglingParent, "plan.json"), label: "the plan file" }],
  ]) {
    await assert.rejects(
      preflightOutputConflicts({ extraOutputs }),
      { code: "OUTPUT_CONFLICT" },
    );
  }

  // 2) Real file symlinks (both directions, chains, dir aliases, missing target parent, file target parent, loops, and non-conflicting symlink).
  let fileSymlinksSupported = true;
  const probeLink = path.join(dir, "probe-file-link");
  try {
    await symlink("probe-missing-target", probeLink, "file");
  } catch (error) {
    if (error.code === "EPERM" || error.code === "EACCES") {
      fileSymlinksSupported = false;
    } else {
      throw error;
    }
  } finally {
    await rm(probeLink, { force: true }).catch(() => {});
  }

  if (fileSymlinksSupported) {
    // 2a: Forward dangling symlink plan.json -> auth.json and reverse auth.json -> plan.json.
    for (const [tag, linkName, targetName] of [
      ["forward-plan-to-auth", "plan.json", "auth.json"],
      ["reverse-auth-to-plan", "auth.json", "plan.json"],
      ["auth-to-plan-png", "auth.json", "plan.png"],
      ["plan-png-to-auth", "plan.png", "auth.json"],
      ["plan-to-plan-png", "plan.json", "plan.png"],
    ]) {
      const sub = path.join(dir, tag);
      await mkdir(sub, { recursive: true });
      await symlink(targetName, path.join(sub, linkName), "file");
      assert.equal(
        await pathsReferToSameFile(path.join(sub, linkName), path.join(sub, targetName)),
        true,
        `${tag}: dangling symlink must match its target path`,
      );
      await assert.rejects(
        preflightOutputConflicts({
          outDir: sub,
          extraOutputs: [
            { path: path.join(sub, "plan.json"), label: "the plan file" },
            { path: path.join(sub, "plan.png"), label: "the plan screenshot" },
            { path: path.join(sub, "auth.json"), label: "login state file" },
          ],
          writesRecord: false,
          writesRender: false,
        }),
        { code: "OUTPUT_CONFLICT" },
        `${tag}: colliding dangling symlink must be rejected`,
      );
    }

    // 2b: Chained dangling symlinks + directory alias (alias-dir/plan.json -> mid.json -> ../other/auth.json).
    const chainDir = path.join(dir, "chain");
    const realSub = path.join(chainDir, "real-sub");
    const aliasSub = path.join(chainDir, "alias-sub");
    const otherSub = path.join(chainDir, "other-sub");
    await mkdir(realSub, { recursive: true });
    await mkdir(otherSub, { recursive: true });
    await symlink(realSub, aliasSub, dirLinkType);
    await symlink(path.join("..", "other-sub", "auth.json"), path.join(realSub, "mid.json"), "file");
    await symlink("mid.json", path.join(realSub, "plan.json"), "file");
    assert.equal(
      await pathsReferToSameFile(path.join(aliasSub, "plan.json"), path.join(otherSub, "auth.json")),
      true,
    );
    await assert.rejects(
      preflightOutputConflicts({
        outDir: aliasSub,
        extraOutputs: [
          { path: path.join(aliasSub, "plan.json"), label: "the plan file" },
          { path: path.join(otherSub, "auth.json"), label: "login state file" },
        ],
      }),
      { code: "OUTPUT_CONFLICT" },
    );

    // 2c: Dangling symlink colliding with planned outputs (recording.webm / poster.png) or screenshot.
    const plannedSub = path.join(dir, "planned-dangling");
    await mkdir(plannedSub, { recursive: true });
    await symlink("recording.webm", path.join(plannedSub, "auth-to-rec.json"), "file");
    await symlink("poster.png", path.join(plannedSub, "auth-to-poster.json"), "file");
    await symlink("auth-target.json", path.join(plannedSub, "shot.png"), "file");
    await assert.rejects(
      preflightOutputConflicts({
        outDir: plannedSub,
        extraOutputs: [{ path: path.join(plannedSub, "auth-to-rec.json"), label: "login state file" }],
        writesRecord: true,
        writesRender: false,
      }),
      { code: "OUTPUT_CONFLICT" },
    );
    await assert.rejects(
      preflightOutputConflicts({
        outDir: plannedSub,
        extraOutputs: [{ path: path.join(plannedSub, "auth-to-poster.json"), label: "login state file" }],
        writesRecord: false,
        writesRender: true,
        noGif: true,
      }),
      { code: "OUTPUT_CONFLICT" },
    );
    await assert.rejects(
      preflightOutputConflicts({
        outDir: plannedSub,
        extraOutputs: [{ path: path.join(plannedSub, "auth-target.json"), label: "login state file" }],
        steps: [{ action: "screenshot", file: "shot.png" }],
        writesRecord: true,
        writesRender: false,
      }),
      { code: "OUTPUT_CONFLICT" },
    );

    // 2d: Dangling symlink targeting missing subdir, regular-file parent, or symlink loop must be rejected.
    const edgeSub = path.join(dir, "dangling-edges");
    await mkdir(edgeSub, { recursive: true });
    await writeFile(path.join(edgeSub, "plain.txt"), "not a dir");
    await symlink(path.join("missing-sub", "plan.json"), path.join(edgeSub, "to-missing-sub.json"), "file");
    await symlink(path.join("plain.txt", "plan.json"), path.join(edgeSub, "to-file-parent.json"), "file");
    await symlink("loop-b.json", path.join(edgeSub, "loop-a.json"), "file");
    await symlink("loop-a.json", path.join(edgeSub, "loop-b.json"), "file");
    for (const badName of ["to-missing-sub.json", "to-file-parent.json", "loop-a.json"]) {
      await assert.rejects(
        preflightOutputConflicts({
          extraOutputs: [{ path: path.join(edgeSub, badName), label: "the plan file" }],
        }),
        { code: "OUTPUT_CONFLICT" },
      );
    }

    // 2e: Legitimate non-conflicting dangling symlink in an existing directory + distinct auth.json must succeed.
    const okSub = path.join(dir, "dangling-ok");
    await mkdir(okSub, { recursive: true });
    await symlink("distinct-plan.json", path.join(okSub, "plan.json"), "file");
    await preflightOutputConflicts({
      outDir: okSub,
      extraOutputs: [
        { path: path.join(okSub, "plan.json"), label: "the plan file" },
        { path: path.join(okSub, "plan.png"), label: "the plan screenshot" },
        { path: path.join(okSub, "auth.json"), label: "login state file" },
      ],
    });
  }

  // 3) Deterministic mocked-fs fallback ensuring dangling file-symlink & loop coverage even on restricted environments.
  const mockRoot = path.resolve(dir, "mock-root");
  const mockPlan = path.join(mockRoot, "plan.json");
  const mockAuth = path.join(mockRoot, "auth.json");
  const mockFs = {
    async realpath(p) {
      const r = path.resolve(p);
      if (r === mockRoot) return mockRoot;
      throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    },
    async lstat(p) {
      if (path.resolve(p) === mockPlan) return { isSymbolicLink: () => true, isDirectory: () => false, isFile: () => false };
      throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    },
    async readlink(p) {
      if (path.resolve(p) === mockPlan) return "auth.json";
      throw Object.assign(new Error("EINVAL"), { code: "EINVAL" });
    },
    async stat(p) {
      if (path.resolve(p) === mockRoot) return { isDirectory: () => true, isFile: () => false, ino: 0n, dev: 0n };
      throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    },
    readFile,
  };
  assert.equal(await pathsReferToSameFile(mockPlan, mockAuth, mockFs), true);
  await assert.rejects(
    preflightOutputConflicts({
      outDir: mockRoot,
      extraOutputs: [
        { path: mockPlan, label: "the plan file" },
        { path: mockAuth, label: "login state file" },
      ],
      fs: mockFs,
    }),
    { code: "OUTPUT_CONFLICT" },
  );
});

test("preflight rejects screenshot regular-file ancestors with zero GET/POST and uncreatable outDir paths while allowing valid nested dirs and junctions", { timeout: 90000 }, async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "tabretake-preflight-ancestors-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const dirLinkType = process.platform === "win32" ? "junction" : "dir";

  let getCount = 0;
  let postCount = 0;
  const server = createServer((req, res) => {
    if (req.method === "POST") {
      postCount += 1;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    getCount += 1;
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.end('<!doctype html><button id="submit" onclick="fetch(\'/submit\',{method:\'POST\'})">Submit</button>');
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}/`;

  // 1) Screenshot under an existing regular file (plain.txt/shot.png) must fail preflight with ZERO GET/POST across record, preview, and run.
  const shotOut = path.join(dir, "shot-out");
  await mkdir(shotOut, { recursive: true });
  const plainFile = path.join(shotOut, "plain.txt");
  await writeFile(plainFile, "NOT_A_DIR");
  const existingSubDir = path.join(shotOut, "existing-dir");
  await mkdir(existingSubDir, { recursive: true });
  const tempLinkTarget = path.join(shotOut, "temp-target");
  const danglingParent = path.join(shotOut, "dangling-parent");
  await mkdir(tempLinkTarget, { recursive: true });
  await symlink(tempLinkTarget, danglingParent, dirLinkType);
  await rm(tempLinkTarget, { recursive: true, force: true });

  for (const badShot of ["plain.txt/shot.png", "plain.txt/sub/shot.png", "existing-dir", "dangling-parent/shot.png"]) {
    const storyPath = path.join(dir, `story-${badShot.replace(/[^a-z0-9]/gi, "_")}.json`);
    await writeFile(storyPath, JSON.stringify({
      url,
      viewport: { width: 480, height: 320 },
      initialWait: 0,
      tail: 50,
      steps: [
        { action: "click", selector: "#submit", pause: 20 },
        { action: "screenshot", file: badShot },
      ],
    }));
    await assert.rejects(
      executeRecord({ config: storyPath, out: shotOut }, { reporter: silentReporter }),
      { code: "OUTPUT_CONFLICT" },
      `record must reject screenshot ${badShot}`,
    );
    await assert.rejects(
      executeRecord({ config: storyPath, out: shotOut, headless: true }, { command: "preview", reporter: silentReporter }),
      { code: "OUTPUT_CONFLICT" },
      `preview must reject screenshot ${badShot}`,
    );
    await assert.rejects(
      exec(process.execPath, [cli, "run", "--config", storyPath, "--out", shotOut, "--no-gif", "--no-captions", "--json"], {
        cwd: dir, windowsHide: true, timeout: 30000,
      }),
      (error) => JSON.parse(error.stdout).error.code === "OUTPUT_CONFLICT",
      `run CLI must reject screenshot ${badShot}`,
    );
  }
  assert.equal(getCount, 0, "screenshot ancestor conflicts must fail before any GET");
  assert.equal(postCount, 0, "screenshot ancestor conflicts must fail before any POST");
  assert.equal(await readFile(plainFile, "utf8"), "NOT_A_DIR");

  // 2) Uncreatable outDir itself or regular-file / broken-link parent of outDir must fail preflight before opening browser.
  const notADir = path.join(dir, "not-a-dir");
  await writeFile(notADir, "REGULAR_FILE");
  const realDir = path.join(dir, "real-dir");
  const liveJunc = path.join(dir, "live-junc");
  await mkdir(realDir, { recursive: true });
  await symlink(realDir, liveJunc, dirLinkType);
  const brokenTarget = path.join(dir, "broken-target");
  const brokenJunc = path.join(dir, "broken-junc");
  await mkdir(brokenTarget, { recursive: true });
  await symlink(brokenTarget, brokenJunc, dirLinkType);
  await rm(brokenTarget, { recursive: true, force: true });

  const cleanStory = path.join(dir, "clean-story.json");
  await writeFile(cleanStory, JSON.stringify({
    url,
    viewport: { width: 480, height: 320 },
    initialWait: 0,
    tail: 50,
    steps: [{ action: "click", selector: "#submit", pause: 20 }],
  }));

  for (const badOutDir of [
    notADir,
    path.join(notADir, "media"),
    path.join(notADir, "a", "b", "media"),
    brokenJunc,
    path.join(brokenJunc, "media"),
  ]) {
    await assert.rejects(
      preflightOutputConflicts({
        outDir: badOutDir,
        writesRecord: true,
        writesRender: true,
      }),
      { code: "OUTPUT_CONFLICT" },
      `preflightOutputConflicts must reject uncreatable outDir ${badOutDir}`,
    );
    await assert.rejects(
      executeRecord({ config: cleanStory, out: badOutDir }, { reporter: silentReporter }),
      { code: "OUTPUT_CONFLICT" },
      `record must reject uncreatable outDir ${badOutDir}`,
    );
  }
  assert.equal(getCount, 0, "uncreatable outDir must fail before any GET");
  assert.equal(postCount, 0, "uncreatable outDir must fail before any POST");

  // 3) Valid missing multi-level outDir and supported live directory junction (plus valid nested screenshot dirs) remain allowed.
  for (const okOutDir of [
    path.join(dir, "missing-1", "missing-2", "media"),
    liveJunc,
    path.join(liveJunc, "missing-sub", "media"),
  ]) {
    await preflightOutputConflicts({
      outDir: okOutDir,
      steps: [{ action: "screenshot", file: "nested/a/b/shot.png" }],
      writesRecord: true,
      writesRender: true,
    });
  }
});

test("save-stage render recovery isolates output subdirectory when staged screenshots collide with render artifact names", { timeout: 90000 }, async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "tabretake-recsave-shot-collide-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  let lateLock = null;
  const outDir = path.join(dir, "out");
  await mkdir(outDir, { recursive: true });
  const server = createServer(async (_req, res) => {
    if (!lateLock) lateLock = await acquirePublishLock(outDir);
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.end(`<!doctype html><button id="go" onclick="document.getElementById('st').textContent='Done'">Go</button><div id="st">Idle</div>`);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const storyPath = path.join(dir, "story.json");
  await writeFile(storyPath, JSON.stringify({
    url: `http://127.0.0.1:${server.address().port}/`,
    viewport: { width: 420, height: 260 },
    initialWait: 0,
    tail: 60,
    steps: [
      { action: "click", selector: "#go", pause: 20 },
      { action: "screenshot", file: "poster.png" },
    ],
  }));

  try {
    let err;
    await assert.rejects(
      executeRecord({ config: storyPath, out: outDir }, { reporter: silentReporter }),
      (error) => {
        err = error;
        return true;
      },
    );
    assert.equal(err.code, "OUTPUT_BUSY");
    assert.equal(err.stage, "save");
    assert.equal(err.recovery?.command, "render");
    assert.notEqual(err.recovery?.outputDir, err.recovery?.stageDir, "colliding staged poster.png requires isolated recovery subdir");
    assert.ok(err.recovery?.args?.includes("--out"), "recovery args must pass --out to isolated subdirectory");

    const stagedShot = err.recovery?.screenshots?.[0];
    assert.ok(stagedShot && existsSync(stagedShot));
    const shotBytesBefore = await readFile(stagedShot);

    const { stdout } = await exec(process.execPath, [
      cli, err.recovery.command, ...err.recovery.args, "--no-gif", "--no-captions", "--json",
    ], { cwd: dir, windowsHide: true, timeout: 60000 });
    assert.equal(JSON.parse(stdout).ok, true);

    const shotBytesAfter = await readFile(stagedShot);
    assert.equal(shotBytesBefore.equals(shotBytesAfter), true, "staged screenshot poster.png must not be overwritten by rendered poster.png");
    assert.ok((await stat(path.join(err.recovery.outputDir, "poster.png"))).size > 100);
    assert.ok((await stat(path.join(err.recovery.outputDir, "demo-16x9.mp4"))).size > 100);

    // Nested path under a reserved render filename (e.g. poster.png/sub.png) also triggers an isolated recovery subdir.
    const { buildSaveFailureError } = await import("../scripts/lib/record-save.mjs");
    const nestedErr = buildSaveFailureError(Object.assign(new Error("busy"), { code: "OUTPUT_BUSY" }), {
      outDir,
      stageDir: err.recovery.stageDir,
      recordPath: err.recovery.recordPath,
      videoPath: err.recovery.videoPath,
      screenshots: [path.join(err.recovery.stageDir, "poster.png", "sub.png")],
    });
    assert.notEqual(nestedErr.recovery?.outputDir, err.recovery.stageDir);
  } finally {
    await lateLock?.release();
  }
});
