# TabRetake — repeatable web app demo videos

English · [简体中文](docs/README.zh-CN.md)

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Node.js 22 or 24 recommended](https://img.shields.io/badge/node-22%20or%2024-339933?logo=node.js&logoColor=white)](#install)
[![Latest release](https://img.shields.io/github/v/release/gnawbit/tabretake?label=latest%20release&color=6c5ce7)](https://github.com/gnawbit/tabretake/releases/latest)
[![npm version](https://img.shields.io/npm/v/@gnawbit/tabretake?color=6c5ce7&logo=npm)](https://www.npmjs.com/package/@gnawbit/tabretake)
[![npm downloads](https://img.shields.io/npm/dw/@gnawbit/tabretake?color=339933&logo=npm)](https://www.npmjs.com/package/@gnawbit/tabretake)
[![CI](https://github.com/gnawbit/tabretake/actions/workflows/ci.yml/badge.svg)](https://github.com/gnawbit/tabretake/actions/workflows/ci.yml)
[![Agent skill](https://img.shields.io/badge/agent%20skill-Claude%20Code%20%7C%20Codex%20%7C%20Cursor-6c5ce7)](SKILL.md)
[![GitHub stars](https://img.shields.io/github/stars/gnawbit/tabretake?style=social)](https://github.com/gnawbit/tabretake/stargazers)
[![Listed in Awesome Agent Skills](https://sagargupta.online/awesome-skills/badge.svg)](https://github.com/Sagargupta16/awesome-skills)

*[Featured in Ruan Yifeng's Technology Weekly, Issue 421 (Nov 27, 2026)](https://www.ruanyifeng.com/blog/2026/11/weekly-issue-421.html)*

**Automate your web app demos. Never manually record and edit a screen again.**

Turn editable JSON steps or AI Agent instructions into crisp **16:9 README GIFs** and **9:16 portrait launch videos** — complete with smooth click zooms, cursor ripples, and unoccluded bottom captions. When your UI changes, re-run with one command.

<img src="docs/hero.gif" alt="TabRetake recording Vikunja: creating a task, dragging it across a Kanban board, and zooming into the result" width="100%">

*Recorded on [Vikunja v2.8.0](https://github.com/go-vikunja/vikunja) (6.2k★ open-source Kanban): Type a task, drag it into Doing on a live board, and automatically focus on the result. Generates 16:9 MP4, README GIF and 9:16 portrait video in seconds.*

[Project page](https://gnawbit.github.io/tabretake/) · [Watch the demo](docs/hero.mp4) · [Install](#install) · [How it works](#how-it-works) · [Real Showcase](#-real-world-showcase-proven-on-production-open-source-apps) · [Roadmap](#roadmap)

### 📊 Technical Specs at a Glance

| Spec | Value |
|---|---|
| **Runtime & License** | Node.js 22 or 24 recommended, MIT License, 100% local execution (zero cloud upload, zero telemetry) |
| **Browser Engine** | Playwright Chromium with automatic fallback to local **Chrome / Edge** (`--browser auto`) |
| **Input Modes** | (1) Interactive browser `capture`, `init --auto`, or editable JSON steps · (2) Existing MP4/WebM + visual `mark` studio |
| **Output Artifacts** | `16:9` 1080p MP4, README GIF, `9:16` portrait MP4/GIF, PNG posters, `record.json` (1x or 2x HiDPI `--scale 2`) |
| **Theme Presets** | `midnight` (dark studio), `daylight` (light minimal), `paper` (warm cream), `slate` (slate-emerald), `glass` (frosted white) |
| **Platforms & Agents** | Windows, macOS, Linux · Claude Code, Codex, Cursor, and any [Agent Skills](https://agentskills.io) client |

### ⚡ Why TabRetake vs Traditional Screen Recording?

| Challenge | Traditional Screen Recording | TabRetake Automated Workflow |
|---|---|---|
| **UI Changes** | Re-record, edit, and export manually | Update the story as needed, then use `tabretake run --config demo.json` to record and export again |
| **Mobile (9:16)** | Clunky manual cropping or separate recording | Simultaneous 16:9 + 9:16 export with independent focus zoom |
| **Captions** | Text overlays obstructing interactive UI elements | Dedicated bottom caption band fitted to source aspect ratio |
| **Automation** | Purely manual busywork | Headless Playwright CLI + AI Coding Agents (Claude Code, Cursor, Codex) |

Keep the story with your code and run it again when the UI changes. Use
`tabretake render` to export from a saved timeline or an
[existing recording with timestamp marks](#use-an-existing-screen-recording).

### 🚀 Try the bundled demo

Use **Node.js 22 or 24**. On Linux without a working browser, run
`tabretake setup --with-deps` after installing the CLI and before running the demo.
On Windows or macOS without Chrome or Edge, run `tabretake setup` first.

```bash
npm install --global --include=optional @gnawbit/tabretake@0.5.8
tabretake demo --preset daylight
```

### 🎯 Real-World Showcase: Proven on Production Open-Source Apps

No synthetic AI mockups. TabRetake is verified against real-world, complex DOMs and interactive components:

| 📋 [Vikunja](https://gnawbit.github.io/tabretake/vikunja/) (6.2k★ Kanban) | ✍️ [Memos](https://gnawbit.github.io/tabretake/memos/) (64.8k★ Notes) | 📝 [TodoMVC](https://gnawbit.github.io/tabretake/todomvc/) (Web Benchmark) |
|:---:|:---:|:---:|
| <a href="https://gnawbit.github.io/tabretake/vikunja/"><img src="docs/poster.png" alt="Vikunja Kanban" width="100%"></a> | <a href="https://gnawbit.github.io/tabretake/memos/"><img src="docs/examples/memos.png" alt="Memos Note-Taking" width="100%"></a> | <a href="https://gnawbit.github.io/tabretake/todomvc/"><img src="docs/examples/todomvc.png" alt="TodoMVC Benchmark" width="100%"></a> |
| **Kanban Drag & Drop**<br>Card movement & destination focus | **Rich Text & Search**<br>Live contenteditable & tag search | **Standard Task Filtering**<br>Clean ES6 multi-state walkthrough |
| [Story JSON](site/vikunja/story.json) · [Recipe](https://gnawbit.github.io/tabretake/vikunja/) | [Story JSON](site/memos/story.json) · [Recipe](https://gnawbit.github.io/tabretake/memos/) | [Story JSON](site/todomvc/story.json) · [Recipe](https://gnawbit.github.io/tabretake/todomvc/) |

> Works locally on Windows, macOS and Linux. Supports Claude Code, Codex, Cursor and any agent that supports [Agent Skills](https://agentskills.io).

---

## Why

Every launch needs a demo:

- a GIF at the top of the README
- a hero video on the landing page
- a clip for product launches and social sharing
- a walkthrough for onboarding

Keep these assets reproducible with a story file that you or your agent can
edit and run again after a release.

**What you get**

- 1080p MP4 + GIF + poster, in **16:9 and 9:16**
- automatic zoom into each click
- a visible cursor and click ripple
- benefit-driven captions
- a browser frame and a generated background
- a `record.json` timeline you can re-render without recording again
- everything runs locally — no upload, no cloud

### Formats

| 16:9 — README / landing page | 9:16 — portrait launch video |
|---|---|
| <img src="docs/poster.png" alt="16:9 demo poster" width="100%"> | <img src="docs/poster-9x16.png" alt="9:16 vertical demo poster" width="100%"> |

[16:9 MP4](docs/hero.mp4) · [9:16 MP4](docs/hero-9x16.mp4) · [9:16 GIF](docs/hero-9x16.gif)

## Install

Use **Node.js 22 or 24** and install the CLI from npm. The minimum is Node.js 20.10.0.

```bash
npm install --global --include=optional @gnawbit/tabretake@0.5.8
```

TabRetake can use an existing Chrome or Edge installation. If you need Chromium
for browser recording, set it up before running the demo.

- **Linux** — `tabretake setup --with-deps` installs Playwright's Chromium and its system dependencies.
- **Windows or macOS** — `tabretake setup` installs Playwright's Chromium.

Run `tabretake demo` from your working directory to generate output in
`./demo`. With a working browser, you can try the demo without a global install:

```bash
npm exec --yes --package=@gnawbit/tabretake@0.5.8 -- tabretake demo --preset daylight
```

Sharp, FFmpeg and ffprobe use platform-specific npm packages. If your npm configuration omits optional dependencies, include them in the installation. For a local install, run `npm install --include=optional` in that project. Check the result with `tabretake doctor`. Capture and preview can run with the browser alone when the rendering binaries are missing.

TabRetake uses FFmpeg and ffprobe from PATH when their bundled binaries are unavailable. Native Windows ARM64 requires external media binaries. To select specific executables, set `TABRETAKE_FFMPEG_PATH` and `TABRETAKE_FFPROBE_PATH`.

If downloading Chromium is slow or times out in restricted networks, pass `--proxy <url>`
or use a Playwright download mirror:

```bash
# China mirror (npmmirror Playwright binaries)
PLAYWRIGHT_DOWNLOAD_HOST=https://cdn.npmmirror.com/binaries/playwright tabretake setup
```

(In Windows PowerShell: `$env:PLAYWRIGHT_DOWNLOAD_HOST="https://cdn.npmmirror.com/binaries/playwright"; tabretake setup`)

The npm package is [`@gnawbit/tabretake`](https://www.npmjs.com/package/@gnawbit/tabretake).
For legacy release notes (`v0.4.0` and earlier / `demo-reel`), see [compatibility](docs/compatibility.md).

For development, install from a checkout:

```bash
git clone https://github.com/gnawbit/tabretake
cd tabretake
npm ci
node bin/tabretake.mjs doctor
```

The examples below use the source checkout. With the global installation,
replace `node bin/tabretake.mjs` with `tabretake`.

To add the agent workflow after setting up the CLI:

```bash
npx skills@1.9.0 add "https://github.com/gnawbit/tabretake.git#v0.5.8" --skill tabretake
```

Run this in the target project; add `--agent codex`, `--agent claude-code` or
`--agent cursor` to select a client. With Skills CLI 1.9.0, use Node 22.20 or
later in the 22 series, or Node 24. Tell your agent whether to use the global CLI
or a source checkout. Install the CLI and Skill from the same revision.

Claude Code users can install the plugin instead (CLI 2.1.292+):

```bash
claude plugin install tabretake --marketplace "gnawbit/tabretake#v0.5.8"
```

Install the workflow through one of these routes; the plugin still needs the
TabRetake runtime installed above. It is a Claude Code plugin, not a Cowork
package or an MCP server. [Discovery checks and their limits](docs/agent-discovery.md)
document what has actually been verified.
Example requests:

- "Make a README GIF showing the signup flow at http://localhost:3000."
- "Create a portrait launch demo from my web app, with captions."
- "Regenerate the product walkthrough after these UI changes."

The agent plans a story and runs the CLI. For an existing recording, supply
the video and the moments to highlight instead.

## Quickstart

```bash
# 1. Check the environment
node bin/tabretake.mjs doctor

# 2. See it work on the bundled demo app
node bin/tabretake.mjs demo

# 3. Record your own app (choose interactive capture or auto-scan + one-command run)
tabretake capture --url https://your-app.com --out demo.json --run --vertical --preset daylight
# Or auto-scan DOM controls into an editable story, then run:
tabretake init --url https://your-app.com --auto --preset daylight
tabretake run --config demo.json --vertical --scale 2
```

`capture` opens a browser window so you can click, type, select, and pin focus points directly — saving an editable `demo.json` (never storing password values) and optionally rendering immediately with `--run`.
`capture --run` repeats the recorded actions after saving. Use disposable demo data for flows that change app state. On failure, follow the retry hint or `error.recovery` in JSON. If recording finished, the retry uses the saved timeline directly.
Capture preserves the `position` of canvas clicks and double-clicks in CSS pixels from the canvas padding box. Canvas strokes and native HTML drops within the same document become `drag` steps. Follow a board move or save with `waitFor` to verify the result on replay.
`init --auto` scans your target page, skips navigation dead links and destructive actions, prioritizes main form/CTA controls, and generates a runnable multi-step story with captions.
`run` validates, records, and renders in a single command (or accepts an existing `marks` or `record.json` config). You can also run `record` and `render` separately, or use `plan --url <url>` to inspect all DOM controls (including ARIA/HTML `label` and native select `options`).
`name` remains the HTML attribute and `selector` is the suggested CSS locator; this is a DOM inventory rather than a full accessibility tree.

```bash
node bin/tabretake.mjs record --config demo.json
node bin/tabretake.mjs render --config demo/record.json --vertical
```

Output:

```
demo/
  demo-16x9.mp4
  demo-9x16.mp4
  demo.gif
  demo-9x16.gif
  poster.png
  poster-9x16.png
  record.json
```

## The story file

### Reuse a story with fresh data

Add `"variables": { "task": "Draft release notes" }` to the story and use
`"value": "{{task}}"` in a `type` step. For example, wait for this run's result with
`{ "action": "waitFor", "selector": ".task-card", "matchText": "{{task}}" }`.
`matchText` matches exact visible text within the given selector and also works with
`drag` and `focus`. `waitFor` and `focus` also support variables in `text`.
Use `tabretake run --config demo.json --var "task=Review the changelog" --out take-2`
to override the default for one take. `preview` and `record` accept the same
repeatable flag. Use fictional values because demo data can appear in recordings and diagnostics.

### Preview and focus

Run `tabretake preview --config demo.json` to execute the story in a visible
browser before recording. Preview performs the actual clicks and edits against
your app. Use disposable demo data and reset it before recording. It reports
each step and preserves existing recordings. A `screenshot` step saves an image,
and a failed step saves a diagnostic screenshot and text snapshot.
Add `--headless --json` for automation and `--storage-state auth.json`
for authenticated flows.

After an action reveals a result, wait for it and focus the camera on it.
The target is measured after scrolling into view. A focus step holds that
position for its `pause`; add another focus step after subsequent layout changes.

```json
[
  { "action": "waitFor", "selector": "#result" },
  { "action": "focus", "selector": "#result", "caption": "Ready to share", "pause": 1200 }
]
```

Preview checks browser actions. Use a rendered clip to check zooms and captions.

```json
{
  "url": "https://your-app.com",
  "displayUrl": "your-app.com",
  "viewport": { "width": 1440, "height": 810 },
  "brand": { "background": "#070a12", "accent": "#6c5ce7" },
  "steps": [
    { "action": "wait", "ms": 600 },
    {
      "action": "click",
      "text": "New project",
      "pause": 600,
      "zoom": false,
      "caption": "Start in one click"
    },
    { "action": "wait", "ms": 900 },
    {
      "action": "type",
      "selector": "input[name=project-name]",
      "value": "Q4 Launch",
      "pause": 350,
      "caption": "Give it a name"
    },
    { "action": "wait", "ms": 900 },
    {
      "action": "click",
      "text": "Create project",
      "pause": 900,
      "zoom": false,
      "caption": "Your workspace is ready"
    }
  ]
}
```

Actions: `wait`, `goto`, `click`, `dblclick`, `type`, `select`, `hover`, `focus`, `drag`, `scroll`, `press`,
`waitFor`, `screenshot`.

`click` and `dblclick` wait for an enabled, unobstructed target up to `timeout` (milliseconds, default 20,000; blocked clicks return `STEP_TIMEOUT`).

Locator fields are `selector`, `role` + `name` (or `text`), `name`, or `text`, plus optional `frame` (an iframe selector or nested selector array).
An explicit `selector` is tried first. Label matching tries exact buttons/links,
then partial buttons/links, then plain text (exact before partial). An explicit
`role` restricts matching to that role, with exact names first. Each candidate
keeps the first visible match; use a scoped selector when labels repeat or overlap.

Tips:

- 3–5 steps, 12–25 seconds.
- Add a short `wait` after an action so the result and caption can land.
- Use `"zoom": false` when the interesting result is elsewhere on screen.
- Captions state the benefit, not the UI label.

Captions wrap to fit the frame and shrink modestly when needed.
If a caption cannot fit at a readable size, rendering asks you to shorten it
or split it across steps. A new caption replaces the previous one immediately.

### Camera movement

Click zooms ease between targets over 0.35 seconds. Set top-level
`"zoomDuration": 0.5` in a story or marks config, or override it with
`render --config demo/record.json --zoom-duration 0.5`. Use `0` for immediate
cuts and `"zoom": false` on a step to return to the full view. Rapid clicks
continue from the current camera position.

### Posters

Posters use a frame near the end to show the result. Set `"posterAt": 4.5`
at the top level of a story or recording-marks config to choose another frame.
For an existing timeline, `render --config demo/record.json --poster-at 4.5`
overrides that setting without recording again. Times are seconds into the
trimmed output, starting at zero, and must be shorter than the video.

### Theme presets & vertical branding

Choose a built-in `brand.preset` (`midnight`, `daylight`, `paper`, `slate`, or `glass`) in your config or override it at render time with `--preset <name>`. Cursor click ripples automatically follow the theme's `accent` color, and `brand.frame` supports `"auto"` (default), `"browser"`, `"phone"` (lightweight portrait bezel), or `"none"`. Explicit `brand.background` and `brand.accent` override preset colors unless `--preset` is passed on the CLI. Use `"scale": 2` (or `--scale 2`) for HiDPI 2x recording so zoomed shots stay crisp.

```json
"brand": {
  "preset": "daylight"
},
"vertical": {
  "badge": "Your product",
  "titleLines": ["Ship faster", "without the busywork"],
  "subtitle": "Native · Local · Private",
  "cta": "your-app.com",
  "watermark": false
}
```

`titleLines` is capped at two lines. `watermark: false` removes the small
TabRetake mark. Chinese text automatically uses a CJK font.

Both 16:9 landscape and 9:16 portrait outputs fit the source video's aspect ratio
and reserve dedicated space below the content for captions. For a mobile flow,
inspect with `plan --viewport 390x844`, then preview at the same viewport. Add steps for controls that move into responsive menus.
For a horizontal source, explicit `focus` steps default to up to 1.8× in portrait.
New recordings use the visible target bounds to reduce zoom for wide or tall targets.
Other actions use the regular zoom, and `zoom: false` keeps the full view.
To set portrait magnification, use `--vertical-zoom`, `vertical.zoom` in the
story, or an explicit `--zoom`, in that order of precedence. Review enlarged
shots for context near the edges.

## Commands

| Command | What it does |
|---|---|
| `tabretake --version` | Print the installed CLI version |
| `tabretake capabilities --json` | List supported commands, flags and JSON support |
| `tabretake doctor [--json]` | Check Node, Chromium, ffmpeg, fonts |
| `tabretake setup [--with-deps] [--proxy <url>]` | Install the Chromium version used by this CLI |
| `tabretake init --url <url> [--auto] [--preset <name>]` | Create an editable story file (`--auto` scans controls; `--preset` sets theme) |
| `tabretake capture --url <url> [--out demo.json] [--run]` | Record your real browser clicks/inputs into an editable `story.json` |
| `tabretake validate --config demo.json [--json]` | Validate a story, marks or recorded timeline without recording |
| `tabretake plan --url <url>` | Screenshot + list interactive elements |
| `tabretake record --config demo.json` | Record the story |
| `tabretake preview --config demo.json` | Execute steps in a visible browser before recording |
| `tabretake render --config demo/record.json [--preset <name>]` | Export MP4, GIF, and poster from a saved recording |
| `tabretake run --config demo.json [--vertical] [--scale 2]` | Validate, record, and render in one command |
| `tabretake mark --video recording.mp4 [--out story-video.json]` | Open local visual studio to click-mark timestamps & zoom points |
| `tabretake serve [--dir <path>] [--port <n>]` | Serve a local directory (relative to cwd) or the bundled demo app |
| `tabretake demo [--preset <name>]` | Record + render the bundled demo |

### 🏷️ Project Badge

If your repository uses TabRetake to generate its release walkthroughs or README GIFs, you can add our badge:

```markdown
[![Demo by TabRetake](https://img.shields.io/badge/Demo%20by-TabRetake-6c5ce7?logo=playwright)](https://github.com/gnawbit/tabretake)
```

For agents, `capabilities --json` and `doctor --json` emit one JSON object on
stdout with `schemaVersion: 1` and the installed version. Diagnostic checks have
stable `id`, `required`, `status` and recovery `hint` fields on failure. Exit code
`1` means a required check failed; missing caption fonts are warnings (exit `0`
if required checks pass). The browser check launches and closes a headless browser.

`doctor` checks the whole toolkit (set `TABRETAKE_FFMPEG_PATH` / `TABRETAKE_FFPROBE_PATH` to override the bundled media binaries, and `TABRETAKE_MEDIA_TIMEOUT_MS` to change the 300-second per-process media timeout). Rendering an existing recording or saved
timeline does not need a browser: if `chromium` is the only failed required
check, skip browser setup and continue with `validate` and `render`; fix other
required errors first. Browser planning and recording require Chromium or local Chrome/Edge.

Before recording, run `validate --config demo.json --json` against the packaged
[JSON Schema](schemas/story.schema.json) (`record` and `render` also validate before writing outputs).
For editor completion, add `"$schema": "https://raw.githubusercontent.com/gnawbit/tabretake/main/schemas/story.schema.json"`
to your config.

`init`, `capture`, `plan`, `record`, `render`, `run` and `mark` accept `--json` (one JSON result object on stdout, progress on stderr).
Navigation failures return `PAGE_UNREACHABLE` or `PAGE_HTTP_ERROR` without echoing sensitive URLs;
Step failures include `error.diagnostics` (`locator`, `resolved`, `coveredBy`, sanitized `page`, `viewport`) and save an accessibility/text snapshot plus failure PNG under `<out>/diagnostics/`.
The snapshot omits accessibility link destinations and strips credentials, queries and fragments from HTTP(S) URLs in page text. Review both files before sharing since they can still include app content.
Captions start when an action completes and hold during its `pause`.
Run manual `--login` in an interactive terminal without `--json`, then reuse `--storage-state` in automation.

```bash
--browser auto          # auto (bundled Chromium or local Chrome/Edge), chromium, chrome, msedge
--preset glass          # midnight (default), daylight, paper, slate, glass
--login                 # open a visible browser, log in once
--storage-state auth.json
--proxy http://127.0.0.1:8080
--viewport 1440x810
--scale 2               # 1 (default) or 2 (HiDPI Retina recording for crisp zooms)
--headed                # watch the recording happen
--vertical              # also render 9:16 + vertical GIF
--video recording.mp4   # render an existing recording + marks
--no-gif
--no-captions
--zoom 1.28
```

## Login and protected pages

```bash
node bin/tabretake.mjs record --config demo.json --login
```

A visible browser opens. Log in manually in an interactive terminal. The session
is saved to `auth.json` locally and used for this recording. On later runs, or
after logging in with `plan --login`, pass it explicitly:

```bash
node bin/tabretake.mjs record --config demo.json --storage-state auth.json
```

Use an absolute state path when changing working directories. TabRetake never
asks for your password and never uploads cookies. Keep login state out of Git.

## How it works

<img src="docs/architecture.svg" alt="Story JSON goes into Playwright recording, then a timestamped event timeline and webm go into sharp + ffmpeg, producing MP4, GIF and poster" width="100%">

1. `plan` opens the page and inventories buttons, links and inputs.
2. `record` drives Chromium, moves the cursor, clicks, types and records.
3. Click timestamps become zoom keyframes.
4. `render` crops around each click, then composes the same timeline into a
   16:9 browser canvas and a 9:16 vertical card, and encodes MP4 + GIF.

Because it drives a real browser, it works with React, Vue, Svelte, plain HTML,
SPAs and authenticated pages.

## Examples

Reproduce authenticated flows in [Vikunja](https://gnawbit.github.io/tabretake/vikunja/)
(task creation and Kanban drag) and [Memos](https://gnawbit.github.io/tabretake/memos/)
(rich-text notes and search) — see the [Real-World Showcase](#-real-world-showcase-proven-on-production-open-source-apps)
above for story files, GIFs and posters. Both recipes pin unmodified upstream
releases and include downloadable stories, local setup and retake instructions.

The [manual demo workflow](.github/workflows/demo.yml) starts a pinned TodoMVC
build, waits for it, records the story and uploads MP4, GIF and poster artifacts.
Run **Actions → Regenerate TodoMVC demo → Run workflow** in your fork.
For your own app, replace its checkout/start command, readiness URL and story.
Keep demo data disposable. Review the generated assets before publishing them.

For zero-dependency local testing without installing upstream apps, TabRetake also includes three bundled demo presets (readme, onboarding, release):
Run a preset from the source checkout (or use the installed `tabretake` command):

```bash
node bin/tabretake.mjs demo --story readme --port 0 --out demo-readme
node bin/tabretake.mjs demo --story onboarding --port 0 --out demo-onboarding
node bin/tabretake.mjs demo --story release --port 0 --out demo-release
```

## Use an existing screen recording

If a site blocks automation, or you are demoing a desktop or mobile app, record
the flow with OBS, Screen Studio, QuickTime or the OS recorder, then run the
local visual studio to click on zoom targets directly (no manual math required):

```bash
tabretake mark --video recording.mp4 --out story-video.json
```

Or author `marks` JSON directly to describe where to zoom:

```json
{
  "displayUrl": "your-app.com",
  "video": "recording.mp4",
  "marks": [
    {
      "t": 2.1,
      "x": 0.946,
      "y": 0.048,
      "caption": "Start a new project",
      "zoom": false
    },
    {
      "t": 4.1,
      "x": 0.5,
      "y": 0.468,
      "caption": "Give it a name"
    }
  ]
}
```

- `t` is seconds into the recording.
- `x` and `y` are normalized `0..1`; use `zoom: false` to keep the full frame.
- `duration` delays the caption after `t`, in seconds (default `0.6`);
  use `0` to show it at the mark. It does not set how long the caption stays.
  Captions last up to 2.8 seconds, ending earlier at the next caption or video end.

```bash
node bin/tabretake.mjs render \
  --config story-video.json \
  --video recording.mp4 \
  --vertical
```

It produces the same 16:9 and 9:16 videos, GIFs and posters as a URL recording.

A minimal example lives at [examples/story-video.json](examples/story-video.json).

## Why not Screen Studio?

Different tools:

| | Screen Studio | TabRetake |
|---|---|---|
| Workflow | manual editing | a story file + one command |
| Repeatable | no | yes |
| Runs in CI | no | yes |
| Price | paid | free, MIT |

Use Screen Studio when you want frame-by-frame control. Use TabRetake when you
want a repeatable launch asset and a timeline you can commit.

## FAQ

**Is this a screen recorder?**
No. It is a repeatable pipeline: a story file + a browser + a renderer. The
recording is a side effect.

**Does it work on Windows?**
Yes. It is developed on Windows and uses npm-bundled ffmpeg binaries.

**Do I need an AI agent to use it?**
No. The CLI works standalone. The agent skill is a convenience: it can inspect
the page, write the story and run the commands for you.

**Can I record a site I don't own?**
Only with permission. Do not use it to scrape, bypass paywalls or evade
anti-bot systems.

**Do Chinese captions work?**
Yes. TabRetake picks a CJK font automatically: Microsoft YaHei on Windows,
PingFang on macOS, Noto Sans CJK on Linux. `doctor` checks it. If no CJK font is
installed, run `doctor` to see what is missing.

**Can I use the output commercially?**
Yes. The code is MIT. Make sure the page you record and the fonts/assets in it
are yours or licensed.

## Roadmap

- [x] 9:16 vertical export
- [x] Screen-recording input (`--video` + `marks`)
- [x] Brand presets (`midnight`, `daylight`, `paper`, `slate`, `glass`)
- [x] Interactive capture (`capture`), visual marker studio (`mark`), and lightweight frames (`browser`, `phone`)
- [ ] Full device bezels (iPhone, Android, macOS)
- [ ] Voiceover (TTS)
- [ ] Cloud rendering

## Contributing

Issues and PRs are welcome. Start with [CONTRIBUTING.md](CONTRIBUTING.md).
Please do not commit `auth.json`, customer recordings or anything that contains
personal data.

## License

MIT — see [LICENSE](LICENSE).

---

If this saved you an afternoon, a star helps more people find it.
