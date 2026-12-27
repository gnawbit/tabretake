# TabRetake user guide

[Back to the README](../README.md) · [简体中文](guide.zh-CN.md)

[Install](#install) · [Agent setup](#agent-setup) · [Quickstart](#quickstart) · [Publish a GIF](#publish-a-readme-gif) · [Story file](#the-story-file) · [Commands](#commands) · [Login](#login-and-protected-pages) · [Existing recordings](#use-an-existing-screen-recording) · [FAQ](#faq)

<a name="guide-install"></a>

## Install

Use **Node.js 22 or 24**. The minimum is Node.js 20.10.0. This command installs 0.8.1.

```bash
npm install --global --include=optional @gnawbit/tabretake@0.8.1
```

<a name="guide-registry"></a>

### Registry and version checks

If a mirror reports `ETARGET`, `No matching version` or a 404 for this release, retry the same version from npm. This registry override applies to one command.

```bash
npm install --global --include=optional --registry=https://registry.npmjs.org @gnawbit/tabretake@0.8.1
```

For slow downloads in China, see the [npmmirror instructions](guide.zh-CN.md#国内镜像与官方源切换). When testing an unreleased checkout or local release candidate before that version is published to npm, build a local archive with `npm pack` and install `./gnawbit-tabretake-0.8.1.tgz` (or run from the source checkout) instead of querying the public registry. Check `tabretake --version` and run `tabretake doctor` before retrying the demo. Browser downloads use a separate host.

<a name="guide-browser-setup"></a>

### Browser setup

TabRetake can use an existing Chrome or Edge installation. If you need Chromium
for browser recording, set it up before running the demo.

- **Linux** — `tabretake setup --with-deps` installs Playwright's Chromium and its system dependencies.
- **Windows or macOS** — `tabretake setup` installs Playwright's Chromium.

If downloading Chromium is slow or times out in restricted networks, pass `--proxy <url>`
or use a Playwright download mirror:

```bash
# China mirror (npmmirror Playwright binaries)
PLAYWRIGHT_DOWNLOAD_HOST=https://cdn.npmmirror.com/binaries/playwright tabretake setup
```

In Windows PowerShell, restore the previous download host after setup.

```powershell
$previousHost = $env:PLAYWRIGHT_DOWNLOAD_HOST
try {
  $env:PLAYWRIGHT_DOWNLOAD_HOST = "https://cdn.npmmirror.com/binaries/playwright"
  tabretake.cmd setup
} finally {
  $env:PLAYWRIGHT_DOWNLOAD_HOST = $previousHost
}
```

### Other installation options

Run `tabretake demo` from your working directory to generate output in
`./demo`. With a working browser, you can try the demo without a global install:

```bash
npm exec --yes --include=optional --package=@gnawbit/tabretake@0.8.1 -- tabretake demo --preset daylight
```

Sharp, FFmpeg and ffprobe use platform-specific npm packages. If your npm configuration omits optional dependencies, include them in the installation. A `--global` install puts `tabretake` on your `PATH` and does not create `node_modules` or example scripts in your current directory. To keep the CLI and packaged files inside a specific folder without a global install, run a project-local install (`npm install --include=optional @gnawbit/tabretake@0.8.1`, or `npm install --include=optional ./gnawbit-tabretake-0.8.1.tgz` for a local `npm pack` candidate archive) and invoke the packaged CLI with `node node_modules/@gnawbit/tabretake/bin/tabretake.mjs doctor` (and `setup` or `setup --with-deps` on Linux if no browser is installed). Capture and preview can run with the browser alone when the rendering binaries are missing.

TabRetake uses FFmpeg and ffprobe from PATH when their bundled binaries are unavailable. Native Windows ARM64 requires external media binaries. To select specific executables, set `TABRETAKE_FFMPEG_PATH` and `TABRETAKE_FFPROBE_PATH`.

The npm package is [`@gnawbit/tabretake`](https://www.npmjs.com/package/@gnawbit/tabretake).
See [compatibility](compatibility.md) for older releases, including `demo-reel` through v0.3.3.

For development, install from a checkout:

```bash
git clone https://github.com/gnawbit/tabretake
cd tabretake
npm ci
node bin/tabretake.mjs doctor
```

Examples below use the installed `tabretake` command. From a source checkout, use `node bin/tabretake.mjs` in its place.

### Agent setup

To add the agent workflow after setting up the CLI:

```bash
npx skills@1.9.0 add "https://github.com/gnawbit/tabretake.git#v0.8.1" --skill tabretake
```

Run this in the target project; add `--agent codex`, `--agent claude-code` or
`--agent cursor` to select a client. With Skills CLI 1.9.0, use Node 22.20 or
later in the 22 series, or Node 24. Tell your agent whether to use the global CLI
or a source checkout. Install the CLI and Skill from the same revision.

Claude Code users can install the plugin instead (CLI 2.1.292+):

```bash
claude plugin install tabretake --marketplace "gnawbit/tabretake#v0.8.1"
```

Install the workflow through one of these routes; the plugin still needs the
TabRetake runtime installed above. It is a Claude Code plugin, not a Cowork
package or an MCP server. [Discovery checks and their limits](agent-discovery.md)
document what has actually been verified.
Example requests:

- "Make a README GIF showing the signup flow at http://localhost:3000."
- "Create a portrait launch demo from my web app, with captions."
- "Regenerate the product walkthrough after these UI changes."

The agent plans a story and runs the CLI. For an existing recording, supply
the video and the moments to highlight instead.

## Quickstart

### Try the bundled demo

Use Node.js 22 or 24 and open a terminal in an empty directory. If Chrome or Edge is installed, run these two commands. If you need a browser, follow the [browser setup instructions](#browser-setup) between commands.

```bash
npm install --global --include=optional @gnawbit/tabretake@0.8.1
tabretake demo --preset daylight
```

This records the bundled sample app. Open `demo/demo.gif` for the README animation or `demo/demo-9x16.mp4` for the portrait video.

### Record your own app

With the CLI [installed](#try-the-bundled-demo), start your web app. In a fresh directory for this recording, replace the URL below with your app’s address. Use demo data you can reset, since `--run` repeats your actions after you save.

```bash
tabretake capture --url http://localhost:3000 --out demo.json --run --readme --vertical
```

In the browser, perform a short task and click **Save & Finish** in the capture toolbar. TabRetake saves your steps in `demo.json`, replays them, and writes the media to `demo/`.

After an interactive `capture --run`, the terminal offers an optional GitHub feedback form. Open the MP4 first and tell us whether you could use it as exported. If the run fails, the link follows the error and any recovery instructions. You control what you submit.

Keep `demo.json` with your project. After a UI change, start the app at the same address, reset any demo data, and rerun the story. If a control changed, update its step first.

If you rename a task, update any literal `within` selector that contains the old name, or [bind the row to a variable](#reuse-a-story-with-fresh-data) so later takes only override `--var`.

```bash
tabretake run --config demo.json --readme --vertical
```

This updates the files in `demo/`. To keep both takes, add `--out take-2`. [Share what worked or where you got stuck](https://github.com/gnawbit/tabretake/issues/new?template=first-demo.yml).

`last-success.json` lists the files from the completed export. If a retake fails during rendering, the previous export stays in place. When the new recording's timeline and video are both complete (and no rollback or cleanup error already returned recovery details), `error.recovery` provides a render-only `command: "render"` and `outputDir`—picking a fresh recovery subdirectory when rendering directly into the take directory would conflict (such as under `--readme`)—so you can fix render options and render without repeating browser actions, leaving the original `--out` unchanged unless you pass `--out`. If the timeline or video is incomplete, or browser actions may already have run without a complete recording, inspect the reported directory and check or reset app state instead of rerunning `run`. See [Diagnostics and command options](#diagnostics-and-command-options) for save, rollback and cleanup errors.

### Publish a README GIF

After a `--readme` export, open `demo/review.png` for timestamped frames. Check the actual GIF at README width for a clear result and any private content. The CLI leaves your README untouched.

The paths in `demo/embed.md` are relative to `demo/`. If your README sits next to that directory, change `./demo.gif` to `./demo/demo.gif` and describe your own flow. Include the GIF when you publish the README.

```markdown
![Create a task and drag it to Doing](./demo/demo.gif)
```

To enforce a size limit without replaying the browser, render the saved timeline again.

```bash
tabretake render --config demo/record.json --out smaller --readme --max-size 2MB --json
```

`--readme` steadies nearby actions and fits explicit focus targets when zoom is automatic. It preserves the timeline. It tries up to six encodings for the landscape GIF. Without a limit it aims for 2 MB and warns if the smallest result is larger. With `--max-size` it fails with `GIF_SIZE_EXCEEDED` and reports the smallest measured size in `error.budget.smallestBytes`. The previous export stays intact. Use KB or MB for decimal units, KiB or MiB for binary units. This mode requires GIF export and `--run` during capture.

`report.json` records the encoding, review timestamps and warnings about file size, focus, timing and fonts. Explicit `waitFor` result checkpoints (`id` or `changed: true`) are also indexed under `results` and `reviews[].resultFrames`, mapping each result ID directly to its tile in `review.png` and `review-9x16.png` (`kind: "observed_wait_condition"`—reflecting UI observation time, not backend persistence) and warning with `RESULT_HOLD_TOO_SHORT` when a result stays on screen too briefly or is covered early by `vertical.outro`. Check `review-9x16.png` too when using `--vertical`. Keep the review files local. The size limit applies only to `demo.gif`.

**Example.** On Windows, a 28.46 s SVG Path Editor walkthrough went from 5.67 MB to 1.88 MB at 860 px and 8 fps. [Reproduce the recording](../evals/2026-12-04-long-workflows/README.md) with the presentation story, then run the command above against its `record.json`. Sizes vary by take.

## Output formats

A story can include click zooms, cursor ripples and captions. TabRetake renders locally with Playwright, Sharp and FFmpeg. Each browser recording also saves a `record.json` timeline so you can adjust the theme or framing and [render again](#commands) from the same recording.

| 16:9 — README / landing page | 9:16 — portrait launch video |
|---|---|
| <img src="poster.png" alt="16:9 demo poster" width="100%"> | <img src="poster-9x16.png" alt="9:16 vertical demo poster" width="100%"> |

[16:9 MP4](hero.mp4) · [9:16 MP4](hero-9x16.mp4) · [9:16 GIF](hero-9x16.gif)

Use the CLI on Windows, macOS or Linux, directly or through Claude Code, Codex or Cursor. To start with an existing MP4 or WebM, [mark the moments to highlight](#use-an-existing-screen-recording).

| Recording and export options | Available settings |
|---|---|
| Browser | Playwright Chromium, or local Chrome or Edge with `--browser auto` |
| Resolution | Landscape MP4 is 1920 × 1080 and portrait MP4 is 1080 × 1920. GIFs default to half those dimensions. `--readme` can reduce the landscape GIF width. Use `--scale 2` or `--scale 3` for higher-resolution browser recordings. |
| Appearance | Five [theme presets](#theme-presets--vertical-branding), browser or phone frames, and [fullscreen portrait video](#fullscreen-portrait-video) with overlaid captions |

### What to rerun after a change

| What changed? | What to use |
|---|---|
| The web app’s UI, timing or `--cursor` mode | Validate first (`tabretake validate --config demo.json --json`), reset disposable app data if prior actions ran, update only the reported `targetField` while keeping existing `step.id` values, and replay with `tabretake run` (at most two repair rounds). |
| Only the theme, framing, captions or `vertical.outro` | Keep `demo/record.json` and `demo/recording.webm` together. Render the timeline with `tabretake render` to reuse the video without touching the app. |
| A manually recorded MP4 or WebM | Open the new clip with `tabretake mark`, mark the moments to highlight, then export. This also works for desktop or mobile apps. |

For example, export both layouts with a new theme while keeping the original files.

```bash
tabretake render --config demo/record.json --preset glass --readme --vertical --out glass
```

If you used the default bundled demo, you may see `MISSING_RESULT_FOCUS`. The story has no explicit `focus` step. Check the last frames in `glass/review.png` to see whether the result is easy to spot.

### Orbit

We recorded the [Rybbit public demo](https://demo.rybbit.com/81/globe) twice for the README. The [desktop story](examples/orbit/desktop.json) uses a 1440 × 760 viewport. The [mobile story](examples/orbit/mobile.json) uses 360 × 640 at 3× scale. Both recordings use dark mode and start playing after the switch to satellite view.

We recorded the desktop clip in Chrome at 2× scale. The camera stays wide during the drag and zooms to 1.44× for the interval menu. For the README, we trimmed the opening pointer move, timed the interval caption to the zoom and held one shot across both clicks. The camera pulls back about 0.3 seconds after the menu closes. We encoded the README GIF separately at 860 px with a variable frame rate of up to 20 fps during motion. At 2.39 MB, it exceeds the default 2 MB target. The phone keeps the full-screen overview and shows the interval caption for 3.45 seconds.

Run these from the checkout to record the current site. The README clips omit the setup steps at the start of the recording. The stories include them. The selectors expect an English UI. The site's theme, data and controls can change.

```bash
tabretake run --config docs/examples/orbit/desktop.json --browser chrome --zoom 1.44 --readme --out orbit-desktop
tabretake run --config docs/examples/orbit/mobile.json --vertical --no-gif --out orbit-mobile
```

## Other ways to build a story

To start from a scan of your app’s controls, replace the URL and generate an editable story. Review the suggested steps before running them.

```bash
tabretake init --url http://localhost:3000 --auto --preset daylight --out demo-auto.json
tabretake run --config demo-auto.json --vertical --scale 2
```

During interactive capture you can click, type, select an option or pin the closing shot. Password values are omitted. Unsupported native pickers (`color`, `date`, `time`, `datetime-local`, `month`, `week`), file inputs, unresolved iframe interactions (when an iframe selector cannot be resolved reliably, times out, or detaches), or controls without a stable `within` selector save manual placeholders (`Manual step required:` or `within: null`) into the draft story so replay never falls back to a wrong top-document element. Without `--run`, capture keeps the draft, marks `incomplete: true` in JSON, and omits the `Next:` command. `capture --run`, `preview`, `record` and `run` reject incomplete stories—including positional `nth` selectors on effective `strictTarget` or object `within` steps, and legacy unscoped list/table positional selectors (`li`/`tr :nth-of-type`)—before execution with `CAPTURE_INCOMPLETE` and no rerun command; edit the story first (for an unresolved iframe placeholder, add a stable `frame` selector and restore the action, or switch to a screen recording with `tabretake mark` if the iframe is cross-origin or unresolvable).

If `capture --run` fails before side effects, `error.recovery` may include a safe `command` and `args`. Once browser actions have run or may have run (`actionsExecuted: true` or `actionsMayHaveExecuted: true`), never copy or blindly repeat a `run` command—check or reset app state before any manual browser replay; `error.recovery` can still provide a render-only `command: "render"` and `args` when both a saved `record.json` timeline and video are complete (and no rollback or cleanup error took precedence).

Default captions use the control label in its original language. Unlabeled actions have no automatic caption. Edit `caption` in the story to describe what changed.

Clicks and double-clicks on a canvas or directly on an SVG drawing surface preserve their `position` in CSS pixels from the target's padding box. Canvas strokes and native HTML drops within the same document become `drag` steps. Follow a board move or save with `waitFor` to verify the result on replay.
`init --auto` scans your target page, skips destructive, unusable and unsupported native picker inputs (`color`, `date`, `time`, `datetime-local`, `month`, `week`), and suggests steps based on prominent supported forms and buttons.
`run` validates, records, and renders in a single command (or accepts an existing `marks` or `record.json` config). You can also run `record` and `render` separately, or use `plan --url <url>` to inspect up to 300 visible controls (including ARIA/HTML `label` and native select `options`).
`name` remains the HTML attribute and `selector` is the suggested CSS locator; this is a DOM inventory rather than a full accessibility tree.

```bash
tabretake record --config demo-auto.json
tabretake render --config demo/record.json --vertical
```

The main output files are listed below.

```
demo/
  demo-16x9.mp4
  demo-9x16.mp4
  demo.gif
  demo-9x16.gif
  poster.png
  poster-9x16.png
  record.json
  recording.webm
```

## The story file

### Reuse a story with fresh data

Add `"variables": { "task": "Draft release notes" }` to the story and use
`"value": "{{task}}"` in a `type` step. For example, wait for this run's result with
`{ "action": "waitFor", "selector": ".task-card", "matchText": "{{task}}" }`.
Interactive `capture` automatically binds a verified new input value to `"variables": { "item": "..." }`, subsequent row `within` objects (`{"action":"click","within":{"selector":".todo-list li","matchText":"{{item}}"},"role":"checkbox"}`), and row `focus` captions, while conservatively skipping pre-existing rows, ambiguous inputs, sensitive fields, and template braces.
The row must contain a visible descendant with that exact text. Replay requires a single visible row and a single visible control. Duplicate rows stop the action. Variables expand in `value`, `text` (on `type`, `select`, `waitFor` and `focus`), `matchText`, `within.matchText` and `caption`, never inside CSS or frame selectors. `tabretake validate` and runtime entrypoints reject `{{...}}` placeholders misused inside string `within` or `selector` fields and invalid or undeclared variables with structured `fix` guidance, while keeping valid literals and legacy constant stories working. TabRetake 0.7.4 and earlier accept only literal row selectors for replay.

Captured list controls use `within` to identify the item after reordering. Recapture older steps that rely on row numbers or supply a stable item selector.

A step’s top-level `matchText` matches exact visible text within the given selector and also works with
`drag` and `focus`. `waitFor` and `focus` also support variables in `text`.
Use `tabretake run --config demo.json --var "task=Review the changelog" --out take-2`
to override the default for one take. `preview` and `record` accept the same
repeatable flag. Use fictional values because demo data can appear in recordings and diagnostics.

<a name="retake-timing"></a>

### Keep cuts aligned after a retake

Separate from `tabretake demo`, the [FFmpeg cutting example](../examples/video-pipeline/demo.mjs) records a local fictional profile twice—adding a draft button, renaming **Save** to **Confirm**, and delaying completion—and cuts both takes with [`cut.mjs`](../examples/video-pipeline/cut.mjs) and the same [`segments.json`](../examples/video-pipeline/segments.json) into `demo-pipeline-*/original/clip.mp4` (**Save** → **Profile saved**) and `revised/clip.mp4` (**Confirm** → **Profile saved**, 2.5 s / 75 frames at 30 fps each).

Global `npm install --global` does not place `examples/` in your current directory, and the published `@gnawbit/tabretake@0.8.0` npm package omitted `examples/video-pipeline/`. Choose either a source checkout or a project-local package install:

- **Source checkout (including the [`v0.8.0` tag](https://github.com/gnawbit/tabretake/tree/v0.8.0/examples/video-pipeline)):** run `npm ci`, check or install a browser (`node bin/tabretake.mjs doctor`, or `node bin/tabretake.mjs setup` / `setup --with-deps` on Linux), then run `node examples/video-pipeline/demo.mjs`.
- **Project-local package install (without cloning to the consumer folder; 0.8.1+ or local `npm pack` candidate archive):** in an empty directory, run `npm install --include=optional @gnawbit/tabretake@0.8.1` (or before 0.8.1 is published to npm, install a local candidate tarball built with `npm pack` via `npm install --include=optional ./gnawbit-tabretake-0.8.1.tgz`), check or install a browser via the packaged CLI (`node node_modules/@gnawbit/tabretake/bin/tabretake.mjs doctor`, running `setup` or `setup --with-deps` if needed), then run `node node_modules/@gnawbit/tabretake/examples/video-pipeline/demo.mjs`.

For a failed browser step, check `error.step.stepId` (when assigned) and `error.diagnostics` (`targetField`, `locator`, `originalLocator`, `execution`, `nextAction`) in JSON. For missing or ambiguous targets, `matchingRows` and `rowCandidates` help inspect visible rows when `within` misses, and `candidates` shows up to five visible control labels (without exposing editable input values). Verify these hints against the page and keep the ID when editing `targetField`. When `nextAction.resetAppStateRequired` (`actionsExecuted` or `actionsMayHaveExecuted`) is true, check or reset app state before replaying any actions, and cap automated repair attempts at two rounds. Treat diagnostic output as private.

New interactive captures automatically assign each step a unique, data-free `id` (`type_1`, `click_1`, …) that stays stable across edits, step insertions and control renames; do not batch-add IDs to older stories that rely on non-strict matching.
Targeting actions with an `id` default to `strictTarget: true`. Explicit `false` restores legacy matching outside `within`. A named `waitFor` (or one with `changed: true`) takes one condition (`url`, exact `text` or `selector` with optional `matchText`). Text and selector checks require one visible match. Setting `"changed": true` (and optional `"after": "<stepId>"`) on `waitFor` requires an observable before/after page state transition so pre-existing unchanged text never records an early checkpoint; `record.json` stores `sinceT` and observed `t` without claiming backend transaction verification.

For a click, find that `stepId` in `record.json` under `events` and use `videoOffset + tEnd / 1000` for source seconds.
For an asynchronous result, follow the click with a named `waitFor` and use its `checkpoints` entry with `videoOffset + t / 1000`.
See [timing and ID rules](../references/story.md#retake-timing). Stories and timelines using these fields require TabRetake 0.8.0 or later.

### Preview and focus

Run `tabretake preview --config demo.json` to execute the story in a visible
browser before recording. Preview performs the actual clicks and edits against
your app. Use disposable demo data and reset it before recording. It reports
each step and preserves existing recordings. A `screenshot` step saves an image,
and browser step failures can save diagnostics. [File uploads](#file-uploads) require explicit approval, including in preview.
Add `--headless --json` for automation and `--storage-state auth.json`
for authenticated flows.

New browser recordings can frame a final result automatically. Without a manual `focus`, the recorder looks for a unique element in the final `waitFor` or a single changed status, alert, live region or `output` after an action such as a click or Enter. The target must be on screen and stable at both ends of the tail. The tail must allow the transition plus 500 ms. Set `zoom: false` on the final action or element wait to opt out. Re-rendering cannot inspect the original page.

For a specific shot or a result caption, wait for the result and focus the camera on it.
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
`waitFor`, `screenshot`, `upload`.

`click` and `dblclick` wait for an enabled, unobstructed target up to `timeout` (milliseconds, default 20,000; blocked clicks return `STEP_TIMEOUT`).

For actions such as `click`, use `selector`, `role` + `name` (or `text`), `name`, or `text`. For a target inside an iframe, set `frame` to the iframe selector or an array of selectors for nested frames.
TabRetake tries an explicit `selector` first. Name matching tries exact button and link names, then partial names, then plain text. An explicit `role` limits name matching to that role, with exact names first.

Without `id` or `within` (or with `strictTarget: false` outside `within`), TabRetake takes the first visible match. Narrow the scope when labels repeat. Steps with `within` always require one visible list item and one visible control inside it (and object `within` rejects positional `nth` selectors). Targeting steps with `id` (unless `strictTarget: false`) or `strictTarget: true` require one visible exact match without partial fallback or positional `nth` selectors. Ambiguity in either mode stops replay with `TARGET_AMBIGUOUS`. `type` checks that the target keeps focus before each character and fails with `STEP_FAILED` if focus moves elsewhere.

New captures avoid regenerated UUIDs in control locators. Re-capture or edit old stories that still use them. Stories and timelines with `strictTarget` require TabRetake 0.7.3 or later. If a moving control disappears or moves away before a click can be confirmed, replay stops with `STEP_FAILED`. Check the app state before retrying.

Tips:

- 3–5 steps, 12–25 seconds.
- Add a short `wait` after an action so the result and caption can land.
- Use `"zoom": false` when the interesting result is elsewhere on screen.
- Captions state the benefit, not the UI label.

Captions for `click`, `dblclick`, `select` and `hover` start up to 0.6 seconds before completion, limited to half the caption duration and never before the step starts. Other browser captions start when the action finishes. To describe a result, put the caption on a `focus` step after `waitFor`.

To override the default 2.8 seconds, set `"captionDuration": 3.45` on a captioned step, mark or saved event. Use a positive number of seconds. The next caption or clip end cuts it short. This setting does not delay the next action. Use `pause` in milliseconds to wait.

Captions wrap and shrink to fit the frame. If a caption still cannot fit at a readable size, the renderer asks you to shorten it or split it across steps.

### Camera movement

In new browser recordings the default `"arrow"` pointer fades out over 220 ms after 860 ms of inactivity, stays visible while dragging and returns on movement or a click. Set top-level `"cursor": "touch"` (or `--cursor touch` on `capture`, `record`, `run` or `preview`) for a visual-only circular touch dot and tap ripple without emulating mobile `TouchEvent`s, or `"cursor": "none"` (`--cursor none`) to hide the pointer and skip intermediate hover sweeps without modifying target app CSS. Rendering a saved recording preserves its original recorded pointer.

With `--readme`, a click followed by a nearby click or selection with `"zoom": false` can hold the zoom until the second action finishes. This requires a visible target and time to zoom out before the next move. Use `"zoom": false` on both steps for a fixed overview.

The default camera holds on nearby controls that fit the current shot. Transitions normally take 0.35 seconds. Long pans between zoomed shots can take up to 0.6 seconds when time allows. To fix the duration, set top-level
`"zoomDuration": 0.5` in a story or marks config, or override it with
`render --config demo/record.json --zoom-duration 0.5`. Use `0` for immediate
cuts and `"zoom": false` to reset to the layout’s starting view. Rapid clicks
continue from the current camera position.

### Posters

Posters use a frame near the end. To show the app instead of an end card, choose a time before the card starts. Set `"posterAt": 4.5`
at the top level of a story or recording-marks config to choose another frame.
For an existing timeline, `render --config demo/record.json --poster-at 4.5`
overrides that setting without recording again. Times are seconds into the
trimmed output, starting at zero, and must be shorter than the video.

<a name="guide-themes"></a>

### Theme presets & vertical branding

Choose a `brand.preset` (`midnight`, `daylight`, `paper`, `slate` or `glass`). Explicit `brand.background` and `brand.accent` override preset colors. The CLI option `--preset <name>` takes precedence over those settings. Set `brand.frame` to `"auto"` (default), `"browser"`, `"phone"` (portrait bezel) or `"none"`.

Click ripples use the `accent` color at recording time. You can change the theme during rendering, but changing the recorded ripples requires a new take. Use `"scale": 2` or `--scale 2` to record at twice the resolution.

Merge these settings into your story or marks file, or into `config` in a saved `record.json`.

```json
{
  "brand": { "preset": "daylight" },
  "vertical": {
    "badge": "Your product",
    "titleLines": ["Ship faster", "without the busywork"],
    "subtitle": "Native · Local · Private",
    "cta": "your-app.com",
    "watermark": false
  }
}
```

`titleLines` accepts up to two lines. `watermark: false` removes the TabRetake mark.
Write apostrophes and percent signs literally. Portrait text keeps 40 px side
margins. Each line shrinks only as needed, down to 28 px for titles, 20 px for
subtitles and calls to action, or 18 px for badges. Smaller explicit sizes stay
unchanged. If a line still cannot fit, shorten the named field or split the title
and render again. The previous export stays intact.

<a name="guide-portrait"></a>

### Fullscreen portrait video

Portrait recordings default to overview zoom for ordinary actions in both outputs. For browser stories with automatic framing and no `vertical` settings, portrait export fits the recording inside 1080 × 1920, preserving the edges. Set `vertical.layout` to `card` to retain the title and frame.

For portrait browser recordings without a focus shot, the renderer can emphasize one or two stable bands of change after the last action. It compares a frame before the action with three samples during the final hold to filter out motion. Allow at least 1.35 seconds after the action. Check `reviews[].visualFocus` in the README report and verify the actual result in the final frames. Pixel changes can include unrelated updates. Use a manual `focus` for a specific result or `zoom: false` on the last action to disable detection.

Use `--vertical` and merge the following settings into a browser story. At
360 × 640, `"scale": 3` records a 1080 × 1920 source. Fullscreen hides the frame,
title and watermark. It crops other aspect ratios to fill 9:16, even with
`"zoom": false`. Fullscreen captions start at y=1480 and move as a unit to
clear recorded targets throughout each caption. Set `vertical.captionY` (integer
0–1660) to pin the top edge. Check `CAPTION_TARGET_OVERLAP` when a pinned
position conflicts or no clear position fits. Older timelines use points when
control bounds are missing. Inspect other page content yourself.

```json
{
  "viewport": { "width": 360, "height": 640 },
  "scale": 3,
  "vertical": {
    "layout": "fullscreen",
    "outro": { "lines": ["Try it free", "your-app.com"], "seconds": 2.5 }
  }
}
```

Both `card` and `fullscreen` support `vertical.outro`. It covers the
end of the video with one to four lines for 0.5–10 seconds (default 2.5).
The video length stays the same. The card covers at most half the clip and
leaves 0.5 seconds after the final focus settles when possible. A shorter card
triggers `OUTRO_SHORTENED`. If you see `OUTRO_COVERS_FOCUS`, extend the recording
or remove the card to give the result more time on screen.

### File uploads

Add an `upload` step by hand. Target the control that opens the file chooser
and set `file` to a path relative to the story directory.

```json
{ "action": "upload", "selector": "label.drop .btn", "file": "sample.csv", "caption": "Upload the export" }
```

Check the destination and use disposable data. Even `preview` gives the page access
to the file. For `run`, `record` and `preview`, repeat `--allow-upload` with each exact
`file` value, e.g. `tabretake run --config demo.json --allow-upload sample.csv --vertical`.
Use regular files in the story directory or its subdirectories. Absolute paths,
`.` and `..` segments, symlinks and junctions are rejected.

`validate` checks path syntax. At runtime, `UPLOAD_NOT_ALLOWED` means approval
is missing or the file is disallowed.
For `UPLOAD_FILE_MISSING`, check the file relative to the story. For `UPLOAD_NO_CHOOSER`,
check that clicking the selected control opens a file chooser.

### Check framing and fonts

Check `warnings` in `--json` or the `--readme` report for `PORTRAIT_TEXT_RESIZED`
and `FONT_FALLBACK`. For captions, `timeMs` locates the first visible caption for each font warning reason. Check those frames for missing or mixed-script glyphs. Run `tabretake doctor` to check CJK and Korean fonts.

Landscape and the portrait card fit the source at overview zoom and
reserve space below it for captions. For a mobile flow,
inspect with `tabretake plan --url http://localhost:3000 --viewport 390x844`, then preview at the same viewport. Add steps for controls that move into responsive menus.
For a horizontal source, explicit `focus` steps default to up to 1.8× in portrait.
Both layouts reduce default zoom to fit recorded `focus` bounds. To keep adjacent
columns in view, focus their common container or set `zoom: false`.
In portrait exports, ordinary actions stay at overview zoom for portrait sources
and pages whose CSS width fits the output content area. Use `focus` for a close-up.
To set portrait magnification, use `--vertical-zoom`, `vertical.zoom` in the
story, or an explicit `--zoom`, in that order of precedence. Review enlarged
shots for context near the edges. `FOCUS_TARGET_CROPPED` identifies the layout
and event time when a measured target still extends outside the intended shot.

<a name="guide-commands"></a>

## Commands

| Command | What it does |
|---|---|
| `tabretake --version` | Print the installed CLI version |
| `tabretake capabilities --json` | List supported commands, flags and JSON support |
| `tabretake doctor [--json]` | Check Node, Chromium, ffmpeg, fonts |
| `tabretake setup [--with-deps] [--proxy <url>] [--json]` | Install the Chromium version used by this CLI |
| `tabretake init --url <url> [--auto] [--preset <name>]` | Create an editable story file (`--auto` scans controls; `--preset` sets theme) |
| `tabretake capture --url <url> [--out demo.json] [--run]` | Record your real browser clicks/inputs into the story file named by `--out` |
| `tabretake validate --config demo.json [--json]` | Validate a story, marks or recorded timeline without recording |
| `tabretake plan --url <url>` | Screenshot + list interactive elements |
| `tabretake record --config demo.json` | Record the story |
| `tabretake preview --config demo.json` | Execute steps in a visible browser before recording |
| `tabretake render --config demo/record.json [--preset <name>]` | Export MP4, GIF, and poster from a saved recording |
| `tabretake run --config demo.json [--vertical] [--scale 2]` | Validate, record, and render in one command |
| `tabretake mark --video recording.mp4 [--out story-video.json]` | Open local visual studio to click-mark timestamps & zoom points |
| `tabretake serve [--dir <path>] [--port <n>]` | Serve a local directory (relative to cwd) or the bundled demo app |
| `tabretake demo [--preset <name>]` | Record + render the bundled demo |

### Diagnostics and command options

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
[JSON Schema](../schemas/story.schema.json) (`record` and `render` also validate before writing outputs).
For editor completion, add `"$schema": "https://raw.githubusercontent.com/gnawbit/tabretake/main/schemas/story.schema.json"`
to your config.

`setup`, `init`, `capture`, `plan`, `preview`, `record`, `render`, `run` and `mark` accept `--json` (one JSON result object on stdout, progress on stderr; `capabilities`, `doctor` and `validate` also support `--json`). JSON error reports include `error.stage`, `error.published` and `error.timeoutMs` when applicable.
Navigation failures return `PAGE_UNREACHABLE` or `PAGE_HTTP_ERROR` without echoing sensitive URLs.
For browser step failures, check `error.diagnostics` for the locator, page, viewport and saved `snapshotPath` / `screenshotPath` (`preview` and `record` save under `<out>/diagnostics/`, while `run` may save under a separate take directory—always follow the returned paths). Upload approval and file checks run before navigation and produce no browser snapshots.

If a page stalls after a step fails, TabRetake closes it after four seconds of diagnostic collection. A missing snapshot or screenshot has a `null` path. Check the app state before repeating any action that may have taken effect.
The snapshot omits accessibility link destinations and strips credentials, queries and fragments from HTTP(S) URLs in page text. Review both files before sharing since they can still include app content.
Run manual `--login` in an interactive terminal without `--json`, then reuse `--storage-state` in automation.

Key preflight, save and publish error codes:

- `CAPTURE_INCOMPLETE`: story has `within: null`, `Manual step required:` placeholders (file upload, unsupported native picker, or unresolved iframe), positional `nth` selectors on effective `strictTarget` or object `within` steps, or legacy unscoped list/table positional selectors (`li`/`tr :nth-of-type`); edit the story before replaying (no rerun command). For unresolved iframe placeholders, do not strip `within: null` to run against the top document—set a stable `frame` and restore the action, or use a recording with `mark`.
- `OUTPUT_CONFLICT`: preflight stopped before opening the browser or login because outputs collide with inputs, directories, non-directory parent paths, aliases or each other (for example `plan --login --out auth.json`).
- `OUTPUT_BUSY`: another publish holds `.tabretake-publish.lock` (or its reclaim lock); wait for it, pass a different `--out`/`--media-out`, or remove the lock only after confirming no TabRetake process is running. For `record`, story `run`, and `capture --run`, a read-only preflight check before login or browser launch stops early with `stage: "preflight"` and `actionsExecuted: false` (no browser actions ran). If `capture --run` hits the lock after interactive capture but before automatic replay launches the browser, it reports `stage: "replay"`, `actionsExecuted: true`, and `replayActionsExecuted: false` with no automatic rerun command—check or reset app state before manually running `tabretake run`. If hit after recording during `record` save (`stage: "save"`) or `run` publish (`stage: "render"`), `actionsExecuted: true` applies and you must not replay browser actions; only when both the timeline and video are complete does `error.recovery` include a render-only `command: "render"` writing into the isolated `error.recovery.outputDir` (to target `targetOutputDir`, wait for the lock to clear and pass `--out`).
- `RECORD_SAVE_FAILED`: browser actions already ran (`stage: "save"`, `actionsExecuted: true`), but saving or publishing failed; never rerun `run`. Preserved paths (`stageDir`, `screenshots`, `backupDir`/`files`, `partialStageFiles`) are included only when actually present, and `targetOutputDir` records the originally requested destination when distinct or unrecoverable; `outputDir` (the isolated recovery directory) and a render-only `command: "render"` are returned only when both `record.json` and the video are complete (do not assume every failure includes `outputDir` or `screenshots`).
- `PUBLISH_ROLLBACK_FAILED`: render publish failed and rollback did not finish cleanly; do not rerun or replay browser actions. Inspect `error.recovery.outputDir`, `stageDir`, `files` and any `backupDir`, and restore preserved backups into `error.recovery.outputDir` manually.
- `OUTPUT_CLEANUP_FAILED`: sets `error.published: true`—new outputs are already published in `error.recovery.outputDir`; manually remove `error.recovery.leftoverPaths` before the next run and do not rerun.
- `INVALID_VIDEO_OFFSET`: `record.json` `videoOffset` is negative, past video duration, or leaves no source frame; lower `videoOffset` or re-record.

```bash
--browser auto          # auto (bundled Chromium or local Chrome/Edge), chromium, chrome, msedge
--preset glass          # midnight (default), daylight, paper, slate, glass
--login                 # open a visible browser, log in once
--storage-state auth.json
--save-state auth.json  # custom output path for --login (plan, record, run, preview, capture)
--proxy http://127.0.0.1:8080
--viewport 1440x810
--scale 2               # 1 (default), 2 (HiDPI Retina recording for crisp zooms) or 3 (phone viewport at full portrait size)
--cursor touch          # arrow (default), touch (visual touch dot), or none (hidden pointer)
--headed                # watch the recording happen
--vertical              # also render 9:16 + vertical GIF
--video recording.mp4   # render an existing recording + marks
--no-gif
--no-captions           # hide captions, portrait branding text and the end card
--allow-upload sample.csv  # repeat for each approved file
--zoom 1.28
```

## Login and protected pages

```bash
tabretake record --config demo.json --login
```

A visible browser opens. Log in manually in an interactive terminal. By default the session
is saved to `auth.json` locally and used for this run; pass `--save-state <file>` on
`plan`, `record`, `run`, `preview` or `capture` to write to another file path. Preflight
checks reject paths that collide with `--out`, directories, input files or link aliases
(`OUTPUT_CONFLICT`) before opening the login browser. On later runs, or after logging in
with `plan --login`, pass the state file explicitly:

```bash
tabretake record --config demo.json --storage-state auth.json
```

Use an absolute state path when changing working directories. Sign in directly
on the target site. The browser reuses the saved cookies for matching sites.
Keep login state out of Git and never select it for upload.

<a name="guide-how-it-works"></a>

## How it works

<img src="architecture.svg" alt="Story JSON goes into Playwright recording, then a timestamped event timeline and webm go into sharp + ffmpeg, producing MP4, GIF and poster" width="100%">

1. `plan` opens the page and inventories buttons, links and inputs.
2. `record` drives Chromium, moves the cursor, clicks, types and records.
3. Click timestamps become zoom keyframes.
4. `render` crops around each click, then composes the same timeline into 16:9 output and optional
   9:16 card or fullscreen output, then encodes MP4 and GIF.

Because it drives a real browser, it works with React, Vue, Svelte, plain HTML,
SPAs and authenticated pages.

## Examples

See the [example stories](../README.md#example-stories) for Vikunja, Memos and TodoMVC setup instructions and story files.

The [manual demo workflow](../.github/workflows/demo.yml) starts a pinned TodoMVC
build, waits for it, records the story and uploads MP4, GIF and poster artifacts.
Run **Actions → Regenerate TodoMVC demo → Run workflow** in your fork.
For your own app, replace its checkout/start command, readiness URL and story.
Keep demo data disposable. Review the generated assets before publishing them.

The bundled app includes three stories. Use distinct output directories to keep their recordings.

```bash
tabretake demo --story readme --port 0 --out demo-readme
tabretake demo --story onboarding --port 0 --out demo-onboarding
tabretake demo --story release --port 0 --out demo-release
```

<a name="guide-existing-recording"></a>

## Use an existing screen recording

MP4 exports are silent. Keep the original recording if you need its audio.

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
- `x` and `y` are normalized `0..1`; use `zoom: false` to reset the zoom.
- `duration` delays the caption after `t`, in seconds (default `0.6`);
  use `0` to show it at the mark. It does not set how long the caption stays.
- `captionDuration` sets the display time in seconds (default 2.8). In Mark Studio use **Delay (s)** for the start delay and **Caption (s)** for the display time.

```bash
tabretake render --config story-video.json --video recording.mp4 --vertical
```

It produces the same 16:9 and 9:16 videos, GIFs and posters as a URL recording.

A minimal example lives at [examples/story-video.json](../examples/story-video.json).

## FAQ

**Can I reuse a recording I already have?**
Yes. [Mark the moments to highlight](#use-an-existing-screen-recording) in an MP4 or WebM, then render it with captions and zooms.

**Does it work on Windows?**
Yes. Windows x64 uses the npm media binaries. On native Windows ARM64, [install FFmpeg and ffprobe](#install).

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

<a name="guide-roadmap"></a>

## Roadmap

We plan to evaluate camera stability, caption placement on phones and encoding
speed. For multi-story projects, we’re exploring shared setup configuration and
isolated output conventions across related flows. No release dates are set.

## Contributing

For trial reports, see [how we track first demos and retakes](adoption.md). For issues and PRs, start with [CONTRIBUTING.md](../CONTRIBUTING.md).
Please do not commit `auth.json`, customer recordings or anything that contains
personal data.

### Project Badge

If your repository uses TabRetake to generate its release walkthroughs or README GIFs, you can add our badge:

```markdown
[![Demo by TabRetake](https://img.shields.io/badge/Demo%20by-TabRetake-6c5ce7?logo=playwright)](https://github.com/gnawbit/tabretake)
```

## License

MIT — see [LICENSE](../LICENSE).
