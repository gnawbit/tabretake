import path from "node:path";
import { readdir, rmdir } from "node:fs/promises";
import { captureReplayCommand } from "./lib/replay-command.mjs";
import { beginTake, checkReadmeOutputs } from "./lib/take.mjs";
import { parseCommand } from "./lib/options.mjs";
import { assertConfig, inspectConfig, readConfig } from "./lib/config.mjs";
import { commandError, createReporter, requireInteractiveLogin } from "./lib/report.mjs";
import { executeRecord } from "./record.mjs";
import { checkRenderDependencies, executeRender } from "./render.mjs";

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

  if (inspected.kind !== "story") {
    const rendered = await executeRender(values, { reporter });
    return { ...rendered.summary, outputPath: rendered.outputPath };
  }
  const out = path.resolve(values.out || raw.out || "demo");
  if (values.readme) {
    const screenshots = raw.steps.filter(step => step.action === "screenshot" && step.file)
      .map(step => path.join(out, step.file));
    await checkReadmeOutputs(out, values.vertical, [configPath, ...screenshots]);
  }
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
      const { command, args, hint } = captureReplayCommand(values, { recordPath });
      error.recovery = { command, args };
      error.hint = [error.hint, "Recording saved separately. Correct any invalid render settings before retrying.", hint].filter(Boolean).join("\n");
    } else if (!(await readdir(takeDir)).length) {
      await rmdir(takeDir);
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
