import { nodeRange, supportsNodeVersion, version } from "./lib/metadata.mjs";
import { commandError } from "./lib/report.mjs";
import { PRESET_NAMES } from "./lib/themes.mjs";

const HELP = `
TabRetake — turn any URL into a polished demo video and GIF.

Usage:
  tabretake setup   [--with-deps] [--proxy <url>] [--json]
  tabretake --version
  tabretake capabilities [--json]
  tabretake doctor [--json]
  tabretake validate --config demo.json [--json]
  tabretake init    --url <url> [--out demo.json] [--auto] [--preset <name>]
  tabretake capture --url <url> [--out demo.json] [--run] [--vertical] [--preset <name>]
  tabretake plan    --url <url> [--out plan.json] [--login] [--storage-state auth.json] [--save-state auth.json]
  tabretake record  --config demo.json [--out demo] [--login] [--storage-state auth.json] [--save-state auth.json]
  tabretake preview --config demo.json [--headless] [--json]
  tabretake render  --config demo.json [--out demo] [--video recording.mp4] [--vertical] [--no-gif] [--preset <name>]
  tabretake run     --config demo.json [--out demo] [--vertical] [--preset <name>]
  tabretake mark    --video recording.mp4 [--out story-video.json] [--preset <name>]
  tabretake serve   [--port 4173] [--dir <path>]
  tabretake demo    [--story readme|onboarding|release] [--out demo] [--preset <name>]

Examples:
  tabretake capture --url https://your-app.com --run --vertical
  tabretake init --url https://your-app.com --auto
  tabretake run --config demo.json --vertical
  tabretake run --config demo.json --readme --max-size 2MB
  tabretake mark --video recording.mp4
  tabretake record --config examples/story.json --out demo

Options:
  --json              Machine-readable results (setup, init, capture, plan, record, preview, render, run, mark, validate, doctor, capabilities).
  --login             Open a visible browser so you can log in once.
  --storage-state     Reuse a saved Playwright storage state (cookies/localStorage).
  --save-state        Where --login saves the Playwright storage state (default auth.json).
  --proxy             Proxy server, e.g. http://127.0.0.1:8080
  --viewport          Viewport, e.g. 1440x810 (default from config)
  --scale             Device pixel scale: 1 (default), 2 (HiDPI), or 3 (360x640 to 1080x1920).
  --cursor            Recorded pointer style: arrow (default), touch, or none.
  --allow-upload FILE Approve one story-relative demo file for run, record, or preview. Repeat per file.
  --var NAME=VALUE    Override a story variable for run, preview, or record. Repeat for multiple values.
  --headed            Watch the recording happen (default false)
  --vertical          Also render a 9:16 vertical video + GIF.
  --zoom              Landscape focus magnification (1–10; default 1.28).
  --vertical-zoom     Override portrait zoom (1–10; default desktop focus without overrides: 1.8).
  --video             Use an existing screen recording; the config needs "marks".
  --no-gif            Skip GIF export.
  --readme            Optimize the landscape GIF and write review sheets, report.json and embed.md (capture --run, run, render).
  --max-size          Strict --readme GIF limit in KB, MB, KiB or MiB (otherwise aim for 2 MB).
  --no-captions       Suppress captions and portrait text overlays.
  --browser           Browser channel: auto (default), chromium, chrome or msedge.
  --preset            Brand theme preset: ${PRESET_NAMES.join(", ")}.
  --poster-at         Choose the poster time in output seconds, e.g. 4.5.
  --zoom-duration     Set transition seconds (default 0.35, up to 0.6 for long pans, 0 for cuts).
`;

export async function main(argv) {
  const [command, ...rest] = argv;

  if (!command || command === "help" || command === "--help" || command === "-h") {
    console.log(HELP);
    return;
  }

  if (command === "--version" || command === "-v") {
    if (rest.length) throw new Error("--version does not accept arguments");
    console.log(version);
    return;
  }

  if (command !== "doctor" && command !== "capabilities" && !supportsNodeVersion(process.versions.node)) {
    throw commandError("NODE_UNSUPPORTED", `TabRetake requires Node.js ${nodeRange}; found ${process.versions.node}.`, {
      hint: "Use Node.js 22 or 24, then retry.",
    });
  }

  switch (command) {
    case "preview": {
      const { record } = await import("./record.mjs");
      return record(rest, "preview");
    }
    case "validate": {
      const { validate } = await import("./validate.mjs");
      return validate(rest);
    }
    case "capabilities": {
      const { capabilities } = await import("./capabilities.mjs");
      return capabilities(rest);
    }
    case "setup": {
      const { setup } = await import("./setup.mjs");
      return setup(rest);
    }
    case "init": {
      const { init } = await import("./init.mjs");
      return init(rest);
    }
    case "capture": {
      const { capture } = await import("./capture.mjs");
      return capture(rest);
    }
    case "run": {
      const { run } = await import("./run.mjs");
      return run(rest);
    }
    case "mark": {
      const { mark } = await import("./mark.mjs");
      return mark(rest);
    }
    case "doctor": {
      const { doctor } = await import("./doctor.mjs");
      return doctor(rest);
    }
    case "plan": {
      const { plan } = await import("./plan.mjs");
      return plan(rest);
    }
    case "record": {
      const { record } = await import("./record.mjs");
      return record(rest);
    }
    case "render": {
      const { render } = await import("./render.mjs");
      return render(rest);
    }
    case "serve": {
      const { serve } = await import("./serve.mjs");
      return serve(rest);
    }
    case "demo": {
      const { demo } = await import("./demo.mjs");
      return demo(rest);
    }
    default:
      console.error(`Unknown command: ${command}\n`);
      console.log(HELP);
      process.exitCode = 1;
  }
}
