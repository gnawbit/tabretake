import { access, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { parseCommand, parseCursor, parseHttpUrl, parseScale, parseViewport } from "./lib/options.mjs";
import { launchBrowser, loginAndSave, newContext } from "./lib/browser.mjs";
import { assertConfig, readConfig } from "./lib/config.mjs";
import { navigate } from "./lib/navigation.mjs";
import { commandError, createReporter, requireInteractiveLogin } from "./lib/report.mjs";
import { version } from "./lib/metadata.mjs";
import { resolveTheme } from "./lib/themes.mjs";
import { captureReplayCommand } from "./lib/replay-command.mjs";
export { captureReplayCommand } from "./lib/replay-command.mjs";
import { runPipeline } from "./run.mjs";
import { preflightOutputConflicts } from "./lib/output-paths.mjs";
import { preflightPublishLock } from "./lib/publish-lock.mjs";
import { assignStableStepIds, assertStoryComplete, findIncompleteSteps, incompleteStoryHint } from "./lib/story-preflight.mjs";
import { createCaptureLocatorEngine, selectFrameElement } from "./lib/capture-locators.mjs";
import {
  createFrameIdentityCache,
  createUnresolvedIframeStep,
  createUnsupportedPopupStep,
  isDescendantFrame,
  isFrameOrAncestorDetached,
  normalizeFrameChain,
  resolveFrameChainLive,
  verifyDetachedChainUnambiguous,
} from "./lib/capture-frames.mjs";

const clamp = (value, min, max) => Math.min(Math.max(value, min), max);
const FRAME_RESOLVE_FINISH_TIMEOUT_MS = 1500;
const FRAME_RESOLVE_MAX_TIMEOUT_MS = 5000;
const FRAME_CLOSE_GRACE_MS = 50;
const REPORT_DRAIN_TIMEOUT_MS = 500;
const DETACHED_PRESS_GRACE_MS = 25;

function frameKey(frame) {
  if (!frame) return "";
  return Array.isArray(frame) ? frame.join(">>") : String(frame);
}

function targetKey(event) {
  const prefix = frameKey(event.frame);
  const f = (prefix ? `frame:${prefix}|` : "")
    + ("within" in event ? `within:${event.within}|` : "")
    + (event.strictTarget ? "strict|" : "");
  if (event.selector) return `${f}sel:${event.selector}`;
  if (event.role && event.name) return `${f}role:${event.role}:${event.name}`;
  if (event.name) return `${f}name:${event.name}`;
  if (event.text) return `${f}text:${event.text}`;
  return "";
}

function defaultCaption(event) {
  if (!["click", "dblclick", "type", "select", "focus"].includes(event.action)) return "";
  return String(event.label || event.name || event.text || "").replace(/\s+/g, " ").trim();
}

function toStep(event, pause) {
  const step = {};
  if (typeof event.id === "string" && event.id) step.id = event.id;
  step.action = event.action;
  if (event.frame) step.frame = event.frame;
  if ("within" in event) step.within = event.within;
  if (typeof event.strictTarget === "boolean" && event.within !== null) step.strictTarget = event.strictTarget;
  if (event.selector) step.selector = event.selector;
  else if (event.role) {
    step.role = event.role;
    if (event.name) step.name = event.name;
  } else if (event.name) step.name = event.name;
  else if (event.text) step.text = event.text;
  if (event.matchText) step.matchText = event.matchText;
  if (event.position && (event.action === "click" || event.action === "dblclick")) step.position = event.position;

  if (event.action === "type" || event.action === "select") {
    step.value = String(event.value ?? "");
  } else if (event.action === "drag") {
    step.dx = event.dx;
    step.dy = event.dy;
    if (event.from) step.from = event.from;
    if (event.waypoints?.length) step.waypoints = event.waypoints;
  } else if (event.action === "press") {
    step.key = String(event.key || "Enter");
  } else if (event.action === "wait") {
    step.ms = Number(event.ms || 1000);
    return step;
  }

  if (pause !== undefined) step.pause = pause;
  const caption = event.caption !== undefined ? event.caption : defaultCaption(event);
  if (caption) step.caption = caption;
  if ((event.action === "click" || event.action === "dblclick") && !event.selector && !event.role && !event.name && !event.text) {
    return null;
  }
  return step;
}

function pushCapturedEvent(merged, item) {
  if (!item || !item.action) return merged;
  const preceding = merged.at(-1);
  if (item.insertedLineBreak && preceding?.textarea &&
      targetKey({ ...preceding.textarea, frame: preceding.frame }) === targetKey(item)) {
    // The new textarea value already contains this Enter. Keep submit commands
    // from editors that consume Enter without inserting a line break.
    merged.pop();
  }
  const prev = merged.at(-1);
  const currKey = targetKey(item);
  const prevKey = prev ? targetKey(prev) : "";

  // Drop synthetic form-submit click (detail === 0) immediately following Enter press.
  if (
    item.action === "click" &&
    item.syntheticDetail0 &&
    prev?.action === "press" &&
    /(?:^|\+)Enter$/.test(prev.key) &&
    frameKey(prev.frame) === frameKey(item.frame) &&
    Number.isFinite(item.at) &&
    Number.isFinite(prev.at) &&
    item.at - prev.at <= 120
  ) {
    return merged;
  }

  if (item.action === "dblclick" && currKey) {
    let firstAt = item.at;
    let collapsed = 0;
    while (collapsed < 2) {
      const tail = merged.at(-1);
      if (!tail || tail.action !== "click" || targetKey(tail) !== currKey) break;
      if (Number.isFinite(item.at) && Number.isFinite(tail.at) && item.at - tail.at > 600) break;
      firstAt = tail.at ?? firstAt;
      merged.pop();
      collapsed += 1;
    }
    merged.push({ ...item, at: firstAt });
    return merged;
  }

  if (
    item.manualRequired &&
    item.manualRequired !== "unresolved-iframe" &&
    item.manualRequired !== "popup-page" &&
    prev?.manualRequired === item.manualRequired &&
    currKey &&
    currKey === prevKey
  ) {
    prev.at = item.at ?? prev.at;
    return merged;
  }

  if (item.action === "type" && prev?.action === "type" && currKey && currKey === prevKey) {
    prev.value = item.value;
    prev.at = item.at ?? prev.at;
    if ("existedBeforeInput" in item) prev.existedBeforeInput = item.existedBeforeInput;
    if (item.sensitiveInput) prev.sensitiveInput = true;
    return merged;
  }
  if (item.action === "type" && prev?.action === "click" && prev.isInput && currKey && currKey === prevKey) {
    merged[merged.length - 1] = { ...item };
    return merged;
  }
  if (item.action === "select" && prev?.action === "click" && prev.isSelect && currKey && currKey === prevKey) {
    merged[merged.length - 1] = { ...item };
    return merged;
  }
  // A native popup can dispatch its closing click immediately after change.
  // Keep successive selections: each one can execute a distinct command.
  if (item.action === "click" && item.isSelect && prev?.action === "select" &&
      currKey === prevKey && item.at - prev.at <= 120) return merged;
  merged.push({ ...item });
  return merged;
}

const cleanCaptureText = (value) => String(value || "").replace(/\s+/g, " ").trim();
const CAPTURE_SENSITIVE_VALUE_RE = /^(?:eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.|(?:sk|pk|ghp|gho|github_pat|glpat|xox[baprs]|AKIA)[-_A-Za-z0-9]{12,})$|^https?:\/\/[^/\s]+:[^/\s]+@/i;
const CAPTURE_SENSITIVE_LABEL_RE = /(?:^|[^a-z0-9])(?:pass(?:word|code|phrase)?|secret|token|api[-_]?key|private[-_]?key|access[-_]?key|credential|ssn|cvv|cvc|pin|otp|card[-_]?number)(?:$|[^a-z0-9])|密码|口令|密钥|令牌|验证码|身份证|银行卡/i;

function analyzeCapturedInputVariables(merged, steps) {
  const hints = [];
  if (merged.length !== steps.length || steps.length < 2) {
    return { variables: undefined, bindings: [], hints };
  }

  const typeIndicesByText = new Map();
  for (let i = 0; i < merged.length; i += 1) {
    const ev = merged[i];
    if (ev.action !== "type") continue;
    const norm = cleanCaptureText(ev.value);
    if (!norm || norm.length < 2 || /^\d+$/.test(norm)) continue;
    const key = `${frameKey(ev.frame)}||${norm}`;
    const list = typeIndicesByText.get(key) || [];
    list.push(i);
    typeIndicesByText.set(key, list);
  }

  const approved = [];
  for (const [key, typeIndices] of typeIndicesByText.entries()) {
    const firstIdx = typeIndices[0];
    const firstEv = merged[firstIdx];
    const targetFrame = frameKey(firstEv.frame);
    const norm = key.slice(targetFrame.length + 2);

    const matchingRowSteps = [];
    const ambiguousRowSteps = [];
    const unrelatedSameTextSteps = [];

    for (let j = firstIdx + 1; j < merged.length; j += 1) {
      const later = merged[j];
      if (frameKey(later.frame) !== targetFrame) continue;
      if (later.rowMatch?.matchText === norm && later.within && typeof later.within === "string") {
        matchingRowSteps.push(j);
      } else if (
        later.rowMatchAmbiguousText === norm ||
        (Array.isArray(later.rowAmbiguousLabels) && later.rowAmbiguousLabels.includes(norm))
      ) {
        ambiguousRowSteps.push(j);
      } else if (
        !later.rowMatch &&
        !("within" in later) &&
        later.action !== "type" &&
        later.action !== "select" &&
        (cleanCaptureText(later.name) === norm || cleanCaptureText(later.text) === norm)
      ) {
        unrelatedSameTextSteps.push(j);
      }
    }

    if (matchingRowSteps.length === 0 && ambiguousRowSteps.length === 0) continue;

    if (typeIndices.length > 1) {
      hints.push(
        `Skipped automatic variable binding for steps ${typeIndices.map((idx) => idx + 1).join(", ")}: multiple input steps typed the same text, so variable ownership is ambiguous.`,
      );
      continue;
    }

    const rawValue = String(firstEv.value ?? "");
    const looksSensitive = Boolean(
      firstEv.sensitiveInput ||
      CAPTURE_SENSITIVE_VALUE_RE.test(norm) ||
      CAPTURE_SENSITIVE_LABEL_RE.test(String(firstEv.label || "")) ||
      CAPTURE_SENSITIVE_LABEL_RE.test(String(firstEv.selector || "")) ||
      CAPTURE_SENSITIVE_LABEL_RE.test(String(firstEv.name || "")),
    );
    if (looksSensitive) {
      hints.push(
        `Skipped automatic variable binding for step ${firstIdx + 1}: input field appears sensitive; bind variables manually only with fictional demo data.`,
      );
      continue;
    }

    if (/\{\{|\}\}/.test(rawValue) || /[\r\n\x00-\x1f]/.test(rawValue) || rawValue !== norm) {
      hints.push(
        `Skipped automatic variable binding for step ${firstIdx + 1}: input contains template braces, line breaks, or surrounding/collapsed whitespace that differs from row text.`,
      );
      continue;
    }

    if (firstEv.existedBeforeInput) {
      hints.push(
        `Skipped automatic variable binding for step ${firstIdx + 1}: matching text already existed on the page before typing, so it may refer to an existing row or unrelated label.`,
      );
      continue;
    }

    if ("within" in firstEv && firstEv.rowMatch?.matchText === norm) {
      hints.push(
        `Skipped automatic variable binding for step ${firstIdx + 1}: input is already scoped inside a matching row.`,
      );
      continue;
    }

    if (ambiguousRowSteps.length > 0) {
      hints.push(
        `Skipped automatic variable binding at step ${ambiguousRowSteps[0] + 1}: multiple visible rows or elements matched the typed text.`,
      );
      continue;
    }

    if (unrelatedSameTextSteps.length > 0) {
      hints.push(
        `Skipped automatic variable binding for step ${firstIdx + 1}: later step ${unrelatedSameTextSteps[0] + 1} also targets a non-row control with the same text.`,
      );
      continue;
    }

    const laterTypesBeforeLastRow = merged
      .slice(firstIdx + 1, matchingRowSteps.at(-1))
      .some((ev, offset) => {
        const idx = firstIdx + 1 + offset;
        return ev.action === "type" && targetKey(ev) === targetKey(firstEv) && !matchingRowSteps.includes(idx);
      });
    // Even if the same input typed a second item later, each distinct item value is still unambiguous,
    // unless the input overwrote its value BEFORE the first row action occurred!
    const overwrittenBeforeFirstRow = merged
      .slice(firstIdx + 1, matchingRowSteps[0])
      .some((ev) => ev.action === "type" && targetKey(ev) === targetKey(firstEv));
    if (overwrittenBeforeFirstRow && !laterTypesBeforeLastRow) {
      hints.push(
        `Skipped automatic variable binding for step ${firstIdx + 1}: the same input was overwritten before interacting with the matching row.`,
      );
      continue;
    }
    if (overwrittenBeforeFirstRow) {
      hints.push(
        `Skipped automatic variable binding for step ${firstIdx + 1}: the same input was overwritten before interacting with the matching row.`,
      );
      continue;
    }

    approved.push({
      typeIndex: firstIdx,
      rowIndices: matchingRowSteps,
      defaultValue: rawValue,
    });
  }

  if (approved.length === 0) {
    return { variables: undefined, bindings: [], hints };
  }

  // If any existing step already contains literal {{...}} syntax from the page,
  // adding /variables would activate placeholder parsing on that literal step.
  // Conservatively skip automatic variable injection so literal template steps stay intact.
  const hasPreExistingCurlyInSteps = steps.some((step) =>
    Object.values(step || {}).some((val) => {
      if (typeof val === "string") return /\{\{[^{}\r\n]*\}\}/.test(val);
      if (Array.isArray(val)) return val.some((item) => typeof item === "string" && /\{\{[^{}\r\n]*\}\}/.test(item));
      if (val && typeof val === "object") {
        return Object.values(val).some((inner) => typeof inner === "string" && /\{\{[^{}\r\n]*\}\}/.test(inner));
      }
      return false;
    }),
  );
  if (hasPreExistingCurlyInSteps) {
    hints.push(
      "Skipped automatic variable binding because another captured step contains literal {{...}} syntax; declare /variables manually if needed.",
    );
    return { variables: undefined, bindings: [], hints };
  }

  const variables = {};
  const bindings = [];
  approved.forEach((entry, idx) => {
    const varName = approved.length === 1 ? "item" : `item_${idx + 1}`;
    const token = `{{${varName}}}`;
    variables[varName] = entry.defaultValue;
    steps[entry.typeIndex].value = token;
    for (const rowIdx of entry.rowIndices) {
      const rowEv = merged[rowIdx];
      const rowStep = steps[rowIdx];
      rowStep.within = {
        selector: rowEv.rowMatch.selector,
        matchText: token,
      };
      if (rowEv.caption === undefined && typeof rowStep.caption === "string") {
        const fullLabel = cleanCaptureText(rowEv.fullLabel);
        if (rowStep.caption.includes(entry.defaultValue)) {
          rowStep.caption = rowStep.caption.replaceAll(entry.defaultValue, token);
        } else if (fullLabel && fullLabel.includes(entry.defaultValue)) {
          rowStep.caption = fullLabel.replaceAll(entry.defaultValue, token);
        }
      }
    }
    bindings.push({
      variable: varName,
      inputStepIndex: entry.typeIndex,
      rowStepIndices: entry.rowIndices,
    });
  });

  return { variables, bindings, hints };
}

export function buildCapturedStory({ rawEvents = [], ...options }) {
  const merged = [];
  for (const item of rawEvents) pushCapturedEvent(merged, item);
  return storyFromMergedEvents(options, merged).story;
}

function storyFromMergedEvents({
  url,
  displayUrl,
  viewport = { width: 1440, height: 810 },
  preset,
  scale = 1,
  cursor = "arrow",
}, merged) {
  const steps = [];
  const keptEvents = [];
  for (let i = 0; i < merged.length; i += 1) {
    const curr = merged[i];
    const next = merged[i + 1];
    let pause;
    if (curr.action !== "wait") {
      if (curr.pause !== undefined) {
        pause = curr.pause;
      } else if (next && Number.isFinite(curr.at) && Number.isFinite(next.at)) {
        const rounded = Math.round((next.at - curr.at) / 100) * 100;
        pause = clamp(rounded, 350, 3000);
      } else {
        pause = curr.action === "focus" ? 1200 : i === merged.length - 1 ? 900 : 600;
      }
    }
    const step = toStep(curr, pause);
    if (step) {
      steps.push(step);
      keptEvents.push(curr);
    }
  }

  const { variables, bindings, hints } = analyzeCapturedInputVariables(keptEvents, steps);
  const finalSteps = keptEvents.length > 0 ? assignStableStepIds(steps) : steps;

  if (finalSteps.length === 0) {
    finalSteps.push({ action: "wait", ms: 1500 });
  }

  const parsedUrl = new URL(url);
  const theme = resolveTheme({}, preset);
  const story = {
    ...(variables ? { variables } : {}),
    url: parsedUrl.href,
    displayUrl: displayUrl || parsedUrl.host,
    viewport,
    ...(scale !== 1 ? { scale } : {}),
    ...(cursor !== "arrow" ? { cursor } : {}),
    initialWait: 700,
    tail: 1200,
    brand: { preset: theme.preset, background: theme.background, accent: theme.accent },
    steps: finalSteps,
  };
  return {
    story: assertConfig(story, { kind: "story" }),
    variableBindings: bindings,
    variableHints: hints,
  };
}

function captureDocument(createLocatorEngine, frameElementSelector) {
  const docProbe = "__tabretake_capture_listener_probe";
  const docListenersInstalled = () => !document.dispatchEvent(new Event(docProbe, { cancelable: true }));
  if (docListenersInstalled()) return;
  document.addEventListener(docProbe, (event) => event.preventDefault());

  // A same-origin editor can use document.open/write to replace the document's
  // contents and remove its listeners without navigating the frame.
  const observeReset = new MutationObserver(() => {
    if (docListenersInstalled()) return;
    observeReset.disconnect();
    captureDocument(createLocatorEngine, frameElementSelector);
  });
  observeReset.observe(document, { childList: true });

  const HUD_ID = "__tabretake_capture_hud";
  const locators = createLocatorEngine(document, window, frameElementSelector);
  const {
    cleanText,
    cssPath,
    controlLabel,
    collectVisibleExactTexts,
    isSensitiveField,
    rowLocator,
    buildLocator,
    snapshotSameOriginFrameChain,
  } = locators;

  let focusMode = false;
  let stepCount = 0;
  let lastSummary = "";
  let statusNote = "";

  // Always compute the live same-origin frame snapshot without carrying forward stale selectors.
  const readFrameSnapshot = () => {
    if (window === window.top) return undefined;
    return snapshotSameOriginFrameChain();
  };

  let hudCountEl;
  let hudFocusBtn;
  let hudNoteEl;
  const syncHud = () => {
    if (hudCountEl) {
      const suffix = lastSummary ? ` · ${lastSummary}` : "";
      hudCountEl.textContent = `Capturing · ${stepCount} step${stepCount === 1 ? "" : "s"}${suffix}`;
    }
    if (hudFocusBtn) {
      hudFocusBtn.textContent = focusMode ? "Click element to focus…" : "Pin focus";
      hudFocusBtn.setAttribute("aria-pressed", String(focusMode));
    }
    if (hudNoteEl) {
      hudNoteEl.textContent = statusNote;
      hudNoteEl.style.display = statusNote ? "block" : "none";
    }
  };

  const report = async (payload) => {
    if (typeof window.__tabretakeCaptureReport === "function") {
      const res = await window.__tabretakeCaptureReport(payload).catch(() => null);
      if (res && typeof res.count === "number") {
        stepCount = res.count;
        lastSummary = res.lastSummary || "";
        if (typeof res.note === "string") statusNote = res.note;
        syncHud();
      }
    }
  };

  const isHudEvent = (event) => {
    const path = typeof event.composedPath === "function" ? event.composedPath() : [];
    return path.some((node) => node && node.id === HUD_ID);
  };

  // Watch for newly added iframes or iframe-identifying attribute changes so Node immediately
  // invalidates cached selectors when an id/name is transferred or a duplicate sibling appears.
  let frameMutationObserver = null;
  const installFrameMutationObserver = () => {
    if (frameMutationObserver || !document.documentElement) return;
    const nodeHasIframe = (node) => Boolean(
      node && node.nodeType === 1 && (node.localName === "iframe" || node.querySelector?.("iframe")),
    );
    frameMutationObserver = new MutationObserver((records) => {
      let mutated = false;
      for (const record of records) {
        if (record.type === "attributes") {
          const target = record.target;
          if (target?.nodeType === 1 && target.id !== HUD_ID && nodeHasIframe(target)) {
            mutated = true;
            break;
          }
        } else if (record.type === "childList" && record.addedNodes?.length) {
          for (const added of record.addedNodes) {
            if (added?.nodeType === 1 && added.id !== HUD_ID && nodeHasIframe(added)) {
              mutated = true;
              break;
            }
          }
          if (mutated) break;
        }
      }
      if (mutated) {
        report({ kind: "frames-mutated" });
      }
    });
    frameMutationObserver.observe(document.documentElement, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ["id", "name", "title", "src", "data-testid", "data-test", "data-cy", "class"],
    });
  };

  const mountHud = () => {
    installFrameMutationObserver();
    if (window !== window.top) return;
    if (!document.documentElement || document.getElementById(HUD_ID)) return;
    const host = document.createElement("div");
    host.id = HUD_ID;
    let dockedTop = false;
    host.style.cssText = "position:fixed;bottom:14px;right:14px;z-index:2147483647;width:max-content;max-width:calc(100% - 28px);font-family:system-ui,-apple-system,sans-serif;";
    const shadow = host.attachShadow({ mode: "open" });
    shadow.innerHTML = `
      <style>
        .bar, .note { color:#202020; background:rgba(255,255,255,0.88); border:1px solid rgba(255,255,255,0.8);
          box-shadow:0 0 0 1px rgba(0,0,0,0.10),0 8px 24px rgba(0,0,0,0.16);
          backdrop-filter:blur(16px); }
        .bar { display:flex; flex-wrap:wrap; align-items:center; gap:6px; padding:7px 9px;
          border-radius:16px; font-size:12px; }
        .dot { flex:none; width:7px; height:7px; border-radius:50%; background:#c83737; }
        #count { margin-right:4px; }
        button { border:0; border-radius:9px; padding:5px 9px; color:inherit; background:rgba(0,0,0,0.06);
          cursor:pointer; font:inherit; font-weight:500; }
        button:hover { background:rgba(0,0,0,0.11); }
        button:focus-visible { outline:2px solid #303030; outline-offset:2px; }
        button[aria-pressed="true"] { background:#dbdbdb; box-shadow:inset 0 0 0 1px #ababab; }
        .save { background:#262626; color:#fff; font-weight:600; }
        .save:hover { background:#404040; }
        .note { margin-top:6px; padding:7px 10px; border-radius:11px; font-size:11px;
          max-width:340px; overflow-wrap:anywhere; display:none; }
      </style>
      <div class="bar">
        <span class="dot"></span>
        <span id="count">Capturing · 0 steps</span>
        <button id="focus" type="button" title="Alt+F: capture a focus step without clicking through">Pin focus</button>
        <button id="wait" type="button">+ Wait 1s</button>
        <button id="undo" type="button">Undo</button>
        <button id="flip" type="button" aria-label="Move bar to top or bottom" title="Move bar to top or bottom">↕</button>
        <button id="save" class="save" type="button">Save &amp; Finish</button>
        <button id="discard" type="button">Discard</button>
      </div>
      <div id="note" class="note"></div>
    `;
    hudCountEl = shadow.getElementById("count");
    hudFocusBtn = shadow.getElementById("focus");
    hudNoteEl = shadow.getElementById("note");
    hudFocusBtn.addEventListener("mousedown", (event) => event.preventDefault());
    hudFocusBtn.addEventListener("click", () => { focusMode = !focusMode; syncHud(); });
    shadow.getElementById("flip").addEventListener("click", () => {
      dockedTop = !dockedTop;
      host.style.top = dockedTop ? "14px" : "";
      host.style.bottom = dockedTop ? "" : "14px";
    });
    shadow.getElementById("wait").addEventListener("click", () => {
      stepCount += 1;
      syncHud();
      report({ kind: "step", action: "wait", ms: 1000, at: Date.now() });
    });
    shadow.getElementById("undo").addEventListener("click", () => {
      if (stepCount > 0) stepCount -= 1;
      syncHud();
      report({ kind: "undo" });
    });
    shadow.getElementById("save").addEventListener("click", () => report({ kind: "finish" }));
    shadow.getElementById("discard").addEventListener("click", () => report({ kind: "discard" }));
    document.documentElement.appendChild(host);
    syncHud();
    report({ kind: "ping" });
  };

  if (window === window.top) {
    window.__tabretakeSyncHud = ({ count, lastSummary: summary, note } = {}) => {
      if (typeof count === "number") stepCount = count;
      if (typeof summary === "string") lastSummary = summary;
      if (typeof note === "string") statusNote = note;
      syncHud();
    };
  }

  if (document.documentElement) mountHud();

  const UNSUPPORTED_INPUT_TYPES = new Set(["color", "date", "time", "datetime-local", "month", "week"]);
  const RANGE_KEYS = new Set(["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End", "PageUp", "PageDown"]);
  const getInputType = (el) => (el?.tagName === "INPUT" ? (el.getAttribute("type") || "text").toLowerCase() : "");
  const lastSpecialState = new WeakMap();

  function snapshotSpecialInput(el) {
    if (!el || el.nodeType !== 1 || lastSpecialState.has(el)) return;
    const inputType = getInputType(el);
    if (inputType === "file") {
      lastSpecialState.set(el, [...(el.files || [])]);
    } else if (UNSUPPORTED_INPUT_TYPES.has(inputType)) {
      lastSpecialState.set(el, el.value);
    }
  }

  function snapshotAllSpecialInputs() {
    for (const el of document.querySelectorAll("input")) snapshotSpecialInput(el);
  }

  if (document.documentElement) snapshotAllSpecialInputs();

  // Guard window-level capture listeners so document.open() resets never attach duplicates.
  const winProbe = "__tabretake_capture_window_probe";
  if (!window.dispatchEvent(new Event(winProbe, { cancelable: true }))) {
    return;
  }
  window.addEventListener(winProbe, (event) => event.preventDefault());

  window.addEventListener("DOMContentLoaded", () => {
    mountHud();
    snapshotAllSpecialInputs();
  }, true);

  function handleSpecialInputValueChange(el, event) {
    const inputType = getInputType(el);
    if (inputType !== "file" && !UNSUPPORTED_INPUT_TYPES.has(inputType)) return false;

    const isFocused = el.getRootNode?.()?.activeElement === el;
    let changed = false;
    if (inputType === "file") {
      const prev = lastSpecialState.has(el) ? lastSpecialState.get(el) : [];
      const curr = [...(el.files || [])];
      if (!event.isTrusted && !isFocused && prev.length === 0) {
        return true;
      }
      changed = prev.length !== curr.length || curr.some((file, index) => file !== prev[index]);
      lastSpecialState.set(el, curr);
    } else {
      if (!event.isTrusted && !isFocused) {
        return true;
      }
      const prev = lastSpecialState.has(el) ? lastSpecialState.get(el) : el.defaultValue;
      const curr = el.value;
      changed = curr !== prev;
      lastSpecialState.set(el, curr);
    }

    if (!changed) return true;

    const frameSnapshot = readFrameSnapshot();
    const { target, locator } = buildLocator(el);
    const selector = locator.selector || cssPath(target) || `input[type="${inputType}"]`;
    const manualRequired = inputType === "file" ? "file" : "unsupported-input";
    const matchText = inputType === "file"
      ? "Manual step required: replace this placeholder with an upload step and pass --allow-upload before replay"
      : `Manual step required: native ${inputType} input changed during capture; replace this step before replay`;
    statusNote = inputType === "file"
      ? "File input changed; added a placeholder step. Replace it with an upload step and pass --allow-upload before replay."
      : `Native ${inputType} input changed; added a placeholder step. Replace it before replay.`;
    stepCount += 1;
    syncHud();
    report({
      kind: "step",
      action: "focus",
      within: null,
      selector,
      matchText,
      caption: matchText,
      manualRequired,
      inputType,
      ...(frameSnapshot ? { frameSnapshot } : {}),
      at: Date.now(),
    });
    return true;
  }

  function skipSpecialInput(el, { notifyPassword = true, notifyUnsupported = true } = {}) {
    const inputType = getInputType(el);
    if (inputType === "password") {
      if (notifyPassword) {
        statusNote = "Password input ignored; use --login or --storage-state for authenticated demos.";
        syncHud();
        report({ kind: "password-skipped" });
      }
      return true;
    }
    if (inputType === "file") {
      if (notifyUnsupported) {
        statusNote = "File input ignored; add a manual upload step with --allow-upload to replay file uploads.";
        syncHud();
        report({ kind: "file-skipped" });
      }
      return true;
    }
    if (UNSUPPORTED_INPUT_TYPES.has(inputType)) {
      if (notifyUnsupported) {
        statusNote = `Native ${inputType} input ignored; browser pickers cannot be replayed reliably yet.`;
        syncHud();
        report({ kind: "unsupported-input", inputType });
      }
      return true;
    }
    return false;
  }

  let pendingEditableInput = null;
  let activeTypingElement = null;
  let activeTypingPreTexts = null;
  let hasTypedInBurst = false;

  function ensurePreInputSnapshot(el, { refreshBeforeFirstInput = false } = {}) {
    if (!el || el.nodeType !== 1) return null;
    const isEditable = el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.isContentEditable;
    if (!isEditable || el.tagName === "SELECT") return null;
    if (activeTypingElement !== el || !activeTypingPreTexts || (refreshBeforeFirstInput && !hasTypedInBurst)) {
      activeTypingElement = el;
      activeTypingPreTexts = collectVisibleExactTexts();
      hasTypedInBurst = false;
    }
    if (refreshBeforeFirstInput) hasTypedInBurst = true;
    return activeTypingPreTexts;
  }

  function resetTypingBurst(exceptEl = null) {
    if (exceptEl && activeTypingElement === exceptEl) return;
    activeTypingElement = null;
    activeTypingPreTexts = null;
    hasTypedInBurst = false;
  }

  window.addEventListener("focusin", (event) => {
    if (isHudEvent(event)) return;
    const el = event.target;
    if (el && el !== activeTypingElement) ensurePreInputSnapshot(el);
  }, true);

  if (document.activeElement && document.activeElement !== document.body) {
    ensurePreInputSnapshot(document.activeElement);
  }
  window.addEventListener("DOMContentLoaded", () => {
    if (document.activeElement && document.activeElement !== document.body) {
      ensurePreInputSnapshot(document.activeElement);
    }
  }, true);

  window.addEventListener("keydown", (event) => {
    flushEditableInput();
    if (!event.isTrusted || isHudEvent(event) || event.isComposing || event.keyCode === 229) return;
    const frameSnapshot = readFrameSnapshot();
    snapshotSpecialInput(event.target);
    if (event.altKey && (event.key === "f" || event.key === "F")) {
      event.preventDefault();
      focusMode = !focusMode;
      syncHud();
      return;
    }
    const tab = event.key === "Tab" && !event.altKey && !event.ctrlKey && !event.metaKey;
    const rangeKey = getInputType(event.target) === "range" && RANGE_KEYS.has(event.key) &&
      !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey;
    const editable = event.target?.isContentEditable || event.target?.matches?.("input, textarea, select");
    const undoRedo = !editable && (event.ctrlKey || event.metaKey) && !event.altKey && /^[zy]$/i.test(event.key);
    if (!tab && !rangeKey && event.key !== "Enter" && event.key !== "Escape" && event.key !== "F2" && !undoRedo) return;
    const keys = [];
    if (event.ctrlKey) keys.push("Control");
    if (event.altKey) keys.push("Alt");
    if (event.metaKey) keys.push("Meta");
    if (event.shiftKey) keys.push("Shift");
    keys.push(undoRedo ? event.key.toLowerCase() : event.key);
    const key = keys.join("+");
    const textarea = event.key === "Enter" && event.target?.tagName === "TEXTAREA"
      ? buildLocator(event.target).locator : undefined;
    stepCount += 1;
    syncHud();
    resetTypingBurst();
    report({
      kind: "step",
      action: "press",
      key,
      textarea,
      ...(frameSnapshot ? { frameSnapshot } : {}),
      at: Date.now(),
    });
  }, true);

  function recordText(el, insertedLineBreak = false) {
    if (!el || el.nodeType !== 1) return;
    if (el.tagName === "SELECT") return;
    if (skipSpecialInput(el)) return;
    const inputType = getInputType(el);
    if (inputType === "checkbox" || inputType === "radio" || inputType === "button" ||
        inputType === "submit" || inputType === "reset" || inputType === "image" || inputType === "range") {
      return;
    }
    const isEditable = el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.isContentEditable;
    if (!isEditable) return;
    const preTexts = ensurePreInputSnapshot(el);
    const frameSnapshot = readFrameSnapshot();
    const { target, locator } = buildLocator(el);
    const value = el.tagName === "INPUT" || el.tagName === "TEXTAREA" ? el.value : (el.innerText || "");
    const normalizedValue = cleanText(value);
    const existedBeforeInput = Boolean(normalizedValue && preTexts?.has(normalizedValue));
    const sensitiveInput = isSensitiveField(target, value);
    stepCount += 1;
    syncHud();
    report({
      kind: "step",
      action: "type",
      ...locator,
      value,
      insertedLineBreak,
      existedBeforeInput,
      ...(sensitiveInput ? { sensitiveInput: true } : {}),
      label: controlLabel(target, false).slice(0, 40),
      ...(frameSnapshot ? { frameSnapshot } : {}),
      at: Date.now(),
    });
  }

  function flushEditableInput(pending = pendingEditableInput) {
    if (!pending || pending !== pendingEditableInput) return;
    pendingEditableInput = null;
    if (pending.el.isConnected && pending.el.innerText !== pending.previousValue) recordText(pending.el);
  }

  window.addEventListener("beforeinput", (event) => {
    const el = event.target;
    if (isHudEvent(event) || !el) return;
    ensurePreInputSnapshot(el, { refreshBeforeFirstInput: true });
    if (!el.isContentEditable) return;
    // Some editors handle beforeinput themselves and change the DOM without firing input.
    flushEditableInput();
    const pending = { el, previousValue: el.innerText };
    pendingEditableInput = pending;
    setTimeout(() => flushEditableInput(pending), 0);
  }, true);

  window.addEventListener("input", (event) => {
    if (isHudEvent(event)) return;
    if (pendingEditableInput?.el === event.target) pendingEditableInput = null;
    if (handleSpecialInputValueChange(event.target, event)) return;
    recordText(event.target, event.target?.tagName === "TEXTAREA" && event.inputType === "insertLineBreak");
  }, true);
  window.addEventListener("keyup", () => flushEditableInput(), true);

  let pointerDrag = null;
  // Pinning a field must not focus it or start an app gesture before click arrives.
  for (const type of ["pointerdown", "mousedown", "pointerup", "mouseup"]) {
    window.addEventListener(type, (event) => {
      if (!focusMode || event.button !== 0 || isHudEvent(event)) return;
      event.preventDefault();
      event.stopImmediatePropagation();
    }, true);
  }
  let pointerOrigin = null;
  let nativeDrag = null;
  let lastDragRelease = null;
  const frameSessionId = Math.random().toString(36).slice(2, 10);
  let pressSeq = 0;
  let activePressToken = null;
  let activePressRawTarget = null;
  let activePressLabel = null;
  let pressCancelTimer = null;

  const cancelActivePress = () => {
    clearTimeout(pressCancelTimer);
    pressCancelTimer = null;
    activePressRawTarget = null;
    activePressLabel = null;
    if (!activePressToken) return;
    const token = activePressToken;
    activePressToken = null;
    report({ kind: "press-cancel", pressToken: token });
  };

  const coordinate = (value) => Math.round(value * 100) / 100;
  function offsetFromStart(drag, event) {
    return { x: coordinate(event.clientX - drag.x), y: coordinate(event.clientY - drag.y) };
  }
  function pointerPosition(target, event) {
    if (event.target === target && Number.isFinite(event.offsetX) && Number.isFinite(event.offsetY)) {
      return { x: coordinate(event.offsetX), y: coordinate(event.offsetY) };
    }
    const box = target.getBoundingClientRect();
    const style = getComputedStyle(target);
    return {
      x: coordinate(event.clientX - box.left - parseFloat(style.borderLeftWidth)),
      y: coordinate(event.clientY - box.top - parseFloat(style.borderTopWidth)),
    };
  }
  function dragOrigin(target, locator, event) {
    return { target, locator, x: event.clientX, y: event.clientY, from: pointerPosition(target, event) };
  }
  function canvasLocator(canvas) {
    return rowLocator(canvas, "canvas", "") || { selector: cssPath(canvas), strictTarget: true };
  }
  function clickTarget(event) {
    const target = event.target;
    if (!focusMode && event.detail > 0 && target.localName === "svg" &&
        !target.closest('button, a, [role="button"], [role="link"], [role="tab"], [role="menuitem"]')) {
      const scoped = target.closest('li, tr, article, [role="listitem"], [role="row"]');
      return {
        target,
        locator: {
          ...(scoped ? rowLocator(target, "svg", "") : { selector: cssPath(target), strictTarget: true }),
          position: pointerPosition(target, event),
        },
      };
    }
    if (!focusMode && event.detail > 0 && target.matches("canvas")) {
      return { target, locator: { ...canvasLocator(target), position: pointerPosition(target, event) } };
    }
    if (!focusMode && event.detail > 0 && getInputType(target) === "range") {
      const built = buildLocator(target);
      return { target: built.target, locator: { ...built.locator, position: pointerPosition(built.target, event) } };
    }
    return buildLocator(target);
  }
  function reportDrag(drag, event, waypoints) {
    const end = offsetFromStart(drag, event);
    lastDragRelease = { x: event.clientX, y: event.clientY };
    const frameSnapshot = readFrameSnapshot();
    stepCount += 1;
    syncHud();
    report({
      kind: "step",
      action: "drag",
      ...drag.locator,
      from: drag.from,
      dx: end.x,
      dy: end.y,
      waypoints,
      ...(frameSnapshot ? { frameSnapshot } : {}),
      at: Date.now(),
    });
  }

  window.addEventListener("pointerdown", (event) => {
    if (!event.isTrusted || !event.isPrimary || event.button !== 0) return;
    lastDragRelease = null;
    pointerOrigin = null;
    if (isHudEvent(event) || focusMode) return;
    const frameSnapshot = readFrameSnapshot();
    const el = event.target;
    if (!el || el.nodeType !== 1) return;
    snapshotSpecialInput(el);
    snapshotSpecialInput(el.closest?.("label")?.control);
    const canvas = el.closest("canvas");
    if (canvas) {
      pointerDrag = { ...dragOrigin(canvas, canvasLocator(canvas), event), pointer: event.pointerId, points: [] };
      return;
    }
    if (getInputType(el) === "range") {
      const { target, locator } = buildLocator(el);
      pointerDrag = { ...dragOrigin(target, locator, event), pointer: event.pointerId, points: [] };
      return;
    }
    const { target, locator } = buildLocator(el);
    pointerOrigin = dragOrigin(target, locator, event);
    if (window !== window.top && (locator.selector || locator.name || locator.text)) {
      if (!skipSpecialInput(target, { notifyPassword: false, notifyUnsupported: false })) {
        clearTimeout(pressCancelTimer);
        pressCancelTimer = null;
        const pressToken = `${frameSessionId}:${++pressSeq}`;
        activePressToken = pressToken;
        activePressRawTarget = el;
        activePressLabel = el.closest?.("label") || null;
        const tag = target.tagName.toLowerCase();
        const inputType = getInputType(target);
        const isInput = (tag === "input" && !["checkbox", "radio", "button", "submit", "reset", "range", "image"].includes(inputType)) ||
          tag === "textarea" || target.isContentEditable;
        const isSelect = tag === "select";
        report({
          kind: "press-start",
          pressToken,
          action: "click",
          ...locator,
          isInput,
          isSelect,
          label: controlLabel(target).slice(0, 40),
          ...(frameSnapshot ? { frameSnapshot } : {}),
          at: Date.now(),
        });
      }
    }
  }, true);

  window.addEventListener("pointermove", (event) => {
    if (pointerDrag?.pointer !== event.pointerId) return;
    const point = offsetFromStart(pointerDrag, event);
    const previous = pointerDrag.points.at(-1);
    if (point.x !== previous?.x || point.y !== previous?.y) pointerDrag.points.push(point);
  }, true);

  window.addEventListener("pointercancel", (event) => {
    if (pointerDrag?.pointer === event.pointerId) pointerDrag = null;
    if (event.isPrimary) cancelActivePress();
  }, true);

  window.addEventListener("pointerup", (event) => {
    if (event.isPrimary) {
      const originTarget = pointerOrigin?.target;
      const rawOrigin = activePressRawTarget;
      const labelOrigin = activePressLabel;
      pointerOrigin = null;
      if (window === window.top && !isHudEvent(event)) {
        report({ kind: "pointerup-host", at: Date.now() });
      } else if (activePressToken) {
        const outsideViewport = event.clientX < 0 || event.clientY < 0 ||
          event.clientX > window.innerWidth || event.clientY > window.innerHeight;
        const evTarget = event.target;
        const insideOrigin = Boolean(
          (originTarget && evTarget && originTarget.contains(evTarget)) ||
          (rawOrigin && evTarget && rawOrigin.contains(evTarget)) ||
          (labelOrigin && evTarget && labelOrigin.contains(evTarget)),
        );
        if (outsideViewport || !insideOrigin) {
          cancelActivePress();
        } else {
          const token = activePressToken;
          clearTimeout(pressCancelTimer);
          pressCancelTimer = setTimeout(() => {
            if (activePressToken === token) {
              activePressToken = null;
              activePressRawTarget = null;
              activePressLabel = null;
              pressCancelTimer = null;
              report({ kind: "press-cancel", pressToken: token });
            }
          }, 0);
        }
      }
    }
    if (pointerDrag?.pointer !== event.pointerId) return;
    const drag = pointerDrag;
    pointerDrag = null;
    const end = offsetFromStart(drag, event);
    if (Math.hypot(end.x, end.y) < 3 && !drag.points.some(({ x, y }) => Math.hypot(x, y) >= 3)) return;
    const stride = Math.max(1, Math.ceil(drag.points.length / 256));
    const waypoints = drag.points.filter((_, index) => index % stride === 0);
    reportDrag(drag, event, waypoints);
  }, true);

  window.addEventListener("dragstart", (event) => {
    const source = event.target;
    if (focusMode || isHudEvent(event) || source.getAttribute?.("draggable") !== "true") return;
    cancelActivePress();
    // Read the source locator from before the drag so temporary styles and
    // classes added by a sortable list do not become part of the story.
    if (pointerOrigin && source.contains(pointerOrigin.target)) nativeDrag = pointerOrigin;
  }, true);
  window.addEventListener("drop", (event) => {
    if (nativeDrag) reportDrag(nativeDrag, event);
    nativeDrag = null;
  }, true);
  window.addEventListener("dragend", () => {
    nativeDrag = null;
    pointerOrigin = null;
  }, true);

  window.addEventListener("change", (event) => {
    if (isHudEvent(event)) return;
    const el = event.target;
    if (!el) return;
    if (handleSpecialInputValueChange(el, event)) return;
    if (!event.isTrusted) return;
    if (skipSpecialInput(el)) return;
    if (el.tagName !== "SELECT") return;
    const frameSnapshot = readFrameSnapshot();
    const { target, locator } = buildLocator(el);
    const selectedOption = target.options?.[target.selectedIndex];
    const optionLabel = cleanText(selectedOption?.label || selectedOption?.textContent || target.value);
    stepCount += 1;
    syncHud();
    report({
      kind: "step",
      action: "select",
      ...locator,
      value: target.value,
      label: optionLabel.slice(0, 40),
      ...(frameSnapshot ? { frameSnapshot } : {}),
      at: Date.now(),
    });
  }, true);

  let labelControl;
  window.addEventListener("click", (event) => {
    if (isHudEvent(event)) {
      flushEditableInput();
      return;
    }
    if (!event.isTrusted) return;
    flushEditableInput();
    const consumedPressToken = activePressToken;
    activePressToken = null;
    activePressRawTarget = null;
    activePressLabel = null;
    clearTimeout(pressCancelTimer);
    pressCancelTimer = null;

    if (lastDragRelease && event.detail > 0 &&
      Math.hypot(event.clientX - lastDragRelease.x, event.clientY - lastDragRelease.y) <= 2) {
      if (consumedPressToken) report({ kind: "press-cancel", pressToken: consumedPressToken });
      return;
    }
    const rawTarget = event.target;
    if (!rawTarget || rawTarget.nodeType !== 1) return;
    if (
      !focusMode &&
      event.detail > 0 &&
      rawTarget === document.documentElement &&
      (event.clientX < 0 || event.clientY < 0 || event.clientX > window.innerWidth || event.clientY > window.innerHeight)
    ) {
      if (consumedPressToken) report({ kind: "press-cancel", pressToken: consumedPressToken });
      return;
    }
    if (rawTarget === labelControl) {
      labelControl = undefined;
      if (consumedPressToken) report({ kind: "press-cancel", pressToken: consumedPressToken });
      return;
    }
    const frameSnapshot = readFrameSnapshot();
    const { target, locator } = clickTarget(event);
    if (!locator.selector && !locator.name && !locator.text) {
      if (consumedPressToken) report({ kind: "press-cancel", pressToken: consumedPressToken });
      return;
    }

    if (focusMode) {
      event.preventDefault();
      event.stopImmediatePropagation();
      focusMode = false;
      stepCount += 1;
      syncHud();
      const rawFullLabel = controlLabel(target);
      report({
        kind: "step",
        action: "focus",
        ...locator,
        label: rawFullLabel.slice(0, 40),
        ...(rawFullLabel.length > 40 ? { fullLabel: rawFullLabel.slice(0, 200) } : {}),
        ...(frameSnapshot ? { frameSnapshot } : {}),
        at: Date.now(),
      });
      return;
    }

    const tag = target.tagName.toLowerCase();
    const inputType = getInputType(target);
    snapshotSpecialInput(target);
    if (skipSpecialInput(target, { notifyPassword: false, notifyUnsupported: false })) {
      if (consumedPressToken) report({ kind: "press-cancel", pressToken: consumedPressToken });
      return;
    }
    const isInput = (tag === "input" && !["checkbox", "radio", "button", "submit", "reset", "range", "image"].includes(inputType)) ||
      tag === "textarea" || target.isContentEditable;
    const isSelect = tag === "select";
    if (rawTarget !== target && rawTarget.closest("label")?.control === target) {
      labelControl = target;
      setTimeout(() => { if (labelControl === target) labelControl = undefined; }, 0);
    }

    if (!isInput) resetTypingBurst();
    else ensurePreInputSnapshot(target);

    stepCount += 1;
    syncHud();
    const rawClickLabel = controlLabel(target);
    report({
      kind: "step",
      action: "click",
      ...locator,
      isInput,
      isSelect,
      syntheticDetail0: event.detail === 0,
      label: rawClickLabel.slice(0, 40),
      ...(rawClickLabel.length > 40 ? { fullLabel: rawClickLabel.slice(0, 200) } : {}),
      ...(consumedPressToken ? { pressToken: consumedPressToken } : {}),
      ...(frameSnapshot ? { frameSnapshot } : {}),
      at: Date.now(),
    });
  }, true);

  window.addEventListener("dblclick", (event) => {
    if (!event.isTrusted || isHudEvent(event) || focusMode) return;
    const rawTarget = event.target;
    if (!rawTarget || rawTarget.nodeType !== 1) return;
    if (
      event.detail > 0 &&
      rawTarget === document.documentElement &&
      (event.clientX < 0 || event.clientY < 0 || event.clientX > window.innerWidth || event.clientY > window.innerHeight)
    ) {
      return;
    }
    const frameSnapshot = readFrameSnapshot();
    const { target, locator } = clickTarget(event);
    if (!locator.selector && !locator.name && !locator.text) return;
    snapshotSpecialInput(target);
    if (skipSpecialInput(target, { notifyPassword: false, notifyUnsupported: false })) return;
    stepCount += 1;
    syncHud();
    report({
      kind: "step",
      action: "dblclick",
      ...locator,
      label: controlLabel(target).slice(0, 40),
      ...(frameSnapshot ? { frameSnapshot } : {}),
      at: Date.now(),
    });
  }, true);
}

function installCaptureScript(context) {
  return context.addInitScript({
    content: `(${captureDocument.toString()})(${createCaptureLocatorEngine.toString()}, ${selectFrameElement.toString()});`,
  });
}

export async function runCaptureSession({
  url,
  viewport = { width: 1440, height: 810 },
  preset,
  scale = 1,
  cursor = "arrow",
  proxy,
  storageState,
  browser: browserMode = "auto",
  headless = false,
  onReady,
  reporter,
} = {}) {
  const merged = [];
  let passwordSkipped = false;
  let discarded = false;
  let settled = false;

  const browser = await launchBrowser({ headless, proxy, browser: browserMode });
  try {
    const context = await newContext(browser, { viewport, storageState });
    let resolveDone;
    const done = new Promise((resolve) => { resolveDone = resolve; });
    let resolveClosed;
    const closed = new Promise((resolve) => { resolveClosed = resolve; });
    let resolvePageClosed;
    const pageClosed = new Promise((resolve) => { resolvePageClosed = resolve; });
    let resolveFinishSignal;
    const finishSignaled = new Promise((resolve) => { resolveFinishSignal = resolve; });
    const markClosed = () => {
      resolveClosed();
      resolvePageClosed();
    };

    let page;
    let frameCache;
    let frameWarned = false;
    let popupWarned = false;
    let fileWarned = false;
    const unsupportedInputWarned = new Set();
    let finishRequested = false;
    let finishRequestedAt = Infinity;
    let finishReason = "";
    let finishQueued = false;
    let reportQueue = Promise.resolve();
    let inFlightQueueTasks = 0;
    let arrivalSeq = 0;
    const pendingPresses = new Map();
    const committedPressTokens = new Set();
    const detachedFrames = new WeakSet();
    const detachedSnapshots = new WeakMap();
    const pendingDetachTimers = new Set();

    const enqueueReport = (task) => {
      inFlightQueueTasks += 1;
      const next = reportQueue.then(task, task).finally(() => {
        inFlightQueueTasks -= 1;
      });
      reportQueue = next.catch(() => {});
      return next;
    };

    const settle = (isDiscarded) => {
      if (settled) return;
      settled = true;
      discarded = isDiscarded;
      for (const timer of pendingDetachTimers) clearTimeout(timer);
      pendingDetachTimers.clear();
      pendingPresses.clear();
      resolveDone();
    };

    const syncMainHud = async (hudState) => {
      if (!page || finishRequested || page.isClosed()) return;
      await Promise.race([
        page.evaluate((state) => window.__tabretakeSyncHud?.(state), hudState).catch(() => {}),
        pageClosed,
      ]);
    };

    const warnUnresolvedIframe = (reason) => {
      const note = reason === "close"
        ? "Added a manual iframe placeholder: browser closed before the iframe selector could be resolved."
        : reason === "interrupted"
          ? "Added a manual iframe placeholder: iframe detached before click completed."
          : reason === "stale" || reason === "ambiguous"
            ? "Added a manual iframe placeholder: iframe selector became ambiguous or changed before interaction."
            : "Added a manual iframe placeholder: could not resolve a reliable selector for this nested frame.";
      if (!frameWarned) {
        frameWarned = true;
        reporter?.warn?.("Warning: could not reliably record an iframe interaction; added a manual placeholder step. Complete the draft story before replay.");
      }
      return note;
    };

    const warnUnsupportedPopup = () => {
      const note = "Popup tab interaction cannot be replayed automatically; added a manual placeholder step.";
      if (!popupWarned) {
        popupWarned = true;
        reporter?.warn?.("Warning: popup tab interactions cannot be replayed automatically; added a manual placeholder step. Keep the flow in one tab or replace it before replay.");
      }
      return note;
    };

    const resolveWithDeadlines = async (framePromise) => {
      let maxTimer;
      let finishTimer;
      let closeTimer;
      const maxTimeout = new Promise((resolve) => {
        maxTimer = setTimeout(() => resolve({ frame: undefined, unresolved: true, detached: false, aborted: "timeout" }), FRAME_RESOLVE_MAX_TIMEOUT_MS);
      });
      const finishTimeout = finishSignaled.then(() => new Promise((resolve) => {
        finishTimer = setTimeout(() => resolve({ frame: undefined, unresolved: true, detached: false, aborted: "timeout" }), FRAME_RESOLVE_FINISH_TIMEOUT_MS);
      }));
      // Allow a brief grace tick after page/browser close so normal Playwright
      // Target-closed rejections finish as `detached: true` while genuinely hung
      // frameElement() calls still abort promptly without hanging.
      const closeAbort = Promise.race([pageClosed, closed]).then(() => new Promise((resolve) => {
        closeTimer = setTimeout(() => resolve({ frame: undefined, unresolved: true, detached: false, aborted: "close" }), FRAME_CLOSE_GRACE_MS);
      }));
      try {
        return await Promise.race([
          framePromise,
          closeAbort,
          finishTimeout,
          maxTimeout,
        ]);
      } finally {
        clearTimeout(maxTimer);
        clearTimeout(finishTimer);
        clearTimeout(closeTimer);
      }
    };

    // Unconfirmed press interrupted by frame detachment before click never fabricates
    // a real click step and never silently drops: insert an in-place manual guard.
    const commitDetachedPendingPress = async (pending) => {
      if (discarded || settled) return;
      if (committedPressTokens.has(pending.pressToken)) return;
      committedPressTokens.add(pending.pressToken);
      if (pendingPresses.get(pending.frame)?.pressToken === pending.pressToken) {
        pendingPresses.delete(pending.frame);
      }
      const note = warnUnresolvedIframe("interrupted");
      pushCapturedEvent(merged, createUnresolvedIframeStep(pending.payload, { reason: "interrupted" }));
      const last = merged.at(-1);
      const hudState = { count: merged.length, lastSummary: last ? `${last.action}` : "", note };
      await syncMainHud(hudState);
    };

    const flushDetachedPendingPressesBefore = async (maxSeq) => {
      const candidates = [...pendingPresses.values()]
        .filter((pending) =>
          pending.arrivalSeq < maxSeq &&
          (detachedFrames.has(pending.frame) || isFrameOrAncestorDetached(pending.frame, page?.mainFrame())),
        )
        .sort((a, b) => a.arrivalSeq - b.arrivalSeq);
      for (const pending of candidates) {
        await commitDetachedPendingPress(pending);
      }
    };

    const finish = (isDiscarded = false, { reason = "finish" } = {}) => {
      if (settled) return;
      if (!finishRequested) {
        finishRequested = true;
        finishRequestedAt = Date.now();
        finishReason = reason;
        resolveFinishSignal();
      } else if (reason === "close") {
        finishReason = "close";
      }
      if (isDiscarded) {
        settle(true);
        return;
      }
      if (finishQueued) return;
      finishQueued = true;
      (async () => {
        // Keyboard input can finish before Playwright delivers its binding call.
        // Round-trip each live frame before treating an empty Node queue as final.
        if (finishReason !== "close") {
          let timer;
          try {
            const frames = context.pages().flatMap((tab) => tab.frames());
            await Promise.race([
              Promise.allSettled(frames.map((frame) => frame.evaluate(() => true))),
              pageClosed,
              done,
              new Promise((resolve) => { timer = setTimeout(resolve, REPORT_DRAIN_TIMEOUT_MS); }),
            ]);
          } finally {
            clearTimeout(timer);
          }
        }
        while (!settled) {
          if (inFlightQueueTasks > 0) {
            await reportQueue;
            continue;
          }
          await enqueueReport(async () => {
            await flushDetachedPendingPressesBefore(Infinity);
          });
          if (inFlightQueueTasks === 0) {
            settle(false);
            break;
          }
        }
      })();
    };

    await context.exposeBinding("__tabretakeCaptureReport", async (source, payload) => {
      if (!payload || typeof payload !== "object") return { count: merged.length };
      if (payload.kind === "discard") {
        finish(true);
        return { count: merged.length, lastSummary: "" };
      }
      if (payload.kind === "finish") {
        finish(false, { reason: "finish" });
        await done;
        const last = merged.at(-1);
        return { count: merged.length, lastSummary: last ? `${last.action}` : "" };
      }
      if (settled) {
        const last = merged.at(-1);
        return { count: merged.length, lastSummary: last ? `${last.action}` : "" };
      }

      const isPopupPage = Boolean(source?.page && page && source.page !== page);
      const isSubframe = Boolean(!isPopupPage && source?.frame && page && source.frame !== page.mainFrame());

      if (payload.kind === "frames-mutated") {
        if (!isPopupPage && frameCache) {
          frameCache.invalidateAll();
          frameCache.refreshAll();
        }
        return { count: merged.length };
      }

      if (payload.kind === "press-cancel") {
        if (!isPopupPage && source?.frame && pendingPresses.get(source.frame)?.pressToken === payload.pressToken) {
          pendingPresses.delete(source.frame);
        }
        return { count: merged.length };
      }

      if (payload.kind === "pointerup-host") {
        if (!isPopupPage) {
          for (const [frame] of pendingPresses) {
            if (!detachedFrames.has(frame) && !isFrameOrAncestorDetached(frame, page?.mainFrame())) {
              pendingPresses.delete(frame);
            }
          }
        }
        return { count: merged.length };
      }

      if (payload.kind === "press-start") {
        if (finishRequested || !isSubframe || !payload.pressToken) {
          return { count: merged.length };
        }
        const snap = payload.frameSnapshot;
        if (snap?.status === "resolved" && snap.frame) {
          frameCache?.remember(source.frame, snap.frame);
        } else if (snap?.status === "ambiguous") {
          frameCache?.invalidate(source.frame);
        } else if (!source.frame.isDetached?.()) {
          frameCache?.refresh(source.frame);
        }
        const pending = {
          pressToken: payload.pressToken,
          payload,
          arrivalSeq: ++arrivalSeq,
          frame: source.frame,
        };
        pendingPresses.set(source.frame, pending);
        if (detachedFrames.has(source.frame) || isFrameOrAncestorDetached(source.frame, page.mainFrame())) {
          enqueueReport(() => commitDetachedPendingPress(pending));
        }
        return { count: merged.length };
      }

      const startedBeforeFinish = Boolean(
        payload.kind === "step" &&
        payload.pressToken &&
        source?.frame &&
        pendingPresses.get(source.frame)?.pressToken === payload.pressToken,
      );
      const inFlightBeforeFinish = Boolean(
        (payload.kind === "step" || payload.kind === "undo") &&
        (
          startedBeforeFinish ||
          finishReason === "close" ||
          (Number.isFinite(payload.at) && payload.at <= finishRequestedAt + 50)
        ),
      );
      if (finishRequested && !inFlightBeforeFinish) {
        const last = merged.at(-1);
        return { count: merged.length, lastSummary: last ? `${last.action}` : "" };
      }

      if (payload.kind === "step" && payload.pressToken) {
        if (committedPressTokens.has(payload.pressToken)) {
          const last = merged.at(-1);
          return { count: merged.length, lastSummary: last ? `${last.action}` : "" };
        }
        committedPressTokens.add(payload.pressToken);
        if (source?.frame && pendingPresses.get(source.frame)?.pressToken === payload.pressToken) {
          pendingPresses.delete(source.frame);
        }
      }

      const myArrivalSeq = ++arrivalSeq;

      // Start resolving the frame selector immediately before later steps can remove the iframe,
      // then serialize state updates so steps, undo, and finish stay in arrival order.
      const framePromise = payload.kind === "step" && isSubframe
        ? resolveFrameChainLive(source.frame, page.mainFrame())
        : null;

      return enqueueReport(async () => {
        if (discarded || settled) {
          const last = merged.at(-1);
          return { count: merged.length, lastSummary: last ? `${last.action}` : "" };
        }
        await flushDetachedPendingPressesBefore(myArrivalSeq);
        let note;
        if (payload.kind === "step") {
          let entry = payload;
          if (isPopupPage) {
            note = warnUnsupportedPopup();
            entry = createUnsupportedPopupStep(payload);
          } else if (framePromise) {
            const resolved = await resolveWithDeadlines(framePromise);
            if (!resolved.unresolved && resolved.frame) {
              frameCache?.remember(source.frame, resolved.frame);
              entry = { ...payload, frame: resolved.frame };
            } else if (resolved.detached && !resolved.aborted) {
              const snap = payload.frameSnapshot;
              let restored;
              let failReason = "unresolved";
              if (snap?.status === "ambiguous") {
                failReason = "ambiguous";
              } else if (snap?.status === "resolved") {
                const candidate = normalizeFrameChain(snap.frame);
                if (candidate) {
                  if (page.isClosed()) {
                    // Snapshot was computed synchronously inside the click event right before page close.
                    restored = candidate;
                  } else if (await verifyDetachedChainUnambiguous(page, source.frame, candidate)) {
                    restored = candidate;
                  } else {
                    failReason = "stale";
                  }
                }
              } else {
                const candidate = detachedSnapshots.get(source.frame)
                  || frameCache?.get(source.frame)
                  || await frameCache?.waitPending(source.frame, 100);
                if (candidate) {
                  if (!page.isClosed() && await verifyDetachedChainUnambiguous(page, source.frame, candidate)) {
                    restored = candidate;
                  } else {
                    failReason = "stale";
                  }
                }
              }
              if (restored) {
                entry = { ...payload, frame: restored };
              } else {
                note = warnUnresolvedIframe(failReason);
                entry = payload.manualRequired
                  ? payload
                  : createUnresolvedIframeStep(payload, { reason: failReason });
              }
            } else {
              note = warnUnresolvedIframe(resolved.aborted || "unresolved");
              entry = payload.manualRequired
                ? payload
                : createUnresolvedIframeStep(payload, { reason: resolved.aborted || "unresolved" });
            }
          }
          pushCapturedEvent(merged, entry);
          if (entry.manualRequired === "file") {
            note = "File input changed; added a placeholder step. Replace it with an upload step and pass --allow-upload before replay.";
            if (!fileWarned) {
              fileWarned = true;
              reporter?.warn?.("Warning: file inputs are never written to story files; added a manual placeholder step. Replace it with an upload step and pass --allow-upload before replay.");
            }
          } else if (entry.manualRequired === "unsupported-input") {
            const type = String(entry.inputType || "native");
            note = `Native ${type} input changed; added a placeholder step. Replace it before replay.`;
            if (!unsupportedInputWarned.has(type)) {
              unsupportedInputWarned.add(type);
              reporter?.warn?.(`Warning: <input type="${type}"> cannot be replayed reliably; added a manual placeholder step. Replace it before replay.`);
            }
          }
        } else if (payload.kind === "undo") {
          merged.pop();
        } else if (payload.kind === "password-skipped") {
          if (!passwordSkipped) {
            passwordSkipped = true;
            reporter?.log("Warning: password inputs are never written to story files; use --login / --storage-state.");
          }
          note = "Password input ignored; use --login or --storage-state for authenticated demos.";
        } else if (payload.kind === "file-skipped") {
          note = "File input ignored; add a manual upload step with --allow-upload to replay file uploads.";
          if (!fileWarned) {
            fileWarned = true;
            reporter?.warn?.("Warning: file inputs are never written to story files; add a manual upload step with --allow-upload for demo files.");
          }
        } else if (payload.kind === "unsupported-input") {
          const type = String(payload.inputType || "native");
          note = `Native ${type} input ignored; browser pickers cannot be replayed reliably yet.`;
          if (!unsupportedInputWarned.has(type)) {
            unsupportedInputWarned.add(type);
            reporter?.warn?.(`Warning: skipped <input type="${type}"> interaction; native ${type} pickers cannot be replayed reliably.`);
          }
        }
        const last = merged.at(-1);
        const lastSummary = last ? `${last.action}` : "";
        const hudState = { count: merged.length, lastSummary, ...(note ? { note } : {}) };
        if (isSubframe || isPopupPage) {
          await syncMainHud(hudState);
        }
        return hudState;
      });
    });

    await installCaptureScript(context);
    page = await context.newPage();
    frameCache = createFrameIdentityCache(page);

    page.on("frameattached", (frame) => {
      if (frame !== page.mainFrame()) {
        // A newly attached sibling iframe can make existing iframe selectors ambiguous.
        frameCache.invalidateAll();
        frameCache.refreshAll();
      }
    });
    page.on("framenavigated", (frame) => {
      if (frame !== page.mainFrame()) {
        frameCache.invalidate(frame);
        frameCache.refresh(frame);
      }
    });
    page.on("framedetached", (detachedFrame) => {
      detachedFrames.add(detachedFrame);
      const validBeforeDetach = frameCache.get(detachedFrame);
      if (validBeforeDetach) {
        detachedSnapshots.set(detachedFrame, validBeforeDetach);
      }
      const affected = [...pendingPresses.values()]
        .filter((pending) => pending.frame === detachedFrame || isDescendantFrame(pending.frame, detachedFrame))
        .sort((a, b) => a.arrivalSeq - b.arrivalSeq);
      // Re-evaluate surviving frames after a detachment without wiping detachedSnapshots.
      frameCache.invalidateAll();
      frameCache.refreshAll();
      if (affected.length > 0) {
        const timer = setTimeout(() => {
          pendingDetachTimers.delete(timer);
          if (settled || discarded) return;
          enqueueReport(async () => {
            for (const pending of affected) {
              await commitDetachedPendingPress(pending);
            }
          });
        }, DETACHED_PRESS_GRACE_MS);
        pendingDetachTimers.add(timer);
      }
    });

    const closeSession = () => {
      markClosed();
      finish(false, { reason: "close" });
    };
    const checkPages = () => {
      if (context.pages().length === 0) {
        closeSession();
      }
    };
    // Closing the primary captured page ends single-page capture even if a popup tab remains open.
    page.once("close", closeSession);
    context.on("page", (extraPage) => extraPage.on("close", checkPages));
    browser.on("disconnected", closeSession);

    await navigate(page, url, { allowAuthErrors: Boolean(storageState) });
    await frameCache.refreshAll();
    reporter?.log?.("Browser opened for interactive capture. Perform your demo steps, then click 'Save & Finish'.");
    if (onReady) {
      await onReady({ page, context, finish });
    }
    await done;
    await context.close().catch(() => {});
  } finally {
    await browser.close().catch(() => {});
  }

  if (discarded) return { discarded: true, story: null, passwordSkipped, variableBindings: [], variableHints: [] };
  const { story, variableBindings, variableHints } = storyFromMergedEvents({ url, viewport, preset, scale, cursor }, merged);
  for (const binding of variableBindings) {
    reporter?.log?.(
      `Bound story variable "${binding.variable}" across step ${binding.inputStepIndex + 1} and ${binding.rowStepIndices.length} list step(s); override on retake with --var "${binding.variable}=...".`,
    );
  }
  for (const hint of variableHints) {
    reporter?.warn?.(`Note: ${hint}`);
  }
  return { discarded: false, story, passwordSkipped, variableBindings, variableHints };
}

// Errors guaranteed to fail BEFORE browser launch or step execution, even when carrying error.step.
const SAFE_PRE_BROWSER_CODES = new Set([
  "INVALID_CONFIG",
  "INVALID_STORY_VARIABLE",
  "CONFIG_READ_FAILED",
  "INVALID_JSON",
  "OUTPUT_CONFLICT",
  "UPLOAD_NOT_ALLOWED",
  "UPLOAD_INVALID_PATH",
  "UPLOAD_FILE_MISSING",
  "BROWSER_MISSING",
  "BROWSER_DEPS_MISSING",
  "BROWSER_CACHE_UNWRITABLE",
  "INTERACTIVE_LOGIN_REQUIRED",
  "MEDIA_BINARY_MISSING",
  "IMAGE_DEPENDENCY_MISSING",
]);

// Initial page navigation errors are safe to retry only when no step has started.
const SAFE_INITIAL_NAV_CODES = new Set([
  "PAGE_UNREACHABLE",
  "PAGE_HTTP_ERROR",
]);

const SAFE_PRE_DISPATCH_STEP_CODES = new Set([
  "TARGET_NOT_FOUND",
  "TARGET_AMBIGUOUS",
  "STEP_TIMEOUT",
]);

const PASSIVE_STEP_ACTIONS = new Set(["wait", "waitFor", "focus"]);

function isSafeToRetryBeforeSideEffects(error, story) {
  if (!error || typeof error !== "object") return false;
  if (error.actionsExecuted || error.actionsMayHaveExecuted || error.clickAttempted || error.preserveStage) {
    return false;
  }
  if (error.stage === "save" || error.code === "CAPTURE_INCOMPLETE") return false;
  if (SAFE_PRE_BROWSER_CODES.has(error.code)) return true;
  if (error.step && typeof error.step.index === "number") {
    if (!SAFE_PRE_DISPATCH_STEP_CODES.has(error.code)) return false;
    if (error.step.index === 0) return true;
    if (!Array.isArray(story?.steps)) return false;
    for (let i = 0; i < error.step.index; i += 1) {
      if (!PASSIVE_STEP_ACTIONS.has(story.steps[i]?.action)) return false;
    }
    return true;
  }
  return SAFE_INITIAL_NAV_CODES.has(error.code);
}

function appendStorySavedHint(hint, storyPath) {
  const savedLine = "Story saved: " + JSON.stringify(storyPath);
  const base = hint ? String(hint) : "";
  if (base.includes(savedLine)) return base;
  return [base, savedLine].filter(Boolean).join("\n");
}

export async function runCapturedStory(values, { reporter, storyPath, storageState, story } = {}) {
  const loadedStory = story ?? await readConfig(storyPath).catch(() => null);
  if (loadedStory) {
    try {
      assertStoryComplete(loadedStory, storyPath);
    } catch (error) {
      if (error && typeof error === "object") error.stage = "capture";
      throw error;
    }
  }
  const out = path.resolve(values["media-out"] || "demo");
  reporter.warn("Replay performs the captured actions again. Use disposable demo data or reset it before replaying.");
  try {
    return await runPipeline({ ...values, login: false, "storage-state": storageState, config: storyPath, out }, { reporter });
  } catch (error) {
    if (error.code === "CAPTURE_INCOMPLETE") {
      error.stage ||= "capture";
      error.hint = appendStorySavedHint(error.hint, storyPath);
      throw error;
    }
    if (error.code === "OUTPUT_BUSY" && error.stage === "preflight") {
      error.stage = "replay";
      error.recovery = {
        actionsExecuted: true,
        replayActionsExecuted: false,
        targetOutputDir: out,
        storyPath,
      };
      const baseHint = String(error.hint || "")
        .replace(/\s*No browser actions ran in this run\./gi, "")
        .replace(/\s+before retrying\b/gi, "")
        .replace(/\s+and retry\b/gi, "")
        .replace(/\s+\./g, ".")
        .replace(/\.{2,}/g, ".")
        .trim();
      const replayNote =
        "Interactive capture actions already ran and the story was saved; automatic replay stopped before opening the browser because the output directory is locked. Wait for the lock to clear or pass a different --out directory, and check or reset app state before manually running tabretake run.";
      error.hint = appendStorySavedHint([baseHint, replayNote].filter(Boolean).join("\n"), storyPath);
      throw error;
    }
    error.stage ||= error.recovery?.command === "render" ? "render" : "replay";
    error.code ||= "COMMAND_FAILED";
    if (!error.recovery) {
      if (isSafeToRetryBeforeSideEffects(error, loadedStory)) {
        const { command, args, hint } = captureReplayCommand(values, { storyPath, storageState });
        error.recovery = { command, args };
        error.hint = [error.hint, hint].filter(Boolean).join("\n");
      } else {
        error.recovery = { actionsMayHaveExecuted: true };
        const note = "Browser actions may already have run. Check or reset app state before replaying manually.";
        if (!String(error.hint || "").includes("Browser actions")) {
          error.hint = [error.hint, note].filter(Boolean).join("\n");
        }
      }
    }
    error.recovery.storyPath = storyPath;
    error.hint = appendStorySavedHint(error.hint, storyPath);
    throw error;
  }
}

export async function capture(argv, deps = {}) {
  const { values } = parseCommand("capture", argv);
  requireInteractiveLogin(values);
  const reporter = createReporter("capture", values.json);

  const parsedUrl = parseHttpUrl(values.url);
  const feedbackEnabled = values.run && !values.json && !process.env.CI && process.stdin.isTTY && process.stdout.isTTY;
  try {
    const outPath = await captureToFile(values, parsedUrl, reporter, deps);
    if (feedbackEnabled) reporter.log(captureFeedback("exported"));
    return outPath;
  } catch (error) {
    if (feedbackEnabled && process.stderr.isTTY && error.code !== "CAPTURE_DISCARDED") {
      const stage = ["replay", "render"].includes(error.stage) ? error.stage : "capture";
      error.feedback = captureFeedback(stage);
    }
    throw error;
  }
}

function captureFeedback(stage) {
  const link = new URL("https://github.com/gnawbit/tabretake/issues/new");
  link.searchParams.set("template", "first-demo.yml");
  link.searchParams.set("environment", `TabRetake ${version}, ${process.platform}, Node ${process.versions.node} (capture --run: ${stage})`);
  const question = stage === "exported"
    ? "Could you use this video in your README or release notes as it is? What would you change first?"
    : "What were you trying to demonstrate, and where did you get stuck?";
  return `Optional feedback: ${question}\n${link.href}`;
}

async function captureToFile(values, parsedUrl, reporter, deps = {}) {
  const outPath = path.resolve(values.out);
  const storageStatePath = values["storage-state"] ? path.resolve(values["storage-state"]) : null;
  const saveStatePath = values.login ? path.resolve(values["save-state"] || "auth.json") : null;

  const runsPipeline = Boolean(values.run || values.readme);
  const mediaOut = runsPipeline ? path.resolve(values["media-out"] || "demo") : undefined;
  const inputs = [
    ...(!values.login && storageStatePath ? [{ path: storageStatePath, label: "storage-state input" }] : []),
  ];
  const extraOutputs = [
    { path: outPath, label: "the captured story file" },
    ...(saveStatePath ? [{ path: saveStatePath, label: "login state file" }] : []),
  ];
  await preflightOutputConflicts({
    outDir: mediaOut,
    inputs,
    extraOutputs,
    writesRecord: runsPipeline,
    writesRender: runsPipeline,
    vertical: Boolean(values.vertical),
    noGif: Boolean(values["no-gif"]),
    readme: Boolean(values.readme && !values["no-gif"]),
  });

  if (!values.force) {
    try {
      await access(outPath);
      throw new Error("Story file already exists; pass --force to overwrite or choose another --out path");
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }

  const viewport = parseViewport(values.viewport);
  const scaleInput = parseScale(values.scale, 1);
  const cursorInput = parseCursor(values.cursor, "arrow");
  if (values.preset) resolveTheme({}, values.preset);
  if (runsPipeline) {
    await preflightPublishLock(mediaOut, { outFlag: "--media-out" });
  }

  const login = deps.loginAndSave ?? loginAndSave;
  const captureSession = deps.runCaptureSession ?? runCaptureSession;
  const runCaptured = deps.runCapturedStory ?? runCapturedStory;

  let storageState = values["storage-state"];
  if (values.login) {
    storageState = await login(parsedUrl.href, {
      proxy: values.proxy,
      viewport,
      browser: values.browser,
      statePath: saveStatePath,
    });
  }

  const { discarded, story } = await captureSession({
    url: parsedUrl.href,
    viewport,
    preset: values.preset,
    scale: scaleInput,
    cursor: cursorInput,
    proxy: values.proxy,
    storageState,
    browser: values.browser,
    reporter,
  });

  if (discarded || !story) {
    throw commandError("CAPTURE_DISCARDED", "Interactive capture was discarded; no story file was written.", {
      hint: "Re-run capture and click 'Save & Finish' to keep the recorded steps.",
    });
  }

  await mkdir(path.dirname(outPath), { recursive: true });
  await writeFile(outPath, JSON.stringify(story, null, 2) + "\n", values.force ? "utf8" : { flag: "wx" });
  reporter.log(`Saved captured story (${story.steps.length} step(s)): ${outPath}`);

  const artifacts = [{ kind: "story", path: outPath }];
  let extraSummary = {};

  const incompleteSteps = findIncompleteSteps(story);
  if (values.run) {
    const runResult = await runCaptured(values, { reporter, storyPath: outPath, storageState, story });
    artifacts.push(...runResult.artifacts);
    extraSummary = {
      duration: runResult.duration,
      posterAt: runResult.posterAt,
      ...(runResult.readme && {
        readme: runResult.readme,
        reviews: runResult.reviews,
        ...(runResult.results && { results: runResult.results }),
      }),
      ...(runResult.warnings && { warnings: runResult.warnings }),
      ...(runResult.eventCount !== undefined ? { eventCount: runResult.eventCount } : {}),
    };
  } else if (incompleteSteps.length > 0) {
    reporter.warn(incompleteStoryHint(outPath, incompleteSteps));
    extraSummary = { incomplete: true, manualStepCount: incompleteSteps.length };
  } else {
    reporter.log(captureReplayCommand(values, { storyPath: outPath, storageState, next: true }).hint);
  }

  await reporter.success({ stepCount: story.steps.length, ...extraSummary, artifacts });
  return outPath;
}
