import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";

const POSIX_LATIN = [
  "/System/Library/Fonts/Helvetica.ttc",
  "/System/Library/Fonts/Supplemental/Arial.ttf",
  "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
  "/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf",
];

const NOTO_CJK = [
  "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc",
  "/usr/share/fonts/truetype/noto/NotoSansCJK-Regular.ttc",
];

const POSIX_CJK = [
  "/System/Library/Fonts/PingFang.ttc",
  "/System/Library/Fonts/STHeiti Medium.ttc",
  ...NOTO_CJK,
  "/usr/share/fonts/opentype/noto/NotoSansCJKsc-Regular.otf",
  "/usr/share/fonts/truetype/wqy/wqy-zenhei.ttc",
];

const POSIX_KOREAN = [
  "/System/Library/Fonts/AppleSDGothicNeo.ttc",
  "/System/Library/Fonts/Supplemental/AppleGothic.ttf",
  "/usr/share/fonts/opentype/noto/NotoSansCJKkr-Regular.otf",
  ...NOTO_CJK,
  "/usr/share/fonts/truetype/nanum/NanumGothic.ttf",
];

const fcCache = new Map();

function windowsFonts(env, files) {
  const root = (env.WINDIR || env.SystemRoot || "C:/Windows").replace(/\\/g, "/");
  return files.map((file) => path.posix.join(root, "Fonts", file));
}

function defaultFcMatch(pattern) {
  try {
    return execFileSync("fc-match", ["-f", "%{file}\n", pattern], {
      encoding: "utf8",
      windowsHide: true,
      timeout: 1500,
      stdio: ["ignore", "pipe", "ignore"],
    }).split(/\r?\n/)[0]?.trim() || null;
  } catch {
    return null;
  }
}

function matchWithFc(pattern, { exists, platform, fcMatch, useCache }) {
  if (platform === "win32") return null;
  if (useCache && fcCache.has(pattern)) {
    const cached = fcCache.get(pattern);
    return cached && exists(cached) ? cached : null;
  }
  const matched = fcMatch(pattern);
  const resolved = matched && exists(matched) ? matched : null;
  if (useCache) fcCache.set(pattern, resolved);
  return resolved;
}

export function findCjkFont({
  korean = false,
  exists = existsSync,
  env = process.env,
  platform = process.platform,
  fcMatch = defaultFcMatch,
} = {}) {
  const files = korean
    ? ["malgun.ttf", "malgunbd.ttf", "gulim.ttc", "batang.ttc"]
    : ["msyh.ttc", "msyhbd.ttc", "simhei.ttf", "simsun.ttc"];
  const candidates = platform === "win32" ? windowsFonts(env, files) : (korean ? POSIX_KOREAN : POSIX_CJK);
  const useCache = exists === existsSync && fcMatch === defaultFcMatch;
  const pattern = korean ? "sans-serif:lang=ko" : "sans-serif:lang=zh-cn";
  return candidates.find((p) => exists(p))
    || matchWithFc(pattern, { exists, platform, fcMatch, useCache })
    || null;
}

export function findFont({
  exists = existsSync,
  env = process.env,
  platform = process.platform,
  fcMatch = defaultFcMatch,
} = {}) {
  const candidates = platform === "win32"
    ? windowsFonts(env, ["segoeui.ttf", "arial.ttf", "Segoe UI.ttf"])
    : POSIX_LATIN;
  const useCache = exists === existsSync && fcMatch === defaultFcMatch;
  return candidates.find((p) => exists(p))
    || matchWithFc("sans-serif", { exists, platform, fcMatch, useCache })
    || findCjkFont({ exists, env, platform, fcMatch });
}

const CJK = /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af\uf900-\ufaff]|[\u{20000}-\u{2fa1f}]/u;

export function hasCjk(text) {
  return CJK.test(String(text || ""));
}

export function createTitleFontPicker(font, cjkFont, options = {}) {
  let koreanFont;
  return (text) => {
    if (!/\p{Script=Hangul}/u.test(text)) {
      return { text, fontfile: hasCjk(text) ? cjkFont || font : font };
    }
    if (koreanFont === undefined) koreanFont = findCjkFont({ ...options, korean: true });
    // A single drawtext font can support Hangul but lack Chinese characters on the same line.
    const useFallback = !koreanFont || koreanFont === font || /\p{Script=Han}/u.test(text);
    return {
      text: text.normalize("NFC"),
      // Sharp shares its font map across layouts. Use the same base font as CJK captions.
      fontfile: useFallback ? cjkFont || font : koreanFont,
      missingKorean: !koreanFont,
      useFallback,
    };
  };
}
