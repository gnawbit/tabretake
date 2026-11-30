import { createServer } from "node:http";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseCommand } from "./lib/options.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const DEFAULT_SITE_DIR = path.resolve(ROOT, "examples/site");

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
};

export async function startServer({ port = 4173, dir, baseDir = process.cwd() } = {}) {
  const root = dir === undefined ? DEFAULT_SITE_DIR : path.resolve(baseDir, dir);

  let info;
  try {
    info = await stat(root);
  } catch (error) {
    if (error?.code === "ENOENT") {
      throw new Error(`Serve directory does not exist: ${root}`);
    }
    throw error;
  }
  if (!info.isDirectory()) {
    throw new Error(`Serve path is not a directory: ${root}`);
  }

  const server = createServer(async (req, res) => {
    try {
      const urlPath = decodeURIComponent((req.url || "/").split("?")[0]);
      const filePath = path.join(root, urlPath === "/" ? "index.html" : urlPath);
      const normalized = path.normalize(filePath);

      if (normalized !== root && !normalized.startsWith(root + path.sep)) {
        res.writeHead(403);
        res.end("Forbidden");
        return;
      }

      const data = await readFile(normalized);
      const ext = path.extname(normalized).toLowerCase();
      res.writeHead(200, {
        "Content-Type": MIME[ext] || "application/octet-stream",
        "Cache-Control": "no-store",
      });
      res.end(data);
    } catch {
      res.writeHead(404);
      res.end("Not found");
    }
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", resolve);
  });

  return {
    server,
    root,
    url: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

export async function serve(argv) {
  const { values } = parseCommand("serve", argv);

  const { url, root } = await startServer({
    port: Number(values.port),
    dir: values.dir,
  });

  console.log(`Serving ${root} at ${url}`);
  console.log("Press Ctrl+C to stop.");
}
