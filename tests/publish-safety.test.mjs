import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { ffmpeg } from "../scripts/lib/ffmpeg.mjs";
import { acquirePublishLock, LOCK_FILE_NAME } from "../scripts/lib/publish-lock.mjs";
import { publishTake } from "../scripts/lib/take.mjs";

const exec = promisify(execFile);
const cli = fileURLToPath(new URL("../bin/tabretake.mjs", import.meta.url));
const takeUrl = new URL("../scripts/lib/take.mjs", import.meta.url).href;

test("rollback rename failure preserves unique backups, recovers remaining files, and reports backup path", { timeout: 120000 }, async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "tabretake-rollback-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const source = path.join(dir, "source.mp4");
  await ffmpeg([
    "-f", "lavfi", "-i", "color=c=red:s=320x180:r=30:d=0.6",
    "-c:v", "libx264", "-pix_fmt", "yuv420p", source,
  ]);
  const config = path.join(dir, "marks.json");
  await writeFile(config, JSON.stringify({ video: source, marks: [] }));

  for (const mode of ["restore-backup-fails", "both-rollback-renames-fail"]) {
    const out = path.join(dir, `out-${mode}`);
    await mkdir(out, { recursive: true });
    await writeFile(path.join(out, "demo-16x9.mp4"), "OLD_VIDEO_BACKUP");
    await writeFile(path.join(out, "poster.png"), "OLD_POSTER_BACKUP");
    await writeFile(path.join(out, "last-success.json"), JSON.stringify({
      artifacts: [
        { kind: "video", path: "demo-16x9.mp4" },
        { kind: "poster", path: "poster.png" },
      ],
    }, null, 2));

    const preload = `
      import fs from "node:fs/promises";
      import path from "node:path";
      import { syncBuiltinESMExports } from "node:module";
      const origRename = fs.rename;
      const outDir = ${JSON.stringify(out)};
      const mode = ${JSON.stringify(mode)};
      let publishFailed = false;
      fs.rename = async (src, dst) => {
        const s = String(src), d = String(dst);
        if (!publishFailed && d === path.join(outDir, "last-success.json") && !s.includes(".previous-")) {
          publishFailed = true;
          throw Object.assign(new Error("INJECTED_PUBLISH_FAIL"), { code: "EACCES" });
        }
        if (publishFailed) {
          if (mode === "restore-backup-fails" && s.includes(".previous-") && d === path.join(outDir, "poster.png")) {
            throw Object.assign(new Error("INJECTED_RESTORE_BACKUP_FAIL"), { code: "EPERM" });
          }
          if (mode === "both-rollback-renames-fail" && (s === path.join(outDir, "poster.png") || d === path.join(outDir, "poster.png"))) {
            throw Object.assign(new Error("INJECTED_BOTH_ROLLBACK_FAIL"), { code: "EPERM" });
          }
        }
        return origRename(src, dst);
      };
      syncBuiltinESMExports();
    `;

    let detail;
    await assert.rejects(
      exec(process.execPath, [
        "--import", `data:text/javascript,${encodeURIComponent(preload)}`,
        cli, "render", "--config", config, "--out", out, "--no-gif", "--no-captions", "--json",
      ], { cwd: dir, windowsHide: true, timeout: 60000 }),
      (error) => {
        detail = JSON.parse(error.stdout).error;
        return true;
      },
    );

    // Best-effort recovery must restore demo-16x9.mp4 even though poster.png rollback failed.
    assert.equal(await readFile(path.join(out, "demo-16x9.mp4"), "utf8"), "OLD_VIDEO_BACKUP", `${mode}: demo-16x9.mp4 must be restored`);
    assert.equal(detail.code, "PUBLISH_ROLLBACK_FAILED");

    // Unique backup for poster.png must NOT be deleted and must be reported explicitly.
    const backupDir = detail.recovery?.backupDir;
    assert.ok(backupDir, `${mode}: must report an explicit backupDir recovery path`);
    assert.ok(detail.hint.includes(backupDir), `${mode}: hint must include the explicit backupDir path`);
    assert.ok(existsSync(backupDir), `${mode}: backupDir must still exist on disk`);
    const posterEntry = detail.recovery?.files?.find((entry) => entry.file === "poster.png");
    assert.ok(posterEntry?.backup && existsSync(posterEntry.backup), `${mode}: unique backup file for poster.png must be preserved`);
    assert.equal(await readFile(posterEntry.backup, "utf8"), "OLD_POSTER_BACKUP", `${mode}: preserved backup content must match original`);
    assert.equal(existsSync(path.join(out, ".tabretake-publish.lock")), false, `${mode}: publish lock must be released`);
  }
});

test("stale publish lock from a crashed holder is reclaimed while active or unverifiable locks are preserved", { timeout: 60000 }, async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "tabretake-lock-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const out = path.join(dir, "out");
  await mkdir(out, { recursive: true });
  const lockPath = path.join(out, ".tabretake-publish.lock");

  // 1. Spawn a real process holding the lock via publishTake, then crash it with SIGKILL.
  const stageCrash = path.join(out, ".tabretake-take-crash");
  await mkdir(path.join(stageCrash, "assets"), { recursive: true });
  await writeFile(path.join(stageCrash, "demo-16x9.mp4"), "crash-take");

  const holderScript = path.join(dir, "holder.mjs");
  await writeFile(holderScript, `
    import fs from "node:fs/promises";
    import { syncBuiltinESMExports } from "node:module";
    fs.mkdtemp = async () => {
      const keepAlive = setInterval(() => {}, 10000);
      console.log("LOCK_HELD");
      await new Promise(() => { void keepAlive; });
    };
    syncBuiltinESMExports();
    const { publishTake } = await import(${JSON.stringify(takeUrl)});
    const [stage, outDir, videoPath] = process.argv.slice(2);
    await publishTake(stage, outDir, [{ kind: "video", path: videoPath }]);
  `);

  const spawnHolder = async (stageDir) => {
    const child = spawn(process.execPath, [holderScript, stageDir, out, path.join(stageDir, "demo-16x9.mp4")], {
      windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
    });
    t.after(() => { if (child.exitCode === null) child.kill("SIGKILL"); });
    await new Promise((resolve, reject) => {
      let stderr = "";
      child.stdout.on("data", (chunk) => { if (chunk.toString().includes("LOCK_HELD")) resolve(); });
      child.stderr.on("data", (chunk) => { stderr += chunk.toString(); });
      child.on("exit", (code) => reject(new Error(`holder exited early (${code}): ${stderr}`)));
    });
    return child;
  };

  const crashed = await spawnHolder(stageCrash);
  crashed.kill("SIGKILL");
  await new Promise((resolve) => crashed.on("exit", resolve));
  assert.ok(existsSync(lockPath), "crashed holder should leave lock file behind");

  // Next publishTake must safely reclaim the dead process's stale lock and succeed.
  const stageRecover = path.join(out, ".tabretake-take-recover");
  await mkdir(path.join(stageRecover, "assets"), { recursive: true });
  await writeFile(path.join(stageRecover, "demo-16x9.mp4"), "recovered-take");
  await publishTake(stageRecover, out, [{ kind: "video", path: path.join(stageRecover, "demo-16x9.mp4") }]);
  assert.equal(await readFile(path.join(out, "demo-16x9.mp4"), "utf8"), "recovered-take");
  assert.equal(existsSync(lockPath), false, "lock should be removed after successful publish");

  // 2. Active lock held by a live process must NOT be deleted.
  const stageLive = path.join(out, ".tabretake-take-live");
  await mkdir(path.join(stageLive, "assets"), { recursive: true });
  await writeFile(path.join(stageLive, "demo-16x9.mp4"), "live-take");
  const live = await spawnHolder(stageLive);
  assert.equal(live.exitCode, null, "live holder must remain running while holding the lock");
  const liveLockBefore = await readFile(lockPath, "utf8");

  const stageContender = path.join(out, ".tabretake-take-contender");
  await mkdir(path.join(stageContender, "assets"), { recursive: true });
  await writeFile(path.join(stageContender, "demo-16x9.mp4"), "contender-take");
  await assert.rejects(
    publishTake(stageContender, out, [{ kind: "video", path: path.join(stageContender, "demo-16x9.mp4") }]),
    { code: "OUTPUT_BUSY" },
  );
  assert.equal(live.exitCode, null, "live holder must still be running after contender rejection");
  assert.equal(await readFile(lockPath, "utf8"), liveLockBefore, "active lock must remain untouched");
  live.kill("SIGKILL");
  await new Promise((resolve) => live.on("exit", resolve));
  await rm(lockPath, { force: true });

  // 3. Unverifiable lock files (corrupt/empty or different host) must NOT be deleted.
  for (const [label, content] of [
    ["empty", ""],
    ["remote-host", JSON.stringify({ pid: 999999, host: "different-host.invalid", token: "tok", createdAt: Date.now() })],
  ]) {
    await writeFile(lockPath, content);
    const stageBad = path.join(out, `.tabretake-take-${label}`);
    await mkdir(path.join(stageBad, "assets"), { recursive: true });
    await writeFile(path.join(stageBad, "demo-16x9.mp4"), "blocked-take");
    await assert.rejects(
      publishTake(stageBad, out, [{ kind: "video", path: path.join(stageBad, "demo-16x9.mp4") }]),
      { code: "OUTPUT_BUSY" },
    );
    assert.equal(await readFile(lockPath, "utf8"), content, `${label} lock must not be deleted`);
    await rm(lockPath, { force: true });
  }
});

test("post-publish cleanup failure in run does not report a nonexistent recovery path", { timeout: 120000 }, async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "tabretake-cleanup-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const server = createServer((_req, res) => {
    res.setHeader("Content-Type", "text/html");
    res.end("<button id='go'>Go</button>");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const storyPath = path.join(dir, "story.json");
  await writeFile(storyPath, JSON.stringify({
    url: `http://127.0.0.1:${server.address().port}`,
    viewport: { width: 320, height: 180 },
    initialWait: 0,
    tail: 300,
    steps: [{ action: "click", selector: "#go", pause: 200 }],
  }));

  for (const mode of ["lock", "stage"]) {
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
        if (mode === "lock" && t === path.join(outDir, ".tabretake-publish.lock")) {
          throw Object.assign(new Error("INJECTED_LOCK_CLEANUP_FAIL"), { code: "EPERM" });
        }
        if (mode === "stage" && path.dirname(t) === outDir && path.basename(t).startsWith(".tabretake-take-")) {
          throw Object.assign(new Error("INJECTED_STAGE_CLEANUP_FAIL"), { code: "EBUSY" });
        }
        return origRm(target, opts);
      };
      syncBuiltinESMExports();
    `;

    let detail;
    await assert.rejects(
      exec(process.execPath, [
        "--import", `data:text/javascript,${encodeURIComponent(preload)}`,
        cli, "run", "--config", storyPath, "--out", out, "--no-gif", "--no-captions", "--json",
      ], { cwd: dir, windowsHide: true, timeout: 90000 }),
      (error) => {
        detail = JSON.parse(error.stdout).error;
        return true;
      },
    );

    assert.equal(detail.code, "OUTPUT_CLEANUP_FAILED");
    assert.ok(existsSync(path.join(out, "record.json")), "published record.json should already exist in outDir");
    const reportedConfig = detail.recovery?.args?.[1];
    assert.equal(reportedConfig, undefined, "must not report a deleted stage record.json as recovery");
    assert.doesNotMatch(detail.hint, /Recording saved separately|tabretake render --config/, "hint must not suggest rendering a missing stage record.json");
  }
});

test("story or config inputs colliding with record.json or last-success.json are rejected before actions", { timeout: 90000 }, async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "tabretake-name-conflict-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  let hits = 0;
  const server = createServer((_req, res) => {
    hits += 1;
    res.setHeader("Content-Type", "text/html");
    res.end("<button id='go'>Go</button>");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}`;

  // Story file named record.json or last-success.json inside --out (with and without --readme)
  for (const name of ["record.json", "last-success.json"]) {
    for (const extra of [[], ["--readme"]]) {
      const out = path.join(dir, `${name.replace(".json", "")}-${extra.length}`);
      await mkdir(out, { recursive: true });
      const storyFile = path.join(out, name);
      const original = JSON.stringify({
        url,
        viewport: { width: 320, height: 180 },
        steps: [{ action: "click", selector: "#go" }],
      }, null, 2);
      await writeFile(storyFile, original);

      await assert.rejects(
        exec(process.execPath, [
          cli, "run", "--config", storyFile, "--out", out, "--no-captions", ...extra, "--json",
        ], { cwd: dir, windowsHide: true, timeout: 30000 }),
        (error) => {
          const detail = JSON.parse(error.stdout).error;
          assert.equal(detail.code, "OUTPUT_CONFLICT");
          assert.match(detail.message, new RegExp(name.replace(".", "\\.")));
          return true;
        },
      );
      assert.equal(hits, 0, `${name} conflict must fail before opening the browser`);
      assert.equal(await readFile(storyFile, "utf8"), original, `${name} must not be overwritten`);
      assert.deepEqual((await readdir(out)).filter((f) => f.startsWith(".tabretake-")), []);
    }
  }

  // Story with screenshot named record.json or last-success.json is also rejected before actions
  const shotOut = path.join(dir, "shot-conflict");
  await mkdir(shotOut, { recursive: true });
  const shotStory = path.join(shotOut, "story.json");
  await writeFile(shotStory, JSON.stringify({
    url,
    steps: [{ action: "screenshot", file: "sub/../record.json" }],
  }));
  await assert.rejects(
    exec(process.execPath, [cli, "run", "--config", shotStory, "--out", shotOut, "--json"], { cwd: dir, windowsHide: true }),
    (error) => JSON.parse(error.stdout).error.code === "OUTPUT_CONFLICT",
  );
  assert.equal(hits, 0);

  // Render with marks config named last-success.json inside --out is rejected before FFmpeg
  const source = path.join(dir, "source.mp4");
  await ffmpeg([
    "-f", "lavfi", "-i", "color=c=navy:s=320x180:r=30:d=0.5",
    "-c:v", "libx264", "-pix_fmt", "yuv420p", source,
  ]);
  const renderOut = path.join(dir, "render-conflict");
  await mkdir(renderOut, { recursive: true });
  const marksAsManifest = path.join(renderOut, "last-success.json");
  const marksOriginal = JSON.stringify({ video: source, marks: [] }, null, 2);
  await writeFile(marksAsManifest, marksOriginal);
  await assert.rejects(
    exec(process.execPath, [cli, "render", "--config", marksAsManifest, "--out", renderOut, "--no-gif", "--json"], { cwd: dir, windowsHide: true }),
    (error) => JSON.parse(error.stdout).error.code === "OUTPUT_CONFLICT",
  );
  assert.equal(await readFile(marksAsManifest, "utf8"), marksOriginal);
  assert.deepEqual((await readdir(renderOut)).filter((f) => f.startsWith(".tabretake-")), []);

  // Valid render --config <out>/record.json --out <out> (a recorded timeline) MUST still succeed
  const validOut = path.join(dir, "valid-record-render");
  await mkdir(validOut, { recursive: true });
  const timelinePath = path.join(validOut, "record.json");
  const timelineOriginal = JSON.stringify({ video: source, events: [] }, null, 2);
  await writeFile(timelinePath, timelineOriginal);
  const { stdout } = await exec(process.execPath, [
    cli, "render", "--config", timelinePath, "--out", validOut, "--no-gif", "--no-captions", "--json",
  ], { cwd: dir, windowsHide: true, timeout: 60000 });
  assert.equal(JSON.parse(stdout).ok, true);
  assert.equal(await readFile(timelinePath, "utf8"), timelineOriginal);
  assert.ok((await stat(path.join(validOut, "demo-16x9.mp4"))).size > 0);
});

test("publish lock release never removes a replaced or emptied lock and never auto-deletes a stale reclaim lock", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "tabretake-lock-guards-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  // 1. release() must not delete a lock file that became empty or anomalous (e.g. another writer mid-write).
  for (const [label, replacement] of [
    ["empty", ""],
    ["corrupt", "{not-json"],
    ["other-token", JSON.stringify({ pid: process.pid, host: os.hostname(), token: "other-owner", createdAt: Date.now() })],
  ]) {
    const out = path.join(dir, `release-${label}`);
    await mkdir(out, { recursive: true });
    const lock = await acquirePublishLock(out);
    await writeFile(lock.lockFile, replacement);
    await lock.release();
    assert.equal(existsSync(lock.lockFile), true, `${label}: release must not delete lock without matching token`);
    assert.equal(await readFile(lock.lockFile, "utf8"), replacement);
  }

  // 2. Existing reclaim lock (even with dead PID) must NOT be auto-deleted; must fail conservatively with both paths.
  const outReclaim = path.join(dir, "stale-reclaim");
  await mkdir(outReclaim, { recursive: true });
  const deadMain = JSON.stringify({ pid: 999999, host: os.hostname(), token: "dead-main", createdAt: 1 });
  const deadReclaim = JSON.stringify({ pid: 999999, host: os.hostname(), token: "dead-reclaim", createdAt: 1 });
  const mainLockPath = path.join(outReclaim, LOCK_FILE_NAME);
  const reclaimLockPath = path.join(outReclaim, ".tabretake-publish.reclaim.lock");
  await writeFile(mainLockPath, deadMain);
  await writeFile(reclaimLockPath, deadReclaim);

  await assert.rejects(
    acquirePublishLock(outReclaim),
    (error) => {
      assert.equal(error.code, "OUTPUT_BUSY");
      assert.ok(error.hint.includes(reclaimLockPath), "hint must include reclaim lock path");
      assert.ok(error.hint.includes(mainLockPath), "hint must include main lock path");
      return true;
    },
  );
  assert.equal(await readFile(reclaimLockPath, "utf8"), deadReclaim, "stale reclaim lock must not be auto-deleted");
  assert.equal(await readFile(mainLockPath, "utf8"), deadMain, "main lock must remain untouched when reclaim is blocked");
});

test("capture --run post-publish cleanup failure reports render stage and outputDir without replay run command", { timeout: 90000 }, async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "tabretake-capture-cleanup-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const server = createServer((_req, res) => {
    res.setHeader("Content-Type", "text/html");
    res.end("<button id='go'>Go</button>");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const storyPath = path.join(dir, "story.json");
  const out = path.join(dir, "media-out");
  await mkdir(out, { recursive: true });
  await writeFile(storyPath, JSON.stringify({
    url: `http://127.0.0.1:${server.address().port}`,
    viewport: { width: 320, height: 180 },
    initialWait: 0,
    tail: 300,
    steps: [{ action: "click", selector: "#go", pause: 200 }],
  }));

  const captureUrl = new URL("../scripts/capture.mjs", import.meta.url).href;
  const preload = `
    import fs from "node:fs/promises";
    import path from "node:path";
    import { syncBuiltinESMExports } from "node:module";
    const origRm = fs.rm;
    const outDir = ${JSON.stringify(out)};
    fs.rm = async (target, opts) => {
      if (String(target) === path.join(outDir, ".tabretake-publish.lock")) {
        throw Object.assign(new Error("INJECTED_LOCK_CLEANUP_FAIL"), { code: "EPERM" });
      }
      return origRm(target, opts);
    };
    syncBuiltinESMExports();
  `;
  const runner = `
    import { runCapturedStory } from ${JSON.stringify(captureUrl)};
    try {
      await runCapturedStory({ "media-out": ${JSON.stringify(out)}, "no-gif": true, "no-captions": true }, {
        reporter: { log() {}, warn() {} },
        storyPath: ${JSON.stringify(storyPath)},
      });
    } catch (error) {
      console.log(JSON.stringify({
        code: error.code,
        stage: error.stage,
        recovery: error.recovery,
        hint: error.hint,
      }));
      process.exitCode = 1;
    }
  `;

  let detail;
  await assert.rejects(
    exec(process.execPath, [
      "--import", `data:text/javascript,${encodeURIComponent(preload)}`,
      "--input-type=module",
      "-e", runner,
    ], { cwd: dir, windowsHide: true, timeout: 60000 }),
    (error) => {
      const stdout = String(error.stdout ?? "").trim();
      const stderr = String(error.stderr ?? "").trim();
      assert.ok(
        stdout,
        `Expected JSON error output on stdout (exit code ${error.code}).${stderr ? `\nstderr:\n${stderr}` : ""}`,
      );
      try {
        detail = JSON.parse(stdout);
      } catch (parseError) {
        assert.fail(
          `Invalid JSON on stdout (${parseError.message}).\nstdout:\n${stdout}${stderr ? `\nstderr:\n${stderr}` : ""}`,
        );
      }
      return true;
    },
  );

  assert.equal(detail.code, "OUTPUT_CLEANUP_FAILED");
  assert.equal(detail.stage, "render");
  assert.equal(detail.recovery?.outputDir, out);
  assert.equal(detail.recovery?.command, undefined, "must not suggest a replay command after publish succeeded");
  assert.equal(detail.recovery?.storyPath, storyPath);
  assert.doesNotMatch(detail.hint, /Retry:|tabretake run/, "hint must not tell user to replay captured actions");
  assert.ok(existsSync(path.join(out, "demo-16x9.mp4")), "published video should already exist in outDir");
});
