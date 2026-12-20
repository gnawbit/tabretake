import { access, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { parseCommand, parseHttpUrl, parseScale, parseViewport } from "./lib/options.mjs";
import { launchBrowser, loginAndSave, newContext } from "./lib/browser.mjs";
import { assertConfig, readConfig } from "./lib/config.mjs";
import { navigate } from "./lib/navigation.mjs";
import { commandError, createReporter, requireInteractiveLogin } from "./lib/report.mjs";
import { version } from "./lib/metadata.mjs";
import { resolveTheme } from "./lib/themes.mjs";
import { captureReplayCommand } from "./lib/replay-command.mjs";
export { captureReplayCommand } from "./lib/replay-command.mjs";
import { runPipeline } from "./run.mjs";
import { pathsReferToSameFile, preflightOutputConflicts } from "./lib/output-paths.mjs";

const clamp = (value, min, max) => Math.min(Math.max(value, min), max);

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
  const step = { action: event.action };
  if (event.frame) step.frame = event.frame;
  if ("within" in event) step.within = event.within;
  if (event.strictTarget) step.strictTarget = true;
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

  if (item.manualRequired && prev?.manualRequired && currKey && currKey === prevKey) {
    prev.at = item.at ?? prev.at;
    return merged;
  }

  if (item.action === "type" && prev?.action === "type" && currKey && currKey === prevKey) {
    prev.value = item.value;
    prev.at = item.at ?? prev.at;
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

export function buildCapturedStory({ rawEvents = [], ...options }) {
  const merged = [];
  for (const item of rawEvents) pushCapturedEvent(merged, item);
  return storyFromMergedEvents(options, merged);
}

function storyFromMergedEvents({
  url,
  displayUrl,
  viewport = { width: 1440, height: 810 },
  preset,
  scale = 1,
}, merged) {
  const steps = [];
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
    if (step) steps.push(step);
  }

  if (steps.length === 0) {
    steps.push({ action: "wait", ms: 1500 });
  }

  const parsedUrl = new URL(url);
  const theme = resolveTheme({}, preset);
  const story = {
    url: parsedUrl.href,
    displayUrl: displayUrl || parsedUrl.host,
    viewport,
    ...(scale !== 1 ? { scale } : {}),
    initialWait: 700,
    tail: 1200,
    brand: { preset: theme.preset, background: theme.background, accent: theme.accent },
    steps,
  };
  return assertConfig(story, { kind: "story" });
}

function installCaptureScript(context) {
  return context.addInitScript(function captureDocument() {
    const probe = "__tabretake_capture_listener_probe";
    const listenersInstalled = () => !document.dispatchEvent(new Event(probe, { cancelable: true }));
    if (listenersInstalled()) return;
    document.addEventListener(probe, (event) => event.preventDefault());

    // A same-origin editor can use document.open/write to replace the document's
    // contents and remove its listeners without navigating the frame.
    const observeReset = new MutationObserver(() => {
      if (listenersInstalled()) return;
      observeReset.disconnect();
      captureDocument();
    });
    observeReset.observe(document, { childList: true });

    const HUD_ID = "__tabretake_capture_hud";
    let focusMode = false;
    let stepCount = 0;
    let lastSummary = "";
    let statusNote = "";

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

    const escapeAttr = (value) => String(value).replace(/[\\"]/g, "\\$&")
      .replace(/[\n\r\f]/g, (char) => CSS.escape(char));
    const cleanText = (value) => String(value || "").replace(/\s+/g, " ").trim();

    function cssPath(el) {
      if (!el || el.nodeType !== 1) return "";
      if (el.id && document.querySelectorAll(`#${CSS.escape(el.id)}`).length === 1) {
        return `#${CSS.escape(el.id)}`;
      }
      const classes = [...el.classList].slice(0, 2).map((name) => `.${CSS.escape(name)}`).join("");
      const leaf = `${el.tagName.toLowerCase()}${classes}`;
      const uniquelyMatches = (selector) => {
        const matches = document.querySelectorAll(selector);
        return matches.length === 1 && matches[0] === el;
      };
      if (uniquelyMatches(leaf)) return leaf;
      const anchor = el.parentElement?.closest("[id]");
      if (anchor) {
        const scoped = `#${CSS.escape(anchor.id)} ${leaf}`;
        if (uniquelyMatches(scoped)) return scoped;
      }
      const parts = [];
      let node = el;
      while (node && node.nodeType === 1 && parts.length < 5) {
        let part = node.tagName.toLowerCase();
        if (node.classList && node.classList.length) {
          part += "." + [...node.classList].slice(0, 2).map((c) => CSS.escape(c)).join(".");
        }
        const parent = node.parentElement;
        if (parent) {
          const siblings = [...parent.children].filter((c) => c.tagName === node.tagName);
          if (siblings.length > 1) {
            part += `:nth-of-type(${siblings.indexOf(node) + 1})`;
          }
        }
        parts.unshift(part);
        if (node.id && document.querySelectorAll(`#${CSS.escape(node.id)}`).length === 1) {
          parts[0] = `#${CSS.escape(node.id)}`;
          break;
        }
        node = parent;
      }
      return parts.join(" > ");
    }

    function controlLabel(el, includeContent = true) {
      const aria = cleanText(el.getAttribute?.("aria-label"));
      if (aria) return aria;
      if (el.labels?.length) {
        const text = [...el.labels].map((l) => cleanText(l.textContent)).filter(Boolean).join(" ");
        if (text) return text;
      }
      return cleanText(el.getAttribute?.("placeholder") || el.getAttribute?.("aria-placeholder")) ||
        (includeContent ? cleanText(el.innerText || el.textContent) : "");
    }

    function uniqueNamedControlLocator(target, tag, role, allowLink = false) {
      if (role !== "button" && !(allowLink && role === "link")) return null;
      const getName = (node) => cleanText(
        node.getAttribute("aria-label") || (node.tagName === "INPUT" ? node.value : node.innerText),
      );
      const name = getName(target);
      // Icon fonts can supply visible glyph text that is hidden from the accessibility tree.
      const icon = target.querySelector('[aria-hidden="true"]');
      if (!target.hasAttribute("aria-label") && !target.hasAttribute("aria-labelledby") &&
          name && icon && cleanText(icon.textContent) === name) {
        if ([...document.querySelectorAll(tag + ' [aria-hidden="true"]')].filter(
          (el) => cleanText(el.textContent) === name,
        ).length === 1) {
          return { selector: tag + ':has([aria-hidden="true"]:text-is(' + JSON.stringify(name) + '))' };
        }
        return null;
      }
      if (name && name.length <= 40 && !target.hasAttribute("aria-labelledby")) {
        const selector = role === "button"
          ? 'button:not([role]), [role="button"], input[type="button"]:not([role]), input[type="submit"]:not([role]), input[type="reset"]:not([role])'
          : 'a[href]:not([role]), [role="link"]';
        const matches = [...document.querySelectorAll(selector)].filter((node) => getName(node) === name);
        if (matches.length === 1 && matches[0] === target) return { role, name };
      }
      return null;
    }

    function isIndexedAttr(attr, value, peers) {
      if (/(?:^|[-_.\[])(?:row|item|listitem|field|input|cell|col|entry|option|idx|index)[-_.]?\d+(?:\]|$)/i.test(value)) {
        return true;
      }
      if (!peers.length || !/\d/.test(value)) return false;
      const template = value.replace(/\d+/g, "#");
      const peerSelector = `[${attr}]`;
      return peers.some((peer) => [...peer.querySelectorAll(peerSelector)].some((node) => {
        const other = node.getAttribute(attr);
        return other && other !== value && other.replace(/\d+/g, "#") === template;
      }));
    }

    function uniqueStableFieldLocator(target, tag, peers) {
      const inputType = tag === "input" ? (target.getAttribute("type") || "").toLowerCase() : "";
      if (tag === "input" && ["button", "submit", "reset", "image"].includes(inputType)) return null;
      const isField = tag === "input" || tag === "textarea" || tag === "select" || target.isContentEditable;
      if (!isField) return null;
      for (const attr of ["data-testid", "data-test", "data-cy"]) {
        const value = target.getAttribute(attr);
        if (!value || isIndexedAttr(attr, value, peers)) continue;
        const sel = `[${attr}="${escapeAttr(value)}"]`;
        if (document.querySelectorAll(sel).length === 1) return { selector: sel };
      }
      for (const attr of ["name", "placeholder", "aria-placeholder", "aria-label"]) {
        const value = target.getAttribute(attr);
        if (!value || isIndexedAttr(attr, value, peers)) continue;
        const sel = `${tag}[${attr}="${escapeAttr(value)}"]`;
        if (document.querySelectorAll(sel).length === 1) return { selector: sel };
      }
      if (target.id && !/\d/.test(target.id) && !/^:r[0-9a-z]+:$/i.test(target.id)) {
        const sel = `#${CSS.escape(target.id)}`;
        if (document.querySelectorAll(sel).length === 1) return { selector: sel };
      }
      return null;
    }

    function rowLocator(target, tag, role) {
      let row = target.closest('li, tr, article, [role="listitem"], [role="row"]');
      const semanticRow = Boolean(row);
      // Many boards use repeated divs instead of list semantics.
      if (!row && /:nth-of-type\(/.test(cssPath(target))) {
        for (let el = target.parentElement; el && el !== document.body; el = el.parentElement) {
          if (el.matches("div, section") && [...el.parentElement.children].some(sibling =>
            sibling !== el && sibling.tagName === el.tagName && sibling.className === el.className &&
            sibling.querySelector(tag))) {
            row = el;
            break;
          }
        }
      }
      if (!row) return null;
      // A spreadsheet address identifies the cell itself, even on an otherwise unlabeled row.
      if (row.localName === "tr" && /^[A-Z]+[1-9]\d*$/.test(target.id)) {
        const cell = target.closest("td, th");
        const header = row.closest("table")?.rows[0]?.cells[cell?.cellIndex];
        const column = header?.textContent.trim();
        const number = row.cells[0]?.textContent.trim();
        const selector = "#" + CSS.escape(target.id);
        if (cell?.parentElement === row && /^[A-Z]+$/.test(column || "") && /^[1-9]\d*$/.test(number || "") &&
            target.id === column + number && document.querySelectorAll(selector).length === 1) {
          return { selector };
        }
      }
      let within = null;
      const rowTag = row.tagName.toLowerCase();
      const parentId = row.parentElement?.id;
      const group = parentId && document.querySelectorAll(`#${CSS.escape(parentId)}`).length === 1
        ? `#${CSS.escape(parentId)} > ${rowTag}` : rowTag;
      // A framework may regenerate row and control IDs from the display index.
      // Prefer a unique item label over those IDs, and skip plain row numbers.
      const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT);
      const peers = [...row.parentElement.children].filter(el => el !== row && el.matches(rowTag));
      for (let node; (node = walker.nextNode());) {
        const el = node.parentElement;
        const label = cleanText(node.textContent);
        if (!label || label.length > 100 || /^#?\d+[.)]?$/.test(label) || !el?.getClientRects().length ||
            el.closest('button, [role="button"], input, textarea, select, [contenteditable], [aria-hidden="true"], script, style') ||
            peers.some(peer => cleanText(peer.innerText).includes(label))) continue;
        const exact = `:text-is(${JSON.stringify(label)})`;
        const childPath = [];
        for (let part = el; part !== row; part = part.parentElement) childPath.unshift(part.localName);
        within = childPath.length ? `${group}:has(> ${childPath.join(" > ")}${exact})` : group + exact;
        break;
      }
      if (!within) {
        for (const attr of ["data-id", "data-testid", "data-test", "data-cy", "aria-label", "id"]) {
          const value = row.getAttribute(attr);
          if (!value) continue;
          if (attr !== "data-id" && peers.length && /^(?:row|item|listitem)[-_]?\d+$/i.test(value)) continue;
          const selector = `${group}[${attr}="${escapeAttr(value)}"]`;
          if (document.querySelectorAll(selector).length === 1) { within = selector; break; }
        }
      }
      // Unlabeled layout divs, nav/menu lists, and standalone cards can wrap unique controls.
      // Table rows stay strictly guarded so row-less cells and controls fail closed.
      const inTableRow = Boolean(row.closest('tr, [role="row"]'));
      const standaloneContainer = !inTableRow && (!semanticRow || rowTag === "li" || rowTag === "article");
      if (!within && standaloneContainer) {
        const uniqueControl = uniqueNamedControlLocator(target, tag, role, semanticRow);
        if (uniqueControl) return semanticRow ? { ...uniqueControl, strictTarget: true } : uniqueControl;
        if (semanticRow) {
          const uniqueField = uniqueStableFieldLocator(target, tag, peers);
          if (uniqueField) return { ...uniqueField, strictTarget: true };
        }
      }
      if (target === row) return { within, selector: ":scope" };
      const name = cleanText(target.getAttribute("aria-label") || target.innerText);
      if ((role === "button" || role === "link") && name) return { within, role, name };
      if (target.id) return { within, selector: "#" + CSS.escape(target.id) };
      for (const attr of ["data-testid", "data-test", "data-cy", "name", "aria-label", "placeholder", "type"]) {
        const value = target.getAttribute(attr);
        if (value) return { within, selector: `${tag}[${attr}="${escapeAttr(value)}"]` };
      }
      return { within, selector: tag + [...target.classList].map(c => "." + CSS.escape(c)).join("") };
    }

    function buildLocator(el) {
      let target = el.closest?.("button, a, input, textarea, select, [role=button], [role=link], [role=tab], [role=textbox], [contenteditable='true'], [contenteditable=''], [contenteditable='plaintext-only']") || el;
      const labelEl = target.closest?.("label");
      if (labelEl?.control && target === el && !["INPUT", "TEXTAREA", "SELECT", "BUTTON", "A"].includes(target.tagName)) {
        target = labelEl.control;
      }
      const tag = target.tagName.toLowerCase();
      const role = target.getAttribute("role") || (tag === "button" ? "button" : target.matches("a[href]") ? "link" : "");
      const scoped = rowLocator(target, tag, role);
      if (scoped) return { target, locator: scoped };
      for (const attr of ["data-testid", "data-test", "data-cy"]) {
        const val = target.getAttribute?.(attr);
        if (val) {
          const sel = `[${attr}="${escapeAttr(val)}"]`;
          if (document.querySelectorAll(sel).length === 1) return { target, locator: { selector: sel } };
        }
      }
      if (tag === "input" || tag === "textarea" || target.isContentEditable) {
        // Forms can regenerate element IDs on each load while field attributes stay the same.
        for (const attr of ["name", "placeholder", "aria-placeholder", "aria-label"]) {
          const value = target.getAttribute(attr);
          if (!value) continue;
          const sel = `${tag}[${attr}="${escapeAttr(value)}"]`;
          if (document.querySelectorAll(sel).length === 1) return { target, locator: { selector: sel } };
        }
      }
      const namedControl = uniqueNamedControlLocator(target, tag, role, true);
      if (namedControl) return { target, locator: namedControl };
      if (target.id && document.querySelectorAll(`#${CSS.escape(target.id)}`).length === 1) {
        return { target, locator: { selector: `#${CSS.escape(target.id)}` } };
      }
      const nameAttr = target.getAttribute?.("name");
      if (tag === "select" && nameAttr) {
        const sel = `${tag}[name="${escapeAttr(nameAttr)}"]`;
        if (document.querySelectorAll(sel).length === 1) return { target, locator: { selector: sel } };
      }
      return { target, locator: { selector: cssPath(target) } };
    }

    const mountHud = () => {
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
    window.addEventListener("DOMContentLoaded", mountHud, true);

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
    window.addEventListener("DOMContentLoaded", snapshotAllSpecialInputs, true);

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
    window.addEventListener("keydown", (event) => {
      flushEditableInput();
      if (!event.isTrusted || isHudEvent(event) || event.isComposing || event.keyCode === 229) return;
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
      report({ kind: "step", action: "press", key, textarea, at: Date.now() });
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
      const { target, locator } = buildLocator(el);
      const value = el.tagName === "INPUT" || el.tagName === "TEXTAREA" ? el.value : (el.innerText || "");
      stepCount += 1;
      syncHud();
      report({
        kind: "step",
        action: "type",
        ...locator,
        value,
        insertedLineBreak,
        label: controlLabel(target, false).slice(0, 40),
        at: Date.now(),
      });
    }

    function flushEditableInput(pending = pendingEditableInput) {
      if (!pending || pending !== pendingEditableInput) return;
      pendingEditableInput = null;
      if (pending.el.isConnected && pending.el.innerText !== pending.previousValue) recordText(pending.el);
    }

    document.addEventListener("beforeinput", (event) => {
      const el = event.target;
      if (isHudEvent(event) || !el?.isContentEditable) return;
      // Some editors handle beforeinput themselves and change the DOM without firing input.
      flushEditableInput();
      const pending = { el, previousValue: el.innerText };
      pendingEditableInput = pending;
      setTimeout(() => flushEditableInput(pending), 0);
    }, true);

    document.addEventListener("input", (event) => {
      if (isHudEvent(event)) return;
      if (pendingEditableInput?.el === event.target) pendingEditableInput = null;
      if (handleSpecialInputValueChange(event.target, event)) return;
      recordText(event.target, event.target?.tagName === "TEXTAREA" && event.inputType === "insertLineBreak");
    }, true);
    document.addEventListener("keyup", () => flushEditableInput(), true);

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
    function clickTarget(event) {
      const target = event.target;
      if (!focusMode && event.detail > 0 && target.localName === "svg" &&
          !target.closest('button, a, [role="button"], [role="link"]')) {
        const scoped = target.closest('li, tr, article, [role="listitem"], [role="row"]');
        return { target, locator: { ...(scoped ? rowLocator(target, "svg", "") : { selector: cssPath(target) }),
          position: pointerPosition(target, event) } };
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
    function canvasLocator(canvas) {
      return rowLocator(canvas, "canvas", "") || { selector: cssPath(canvas) };
    }
    function reportDrag(drag, event, waypoints) {
      const end = offsetFromStart(drag, event);
      lastDragRelease = { x: event.clientX, y: event.clientY };
      stepCount += 1;
      syncHud();
      report({ kind: "step", action: "drag", ...drag.locator, from: drag.from,
        dx: end.x, dy: end.y, waypoints, at: Date.now() });
    }

    document.addEventListener("pointerdown", (event) => {
      if (!event.isTrusted || !event.isPrimary || event.button !== 0) return;
      lastDragRelease = null;
      pointerOrigin = null;
      if (isHudEvent(event) || focusMode) return;
      const el = event.target;
      if (el.nodeType !== 1) return;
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
    }, true);

    document.addEventListener("pointermove", (event) => {
      if (pointerDrag?.pointer !== event.pointerId) return;
      const point = offsetFromStart(pointerDrag, event);
      const previous = pointerDrag.points.at(-1);
      if (point.x !== previous?.x || point.y !== previous?.y) pointerDrag.points.push(point);
    }, true);

    document.addEventListener("pointercancel", (event) => {
      if (pointerDrag?.pointer === event.pointerId) pointerDrag = null;
    }, true);

    document.addEventListener("pointerup", (event) => {
      if (event.isPrimary) pointerOrigin = null;
      if (pointerDrag?.pointer !== event.pointerId) return;
      const drag = pointerDrag;
      pointerDrag = null;
      const end = offsetFromStart(drag, event);
      if (Math.hypot(end.x, end.y) < 3 && !drag.points.some(({ x, y }) => Math.hypot(x, y) >= 3)) return;
      const stride = Math.max(1, Math.ceil(drag.points.length / 256));
      const waypoints = drag.points.filter((_, index) => index % stride === 0);
      reportDrag(drag, event, waypoints);
    }, true);

    document.addEventListener("dragstart", (event) => {
      const source = event.target;
      if (focusMode || isHudEvent(event) || source.getAttribute?.("draggable") !== "true") return;
      // Read the source locator from before the drag so temporary styles and
      // classes added by a sortable list do not become part of the story.
      if (pointerOrigin && source.contains(pointerOrigin.target)) nativeDrag = pointerOrigin;
    }, true);
    document.addEventListener("drop", (event) => {
      if (nativeDrag) reportDrag(nativeDrag, event);
      nativeDrag = null;
    }, true);
    document.addEventListener("dragend", () => {
      nativeDrag = null;
      pointerOrigin = null;
    }, true);

    document.addEventListener("change", (event) => {
      if (isHudEvent(event)) return;
      const el = event.target;
      if (!el) return;
      if (handleSpecialInputValueChange(el, event)) return;
      if (!event.isTrusted) return;
      if (skipSpecialInput(el)) return;
      if (el.tagName !== "SELECT") return;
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
        at: Date.now(),
      });
    }, true);

    let labelControl;
    document.addEventListener("click", (event) => {
      if (isHudEvent(event)) {
        flushEditableInput();
        return;
      }
      if (!event.isTrusted) return;
      flushEditableInput();
      if (lastDragRelease && event.detail > 0 &&
        Math.hypot(event.clientX - lastDragRelease.x, event.clientY - lastDragRelease.y) <= 2) return;
      const rawTarget = event.target;
      if (!rawTarget || rawTarget.nodeType !== 1) return;
      if (rawTarget === labelControl) {
        labelControl = undefined;
        return;
      }
      const { target, locator } = clickTarget(event);
      if (!locator.selector && !locator.name && !locator.text) return;

      if (focusMode) {
        event.preventDefault();
        event.stopImmediatePropagation();
        focusMode = false;
        stepCount += 1;
        syncHud();
        report({
          kind: "step",
          action: "focus",
          ...locator,
          label: controlLabel(target).slice(0, 40),
          at: Date.now(),
        });
        return;
      }

      const tag = target.tagName.toLowerCase();
      const inputType = getInputType(target);
      snapshotSpecialInput(target);
      if (skipSpecialInput(target, { notifyPassword: false, notifyUnsupported: false })) return;
      const isInput = (tag === "input" && !["checkbox", "radio", "button", "submit", "reset", "range", "image"].includes(inputType)) ||
        tag === "textarea" || target.isContentEditable;
      const isSelect = tag === "select";
      if (rawTarget !== target && rawTarget.closest("label")?.control === target) {
        labelControl = target;
        setTimeout(() => { if (labelControl === target) labelControl = undefined; }, 0);
      }

      stepCount += 1;
      syncHud();
      report({
        kind: "step",
        action: "click",
        ...locator,
        isInput,
        isSelect,
        syntheticDetail0: event.detail === 0,
        label: controlLabel(target).slice(0, 40),
        at: Date.now(),
      });
    }, true);

    document.addEventListener("dblclick", (event) => {
      if (!event.isTrusted || isHudEvent(event) || focusMode) return;
      const rawTarget = event.target;
      if (!rawTarget || rawTarget.nodeType !== 1) return;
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
        at: Date.now(),
      });
    }, true);
  });
}

async function resolveFrameChain(frame, mainFrame) {
  if (!frame || frame === mainFrame) return { frame: undefined, unresolved: false };
  const chain = [];
  let current = frame;
  while (current && current !== mainFrame) {
    let selector = "";
    try {
      const handle = await current.frameElement();
      if (handle) {
        selector = await handle.evaluate((el) => {
          const escAttr = (v) => String(v).replace(/\\/g, "\\\\").replace(/"/g, '\\"');
          const tag = el.tagName.toLowerCase();
          for (const attr of ["data-testid", "data-test", "data-cy", "id", "name", "title"]) {
            const val = el.getAttribute(attr);
            if (!val) continue;
            const sel = attr === "id" ? `#${CSS.escape(val)}` : `${tag}[${attr}="${escAttr(val)}"]`;
            if (document.querySelectorAll(sel).length === 1) return sel;
          }
          const src = el.getAttribute("src");
          if (src) {
            // Absolute src values carry the current host/port, so match the path
            // instead: `iframe[src*="/embed"]` still works on another origin.
            let sel = `${tag}[src="${escAttr(src)}"]`;
            if (/^(?:[a-z][a-z0-9+.-]*:)?\/\//i.test(src)) {
              sel = "";
              try {
                const url = new URL(src, document.baseURI);
                const tail = `${url.pathname}${url.search}${url.hash}`;
                if (tail.length > 1) {
                  const exact = `${tag}[src="${escAttr(tail)}"]`;
                  sel = document.querySelectorAll(exact).length === 1
                    ? exact
                    : `${tag}[src*="${escAttr(tail)}"]`;
                }
              } catch {
                sel = "";
              }
            }
            if (sel && document.querySelectorAll(sel).length === 1) return sel;
          }
          const all = [...document.querySelectorAll(tag)];
          if (all.length === 1) return tag;
          const parts = [];
          let node = el;
          while (node && node.nodeType === 1 && parts.length < 5) {
            let part = node.tagName.toLowerCase();
            if (node.id && document.querySelectorAll(`#${CSS.escape(node.id)}`).length === 1) {
              parts.unshift(`#${CSS.escape(node.id)}`);
              break;
            }
            const parent = node.parentElement;
            if (parent) {
              const siblings = [...parent.children].filter((c) => c.tagName === node.tagName);
              if (siblings.length > 1) part += `:nth-of-type(${siblings.indexOf(node) + 1})`;
            }
            parts.unshift(part);
            node = parent;
          }
          const pathSel = parts.join(" > ");
          if (pathSel && document.querySelectorAll(pathSel).length === 1) return pathSel;
          const idx = all.indexOf(el);
          return idx >= 0 ? `${tag} >> nth=${idx}` : "";
        });
        await handle.dispose().catch(() => {});
      }
    } catch {
      selector = "";
    }
    if (!selector) return { frame: undefined, unresolved: true };
    chain.unshift(selector);
    current = current.parentFrame();
  }
  return { frame: chain.length === 1 ? chain[0] : chain, unresolved: false };
}

export async function runCaptureSession({
  url,
  viewport = { width: 1440, height: 810 },
  preset,
  scale = 1,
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
    const markClosed = () => {
      resolveClosed();
      resolvePageClosed();
    };

    let page;
    let frameWarned = false;
    let fileWarned = false;
    const unsupportedInputWarned = new Set();
    let finishRequested = false;
    let finishQueued = false;
    let reportQueue = Promise.resolve();
    const enqueueReport = (task) => {
      const next = reportQueue.then(task, task);
      reportQueue = next.catch(() => {});
      return next;
    };

    const settle = (isDiscarded) => {
      if (settled) return;
      settled = true;
      discarded = isDiscarded;
      resolveDone();
    };

    const finish = (isDiscarded = false) => {
      if (settled) return;
      finishRequested = true;
      if (isDiscarded) {
        settle(true);
        return;
      }
      if (finishQueued) return;
      finishQueued = true;
      enqueueReport(() => settle(false));
    };

    await context.exposeBinding("__tabretakeCaptureReport", async (source, payload) => {
      if (!payload || typeof payload !== "object") return { count: merged.length };
      if (payload.kind === "discard") {
        finish(true);
        return { count: merged.length, lastSummary: "" };
      }
      if (payload.kind === "finish") {
        finish(false);
        await done;
        const last = merged.at(-1);
        return { count: merged.length, lastSummary: last ? `${last.action}` : "" };
      }
      if (finishRequested || settled) {
        const last = merged.at(-1);
        return { count: merged.length, lastSummary: last ? `${last.action}` : "" };
      }

      const isSubframe = Boolean(source?.frame && page && source.frame !== page.mainFrame());
      // Start resolving the frame selector immediately before later steps can remove the iframe,
      // then serialize state updates so steps, undo, and finish stay in arrival order.
      const framePromise = payload.kind === "step" && isSubframe
        ? resolveFrameChain(source.frame, page.mainFrame())
        : null;

      return enqueueReport(async () => {
        if (discarded || settled) {
          const last = merged.at(-1);
          return { count: merged.length, lastSummary: last ? `${last.action}` : "" };
        }
        let note;
        if (payload.kind === "step") {
          let entry = payload;
          let skip = false;
          if (framePromise) {
            const resolved = await Promise.race([
              framePromise,
              closed.then(() => ({ frame: undefined, unresolved: true })),
            ]);
            if (resolved.unresolved || !resolved.frame) {
              if (!payload.manualRequired) {
                skip = true;
                note = "Skipped iframe step: could not resolve a selector for this nested frame.";
                if (!frameWarned) {
                  frameWarned = true;
                  reporter?.warn?.("Warning: skipped an iframe interaction because no selector could be resolved for its frame.");
                }
              }
            } else {
              entry = { ...payload, frame: resolved.frame };
            }
          }
          if (!skip) {
            pushCapturedEvent(merged, entry);
            if (payload.manualRequired === "file") {
              note = "File input changed; added a placeholder step. Replace it with an upload step and pass --allow-upload before replay.";
              if (!fileWarned) {
                fileWarned = true;
                reporter?.warn?.("Warning: file inputs are never written to story files; added a manual placeholder step. Replace it with an upload step and pass --allow-upload before replay.");
              }
            } else if (payload.manualRequired === "unsupported-input") {
              const type = String(payload.inputType || "native");
              note = `Native ${type} input changed; added a placeholder step. Replace it before replay.`;
              if (!unsupportedInputWarned.has(type)) {
                unsupportedInputWarned.add(type);
                reporter?.warn?.(`Warning: <input type="${type}"> cannot be replayed reliably; added a manual placeholder step. Replace it before replay.`);
              }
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
        if (isSubframe && !finishRequested && !page.isClosed()) {
          await Promise.race([
            page.evaluate((state) => window.__tabretakeSyncHud?.(state), hudState).catch(() => {}),
            pageClosed,
          ]);
        }
        return hudState;
      });
    });

    await installCaptureScript(context);
    page = await context.newPage();

    const checkPages = () => {
      if (context.pages().length === 0) {
        markClosed();
        finish(false);
      }
    };
    page.once("close", resolvePageClosed);
    page.on("close", checkPages);
    context.on("page", (extraPage) => extraPage.on("close", checkPages));
    browser.on("disconnected", () => {
      markClosed();
      finish(false);
    });

    await navigate(page, url, { allowAuthErrors: Boolean(storageState) });
    reporter?.log?.("Browser opened for interactive capture. Perform your demo steps, then click 'Save & Finish'.");
    if (onReady) {
      await onReady({ page, context, finish });
    }
    await done;
    await context.close().catch(() => {});
  } finally {
    await browser.close().catch(() => {});
  }

  if (discarded) return { discarded: true, story: null, passwordSkipped };
  const story = storyFromMergedEvents({ url, viewport, preset, scale }, merged);
  return { discarded: false, story, passwordSkipped };
}

const MANUAL_STEP_PREFIX = "Manual step required:";

function findManualPlaceholderSteps(story) {
  if (!Array.isArray(story?.steps)) return [];
  const found = [];
  for (const [index, step] of story.steps.entries()) {
    if (
      step &&
      step.action === "focus" &&
      step.within === null &&
      typeof step.matchText === "string" &&
      step.matchText.startsWith(MANUAL_STEP_PREFIX)
    ) {
      found.push({ index, step });
    }
  }
  return found;
}

function incompleteStoryHint(storyPath, manualSteps) {
  const hasUpload = manualSteps.some(({ step }) => /upload step/i.test(step.matchText));
  const lines = [
    `Draft story requires manual completion (${manualSteps.length} placeholder step(s)) before preview, record, or run.`,
    `Edit ${JSON.stringify(storyPath)} and replace each "${MANUAL_STEP_PREFIX}" step before replaying.`,
  ];
  if (hasUpload) {
    lines.push("For file uploads, replace the placeholder with an upload step and pass --allow-upload with the story-relative demo file.");
  }
  lines.push(`Story saved: ${JSON.stringify(storyPath)}`);
  return lines.join("\n");
}

export async function runCapturedStory(values, { reporter, storyPath, storageState, story } = {}) {
  const loadedStory = story ?? await readConfig(storyPath).catch(() => null);
  const manualSteps = findManualPlaceholderSteps(loadedStory);
  if (manualSteps.length > 0) {
    const first = manualSteps[0];
    throw commandError(
      "CAPTURE_INCOMPLETE",
      `Captured draft story contains ${manualSteps.length} manual placeholder step(s) for unsupported native input or file upload; replay stopped before running.`,
      {
        stage: "capture",
        step: { index: first.index, action: first.step.action, path: `/steps/${first.index}` },
        hint: incompleteStoryHint(storyPath, manualSteps),
      },
    );
  }
  const out = path.resolve(values["media-out"] || "demo");
  reporter.warn("Replay performs the captured actions again. Use disposable demo data or reset it before replaying.");
  try {
    return await runPipeline({ ...values, login: false, "storage-state": storageState, config: storyPath, out }, { reporter });
  } catch (error) {
    error.stage ||= error.recovery?.command === "render" ? "render" : "replay";
    if (!error.recovery) {
      const { command, args, hint } = captureReplayCommand(values, { storyPath, storageState });
      error.recovery = { command, args };
      error.hint = [error.hint, hint].filter(Boolean).join("\n");
    }
    error.code ||= "COMMAND_FAILED";
    error.recovery.storyPath = storyPath;
    error.hint += "\nStory saved: " + JSON.stringify(storyPath);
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

  if (storageStatePath && await pathsReferToSameFile(outPath, storageStatePath)) {
    throw commandError(
      "OUTPUT_CONFLICT",
      "Refusing to overwrite the --storage-state file with the captured story (--out). Choose a different --out path.",
      { hint: "Pass a separate story file path to --out so the storage-state file is preserved." },
    );
  }
  if (saveStatePath && await pathsReferToSameFile(outPath, saveStatePath)) {
    throw commandError(
      "OUTPUT_CONFLICT",
      "Refusing to overwrite the --save-state file with the captured story (--out). Choose a different --out or --save-state path.",
      { hint: "Pass separate paths to --out and --save-state so the saved login state is preserved." },
    );
  }
  if (values.run || values.readme) {
    const mediaOut = path.resolve(values["media-out"] || "demo");
    const inputs = [
      { path: outPath, label: "the captured story file" },
      ...(storageStatePath ? [{ path: storageStatePath, label: "storage-state input" }] : []),
      ...(saveStatePath ? [{ path: saveStatePath, label: "saved storage-state file" }] : []),
    ];
    await preflightOutputConflicts({
      outDir: mediaOut,
      inputs,
      writesRecord: true,
      writesRender: true,
      vertical: Boolean(values.vertical),
      noGif: Boolean(values["no-gif"]),
      readme: Boolean(values.readme && !values["no-gif"]),
    });
  }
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
  if (values.preset) resolveTheme({}, values.preset);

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

  const manualSteps = findManualPlaceholderSteps(story);
  if (values.run) {
    const runResult = await runCaptured(values, { reporter, storyPath: outPath, storageState, story });
    artifacts.push(...runResult.artifacts);
    extraSummary = {
      duration: runResult.duration,
      posterAt: runResult.posterAt,
      ...(runResult.readme && { readme: runResult.readme, reviews: runResult.reviews }),
      ...(runResult.warnings && { warnings: runResult.warnings }),
      ...(runResult.eventCount !== undefined ? { eventCount: runResult.eventCount } : {}),
    };
  } else if (manualSteps.length > 0) {
    reporter.warn(incompleteStoryHint(outPath, manualSteps));
    extraSummary = { incomplete: true, manualStepCount: manualSteps.length };
  } else {
    reporter.log(captureReplayCommand(values, { storyPath: outPath, storageState, next: true }).hint);
  }

  await reporter.success({ stepCount: story.steps.length, ...extraSummary, artifacts });
  return outPath;
}
