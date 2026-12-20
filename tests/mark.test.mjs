import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { launchBrowser } from "../scripts/lib/browser.mjs";
import { inspectConfig } from "../scripts/lib/config.mjs";
import { ffmpeg, probe } from "../scripts/lib/ffmpeg.mjs";
import { buildMarksConfig, startMarkServer } from "../scripts/mark.mjs";

test("buildMarksConfig preserves existing branding, zoomDuration, posterAt and vertical settings", () => {
  const existing = {
    $schema: "https://raw.githubusercontent.com/gnawbit/tabretake/main/schemas/story.schema.json",
    displayUrl: "app.example.com",
    out: "custom-mark-out",
    video: "clip.mp4",
    posterAt: 0.25,
    zoomDuration: 0.4,
    brand: { preset: "slate", background: "#101827", accent: "#22c55e", frame: "phone" },
    vertical: { badge: "Demo", titleLines: ["Ship faster"], zoom: 1.8 },
    marks: [{ t: 0.1, x: 0.5, y: 0.5 }],
  };
  const updated = buildMarksConfig({
    videoPath: path.resolve("clip.mp4"),
    outPath: path.resolve("story-video.json"),
    displayUrl: "app.example.com",
    preset: "slate",
    marks: [{ t: 0.2, x: 0.3, y: 0.4, caption: "Updated", captionDuration: 1.2 }],
    existing,
  });
  assert.equal(updated.out, "custom-mark-out");
  assert.equal(updated.posterAt, 0.25);
  assert.equal(updated.marks[0].captionDuration, 1.2);
  assert.equal(updated.zoomDuration, 0.4);
  assert.equal(updated.brand.frame, "phone");
  assert.equal(updated.brand.background, "#101827");
  assert.deepEqual(updated.vertical, existing.vertical);

  const repainted = buildMarksConfig({
    videoPath: path.resolve("clip.mp4"),
    outPath: path.resolve("story-video.json"),
    displayUrl: "app.example.com",
    preset: "paper",
    marks: [{ t: 0.2, x: 0.3, y: 0.4 }],
    existing,
  });
  assert.equal(repainted.brand.preset, "paper");
  assert.equal(repainted.brand.frame, "phone");
  assert.notEqual(repainted.brand.background, "#101827");
});

test("mark studio serves HTML, streams Range video, saves marks and renders outputs", { timeout: 60000 }, async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "tabretake-mark-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const videoPath = path.join(dir, "clip.mp4");
  await ffmpeg([
    "-f", "lavfi", "-i", "color=c=teal:s=320x180:r=30:d=0.6",
    "-c:v", "libx264", "-pix_fmt", "yuv420p", videoPath,
  ]);

  const outPath = path.join(dir, "story-video.json");
  const mediaOut = path.join(dir, "rendered");
  const session = await startMarkServer({
    videoPath,
    outPath,
    preset: "slate",
    mediaOut,
    port: 0,
  });
  t.after(() => session.close());

  const pageRes = await fetch(session.url);
  assert.equal(pageRes.status, 200);
  const html = await pageRes.text();
  assert.ok(html.includes(session.token));
  assert.match(html, /<option value="glass">glass<\/option>/);

  const rangeRes = await fetch(`${session.url}video`, {
    headers: { Range: "bytes=0-63" },
  });
  assert.equal(rangeRes.status, 206);
  assert.equal(rangeRes.headers.get("accept-ranges"), "bytes");
  const chunk = await rangeRes.arrayBuffer();
  assert.equal(chunk.byteLength, 64);

  const forbidden = await fetch(`${session.url}api/save`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ marks: [] }),
  });
  assert.equal(forbidden.status, 403);

  const saveRes = await fetch(`${session.url}api/save`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-tabretake-token": session.token },
    body: JSON.stringify({
      displayUrl: "demo.local",
      preset: "glass",
      marks: [{ t: 0.1, x: 0.4, y: 0.5, duration: 0, caption: "Focus point" }],
    }),
  });
  assert.equal(saveRes.status, 200);
  assert.ok(session.getArtifacts().some((a) => a.kind === "marks" && a.path === outPath));
  const savedCfg = JSON.parse(await readFile(outPath, "utf8"));
  assert.equal(inspectConfig(savedCfg, { kind: "marks" }).ok, true);
  assert.equal(savedCfg.video, "clip.mp4");
  assert.equal(savedCfg.brand.preset, "glass");
  assert.equal(savedCfg.marks[0].caption, "Focus point");

  const renderReq = () => fetch(`${session.url}api/render`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-tabretake-token": session.token },
    body: JSON.stringify({
      displayUrl: "demo.local",
      preset: "glass",
      noGif: true,
      vertical: true,
      marks: [{ t: 0.1, x: 0.4, y: 0.5, duration: 0, caption: "Focus point" }],
    }),
  });
  const firstRenderPromise = renderReq();
  await new Promise((resolve) => setTimeout(resolve, 40));
  const busyRes = await renderReq();
  assert.equal(busyRes.status, 409);
  const renderRes = await firstRenderPromise;
  assert.equal(renderRes.status, 200);
  const renderPayload = await renderRes.json();
  assert.equal(renderPayload.ok, true);
  assert.ok(renderPayload.artifacts.some((a) => a.kind === "video" && a.layout === "landscape"));
  assert.ok(renderPayload.artifacts.some((a) => a.kind === "video" && a.layout === "vertical"));

  const probed = await probe(path.join(mediaOut, "demo-16x9.mp4"));
  assert.equal(probed.streams.find((s) => s.codec_type === "video").width, 1920);

  const doneRes = await fetch(`${session.url}api/done`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-tabretake-token": session.token },
    body: "{}",
  });
  assert.equal(doneRes.status, 200);
  await session.waitForDone();

  // Reopening mark studio on an existing story-video.json preloads saved marks
  const reopened = await startMarkServer({ videoPath, outPath, port: 0 });
  t.after(() => reopened.close());
  const reopenedHtml = await (await fetch(reopened.url)).text();
  assert.ok(reopenedHtml.includes("Focus point"));
  assert.ok(reopenedHtml.includes("demo.local"));
});

test("mark studio maps off-center clicks to the visible portrait frame", { timeout: 45000 }, async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "tabretake-mark-portrait-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const videoPath = path.join(dir, "portrait.webm");
  const outPath = path.join(dir, "marks.json");
  await ffmpeg(["-f", "lavfi", "-i", "color=c=gray:s=180x320:r=20:d=1", "-c:v", "libvpx", videoPath]);
  const session = await startMarkServer({ videoPath, outPath, port: 0 });
  let browser;
  try {
    browser = await launchBrowser();
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    await page.goto(session.url);
    await page.waitForFunction(() => document.querySelector("video").videoWidth > 0);
    for (const viewport of [{ width: 1280, height: 800 }, { width: 390, height: 844 }]) {
      await page.setViewportSize(viewport);
      const frame = await page.locator("#video").boundingBox();
      assert.ok(Math.abs(frame.width / frame.height - 180 / 320) < 0.005);
      await page.mouse.click(frame.x + frame.width * 0.25, frame.y + frame.height * 0.7);
      await page.getByLabel("Caption (s)").last().fill("3.45");
      const saved = page.waitForResponse((response) => new URL(response.url()).pathname === "/api/save");
      await page.getByRole("button", { name: "Save JSON" }).click();
      assert.equal((await saved).status(), 200);
      const { marks } = JSON.parse(await readFile(outPath, "utf8"));
      assert.equal(marks.at(-1).captionDuration, 3.45);
      assert.ok(Math.abs(marks.at(-1).x - 0.25) < 0.01 && Math.abs(marks.at(-1).y - 0.7) < 0.01);
    }
    const hold = page.getByLabel("Caption (s)").last();
    await hold.fill("0");
    await page.locator("#done").click();
    await page.locator("#status").filter({ hasText: "captionDuration" }).waitFor();
    assert.equal(JSON.parse(await readFile(outPath, "utf8")).marks.at(-1).captionDuration, 3.45);
    await hold.fill("1.5");
    await page.locator("#done").click();
    await session.waitForDone();
    assert.equal(JSON.parse(await readFile(outPath, "utf8")).marks.at(-1).captionDuration, 1.5);
  } finally {
    await browser?.close();
    await session.close();
  }
});

test("mark studio /api/render respects existing config out when mediaOut is omitted and prefers explicit mediaOut", { timeout: 60000 }, async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "tabretake-mark-out-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const videoPath = path.join(dir, "clip.mp4");
  await ffmpeg([
    "-f", "lavfi", "-i", "color=c=navy:s=320x180:r=30:d=0.5",
    "-c:v", "libx264", "-pix_fmt", "yuv420p", videoPath,
  ]);

  const rawOut = path.join(dir, "configured-out");
  const outPath = path.join(dir, "story-video.json");
  await writeFile(outPath, JSON.stringify({
    displayUrl: "mark-out.example",
    out: rawOut,
    video: "clip.mp4",
    marks: [{ t: 0.1, x: 0.5, y: 0.5, duration: 0 }],
  }));

  // 1) Without mediaOut, /api/render honors raw.out (and does not write to <dir>/demo).
  const session = await startMarkServer({ videoPath, outPath, port: 0 });
  t.after(() => session.close());
  const res = await fetch(`${session.url}api/render`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-tabretake-token": session.token },
    body: JSON.stringify({
      displayUrl: "mark-out.example",
      preset: "midnight",
      noGif: true,
      vertical: false,
      marks: [{ t: 0.1, x: 0.5, y: 0.5, duration: 0 }],
    }),
  });
  assert.equal(res.status, 200);
  const payload = await res.json();
  assert.equal(payload.renderDir, path.resolve(rawOut));
  assert.equal(existsSync(path.join(rawOut, "demo-16x9.mp4")), true);
  assert.equal(existsSync(path.join(dir, "demo", "demo-16x9.mp4")), false);
  assert.equal(JSON.parse(await readFile(outPath, "utf8")).out, rawOut);

  // 2) Explicit mediaOut overrides raw.out.
  const overrideOut = path.join(dir, "explicit-media-out");
  const overrideSession = await startMarkServer({ videoPath, outPath, mediaOut: overrideOut, port: 0 });
  t.after(() => overrideSession.close());
  const overrideRes = await fetch(`${overrideSession.url}api/render`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-tabretake-token": overrideSession.token },
    body: JSON.stringify({
      displayUrl: "mark-out.example",
      preset: "midnight",
      noGif: true,
      vertical: false,
      marks: [{ t: 0.1, x: 0.5, y: 0.5, duration: 0 }],
    }),
  });
  assert.equal(overrideRes.status, 200);
  const overridePayload = await overrideRes.json();
  assert.equal(overridePayload.renderDir, path.resolve(overrideOut));
  assert.equal(existsSync(path.join(overrideOut, "demo-16x9.mp4")), true);
});
