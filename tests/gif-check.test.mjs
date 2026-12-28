import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { launchBrowser } from "../scripts/lib/browser.mjs";

test("GIF checker handles local images, budgets, invalid files and safe Markdown offline", async t => {
  const browser = await launchBrowser({});
  t.after(() => browser.close());
  const page = await browser.newPage();
  const requests = [];
  page.on("request", request => {
    if (/^https?:/.test(request.url())) requests.push(request.url());
  });
  await page.goto(new URL("../site/gif-check/index.html", import.meta.url).href);
  const picker = page.locator("#picker");
  const buffer = await readFile(new URL("../docs/examples/memos.gif", import.meta.url));
  await picker.setInputFiles({ name: "example (1).gif", mimeType: "image/gif", buffer });
  await page.locator("#preview").waitFor({ state: "visible", timeout: 5000 });
  assert.match(await page.locator("#status").innerText(), /Within budget/);
  await page.fill("#budget", "0.01");
  assert.match(await page.locator("#status").innerText(), /over budget/);
  await page.fill("#alt", "Click [save]");
  assert.equal(await page.inputValue("#markdown"), "![Click \\[save\\]](docs/example%20%281%29.gif)");
  await page.fill("#path", "https://example.com/file.gif");
  assert.ok(await page.isDisabled("#copy"));
  await page.fill("#path", "docs/local.gif");
  assert.ok(await page.isEnabled("#copy"));
  for (const width of [390, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  }
  await picker.setInputFiles({ name: "fake.gif", mimeType: "image/gif", buffer: Buffer.from("GIF89a1234") });
  await page.getByText(/Preview failed/).waitFor({ timeout: 5000 });
  assert.equal(await page.inputValue("#markdown"), "");
  assert.ok(await page.isDisabled("#copy"));
  assert.deepEqual(requests, []);
});

test("GIF checker requires complete blocks and compares whole bytes at the budget boundary", async t => {
  const browser = await launchBrowser({});
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.goto(new URL("../site/gif-check/index.html", import.meta.url).href);
  const onePixel = Buffer.from("R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==", "base64");
  // A comment extension with four sub-blocks produces an exact 1,001 byte GIF.
  const buffer = Buffer.concat([
    onePixel.subarray(0, -1), Buffer.from([0x21, 0xfe]),
    ...Array.from({ length: 4 }, () => Buffer.concat([Buffer.from([240]), Buffer.alloc(240, 65)])),
    Buffer.from([0, 0x3b]),
  ]);
  assert.equal(buffer.length, 1001);
  const picker = page.locator("#picker");
  const upload = data => picker.setInputFiles({ name: "test.gif", mimeType: "image/gif", buffer: data });
  await upload(buffer);
  await page.locator("#preview").waitFor({ timeout: 5000 });
  await page.fill("#budget", "0.001001");
  assert.match(await page.innerText("#status"), /Within budget · 0 bytes left/);
  await page.fill("#budget", "0.001");
  assert.equal(await page.innerText("#status"), "1 byte over budget");
  await page.fill("#budget", "0");
  assert.match(await page.innerText("#status"), /Choose a budget/);
  const animation = await readFile(new URL("../docs/examples/memos.gif", import.meta.url));
  for (const broken of [
    animation.subarray(0, Math.floor(animation.length / 2)),
    Buffer.concat([buffer.subarray(0, 500), Buffer.from([0x3b])]),
  ]) {
    await upload(broken);
    await page.getByText(/Preview failed/).waitFor({ timeout: 5000 });
    assert.ok(await page.isDisabled("#copy"));
    assert.equal(await page.inputValue("#markdown"), "");
  }
  await upload(buffer);
  await page.locator("#preview").waitFor({ timeout: 5000 });
  assert.ok(await page.isEnabled("#copy"));
});
