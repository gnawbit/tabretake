import path from "node:path";
import { assertConfig, readConfig } from "../../scripts/lib/config.mjs";
import { ffmpeg, probeVideoMeta } from "../../scripts/lib/ffmpeg.mjs";

// Only explicit IDs identify cuts. The CLI schema also checks for duplicate IDs.
export function ranges(record, segments, duration) {
  assertConfig(record, { kind: "record" });
  const offset = record.videoOffset ?? 0;
  const points = new Map();
  for (const event of record.events) {
    if (event.stepId) points.set(event.stepId, event.tEnd ?? event.t);
  }
  for (const point of record.checkpoints ?? []) points.set(point.stepId, point.t);

  if (!Array.isArray(segments) || !segments.length) throw new Error("Expected a nonempty list of segments");
  return segments.map(({ stepId, before, after }) => {
    if (!points.has(stepId)) throw new Error(`Missing step ID: ${stepId}`);
    if (![before, after].every(n => Number.isFinite(n) && n >= 0) || before + after < 1 / 30) {
      throw new Error(`Invalid duration for ${stepId}`);
    }
    const anchor = offset + points.get(stepId) / 1000;
    const start = anchor - before;
    const end = anchor + after;
    if (start < offset || end > duration) throw new Error(`Segment outside recording: ${stepId}`);
    return { stepId, start, end };
  });
}

// The caller supplies a fresh directory created for this take.
export async function cut(dir, segments) {
  const record = await readConfig(path.join(dir, "record.json"));
  const input = path.join(dir, "recording.webm");
  const { duration } = await probeVideoMeta(input);
  const clips = ranges(record, segments, duration);
  const trims = clips.map(({ start, end }, i) =>
    `[0:v]fps=30,trim=start=${start.toFixed(6)}:end=${end.toFixed(6)},setpts=PTS-STARTPTS[v${i}]`);
  const inputs = clips.map((_, i) => `[v${i}]`).join("");
  const concat = `${inputs}concat=n=${clips.length}:v=1:a=0,format=yuv420p[out]`;
  await ffmpeg(["-i", input, "-filter_complex", [...trims, concat].join(";"),
    "-map", "[out]", "-an", "-c:v", "libx264", "-crf", "18", path.join(dir, "clip.mp4")]);
  return clips;
}
