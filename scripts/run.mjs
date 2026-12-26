import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";
import { readdir, rmdir } from "node:fs/promises";
import { preflightOutputConflicts } from "./lib/output-paths.mjs";
import { assertNonEmptyFile, assertValidRecordJson } from "./lib/record-save.mjs";
import { captureReplayCommand } from "./lib/replay-command.mjs";
import { assertStoryComplete } from "./lib/story-preflight.mjs";
import { expandStorySteps, parseStoryOverrides } from "./lib/story-variables.mjs";
import { beginTake } from "./lib/take.mjs";
import { parseCommand } from "./lib/options.mjs";
import { assertConfig, inspectConfig, readConfig } from "./lib/config.mjs";
import { commandError, createReporter, requireInteractiveLogin } from "./lib/report.mjs";
import { isUploadPath } from "./lib/uploads.mjs";
import { executeRecord } from "./record.mjs";
import { checkRenderDependencies, executeRender } from "./render.mjs";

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
  const { steps: expandedSteps, errors: variableErrors } = expandStorySteps(raw, parseStoryOverrides(values.var));
  if (variableErrors.length > 0) {
    const summary = variableErrors.map((issue) => `${issue.path} ${issue.message}`).join("; ");
    throw commandError("INVALID_STORY_VARIABLE", `Could not apply story variable overrides: ${summary}`, {
      issues: variableErrors.map((issue) => ({ code: "INVALID_STORY_VARIABLE", ...issue })),
      hint: variableErrors[0]?.hint || "Check the variable name and the value required by the reported story field.",
    });
  }
  assertStoryComplete({ ...raw, steps: expandedSteps }, configPath);
  const out = path.resolve(values.out || raw.out || "demo");
  const uploadInputs = raw.steps
    .filter((step) => step.action === "upload" && typeof step.file === "string" && isUploadPath(step.file))
    .map((step) => ({ path: path.resolve(path.dirname(configPath), step.file), label: "upload input" }));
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
    steps: raw.steps,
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
        if (timeline) {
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
