import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, copyFile, mkdir, rename, rm } from "node:fs/promises";
import path from "node:path";
import { chromium, errors } from "playwright";
import { getFfmpegPath } from "./ffmpeg.mjs";
import { navigate } from "./navigation.mjs";
import { commandError } from "./report.mjs";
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

/**
 * Draws a fake cursor + click ripple on top of the page, so the recording
 * looks like a human is using it.
 */
export async function installCursor(page, { accent = "#6c5ce7" } = {}) {
  const rippleBg = accentRgba(accent, 0.35);
  const rippleBorder = accentRgba(accent, 0.85);
  await page.addInitScript(function installFrameCursor(colors) {
    const { rippleBg, rippleBorder } = colors;
    const probe = "__tabretake_cursor_listener_probe";
    const listenersInstalled = () => !document.dispatchEvent(new Event(probe, { cancelable: true }));
    if (listenersInstalled()) return;
    document.addEventListener(probe, (event) => event.preventDefault());
    const observeReset = new MutationObserver(() => {
      if (listenersInstalled()) return;
      observeReset.disconnect();
      installFrameCursor(colors);
    });
    observeReset.observe(document, { childList: true });

    // Every frame draws its own cursor: once the pointer is over an iframe the
    // top document stops receiving mousemove/mousedown, so a single top-level
    // cursor would freeze at the frame border. Each frame hides its ancestors
    // (via postMessage, which also works cross-origin) and shows its own.
    const isTopFrame = window === window.top;

    const CSS = `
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
    cursor.innerHTML = `
      <svg width="22" height="22" viewBox="0 0 24 24" fill="none">
        <path d="M4 2L20.5 12.2L12.6 13.7L9.1 21.2L4 2Z"
              fill="#fff" stroke="#111" stroke-width="1.4" stroke-linejoin="round"/>
      </svg>`;

    const move = (x, y) => {
      cursor.style.transform = `translate(${x - 2}px, ${y - 2}px)`;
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
      if (isTopFrame) show(0);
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
          { transform: "translate(-50%,-50%) scale(.2)", opacity: 1 },
          { transform: "translate(-50%,-50%) scale(2.8)", opacity: 0 },
        ],
        { duration: 520, easing: "cubic-bezier(.2,.8,.2,1)" },
      );
      setTimeout(() => r.remove(), 560);
    };

    const activity = (e) => {
      if (cursor.style.opacity !== "1") hideAncestors();
      show(e.buttons);
      move(e.clientX, e.clientY);
    };
    window.addEventListener("mousemove", activity, true);
    window.addEventListener("mouseup", activity, true);
    window.addEventListener("mousedown", (e) => {
      activity(e);
      ripple(e.clientX, e.clientY);
    }, true);
    // relatedTarget is null when the pointer leaves this document entirely,
    // i.e. it moved into an ancestor or sibling frame.
    window.addEventListener("mouseout", (e) => {
      if (!e.relatedTarget) hide();
    }, true);
  }, { rippleBg, rippleBorder });
}

export function resolveScope(page, frame) {
  if (!frame) return page;
  const frames = Array.isArray(frame) ? frame : [frame];
  return frames.reduce((scope, selector) => scope.frameLocator(selector), page);
}

function stripSelectorStrings(selector) {
  return String(selector || "").replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g, '""');
}

function hasPositionalNthSelector(selector) {
  const stripped = stripSelectorStrings(selector);
  return (
    /:(?:nth-child|nth-of-type|nth-last-child|nth-last-of-type|nth-match)\s*\(/i.test(stripped) ||
    /(?:^|>>)\s*nth\s*=/i.test(stripped)
  );
}

function strictTargetAmbiguousError(
  message = "Multiple visible targets match this strictTarget step. Narrow the locator or add a stable within item selector.",
) {
  return commandError("TARGET_AMBIGUOUS", message);
}

function isStrictModeViolation(error) {
  return /strict mode violation/i.test(String(error?.message || error || ""));
}

async function runWithStrictGuard(fn) {
  try {
    return await fn();
  } catch (error) {
    if (isStrictModeViolation(error)) throw strictTargetAmbiguousError();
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
  if (step.strictTarget) return buildStrictLocatorCandidates(page, step);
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
  if (step.strictTarget) {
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

export async function resolveLocator(page, step, { timeout } = {}) {
  const budget = Math.max(0, Number(timeout ?? step.timeout ?? 0));
  const deadline = Date.now() + budget;

  if ("within" in step) {
    const fail = () => commandError("TARGET_AMBIGUOUS", "Cannot identify one list item and control. Set within to a stable item selector and check the control inside it.");
    if (!step.within) throw fail();
    if (step.strictTarget && (hasPositionalNthSelector(step.within) || hasPositionalNthSelector(step.selector))) {
      throw fail();
    }
    const scope = resolveScope(page, step.frame);
    const item = scope.locator(step.within).filter({ visible: true });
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
  if (/(?:^|>\s*)(?:li|tr)(?:\.[\w-]+)*:nth-of-type\(\d+\)/i.test(step.selector || "")) {
    throw commandError("TARGET_AMBIGUOUS", "This story identifies a list item by its position. Recapture the step or specify within and a control relative to it.");
  }
  if (step.strictTarget) {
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
    throw Object.assign(new Error("Could not find a visible element for this step."), { code: "TARGET_NOT_FOUND" });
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

  throw Object.assign(new Error("Could not find a visible element for this step."), { code: "TARGET_NOT_FOUND" });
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

// Trial clicks and hovers move the real pointer too. Approach the target
// before those checks, pacing by elapsed time even on slow WebGL pages.
async function approach(page, x, y, remaining) {
  const from = pointerPositions.get(page);
  const distance = from ? Math.hypot(x - from.x, y - from.y) : 0;
  const duration = Math.min(440, 180 + distance * 0.24, remaining() / 2);
  if (distance > 4 && duration >= 60) {
    const start = performance.now();
    for (let step = 1; ; step++) {
      const wait = start + step * (1000 / 60) - performance.now();
      if (wait > 0) await page.waitForTimeout(wait);
      const t = (performance.now() - start) / duration;
      if (t >= 1) break;
      const ease = t * t * (3 - 2 * t);
      await page.mouse.move(from.x + (x - from.x) * ease, from.y + (y - from.y) * ease);
    }
  }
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

async function approachTarget(page, locator, position, remaining) {
  await locator.scrollIntoViewIfNeeded({ timeout: remaining() });
  const point = await measureTarget(locator, position, remaining);
  await approach(page, point.x, point.y, remaining);
  return point;
}

// A trial can catch two identical frames of a looping hover transform.
// Check before dispatch: retrying the actual click could submit twice.
async function canClickMovingTarget(locator, position, unstable, timeout) {
  return locator.evaluate((el, { pos, unstable }) => {
    if (!unstable) {
      // Qualify :hover so non-links also match in quirks mode.
      const moving = el.matches(":scope:hover") && el.getAnimations().some(animation =>
        animation.playState === "running" && animation.effect?.getTiming().iterations === Infinity &&
        animation.effect.getKeyframes().some(frame =>
          frame.transform || frame.translate || frame.rotate || frame.scale));
      if (!moving) return false;
    }
    if (!el.isConnected || el.matches(":disabled") || el.closest('[aria-disabled="true" i]')) return false;
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return false;
    const style = getComputedStyle(el);
    const x = pos ? pos.x + parseFloat(style.borderLeftWidth) : r.width / 2;
    const y = pos ? pos.y + parseFloat(style.borderTopWidth) : r.height / 2;
    const top = el.ownerDocument.elementFromPoint(r.left + x, r.top + y);
    return Boolean(top && el.contains(top));
  }, { pos: position, unstable }, { timeout }).catch((error) => {
    if (isStrictModeViolation(error)) throw strictTargetAmbiguousError();
    return false;
  });
}

export async function moveAndClick(page, locator, pause = 700, timeout = 20000, { clickCount = 1, position } = {}) {
  return runWithStrictGuard(async () => {
    const isDouble = clickCount === 2;
    const remaining = createDeadline(timeout, isDouble ? "dblclick" : "click");
    const performClick = (opts) => (isDouble ? locator.dblclick({ delay: 50, position, ...opts }) : locator.click({ delay: 70, position, ...opts }));

    // With no previous pointer position there is no path to animate. Let
    // Playwright wait for the initial target before moving the pointer.
    const hasOrigin = pointerPositions.has(page);
    if (hasOrigin) {
      await locator.waitFor({ state: "visible", timeout: remaining() });
      await approachTarget(page, locator, position, remaining);
    } else {
      await locator.click({ trial: true, position, timeout: remaining() });
    }
    // Retry only trial checks. Moving onto the target can start a hover animation.
    let unstable;
    try {
      await locator.click({ trial: true, position, timeout: Math.min(remaining(), 1500) });
    } catch (error) {
      if (error?.name !== "TimeoutError") throw error;
      if (!/element is not stable/i.test(String(error.message || ""))) {
        await locator.click({ trial: true, position, timeout: remaining() });
      } else {
        unstable = error;
      }
    }
    if (!unstable) await page.waitForTimeout(Math.min(40, remaining() / 4));
    const force = await canClickMovingTarget(locator, position, Boolean(unstable), remaining());
    if (unstable && !force) throw unstable;
    const point = await measureTarget(locator, position, remaining);
    // A click can time out while waiting for navigation after the server has
    // accepted the submission. Give it the remaining budget and dispatch once.
    const timeoutMs = remaining();
    try {
      await performClick({ force, timeout: timeoutMs });
    } catch (error) {
      if (error?.name === "TimeoutError") error.clickAttempted = true;
      throw error;
    }
    await page.waitForTimeout(pause);

    pointerPositions.set(page, point);
    return point;
  });
}

export function moveAndDblClick(page, locator, pause = 700, timeout = 20000, position) {
  return moveAndClick(page, locator, pause, timeout, { clickCount: 2, position });
}

const TYPE_CHAR_DELAY_MS = 45;
const US_ASCII_KEY_CHAR = /^[\x20-\x7e\r\n]$/;

function typeFocusLostError() {
  return commandError("STEP_FAILED", "Type target lost focus before typing finished.");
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

    // A floating label can cover the center of its own input. Aim at exposed
    // padding if available and keep Playwright's normal actionability checks.
    await locator.scrollIntoViewIfNeeded({ timeout: remaining() });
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
    await approachTarget(page, locator, position, remaining);
    await locator.click({ position, trial: true, timeout: remaining() });
    const point = await measureTarget(locator, position, remaining);
    pointerPositions.set(page, point);
    await locator.click({ position, timeout: remaining() });
    await page.waitForTimeout(80);

    await locator.fill("", { timeout: remaining() });
    const value = String(text ?? "");
    if (value.length > 0) {
      const rawHandle = await locator.elementHandle({ timeout: remaining() });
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

    return point;
  });
}

export async function dragBy(page, locator, dx, dy = 0, steps = 24, pause = 600, timeout = 20000, { from, waypoints } = {}) {
  return runWithStrictGuard(async () => {
    const remaining = createDeadline(timeout, "drag");

    await locator.waitFor({ state: "visible", timeout: remaining() });
    await approachTarget(page, locator, from, remaining);
    await locator.hover({ trial: true, position: from, timeout: remaining() });
    const { x, y } = await measureTarget(locator, from, remaining);
    const endX = x + Number(dx || 0);
    const endY = y + Number(dy || 0);

    await page.mouse.move(x, y);
    await page.waitForTimeout(100);
    await page.mouse.down();
    try {
      await page.waitForTimeout(80);
      for (const point of waypoints ?? []) {
        await page.mouse.move(x + point.x, y + point.y);
      }
      await page.mouse.move(endX, endY, { steps: waypoints?.length ? 1 : Number(steps || 24) });
      pointerPositions.set(page, { x: endX, y: endY });
      await page.waitForTimeout(120);
    } finally {
      await page.mouse.up();
    }
    await page.waitForTimeout(pause);

    return { x: endX, y: endY };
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
    const hasOrigin = pointerPositions.has(page);
    if (hasOrigin) {
      await locator.waitFor({ state: "visible", timeout: remaining() });
      await approachTarget(page, locator, undefined, remaining);
    }
    await locator.click({ trial: true, timeout: remaining() });

    const target = String(value ?? "");
    const matched = await waitForSelectOption(page, locator, target, remaining);
    if (!matched) {
      throw Object.assign(new Error("Could not find a matching option for select step."), { code: "TARGET_NOT_FOUND" });
    }

    if (matched.waited) {
      await locator.click({ trial: true, timeout: remaining() });
    }
    const prePoint = await measureTarget(locator, undefined, remaining);
    await approach(page, prePoint.x, prePoint.y, remaining);
    await page.waitForTimeout(Math.min(100, remaining() / 2));
    await locator.click({ trial: true, timeout: remaining() });
    const point = await measureTarget(locator, undefined, remaining);
    await locator.selectOption(matched.option, { timeout: remaining() });
    pointerPositions.set(page, point);
    await page.waitForTimeout(pause);
    return point;
  });
}

export async function hover(page, locator, pause = 500, timeout = 20000) {
  return runWithStrictGuard(async () => {
    const remaining = createDeadline(timeout, "hover");

    await locator.waitFor({ state: "visible", timeout: remaining() });
    const point = await approachTarget(page, locator, undefined, remaining);
    await locator.hover({ timeout: remaining() });
    await page.waitForTimeout(pause);
    return point;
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
