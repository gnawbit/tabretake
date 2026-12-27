# Changelog

## 0.8.1

- Package `examples/video-pipeline/demo.mjs`, `cut.mjs`, and `segments.json` in npm tarballs (and fail packaging checks if any of the three files is omitted) so the FFmpeg retake-cutting example runs from a project-local install outside a source checkout (`node node_modules/@gnawbit/tabretake/examples/video-pipeline/demo.mjs`).
- Check the final output directory's publish lock read-only before login or browser launch in `record`, browser-story `run`, and `capture --run` (`OUTPUT_BUSY`, `stage: "preflight"`, `actionsExecuted: false`), without deleting stale locks early or altering `preview` and pure `render` workflows. Report post-capture pre-replay locks (`stage: "replay"`, `actionsExecuted: true`, `replayActionsExecuted: false`, no automatic rerun) and post-recording conflicts (`actionsExecuted: true`, isolated `render` recovery only when both the timeline and video are complete).
- Clarify `0.7.4` vs `0.8.0` story compatibility, `--global` vs project-local package installation, browser readiness checks via the packaged CLI, and how to run `examples/video-pipeline/demo.mjs` from a source checkout (including the `v0.8.0` tag) or a local `npm pack` candidate archive.

## 0.8.0

- Assign stable, data-free step IDs (`type_1`, `click_1`, …) on new captures and record `stepId` on timeline events and `checkpoints` in `record.json`. Targeting steps with an `id` default to `strictTarget: true` (set `strictTarget: false` outside `within` to keep legacy matching). Honor zero-millisecond waits and navigation pauses in retake timing, reject cuts or anchors outside the declared timeline, and add a runnable FFmpeg cutting example in [`examples/video-pipeline/demo.mjs`](https://github.com/gnawbit/tabretake/blob/v0.8.0/examples/video-pipeline/demo.mjs) in the [`v0.8.0` source tag](https://github.com/gnawbit/tabretake/tree/v0.8.0/examples/video-pipeline) (omitted from the published `0.8.0` npm package).
- Bind verified new input values during `capture` to `variables.item`, structured `within: { selector, matchText }` row locators, and row `focus` captions while skipping pre-existing text, ambiguous inputs, sensitive fields, and template braces.
- Check story variable placeholders before opening a browser across `validate`, `preview`, `record`, and `run`. Flag `{{...}}` placeholders misused inside CSS or string `within` selectors and undeclared or invalid variables with structured `fix` guidance, while preserving literal template strings when variables are inactive.
- Verify observable before/after page or URL transitions on `waitFor` steps with `"changed": true` (and optional `"after": "<stepId>"`), requiring visibly rendered (`opacity > 0`) text matches and recording `sinceT` and observed `t` without claiming backend transaction persistence.
- Report `stepId`, `targetField`, `originalLocator`, scoped `matchingRows`, `rowCandidates`, `candidates`, `execution` (`state`, `priorActionsExecuted`, `currentActionExecuted`, `currentActionAttempted`, `executedStepCount`, `executedStepIds`), and `nextAction` in failure diagnostics. Redact mirrored password values from open shadow roots, iframes, and locator strings without exposing editable input values or breaking JSON recovery reports, and preserve previous exports on failure.
- Map explicit `waitFor` result checkpoints (`id` or `changed: true`) to `results` and `reviews[].resultFrames` tiles in `--readme` reports and review sheets, warning with `RESULT_HOLD_TOO_SHORT` when a result is cut short by the next action, clip end, or `vertical.outro`.
- Add `"cursor": "arrow" | "touch" | "none"` and `--cursor` on `capture`, `record`, `run`, and `preview` (`touch` draws a visual-only touch dot and tap ripple without emulating `TouchEvent`s; `none` hides the pointer and skips intermediate hover sweeps).
- Document the two-round AI assistant retake repair workflow separating render-only `record.json` edits from state-reset browser retakes across `SKILL.md`, guides, and references.

## 0.7.4

- Avoid regenerated UUIDs in new captures. Prefer stable field labels, control names and list items. Re-capture or edit older stories that still refer to generated IDs.
- Keep the final key press when saving a capture immediately after typing.
- Keep portrait recordings in view during ordinary actions in both exports. With automatic framing and no `vertical` settings, portrait browser recordings fit inside 9:16 without cropping. Set `vertical.layout` to `"card"` to keep the title and frame.
- Highlight up to two stable changes at the end of a portrait browser recording when no focus shot exists. Check `reviews[].visualFocus` in the README report and verify the result in the clip. Set `zoom: false` on the last action to disable detection.
- Keep automatic captions clear of highlighted results, leave room for wrapped captions and reserve space for portrait card headers.
- Stabilize caption fonts across concurrent exports. Check `FONT_FALLBACK` and `timeMs` for the first caption affected by each font warning.

## 0.7.3

- Keep pending actions when an iframe closes or capture finishes. Avoid duplicate steps for native controls and recognize buttons clicked through icons.
- Keep incomplete captures as editable drafts. Block replay before opening the app when a manual step or list target still needs attention.
- Wait for dynamic controls and results within the step timeout. Require one exact visible match for `strictTarget` steps and stop typing if focus moves.
- Check iframe overlays and confirm clicks on moving controls. If a click may have taken effect, stop without retrying it.
- Bound diagnostic collection after a failed step so an unresponsive form submission cannot keep the recording open indefinitely.
- Check output and login state paths before browsing. Use `plan --login --save-state <file>` to choose a separate session file.
- Protect previous recordings, screenshots and exports on failure. Recover saved footage with `render` when available and reject video offsets beyond the footage.
- Restore links to earlier README sections and add Chinese first-run instructions for npm mirrors and browser downloads.

## 0.7.2

- Glide the pointer between controls in new recordings and remeasure click targets after waiting for them to become actionable.
- Give clicks the remaining step timeout and avoid submitting a form twice when navigation is slow.
- Start pointer captions up to 0.6 seconds before the action completes. Fullscreen portrait captions automatically avoid recorded controls and focus targets unless `vertical.captionY` is set. Check `CAPTION_TARGET_OVERLAP` for unresolved conflicts.
- Frame a unique, stable result at the end of new browser recordings when possible. Manual `focus` steps and a final `zoom: false` take precedence.
- Shorten portrait end cards to keep the final focus visible. Check `OUTRO_COVERS_FOCUS` when the recording ends too soon.
- Fit visible focus targets in both layouts, keep nearby controls in one shot and ease longer pans. Check `FOCUS_TARGET_CROPPED` when the target cannot fit.
- Reduce GIF noise on flat interface backgrounds while keeping the same default dimensions and frame rates.

## 0.7.1

- Enlarge landscape recordings while reserving room for wrapped captions. Frameless windows gain rounded corners, a thin outline and a shadow.
- Fade the pointer after 860 ms of inactivity in new browser recordings. Keep it visible during drags and restore it on movement or click.
- Hold the camera through nearby menu selections in `--readme` exports when the target is in view and there is time to return to the overview.
- Use rounded translucent captions. Set `captionDuration` in seconds on a story step, mark or timeline event, or use **Caption (s)** in Mark Studio. The default remains 2.8 seconds.
- Add the Orbit desktop and mobile stories and move the full English and Chinese instructions into user guides.

## 0.7.0

Thanks to @justarob0x for contributing file uploads, fullscreen portrait video, end cards and triple scale in [#4](https://github.com/gnawbit/tabretake/pull/4).

- Record a 360 × 640 viewport at 1080 × 1920 with `--scale 3`. Captured stories retain the scale on replay.
- Set `vertical.layout` to `"fullscreen"` to fill the portrait frame. Position captions with `vertical.captionY` (0–1660 px, default 1480).
- Add up to four lines in `vertical.outro.lines`. The end card covers the last 2.5 seconds by default and reports `OUTRO_SHORTENED` if limited to half the clip.
- Use an `upload` step to choose a demo file. Review the destination and approve each story-relative file with `--allow-upload sample.csv` for `preview`, `record` or `run`. Only regular files inside the story directory are allowed.
- Support npm 12 pack output in the installation regression test.

## 0.6.1

- Recognize Japanese kana, Hangul syllables and supplementary ideographs when selecting CJK fonts for captions and portrait text. Thanks to @shiwng for [#3](https://github.com/gnawbit/tabretake/pull/3).
- Support halfwidth katakana and decomposed Hangul. Check Korean fonts separately in `doctor` and use system font fallback for mixed Korean and Chinese text.
- Render apostrophes, percent signs and markup literally in portrait text. Fit each line within 40 px side margins and preserve the previous take if the text cannot fit.
- Identify resized fields and font fallback in CLI JSON and README reports without including the original text.

## 0.6.0

- Add `--readme` to `capture --run`, `run` and `render`. The landscape GIF targets 2 MB and keeps the smallest candidate with a warning if needed. Set `--max-size 2MB` to enforce a strict limit and keep the previous take on failure.
- Steady nearby camera moves and fit visible focus targets in README mode without cutting the recording. Explicit zoom and full-view steps still take precedence.
- Generate timestamped review sheets including the first and last GIF frames, `report.json` and `embed.md`. JSON responses expose encoding details, review times and warnings. Review these files for private content before sharing.
- Detect conflicting README output names before capture or replay so a naming conflict does not repeat browser actions.

## 0.5.11 — 2026-12-04

- Capture spreadsheet cells by their row and column headers, and preserve click positions on SVG drawing surfaces.
- Replay edits in fields with floating labels, recognize toolbar commands and icon buttons, and preserve successive native menu commands. Clicking a field label records a single activation.
- Frame animated targets for the closing shot without waiting for the animation to stop.
- Offer an optional feedback link after interactive `capture --run` exports and failures. The link prefills the CLI version, OS, Node version and stage. Users decide whether to submit a report.
- Add reproducible capture and retake stories for Flexbox Froggy, SVG Path Editor and BeepBox. Explain how to update a captured task name in subsequent steps.

## 0.5.10 — 2026-12-03

- Bind repeated list controls to their item during capture. Replay stops when the item or control cannot be identified uniquely.
- Keep the last successful take together if a retake fails. A completed recording has a separate timeline for render-only recovery.
- Use original control labels for default captions. Mark Studio and the renderer explain silent MP4 export for imported recordings.
- Show the same restart story recorded across two upstream versions of 2048 in both READMEs.

## 0.5.9 — 2026-12-03

- Keep interactive capture usable when Sharp is missing. Before replaying a browser story, check Sharp and run both FFmpeg and ffprobe to verify the configured executables. Use media tools on PATH when the bundled binaries are unavailable and explain how to repair optional npm packages.
- Allow simultaneous first recordings to share a fresh Playwright FFmpeg cache.
- Preserve off-center canvas clicks and double-clicks during capture and replay.
- Capture Tab and Shift+Tab so app keyboard commands survive replay. Use the field label for typing captions and fall back to “Enter text” for unnamed editors.
- Keep a pinned focus target from activating or switching into edit mode during capture.
- Preserve modifiers on Enter and Escape, F2 edits and app-level undo/redo during capture. Coalesce native textarea line breaks into the captured text so replay types each line once.
- Avoid activating native buttons twice when replaying a modified Enter key.
- Keep keyboard action shots on the focused control. Tab and Shift+Tab follow the destination, and a submit key keeps the editor in view even when it closes.
- Keep the saved browser session and output settings in the suggested replay command, including paths with spaces.

## 0.5.8 — 2026-12-02

- Reuse stories with named defaults and per-take `--var` overrides. Match exact result text inside scoped targets for `waitFor`, `drag`, and `focus`.
- Warn before replaying captured actions and report how to retry from the saved story or recording after `capture --run` fails.
- Enlarge explicit focus steps from horizontal sources to 1.8× by default in portrait, with existing zoom overrides and full-view steps respected.
- Reduce default portrait zoom to fit the visible bounds of large focus targets in new recordings.
- Ignore hidden text when matching a scoped result with `matchText`.

## 0.5.7 — 2026-12-01

- Set the minimum Node.js version to 20.10.0 and report unsupported versions before loading native dependencies. Recommend Node.js 22 or 24.
- Check that Chromium can start before reporting setup success. The doctor checks browser launch too, and automatic browser selection can recover from an incomplete Chromium installation by using Chrome or Edge.
- Honor FFmpeg and ffprobe overrides when their optional packages are absent. Report actionable errors for missing media binaries or an unwritable browser cache.
- Redact proxy credentials from streamed setup output.
- Keep temporary browser video in a per-take directory so recording preserves existing files in the output directory's `raw` folder.
- Lock the tested direct dependencies, use the public npm registry in the source lockfile, and verify a clean install and first demo from the packaged tarball.

## 0.5.6 — 2026-12-01

- Capture same-document native HTML drops and canvas strokes as editable `drag` steps with a pointer origin and optional waypoints.
- Restore capture listeners and the replay cursor when an embedded editor rewrites its document.
- Ignore synthetic select changes and prefer scoped selectors that avoid focus-dependent ancestor classes.
- Use frosted-white surfaces in capture and Mark Studio. Capture controls wrap at narrow viewport widths.
- Add the neutral `glass` theme for landscape and portrait exports.
- Keep Mark Studio's clickable overlay aligned with the visible video when a portrait source reaches the preview height limit.
- Prefer unique field attributes and button or link names when capturing controls with generated IDs.
- Capture plain text from editors that handle `beforeinput` and update the editor without emitting `input`.
- Omit accessibility link destinations and strip HTTP(S) credentials, queries and fragments from failure snapshot text. Ask users to review both diagnostic files before sharing.
- Follow hit testing into nested open shadow roots to distinguish a real blocker from the target's own host.
- Document the diagnostic files written on preview failure and how to verify manually added drag steps.

## 0.5.5 — 2026-11-30

- Emit failure-only step diagnostics in `record`, `preview`, `run`, `capture --run`, and `demo` without altering any success-path output or artifacts:
  - Include structured fields (`stepIndex`, `action`, `locator`, `resolved`, `coveredBy`, sanitized `page.url`, `page.title`, `viewport`, `snapshotPath`, `screenshotPath`) in both `error.message` and `--json` `error.diagnostics`, keeping `error.step` unchanged and detecting both same-document and outer-frame occlusion.
  - Write a page accessibility tree plus visible text excerpt to `<out>/diagnostics/step-<N>-snapshot.txt` (redacting `input[type="password"]` values and URL tokens/credentials) and a failure screenshot to `<out>/diagnostics/step-<N>-failure.png`, with paths and a public-sharing caution in `Hint:`.

## 0.5.4 — 2026-11-30

- Add the `dblclick` action and the `frame` locator (an iframe selector or a nested selector array) to stories, `capture`, `preview`, `record`, and `run`, so double-click edits and embedded iframe flows replay locally. `capture` keeps its HUD in the top frame, coalesces the two synthetic clicks into one `dblclick` step, and warns when an iframe selector cannot be resolved. Captured iframe selectors match on the frame path (`iframe[src*="/embed"]`) instead of a full origin, so they survive a change of host or port.
- Draw the fake cursor and click ripple inside each frame, hiding ancestor cursors, so pointer movement and clicks stay visible while the pointer is over an iframe (same-origin or cross-origin).
- Resolve `serve --dir` relative to the current working directory, validate that it is an existing directory, and keep path traversal outside the served root at `403`. Omitting `--dir` still serves the bundled demo site. Invalid paths and busy ports now fail with `SERVE_DIR_NOT_FOUND` / `SERVE_PORT_IN_USE` and a `Hint:` line instead of a raw stack trace.
- Append an Enter `press` in `init --auto` when a text input has no submit control, and describe generated steps as candidates to preview and adjust.
- Raise the captured pause clamp to 3 seconds, add a default 300-second timeout and graceful termination for media processes, and honor `TABRETAKE_FFMPEG_PATH` / `TABRETAKE_FFPROBE_PATH` in `doctor` and rendering. Media timeouts report `MEDIA_TIMEOUT` with a `Hint:` and can be raised per run with `TABRETAKE_MEDIA_TIMEOUT_MS`; a timed-out process is still escalated to `SIGKILL` if `SIGTERM` is ignored.
- Add a Release workflow that verifies syntax, version/docs consistency and the full suite before publishing to npm with OIDC provenance, and drop maintainer-only metrics docs and traffic snapshots from the repository.

## 0.5.3 — 2026-11-28

- Fall back to `findSystemBrowser` `executablePath` in `launchBrowser` when Playwright's fixed channel paths miss (including `PATH`-only Chrome/Chromium/Edge installs), keeping `doctor` and browser launches aligned.
- Render landscape and portrait layouts plus caption PNG layers concurrently, and bypass `2x` `zoompan` on static no-zoom timelines.
- Harden `init --auto` and Playwright interactions: skip `range`/disabled/covered/external controls, fill type-appropriate sample values (`email`, `url`, `number`), handle `:hover` CSS animation stability timeouts safely, align `videoOffset` timing, clamp vertical `phone` bezels against multiline titles, and guard `mark` streaming/concurrent renders.
- Add `fc-match` and `WINDIR` font discovery fallbacks, sync site/playbook showcase star counts, and add automated docs/version/root-README consistency tests.

## 0.5.2 — 2026-11-27

- Surface underlying Playwright error lines in `tabretake setup` (`CHROMIUM_SETUP_FAILED`), redact URL credentials, add actionable `Hint:` recovery guidance (including `PLAYWRIGHT_DOWNLOAD_HOST` mirrors and local Chrome/Edge fallback), and support `--proxy` and `--json`.
- Default `tabretake demo` to ephemeral port `0` so it never collides with an existing local dev/preview server on port `4173`.
- Document the verified `https://cdn.npmmirror.com/binaries/playwright` mirror, clarify `400–900 KB` GIF sizes apply to short 9–12s clips, add README npm/CI badges, and normalize `package.json` `repository.url` to `https://`.

## 0.5.1 — 2026-11-27

- Move the Chinese README to `docs/README.zh-CN.md` and remove it from `package.json` `files` so npm displays the English `README.md`.
- Classify missing system/Playwright browsers (`BROWSER_MISSING` and `BROWSER_DEPS_MISSING`) with actionable `Hint:` recovery lines in CLI error output, and warn during `tabretake init --auto` when no browser is detected.
- Reuse saved login state in `tabretake capture --login --run` without repeating manual login, preserve existing story fields (such as `brand` and `controls`) when updating via `tabretake mark`, and remove the unused `bin/demo-reel.mjs` alias.

## 0.5.0 — 2026-11-26

- Add `tabretake capture` interactive recorder so users can click, type, select, and pin `focus` steps directly in a browser window to generate an editable `story.json` (with automatic password field skipping).
- Add `tabretake run` to validate, record, and render in a single command (supporting story, marks, and recorded timelines).
- Add `tabretake mark` local visual video marker studio for click-to-mark timestamps and normalized `(x, y)` coordinates on existing screen recordings.
- Upgrade `init --auto` element scoring to skip empty navigation links and destructive buttons while prioritizing main form/CTA controls and native `<select>` elements.
- Add `select` story step action, HiDPI `--scale 2` / `"scale": 2` recording, theme-matched cursor click ripples, rounded content corner masks, and `brand.frame` (`auto`, `browser`, `phone`, `none`).

## 0.4.2 — 2026-11-26

- Add automatic system Chrome/Edge fallback (`--browser auto|chromium|chrome|msedge`) so users can run `demo`, `init --auto`, `plan`, `preview`, and `record` immediately without waiting for `tabretake setup`.
- Add four built-in `brand.preset` / `--preset` themes (`midnight`, `daylight`, `paper`, `slate`) with high-contrast light/dark caption and window chrome styling.
- Refactor documentation for higher semantic density (`README.md`, `README.zh-CN.md`, `SKILL.md`), move legacy version caveats to `docs/compatibility.md`, and add `site/robots.txt`, `site/llms.txt`, and `SoftwareApplication` JSON-LD metadata.

## 0.4.1 — 2026-11-24

- Add `init --auto` to automatically scan target web pages and generate runnable interactive steps.
- Fit landscape recordings to their source aspect ratio and place captions below the content so captions never occlude UI interactions.
- Add `vertical.zoom` and `--vertical-zoom` to enlarge portrait focus targets independently of landscape output.
- Use the published npm package as the primary CLI installation route.
- Add adoption measurement baseline and trial feedback issue template.

## 0.4.0 — 2026-11-23

- Add story preview with step progress, JSON diagnostics and recording preservation, plus an explicit focus action for result elements.
- Include rich-text editors and ARIA textboxes in page plans.

- Rename the project to TabRetake. Install from `gnawbit/tabretake` at `v0.4.0` and use `tabretake` for the CLI, Agent Skill and Claude Code plugin. Stories and saved timelines can be reused. Tags through v0.3.3 use `demo-reel`.
- Add pinned Vikunja and Memos reproduction recipes and a manually triggered TodoMVC recording workflow with downloadable artifacts.
- Prefer exact button/link labels before partial controls and plain text, and keep explicit roles scoped, so a “Completed” link is not mistaken for a “Clear completed” button.

## 0.3.3 — 2026-11-23

- Wait for click targets to become actionable and report blocked clicks as step timeouts instead of successful recordings.
- Include form labels and native select options in page plans so Agents can identify controls without guessing from field values.

## 0.3.2 — 2026-11-23

- Redact target URLs from manual login navigation failures while keeping HTTP 401/403 pages available for sign-in.
- Fit portrait cards to the source aspect ratio so mobile and ultrawide recordings retain their edges at overview zoom.
- Clarify rendering prerequisites and platform-neutral publishing examples; correct native Agent evaluation failure evidence.

## 0.3.1 — 2026-11-23

- Start captions before action pauses so the pause provides reading time. Re-record older stories to adopt the corrected timestamps.
- Distinguish unreachable pages from HTTP errors, preserve failed navigation step locations and avoid echoing target URLs in these errors.
- Clarify public discovery and installation entrypoints; record independent Agent smoke tests with their limitations.

## 0.3.0 — 2026-11-23

- Shorten the Skill entrypoint with focused references; add client metadata, a plugin icon and verified installation guidance.
- Add JSON results and artifact manifests for init, plan, record and render; report failed recording steps and require interactive manual login.
- Upgrade Sharp to 0.35.5 for patched image libraries; require Node.js 20.9 or newer.
- Validate stories, marks and recorded timelines before execution; add a packaged JSON Schema and field-level JSON diagnostics.
- Add machine-readable diagnostics, version and capability queries; keep diagnostics usable when dependencies are missing.
- Wrap captions within the frame, prevent overlaps and preserve recording brightness under decorative frames.
- Ease click zooms and pans without cutting the timeline; configure timing with `zoomDuration` or `--zoom-duration`.
- Select poster frames with `posterAt` or `--poster-at`; default to a frame near the end and support short clips.
- Add runnable README GIF, onboarding and release demo recipes with `demo --story`.

## 0.2.0 — 2026-11-20

- Package the CLI as `@gnawbit/demo-reel` with an explicit runtime file list.
- Add `setup` and support running the installed demo outside the source checkout.
- Add `init --url` to create an editable story without overwriting existing files.
- Improve skill task matching, input/output guidance and installation instructions.
- Exclude password field values from page plans and logs.
- Scroll targets into view before browser interactions and use the demo server's actual port.
- Validate packaged installation, recording and rendering on Linux, Windows and macOS.

## 0.1.0 — 2026-11-04

First public version.

### Added

- `plan` — screenshot and inventory buttons, links and inputs
- `record` — Playwright recording with a fake cursor, click ripple and events
- `render` — 1080p MP4, GIF and poster with auto-zoom, captions, browser frame
  and a generated background
- 9:16 vertical export (`--vertical`) with a card frame, top label and larger
  bottom captions
- Configurable vertical badge, title lines, subtitle and CTA
- Captions stay on screen until the next caption for easier reading
- Screen-recording input (`--video` + normalized `marks`) for sites that block
  automation and for desktop/mobile apps
- `drag` steps for sliders, carousels and comparison handles
- Automatic CJK font selection for Chinese captions
- Page-load pre-roll is trimmed from the final video
- `demo` — one-command end-to-end demo on the bundled app
- `doctor` — Node, Chromium, ffmpeg, ffprobe and font checks
- Login flow via `--login` and reusable `auth.json`
- Story format: `wait`, `goto`, `click`, `type`, `hover`, `scroll`, `press`,
  `waitFor`, `screenshot`
- Agent skill instructions in `SKILL.md`
- Demo site, hero GIF/MP4 and architecture diagram

### Known limitations

- Screen-recording marks are manual; automatic click detection is not included
- No voiceover or music
