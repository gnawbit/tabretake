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
    const [file, languages] = execFileSync("fc-match", ["-f", "%{file}\n%{lang}\n", pattern], {
      encoding: "utf8",
      windowsHide: true,
      timeout: 1500,
      stdio: ["ignore", "pipe", "ignore"],
    }).split(/\r?\n/);
    // Fontconfig can return its default Latin font even for a language it cannot match.
    const language = pattern.split(":lang=")[1];
    if (language && !languages?.split("|").includes(language)) return null;
    return file?.trim() || null;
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

const HAN_KANA = /[\p{Script=Han}\p{Script=Katakana}\p{Script=Hiragana}\u3040-\u30ff\uff61-\uff9f]/u;
const HANGUL = /\p{Script=Hangul}/u;

// Request installed families by name. Registering a new file with Sharp while
// the other layout renders can change the font map used by its captions.
const families = {
  latin: "Segoe UI, Helvetica, DejaVu Sans, sans-serif",
  cjk: "Microsoft YaHei, PingFang SC, Noto Sans CJK SC, WenQuanYi Zen Hei, sans-serif",
  korean: "Malgun Gothic, Apple SD Gothic Neo, Noto Sans CJK KR, NanumGothic, sans-serif",
};

export function hasCjk(text) {
  return HAN_KANA.test(text) || HANGUL.test(text);
}

export function createTitleFontPicker(cjkFont, options = {}) {
  let koreanFont;
  return (value) => {
    const text = String(value).normalize("NFC");
    if (!hasCjk(text)) return { text, family: families.latin };
    if (!HANGUL.test(text)) {
      return { text, family: families.cjk, fallback: cjkFont ? null : "missing-cjk-font" };
    }
    if (koreanFont === undefined) koreanFont = findCjkFont({ ...options, korean: true });
    const mixed = HAN_KANA.test(text);
    let fallback = null;
    if (!koreanFont) fallback = "missing-korean-font";
    else if (mixed) fallback = cjkFont ? "mixed-scripts" : "missing-cjk-font";
    return { text, family: mixed && cjkFont ? families.cjk : families.korean, fallback };
  };
}
