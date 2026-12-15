import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { parseCommand, parseScale, parseViewport } from "./lib/options.mjs";
import {
  buildLocatorCandidates,
  clickAndType,
  dragBy,
  hover,
  installCursor,
  launchBrowser,
  loginAndSave,
  moveAndClick,
  moveAndDblClick,
  openRecordedPage,
  resolveLocator,
  resolveScope,
  selectOption,
} from "./lib/browser.mjs";
import { assertConfig, readConfig } from "./lib/config.mjs";
import { collectStepFailureDiagnostics } from "./lib/diagnostics.mjs";
import { commandError, createReporter, requireInteractiveLogin } from "./lib/report.mjs";
import { navigate } from "./lib/navigation.mjs";
import { expandStorySteps, parseStoryOverrides } from "./lib/story-variables.mjs";
import { resolveTheme } from "./lib/themes.mjs";

// Playwright reports element bounds in main-frame coordinates, even for
// nested frames. Sample focus before Enter can remove the current editor.
async function keyboardFocusPoint(page, viewport) {
  let frame = page.mainFrame();
  while (frame) {
    const handle = await frame.evaluateHandle(() => {
      let el = document.activeElement;
      while (el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement;
      return el === document.body || el === document.documentElement ? null : el;
    });
    try {
      const element = handle.asElement();
      if (!element) return null;
      frame = await element.contentFrame();
      if (frame) continue;
      const box = await element.boundingBox();
      if (!box) return null;
      const left = Math.max(0, box.x), right = Math.min(viewport.width, box.x + box.width);
      const top = Math.max(0, box.y), bottom = Math.min(viewport.height, box.y + box.height);
      if (right <= left || bottom <= top) return null;
      return { x: (left + right) / 2, y: (top + bottom) / 2 };
    } finally {
      await handle.dispose();
    }
  }
  return null;
}

export async function executeRecord(values, { command = "record", reporter = createReporter(command, Boolean(values?.json)), confineScreenshots = false } = {}) {
  const preview = command === "preview";
  const screenshots = [];

  if (!values.config && !values.url) {
    throw new Error("Provide --config demo.json (or at least --url)");
  }

  const configPath = values.config ? path.resolve(values.config) : null;
  const config = configPath
    ? await readConfig(configPath)
    : {};

  assertConfig({ ...config, ...(values.url ? { url: values.url } : {}) }, { kind: "story" });
  const url = values.url || config.url;
  if (!url) throw new Error("Missing url in config or --url");

  const viewport = parseViewport(values.viewport, config.viewport || {
    width: 1440,
    height: 810,
  });
  const scale = parseScale(values.scale, config.scale ?? 1);
  assertConfig({ ...config, url, viewport, scale }, { kind: "story" });
  const { steps, errors: variableErrors } = expandStorySteps(config, parseStoryOverrides(values.var));
  if (variableErrors.length > 0) {
    throw commandError("INVALID_STORY_VARIABLE", "Could not apply story variable overrides.", {
      issues: variableErrors.map((issue) => ({ code: "INVALID_STORY_VARIABLE", ...issue })),
      hint: "Check the variable name and the value required by the reported story field.",
    });
  }
  if (steps.length === 0) throw new Error("Config has no steps");

  const theme = resolveTheme(config.brand, values.preset);

  const outDir = path.resolve(values.out || config.out || "demo");
  if (!preview) await mkdir(outDir, { recursive: true });

  let storageState = values["storage-state"];
  if (values.login) {
    storageState = await loginAndSave(url, {
      proxy: values.proxy,
      viewport,
      browser: values.browser,
      statePath: path.resolve(values["save-state"] || "auth.json"),
    });
  }

  const browser = await launchBrowser({
    headless: preview ? values.headless : !values.headed,
    proxy: values.proxy,
    browser: values.browser,
    scale,
  });

  const recordingPath = path.join(outDir, "recording.webm");
  let rawDir;
  let events = [];
  let videoOffset = 0;
  let timelineDuration = 0;

  try {
    if (!preview) rawDir = await mkdtemp(path.join(outDir, ".tabretake-record-"));
    const { context, page } = await openRecordedPage(browser, {
      viewport,
      scale,
      videoDir: rawDir,
      storageState,
    });
    const videoStartedAt = Date.now();

    await installCursor(page, { accent: theme.accent });

    events = [];

    await navigate(page, url);
    await page.waitForLoadState("networkidle", { timeout: 5000 }).catch(() => {});
    await page.waitForTimeout(Number(config.initialWait ?? 700));

    const startedAt = Date.now();
    videoOffset = Math.max(0, (startedAt - videoStartedAt) / 1000);

    for (const [index, step] of steps.entries()) {
      if (preview) reporter.log(`Step ${index + 1}/${steps.length}: ${step.action}`);
      const t = Date.now() - startedAt;
      let resolvedLocator = null;
      const pushEvent = (action, point, extra = {}, timeEnd = Date.now() - startedAt) => {
        events.push({
          t,
          tEnd: timeEnd,
          zoom: step.zoom !== false,
          action,
          x: point.x,
          y: point.y,
          caption: step.caption || "",
          ...extra,
        });
      };

      try {
        switch (step.action) {
          case "wait": {
            await page.waitForTimeout(Number(step.ms || 500));
            break;
          }

          case "goto": {
            await navigate(page, step.url || url);
            await page.waitForLoadState("networkidle", { timeout: 15000 }).catch(() => {});
            await page.waitForTimeout(Number(step.pause || 500));
            break;
          }

          case "click": {
            resolvedLocator = await resolveLocator(page, step);
            const point = await moveAndClick(page, resolvedLocator, 0, Number(step.timeout ?? 20000), { position: step.position });
            pushEvent("click", point, { label: step.text || step.name || step.selector || "" });
            await page.waitForTimeout(Number(step.pause ?? 700));
            break;
          }

          case "dblclick": {
            resolvedLocator = await resolveLocator(page, step);
            const point = await moveAndDblClick(page, resolvedLocator, 0, Number(step.timeout ?? 20000), step.position);
            pushEvent("dblclick", point, { label: step.text || step.name || step.selector || "" });
            await page.waitForTimeout(Number(step.pause ?? 700));
            break;
          }

          case "type": {
            resolvedLocator = await resolveLocator(page, step);
            const value = String(step.value ?? step.text ?? "");
            const point = await clickAndType(page, resolvedLocator, value, 0, Number(step.timeout ?? 20000));
            pushEvent("type", point, { label: value });
            await page.waitForTimeout(Number(step.pause ?? 400));
            break;
          }

          case "select": {
            resolvedLocator = await resolveLocator(page, step);
            const value = String(step.value ?? step.text ?? "");
            const point = await selectOption(page, resolvedLocator, value, 0, Number(step.timeout ?? 20000));
            pushEvent("select", point, { label: value });
            await page.waitForTimeout(Number(step.pause ?? 500));
            break;
          }

          case "hover": {
            resolvedLocator = await resolveLocator(page, step);
            const point = await hover(page, resolvedLocator, 0, Number(step.timeout ?? 20000));
            pushEvent("hover", point, { label: step.text || step.selector || "" });
            await page.waitForTimeout(Number(step.pause ?? 500));
            break;
          }

          case "focus": {
            resolvedLocator = await resolveLocator(page, step);
            // A focus shot only needs visible geometry. Animated targets can
            // keep moving indefinitely without ever becoming click-stable.
            await resolvedLocator.evaluate(el => el.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "instant" }),
              undefined, { timeout: Number(step.timeout ?? 20000) });
            const box = await resolvedLocator.boundingBox();
            if (!box || box.width <= 0 || box.height <= 0) {
              throw commandError("TARGET_NOT_FOUND", "The focus target has no visible area.");
            }
            const left = Math.max(0, box.x);
            const top = Math.max(0, box.y);
            const width = Math.min(viewport.width, box.x + box.width) - left;
            const height = Math.min(viewport.height, box.y + box.height) - top;
            const focusBounds = width > 0 && height > 0 ? { x: left, y: top, width, height } : undefined;
            const focusedAt = Date.now() - startedAt;
            pushEvent("focus", { x: box.x + box.width / 2, y: box.y + box.height / 2 }, {
              t: focusedAt,
              label: step.text || step.name || step.selector || "",
              focusBounds,
            }, focusedAt);
            await page.waitForTimeout(Number(step.pause ?? 700));
            break;
          }

          case "drag": {
            resolvedLocator = await resolveLocator(page, step);
            const point = await dragBy(
              page,
              resolvedLocator,
              Number(step.dx || 0),
              Number(step.dy || 0),
              Number(step.steps || 24),
              0,
              Number(step.timeout ?? 20000),
              { from: step.from, waypoints: step.waypoints },
            );
            pushEvent("drag", point, { label: step.selector || "" });
            await page.waitForTimeout(Number(step.pause ?? 600));
            break;
          }

          case "scroll": {
            const y = Number(step.y || 600);
            await page.evaluate((dy) => {
              window.scrollBy({ top: dy, behavior: "smooth" });
            }, y);
            pushEvent("scroll", { x: viewport.width / 2, y: viewport.height / 2 });
            await page.waitForTimeout(Number(step.pause ?? 700));
            break;
          }

          case "press": {
            const key = step.key || "Enter";
            const changesFocus = key === "Tab" || key === "Shift+Tab";
            // A navigation or detached editor can make this optional camera
            // measurement unavailable. Keyboard dispatch still owns the step.
            const measure = () => keyboardFocusPoint(page, viewport).catch(() => null);
            let point = preview || changesFocus ? null : await measure();
            await page.keyboard.press(key);
            if (!preview && changesFocus) point = await measure();
            pushEvent("press", point || { x: viewport.width / 2, y: viewport.height / 2 });
            await page.waitForTimeout(Number(step.pause ?? 500));
            break;
          }

          case "waitFor": {
            const scope = resolveScope(page, step.frame);
            const waitTimeout = Number(step.timeout || 20000);
            if (step.url) {
              await page.waitForURL(step.url, { timeout: waitTimeout });
            } else if (step.matchText) {
              const [candidate] = buildLocatorCandidates(page, step);
              resolvedLocator = candidate.filter({ visible: true }).first();
              await resolvedLocator.waitFor({ state: "visible", timeout: waitTimeout });
            } else if (step.selector) {
              await scope.locator(step.selector).first().waitFor({
                state: "visible",
                timeout: waitTimeout,
              });
            } else if (step.text) {
              await scope.getByText(step.text, { exact: false }).first().waitFor({
                state: "visible",
                timeout: waitTimeout,
              });
            }
            await page.waitForTimeout(Number(step.pause ?? 300));
            break;
          }

          case "upload": {
            // The target is the visible control people click (button, drop zone or a visible
            // file input). Clicking it opens the native file chooser, which is answered with
            // the story's file, so the recording shows the real interaction.
            resolvedLocator = await resolveLocator(page, step);
            const file = path.resolve(configPath ? path.dirname(configPath) : process.cwd(), String(step.file));
            if (!existsSync(file)) {
              throw commandError("UPLOAD_FILE_MISSING", `Upload file not found: ${file}`, {
                hint: "Paths in upload steps are relative to the story file. Use demo data, since the file is read into the page.",
              });
            }
            const timeout = Number(step.timeout ?? 20000);
            const chooser = page.waitForEvent("filechooser", { timeout });
            chooser.catch(() => {});
            const point = await moveAndClick(page, resolvedLocator, 0, timeout, { position: step.position });
            let fileChooser;
            try {
              fileChooser = await chooser;
            } catch {
              throw commandError("UPLOAD_NO_CHOOSER", "Clicking the upload target did not open a file chooser.", {
                hint: "Point the step at the button, label or drop zone that opens the file dialog.",
              });
            }
            await fileChooser.setFiles(file);
            pushEvent("upload", point, { label: path.basename(file) });
            await page.waitForTimeout(Number(step.pause ?? 900));
            break;
          }

          case "screenshot": {
            const file = path.join(outDir, step.file || `shot-${Date.now()}.png`);
            if (confineScreenshots && !file.startsWith(outDir + path.sep)) throw new Error("A take screenshot must be inside the output directory.");
            await mkdir(path.dirname(file), { recursive: true });
            await page.screenshot({ path: file });
            screenshots.push({ kind: "screenshot", path: file });
            reporter.log(`Screenshot: ${file}`);
            break;
          }

          default:
            throw new Error(`Unknown step action: ${step.action}`);
        }
      } catch (error) {
        const navigationError = ["PAGE_UNREACHABLE", "PAGE_HTTP_ERROR", "UPLOAD_FILE_MISSING", "UPLOAD_NO_CHOOSER"].includes(error.code);
        const targetError = error.code === "TARGET_AMBIGUOUS";
        const code = navigationError || targetError
          ? error.code
          : error.code === "TARGET_NOT_FOUND"
            ? "TARGET_NOT_FOUND"
            : error.name === "TimeoutError"
              ? "STEP_TIMEOUT"
              : "STEP_FAILED";
        const baseMessage = navigationError || targetError
          ? error.message
          : `Could not complete step ${index + 1} (${step.action}).`;
        const baseHint = navigationError
          ? error.hint
          : "Re-run plan with the same login state, check this step's target or wait condition, then retry record.";
        const diag = await collectStepFailureDiagnostics({
          page,
          step,
          index,
          viewport,
          outDir,
          resolvedLocator,
          code,
          baseHint,
        });
        throw commandError(code, diag.messageSuffix ? `${baseMessage}\n${diag.messageSuffix}` : baseMessage, {
          step: { index, action: step.action, path: `/steps/${index}` },
          ...(navigationError && error.status ? { status: error.status } : {}),
          diagnostics: diag.diagnostics,
          hint: diag.hint,
        });
      }
    }

    await page.waitForTimeout(Number(config.tail ?? 1200));
    timelineDuration = (Date.now() - startedAt) / 1000;

    const video = page.video();
    await page.close();
    await context.close();

    if (!preview) {
      if (!video) throw new Error("Playwright did not produce a video");
      await copyFile(await video.path(), recordingPath);
    }
  } finally {
    try {
      await browser.close();
    } finally {
      if (rawDir) await rm(rawDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  if (preview) {
    reporter.log(`Preview completed ${steps.length} step(s).`);
    return {
      summary: { duration: timelineDuration, stepCount: steps.length, artifacts: screenshots },
      record: null,
      recordPath: null,
    };
  }

  const recordPath = path.join(outDir, "record.json");
  const record = {
    config,
    url,
    viewport,
    scale,
    video: path.basename(recordingPath),
    videoOffset,
    duration: timelineDuration,
    events,
    recordedAt: new Date().toISOString(),
  };
  await writeFile(recordPath, JSON.stringify(record, null, 2), "utf8");

  reporter.log(`\nRecorded ${events.length} interaction(s).`);
  reporter.log(`Video:   ${recordingPath}`);
  reporter.log(`Record:  ${recordPath}`);
  const renderConfig = path.relative(process.cwd(), recordPath).split(path.sep).join("/");
  const renderHint = /["\x60$!%\\\r\n]/.test(renderConfig)
    ? "Pass the Record path above as --config to tabretake render."
    : `tabretake render --config "${renderConfig}"`;
  reporter.log(`\nNext: ${renderHint}\n`);

  return {
    summary: {
      duration: timelineDuration,
      eventCount: events.length,
      artifacts: [
        { kind: "video", path: recordingPath },
        { kind: "timeline", path: recordPath },
        ...screenshots,
      ],
    },
    record,
    recordPath,
  };
}

export async function record(argv, command = "record") {
  const { values } = parseCommand(command, argv);
  requireInteractiveLogin(values);
  const reporter = createReporter(command, values.json);
  const result = await executeRecord(values, { command, reporter });
  await reporter.success(result.summary);
  return result.record;
}
