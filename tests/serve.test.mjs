import assert from "node:assert/strict";
import http from "node:http";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { startServer } from "../scripts/serve.mjs";

function rawGet(url, rawPath) {
  const parsed = new URL(url);
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: parsed.hostname,
      port: parsed.port,
      path: rawPath,
      method: "GET",
    }, (res) => {
      let body = "";
      res.on("data", (d) => { body += d; });
      res.on("end", () => resolve({ status: res.statusCode, body }));
    });
    req.on("error", reject);
    req.end();
  });
}

test("serve resolves explicit relative --dir against baseDir/cwd and rejects missing directories", async (t) => {
  const base = await mkdtemp(path.join(os.tmpdir(), "tabretake-serve-"));
  t.after(() => rm(base, { recursive: true, force: true }));

  const appDir = path.join(base, "nested", "dist");
  await mkdir(appDir, { recursive: true });
  await writeFile(path.join(appDir, "index.html"), "<h1>Relative App OK</h1>", "utf8");
  await writeFile(path.join(base, "secret.txt"), "top-secret", "utf8");

  const server = await startServer({ port: 0, dir: "./nested/dist", baseDir: base });
  t.after(() => server.close());

  const okRes = await fetch(server.url + "/");
  assert.equal(okRes.status, 200);
  assert.equal(await okRes.text(), "<h1>Relative App OK</h1>");

  const escapeRes = await rawGet(server.url, "/../../secret.txt");
  assert.equal(escapeRes.status, 403);

  await assert.rejects(
    startServer({ port: 0, dir: "./does-not-exist", baseDir: base }),
    /Serve directory does not exist/,
  );

  const filePath = path.join(base, "secret.txt");
  await assert.rejects(
    startServer({ port: 0, dir: filePath }),
    /not a directory/,
  );
});

test("startServer serves the bundled demo site when dir is omitted", async (t) => {
  const server = await startServer({ port: 0 });
  t.after(() => server.close());
  const res = await fetch(server.url + "/");
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.match(html, /<!doctype html>/i);
});
