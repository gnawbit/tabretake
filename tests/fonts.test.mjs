import test from "node:test";
import assert from "node:assert/strict";
import { createTitleFontPicker, hasCjk } from "../scripts/lib/fonts.mjs";

test("hasCjk covers kana, hangul and supplementary ideographs", () => {
  for (const text of ["日本語", "中文", "こんにちは", "カタカナ", "한국어", "𠀀", "mixed Latin です"]) {
    assert.equal(hasCjk(text), true, text);
  }
  for (const text of ["", "plain latin", "cafe", "12345", null, undefined]) {
    assert.equal(hasCjk(text), false, String(text));
  }
});

test("portrait text selects a Korean font per line without changing Latin or kana", () => {
  const latin = "D:/Windows/Fonts/segoeui.ttf";
  const cjk = "D:/Windows/Fonts/msyh.ttc";
  const korean = "D:/Windows/Fonts/malgun.ttf";
  const pick = createTitleFontPicker(latin, cjk, {
    platform: "win32", env: { WINDIR: "D:\\Windows" },
    exists: (file) => [latin, cjk, korean].includes(file),
  });
  assert.equal(pick("한국어"), korean);
  assert.equal(pick("TabRetake 한국어".normalize("NFD")), korean);
  assert.equal(pick("한글 漢字"), korean);
  assert.equal(pick("ㄱㄴㄷ"), korean);
  assert.equal(pick("こんにちは"), cjk);
  assert.equal(pick("中文"), cjk);
  assert.equal(pick("TabRetake"), latin);
});

test("portrait Hangul prefers Korean system fonts and uses fontconfig only when needed", () => {
  for (const [platform, file] of [
    ["darwin", "/System/Library/Fonts/AppleSDGothicNeo.ttc"],
    ["linux", "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc"],
  ]) {
    const pick = createTitleFontPicker("latin", "cjk", {
      platform, exists: (p) => p === file, fcMatch: () => assert.fail("unexpected lookup"),
    });
    assert.equal(pick("한국어"), file);
  }
  const queries = [];
  const pick = createTitleFontPicker("latin", "cjk", {
    platform: "linux", exists: (p) => p === "/custom/korean.ttf",
    fcMatch: (pattern) => { queries.push(pattern); return "/custom/korean.ttf"; },
  });
  assert.equal(pick("カタカナ"), "cjk");
  assert.deepEqual(queries, []);
  assert.equal(pick("시작"), "/custom/korean.ttf");
  assert.equal(pick("완료"), "/custom/korean.ttf");
  assert.deepEqual(queries, ["sans-serif:lang=ko"]);
});

test("missing Korean fonts retain the previous CJK and Latin fallbacks", () => {
  const options = { platform: "win32", exists: () => false };
  assert.equal(createTitleFontPicker("latin", "cjk", options)("한국어"), "cjk");
  assert.equal(createTitleFontPicker("latin", null, options)("한국어"), "latin");
});
