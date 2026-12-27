import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";
import { readdir, rmdir } from "node:fs/promises";
import { preflightOutputConflicts } from "./lib/output-paths.mjs";
import { preflightPublishLock } from "./lib/publish-lock.mjs";
import { assertNonEmptyFile, assertValidRecordJson } from "./lib/record-save.mjs";
import { captureReplayCommand } from "./lib/replay-command.mjs";
import { assertStoryComplete } from "./lib/story-preflight.mjs";
import { expandStorySteps, parseStoryOverrides } from "./lib/story-variables.mjs";
import { beginTake } from "./lib/take.mjs";
import { parseCommand, parseCursor, parseScale, parseViewport } from "./lib/options.mjs";
import { assertConfig, inspectConfig, readConfig } from "./lib/config.mjs";
import { commandError, createReporter, requireInteractiveLogin } from "./lib/report.mjs";
import { resolveTheme } from "./lib/themes.mjs";
import { prepareUploads } from "./lib/uploads.mjs";
import { executeRecord } from "./record.mjs";
import { checkRenderDependencies, executeRender } from "./render.mjs";

function sanitizeBusyHint(hint) {
  if (!hint) return "";
  return String(hint)
    .replace(/\s+before retrying\b/gi, "")
    .replace(/\s+and retry\b/gi, "")
    .replace(/\s+\./g, ".")
    .replace(/\.{2,}/g, ".")
    .trim();
}

function formatRenderOnlyHint(renderRecoveryHint) {
  return renderRecoveryHint
    .replace(/^Retry:/, "Render only:")
    .replace(/^Retry with\b/, "Render only with");
}

async function hasCompleteRecordedTimeline(recordPath) {
  try {
    const parsed = await assertValidRecordJson(recordPath);
    const videoPath = path.isAbsolute(parsed.video)
      ? parsed.video
      : path.resolve(path.dirname(recordPath), parsed.video);
    await assertNonEmptyFile(videoPath, "Recorded video");
    return { recordPath, videoPath };
  } catch {
    return null;
  }
}

async function canRenderIntoDir(targetDir, recordPath, videoPath, values) {
  try {
    await preflightOutputConflicts({
      outDir: targetDir,
      inputs: [
        { path: recordPath, label: "the config input" },
        { path: videoPath, label: "the source video input" },
      ],
      writesRecord: false,
      writesRender: true,
      vertical: Boolean(values.vertical),
      noGif: Boolean(values["no-gif"]),
      readme: Boolean(values.readme && !values["no-gif"]),
    });
    return true;
  } catch {
    return false;
  }
}

function pickFreshRecoveryDir(baseDir) {
  for (let i = 0; i < 16; i += 1) {
    const candidate = path.join(baseDir, `recovery-${randomUUID().slice(0, 8)}`);
    if (!existsSync(candidate)) return candidate;
  }
  return path.join(baseDir, `recovery-${randomUUID()}`);
}

export async function runPipeline(values, { reporter = createReporter("run", Boolean(values?.json)) } = {}) {
  if (!values.config) {
    throw new Error("Provide --config demo.json");
  }
  const configPath = path.resolve(values.config);
  const raw = await readConfig(configPath);
  const inspected = inspectConfig(raw);
  if (!inspected.ok) {
    assertConfig(raw);
  }
  if (values.var?.length && inspected.kind !== "story") {
    throw commandError("INVALID_STORY_VARIABLE", "Use --var with a browser story config.");
  }
  if (values.cursor !== undefined && inspected.kind !== "story") {
    throw commandError("INVALID_CONFIG", "Use --cursor with a browser story config.", {
      hint: "Pointer style is captured during browser recording; re-run record or run against the story file to change --cursor.",
    });
  }

  if (inspected.kind !== "story") {
    const rendered = await executeRender(values, { reporter });
    return { ...rendered.summary, outputPath: rendered.outputPath };
  }
  const url = values.url || raw.url;
  if (!url) throw new Error("Missing url in config or --url");
  const viewport = parseViewport(values.viewport, raw.viewport || {
    width: 1440,
    height: 810,
  });
  const scale = parseScale(values.scale, raw.scale ?? 1);
  const cursor = parseCursor(values.cursor, raw.cursor ?? "arrow");
  assertConfig({ ...raw, url, viewport, scale, ...(cursor !== "arrow" ? { cursor } : {}) }, { kind: "story" });
  const { steps: expandedSteps, errors: variableErrors } = expandStorySteps(raw, parseStoryOverrides(values.var));
  if (variableErrors.length > 0) {
    const summary = variableErrors.map((issue) => `${issue.path} ${issue.message}`).join("; ");
    throw commandError("INVALID_STORY_VARIABLE", `Could not apply story variable overrides: ${summary}`, {
      issues: variableErrors.map((issue) => ({ code: "INVALID_STORY_VARIABLE", ...issue })),
      hint: variableErrors[0]?.hint || "Check the variable name and the value required by the reported story field.",
    });
  }
  if (expandedSteps.length === 0) throw new Error("Config has no steps");
  assertStoryComplete({ ...raw, steps: expandedSteps }, configPath);
  const uploads = await prepareUploads(expandedSteps, configPath, values["allow-upload"]);
  resolveTheme(raw.brand, values.preset);
  const out = path.resolve(values.out || raw.out || "demo");
  const uploadInputs = [...uploads.values()].map((file) => ({ path: file, label: "upload input" }));
  const inputs = [
    { path: configPath, label: "the input story config" },
    ...uploadInputs,
    ...(!values.login && values["storage-state"]
      ? [{ path: path.resolve(values["storage-state"]), label: "storage-state input" }]
      : []),
  ];
  const extraOutputs = values.login
    ? [{ path: path.resolve(values["save-state"] || "auth.json"), label: "login state file" }]
    : [];
  await preflightOutputConflicts({
    outDir: out,
    inputs,
    extraOutputs,
    steps: expandedSteps,
    writesRecord: true,
    writesRender: true,
    vertical: Boolean(values.vertical),
    noGif: Boolean(values["no-gif"]),
    readme: Boolean(values.readme && !values["no-gif"]),
    confineScreenshots: true,
  });
  try {
    await checkRenderDependencies();
  } catch (error) {
    error.stage = "render";
    throw error;
  }
  await preflightPublishLock(out);
  const takeDir = await beginTake(out);
  let recordPath;
  try {
    const recordLogs = [];
    const recorded = await executeRecord({ ...values, out: takeDir }, {
      reporter: { ...reporter, log: line => recordLogs.push(line) }, confineScreenshots: true,
    });
    recordPath = recorded.recordPath;
    const rendered = await executeRender({ ...values, config: recordPath, out }, {
      reporter, dependenciesChecked: true, takeDir, recordedArtifacts: recorded.summary.artifacts,
    });
    const relative = dir => (path.relative(process.cwd(), dir) || ".").split(path.sep).join("/");
    for (const line of recordLogs) reporter.log(line.replaceAll(takeDir, out).replaceAll(relative(takeDir) + "/", relative(out) + "/"));
    return { ...rendered.summary, eventCount: recorded.summary.eventCount, outputPath: rendered.outputPath };
  } catch (error) {
    if (recordPath) {
      error.stage ||= "render";
      error.code ||= "COMMAND_FAILED";
      if (!error.recovery) {
        const timeline = await hasCompleteRecordedTimeline(recordPath);
        if (error.code === "OUTPUT_BUSY") {
          const cleanedHint = sanitizeBusyHint(error.hint);
          if (timeline) {
            const needsFreshDir = !(await canRenderIntoDir(takeDir, timeline.recordPath, timeline.videoPath, values));
            const recoveryOutDir = needsFreshDir ? pickFreshRecoveryDir(takeDir) : takeDir;
            const { command, args, hint } = captureReplayCommand(values, {
              recordPath,
              ...(needsFreshDir ? { outDir: recoveryOutDir } : {}),
            });
            error.recovery = {
              actionsExecuted: true,
              command,
              args,
              outputDir: recoveryOutDir,
              targetOutputDir: out,
              stageDir: takeDir,
              recordPath: timeline.recordPath,
              videoPath: timeline.videoPath,
            };
            error.hint = [
              cleanedHint,
              `Browser actions already ran; do not replay browser actions. Recording saved separately in ${takeDir}; running the render-only command below writes isolated outputs into ${recoveryOutDir} and leaves ${out} unchanged (pass --out once the lock clears to write into another directory).`,
              formatRenderOnlyHint(hint),
            ].filter(Boolean).join("\n");
          } else {
            error.recovery = { actionsExecuted: true, targetOutputDir: out, stageDir: takeDir };
            error.hint = [
              cleanedHint,
              `Browser actions already ran; do not replay browser actions. The recorded timeline or video in ${takeDir} is incomplete. Inspect ${takeDir} and check or reset app state before running this story again.`,
            ].filter(Boolean).join("\n");
          }
        } else if (timeline) {
          const needsFreshDir = !(await canRenderIntoDir(takeDir, timeline.recordPath, timeline.videoPath, values));
          const recoveryOutDir = needsFreshDir ? pickFreshRecoveryDir(takeDir) : takeDir;
          const { command, args, hint } = captureReplayCommand(values, {
            recordPath,
            ...(needsFreshDir ? { outDir: recoveryOutDir } : {}),
          });
          error.recovery = { command, args, outputDir: recoveryOutDir };
          error.hint = [
            error.hint,
            `Recording saved separately in ${takeDir}. Correct any invalid render settings before retrying; the render command writes recovered outputs to ${recoveryOutDir} and leaves ${out} unchanged (pass --out to target another directory).`,
            hint,
          ].filter(Boolean).join("\n");
        } else {
          error.recovery = { actionsExecuted: true, stageDir: takeDir };
          error.hint = [
            error.hint,
            `Browser actions already ran, and the recorded timeline or video in ${takeDir} is incomplete. Inspect ${takeDir} and check or reset app state before running this story again.`,
          ].filter(Boolean).join("\n");
        }
      } else if (typeof error.recovery === "object") {
        error.recovery.actionsExecuted = true;
        if (!/browser actions already ran/i.test(String(error.hint || ""))) {
          const note = error.published
            ? "Browser actions already ran and the take was published; do not replay the story."
            : "Browser actions already ran; do not replay the story without checking or resetting app state.";
          error.hint = [error.hint, note].filter(Boolean).join("\n");
        }
      }
    } else if (!error?.preserveStage) {
      const entries = await readdir(takeDir).catch(() => null);
      if (entries && !entries.length) await rmdir(takeDir).catch(() => {});
    }
    throw error;
  }
}

export async function run(argv) {
  const { values } = parseCommand("run", argv);
  requireInteractiveLogin(values);
  const reporter = createReporter("run", values.json);
  const result = await runPipeline(values, { reporter });
  const { outputPath, ...summary } = result;
  await reporter.success(summary);
  return outputPath;
}
