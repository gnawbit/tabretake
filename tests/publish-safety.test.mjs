import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { copyFile, link, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { ffmpeg } from "../scripts/lib/ffmpeg.mjs";
import { acquirePublishLock, LOCK_FILE_NAME } from "../scripts/lib/publish-lock.mjs";
import { createRecordStage, publishRecordStage, stageRecordJsonFile, stageVideoFile } from "../scripts/lib/record-save.mjs";
import * as takeModule from "../scripts/lib/take.mjs";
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

test("run preflights screenshot, final artifact, input, and path-alias conflicts before browser actions", { timeout: 120000 }, async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "tabretake-preflight-run-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  let hits = 0;
  const server = createServer((req, res) => {
    hits += 1;
    res.setHeader("Content-Type", "text/html");
    res.end('<button id="go" onclick="fetch(\'/clicked\')">Go</button>');
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}/`;
  const makeStory = (steps) => JSON.stringify({
    url,
    viewport: { width: 320, height: 180 },
    initialWait: 0,
    tail: 200,
    steps,
  }, null, 2);

  // 1) Screenshot poster.png (and relative/leading-slash/case aliases) rejected in run even with --no-gif; existing poster.png preserved.
  const posterCases = ["poster.png", "./poster.png", "shots/../poster.png", "/poster.png"];
  if (process.platform === "win32" || process.platform === "darwin") posterCases.push("POSTER.PNG");
  for (const [i, file] of posterCases.entries()) {
    const out = path.join(dir, `poster-${i}`);
    await mkdir(out, { recursive: true });
    await writeFile(path.join(out, "poster.png"), "OLD_POSTER");
    const story = path.join(dir, `poster-story-${i}.json`);
    await writeFile(story, makeStory([
      { action: "click", selector: "#go", pause: 50 },
      { action: "screenshot", file },
    ]));
    for (const jsonFlag of [true, false]) {
      await assert.rejects(
        exec(process.execPath, [
          cli, "run", "--config", story, "--out", out, "--no-gif", "--no-captions",
          ...(jsonFlag ? ["--json"] : []),
        ], { cwd: dir, windowsHide: true, timeout: 30000 }),
        (error) => {
          if (jsonFlag) {
            const detail = JSON.parse(error.stdout).error;
            assert.equal(detail.code, "OUTPUT_CONFLICT");
            assert.match(detail.message, /poster\.png/i);
          } else {
            assert.match(error.stderr, /Error: .*poster\.png/i);
          }
          return true;
        },
      );
    }
    assert.equal(await readFile(path.join(out, "poster.png"), "utf8"), "OLD_POSTER");
    assert.deepEqual((await readdir(out)).filter((name) => name.startsWith(".tabretake-")), []);
  }

  // 2) Story config named recording.webm inside --out, through a directory symlink/junction alias, or via hard link.
  const realOut = path.join(dir, "real-out");
  const aliasOut = path.join(dir, "alias-out");
  await mkdir(realOut, { recursive: true });
  await symlink(realOut, aliasOut, process.platform === "win32" ? "junction" : "dir");
  const storyVideoPath = path.join(realOut, "recording.webm");
  const storyBody = makeStory([{ action: "click", selector: "#go", pause: 50 }]);
  await writeFile(storyVideoPath, storyBody);
  const hardlinkStory = path.join(dir, "hardlink-story.json");
  await link(storyVideoPath, hardlinkStory);

  for (const [cfg, outArg] of [
    [storyVideoPath, realOut],
    [storyVideoPath, aliasOut],
    [hardlinkStory, realOut],
    ...(process.platform === "win32" || process.platform === "darwin" ? [[path.join(realOut, "RECORDING.WEBM"), realOut]] : []),
  ]) {
    await assert.rejects(
      exec(process.execPath, [
        cli, "run", "--config", cfg, "--out", outArg, "--no-gif", "--no-captions", "--json",
      ], { cwd: dir, windowsHide: true, timeout: 30000 }),
      (error) => {
        const detail = JSON.parse(error.stdout).error;
        assert.equal(detail.code, "OUTPUT_CONFLICT");
        assert.match(detail.message, /recording\.webm/i);
        return true;
      },
    );
    assert.equal(await readFile(storyVideoPath, "utf8"), storyBody, "story named recording.webm must stay intact");
  }
  assert.deepEqual((await readdir(realOut)).filter((name) => name.startsWith(".tabretake-")), []);

  // 3) Mode-dependent outputs, assets/, escaping paths, and duplicate screenshots rejected before browser.
  const modeCases = [
    { name: "gif-default", flags: [], steps: [{ action: "screenshot", file: "demo.gif" }], match: /demo\.gif/i },
    { name: "vertical-poster", flags: ["--vertical", "--no-gif"], steps: [{ action: "screenshot", file: "poster-9x16.png" }], match: /poster-9x16\.png/i },
    { name: "vertical-video", flags: ["--vertical", "--no-gif"], steps: [{ action: "screenshot", file: "demo-9x16.mp4" }], match: /demo-9x16\.mp4/i },
    { name: "assets-dir", flags: ["--no-gif"], steps: [{ action: "screenshot", file: "assets/shot.png" }], match: /assets/i },
    { name: "escape-out", flags: ["--no-gif"], steps: [{ action: "screenshot", file: "../escape.png" }], match: /inside the output directory/i },
    {
      name: "duplicate-shots",
      flags: ["--no-gif"],
      steps: [
        { action: "screenshot", file: "hero.png" },
        { action: "screenshot", file: "sub/../hero.png" },
      ],
      match: /Duplicate screenshot/i,
    },
  ];
  for (const item of modeCases) {
    const story = path.join(dir, `${item.name}.json`);
    const out = path.join(dir, `out-${item.name}`);
    await writeFile(story, makeStory([{ action: "click", selector: "#go", pause: 50 }, ...item.steps]));
    await assert.rejects(
      exec(process.execPath, [
        cli, "run", "--config", story, "--out", out, "--no-captions", ...item.flags, "--json",
      ], { cwd: dir, windowsHide: true, timeout: 30000 }),
      (error) => {
        const detail = JSON.parse(error.stdout).error;
        assert.equal(detail.code, "OUTPUT_CONFLICT");
        assert.match(detail.message, item.match);
        return true;
      },
    );
  }
  assert.equal(hits, 0, "every preflight conflict must fail before opening the browser");

  // 4) Legitimate run --config <out>/record.json --out <out> (recorded timeline) succeeds and preserves record.json & recording.webm.
  const validTimelineOut = path.join(dir, "valid-run-timeline");
  await mkdir(validTimelineOut, { recursive: true });
  const rawVideo = path.join(validTimelineOut, "recording.webm");
  await ffmpeg([
    "-f", "lavfi", "-i", "color=c=navy:s=320x180:r=30:d=0.4",
    "-c:v", "libvpx", rawVideo,
  ]);
  const rawVideoBefore = await readFile(rawVideo);
  const timelinePath = path.join(validTimelineOut, "record.json");
  const timelineBody = JSON.stringify({ video: "recording.webm", events: [] }, null, 2);
  await writeFile(timelinePath, timelineBody);
  const { stdout } = await exec(process.execPath, [
    cli, "run", "--config", timelinePath, "--out", validTimelineOut, "--no-gif", "--no-captions", "--json",
  ], { cwd: dir, windowsHide: true, timeout: 60000 });
  assert.equal(JSON.parse(stdout).ok, true);
  assert.equal(await readFile(timelinePath, "utf8"), timelineBody);
  assert.equal(rawVideoBefore.equals(await readFile(rawVideo)), true);

  // 5) publishTake defense-in-depth rejects duplicate artifact target paths before touching outDir.
  const dupStage = path.join(dir, ".tabretake-take-dup");
  const dupOut = path.join(dir, "dup-publish-out");
  await mkdir(path.join(dupStage, "assets"), { recursive: true });
  await mkdir(dupOut, { recursive: true });
  await writeFile(path.join(dupOut, "poster.png"), "KEEP_OLD_POSTER");
  await writeFile(path.join(dupStage, "poster.png"), "NEW_POSTER");
  await assert.rejects(
    publishTake(dupStage, dupOut, [
      { kind: "screenshot", path: path.join(dupStage, "poster.png") },
      { kind: "poster", path: path.join(dupStage, "poster.png"), layout: "landscape" },
    ]),
    { code: "OUTPUT_CONFLICT" },
  );
  assert.equal(await readFile(path.join(dupOut, "poster.png"), "utf8"), "KEEP_OLD_POSTER");
});

test("login save-state conflicts with story, upload, outputs, and aliases are rejected before login browser opens while normal login succeeds", { timeout: 120000 }, async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "tabretake-login-preflight-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  let hits = 0;
  const server = createServer((_req, res) => {
    hits += 1;
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.end('<!doctype html><button id="go" onclick="document.querySelector(\'#f\').click()">Go</button><input id="f" type="file" hidden>');
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}/`;

  const loginLog = path.join(dir, "login-calls.log");
  const hookScript = path.join(dir, "login-hook.mjs");
  const runnerScript = path.join(dir, "login-runner.mjs");
  const recordUrl = new URL("../scripts/record.mjs", import.meta.url).href;
  const runUrl = new URL("../scripts/run.mjs", import.meta.url).href;

  await writeFile(hookScript, `
    let logFile = "";
    export function initialize(data) {
      logFile = data.loginLog;
    }
    export async function load(url, context, nextLoad) {
      const result = await nextLoad(url, context);
      if (url.endsWith("/scripts/lib/browser.mjs")) {
        const source = typeof result.source === "string" ? result.source : Buffer.from(result.source).toString("utf8");
        const marker = "export async function loginAndSave(";
        const idx = source.indexOf(marker);
        if (idx >= 0) {
          const stub = [
            'import { appendFile as __appendLoginLog, mkdir as __mkdirLogin, writeFile as __writeLoginState } from "node:fs/promises";',
            'export async function loginAndSave(url, { statePath = path.resolve("auth.json") } = {}) {',
            '  await __appendLoginLog(' + JSON.stringify(logFile) + ', statePath + "\\\\n");',
            '  await __mkdirLogin(path.dirname(statePath), { recursive: true });',
            '  await __writeLoginState(statePath, JSON.stringify({ cookies: [], origins: [{ origin: "http://fixture.invalid", localStorage: [{ name: "demo", value: "fictional" }] }] }, null, 2));',
            '  return statePath;',
            '}',
          ].join("\\n");
          return { ...result, source: source.slice(0, idx) + stub };
        }
      }
      return result;
    }
  `);

  await writeFile(runnerScript, `
    import { register } from "node:module";
    const [payloadJson] = process.argv.slice(2);
    const payload = JSON.parse(payloadJson);
    register(${JSON.stringify(pathToFileURL(hookScript).href)}, { data: { loginLog: payload.loginLog } });
    const { executeRecord } = await import(${JSON.stringify(recordUrl)});
    const { runPipeline } = await import(${JSON.stringify(runUrl)});
    const reporter = { log() {}, warn() {} };
    try {
      if (payload.mode === "run") {
        await runPipeline(payload.values, { reporter });
      } else {
        await executeRecord(payload.values, { command: payload.mode, reporter });
      }
      console.log(JSON.stringify({ ok: true }));
    } catch (error) {
      console.log(JSON.stringify({ ok: false, code: error.code || null, message: error.message }));
      process.exitCode = 1;
    }
  `);

  const invoke = async ({ mode, cwd, values }) => {
    await rm(loginLog, { force: true });
    const hitsBefore = hits;
    let rawOut = "";
    try {
      const { stdout } = await exec(
        process.execPath,
        [runnerScript, JSON.stringify({ mode, values, loginLog })],
        { cwd, windowsHide: true, timeout: 60000 },
      );
      rawOut = stdout;
    } catch (error) {
      rawOut = String(error.stdout ?? "");
      if (!rawOut.trim()) {
        assert.fail(`login-runner crashed without JSON output: ${String(error.stderr ?? error.message)}`);
      }
    }
    const calls = (await readFile(loginLog, "utf8").catch(() => "")).split(/\r?\n/).filter(Boolean);
    return { ...JSON.parse(rawOut.trim()), loginCalls: calls.length, hitsDelta: hits - hitsBefore };
  };

  const makeStory = (steps) => JSON.stringify({
    url,
    viewport: { width: 480, height: 320 },
    initialWait: 0,
    tail: 50,
    steps,
  }, null, 2);

  // 1) Default auth.json colliding with --config auth.json in run / record / preview.
  for (const mode of ["run", "record", "preview"]) {
    const cdir = path.join(dir, `default-auth-${mode}`);
    const out = path.join(cdir, "out");
    await mkdir(cdir, { recursive: true });
    const authStory = path.join(cdir, "auth.json");
    const original = makeStory([{ action: "click", selector: "#go", pause: 0 }]);
    await writeFile(authStory, original);

    const res = await invoke({
      mode,
      cwd: cdir,
      values: { config: authStory, out, login: true, headless: true, "no-gif": true, "no-captions": true },
    });
    assert.equal(res.ok, false, `${mode}: default auth.json colliding with config must fail`);
    assert.equal(res.code, "OUTPUT_CONFLICT");
    assert.equal(res.loginCalls, 0, `${mode}: must reject before calling loginAndSave`);
    assert.equal(res.hitsDelta, 0, `${mode}: must reject before opening browser`);
    assert.equal(await readFile(authStory, "utf8"), original, `${mode}: config auth.json must stay intact`);
    assert.equal(existsSync(out), false, `${mode}: must not create output dir on preflight conflict`);
  }

  // 2) --save-state colliding with story via hard link, relative path, and case alias across run / record / preview.
  for (const mode of ["run", "record", "preview"]) {
    const cdir = path.join(dir, `story-alias-${mode}`);
    const out = path.join(cdir, "out");
    await mkdir(path.join(cdir, "sub"), { recursive: true });
    const storyPath = path.join(cdir, "story.json");
    const hardlinkPath = path.join(cdir, "auth-hardlink.json");
    const original = makeStory([{ action: "click", selector: "#go", pause: 0 }]);
    await writeFile(storyPath, original);
    await link(storyPath, hardlinkPath);

    const aliases = [hardlinkPath, path.join(cdir, "sub", "..", "story.json")];
    if (process.platform === "win32" || process.platform === "darwin") {
      aliases.push(path.join(cdir, "STORY.JSON"));
    }
    for (const saveState of aliases) {
      const res = await invoke({
        mode,
        cwd: cdir,
        values: { config: storyPath, out, login: true, "save-state": saveState, headless: true, "no-gif": true, "no-captions": true },
      });
      assert.equal(res.ok, false, `${mode}: ${saveState} must fail`);
      assert.equal(res.code, "OUTPUT_CONFLICT");
      assert.equal(res.loginCalls, 0);
      assert.equal(res.hitsDelta, 0);
      assert.equal(await readFile(storyPath, "utf8"), original);
    }
  }

  // 3) --save-state colliding with upload input directly, via junction/symlink alias, and via hard link across run / record / preview.
  for (const mode of ["run", "record", "preview"]) {
    const cdir = path.join(dir, `upload-alias-${mode}`);
    const out = path.join(cdir, "out");
    await mkdir(path.join(cdir, "fixtures"), { recursive: true });
    const uploadPath = path.join(cdir, "fixtures", "orders.csv");
    const originalCsv = "id,title\n1,fictional\n";
    await writeFile(uploadPath, originalCsv);
    const aliasDir = path.join(cdir, "alias-fixtures");
    await symlink(path.join(cdir, "fixtures"), aliasDir, process.platform === "win32" ? "junction" : "dir");
    const hardlinkUpload = path.join(cdir, "orders-link.csv");
    await link(uploadPath, hardlinkUpload);
    const storyPath = path.join(cdir, "story.json");
    await writeFile(storyPath, makeStory([{ action: "upload", selector: "#go", file: "fixtures/orders.csv", pause: 0 }]));

    for (const saveState of [uploadPath, path.join(aliasDir, "orders.csv"), hardlinkUpload]) {
      const res = await invoke({
        mode,
        cwd: cdir,
        values: {
          config: storyPath,
          out,
          login: true,
          "save-state": saveState,
          "allow-upload": ["fixtures/orders.csv"],
          headless: true,
          "no-gif": true,
          "no-captions": true,
        },
      });
      assert.equal(res.ok, false, `${mode}: upload conflict ${saveState} must fail`);
      assert.equal(res.code, "OUTPUT_CONFLICT");
      assert.equal(res.loginCalls, 0);
      assert.equal(res.hitsDelta, 0);
      assert.equal(await readFile(uploadPath, "utf8"), originalCsv);
    }
  }

  // 4) --save-state colliding with screenshots, planned outputs, outDir itself, assets/, or obsolete manifest exports.
  const outConflictDir = path.join(dir, "out-conflicts");
  const conflictOut = path.join(outConflictDir, "out");
  await mkdir(conflictOut, { recursive: true });
  await writeFile(path.join(conflictOut, "last-success.json"), JSON.stringify({
    artifacts: [{ kind: "video", path: "demo-9x16.mp4", layout: "vertical" }],
  }));
  const shotStory = path.join(outConflictDir, "story.json");
  await writeFile(shotStory, makeStory([
    { action: "click", selector: "#go", pause: 0 },
    { action: "screenshot", file: "shot.png" },
  ]));
  for (const [mode, saveState] of [
    ["run", path.join(conflictOut, "poster.png")],
    ["run", path.join(conflictOut, "recording.webm")],
    ["run", path.join(conflictOut, "shot.png")],
    ["run", path.join(conflictOut, "assets", "auth.json")],
    ["run", path.join(conflictOut, "demo-9x16.mp4")],
    ["run", conflictOut],
    ["record", path.join(conflictOut, "record.json")],
    ["record", path.join(conflictOut, "shot.png")],
    ["preview", path.join(conflictOut, "shot.png")],
  ]) {
    const res = await invoke({
      mode,
      cwd: outConflictDir,
      values: { config: shotStory, out: conflictOut, login: true, "save-state": saveState, headless: true, "no-gif": true, "no-captions": true },
    });
    assert.equal(res.ok, false, `${mode}: save-state=${saveState} must fail`);
    assert.equal(res.code, "OUTPUT_CONFLICT");
    assert.equal(res.loginCalls, 0);
    assert.equal(res.hitsDelta, 0);
  }

  // 5) Normal login flows MUST NOT be falsely rejected.
  // 5a: Existing auth.json refreshed with --login --storage-state auth.json --save-state auth.json (preview)
  const normDir = path.join(dir, "normal-login");
  await mkdir(normDir, { recursive: true });
  const normStory = path.join(normDir, "story.json");
  await writeFile(normStory, makeStory([{ action: "click", selector: "#go", pause: 0 }]));
  const normAuth = path.join(normDir, "auth.json");
  await writeFile(normAuth, JSON.stringify({ cookies: [], origins: [] }));
  const refreshRes = await invoke({
    mode: "preview",
    cwd: normDir,
    values: { config: normStory, out: path.join(normDir, "out-prev"), login: true, "storage-state": normAuth, "save-state": normAuth, headless: true },
  });
  assert.equal(refreshRes.ok, true, `refresh login should succeed: ${refreshRes.message}`);
  assert.equal(refreshRes.loginCalls, 1);
  assert.equal(refreshRes.hitsDelta, 1);
  assert.match(await readFile(normAuth, "utf8"), /fictional/);

  // 5b: Default auth.json in cwd with --out . (run) when config is story.json
  const dotOutDir = path.join(dir, "normal-dot-out");
  await mkdir(dotOutDir, { recursive: true });
  const dotStory = path.join(dotOutDir, "story.json");
  await writeFile(dotStory, makeStory([{ action: "click", selector: "#go", pause: 0 }]));
  const dotRes = await invoke({
    mode: "run",
    cwd: dotOutDir,
    values: { config: dotStory, out: dotOutDir, login: true, "no-gif": true, "no-captions": true },
  });
  assert.equal(dotRes.ok, true, `run --out . --login with distinct story.json should succeed: ${dotRes.message}`);
  assert.equal(dotRes.loginCalls, 1);
  assert.equal(dotRes.hitsDelta, 1);
  assert.ok(existsSync(path.join(dotOutDir, "auth.json")));

  // 5c: --save-state inside outDir with non-conflicting filename (record)
  const insideOut = path.join(dir, "normal-inside-out");
  const insideAuth = path.join(insideOut, "session.json");
  const insideRes = await invoke({
    mode: "record",
    cwd: normDir,
    values: { config: normStory, out: insideOut, login: true, "save-state": insideAuth },
  });
  assert.equal(insideRes.ok, true, `record with non-conflicting save-state inside out should succeed: ${insideRes.message}`);
  assert.equal(insideRes.loginCalls, 1);
  assert.equal(insideRes.hitsDelta, 1);
  assert.ok(existsSync(insideAuth));

  // 5d: Story named auth.json WITHOUT --login still works cleanly
  const noLoginDir = path.join(dir, "no-login-auth-story");
  await mkdir(noLoginDir, { recursive: true });
  const noLoginStory = path.join(noLoginDir, "auth.json");
  const noLoginBody = makeStory([{ action: "click", selector: "#go", pause: 0 }]);
  await writeFile(noLoginStory, noLoginBody);
  const noLoginRes = await invoke({
    mode: "record",
    cwd: noLoginDir,
    values: { config: noLoginStory, out: path.join(noLoginDir, "out") },
  });
  assert.equal(noLoginRes.ok, true, `record --config auth.json without --login should succeed: ${noLoginRes.message}`);
  assert.equal(noLoginRes.loginCalls, 0);
  assert.equal(noLoginRes.hitsDelta, 1);
  assert.equal(await readFile(noLoginStory, "utf8"), noLoginBody);

  // 6) Dangling symlinks between --save-state and planned outputs or screenshots are rejected before fake login opens.
  const danglingDir = path.join(dir, "dangling-login");
  const danglingOut = path.join(danglingDir, "out");
  await mkdir(danglingOut, { recursive: true });
  const danglingStory = path.join(danglingDir, "story.json");
  await writeFile(danglingStory, makeStory([
    { action: "click", selector: "#go", pause: 0 },
    { action: "screenshot", file: "shot.png" },
  ]));
  let canLinkFiles = true;
  const probeDangling = path.join(danglingDir, "probe-link");
  try {
    await symlink("probe-missing", probeDangling, "file");
  } catch (error) {
    if (error.code === "EPERM" || error.code === "EACCES") canLinkFiles = false;
    else throw error;
  } finally {
    await rm(probeDangling, { force: true }).catch(() => {});
  }
  if (canLinkFiles) {
    const authToRec = path.join(danglingOut, "auth-to-rec.json");
    const authToShot = path.join(danglingOut, "auth-to-shot.json");
    await symlink("recording.webm", authToRec, "file");
    await symlink("shot.png", authToShot, "file");
    for (const [mode, saveState] of [
      ["run", authToRec],
      ["record", authToRec],
      ["record", authToShot],
      ["preview", authToShot],
    ]) {
      const res = await invoke({
        mode,
        cwd: danglingDir,
        values: { config: danglingStory, out: danglingOut, login: true, "save-state": saveState, headless: true, "no-gif": true, "no-captions": true },
      });
      assert.equal(res.ok, false, `${mode}: dangling symlink save-state ${saveState} must fail`);
      assert.equal(res.code, "OUTPUT_CONFLICT");
      assert.equal(res.loginCalls, 0);
      assert.equal(res.hitsDelta, 0);
    }
    // Reverse direction: screenshot is a dangling symlink pointing to not-yet-created save-state.
    const revDir = path.join(danglingDir, "reverse");
    const revOut = path.join(revDir, "out");
    await mkdir(revOut, { recursive: true });
    const revAuth = path.join(revOut, "session.json");
    await symlink("session.json", path.join(revOut, "shot.png"), "file");
    const revRes = await invoke({
      mode: "record",
      cwd: revDir,
      values: { config: danglingStory, out: revOut, login: true, "save-state": revAuth, headless: true },
    });
    assert.equal(revRes.ok, false, "reverse dangling screenshot -> save-state must fail before login");
    assert.equal(revRes.code, "OUTPUT_CONFLICT");
    assert.equal(revRes.loginCalls, 0);
    assert.equal(revRes.hitsDelta, 0);
    assert.equal(existsSync(revAuth), false);
  }
});

test("publishTake and publishRecordStage share unified post-publish cleanup, incomplete rollback, and EXDEV safety", { timeout: 90000 }, async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "tabretake-publish-parity-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const baseFs = { copyFile, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, stat, writeFile };

  // 0) Dead unused exports are removed from take.mjs.
  assert.equal("checkTakeInputConflicts" in takeModule, false);
  assert.equal("checkReadmeOutputs" in takeModule, false);

  // 1) Identical post-publish lock.release / stage.cleanup faults in both publishTake and publishRecordStage.
  for (const mode of ["lock", "stage", "both"]) {
    // 1a. publishTake
    const takeOut = path.join(dir, `take-cleanup-${mode}`);
    await mkdir(takeOut, { recursive: true });
    const takeStage = path.join(takeOut, ".tabretake-take-parity");
    await mkdir(path.join(takeStage, "assets"), { recursive: true });
    const takeVideo = path.join(takeStage, "demo-16x9.mp4");
    await writeFile(takeVideo, "TAKE_VIDEO");
    const takeLockFile = path.join(takeOut, LOCK_FILE_NAME);

    let takeErr;
    await assert.rejects(
      publishTake(takeStage, takeOut, [{ kind: "video", path: takeVideo }], {
        acquireLock: async () => ({
          lockFile: takeLockFile,
          async release() {
            if (mode === "lock" || mode === "both") {
              throw Object.assign(new Error("INJECTED_LOCK_FAIL"), { code: "EPERM" });
            }
          },
        }),
        fs: {
          ...baseFs,
          async rm(target, opts) {
            if ((mode === "stage" || mode === "both") && path.resolve(String(target)) === path.resolve(takeStage)) {
              throw Object.assign(new Error("INJECTED_STAGE_FAIL"), { code: "EBUSY" });
            }
            return rm(target, opts);
          },
        },
      }),
      (err) => { takeErr = err; return true; },
    );
    const expectedTakeLeftovers = [
      ...(mode === "lock" || mode === "both" ? [takeLockFile] : []),
      ...(mode === "stage" || mode === "both" ? [takeStage] : []),
    ];
    assert.equal(takeErr.code, "OUTPUT_CLEANUP_FAILED");
    assert.equal(takeErr.published, true);
    assert.equal(takeErr.stage, "render");
    assert.equal(takeErr.recovery?.outputDir, takeOut);
    assert.deepEqual(takeErr.recovery?.leftoverPaths, expectedTakeLeftovers);
    assert.equal(takeErr.recovery?.command, undefined);
    assert.equal(takeErr.recovery?.args, undefined);
    assert.doesNotMatch(takeErr.hint, /Retry:|tabretake run|tabretake render/);
    assert.equal(await readFile(path.join(takeOut, "demo-16x9.mp4"), "utf8"), "TAKE_VIDEO");
    assert.equal(existsSync(takeStage), mode === "stage" || mode === "both");

    // 1b. publishRecordStage
    const recOut = path.join(dir, `rec-cleanup-${mode}`);
    await mkdir(recOut, { recursive: true });
    const rawDummy = path.join(dir, `raw-${mode}.webm`);
    await writeFile(rawDummy, "REC_VIDEO");
    const recFs = {
      ...baseFs,
      async rm(target, opts) {
        if ((mode === "stage" || mode === "both") && path.resolve(String(target)) === path.resolve(recStage.dir)) {
          throw Object.assign(new Error("INJECTED_STAGE_FAIL"), { code: "EBUSY" });
        }
        return rm(target, opts);
      },
    };
    const recStage = await createRecordStage(recOut, recFs);
    await stageVideoFile(rawDummy, recStage.recordingPath, recFs);
    await stageRecordJsonFile({ video: "recording.webm", events: [] }, recStage.recordPath, recFs);
    const recLockFile = path.join(recOut, LOCK_FILE_NAME);

    let recErr;
    await assert.rejects(
      publishRecordStage({
        stage: recStage,
        outDir: recOut,
        fs: recFs,
        acquireLock: async () => ({
          lockFile: recLockFile,
          async release() {
            if (mode === "lock" || mode === "both") {
              throw Object.assign(new Error("INJECTED_LOCK_FAIL"), { code: "EPERM" });
            }
          },
        }),
      }),
      (err) => { recErr = err; return true; },
    );
    const expectedRecLeftovers = [
      ...(mode === "lock" || mode === "both" ? [recLockFile] : []),
      ...(mode === "stage" || mode === "both" ? [recStage.dir] : []),
    ];
    assert.equal(recErr.code, "OUTPUT_CLEANUP_FAILED");
    assert.equal(recErr.published, true);
    assert.equal(recErr.stage, "save");
    assert.equal(recErr.recovery?.outputDir, recOut);
    assert.deepEqual(recErr.recovery?.leftoverPaths, expectedRecLeftovers);
    assert.equal(recErr.recovery?.command, undefined);
    assert.equal(recErr.recovery?.args, undefined);
    assert.doesNotMatch(recErr.hint, /Retry:|tabretake run|tabretake render/);
    assert.equal(await readFile(path.join(recOut, "recording.webm"), "utf8"), "REC_VIDEO");
    assert.equal(existsSync(recStage.dir), mode === "stage" || mode === "both");
  }

  // 2) publishTake revert-new-only failure preserves backup without clobbering dest; backup-less revert-new lists exact path and removes empty backupDir.
  const revOut = path.join(dir, "take-revert-new-only");
  await mkdir(revOut, { recursive: true });
  await writeFile(path.join(revOut, "demo-16x9.mp4"), "OLD_VID");
  await writeFile(path.join(revOut, "poster.png"), "OLD_POSTER");
  const revStage = path.join(revOut, ".tabretake-take-rev");
  await mkdir(path.join(revStage, "assets"), { recursive: true });
  await writeFile(path.join(revStage, "demo-16x9.mp4"), "NEW_VID");
  await writeFile(path.join(revStage, "poster.png"), "NEW_POSTER");
  let revCommitFailed = false;
  let revErr;
  await assert.rejects(
    publishTake(revStage, revOut, [
      { kind: "video", path: path.join(revStage, "demo-16x9.mp4") },
      { kind: "poster", path: path.join(revStage, "poster.png") },
    ], {
      fs: {
        ...baseFs,
        async rename(from, to) {
          const s = String(from), d = String(to);
          if (!revCommitFailed && d === path.join(revOut, "last-success.json")) {
            revCommitFailed = true;
            throw Object.assign(new Error("PRIMARY_TAKE_FAIL"), { code: "EACCES" });
          }
          if (revCommitFailed && s === path.join(revOut, "poster.png") && d === path.join(revStage, "poster.png")) {
            throw Object.assign(new Error("REVERT_NEW_ONLY"), { code: "EBUSY" });
          }
          return rename(from, to);
        },
      },
    }),
    (err) => { revErr = err; return true; },
  );
  assert.equal(revErr.code, "PUBLISH_ROLLBACK_FAILED");
  assert.equal(revErr.cause?.message, "PRIMARY_TAKE_FAIL");
  assert.equal(revErr.recovery?.outputDir, revOut);
  assert.doesNotMatch(revErr.hint, /before retrying|\bretry(ing)?\b/i, "PUBLISH_ROLLBACK_FAILED guidance must not contain vague retry prompt");
  assert.ok(revErr.hint.includes(revOut) && revErr.hint.includes(revStage));
  assert.equal(await readFile(path.join(revOut, "demo-16x9.mp4"), "utf8"), "OLD_VID");
  assert.equal(await readFile(path.join(revOut, "poster.png"), "utf8"), "NEW_POSTER", "must not overwrite dest when revert-new fails");
  const revPoster = revErr.recovery?.files?.find((item) => item.file === "poster.png");
  assert.ok(revPoster?.backup && existsSync(revPoster.backup));
  assert.equal(await readFile(revPoster.backup, "utf8"), "OLD_POSTER");
  assert.equal(revPoster.dest, path.join(revOut, "poster.png"));
  assert.ok(revErr.hint.includes(revPoster.backup) && revErr.hint.includes(revPoster.dest));

  const freshOut = path.join(dir, "take-fresh-revert-fail");
  await mkdir(freshOut, { recursive: true });
  const freshStage = path.join(freshOut, ".tabretake-take-fresh");
  await mkdir(path.join(freshStage, "assets"), { recursive: true });
  await writeFile(path.join(freshStage, "poster.png"), "FRESH_POSTER");
  let freshFailed = false;
  let freshErr;
  await assert.rejects(
    publishTake(freshStage, freshOut, [{ kind: "poster", path: path.join(freshStage, "poster.png") }], {
      fs: {
        ...baseFs,
        async rename(from, to) {
          const s = String(from), d = String(to);
          if (!freshFailed && d === path.join(freshOut, "last-success.json")) {
            freshFailed = true;
            throw Object.assign(new Error("PRIMARY_FRESH_FAIL"), { code: "EACCES" });
          }
          if (freshFailed && s === path.join(freshOut, "poster.png")) {
            throw Object.assign(new Error("FRESH_REVERT_FAIL"), { code: "EBUSY" });
          }
          return rename(from, to);
        },
      },
    }),
    (err) => { freshErr = err; return true; },
  );
  assert.equal(freshErr.code, "PUBLISH_ROLLBACK_FAILED");
  assert.equal(freshErr.recovery?.outputDir, freshOut);
  assert.doesNotMatch(freshErr.hint, /before retrying|\bretry(ing)?\b/i, "fresh PUBLISH_ROLLBACK_FAILED guidance must not contain vague retry prompt");
  assert.equal(freshErr.recovery?.backupDir, undefined, "empty backupDir must be removed and omitted");
  assert.deepEqual((await readdir(freshStage)).filter((n) => n.startsWith(".previous-")), []);
  assert.equal(freshErr.recovery?.files?.[0]?.dest, path.join(freshOut, "poster.png"));
  assert.ok(freshErr.hint.includes(path.join(freshOut, "poster.png")));

  // 3) publishTake handles cross-drive EXDEV moves on both commit and rollback.
  const exdevOut = path.join(dir, "take-exdev-out");
  await mkdir(exdevOut, { recursive: true });
  await writeFile(path.join(exdevOut, "demo-16x9.mp4"), "OLD_EXDEV_TAKE");
  const exdevStage = path.join(dir, "take-exdev-stage");
  await mkdir(path.join(exdevStage, "assets"), { recursive: true });
  await writeFile(path.join(exdevStage, "demo-16x9.mp4"), "NEW_EXDEV_TAKE");
  await publishTake(exdevStage, exdevOut, [{ kind: "video", path: path.join(exdevStage, "demo-16x9.mp4") }], {
    fs: {
      ...baseFs,
      async rename(from, to) {
        if (path.dirname(String(from)) !== path.dirname(String(to))) {
          throw Object.assign(new Error("EXDEV"), { code: "EXDEV" });
        }
        return rename(from, to);
      },
    },
  });
  assert.equal(await readFile(path.join(exdevOut, "demo-16x9.mp4"), "utf8"), "NEW_EXDEV_TAKE");
  assert.equal(existsSync(exdevStage), false);

  // 4) publish-lock release() propagates readFile EACCES instead of silently swallowing lock cleanup failure.
  const lockErrOut = path.join(dir, "lock-read-eacces");
  await mkdir(lockErrOut, { recursive: true });
  const lockUrl = new URL("../scripts/lib/publish-lock.mjs", import.meta.url).href;
  const lockPreload = `
    import fs from "node:fs/promises";
    import path from "node:path";
    import { syncBuiltinESMExports } from "node:module";
    const origReadFile = fs.readFile;
    const outDir = ${JSON.stringify(lockErrOut)};
    fs.readFile = async (p, enc) => {
      if (String(p) === path.join(outDir, ${JSON.stringify(LOCK_FILE_NAME)})) {
        throw Object.assign(new Error("INJECTED_LOCK_READ_EACCES"), { code: "EACCES" });
      }
      return origReadFile(p, enc);
    };
    syncBuiltinESMExports();
  `;
  const lockRunner = `
    import { acquirePublishLock } from ${JSON.stringify(lockUrl)};
    const lock = await acquirePublishLock(${JSON.stringify(lockErrOut)});
    try {
      await lock.release();
      console.log(JSON.stringify({ threw: false }));
    } catch (error) {
      console.log(JSON.stringify({ threw: true, code: error.code, message: error.message }));
    }
  `;
  const { stdout: lockOut } = await exec(process.execPath, [
    "--import", `data:text/javascript,${encodeURIComponent(lockPreload)}`,
    "--input-type=module", "-e", lockRunner,
  ], { cwd: dir, windowsHide: true, timeout: 30000 });
  const lockResult = JSON.parse(lockOut.trim());
  assert.equal(lockResult.threw, true);
  assert.equal(lockResult.code, "EACCES");
});
