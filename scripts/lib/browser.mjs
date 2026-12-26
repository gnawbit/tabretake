import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, copyFile, mkdir, rename, rm } from "node:fs/promises";
import path from "node:path";
import { chromium, errors } from "playwright";
import { getFfmpegPath } from "./ffmpeg.mjs";
import { navigate } from "./navigation.mjs";
import { commandError } from "./report.mjs";
import { hasLegacyPositionalItemSelector, hasPositionalNthSelector, usesStrictTarget } from "./story-preflight.mjs";
import { VALID_BROWSERS, findSystemBrowser } from "./system-browser.mjs";
import { hexToRgb } from "./themes.mjs";
import { waitForEnter } from "./tty.mjs";

export { VALID_BROWSERS, findSystemBrowser };

function classifyBrowserError(error, mode) {
  const text = String(error?.message || error || "");
  if (/Host system is missing dependencies|error while loading shared libraries|lib[a-z0-9_.-]+\.so/i.test(text)) {
    return commandError("BROWSER_DEPS_MISSING", "Browser failed to start because required system libraries are missing.", {
      hint: "Run tabretake setup --with-deps to install required browser system libraries.",
    });
  }
  if (/Executable doesn't exist|Chromium distribution .* is not found|cannot find .*(?:chrome|msedge|chromium)/i.test(text)) {
    if (mode === "chrome" || mode === "msedge") {
      const label = mode === "chrome" ? "Google Chrome" : "Microsoft Edge";
      return commandError("BROWSER_MISSING", `${label} is not installed or could not be found.`, {
        hint: `Install ${label}, or omit --browser ${mode} to use automatic browser detection / tabretake setup.`,
      });
    }
    if (mode === "chromium") {
      return commandError("BROWSER_MISSING", "Playwright Chromium is not installed.", {
        hint: "Run tabretake setup (or tabretake setup --with-deps on Linux) to install Chromium.",
      });
    }
    return commandError("BROWSER_MISSING", "No usable browser found (Playwright Chromium, Google Chrome, or Microsoft Edge).", {
      hint: "Run tabretake setup (or tabretake setup --with-deps on Linux) to install Chromium, or install Chrome/Edge.",
    });
  }
  return error;
}

const defaultLaunch = (opts) => chromium.launch(opts);

export async function launchBrowser({
  headless = true,
  proxy,
  browser = "auto",
  scale = 1,
  timeout,
  launch = defaultLaunch,
  systemBrowser = launch === defaultLaunch ? findSystemBrowser : () => null,
} = {}) {
  const mode = browser || "auto";
  if (!VALID_BROWSERS.has(mode)) {
    throw new Error(`Unsupported --browser "${mode}". Choose auto, chromium, chrome or msedge.`);
  }

  const args = ["--disable-blink-features=AutomationControlled"];
  if (Number(scale) > 1) {
    args.push(`--force-device-scale-factor=${Number(scale)}`);
  }

  const base = {
    headless,
    timeout,
    proxy: proxy ? { server: proxy } : undefined,
    args,
  };

  const runLaunch = async (opts, errorMode) => {
    try {
      return await launch(opts);
    } catch (error) {
      throw classifyBrowserError(error, errorMode);
    }
  };

  const launchChannel = async (channel, errorMode) => {
    try {
      return await runLaunch({ ...base, channel }, errorMode);
    } catch (error) {
      if (error.code !== "BROWSER_MISSING") throw error;
      const detected = systemBrowser({ channel });
      if (!detected?.path) throw error;
      return runLaunch({ ...base, executablePath: detected.path }, errorMode);
    }
  };

  if (mode === "chrome" || mode === "msedge") {
    return launchChannel(mode, mode);
  }

  if (mode === "chromium") {
    return runLaunch(base, mode);
  }

  let depsError = null;
  let fallbackError = null;
  try {
    return await runLaunch(base, "chromium");
  } catch (error) {
    if (error.code === "BROWSER_DEPS_MISSING") depsError = error;
    else if (error.code !== "BROWSER_MISSING") fallbackError = error;
  }

  for (const channel of ["chrome", "msedge"]) {
    try {
      return await launchChannel(channel, mode);
    } catch (error) {
      if (error.code === "BROWSER_DEPS_MISSING") depsError ||= error;
      else if (error.code !== "BROWSER_MISSING") fallbackError ||= error;
    }
  }

  if (depsError) throw depsError;
  if (fallbackError) throw fallbackError;
  throw commandError("BROWSER_MISSING", "No usable browser found (Playwright Chromium, Google Chrome, or Microsoft Edge).", {
    hint: "Run tabretake setup (or tabretake setup --with-deps on Linux) to install Chromium, or install Chrome/Edge.",
  });
}

export async function verifyBrowser(browser = "auto") {
  const instance = await launchBrowser({ browser, timeout: 10_000 });
  await instance.close();
}

export async function newContext(browser, options) {
  const {
    viewport = { width: 1440, height: 810 },
    scale = 1,
    videoDir,
    storageState,
  } = options;
  const deviceScaleFactor = Number(scale) || 1;

  const context = await browser.newContext({
    viewport,
    deviceScaleFactor,
    storageState: storageState || undefined,
    recordVideo: videoDir
      ? {
          dir: videoDir,
          size: {
            width: viewport.width * deviceScaleFactor,
            height: viewport.height * deviceScaleFactor,
          },
        }
      : undefined,
  });

  return context;
}

export async function openRecordedPage(
  browser,
  contextOptions,
  { ffmpegPath, makeContext = (opts) => newContext(browser, opts) } = {},
) {
  let context = await makeContext(contextOptions);
  try {
    const page = await context.newPage();
    return { context, page };
  } catch (error) {
    const match = /Executable doesn't exist at ([^\r\n]+)/.exec(String(error?.message || ""));
    await context.close().catch(() => {});
    if (!match || !/Video rendering requires ffmpeg binary/.test(error.message)) {
      throw error;
    }
    const source = ffmpegPath ?? getFfmpegPath();
    if (!existsSync(source)) throw error;
    const targetPath = match[1].trim();
    try {
      if (!existsSync(targetPath)) {
        await mkdir(path.dirname(targetPath), { recursive: true });
        const staged = targetPath + "." + randomUUID() + ".tmp";
        try {
          await copyFile(source, staged);
          if (process.platform !== "win32") await chmod(staged, 0o755);
          // Expose only complete binaries. On Windows a concurrent recorder
          // can already be running the winner's copy when we try to rename.
          await rename(staged, targetPath).catch((cause) => {
            if (!["EBUSY", "EPERM", "EACCES", "EEXIST"].includes(cause.code) || !existsSync(targetPath)) throw cause;
          });
        } finally {
          await rm(staged, { force: true });
        }
      }
    } catch (cause) {
      throw commandError("BROWSER_CACHE_UNWRITABLE", "Could not prepare FFmpeg in the Playwright browser cache.", {
        cause,
        hint: "Set PLAYWRIGHT_BROWSERS_PATH to a writable directory, or run tabretake setup.",
      });
    }
    context = await makeContext(contextOptions);
    try {
      return { context, page: await context.newPage() };
    } catch (retryError) {
      await context.close().catch(() => {});
      throw retryError;
    }
  }
}

function accentRgba(hex, alpha) {
  const { r, g, b } = hexToRgb(hex, "#6c5ce7");
  return `rgba(${r},${g},${b},${alpha})`;
}

const cursorModes = new WeakMap();

/**
 * Draws a fake cursor (or visual touch dot) + click ripple on top of the page,
 * or suppresses pointer overlays and intermediate hover sweeps in "none" mode.
 */
export async function installCursor(page, { accent = "#6c5ce7", mode = "arrow" } = {}) {
  cursorModes.set(page, mode);
  if (mode === "none") return;

  const isTouch = mode === "touch";
  const rippleBg = accentRgba(accent, isTouch ? 0.30 : 0.35);
  const rippleBorder = accentRgba(accent, 0.85);
  await page.addInitScript(function installFrameCursor(options) {
    const { rippleBg, rippleBorder, isTouch } = options;
    const probe = "__tabretake_cursor_listener_probe";
    const listenersInstalled = () => !document.dispatchEvent(new Event(probe, { cancelable: true }));
    if (listenersInstalled()) return;
    document.addEventListener(probe, (event) => event.preventDefault());
    const observeReset = new MutationObserver(() => {
      if (listenersInstalled()) return;
      observeReset.disconnect();
      installFrameCursor(options);
    });
    observeReset.observe(document, { childList: true });

    // Every frame draws its own cursor: once the pointer is over an iframe the
    // top document stops receiving mousemove/mousedown, so a single top-level
    // cursor would freeze at the frame border. Each frame hides its ancestors
    // (via postMessage, which also works cross-origin) and shows its own.
    const isTopFrame = window === window.top;

    const CSS = isTouch
      ? `
      #__tabretake_cursor {
        position: fixed; left: 0; top: 0; width: 28px; height: 28px;
        border-radius: 50%; box-sizing: border-box;
        background: rgba(255, 255, 255, 0.72);
        border: 2.5px solid ${rippleBorder};
        box-shadow: 0 2px 8px rgba(0, 0, 0, 0.28), inset 0 0 0 1px rgba(17, 24, 39, 0.14);
        z-index: 2147483647; pointer-events: none; will-change: transform, opacity;
      }
      #__tabretake_ripple {
        position: fixed; width: 18px; height: 18px; border-radius: 50%;
        background: ${rippleBg}; border: 2px solid ${rippleBorder};
        z-index: 2147483646; pointer-events: none;
        transform: translate(-50%,-50%) scale(.35); opacity: 0;
      }
    `
      : `
      #__tabretake_cursor {
        position: fixed; left: 0; top: 0; width: 22px; height: 22px;
        z-index: 2147483647; pointer-events: none; will-change: transform;
        filter: drop-shadow(0 2px 4px rgba(0,0,0,.35));
      }
      #__tabretake_ripple {
        position: fixed; width: 14px; height: 14px; border-radius: 50%;
        background: ${rippleBg}; border: 2px solid ${rippleBorder};
        z-index: 2147483646; pointer-events: none;
        transform: translate(-50%,-50%) scale(.2); opacity: 0;
      }
    `;

    const style = document.createElement("style");
    style.textContent = CSS;

    const cursor = document.createElement("div");
    cursor.id = "__tabretake_cursor";
    if (isTouch) {
      cursor.dataset.mode = "touch";
    } else {
      cursor.innerHTML = `
      <svg width="22" height="22" viewBox="0 0 24 24" fill="none">
        <path d="M4 2L20.5 12.2L12.6 13.7L9.1 21.2L4 2Z"
              fill="#fff" stroke="#111" stroke-width="1.4" stroke-linejoin="round"/>
      </svg>`;
    }

    let pressed = false;
    let lastX = 0;
    let lastY = 0;
    const move = (x, y) => {
      lastX = x;
      lastY = y;
      cursor.style.transform = isTouch
        ? `translate(${x - 14}px, ${y - 14}px) scale(${pressed ? 0.88 : 1})`
        : `translate(${x - 2}px, ${y - 2}px)`;
    };

    // Leaving a frame must hide the old pointer immediately, even mid-fade.
    let idleTimer;
    const hide = () => {
      clearTimeout(idleTimer);
      cursor.style.transition = "none";
      cursor.style.opacity = "0";
    };
    const show = (buttons) => {
      clearTimeout(idleTimer);
      cursor.style.transition = "none";
      cursor.style.opacity = "1";
      if (buttons) return; // A paused drag is still active.
      idleTimer = setTimeout(() => {
        cursor.style.transition = "opacity 220ms ease-out";
        cursor.style.opacity = "0";
      }, 860);
    };

    const mount = () => {
      if (!document.documentElement || document.getElementById("__tabretake_cursor")) return;
      document.documentElement.appendChild(style);
      document.documentElement.appendChild(cursor);
      if (isTopFrame && !isTouch) show(0);
      else hide();
      move(
        isTopFrame ? window.innerWidth / 2 : 0,
        isTopFrame ? window.innerHeight / 2 : 0,
      );
    };
    if (document.documentElement) mount();
    window.addEventListener("DOMContentLoaded", mount, { once: true });

    const hideAncestors = () => {
      if (isTopFrame) return;
      try {
        window.parent.postMessage({ __tabretakeCursorInsideFrame: true }, "*");
      } catch {
        // Sandboxed frames may reject postMessage; the own cursor still works.
      }
    };

    window.addEventListener("message", (event) => {
      if (!event.data || event.data.__tabretakeCursorInsideFrame !== true) return;
      hide();
      hideAncestors();
    }, true);

    const ripple = (x, y) => {
      const root = document.body || document.documentElement;
      if (!root) return;
      const r = document.createElement("div");
      r.id = "__tabretake_ripple";
      r.style.left = `${x}px`;
      r.style.top = `${y}px`;
      root.appendChild(r);
      r.animate(
        [
          { transform: `translate(-50%,-50%) scale(${isTouch ? ".35" : ".2"})`, opacity: 1 },
          { transform: "translate(-50%,-50%) scale(2.8)", opacity: 0 },
        ],
        { duration: 520, easing: "cubic-bezier(.2,.8,.2,1)" },
      );
      setTimeout(() => r.remove(), 560);
    };

    const activity = (e) => {
      pressed = Boolean(e.buttons);
      if (cursor.style.opacity !== "1") hideAncestors();
      show(e.buttons);
      move(e.clientX, e.clientY);
    };
    window.addEventListener("mousemove", activity, true);
    window.addEventListener("mouseup", (e) => {
      pressed = false;
      activity(e);
    }, true);
    window.addEventListener("mousedown", (e) => {
      pressed = true;
      activity(e);
      ripple(e.clientX, e.clientY);
    }, true);
    // relatedTarget is null when the pointer leaves this document entirely,
    // i.e. it moved into an ancestor or sibling frame.
    window.addEventListener("mouseout", (e) => {
      if (!e.relatedTarget) {
        pressed = false;
        move(lastX, lastY);
        hide();
      }
    }, true);
  }, { rippleBg, rippleBorder, isTouch });
}

export function resolveScope(page, frame) {
  if (!frame) return page;
  const frames = Array.isArray(frame) ? frame : [frame];
  return frames.reduce((scope, selector) => scope.frameLocator(selector), page);
}

function strictTargetAmbiguousError(
  message = "Multiple visible targets match this strictTarget step. Narrow the locator or add a stable within item selector.",
) {
  return commandError("TARGET_AMBIGUOUS", message);
}

function isStrictModeViolation(error) {
  return /strict mode violation/i.test(String(error?.message || error || ""));
}

export async function runWithStrictGuard(fn, ambiguityMessage) {
  try {
    return await fn();
  } catch (error) {
    if (isStrictModeViolation(error)) {
      const ambiguous = strictTargetAmbiguousError(ambiguityMessage);
      if (error?.actionExecuted) ambiguous.actionExecuted = true;
      if (error?.actionMayHaveExecuted) ambiguous.actionMayHaveExecuted = true;
      if (error?.clickAttempted) ambiguous.clickAttempted = true;
      throw ambiguous;
    }
    throw error;
  }
}

function buildStrictLocatorCandidates(page, step) {
  const scope = resolveScope(page, step.frame);
  if (step.matchText) {
    const visibleText = scope.getByText(step.matchText, { exact: true }).filter({ visible: true });
    return [scope.locator(step.selector).filter({ has: visibleText })];
  }
  if (step.selector) {
    return [scope.locator(step.selector)];
  }
  if (step.role) {
    const label = step.name || step.text;
    return [label ? scope.getByRole(step.role, { name: label, exact: true }) : scope.getByRole(step.role)];
  }
  if (step.name || step.text) {
    const names = [...new Set([step.name, step.text].filter(Boolean))];
    const controlLocators = names.flatMap((name) => [
      scope.getByRole("button", { name, exact: true }),
      scope.getByRole("link", { name, exact: true }),
    ]);
    const controls = controlLocators.reduce((acc, cur) => (acc ? acc.or(cur) : cur), null);
    const texts = names
      .map((name) => scope.getByText(name, { exact: true }))
      .reduce((acc, cur) => (acc ? acc.or(cur) : cur), null);
    return [controls, texts].filter(Boolean);
  }
  return [];
}

export function buildLocatorCandidates(page, step) {
  if (usesStrictTarget(step)) return buildStrictLocatorCandidates(page, step);
  const scope = resolveScope(page, step.frame);
  if (step.matchText) {
    const visibleText = scope.getByText(step.matchText, { exact: true }).filter({ visible: true });
    return [scope.locator(step.selector).filter({ has: visibleText })];
  }
  const candidates = [];

  if (step.selector) candidates.push(scope.locator(step.selector));

  if (step.role) {
    for (const exact of [true, false]) {
      candidates.push(scope.getByRole(step.role, { name: step.name || step.text, exact }));
    }
  } else if (step.name || step.text) {
    const names = [...new Set([step.name, step.text].filter(Boolean))];
    // Prefer exact controls, then partial controls, before plain-text fallback.
    for (const exact of [true, false]) {
      for (const name of names) {
        candidates.push(scope.getByRole("button", { name, exact }));
        candidates.push(scope.getByRole("link", { name, exact }));
      }
    }
    for (const exact of [true, false]) {
      for (const name of names) candidates.push(scope.getByText(name, { exact }));
    }
  }

  return candidates;
}

async function sleep(ms) {
  if (ms > 0) await new Promise((resolve) => setTimeout(resolve, ms));
}

export async function findFirstMatchingLocator(page, step) {
  if ("within" in step) return resolveLocator(page, step, { timeout: 0 }).catch(() => null);
  if (usesStrictTarget(step)) {
    if (hasPositionalNthSelector(step.selector)) return null;
    for (const locator of buildStrictLocatorCandidates(page, step)) {
      try {
        const visible = locator.filter({ visible: true });
        const visibleCount = await visible.count();
        if (visibleCount > 1) return null;
        if (visibleCount === 1) return visible;
        const totalCount = await locator.count();
        if (totalCount === 1) return locator;
        if (totalCount > 1) return null;
      } catch {
        // try the next candidate
      }
    }
    return null;
  }
  for (const locator of buildLocatorCandidates(page, step)) {
    try {
      if ((await locator.count()) > 0) return locator.first();
    } catch {
      // try the next candidate
    }
  }
  return null;
}

export function visibleRow(page, step) {
  const scope = resolveScope(page, step.frame);
  const item = scope.locator(step.within.selector ?? step.within).filter({ visible: true });
  if (!step.within.matchText) return item;
  const text = scope.getByText(step.within.matchText, { exact: true }).filter({ visible: true });
  return item.filter({ has: text });
}

export async function resolveLocator(page, step, { timeout } = {}) {
  const budget = Math.max(0, Number(timeout ?? step.timeout ?? 0));
  const deadline = Date.now() + budget;

  if ("within" in step) {
    const fail = () => commandError("TARGET_AMBIGUOUS", "Cannot identify one list item and control. Set within to a stable item selector and check the control inside it.");
    if (!step.within) throw fail();
    const rowSelector = step.within.selector ?? step.within;
    if ((usesStrictTarget(step) || step.within.selector) && (hasPositionalNthSelector(rowSelector) || hasPositionalNthSelector(step.selector))) {
      throw fail();
    }
    const scope = resolveScope(page, step.frame);
    const item = visibleRow(page, step);
    let control = step.selector === ":scope" ? item : step.selector ? item.locator(step.selector)
      : item.getByRole(step.role, { name: step.name || step.text, exact: true });
    if (step.matchText) control = control.filter({ has: scope.getByText(step.matchText, { exact: true }) });
    const visible = control.filter({ visible: true });

    for (let attempt = 0; ; attempt += 1) {
      let itemCount = 0;
      try {
        itemCount = await item.count();
      } catch {
        itemCount = 0;
      }
      if (itemCount > 1) throw fail();
      if (itemCount === 1) {
        let visibleCount = 0;
        try {
          visibleCount = await visible.count();
        } catch {
          visibleCount = 0;
        }
        if (visibleCount > 1) throw fail();
        if (visibleCount === 1) return visible;
      }
      const left = deadline - Date.now();
      if (left <= 0 || page.isClosed?.()) throw fail();
      await sleep(Math.min(left, attempt < 4 ? 25 : attempt < 12 ? 50 : 100));
    }
  }
  // Older captures have no item identity to check after rows are reordered.
  if (hasLegacyPositionalItemSelector(step.selector)) {
    throw commandError("TARGET_AMBIGUOUS", "This story identifies a list item by its position. Recapture the step or specify within and a control relative to it.");
  }
  if (usesStrictTarget(step)) {
    if (hasPositionalNthSelector(step.selector)) {
      throw strictTargetAmbiguousError(
        "This strictTarget step uses a positional selector. Use an exact accessible name, a stable selector, or within.",
      );
    }
    const candidates = buildStrictLocatorCandidates(page, step).map((locator) => locator.filter({ visible: true }));
    for (let attempt = 0; ; attempt += 1) {
      for (const visible of candidates) {
        let count = 0;
        try {
          count = await visible.count();
        } catch {
          count = 0;
        }
        if (count > 1) throw strictTargetAmbiguousError();
        if (count === 1) return visible;
      }
      const left = deadline - Date.now();
      if (left <= 0 || page.isClosed?.()) break;
      await sleep(Math.min(left, attempt < 4 ? 25 : attempt < 12 ? 50 : 100));
    }
    throw commandError("TARGET_NOT_FOUND", "Could not find a visible element for this step.", { safeMessage: true });
  }
  const candidates = buildLocatorCandidates(page, step).map((locator) => locator.filter({ visible: true }));
  for (let attempt = 0; ; attempt += 1) {
    for (const visible of candidates) {
      try {
        if ((await visible.count()) > 0) return visible.first();
      } catch {
        // try the next candidate
      }
    }
    const left = deadline - Date.now();
    if (left <= 0 || page.isClosed?.()) break;
    await sleep(Math.min(left, attempt < 4 ? 25 : attempt < 12 ? 50 : 100));
  }

  throw commandError("TARGET_NOT_FOUND", "Could not find a visible element for this step.", { safeMessage: true });
}

function createDeadline(timeout, kind) {
  const deadline = Date.now() + timeout;
  const remaining = () => {
    const ms = deadline - Date.now();
    if (ms <= 0) throw new errors.TimeoutError(`Timed out waiting for an actionable ${kind} target.`);
    return ms;
  };
  remaining.ms = () => Math.max(0, deadline - Date.now());
  return remaining;
}

// Playwright positions use the padding box. The mouse and timeline use the main viewport.
async function pointerPoint(locator, box, position, timeout) {
  if (!position) return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  const border = await locator.evaluate((el) => {
    const style = getComputedStyle(el);
    return { x: parseFloat(style.borderLeftWidth), y: parseFloat(style.borderTopWidth) };
  }, undefined, { timeout });
  return { x: box.x + border.x + position.x, y: box.y + border.y + position.y };
}

const pointerPositions = new WeakMap();

async function approach(page, x, y, remaining, { onMove, reserveMs = 0 } = {}) {
  if (cursorModes.get(page) === "none") {
    onMove?.();
    await page.mouse.move(x, y);
    pointerPositions.set(page, { x, y });
    return;
  }
  const from = pointerPositions.get(page);
  const distance = from ? Math.hypot(x - from.x, y - from.y) : 0;
  const budget = Math.max(0, remaining() - reserveMs);
  const duration = Math.min(440, 180 + distance * 0.24, budget / 2);
  if (distance > 4 && duration >= 60) {
    const start = performance.now();
    for (let step = 1; ; step++) {
      const wait = start + step * (1000 / 60) - performance.now();
      if (wait > 0) await page.waitForTimeout(wait);
      const t = (performance.now() - start) / duration;
      if (t >= 1) break;
      const ease = t * t * (3 - 2 * t);
      onMove?.();
      await page.mouse.move(from.x + (x - from.x) * ease, from.y + (y - from.y) * ease);
    }
  }
  onMove?.();
  await page.mouse.move(x, y);
  pointerPositions.set(page, { x, y });
}

async function measureTarget(locator, position, remaining) {
  const box = await locator.boundingBox({ timeout: remaining() });
  if (!box) throw new Error("Element has no bounding box");
  const point = await pointerPoint(locator, box, position, remaining());
  // Off-centre canvas clicks describe a point, not the entire canvas.
  return position ? point : { ...point, bounds: box };
}

async function approachTarget(page, locator, position, remaining, { onMove, reserveMs = 0 } = {}) {
  const point = await measureTarget(locator, position, remaining);
  await approach(page, point.x, point.y, remaining, { onMove, reserveMs });
  return point;
}

async function inspectInnerTarget(
  locator,
  { position, requireEnabled = true, checkStability = true, scrollIfNeeded = true, requireLoopingMotion = false, watchMotion = false, timeout } = {},
) {
  return locator.evaluate(async (el, { pos, requireEnabled, checkStability, scrollIfNeeded, requireLoopingMotion, watchMotion }) => {
    const doc = el.ownerDocument || document;
    const win = doc.defaultView || window;
    const nextAncestor = (node) =>
      node.assignedSlot ||
      node.parentElement ||
      (node.parentNode?.nodeType === 1 ? node.parentNode : node.getRootNode?.().host || null);
    const includes = (ancestor, node) => {
      for (let cur = node; cur; cur = nextAncestor(cur)) {
        if (cur === ancestor) return true;
      }
      return false;
    };
    const viewportSize = () => {
      const rootEl = doc.compatMode === "CSS1Compat" ? doc.documentElement : doc.body;
      const vw = rootEl?.clientWidth > 0 ? Math.min(win.innerWidth, rootEl.clientWidth) : win.innerWidth;
      const vh = rootEl?.clientHeight > 0 ? Math.min(win.innerHeight, rootEl.clientHeight) : win.innerHeight;
      return { vw, vh };
    };
    const hasComplexTransformInDoc = () => {
      for (let cur = el; cur && cur.nodeType === 1; cur = nextAncestor(cur)) {
        const st = win.getComputedStyle(cur);
        const z = Number.parseFloat(st.zoom);
        if (Number.isFinite(z) && Math.abs(z - 1) > 1e-3) return true;
        if (st.transform && st.transform !== "none") {
          try {
            const m = new DOMMatrix(st.transform);
            if (!m.is2D || Math.abs(m.b) > 1e-3 || Math.abs(m.c) > 1e-3) return true;
          } catch {
            return true;
          }
        }
      }
      return false;
    };
    const scrollPointIntoView = (localX, localY) => {
      let scrolled = false;
      const scrollEl = doc.scrollingElement || doc.documentElement;
      const isScrollableAxis = (overflow) => overflow === "auto" || overflow === "scroll" || overflow === "overlay";
      let isFixed = false;
      for (let cur = el; cur && cur.nodeType === 1; cur = nextAncestor(cur)) {
        const st = win.getComputedStyle(cur);
        if (st.position === "fixed") {
          isFixed = true;
          break;
        }
        if (cur === el) continue;
        if (cur === scrollEl || cur === doc.documentElement || (doc.compatMode !== "CSS1Compat" && cur === doc.body)) {
          break;
        }
        const canX = isScrollableAxis(st.overflowX) && cur.scrollWidth > cur.clientWidth + 0.5;
        const canY = isScrollableAxis(st.overflowY) && cur.scrollHeight > cur.clientHeight + 0.5;
        if (!canX && !canY) continue;
        const er = el.getBoundingClientRect();
        const ar = cur.getBoundingClientRect();
        const px = er.left + localX;
        const py = er.top + localY;
        const visLeft = ar.left + cur.clientLeft;
        const visTop = ar.top + cur.clientTop;
        const visRight = visLeft + cur.clientWidth;
        const visBottom = visTop + cur.clientHeight;
        if (canX && (px < visLeft + 1 || px > visRight - 1)) {
          const prev = cur.scrollLeft;
          cur.scrollLeft += px - (visLeft + cur.clientWidth / 2);
          if (Math.abs(cur.scrollLeft - prev) > 0.5) scrolled = true;
        }
        if (canY && (py < visTop + 1 || py > visBottom - 1)) {
          const prev = cur.scrollTop;
          cur.scrollTop += py - (visTop + cur.clientHeight / 2);
          if (Math.abs(cur.scrollTop - prev) > 0.5) scrolled = true;
        }
      }
      if (!isFixed) {
        const er = el.getBoundingClientRect();
        const px = er.left + localX;
        const py = er.top + localY;
        const { vw, vh } = viewportSize();
        const dx = (px < 1 || px > vw - 1) ? px - vw / 2 : 0;
        const dy = (py < 1 || py > vh - 1) ? py - vh / 2 : 0;
        if (dx !== 0 || dy !== 0) {
          const prevX = win.scrollX;
          const prevY = win.scrollY;
          win.scrollBy({ left: dx, top: dy, behavior: "instant" });
          if (Math.abs(win.scrollX - prevX) > 0.5 || Math.abs(win.scrollY - prevY) > 0.5) scrolled = true;
        }
      }
      return scrolled;
    };

    if (!el.isConnected) return { ok: false, reason: "detached" };
    // Two frames can have identical positions during a looping animation.
    // Keep the normal stability wait for clicks even at these pauses.
    const looping = (watchMotion || requireLoopingMotion) && el.getAnimations().some((animation) =>
      animation.playState === "running" &&
      animation.effect?.getTiming().iterations === Infinity &&
      animation.effect.getKeyframes().some((frame) =>
        frame.transform || frame.translate || frame.rotate || frame.scale ||
        frame.left || frame.top || frame.right || frame.bottom));
    if (requireLoopingMotion && !looping) return { ok: false, reason: "not moving" };
    if (requireEnabled) {
      const disabledAncestor = el.closest?.("button, input, select, textarea, fieldset, optgroup, option");
      if (
        el.matches?.(":disabled") ||
        disabledAncestor?.matches?.(":disabled") ||
        el.closest?.('[aria-disabled="true" i]')
      ) {
        return { ok: false, reason: "disabled" };
      }
    }
    const style = win.getComputedStyle(el);
    if (style.visibility === "hidden" || style.visibility === "collapse") {
      return { ok: false, reason: "hidden" };
    }
    const complexTransform = hasComplexTransformInDoc();
    const targetOffset = (rect) => {
      if (!pos) return { ox: rect.width / 2, oy: rect.height / 2 };
      if (complexTransform) return null;
      const bl = parseFloat(style.borderLeftWidth) || 0;
      const bt = parseFloat(style.borderTopWidth) || 0;
      const scaleX = el.offsetWidth > 0 ? rect.width / el.offsetWidth : 1;
      const scaleY = el.offsetHeight > 0 ? rect.height / el.offsetHeight : 1;
      return { ox: (bl + pos.x) * scaleX, oy: (bt + pos.y) * scaleY };
    };
    const hitTest = (rect, off) => {
      const { vw, vh } = viewportSize();
      const cx = rect.left + off.ox;
      const cy = rect.top + off.oy;
      if (cx < 0 || cy < 0 || cx >= vw || cy >= vh) {
        return { ok: false, reason: "outside viewport" };
      }
      let top = doc.elementFromPoint(cx, cy);
      while (top?.shadowRoot) {
        const inner = top.shadowRoot.elementFromPoint(cx, cy);
        if (!inner || inner === top) break;
        top = inner;
      }
      const labelHitsEl = Boolean(top?.closest?.("label")?.control === el);
      if (!top || (!includes(el, top) && !labelHitsEl)) {
        return { ok: false, reason: "covered" };
      }
      return {
        ok: true,
        inSubframe: win !== win.top,
        localPoint: { x: cx, y: cy },
        rect: { left: rect.left, top: rect.top, width: rect.width, height: rect.height },
        complexTransform,
      };
    };

    let r1 = el.getBoundingClientRect();
    if (r1.width <= 0 || r1.height <= 0) return { ok: false, reason: "hidden" };
    let off1 = targetOffset(r1);
    if (!off1) return { ok: false, reason: "unverifiable" };
    let scrolled = false;
    if (scrollIfNeeded) {
      scrolled = scrollPointIntoView(off1.ox, off1.oy);
      if (scrolled) {
        r1 = el.getBoundingClientRect();
        if (r1.width <= 0 || r1.height <= 0) return { ok: false, reason: "hidden" };
        off1 = targetOffset(r1);
        if (!off1) return { ok: false, reason: "unverifiable" };
      }
    }
    const firstHit = hitTest(r1, off1);
    if (!checkStability || !firstHit.ok) return { ...firstHit, scrolled };

    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    if (!el.isConnected) return { ok: false, reason: "detached" };
    const r2 = el.getBoundingClientRect();
    if (r2.width <= 0 || r2.height <= 0) return { ok: false, reason: "hidden" };
    const off2 = targetOffset(r2);
    if (!off2) return { ok: false, reason: "unverifiable" };
    const secondHit = hitTest(r2, off2);
    if (!secondHit.ok) return { ...secondHit, scrolled };
    if (
      looping ||
      Math.abs(r1.left - r2.left) > 0.5 ||
      Math.abs(r1.top - r2.top) > 0.5 ||
      Math.abs(r1.width - r2.width) > 0.5 ||
      Math.abs(r1.height - r2.height) > 0.5
    ) {
      return {
        ok: false,
        reason: "element is not stable",
        inSubframe: secondHit.inSubframe,
        localPoint: secondHit.localPoint,
        rect: secondHit.rect,
        complexTransform: secondHit.complexTransform,
        scrolled,
      };
    }
    return { ...secondHit, scrolled };
  }, { pos: position, requireEnabled, checkStability, scrollIfNeeded, requireLoopingMotion, watchMotion }, { timeout });
}

async function verifyAncestorFrames(page, locator, innerLocalPoint, { scrollIfNeeded = true, timeout } = {}) {
  let handle = null;
  try {
    handle = await locator.elementHandle({ timeout });
  } catch (error) {
    if (isStrictModeViolation(error) || error?.name === "TimeoutError") throw error;
    return { ok: false, reason: "unverifiable" };
  }
  if (!handle) return { ok: false, reason: "unverifiable" };
  try {
    let frame = await handle.ownerFrame();
    if (!frame) return { ok: false, reason: "unverifiable" };
    if (frame === page.mainFrame()) {
      return { ok: true, point: innerLocalPoint, scrolled: false };
    }
    let curPoint = { x: innerLocalPoint.x, y: innerLocalPoint.y };
    let anyScrolled = false;
    while (frame && frame !== page.mainFrame()) {
      const parent = frame.parentFrame();
      let frameEl = null;
      try {
        frameEl = await frame.frameElement();
      } catch {
        return { ok: false, reason: "unverifiable" };
      }
      try {
        if (!parent || !frameEl) return { ok: false, reason: "unverifiable" };
        const res = await frameEl.evaluate((el, { x, y, scrollIfNeeded }) => {
          const doc = el.ownerDocument || document;
          const win = doc.defaultView || window;
          const nextAncestor = (node) =>
            node.assignedSlot ||
            node.parentElement ||
            (node.parentNode?.nodeType === 1 ? node.parentNode : node.getRootNode?.().host || null);
          const includes = (ancestor, node) => {
            for (let cur = node; cur; cur = nextAncestor(cur)) {
              if (cur === ancestor) return true;
            }
            return false;
          };
          const viewportSize = () => {
            const rootEl = doc.compatMode === "CSS1Compat" ? doc.documentElement : doc.body;
            const vw = rootEl?.clientWidth > 0 ? Math.min(win.innerWidth, rootEl.clientWidth) : win.innerWidth;
            const vh = rootEl?.clientHeight > 0 ? Math.min(win.innerHeight, rootEl.clientHeight) : win.innerHeight;
            return { vw, vh };
          };
          const scrollPointIntoView = (localX, localY) => {
            let scrolled = false;
            const scrollEl = doc.scrollingElement || doc.documentElement;
            const isScrollableAxis = (overflow) => overflow === "auto" || overflow === "scroll" || overflow === "overlay";
            let isFixed = false;
            for (let cur = el; cur && cur.nodeType === 1; cur = nextAncestor(cur)) {
              const st = win.getComputedStyle(cur);
              if (st.position === "fixed") {
                isFixed = true;
                break;
              }
              if (cur === el) continue;
              if (cur === scrollEl || cur === doc.documentElement || (doc.compatMode !== "CSS1Compat" && cur === doc.body)) {
                break;
              }
              const canX = isScrollableAxis(st.overflowX) && cur.scrollWidth > cur.clientWidth + 0.5;
              const canY = isScrollableAxis(st.overflowY) && cur.scrollHeight > cur.clientHeight + 0.5;
              if (!canX && !canY) continue;
              const er = el.getBoundingClientRect();
              const ar = cur.getBoundingClientRect();
              const px = er.left + localX;
              const py = er.top + localY;
              const visLeft = ar.left + cur.clientLeft;
              const visTop = ar.top + cur.clientTop;
              const visRight = visLeft + cur.clientWidth;
              const visBottom = visTop + cur.clientHeight;
              if (canX && (px < visLeft + 1 || px > visRight - 1)) {
                const prev = cur.scrollLeft;
                cur.scrollLeft += px - (visLeft + cur.clientWidth / 2);
                if (Math.abs(cur.scrollLeft - prev) > 0.5) scrolled = true;
              }
              if (canY && (py < visTop + 1 || py > visBottom - 1)) {
                const prev = cur.scrollTop;
                cur.scrollTop += py - (visTop + cur.clientHeight / 2);
                if (Math.abs(cur.scrollTop - prev) > 0.5) scrolled = true;
              }
            }
            if (!isFixed) {
              const er = el.getBoundingClientRect();
              const px = er.left + localX;
              const py = er.top + localY;
              const { vw, vh } = viewportSize();
              const dx = (px < 1 || px > vw - 1) ? px - vw / 2 : 0;
              const dy = (py < 1 || py > vh - 1) ? py - vh / 2 : 0;
              if (dx !== 0 || dy !== 0) {
                const prevX = win.scrollX;
                const prevY = win.scrollY;
                win.scrollBy({ left: dx, top: dy, behavior: "instant" });
                if (Math.abs(win.scrollX - prevX) > 0.5 || Math.abs(win.scrollY - prevY) > 0.5) scrolled = true;
              }
            }
            return scrolled;
          };

          if (!el.isConnected) return { ok: false, reason: "detached" };
          const style = win.getComputedStyle(el);
          if (style.visibility === "hidden" || style.visibility === "collapse") {
            return { ok: false, reason: "hidden" };
          }
          if (style.pointerEvents === "none") {
            return { ok: false, reason: "covered" };
          }
          for (let cur = el; cur && cur.nodeType === 1; cur = nextAncestor(cur)) {
            const st = win.getComputedStyle(cur);
            const z = Number.parseFloat(st.zoom);
            if (Number.isFinite(z) && Math.abs(z - 1) > 1e-3) {
              return { ok: false, reason: "unverifiable" };
            }
            if (st.transform && st.transform !== "none") {
              try {
                const m = new DOMMatrix(st.transform);
                if (!m.is2D || Math.abs(m.b) > 1e-3 || Math.abs(m.c) > 1e-3) {
                  return { ok: false, reason: "unverifiable" };
                }
              } catch {
                return { ok: false, reason: "unverifiable" };
              }
            }
          }
          let rect = el.getBoundingClientRect();
          if (rect.width <= 0 || rect.height <= 0) return { ok: false, reason: "hidden" };
          const layoutW = el.offsetWidth;
          const layoutH = el.offsetHeight;
          if (layoutW <= 0 || layoutH <= 0) return { ok: false, reason: "hidden" };
          const bl = parseFloat(style.borderLeftWidth) || 0;
          const bt = parseFloat(style.borderTopWidth) || 0;
          const br = parseFloat(style.borderRightWidth) || 0;
          const bb = parseFloat(style.borderBottomWidth) || 0;
          const pl = parseFloat(style.paddingLeft) || 0;
          const pt = parseFloat(style.paddingTop) || 0;
          const pr = parseFloat(style.paddingRight) || 0;
          const pb = parseFloat(style.paddingBottom) || 0;
          const contentW = layoutW - bl - br - pl - pr;
          const contentH = layoutH - bt - bb - pt - pb;
          if (x < 0 || y < 0 || x >= contentW || y >= contentH) {
            return { ok: false, reason: "outside viewport" };
          }
          const scaleX = rect.width / layoutW;
          const scaleY = rect.height / layoutH;
          const ox = (bl + pl + x) * scaleX;
          const oy = (bt + pt + y) * scaleY;
          let scrolled = false;
          if (scrollIfNeeded) {
            scrolled = scrollPointIntoView(ox, oy);
            if (scrolled) {
              rect = el.getBoundingClientRect();
              if (rect.width <= 0 || rect.height <= 0) return { ok: false, reason: "hidden" };
            }
          }
          const cx = rect.left + ox;
          const cy = rect.top + oy;
          const { vw, vh } = viewportSize();
          if (cx < 0 || cy < 0 || cx >= vw || cy >= vh) {
            return { ok: false, reason: "outside viewport" };
          }
          let top = doc.elementFromPoint(cx, cy);
          while (top?.shadowRoot) {
            const inner = top.shadowRoot.elementFromPoint(cx, cy);
            if (!inner || inner === top) break;
            top = inner;
          }
          if (!top || (top !== el && !includes(el, top))) {
            return { ok: false, reason: "covered" };
          }
          return { ok: true, parentPoint: { x: cx, y: cy }, scrolled };
        }, { x: curPoint.x, y: curPoint.y, scrollIfNeeded });
        if (!res?.ok) return { ok: false, reason: res?.reason || "unverifiable" };
        if (res.scrolled) anyScrolled = true;
        curPoint = res.parentPoint;
      } catch (error) {
        if (error?.name === "TimeoutError") throw error;
        return { ok: false, reason: "unverifiable" };
      } finally {
        await frameEl?.dispose().catch(() => {});
      }
      frame = parent;
    }
    return { ok: true, point: curPoint, scrolled: anyScrolled };
  } catch (error) {
    if (isStrictModeViolation(error) || error?.name === "TimeoutError") throw error;
    return { ok: false, reason: "unverifiable" };
  } finally {
    await handle.dispose().catch(() => {});
  }
}

// Check actionability (visible, enabled, uncovered, stable) without dispatching
// DOM click/pointer events. Playwright's click({ trial: true }) dispatches a
// trusted click intercepted at document capture, which still hits window capture listeners.
async function waitForActionable(
  page,
  locator,
  { position, requireEnabled = true, remaining, stabilityBudget, checkStability = true } = {},
) {
  let unstableSince = null;
  let lastReason = "not actionable";

  for (let attempt = 0; ; attempt += 1) {
    const left = remaining.ms();
    if (left <= 0 || page.isClosed?.()) {
      throw new errors.TimeoutError(`Timed out waiting for actionable target (${lastReason}).`);
    }
    const stepTimeout = Math.min(left, 1000);
    let state = null;
    try {
      await locator.waitFor({ state: "visible", timeout: left });
      const evalTimeout = Math.max(1, Math.min(remaining.ms(), stepTimeout));
      state = await inspectInnerTarget(locator, {
        position,
        requireEnabled,
        checkStability,
        watchMotion: stabilityBudget !== undefined,
        scrollIfNeeded: true,
        timeout: evalTimeout,
      });
      // Always verify ancestor frames even when the inner target is animating/unstable
      // so an outer overlay or clipped viewport overrides "element is not stable".
      if (state.inSubframe && state.localPoint && (state.ok || state.reason === "element is not stable")) {
        const outerTimeout = Math.max(1, Math.min(remaining.ms(), 1000));
        const outer = await verifyAncestorFrames(page, locator, state.localPoint, {
          scrollIfNeeded: true,
          timeout: outerTimeout,
        });
        if (!outer.ok) {
          state = { ok: false, reason: outer.reason };
        }
      }
    } catch (error) {
      if (isStrictModeViolation(error)) throw error;
      if (error?.name === "TimeoutError") {
        if (remaining.ms() <= 0) {
          throw new errors.TimeoutError(`Timed out waiting for actionable target (${lastReason}).`);
        }
        state = { ok: false, reason: lastReason };
      } else {
        throw error;
      }
    }

    if (state.ok) return;
    lastReason = state.reason || "not actionable";
    if (lastReason === "element is not stable") {
      if (unstableSince === null) unstableSince = Date.now();
      if (stabilityBudget !== undefined && Date.now() - unstableSince >= stabilityBudget) {
        throw new errors.TimeoutError("Timed out waiting for actionable target (element is not stable).");
      }
    } else {
      unstableSince = null;
    }

    const after = remaining.ms();
    if (after <= 0 || page.isClosed?.()) {
      throw new errors.TimeoutError(`Timed out waiting for actionable target (${lastReason}).`);
    }
    await sleep(Math.min(after, attempt < 4 ? 25 : attempt < 12 ? 50 : 100));
  }
}

// Fail-closed multi-layer point verification required before any forced click on a
// moving/animated target: confirms the final dispatch coordinate hits the target
// through every frame layer and aligns with its compositor bounding box.
async function verifyTargetPointForForce(
  page,
  locator,
  { position, requireLoopingMotion = false, remaining } = {},
) {
  const verifyOnce = async (scrollIfNeeded) => {
    const inner = await inspectInnerTarget(locator, {
      position,
      requireEnabled: true,
      checkStability: false,
      scrollIfNeeded,
      requireLoopingMotion,
      timeout: Math.max(1, remaining.ms()),
    });
    if (!inner?.ok) return { ok: false, reason: inner?.reason || "unverifiable" };
    if (position && inner.complexTransform) return { ok: false, reason: "unverifiable" };
    let mainPoint = inner.localPoint;
    let scrolled = Boolean(inner.scrolled);
    if (inner.inSubframe) {
      const outer = await verifyAncestorFrames(page, locator, inner.localPoint, {
        scrollIfNeeded,
        timeout: Math.max(1, remaining.ms()),
      });
      if (!outer.ok) return { ok: false, reason: outer.reason };
      mainPoint = outer.point;
      scrolled = scrolled || Boolean(outer.scrolled);
    }
    return { ok: true, mainPoint, scrolled };
  };

  try {
    // Frame checks involve several browser round trips. If the verified point
    // has gone stale, sample all layers again before sending any mouse input.
    for (let sample = 0; sample < 3 && remaining.ms() > 0; sample++) {
      const check = await verifyOnce(sample === 0);
      if (!check.ok) return check;
      if (check.scrolled) continue;
      const box = await locator.boundingBox({ timeout: Math.max(1, remaining.ms()) });
      if (!box || box.width <= 0 || box.height <= 0) break;
      const { x, y } = check.mainPoint;
      if (!Number.isFinite(x) || !Number.isFinite(y)) break;
      if (x < box.x || x >= box.x + box.width || y < box.y || y >= box.y + box.height) continue;
      return { ok: true, point: position ? { x, y } : { x, y, bounds: box } };
    }
    return { ok: false, reason: "unverifiable" };
  } catch (error) {
    if (isStrictModeViolation(error)) throw strictTargetAmbiguousError();
    return { ok: false, reason: "unverifiable" };
  }
}

async function clickMovingTarget(page, locator, { position, remaining, isDouble }) {
  // Observe the original element before taking the final coordinates. A successful
  // mouse command alone can mean the release landed on the page behind it.
  const observer = await locator.evaluateHandle((el, double) => {
    let clicks = 0;
    let doubled = false;
    const observe = (event) => {
      if (!event.isTrusted) return;
      if (event.type === "click") clicks++;
      else doubled = true;
    };
    el.addEventListener("click", observe, true);
    if (double) el.addEventListener("dblclick", observe, true);
    return () => {
      el.removeEventListener("click", observe, true);
      el.removeEventListener("dblclick", observe, true);
      return double ? clicks === 2 && doubled : clicks === 1;
    };
  }, isDouble, { timeout: remaining() });
  let confirmed;
  let point;
  try {
    const check = await verifyTargetPointForForce(page, locator, { position, remaining });
    if (!check.ok) {
      throw new errors.TimeoutError(`Timed out waiting for actionable target (${check.reason}).`);
    }
    point = check.point;
    // Send press and release together so a small moving target cannot drift
    // away during the normal presentation delay.
    await page.mouse.click(point.x, point.y, { clickCount: isDouble ? 2 : 1 });
  } catch (error) {
    if (point) {
      error.clickAttempted = true;
      error.actionMayHaveExecuted = true;
    }
    throw error;
  } finally {
    confirmed = await observer.evaluate(finish => finish()).catch(() => false);
    await observer.dispose().catch(() => {});
  }
  if (!confirmed) {
    throw commandError("STEP_FAILED", "Could not confirm the click on the moving target. Check the page before retrying.", {
      safeMessage: true, clickAttempted: true, actionMayHaveExecuted: true,
    });
  }
  return point;
}

export async function moveAndClick(page, locator, pause = 700, timeout = 20000, { clickCount = 1, position } = {}) {
  return runWithStrictGuard(async () => {
    const isDouble = clickCount === 2;
    const remaining = createDeadline(timeout, isDouble ? "dblclick" : "click");
    const performClick = (opts) => (isDouble ? locator.dblclick({ delay: 50, position, ...opts }) : locator.click({ delay: 70, position, ...opts }));
    let pointerInteracted = false;

    try {
      let unstable;
      try {
        await waitForActionable(page, locator, {
          position,
          requireEnabled: true,
          remaining,
          stabilityBudget: Math.min(remaining(), 1500),
        });
      } catch (error) {
        if (error?.name === "TimeoutError" && /element is not stable/i.test(String(error.message || ""))) {
          unstable = error;
        } else {
          throw error;
        }
      }

      let loopingMotion = false;
      if (!unstable) {
        await approachTarget(page, locator, position, remaining, {
          onMove: () => { pointerInteracted = true; },
          reserveMs: isDouble ? 140 : 120,
        });
        const settle = remaining.ms() > 300 ? Math.min(40, remaining.ms() / 8) : 0;
        if (settle > 0) await page.waitForTimeout(settle);
        const motionCheck = await verifyTargetPointForForce(page, locator, {
          position,
          requireLoopingMotion: true,
          remaining,
        });
        loopingMotion = motionCheck.ok;
        if (!loopingMotion) {
          try {
            await waitForActionable(page, locator, {
              position,
              requireEnabled: true,
              remaining,
              checkStability: remaining.ms() >= 250,
              stabilityBudget: Math.min(remaining(), 1500),
            });
          } catch (error) {
            if (error?.name === "TimeoutError" && /element is not stable/i.test(String(error.message || ""))) {
              unstable = error;
            } else {
              throw error;
            }
          }
        }
      } else {
        // Target is already continuously animating before pointer move: verify all
        // frame layers first, then approach so hover/mouseenter listeners still run
        // before the final pre-dispatch check.
        const preCheck = await verifyTargetPointForForce(page, locator, { position, remaining });
        if (!preCheck.ok) {
          throw new errors.TimeoutError(`Timed out waiting for actionable target (${preCheck.reason}).`);
        }
        await approach(page, preCheck.point.x, preCheck.point.y, remaining, {
          onMove: () => { pointerInteracted = true; },
          reserveMs: isDouble ? 140 : 120,
        });
        const settle = remaining.ms() > 300 ? Math.min(40, remaining.ms() / 8) : 0;
        if (settle > 0) await page.waitForTimeout(settle);
      }

      let point;
      if (loopingMotion || unstable) {
        point = await clickMovingTarget(page, locator, { position, remaining, isDouble });
      } else {
        point = await measureTarget(locator, position, remaining);
        // A click can time out while waiting for navigation after the server has
        // accepted the submission. Give it the remaining budget and dispatch once.
        const timeoutMs = remaining();
        try {
          await performClick({ force: false, timeout: timeoutMs });
        } catch (error) {
          if ((!isStrictModeViolation(error) || pointerInteracted) && error && typeof error === "object") {
            if (!isStrictModeViolation(error)) error.clickAttempted = true;
            error.actionMayHaveExecuted = true;
          }
          throw error;
        }
      }
      try {
        await page.waitForTimeout(pause);
      } catch (error) {
        if (error && typeof error === "object") error.actionExecuted = true;
        throw error;
      }

      pointerPositions.set(page, point);
      return point;
    } catch (error) {
      if (pointerInteracted && error && typeof error === "object" && !error.actionExecuted) {
        error.actionMayHaveExecuted = true;
      }
      throw error;
    }
  });
}

export function moveAndDblClick(page, locator, pause = 700, timeout = 20000, position) {
  return moveAndClick(page, locator, pause, timeout, { clickCount: 2, position });
}

const TYPE_CHAR_DELAY_MS = 45;
const US_ASCII_KEY_CHAR = /^[\x20-\x7e\r\n]$/;

function typeFocusLostError() {
  return commandError("STEP_FAILED", "Type target lost focus before typing finished.", { safeMessage: true });
}

async function isTypeTargetFocused(page, targetFrame, controlHandle) {
  if (page.isClosed?.() || targetFrame.isDetached?.()) return false;
  try {
    let frame = page.mainFrame();
    while (frame && frame !== targetFrame) {
      const handle = await frame.evaluateHandle(() => {
        let el = document.activeElement;
        while (el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement;
        return el === document.body || el === document.documentElement ? null : el;
      });
      try {
        const element = handle.asElement();
        if (!element) return false;
        const nextFrame = await element.contentFrame();
        if (!nextFrame) return false;
        frame = nextFrame;
      } finally {
        await handle.dispose().catch(() => {});
      }
    }
    if (frame !== targetFrame) return false;

    return await controlHandle.evaluate((el) => {
      if (!el.isConnected) return false;
      if (el.matches?.(":disabled") || el.readOnly) return false;
      if (el.closest?.('[aria-disabled="true" i]')) return false;
      if (el.tagName !== "INPUT" && el.tagName !== "TEXTAREA" && !el.isContentEditable) return false;
      const doc = el.ownerDocument;
      let active = doc.activeElement;
      while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
      if (!active) return false;
      if (active === el) return true;
      if (active === doc.body || active === doc.documentElement) return false;
      return Boolean(el.isContentEditable) && el.contains(active) && Boolean(active.isContentEditable);
    });
  } catch {
    return false;
  }
}

async function installTypeGuards(page, targetFrame, controlHandle) {
  const targetGuard = await controlHandle.evaluateHandle((el) => {
    let blocked = false;
    let targetReceivedInput = false;

    const isExpectedTarget = (event) => {
      const path = typeof event.composedPath === "function" ? event.composedPath() : [];
      const raw = path[0] || event.target;
      const target = raw?.nodeType === 1 ? raw : raw?.parentElement;
      if (!target) return false;
      if (target === el) return true;
      return Boolean(el.isContentEditable) && el.contains(target) && Boolean(target.isContentEditable);
    };

    const onBeforeInput = (event) => {
      if (isExpectedTarget(event)) {
        targetReceivedInput = true;
        return;
      }
      blocked = true;
      event.preventDefault();
      event.stopImmediatePropagation();
    };

    const onKeyPress = (event) => {
      if (isExpectedTarget(event)) return;
      blocked = true;
      event.preventDefault();
      event.stopImmediatePropagation();
    };

    const onKeyUp = (event) => {
      if (!blocked || isExpectedTarget(event)) return;
      event.preventDefault();
      event.stopImmediatePropagation();
    };

    window.addEventListener("beforeinput", onBeforeInput, true);
    window.addEventListener("keypress", onKeyPress, true);
    window.addEventListener("keyup", onKeyUp, true);

    return {
      beginChar() {
        targetReceivedInput = false;
      },
      read() {
        return { blocked, targetReceivedInput };
      },
      dispose() {
        window.removeEventListener("beforeinput", onBeforeInput, true);
        window.removeEventListener("keypress", onKeyPress, true);
        window.removeEventListener("keyup", onKeyUp, true);
      },
    };
  });

  const otherGuards = [];
  try {
    for (const frame of page.frames()) {
      if (frame === targetFrame || frame.isDetached?.()) continue;
      const guard = await frame.evaluateHandle(() => {
        let blocked = false;
        const block = (event) => {
          blocked = true;
          event.preventDefault();
          event.stopImmediatePropagation();
        };
        const onKeyUp = (event) => {
          if (!blocked) return;
          event.preventDefault();
          event.stopImmediatePropagation();
        };
        window.addEventListener("beforeinput", block, true);
        window.addEventListener("keypress", block, true);
        window.addEventListener("keyup", onKeyUp, true);
        return {
          read() {
            return { blocked };
          },
          dispose() {
            window.removeEventListener("beforeinput", block, true);
            window.removeEventListener("keypress", block, true);
            window.removeEventListener("keyup", onKeyUp, true);
          },
        };
      }).catch(() => null);
      if (guard) otherGuards.push(guard);
    }
  } catch (error) {
    await targetGuard.evaluate((g) => g.dispose()).catch(() => {});
    await targetGuard.dispose().catch(() => {});
    for (const guard of otherGuards) {
      await guard.evaluate((g) => g.dispose()).catch(() => {});
      await guard.dispose().catch(() => {});
    }
    throw error;
  }

  return {
    async beginChar() {
      try {
        await targetGuard.evaluate((g) => g.beginChar());
        return true;
      } catch {
        return false;
      }
    },
    async read() {
      let targetState;
      try {
        targetState = await targetGuard.evaluate((g) => g.read());
      } catch {
        return { blocked: false, targetReceivedInput: false, lost: true };
      }
      let blocked = Boolean(targetState.blocked);
      if (!blocked) {
        for (const guard of otherGuards) {
          const state = await guard.evaluate((g) => g.read()).catch(() => null);
          if (state?.blocked) {
            blocked = true;
            break;
          }
        }
      }
      return { blocked, targetReceivedInput: Boolean(targetState.targetReceivedInput), lost: false };
    },
    async dispose() {
      await targetGuard.evaluate((g) => g.dispose()).catch(() => {});
      await targetGuard.dispose().catch(() => {});
      for (const guard of otherGuards) {
        await guard.evaluate((g) => g.dispose()).catch(() => {});
        await guard.dispose().catch(() => {});
      }
    },
  };
}

export async function clickAndType(page, locator, text, pause = 500, timeout = 20000) {
  return runWithStrictGuard(async () => {
    const remaining = createDeadline(timeout, "input");
    let pointerInteracted = false;

    try {
      // A floating label can cover the center of its own input. First scroll the
      // target point into view across all frame layers without Playwright's center
      // scroll on tall iframes, then aim at exposed padding if available.
      await waitForActionable(page, locator, { requireEnabled: true, remaining });
      const position = await locator.evaluate(el => {
        const box = el.getBoundingClientRect();
        const hit = (x, y) => el.ownerDocument.elementFromPoint(box.left + x, box.top + y);
        if (hit(box.width / 2, box.height / 2)?.closest("label")?.control !== el) return;
        const style = getComputedStyle(el);
        for (const [fx, fy] of [[0.5, 0.8], [0.8, 0.5], [0.2, 0.5], [0.5, 0.2]]) {
          const x = box.width * fx, y = box.height * fy;
          if (hit(x, y) === el) return { x: x - parseFloat(style.borderLeftWidth), y: y - parseFloat(style.borderTopWidth) };
        }
      }, undefined, { timeout: remaining() });
      if (position) {
        await waitForActionable(page, locator, { position, requireEnabled: true, remaining });
      }
      await approachTarget(page, locator, position, remaining, {
        onMove: () => { pointerInteracted = true; },
        reserveMs: 120,
      });
      await waitForActionable(page, locator, {
        position,
        requireEnabled: true,
        remaining,
        checkStability: remaining.ms() >= 250,
      });
      const point = await measureTarget(locator, position, remaining);
      pointerPositions.set(page, point);
      const clickTimeout = remaining();
      try {
        await locator.click({ position, timeout: clickTimeout });
      } catch (error) {
        if ((!isStrictModeViolation(error) || pointerInteracted) && error && typeof error === "object") {
          if (!isStrictModeViolation(error)) error.clickAttempted = true;
          error.actionMayHaveExecuted = true;
        }
        throw error;
      }
      try {
        await page.waitForTimeout(80);

        const postClickTimeout = Math.max(remaining.ms(), 2000);
        await locator.fill("", { timeout: postClickTimeout });
        const value = String(text ?? "");
        if (value.length > 0) {
          const rawHandle = await locator.elementHandle({ timeout: postClickTimeout });
          if (!rawHandle) throw typeFocusLostError();
          let controlHandle = null;
          try {
            const resolved = await rawHandle.evaluateHandle((el) => (el.tagName === "LABEL" && el.control ? el.control : el));
            controlHandle = resolved.asElement();
            if (!controlHandle) {
              await resolved.dispose().catch(() => {});
              throw typeFocusLostError();
            }
          } finally {
            await rawHandle.dispose().catch(() => {});
          }
          try {
            const targetFrame = await controlHandle.ownerFrame();
            if (!targetFrame) throw typeFocusLostError();
            const guards = await installTypeGuards(page, targetFrame, controlHandle);
            try {
              for (const char of value) {
                if (!(await guards.beginChar())) throw typeFocusLostError();
                if (US_ASCII_KEY_CHAR.test(char)) {
                  if (!(await isTypeTargetFocused(page, targetFrame, controlHandle))) throw typeFocusLostError();
                  await page.keyboard.type(char, { delay: TYPE_CHAR_DELAY_MS });
                } else {
                  // Playwright waits before insertText for non-US-layout characters.
                  // Wait first so focus is verified immediately before insertion.
                  await page.waitForTimeout(TYPE_CHAR_DELAY_MS);
                  if (!(await isTypeTargetFocused(page, targetFrame, controlHandle))) throw typeFocusLostError();
                  await page.keyboard.type(char);
                }
                const state = await guards.read();
                if (state.lost || state.blocked) throw typeFocusLostError();
                if (!state.targetReceivedInput && !(await isTypeTargetFocused(page, targetFrame, controlHandle))) {
                  throw typeFocusLostError();
                }
              }
            } finally {
              await guards.dispose();
            }
          } finally {
            await controlHandle.dispose().catch(() => {});
          }
        }
        await page.waitForTimeout(pause);
      } catch (error) {
        if (error && typeof error === "object") error.actionExecuted = true;
        throw error;
      }

      return point;
    } catch (error) {
      if (pointerInteracted && error && typeof error === "object" && !error.actionExecuted) {
        error.actionMayHaveExecuted = true;
      }
      throw error;
    }
  });
}

export async function dragBy(page, locator, dx, dy = 0, steps = 24, pause = 600, timeout = 20000, { from, waypoints } = {}) {
  return runWithStrictGuard(async () => {
    const remaining = createDeadline(timeout, "drag");
    let pointerInteracted = false;

    try {
      await waitForActionable(page, locator, { position: from, requireEnabled: false, remaining });
      await approachTarget(page, locator, from, remaining, {
        onMove: () => { pointerInteracted = true; },
        reserveMs: 120,
      });
      await waitForActionable(page, locator, {
        position: from,
        requireEnabled: false,
        remaining,
        checkStability: remaining.ms() >= 250,
      });
      const { x, y } = await measureTarget(locator, from, remaining);
      const endX = x + Number(dx || 0);
      const endY = y + Number(dy || 0);

      await page.mouse.move(x, y);
      await page.waitForTimeout(100);
      try {
        await page.mouse.down();
      } catch (error) {
        if (error && typeof error === "object") error.actionMayHaveExecuted = true;
        throw error;
      }
      let dragFailed = false;
      try {
        await page.waitForTimeout(80);
        for (const point of waypoints ?? []) {
          await page.mouse.move(x + point.x, y + point.y);
        }
        await page.mouse.move(endX, endY, { steps: waypoints?.length ? 1 : Number(steps || 24) });
        pointerPositions.set(page, { x: endX, y: endY });
        await page.waitForTimeout(120);
      } catch (error) {
        dragFailed = true;
        if (error && typeof error === "object") error.actionExecuted = true;
        throw error;
      } finally {
        try {
          await page.mouse.up();
        } catch (upError) {
          if (!dragFailed) {
            if (upError && typeof upError === "object") upError.actionExecuted = true;
            throw upError;
          }
        }
      }
      try {
        await page.waitForTimeout(pause);
      } catch (error) {
        if (error && typeof error === "object") error.actionExecuted = true;
        throw error;
      }

      return { x: endX, y: endY };
    } catch (error) {
      if (pointerInteracted && error && typeof error === "object" && !error.actionExecuted) {
        error.actionMayHaveExecuted = true;
      }
      throw error;
    }
  });
}

async function waitForSelectOption(page, locator, target, remaining) {
  for (let attempt = 0; ; attempt += 1) {
    const left = remaining.ms();
    if (left <= 0) return null;
    let matched = null;
    try {
      matched = await locator.evaluate((el, raw) => {
        if (el.tagName !== "SELECT") return null;
        const all = [...el.options];
        const opts = all.filter((o) => !o.matches(":disabled"));
        const byValue = opts.find((o) => o.value === raw);
        if (byValue) return { value: byValue.value };
        const byLabel = opts.find((o) => (o.label || o.textContent || "").trim() === raw);
        if (byLabel) {
          const uniqueValue = all.filter((o) => o.value === byLabel.value).length === 1;
          return uniqueValue ? { value: byLabel.value } : { label: byLabel.label };
        }
        return null;
      }, target, { timeout: Math.min(left, 1000) });
    } catch (error) {
      if (isStrictModeViolation(error)) throw strictTargetAmbiguousError();
      matched = null;
    }
    if (matched) return { option: matched, waited: attempt > 0 };
    const after = remaining.ms();
    if (after <= 0 || page.isClosed?.()) return null;
    await sleep(Math.min(after, attempt < 4 ? 25 : attempt < 12 ? 50 : 100));
  }
}

export async function selectOption(page, locator, value, pause = 500, timeout = 20000) {
  return runWithStrictGuard(async () => {
    const remaining = createDeadline(timeout, "select");
    let pointerInteracted = false;

    try {
      await waitForActionable(page, locator, { requireEnabled: true, remaining });

      const target = String(value ?? "");
      const matched = await waitForSelectOption(page, locator, target, remaining);
      if (!matched) {
        throw commandError("TARGET_NOT_FOUND", "Could not find a matching option for select step.", { safeMessage: true });
      }

      if (matched.waited) {
        await waitForActionable(page, locator, { requireEnabled: true, remaining });
      }
      const prePoint = await measureTarget(locator, undefined, remaining);
      await approach(page, prePoint.x, prePoint.y, remaining, {
        onMove: () => { pointerInteracted = true; },
        reserveMs: 120,
      });
      await page.waitForTimeout(Math.min(100, remaining() / 2));
      await waitForActionable(page, locator, {
        requireEnabled: true,
        remaining,
        checkStability: remaining.ms() >= 250,
      });
      const point = await measureTarget(locator, undefined, remaining);
      const selectTimeout = remaining();
      try {
        await locator.selectOption(matched.option, { timeout: selectTimeout });
      } catch (error) {
        if ((!isStrictModeViolation(error) || pointerInteracted) && error && typeof error === "object") {
          error.actionMayHaveExecuted = true;
        }
        throw error;
      }
      pointerPositions.set(page, point);
      try {
        await page.waitForTimeout(pause);
      } catch (error) {
        if (error && typeof error === "object") error.actionExecuted = true;
        throw error;
      }
      return point;
    } catch (error) {
      if (pointerInteracted && error && typeof error === "object" && !error.actionExecuted) {
        error.actionMayHaveExecuted = true;
      }
      throw error;
    }
  });
}

export async function hover(page, locator, pause = 500, timeout = 20000) {
  return runWithStrictGuard(async () => {
    const remaining = createDeadline(timeout, "hover");
    let pointerInteracted = false;

    try {
      await waitForActionable(page, locator, { requireEnabled: false, remaining });
      await approachTarget(page, locator, undefined, remaining, {
        onMove: () => { pointerInteracted = true; },
        reserveMs: 80,
      });
      const point = await measureTarget(locator, undefined, remaining);
      await locator.hover({ timeout: remaining() });
      try {
        await page.waitForTimeout(pause);
      } catch (error) {
        if (error && typeof error === "object") error.actionExecuted = true;
        throw error;
      }
      return point;
    } catch (error) {
      if (pointerInteracted && error && typeof error === "object" && !error.actionExecuted) {
        error.actionMayHaveExecuted = true;
      }
      throw error;
    }
  });
}

export async function loginAndSave(url, {
  proxy,
  viewport,
  browser: browserMode,
  statePath = path.resolve("auth.json"),
} = {}) {
  const browser = await launchBrowser({ headless: false, proxy, browser: browserMode });
  try {
    const context = await newContext(browser, { viewport });
    const page = await context.newPage();
    await navigate(page, url, { allowAuthErrors: true });
    console.log("\nA browser window is open. Log in, then come back here.");
    await waitForEnter("Press Enter when you are logged in... ");
    await context.storageState({ path: statePath });
    console.log(`Saved login state to ${statePath}\n`);
    await context.close();
    return statePath;
  } finally {
    await browser.close();
  }
}
