import test from "node:test";
import assert from "node:assert/strict";
import { createTitleFontPicker, findCjkFont, hasCjk } from "../scripts/lib/fonts.mjs";

test("hasCjk covers kana, hangul and supplementary ideographs", () => {
  for (const text of ["日本語", "中文", "こんにちは", "カタカナ", "ｶﾀｶﾅ", "한국어", "ㄱㄴㄷ",
    "한국어".normalize("NFD"), "𠀀", "mixed Latin です"]) {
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
  const pick = createTitleFontPicker(cjk, {
    platform: "win32", env: { WINDIR: "D:\\Windows" },
    exists: (file) => [latin, cjk, korean].includes(file),
  });
  assert.match(pick("한국어").family, /Malgun Gothic/);
  assert.equal(pick("한국어").fallback, null);
  assert.deepEqual(pick("TabRetake 한국어".normalize("NFD")), pick("TabRetake 한국어"));
  assert.equal(pick("한글 简体中文").fallback, "mixed-scripts");
  assert.equal(pick("ㄱㄴㄷ").family, pick("한국어").family);
  assert.equal(pick("こんにちは").family, pick("中文").family);
  assert.equal(pick("ｶﾀｶﾅ").family, pick("中文").family);
  assert.notEqual(pick("中文").family, pick("TabRetake").family);
  assert.match(pick("TabRetake").family, /Segoe UI/);
});

test("portrait Hangul prefers Korean system fonts and uses fontconfig only when needed", () => {
  for (const [platform, file] of [
    ["darwin", "/System/Library/Fonts/AppleSDGothicNeo.ttc"],
    ["linux", "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc"],
  ]) {
    const found = findCjkFont({
      korean: true, platform, exists: (p) => p === file, fcMatch: () => assert.fail("unexpected lookup"),
    });
    assert.equal(found, file);
  }
  const queries = [];
  const pick = createTitleFontPicker("cjk", {
    platform: "linux", exists: (p) => p === "/custom/korean.ttf",
    fcMatch: (pattern) => { queries.push(pattern); return "/custom/korean.ttf"; },
  });
  assert.equal(pick("カタカナ").fallback, null);
  assert.deepEqual(queries, []);
  assert.equal(pick("시작").fallback, null);
  assert.equal(pick("완료").fallback, null);
  assert.deepEqual(queries, ["sans-serif:lang=ko"]);
});

test("missing Korean fonts request system fallback and flag the missing font", () => {
  const options = { platform: "win32", exists: () => false };
  const pick = createTitleFontPicker("cjk", options);
  assert.equal(pick("한국어").fallback, "missing-korean-font");
  assert.equal(pick("한글 简体中文").fallback, "missing-korean-font");
  assert.equal(pick("中文").fallback, null);
  assert.equal(createTitleFontPicker(null, options)("ｶﾀｶﾅ").fallback, "missing-cjk-font");
});

test("mixed captions distinguish missing Chinese and Japanese fonts from Korean support", () => {
  const options = { platform: "win32", exists: file => file.endsWith("/malgun.ttf") };
  const koreanOnly = createTitleFontPicker(null, options);
  assert.equal(koreanOnly("완료").fallback, null);
  for (const caption of ["保存 완료", "かな 완료", "ﾃｽﾄ 완료"]) {
    assert.equal(koreanOnly(caption).fallback, "missing-cjk-font");
    assert.equal(createTitleFontPicker("cjk", options)(caption).fallback, "mixed-scripts");
  }
});
