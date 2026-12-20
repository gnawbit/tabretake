import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { copyFile, link, lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { preflightOutputConflicts } from "../scripts/lib/output-paths.mjs";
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

  // 2b-3: Active publish lock returns OUTPUT_BUSY, leaves old files untouched, and preserves new stage.
  const outBusy = path.join(dir, "out-busy");
  await mkdir(outBusy, { recursive: true });
  await writeFile(path.join(outBusy, "recording.webm"), "OLD_VIDEO_BUSY");
  await writeFile(path.join(outBusy, "record.json"), JSON.stringify({ take: 1 }));
  const lock = await acquirePublishLock(outBusy);
  try {
    let busyErr;
    await assert.rejects(
      executeRecord({ config: storyPath, out: outBusy }, { reporter: silentReporter }),
      (error) => {
        busyErr = error;
        return true;
      },
    );
    assert.equal(busyErr.code, "OUTPUT_BUSY");
    assert.equal(await readFile(path.join(outBusy, "recording.webm"), "utf8"), "OLD_VIDEO_BUSY");
    const busyStages = (await readdir(outBusy)).filter((name) => name.startsWith(".tabretake-take-"));
    assert.equal(busyStages.length, 1, "new recording stage must be preserved when publish lock is busy");
    assert.ok(`${busyErr.message}\n${busyErr.hint}`.includes(path.join(outBusy, busyStages[0])));
  } finally {
    await lock.release();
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

  // 2) Complete staged timeline preserved (busy lock): provides render-only recovery command that succeeds without hitting the page again.
  const outBusy = path.join(dir, "busy-render-recovery");
  await mkdir(outBusy, { recursive: true });
  const visitsBefore = getVisits();
  const lock = await acquirePublishLock(outBusy);
  let busyErr;
  try {
    await assert.rejects(
      executeRecord({ config: storyPath, out: outBusy }, { reporter: silentReporter }),
      (error) => {
        busyErr = error;
        return true;
      },
    );
  } finally {
    await lock.release();
  }
  assert.equal(getVisits(), visitsBefore + 1);
  assert.equal(busyErr.code, "OUTPUT_BUSY");
  assert.equal(busyErr.stage, "save");
  assert.equal(busyErr.recovery?.actionsExecuted, true);
  assert.equal(busyErr.recovery?.command, "render");
  assert.deepEqual(busyErr.recovery?.args, ["--config", busyErr.recovery.recordPath]);
  assert.ok(existsSync(busyErr.recovery.recordPath));
  assert.ok(existsSync(busyErr.recovery.videoPath));
  assert.match(busyErr.hint, /Browser actions already ran/);
  assert.match(busyErr.hint, /tabretake render --config/);
  assert.doesNotMatch(busyErr.hint, /tabretake run/);
  const jsonInfo = errorReport("record", busyErr).error;
  assert.equal(jsonInfo.recovery.command, "render");
  assert.equal(jsonInfo.recovery.recordPath, busyErr.recovery.recordPath);

  // Render directly from the preserved staged timeline without touching the server again.
  const recoveredOut = path.join(dir, "recovered-render");
  const { stdout } = await exec(
    process.execPath,
    [cli, busyErr.recovery.command, ...busyErr.recovery.args, "--out", recoveredOut, "--no-gif", "--no-captions", "--json"],
    { cwd: dir, windowsHide: true, timeout: 60000 },
  );
  assert.equal(JSON.parse(stdout).ok, true);
  assert.equal(getVisits(), visitsBefore + 1, "render-only recovery must not replay browser actions");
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
});
