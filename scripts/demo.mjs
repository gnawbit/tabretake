import path from "node:path";
import { parseCommand } from "./lib/options.mjs";
import { fileURLToPath } from "node:url";
import { record } from "./record.mjs";
import { checkRenderDependencies, executeRender } from "./render.mjs";
import { startServer } from "./serve.mjs";

export async function demo(argv) {
  const { values } = parseCommand("demo", argv);

  const stories = new Map([
    ["onboarding", "../examples/story.json"],
    ["readme", "../examples/stories/readme.json"],
    ["release", "../examples/stories/release.json"],
  ]);
  if (!stories.has(values.story)) {
    throw new Error("Unknown demo story. Choose readme, onboarding or release.");
  }

  await checkRenderDependencies();
  const server = await startServer({
    port: Number(values.port),
  });

  try {
    console.log(`Demo site: ${server.url}\n`);
    await record([
      "--config",
      fileURLToPath(new URL(stories.get(values.story), import.meta.url)),
      "--url",
      server.url,
      "--out",
      values.out,
      ...(values.browser ? ["--browser", values.browser] : []),
    ]);
    await executeRender({
      config: path.join(values.out, "record.json"),
      vertical: true,
      preset: values.preset,
    }, { dependenciesChecked: true });
  } finally {
    await server.close();
  }
}
