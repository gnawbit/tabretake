import { mkdir } from "node:fs/promises";
import { prepareUploads } from "./lib/uploads.mjs";
import path from "node:path";
import { parseCommand, parseCursor, parseScale, parseViewport } from "./lib/options.mjs";
import { isInsideDir, preflightOutputConflicts, resolveScreenshotPath } from "./lib/output-paths.mjs";
import { preflightPublishLock } from "./lib/publish-lock.mjs";
import {
  assertNoOutputConflicts,
  assertNonEmptyFile,
  buildSaveFailureError,
  createFsOps,
  createRecordStage,
  existingNonEmptyFiles,
  publishRecordStage,
  stageRecordJsonFile,
  stageVideoFile,
} from "./lib/record-save.mjs";
import {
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
  runWithStrictGuard,
  selectOption,
} from "./lib/browser.mjs";
import { assertConfig, readConfig } from "./lib/config.mjs";
import { collectStepFailureDiagnostics } from "./lib/diagnostics.mjs";
import { commandError, createReporter, requireInteractiveLogin } from "./lib/report.mjs";
import { renderRecordCommand } from "./lib/replay-command.mjs";
import { navigate } from "./lib/navigation.mjs";
import { assertStoryComplete, stepReference } from "./lib/story-preflight.mjs";
import { expandStorySteps, parseStoryOverrides } from "./lib/story-variables.mjs";
import { resolveTheme } from "./lib/themes.mjs";
import { buildWaitTargetLocator, createResultChangePlan } from "./lib/result-change.mjs";
import { recordTail, resultStep, uniqueWaitBounds, watchStatus } from "./lib/result-focus.mjs";

function visibleBounds(box, viewport) {
  if (!box) return;
  const x = Math.max(0, box.x), y = Math.max(0, box.y);
  const width = Math.min(viewport.width, box.x + box.width) - x;
  const height = Math.min(viewport.height, box.y + box.height) - y;
  if (width > 0 && height > 0) return { x, y, width, height };
}

function createStepBudget(step) {
  const timeout = Number(step.timeout ?? 20000);
  const deadline = Date.now() + timeout;
  return () => {
    const ms = deadline - Date.now();
    if (ms <= 0) throw Object.assign(new Error(`Timed out waiting for ${step.action} step.`), { name: "TimeoutError" });
    return ms;
  };
}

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

export async function executeRecord(values, { command = "record", reporter = createReporter(command, Boolean(values?.json)), confineScreenshots = false, fsOps } = {}) {
  const preview = command === "preview";
  const transactional = !preview && !confineScreenshots;
  const fs = createFsOps(fsOps);
  let screenshots = [];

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
  const cursor = parseCursor(values.cursor, config.cursor ?? "arrow");
  assertConfig({ ...config, url, viewport, scale, ...(cursor !== "arrow" ? { cursor } : {}) }, { kind: "story" });
  const { steps, errors: variableErrors } = expandStorySteps(config, parseStoryOverrides(values.var));
  if (variableErrors.length > 0) {
    const summary = variableErrors.map((issue) => `${issue.path} ${issue.message}`).join("; ");
    throw commandError("INVALID_STORY_VARIABLE", `Could not apply story variable overrides: ${summary}`, {
      issues: variableErrors.map((issue) => ({ code: "INVALID_STORY_VARIABLE", ...issue })),
      hint: variableErrors[0]?.hint || "Check the variable name and the value required by the reported story field.",
    });
  }
  if (steps.length === 0) throw new Error("Config has no steps");
  assertStoryComplete({ ...config, steps }, configPath);
  const uploads = await prepareUploads(steps, configPath, values["allow-upload"]);

  const theme = resolveTheme(config.brand, values.preset);

  const outDir = path.resolve(values.out || config.out || "demo");
  const extraInputs = [
    ...[...uploads.values()].map((file) => ({ path: file, label: "upload input" })),
    ...(!values.login && values["storage-state"]
      ? [{ path: path.resolve(values["storage-state"]), label: "storage-state input" }]
      : []),
  ];
  const extraOutputs = values.login
    ? [{ path: path.resolve(values["save-state"] || "auth.json"), label: "login state file" }]
    : [];
  if (!preview) {
    await assertNoOutputConflicts({ configPath, outDir, steps, inputs: extraInputs, extraOutputs, confineScreenshots, fs });
    if (transactional) {
      await preflightPublishLock(outDir, { fs });
    }
  } else {
    await preflightOutputConflicts({
      outDir,
      inputs: [
        ...(configPath ? [{ path: configPath, label: "the input story config" }] : []),
        ...extraInputs,
      ],
      extraOutputs,
      steps,
      writesRecord: false,
      writesRender: false,
      confineScreenshots: false,
      fs,
    });
  }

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
  let stage = null;
  let rawDir = null;
  let rawVideoPath = null;
  let recordingReady = false;
  let stepsCompleted = false;
  let events = [];
  const checkpoints = [];
  let videoOffset = 0;
  let timelineDuration = 0;

  try {
    if (!preview) {
      if (transactional) {
        stage = await createRecordStage(outDir, fs);
        rawDir = await fs.mkdtemp(path.join(stage.dir, ".raw-"));
      } else {
        await fs.mkdir(outDir, { recursive: true });
        rawDir = await fs.mkdtemp(path.join(outDir, ".tabretake-record-"));
      }
    }
    const { context, page } = await openRecordedPage(browser, {
      viewport,
      scale,
      videoDir: rawDir,
      storageState,
    });
    const videoStartedAt = Date.now();

    await installCursor(page, { accent: theme.accent, mode: cursor });

    events = [];

    await navigate(page, url);
    await page.waitForLoadState("networkidle", { timeout: 5000 }).catch(() => {});
    await page.waitForTimeout(Number(config.initialWait ?? 700));

    const startedAt = Date.now();
    videoOffset = Math.max(0, (startedAt - videoStartedAt) / 1000);
    const tail = Number(config.tail ?? 1200);
    const result = !preview && resultStep(steps, tail, Number(values["zoom-duration"] ?? config.zoomDuration ?? 0.35));
    let readResult;
    let actionsExecuted = false;
    const executedSteps = [];
    const changePlan = createResultChangePlan(page, steps);

    try {
    for (const [index, step] of steps.entries()) {
      const hadPriorActions = actionsExecuted;
      let stepActionExecuted = false;
      const markStepExecuted = () => {
        actionsExecuted = true;
        stepActionExecuted = true;
        if (executedSteps.at(-1)?.index !== index) {
          executedSteps.push({ index, action: step.action, ...(step.id ? { stepId: step.id } : {}) });
        }
      };
      if (preview) reporter.log(`Step ${index + 1}/${steps.length}: ${step.action}`);
      await changePlan.prepareBeforeStep(index, startedAt);
      if (step === result && step.action !== "waitFor" && !step.frame) {
        readResult = await watchStatus(page).catch(() => undefined);
      }
      const t = Date.now() - startedAt;
      let resolvedLocator = null;
      const checkpoint = (extra = {}) => {
        if (step.id || extra.changed) {
          checkpoints.push({
            ...(step.id ? { stepId: step.id } : { stepIndex: index }),
            action: step.action,
            t: extra.t ?? (Date.now() - startedAt),
            ...(extra.sinceT !== undefined ? { sinceT: extra.sinceT } : {}),
            ...(extra.changed ? { changed: true } : {}),
          });
        }
      };
      const pushEvent = (action, point, extra = {}, timeEnd = Date.now() - startedAt) => {
        if (stepActionExecuted && executedSteps.at(-1)?.index !== index) {
          executedSteps.push({ index, action: step.action, ...(step.id ? { stepId: step.id } : {}) });
        }
        events.push({
          ...(step.id && { stepId: step.id }),
          t,
          tEnd: timeEnd,
          zoom: step.zoom !== false,
          action,
          x: point.x,
          y: point.y,
          focusBounds: visibleBounds(point.bounds, viewport),
          caption: step.caption || "",
          captionDuration: step.captionDuration,
          ...extra,
        });
      };

      try {
        switch (step.action) {
          case "wait": {
            await page.waitForTimeout(Number(step.ms ?? 500));
            checkpoint();
            break;
          }

          case "goto": {
            await navigate(page, step.url || url);
            markStepExecuted();
            await page.waitForLoadState("networkidle", { timeout: 15000 }).catch(() => {});
            checkpoint();
            await page.waitForTimeout(Number(step.pause ?? 500));
            break;
          }

          case "click": {
            const remaining = createStepBudget(step);
            resolvedLocator = await resolveLocator(page, step, { timeout: remaining() });
            const point = await moveAndClick(page, resolvedLocator, 0, remaining(), { position: step.position });
            markStepExecuted();
            pushEvent("click", point, { label: step.text || step.name || step.selector || "" });
            await page.waitForTimeout(Number(step.pause ?? 700));
            break;
          }

          case "dblclick": {
            const remaining = createStepBudget(step);
            resolvedLocator = await resolveLocator(page, step, { timeout: remaining() });
            const point = await moveAndDblClick(page, resolvedLocator, 0, remaining(), step.position);
            markStepExecuted();
            pushEvent("dblclick", point, { label: step.text || step.name || step.selector || "" });
            await page.waitForTimeout(Number(step.pause ?? 700));
            break;
          }

          case "type": {
            const remaining = createStepBudget(step);
            resolvedLocator = await resolveLocator(page, step, { timeout: remaining() });
            const value = String(step.value ?? step.text ?? "");
            const point = await clickAndType(page, resolvedLocator, value, 0, remaining());
            markStepExecuted();
            pushEvent("type", point, { label: value });
            await page.waitForTimeout(Number(step.pause ?? 400));
            break;
          }

          case "select": {
            const remaining = createStepBudget(step);
            resolvedLocator = await resolveLocator(page, step, { timeout: remaining() });
            const value = String(step.value ?? step.text ?? "");
            const point = await selectOption(page, resolvedLocator, value, 0, remaining());
            markStepExecuted();
            pushEvent("select", point, { label: value });
            await page.waitForTimeout(Number(step.pause ?? 500));
            break;
          }

          case "hover": {
            const remaining = createStepBudget(step);
            resolvedLocator = await resolveLocator(page, step, { timeout: remaining() });
            const point = await hover(page, resolvedLocator, 0, remaining());
            markStepExecuted();
            pushEvent("hover", point, { label: step.text || step.selector || "" });
            await page.waitForTimeout(Number(step.pause ?? 500));
            break;
          }

          case "focus": {
            const remaining = createStepBudget(step);
            resolvedLocator = await resolveLocator(page, step, { timeout: remaining() });
            // A focus shot only needs visible geometry. Animated targets can
            // keep moving indefinitely without ever becoming click-stable.
            await resolvedLocator.evaluate(el => el.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "instant" }),
              undefined, { timeout: remaining() });
            const box = await resolvedLocator.boundingBox({ timeout: remaining() });
            if (!box || box.width <= 0 || box.height <= 0) {
              throw commandError("TARGET_NOT_FOUND", "The focus target has no visible area.", { safeMessage: true });
            }
            const focusBounds = visibleBounds(box, viewport);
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
            const remaining = createStepBudget(step);
            resolvedLocator = await resolveLocator(page, step, { timeout: remaining() });
            const point = await dragBy(
              page,
              resolvedLocator,
              Number(step.dx || 0),
              Number(step.dy || 0),
              Number(step.steps || 24),
              0,
              remaining(),
              { from: step.from, waypoints: step.waypoints },
            );
            markStepExecuted();
            pushEvent("drag", point, { label: step.selector || "" });
            await page.waitForTimeout(Number(step.pause ?? 600));
            break;
          }

          case "scroll": {
            const y = Number(step.y || 600);
            await page.evaluate((dy) => {
              window.scrollBy({ top: dy, behavior: "smooth" });
            }, y);
            markStepExecuted();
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
            try {
              await page.keyboard.press(key);
            } catch (error) {
              if (error && typeof error === "object") error.actionMayHaveExecuted = true;
              throw error;
            }
            markStepExecuted();
            if (!preview && changesFocus) point = await measure();
            pushEvent("press", point || { x: viewport.width / 2, y: viewport.height / 2 });
            await page.waitForTimeout(Number(step.pause ?? 500));
            break;
          }

          case "waitFor": {
            const waitTimeout = Number(step.timeout ?? 20000);
            if (step.changed) {
              const { target, sinceT, observedAt } = await changePlan.waitForChangedResult(index, waitTimeout, startedAt);
              if (target) {
                resolvedLocator = target;
                if (step === result && events.length) readResult = () => uniqueWaitBounds(target);
              }
              checkpoint({ t: observedAt, sinceT, changed: true });
            } else if (step.url) {
              await page.waitForURL(step.url, { timeout: waitTimeout });
              checkpoint();
            } else {
              const target = buildWaitTargetLocator(page, step);
              const condition = step.id ? target : target.first();
              if (step.matchText || step.id) resolvedLocator = condition;
              await runWithStrictGuard(
                () => condition.waitFor({ state: "visible", timeout: waitTimeout }),
                "Multiple visible results match this waitFor step. Use a unique selector or more specific exact text.",
              );
              if (step === result && events.length) readResult = () => uniqueWaitBounds(target);
              checkpoint();
            }
            await page.waitForTimeout(Number(step.pause ?? 300));
            break;
          }

          case "upload": {
            // The target is the visible control people click (button, drop zone or a visible
            // file input). Clicking it opens the native file chooser, which is answered with
            // the story's file, so the recording shows the real interaction.
            const remaining = createStepBudget(step);
            resolvedLocator = await resolveLocator(page, step, { timeout: remaining() });
            const file = uploads.get(step.file);
            const chooser = page.waitForEvent("filechooser", { timeout: remaining() });
            chooser.catch(() => {});
            const point = await moveAndClick(page, resolvedLocator, 0, remaining(), { position: step.position });
            markStepExecuted();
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
            const fallbackName = `shot-${index + 1}-${Date.now()}.png`;
            if (transactional) {
              const { staged } = await stage.prepareScreenshot(step.file || fallbackName);
              await page.screenshot({ path: staged });
            } else {
              const file = resolveScreenshotPath(outDir, step.file || fallbackName);
              if (confineScreenshots && !isInsideDir(outDir, file)) throw new Error("A take screenshot must be inside the output directory.");
              await mkdir(path.dirname(file), { recursive: true });
              await page.screenshot({ path: file });
              screenshots.push({ kind: "screenshot", path: file });
              reporter.log(`Screenshot: ${file}`);
            }
            checkpoint();
            break;
          }

          default:
            throw new Error(`Unknown step action: ${step.action}`);
        }
      } catch (error) {
        const navigationError = ["PAGE_UNREACHABLE", "PAGE_HTTP_ERROR"].includes(error.code);
        const preserveError = navigationError || error.code === "UPLOAD_NO_CHOOSER";
        const targetError = error.code === "TARGET_AMBIGUOUS";
        const code = preserveError || targetError
          ? error.code
          : error.code === "TARGET_NOT_FOUND"
            ? "TARGET_NOT_FOUND"
            : error.code === "STEP_FAILED" && error.safeMessage
              ? "STEP_FAILED"
              : error.name === "TimeoutError"
                ? "STEP_TIMEOUT"
                : "STEP_FAILED";
        const baseMessage = preserveError || targetError || error.safeMessage
          ? error.message
          : `Could not complete step ${index + 1} (${step.action}).`;
        const baseHint = preserveError
          ? error.hint
          : "Re-run plan with the same login state, check this step's target or wait condition, then retry record.";
        const priorActionsExecuted = hadPriorActions;
        const currentActionExecuted = Boolean(error.actionExecuted || stepActionExecuted);
        if (currentActionExecuted && executedSteps.at(-1)?.index !== index) {
          executedSteps.push({ index, action: step.action, ...(step.id ? { stepId: step.id } : {}) });
        }
        const currentMayHaveExecuted = Boolean(!currentActionExecuted && (error.actionMayHaveExecuted || error.clickAttempted));
        const anyExecuted = priorActionsExecuted || currentActionExecuted;
        const executionState = anyExecuted
          ? "executed"
          : currentMayHaveExecuted
            ? "may_have_executed"
            : "none";
        const recovery = anyExecuted
          ? { actionsExecuted: true, ...(currentMayHaveExecuted ? { actionsMayHaveExecuted: true } : {}) }
          : currentMayHaveExecuted
            ? { actionsMayHaveExecuted: true }
            : undefined;
        // A pending navigation can block even locator.count() after a click
        // times out. Close this failed take's page to cancel outstanding reads.
        const stopDiagnostics = setTimeout(() => page.close().catch(() => {}), 4000);
        let diag;
        try {
          diag = await collectStepFailureDiagnostics({
            page,
            step,
            rawStep: config.steps?.[index] ?? null,
            index,
            viewport,
            outDir,
            resolvedLocator,
            code,
            baseHint,
            executionState,
            priorActionsExecuted,
            currentActionExecuted,
            currentMayHaveExecuted,
            executedSteps: [...executedSteps],
            unchangedPreExisting: Boolean(error.unchangedPreExisting),
          });
        } finally {
          clearTimeout(stopDiagnostics);
        }
        throw commandError(code, diag.messageSuffix ? `${baseMessage}\n${diag.messageSuffix}` : baseMessage, {
          step: stepReference(step, index),
          ...(navigationError && error.status ? { status: error.status } : {}),
          diagnostics: diag.diagnostics,
          ...(recovery ? { recovery } : {}),
          hint: diag.hint,
        });
      }
    }
    } finally {
      await changePlan.disposeAll();
    }

    stepsCompleted = true;
    try {
      const focus = await recordTail(page, tail, startedAt, viewport, readResult);
      if (focus) events.push(focus);
      timelineDuration = (Date.now() - startedAt) / 1000;

      const video = page.video();
      await page.close();
      await context.close();

      if (!preview) {
        if (!video) throw new Error("Playwright did not produce a video");
        rawVideoPath = await video.path();
        recordingReady = true;
      }
    } catch (error) {
      if (preview) throw error;
      const validRaw = rawVideoPath ? (await existingNonEmptyFiles([rawVideoPath], fs))[0] : undefined;
      const shotCandidates = transactional
        ? stage.getScreenshots().map((shot) => shot.staged)
        : screenshots.map((shot) => shot.path);
      const validShots = await existingNonEmptyFiles(shotCandidates, fs);
      throw buildSaveFailureError(error, {
        stageDir: transactional ? stage?.dir : (confineScreenshots ? outDir : undefined),
        rawVideoPath: validRaw,
        screenshots: validShots,
      });
    }
  } finally {
    try {
      await browser.close();
    } finally {
      if (!recordingReady && !stepsCompleted) {
        if (stage) await stage.cleanup();
        else if (rawDir) await fs.rm(rawDir, { recursive: true, force: true }).catch(() => {});
      }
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
    ...(cursor !== "arrow" ? { cursor } : {}),
    video: path.basename(recordingPath),
    videoOffset,
    duration: timelineDuration,
    events,
    ...(checkpoints.length && { checkpoints }),
    recordedAt: new Date().toISOString(),
  };

  if (transactional) {
    try {
      await stageVideoFile(rawVideoPath, stage.recordingPath, fs);
    } catch (error) {
      const validRaw = (await existingNonEmptyFiles([rawVideoPath], fs))[0];
      const validShots = await existingNonEmptyFiles(stage.getScreenshots().map((shot) => shot.staged), fs);
      throw buildSaveFailureError(error, { stageDir: stage.dir, rawVideoPath: validRaw, screenshots: validShots });
    }
    await fs.rm(rawDir, { recursive: true, force: true }).catch(() => {});
    try {
      await stageRecordJsonFile(record, stage.recordPath, fs);
    } catch (error) {
      const validVideo = (await existingNonEmptyFiles([stage.recordingPath], fs))[0];
      const validShots = await existingNonEmptyFiles(stage.getScreenshots().map((shot) => shot.staged), fs);
      throw buildSaveFailureError(error, { stageDir: stage.dir, videoPath: validVideo, screenshots: validShots });
    }
    const published = await publishRecordStage({ stage, outDir, configPath, fs });
    screenshots = published.screenshots;
    for (const shot of screenshots) reporter.log(`Screenshot: ${shot.path}`);
  } else {
    try {
      for (const shot of screenshots) {
        await assertNonEmptyFile(shot.path, `Screenshot ${path.basename(shot.path)}`, fs);
      }
      await stageVideoFile(rawVideoPath, recordingPath, fs);
    } catch (error) {
      const validRaw = (await existingNonEmptyFiles([rawVideoPath], fs))[0];
      const validShots = await existingNonEmptyFiles(screenshots.map((shot) => shot.path), fs);
      throw buildSaveFailureError(error, { stageDir: outDir, rawVideoPath: validRaw, screenshots: validShots });
    }
    await fs.rm(rawDir, { recursive: true, force: true }).catch(() => {});
    try {
      await stageRecordJsonFile(record, recordPath, fs);
    } catch (error) {
      const validVideo = (await existingNonEmptyFiles([recordingPath], fs))[0];
      const validShots = await existingNonEmptyFiles(screenshots.map((shot) => shot.path), fs);
      throw buildSaveFailureError(error, { stageDir: outDir, videoPath: validVideo, screenshots: validShots });
    }
  }

  reporter.log(`\nRecorded ${events.length} interaction(s).`);
  reporter.log(`Video:   ${recordingPath}`);
  reporter.log(`Record:  ${recordPath}`);
  reporter.log(`\n${renderRecordCommand(recordPath, { next: true }).hint}\n`);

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
