export function runTestBatches(files, platform, run) {
  if (!files.length) throw new Error("No test files found");
  const demo = "tests/demo.test.mjs";
  if (platform !== "darwin" || !files.includes(demo)) return run(files);

  // Each installed demo encodes two 1080p videos while other suites also run FFmpeg.
  const demoStatus = run([demo]);
  const rest = files.filter((file) => file !== demo);
  const restStatus = rest.length ? run(rest) : 0;
  return demoStatus || restStatus;
}
