import test from "node:test";
import assert from "node:assert/strict";
import { hasCjk } from "../scripts/lib/fonts.mjs";

test("hasCjk covers kana, hangul and supplementary ideographs", () => {
  for (const text of ["日本語", "中文", "こんにちは", "カタカナ", "한국어", "𠀀", "mixed Latin です"]) {
    assert.equal(hasCjk(text), true, text);
  }
  for (const text of ["", "plain latin", "cafe", "12345", null, undefined]) {
    assert.equal(hasCjk(text), false, String(text));
  }
});
