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
  assert.equal(pick("한국어").fontfile, korean);
  assert.equal(pick("한국어").useFallback, false);
  assert.deepEqual(pick("TabRetake 한국어".normalize("NFD")), pick("TabRetake 한국어"));
  assert.equal(pick("한글 漢字").fontfile, cjk);
  assert.equal(pick("한글 简体中文").useFallback, true);
  assert.equal(pick("한글 简体中文").missingKorean, false);
  assert.equal(pick("ㄱㄴㄷ").fontfile, korean);
  assert.equal(pick("こんにちは").fontfile, cjk);
  assert.equal(pick("中文").fontfile, cjk);
  assert.equal(pick("TabRetake").fontfile, latin);
});

test("portrait Hangul prefers Korean system fonts and uses fontconfig only when needed", () => {
  for (const [platform, file] of [
    ["darwin", "/System/Library/Fonts/AppleSDGothicNeo.ttc"],
    ["linux", "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc"],
  ]) {
    const pick = createTitleFontPicker("latin", "cjk", {
      platform, exists: (p) => p === file, fcMatch: () => assert.fail("unexpected lookup"),
    });
    assert.equal(pick("한국어").fontfile, file);
  }
  const queries = [];
  const pick = createTitleFontPicker("latin", "cjk", {
    platform: "linux", exists: (p) => p === "/custom/korean.ttf",
    fcMatch: (pattern) => { queries.push(pattern); return "/custom/korean.ttf"; },
  });
  assert.equal(pick("カタカナ").fontfile, "cjk");
  assert.deepEqual(queries, []);
  assert.equal(pick("시작").fontfile, "/custom/korean.ttf");
  assert.equal(pick("완료").fontfile, "/custom/korean.ttf");
  assert.deepEqual(queries, ["sans-serif:lang=ko"]);
});

test("missing Korean fonts request system fallback and flag the missing font", () => {
  const options = { platform: "win32", exists: () => false };
  assert.deepEqual(createTitleFontPicker("latin", "cjk", options)("한국어"), {
    text: "한국어", fontfile: "cjk", useFallback: true, missingKorean: true,
  });
  assert.equal(createTitleFontPicker("latin", null, options)("한국어").fontfile, "latin");
});
