import { parseCommand } from "./lib/options.mjs";
import { fileURLToPath } from "node:url";
import { runPipeline } from "./run.mjs";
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

  const server = await startServer({
    port: Number(values.port),
  });

  try {
    console.log(`Demo site: ${server.url}\n`);
    await runPipeline({ ...values, config: fileURLToPath(new URL(stories.get(values.story), import.meta.url)),
      url: server.url, vertical: true });
  } finally {
    await server.close();
  }
}
