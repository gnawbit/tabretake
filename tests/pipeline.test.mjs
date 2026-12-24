import test from "node:test";
import assert from "node:assert/strict";
import { ranges } from "../examples/video-pipeline/cut.mjs";

const take = {
  video: "recording.webm", videoOffset: 1.5,
  events: [
    { t: 0, tEnd: 150, label: "Save draft" },
    { stepId: "save", t: 900, tEnd: 1000, label: "Confirm" },
  ],
  checkpoints: [{ stepId: "saved", action: "waitFor", t: 3000 }],
};
const save = { stepId: "save", before: 0.5, after: 0.5 };
test("clip ranges use source seconds, ignoring unrelated labels and positions", () => {
  assert.deepEqual(ranges(take, [save, { ...save, stepId: "saved" }], 6), [
    { stepId: "save", start: 2, end: 3 },
    { stepId: "saved", start: 4, end: 5 },
  ]);
});

test("unsafe or missing cuts stop before encoding", () => {
  assert.throws(() => ranges(take, [{ ...save, stepId: "Save draft" }], 6), /Missing step ID/);
  assert.throws(() => ranges(take, [{ ...save, before: 1.1 }], 6), /outside recording/);
  assert.throws(() => ranges(take, [save], 2.9), /outside recording/);
  assert.throws(() => ranges(take, [{ ...save, after: "1" }], 6), /Invalid duration/);
  assert.throws(() => ranges({ ...take, events: [...take.events, take.events[1]] }, [save], 6), /unique/);
});

test("source padding cannot extend a declared timeline or hide invalid step times", () => {
  const record = { ...take, duration: 3 };
  assert.throws(() => ranges({ ...record, duration: 2 }, [save], 6), /checkpoints\/0\/t/);
  assert.throws(() => ranges({ ...record, checkpoints: [], duration: 0.95 }, [save], 6), /events\/1\/tEnd/);
  assert.throws(() => ranges(record, [{ ...save, stepId: "saved" }], 6), /outside recording/);
  assert.throws(() => ranges(record, [save], NaN), /duration/);
  assert.deepEqual(ranges(record, [{ ...save, after: 2 }], 6), [{ stepId: "save", start: 2, end: 4.5 }]);
});
