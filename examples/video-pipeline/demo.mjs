// Source checkout: node examples/video-pipeline/demo.mjs
// Local install:   node node_modules/@gnawbit/tabretake/examples/video-pipeline/demo.mjs
import { execFile } from "node:child_process";
import { mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { cut } from "./cut.mjs";

const cli = fileURLToPath(new URL("../../bin/tabretake.mjs", import.meta.url));
const segments = JSON.parse(await readFile(new URL("./segments.json", import.meta.url), "utf8"));
const root = await mkdtemp(path.resolve("demo-pipeline-"));
const versions = {
  original: { label: "Save", delay: 1100 },
  revised: { label: "Confirm", delay: 2300, draft: true },
};

const server = createServer((req, res) => {
  const version = versions[req.url.slice(1)];
  if (!version?.label) return res.writeHead(404).end();
  res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
  res.end(`<!doctype html><title>Profile</title>
    <style>
      body{font:20px system-ui;background:#eef2f8;color:#152945;margin:0}
      main{margin:60px auto;padding:36px;width:440px;background:white;border-radius:24px}
      h1{margin:0 0 12px}button{font:inherit;border:0;padding:12px 24px;border-radius:12px}
      #submit{background:#234ac3;color:white}output{display:block;margin:22px 0 0;color:#09634b}
    </style>
    <main><h1>Profile</h1><p>Alex Example</p>
    ${version.draft ? '<button id="draft">Save draft</button>' : ""}
    <button id="submit">${version.label}</button><output>Ready</output></main>
    <script>
      const statusLine = document.querySelector("output");
      document.querySelector("#draft")?.addEventListener("click", () => statusLine.textContent = "Draft saved");
      document.querySelector("#submit").onclick = () => {
        statusLine.textContent = "Saving…";
        setTimeout(() => statusLine.textContent = "Profile saved", ${version.delay});
      };
    </script>`);
});

await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
try {
  console.log(root);
  for (const [name, version] of Object.entries(versions)) {
    const dir = path.join(root, name);
    await mkdir(dir);
    const story = {
      url: `http://127.0.0.1:${server.address().port}/${name}`,
      viewport: { width: 800, height: 480 }, tail: 1800,
      steps: [
        ...(version.draft ? [{ action: "click", role: "button", name: "Save draft", strictTarget: true }] : []),
        { action: "wait", ms: 900 },
        { id: "save", action: "click", role: "button", name: version.label, strictTarget: true, pause: 0 },
        { id: "saved", action: "waitFor", text: "Profile saved", changed: true, pause: 0 },
      ],
    };
    const config = path.join(dir, "story.json");
    await writeFile(config, JSON.stringify(story, null, 2) + "\n");
    await promisify(execFile)(process.execPath, [cli, "record", "--config", config, "--out", dir]);
    console.log(name, await cut(dir, segments));
  }
} finally {
  server.close();
}
