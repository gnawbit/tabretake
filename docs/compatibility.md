# Version Compatibility & Legacy Notes

TabRetake preserves story JSON compatibility across releases. This guide records behavioral differences for older versions so the main documentation stays focused on the current workflow.

## Package & CLI Renaming (v0.4.0+)

* **v0.4.0 and later**: Package `@gnawbit/tabretake`, CLI command `tabretake`, Agent Skill `tabretake`.
* **v0.3.3 and earlier**: Formerly published as `demo-reel`. Existing `.json` story files work unchanged with `tabretake`.

## Behavioral Changes by Release

* **Unreleased** packages `examples/video-pipeline/demo.mjs`, `cut.mjs`, and `segments.json` in npm tarballs (`npm pack`) so the FFmpeg retake-cutting example runs from an installed local tarball outside a source checkout (`node node_modules/@gnawbit/tabretake/examples/video-pipeline/demo.mjs`).
* **v0.8.0** reads [older stories](guide.md#reuse-a-story-with-fresh-data) and timelines without requiring edits: unmodified stories without `steps[].id` keep legacy non-strict matching unless `strictTarget: true` is set, while targeting actions (`click`, `dblclick`, `type`, `select`, `hover`, `focus`, `drag`, `upload`) that carry an `id` default to `strictTarget: true` (set `strictTarget: false` outside `within` to keep legacy matching; any `within` scope always requires one visible row and one visible control, and structured `within` objects always reject positional `:nth-*` selectors). TabRetake 0.7.4 already accepts top-level `variables` and `matchText` (0.5.8+), string `within` (0.5.10+), and `strictTarget` (0.7.3+); stories or timelines containing `steps[].id`, structured `within: { selector, matchText }` filters (including `role`-only controls emitted by capture-assisted variable binding), `waitFor` `changed`/`after`, `cursor`, `events[].stepId`, or `checkpoints` require 0.8.0 or later (0.7.4 and earlier reject the added schema fields or object `within`). TabRetake 0.8.0 also adds `--cursor` (`arrow`, `touch`, `none`), variable expansion in `select` (`value`/`text`), `caption`, and `within.matchText`, static preflight checks rejecting `{{...}}` placeholders misused inside CSS/`within` selectors or unsupported fields, and result-driven `results` / `reviews[].resultFrames` mappings in `--readme` `report.json` output. Use explicit IDs for [cuts across retakes](guide.md#retake-timing); the published `@gnawbit/tabretake@0.8.0` npm tarball includes `tabretake demo` assets (`examples/site/`, `examples/stories/`, `examples/story.json`, `examples/story-video.json`) but omits `examples/video-pipeline/`, which is available in the [`v0.8.0` source tag](https://github.com/gnawbit/tabretake/tree/v0.8.0/examples/video-pipeline).
* **v0.7.4** — Portrait browser recordings with automatic framing and no vertical settings now fit inside the portrait canvas on re-render. For the earlier card and title, set `vertical.layout` to `"card"` in a story or `config.vertical.layout` in a saved timeline. Imported videos with marks retain the card by default. Re-capture interactions to replace generated UUID locators in old stories.
* **v0.7.3** reads older stories and timelines. Replay now stops before opening the app for unresolved manual steps or unsafe positional list targets. Stories and timelines containing `strictTarget` require 0.7.3 or later.
* **v0.7.2** adjusts pointer caption timing, camera motion and GIF encoding when re-rendering. Fullscreen captions use action points if an old timeline lacks control bounds. Record again for smoother pointer movement, measured controls and automatic result framing. Set `vertical.captionY` to keep captions fixed.
* **v0.7.1** gives landscape videos more room for the app. Frameless landscape windows have rounded corners and a subtle outline. Re-rendering applies the new framing and rounded captions to existing footage. Cursor fading requires a new browser recording. Omit `captionDuration` when using 0.7.0 or earlier.
* **v0.7.0** adds `upload`, `scale: 3`, fullscreen portrait video and end cards. Existing stories default to the card layout. Approve each upload separately with `--allow-upload` for `preview`, `record` and `run`. These checks run before navigation.
* **v0.6.1** improves CJK and Korean font selection and reports resized portrait text and font fallback.
* **v0.6.0** adds `--readme` for review sheets and landscape GIF sizing. Only an explicit `--max-size` enforces a hard size limit.
* **v0.5.7** raises the minimum Node.js version to 20.10.0.
* **v0.5.6**:
  * New captures prefer unique text-field attributes and button or link names. Editors that consume `beforeinput` can capture plain text even if they skip the native `input` event.
  * Failure snapshots omit accessibility link destinations and redact URL credentials, queries and fragments from HTTP(S) page text. Obstruction diagnostics inspect nested open shadow roots.
* **v0.5.5**:
  * Step failures in `record`, `preview`, `run`, `capture --run`, and `demo` emit structured `error.diagnostics` (`stepIndex`, `action`, `locator`, `resolved`, `coveredBy`, sanitized `page.url`, `page.title`, `viewport`, `snapshotPath`, `screenshotPath`) and save `<out>/diagnostics/step-<N>-snapshot.txt` plus `step-<N>-failure.png` (never written on success).
* **v0.5.4**:
  * `serve --dir` is resolved relative to the current working directory; in **v0.5.3 and earlier** it resolved relative to the package root. Omitting `--dir` still serves the bundled demo site, and a missing or non-directory path now fails before the server starts with `SERVE_DIR_NOT_FOUND` (a busy port reports `SERVE_PORT_IN_USE`).
  * Stories accept `dblclick` and `frame` (an iframe selector or a nested selector array); `capture` records both and warns when an iframe selector cannot be resolved. Captured iframe selectors match the frame path rather than the full origin, so replays still work on a different host or port.
  * The fake cursor and click ripple are rendered inside iframes as well; while the pointer is over a frame the top-level cursor is hidden, so recordings no longer show a frozen pointer at the frame border.
  * `init --auto` appends an Enter `press` when a text input has no submit control, and captured pauses clamp at 3 seconds instead of 1.8.
  * Media binaries honor `TABRETAKE_FFMPEG_PATH` / `TABRETAKE_FFPROBE_PATH`, and each media process times out after 300 seconds by default; raise that per run with `TABRETAKE_MEDIA_TIMEOUT_MS` (milliseconds).
* **v0.5.3**:
  * `launchBrowser` reuses `findSystemBrowser` (`PATH` and Linux `/usr/bin/*` fallbacks) via `executablePath` when Playwright's fixed channel paths miss, matching `doctor` diagnostics.
  * `init --auto` skips `range`/disabled/covered/external controls and supplies valid sample values for `email`/`url`/`number` inputs; `moveAndClick` safely handles buttons with infinite `:hover` CSS animations.
* **v0.5.2**:
  * `tabretake setup` surfaces underlying Playwright download/permission failures with `CHROMIUM_SETUP_FAILED` and `Hint:` guidance, and adds `--proxy` and `--json`.
  * `tabretake demo` defaults to ephemeral port `0` instead of `4173` to avoid port collisions with local preview servers.
* **v0.5.1**:
  * Missing system/Playwright browsers fail with structured `BROWSER_MISSING` / `BROWSER_DEPS_MISSING` codes and `Hint:` guidance (`tabretake setup` / `tabretake doctor`), and `init --auto` reports when no local browser is detected.
  * `tabretake capture --login --run` reuses saved login state cleanly across the capture and pipeline stages, and `tabretake mark` preserves existing story fields when writing timeline marks.
  * `docs/README.zh-CN.md` moved out of the package root so npm displays the English `README.md`.
* **v0.5.0**:
  * Added `tabretake capture` interactive recorder (outputs editable `story.json`), `tabretake run` one-command validate + record + render pipeline, and `tabretake mark` local visual video marker UI.
  * Added native `<select>` step action (`select`), HiDPI `scale: 2` / `--scale 2`, theme-matched cursor ripples, rounded content corner masks, `brand.frame` (`auto`, `browser`, `phone`, `none`), and smarter `init --auto` element scoring.
* **v0.4.2**:
  * Automatic system browser fallback (`--browser auto|chromium|chrome|msedge`) allows running `demo`, `init --auto`, `plan`, `preview`, and `record` using installed Google Chrome or Microsoft Edge when Playwright Chromium has not been downloaded via `tabretake setup`.
  * Built-in `brand.preset` / `--preset` themes (`midnight`, `daylight`, `paper`, `slate`).
  * `init --auto` (introduced on `main` after v0.4.1) is included in the published CLI.
* **v0.4.1**:
  * Landscape framing fits the source aspect ratio and places captions in a dedicated band below the content.
  * Added `vertical.zoom` / `--vertical-zoom` to magnify portrait focus points while retaining landscape overview.
* **v0.4.0**:
  * Exact button/link matching precedes partial matches, and an explicit `role` restricts matching to that role.
  * On **v0.3.3 and earlier**, a partial button label (such as `"Clear completed"`) can match `text: "Completed"` before an exact link; use a scoped CSS `selector` (such as `a[href='#/completed']`).
* **v0.3.3**:
  * `plan` adds `label` (from ARIA references / HTML labels) and native `<select>` `options` (`label`, `value`, `disabled`). Older versions omit these fields.
  * `click` waits for an enabled, unobstructed target (`timeout`, default `20000` ms) and reports `STEP_TIMEOUT`. **v0.3.2 and earlier** do not reliably wait for clickable targets.
* **v0.3.2**:
  * Portrait cards fit the source video's aspect ratio.
  * Manual `--login` navigation failures omit the target URL; HTTP 401/403 pages remain open for sign-in.
* **v0.3.1**:
  * Captions start when an action finishes (before its `pause`). On **v0.3.0**, set `pause: 0` followed by a separate `wait` step. Re-record older stories to adopt corrected caption timing.
  * Navigation failures return `PAGE_UNREACHABLE` or `PAGE_HTTP_ERROR` instead of generic `COMMAND_FAILED`.
* **v0.3.0**:
  * Introduced `--json` output, `validate`, and `capabilities --json`. On **v0.2.0**, fall back to `help` and plain `doctor`, or upgrade before running automated Agent workflows.
