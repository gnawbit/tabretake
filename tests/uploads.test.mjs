import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { inspectConfig } from "../scripts/lib/config.mjs";
import { probeVideoMeta } from "../scripts/lib/ffmpeg.mjs";
import { prepareUploads } from "../scripts/lib/uploads.mjs";

const upload = { action: "upload", selector: "#pick", file: "fixtures/orders.csv", pause: 100 };

test("uploads need explicit file approval and stay inside the story directory", async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "tabretake-files-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const config = path.join(dir, "story.json");
  for (const file of ["../secret", "/tmp/file", "C:\\file", "C:relative", "\\\\host\\file", "sub\\..\\secret", "."]) {
    const result = inspectConfig({ url: "https://example.com", steps: [{ ...upload, file }] });
    assert.equal(result.errors[0].path, "/steps/0/file");
  }
  await mkdir(path.join(dir, "fixtures"));
  await writeFile(path.join(dir, upload.file), "test");
  await symlink(path.join(dir, "fixtures"), path.join(dir, "alias"), "junction");
  for (const file of ["fixtures", "alias/orders.csv"]) {
    await assert.rejects(prepareUploads([{ ...upload, file }], config, [file]), { code: "UPLOAD_NOT_ALLOWED" });
  }
  await assert.rejects(prepareUploads([upload], config, ["orders.csv"]), { code: "UPLOAD_NOT_ALLOWED" });
});

test("preview and recording approve files before navigation and handle a real chooser", { timeout: 90000 }, async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "tabretake-upload-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let visits = 0;
  const server = createServer((req, res) => {
    visits++;
    res.setHeader("Content-Type", "text/html");
    res.end('<button id="pick" onclick="document.querySelector(\'input\').click()">Choose</button>' +
      '<input type="file" hidden><button id="other">Other</button><output></output>' +
      '<script>document.querySelector("input").onchange = async e => {' +
      'document.querySelector("output").textContent = await e.target.files[0].text() }</script>');
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const url = "http://127.0.0.1:" + server.address().port;
  const config = path.join(dir, "story.json");
  const out = path.join(dir, "result");
  const cli = fileURLToPath(new URL("../bin/tabretake.mjs", import.meta.url));
  const run = async (step, ...args) => {
    await writeFile(config, JSON.stringify({ url, viewport: { width: 360, height: 640 }, scale: 3,
      initialWait: 50, tail: 200, steps: [step, { action: "waitFor", text: "verified rows", timeout: 5000 }] }));
    return promisify(execFile)(process.execPath, [cli, ...args, "--config", config, "--out", out, "--json"],
      { windowsHide: true, timeout: 30000 });
  };
  const fails = code => error => {
    const detail = JSON.parse(error.stdout).error;
    assert.equal(detail.code, code);
    assert.equal(detail.step.index, 0);
    return true;
  };
  const allow = ["--allow-upload", upload.file];
  await assert.rejects(run(upload, "preview", "--headless"), fails("UPLOAD_NOT_ALLOWED"));
  await assert.rejects(run(upload, "run", ...allow), fails("UPLOAD_FILE_MISSING"));
  assert.equal(visits, 0);
  await mkdir(path.join(dir, "fixtures"));
  await writeFile(path.join(dir, upload.file), "verified rows");
  await assert.rejects(run({ ...upload, selector: "#other", timeout: 2000 }, "preview", "--headless", ...allow),
    (error) => {
      const detail = JSON.parse(error.stdout).error;
      assert.equal(detail.code, "UPLOAD_NO_CHOOSER");
      assert.equal(detail.step.index, 0);
      assert.deepEqual(detail.recovery, { actionsExecuted: true });
      assert.doesNotMatch(detail.hint, /Retry:|before retrying|retry record|tabretake run/i);
      return true;
    });
  // Step 0 upload succeeds, then step 1 fails -> actionsExecuted:true and no retry suggestion.
  const postUploadStory = path.join(dir, "post-upload-fail.json");
  await writeFile(postUploadStory, JSON.stringify({
    url,
    viewport: { width: 360, height: 640 },
    initialWait: 50,
    tail: 50,
    steps: [upload, { action: "click", selector: "#missing-after-upload", timeout: 180, pause: 0 }],
  }));
  await assert.rejects(
    promisify(execFile)(process.execPath, [cli, "record", "--config", postUploadStory, "--out", path.join(dir, "post-upload-out"), ...allow, "--json"], {
      windowsHide: true, timeout: 30000,
    }),
    (error) => {
      const detail = JSON.parse(error.stdout).error;
      assert.equal(detail.code, "TARGET_NOT_FOUND");
      assert.equal(detail.step.index, 1);
      assert.deepEqual(detail.recovery, { actionsExecuted: true });
      assert.doesNotMatch(detail.hint, /Retry:|before retrying|retry record|tabretake run/i);
      return true;
    },
  );
  // Upload step with strictTarget positional selector fails statically before navigation.
  const visitsBeforePreflight = visits;
  const strictUploadStory = path.join(dir, "strict-upload-positional.json");
  await writeFile(strictUploadStory, JSON.stringify({
    url,
    steps: [{ ...upload, selector: "div:nth-child(1) > button", strictTarget: true }],
  }));
  await assert.rejects(
    promisify(execFile)(process.execPath, [cli, "preview", "--headless", "--config", strictUploadStory, ...allow, "--json"], {
      windowsHide: true, timeout: 30000,
    }),
    (error) => {
      const detail = JSON.parse(error.stdout).error;
      assert.equal(detail.code, "CAPTURE_INCOMPLETE");
      assert.equal(detail.step.index, 0);
      assert.equal(detail.recovery, undefined);
      return true;
    },
  );
  assert.equal(visits, visitsBeforePreflight);
  await run(upload, "record", ...allow);
  const record = JSON.parse(await readFile(path.join(out, "record.json"), "utf8"));
  assert.equal(record.events[0].action, "upload");
  assert.equal(record.events[0].label, "orders.csv");
  const meta = await probeVideoMeta(path.join(out, record.video));
  assert.deepEqual([meta.width, meta.height], [1080, 1920]);
});
