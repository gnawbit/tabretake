import path from "node:path";
import { parseCommand } from "./lib/options.mjs";
import { assertConfig, inspectConfig, readConfig } from "./lib/config.mjs";
import { commandError, createReporter, requireInteractiveLogin } from "./lib/report.mjs";
import { executeRecord } from "./record.mjs";
import { checkRenderDependencies, executeRender } from "./render.mjs";

export async function runPipeline(values, { reporter = createReporter("run", Boolean(values?.json)), onRecorded } = {}) {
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

  const artifacts = [];
  let eventCount;
  let renderConfigPath = configPath;

  if (inspected.kind === "story") {
    await checkRenderDependencies();
    const recordRes = await executeRecord(values, { command: "record", reporter });
    artifacts.push(...recordRes.summary.artifacts);
    eventCount = recordRes.summary.eventCount;
    renderConfigPath = recordRes.recordPath;
    onRecorded?.(renderConfigPath);
  }

  const renderValues = {
    ...values,
    config: renderConfigPath,
    out: values.out || (inspected.kind === "story" ? path.dirname(renderConfigPath) : undefined),
  };
  const renderRes = await executeRender(renderValues, { reporter, dependenciesChecked: inspected.kind === "story" });
  artifacts.push(...renderRes.summary.artifacts);

  return {
    duration: renderRes.summary.duration,
    posterAt: renderRes.summary.posterAt,
    ...(eventCount !== undefined ? { eventCount } : {}),
    artifacts,
    outputPath: renderRes.outputPath,
  };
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
