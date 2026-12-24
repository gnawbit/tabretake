import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { findFirstMatchingLocator, resolveScope, visibleRow } from "./browser.mjs";

const MAX_ARIA_CHARS = 12000;
const MAX_FRAME_ARIA_CHARS = 6000;
const MAX_TEXT_CHARS = 4000;
const LOCATOR_KEYS = ["frame", "within", "strictTarget", "selector", "role", "name", "text", "matchText", "key"];

export function sanitizeUrl(rawUrl) {
  if (!rawUrl) return "";
  const raw = String(rawUrl);
  if (raw.startsWith("data:")) return "data:...";
  try {
    const parsed = new URL(raw);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      return `${parsed.origin}${parsed.pathname}`;
    }
  } catch {
    // fall back to stripping query/hash below
  }
  return raw.split(/[?#]/)[0];
}

function sanitizeTextUrls(text) {
  return String(text || "").replace(/https?:\/\/[^\s<>"'\\]+/gi, sanitizeUrl);
}

export function extractLocatorSpec(step) {
  if (!step || typeof step !== "object") return null;
  const spec = {};
  for (const key of LOCATOR_KEYS) {
    if (step[key] !== undefined) spec[key] = step[key];
  }
  if (step.url !== undefined) spec.url = sanitizeUrl(step.url);
  return Object.keys(spec).length > 0 ? spec : null;
}

function roundBox(box) {
  if (!box) return null;
  return {
    x: Math.round(box.x),
    y: Math.round(box.y),
    width: Math.round(box.width),
    height: Math.round(box.height),
  };
}

function truncateText(value, limit) {
  const text = String(value || "");
  if (text.length <= limit) return text;
  return `${text.slice(0, limit)}\n... (truncated)`;
}

async function findOuterOverlay(page, box) {
  if (!box || box.width <= 0 || box.height <= 0) return null;
  const cx = box.x + box.width / 2;
  const cy = box.y + box.height / 2;
  return page.evaluate(({ cx, cy }) => {
    if (cx < 0 || cy < 0 || cx >= window.innerWidth || cy >= window.innerHeight) return null;
    const top = document.elementFromPoint(cx, cy);
    if (!top || top.tagName === "IFRAME" || top === document.documentElement || top === document.body) {
      return null;
    }
    const clean = (v) => String(v || "").replace(/\s+/g, " ").trim().slice(0, 120);
    const r = top.getBoundingClientRect();
    let selector = top.tagName.toLowerCase();
    if (top.id) selector = `#${CSS.escape(top.id)}`;
    else if (top.classList?.length) {
      selector += `.${[...top.classList].slice(0, 2).map((c) => CSS.escape(c)).join(".")}`;
    }
    return {
      tag: top.tagName.toLowerCase(),
      selector,
      text: clean(top.innerText || top.getAttribute("aria-label") || ""),
      box: { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) },
    };
  }, { cx, cy }).catch(() => null);
}

async function inspectTargetAndOcclusion(page, step, resolvedLocator) {
  let target = null;
  if (step.action === "waitFor" && step.id) {
    // A checkpoint must never diagnose a partial match as its result.
    target = resolvedLocator;
  } else if (resolvedLocator && (await resolvedLocator.count().catch(() => 0)) > 0) {
    target = resolvedLocator;
  } else if (step.selector || step.role || step.name || step.text) {
    target = await findFirstMatchingLocator(page, step).catch(() => null);
  }
  if (!target || (await target.count().catch(() => 0)) === 0) {
    return { resolved: null, coveredBy: null };
  }

  const visible = await target.isVisible().catch(() => false);
  const rawBox = await target.boundingBox({ timeout: 1000 }).catch(() => null);
  const box = roundBox(rawBox);

  const handle = await target.elementHandle({ timeout: 1000 }).catch(() => null);
  if (!handle) {
    return { resolved: null, coveredBy: null };
  }

  let info = null;
  try {
    info = await handle.evaluate((el) => {
      const clean = (v) => String(v || "").replace(/\s+/g, " ").trim().slice(0, 120);
      const cssPath = (node) => {
        if (!node || node.nodeType !== 1) return "";
        if (node.id) return `#${CSS.escape(node.id)}`;
        const parts = [];
        let cur = node;
        while (cur && cur.nodeType === 1 && parts.length < 4) {
          let part = cur.tagName.toLowerCase();
          if (cur.classList?.length) {
            part += `.${[...cur.classList].slice(0, 2).map((c) => CSS.escape(c)).join(".")}`;
          }
          parts.unshift(part);
          if (cur.id) {
            parts[0] = `#${CSS.escape(cur.id)}`;
            break;
          }
          cur = cur.parentElement;
        }
        return parts.join(" > ");
      };
      const readText = (node) => {
        if (node.tagName === "INPUT" && node.type === "password") return "";
        return clean(
          node.innerText ||
          node.getAttribute("aria-label") ||
          node.value ||
          node.getAttribute("placeholder") ||
          node.getAttribute("title") ||
          "",
        );
      };
      const r = el.getBoundingClientRect();
      const doc = el.ownerDocument || document;
      const win = doc.defaultView || window;
      let coveredBy = null;
      if (r.width > 0 && r.height > 0) {
        const cx = r.left + r.width / 2;
        const cy = r.top + r.height / 2;
        if (cx >= 0 && cy >= 0 && cx < win.innerWidth && cy < win.innerHeight) {
          let top = doc.elementFromPoint(cx, cy);
          while (top?.shadowRoot) {
            const inner = top.shadowRoot.elementFromPoint(cx, cy);
            if (!inner || inner === top) break;
            top = inner;
          }
          const includes = (ancestor, node) => {
            for (let current = node; current; current = current.assignedSlot || current.parentElement || current.getRootNode().host) {
              if (current === ancestor) return true;
            }
            return false;
          };
          if (top && !includes(el, top) && !includes(top, el)) {
            const tr = top.getBoundingClientRect();
            coveredBy = {
              tag: top.tagName.toLowerCase(),
              selector: cssPath(top),
              text: readText(top),
              box: { x: Math.round(tr.x), y: Math.round(tr.y), width: Math.round(tr.width), height: Math.round(tr.height) },
            };
          }
        }
      }
      return {
        tag: el.tagName.toLowerCase(),
        text: readText(el),
        coveredBy,
      };
    }).catch(() => null);
  } finally {
    await handle.dispose().catch(() => {});
  }

  if (!info) {
    return { resolved: null, coveredBy: null };
  }

  let coveredBy = info.coveredBy;
  if (!coveredBy && step.frame && box) {
    coveredBy = await findOuterOverlay(page, box);
  }

  return {
    resolved: {
      tag: info.tag,
      text: info.text,
      visible,
      box,
    },
    coveredBy,
  };
}

function redactSecrets(text, secrets) {
  let out = String(text || "");
  for (const secret of secrets) {
    if (!secret) continue;
    const escaped = secret.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (secret.length >= 4) {
      out = out.replace(new RegExp(escaped, "g"), "[REDACTED]");
    } else {
      out = out.replace(new RegExp(`(:\\s*)(?:${escaped}|"${escaped}")(?=\\s*$)`, "gm"), "$1[REDACTED]");
    }
  }
  return out;
}

function redactAriaSnapshot(tree, secrets) {
  // The accessibility tree emits link destinations as /url properties.
  // Keep the accessible link names and omit the underlying destinations.
  const withoutLinkDestinations = tree.replace(/^[ \t]*-[ \t]+\/url:[^\r\n]*(?:\r?\n|$)/gm, "");
  return redactSecrets(sanitizeTextUrls(withoutLinkDestinations), secrets);
}

// Read-only hints for a human or agent. Never feed alternatives into replay.
async function repairHints(page, step, secrets) {
  const hints = { candidates: [] };
  const scope = step.within ? visibleRow(page, step) : resolveScope(page, step.frame);
  if (step.within) {
    hints.matchingRows = await scope.count();
    if (hints.matchingRows !== 1) return hints;
  }
  const roles = step.role ? [step.role] : ["button", "link"];
  for (const role of roles) {
    if (!["button", "link", "checkbox", "radio", "tab", "menuitem", "switch"].includes(role)) continue;
    const names = await scope.getByRole(role).filter({ visible: true }).evaluateAll(elements =>
      elements.slice(0, 10).map(el =>
        el.getAttribute("aria-label") || el.labels?.[0]?.innerText || el.innerText || ""));
    for (const raw of names) {
      const name = sanitizeTextUrls(raw).replace(/\s+/g, " ").trim();
      if (secrets.some(secret => raw.includes(secret) || name.includes(secret))) continue;
      if (name && name.length <= 120) hints.candidates.push({ role, name });
      if (hints.candidates.length === 5) return hints;
    }
  }
  return hints;
}

async function passwordValues(page) {
  // Match the open shadow roots and frames exposed by Playwright snapshots.
  const values = await Promise.all(page.frames().map(frame =>
    frame.locator('input[type="password"]').evaluateAll(els => els.map(el => el.value).filter(Boolean))));
  const secrets = values.flat().flatMap(value => [value, value.replace(/\s+/g, " ").trim()]);
  return [...new Set(secrets.filter(Boolean))];
}

async function capturePageSnapshot(page, step, snapshotPath, meta, secrets) {
  const rawAriaTree = await page.ariaSnapshot({ timeout: 3000 }).catch(() => "");
  const frameBodyLocator = step.frame ? resolveScope(page, step.frame).locator("body") : null;
  const rawFrameTree = frameBodyLocator && (await frameBodyLocator.count().catch(() => 0)) > 0
    ? await frameBodyLocator.ariaSnapshot({ timeout: 2000 }).catch(() => "")
    : "";
  const rawVisibleText = await page.evaluate(() => String(document.body?.innerText || "").replace(/\r\n/g, "\n").trim()).catch(() => "");
  if (page.isClosed()) return null;

  const ariaTree = redactAriaSnapshot(rawAriaTree, secrets);
  const frameTree = redactAriaSnapshot(rawFrameTree, secrets);
  const visibleText = redactSecrets(sanitizeTextUrls(rawVisibleText), secrets);

  const sections = [
    "TabRetake Failure Snapshot",
    `stepIndex: ${meta.stepIndex} (step ${meta.stepIndex + 1})`,
    `action: ${meta.action}`,
    `locator: ${meta.locator ? JSON.stringify(meta.locator) : "none"}`,
    `page.url: ${meta.page.url || "(unknown)"}`,
    `page.title: ${meta.page.title || ""}`,
    `viewport: ${meta.viewport.width}x${meta.viewport.height}`,
    "",
    "=== Accessibility Snapshot ===",
    ariaTree ? truncateText(ariaTree.trim(), MAX_ARIA_CHARS) : "(unavailable)",
  ];
  if (frameTree) {
    sections.push("", "=== Frame Accessibility Snapshot ===", truncateText(frameTree.trim(), MAX_FRAME_ARIA_CHARS));
  }
  sections.push(
    "",
    "=== Visible Text Excerpt ===",
    visibleText ? truncateText(visibleText, MAX_TEXT_CHARS) : "(empty)",
    "",
  );

  try {
    await writeFile(snapshotPath, sections.join("\n"), "utf8");
    return snapshotPath;
  } catch {
    return null;
  }
}

function formatBox(box) {
  if (!box) return "none";
  return `${box.x},${box.y},${box.width}x${box.height}`;
}

function formatElementSummary(item, { includeVisible = false } = {}) {
  if (!item) return "none";
  const label = item.selector || `<${item.tag}>`;
  const text = item.text ? ` ${JSON.stringify(item.text)}` : "";
  const vis = includeVisible ? ` visible=${item.visible}` : "";
  return `${label}${text}${vis} box=${formatBox(item.box)}`;
}

function formatDiagnosticLines(d) {
  return [
    `stepIndex: ${d.stepIndex} | action: ${d.action} | locator: ${d.locator ? JSON.stringify(d.locator) : "none"}`,
    `resolved: ${formatElementSummary(d.resolved, { includeVisible: true })}`,
    `coveredBy: ${formatElementSummary(d.coveredBy)}`,
    `page: ${JSON.stringify(d.page.title)} (${d.page.url || "unknown"}) | viewport: ${d.viewport.width}x${d.viewport.height}`,
    `snapshot: ${d.snapshotPath || "(unavailable)"}`,
    `screenshot: ${d.screenshotPath || "(unavailable)"}`,
  ].join("\n");
}

function buildDiagnosticHint(
  code,
  diagnostics,
  diagnosticsDir,
  baseHint,
  { executionState = "none", priorActionsExecuted = false, currentMayHaveExecuted = false } = {},
) {
  let lead = baseHint;
  if (executionState === "none") {
    if (diagnostics.coveredBy) {
      const blocker = diagnostics.coveredBy.selector || `<${diagnostics.coveredBy.tag}>`;
      lead = `Target is covered by ${blocker}; wait for or dismiss the covering element before retrying.`;
    } else if (code === "TARGET_NOT_FOUND") {
      lead = "Inspect the page snapshot or re-run plan with the same login state to update this step's locator.";
    }
  } else {
    const statusPrefix = executionState === "executed"
      ? (priorActionsExecuted && currentMayHaveExecuted
        ? "Earlier browser actions already ran and this step's action may also have taken effect."
        : priorActionsExecuted
          ? "Earlier browser actions already ran."
          : "Browser actions already ran during this step.")
      : "This step's action may already have taken effect.";
    if (diagnostics.coveredBy) {
      const blocker = diagnostics.coveredBy.selector || `<${diagnostics.coveredBy.tag}>`;
      lead = `${statusPrefix} Target is covered by ${blocker}; check or reset the app state and address the covering element before running this story again.`;
    } else if (code === "TARGET_NOT_FOUND") {
      lead = `${statusPrefix} Inspect the page snapshot to update this step's locator, and check or reset the app state before running this story again.`;
    } else if (code === "UPLOAD_NO_CHOOSER") {
      lead = `${statusPrefix} Point the step at the button, label or drop zone that opens the file dialog, and check or reset the app state before running this story again.`;
    } else if (code === "PAGE_UNREACHABLE" || code === "PAGE_HTTP_ERROR") {
      lead = `${statusPrefix} Check the target URL, permissions, and app state before running this story again.`;
    } else {
      lead = `${statusPrefix} Check or reset the app state and verify this step's target or wait condition before running this story again.`;
    }
  }

  if (diagnostics.matchingRows !== undefined && diagnostics.matchingRows !== 1) {
    lead += ` Found ${diagnostics.matchingRows} visible rows. Check the item text and narrow within to one row.`;
  } else if (diagnostics.candidates?.length) {
    lead += " Review diagnostics.candidates against the app before editing the locator. Preserve any existing step ID.";
  }
  const saved = [
    diagnostics.snapshotPath ? `snapshot: ${diagnostics.snapshotPath}` : null,
    diagnostics.screenshotPath ? `screenshot: ${diagnostics.screenshotPath}` : null,
  ].filter(Boolean);
  const location = saved.length
    ? `Diagnostics saved in ${diagnosticsDir} (${saved.join(", ")}).`
    : `Diagnostics directory: ${diagnosticsDir}.`;
  return `${lead} ${location} Review the snapshot and screenshot before sharing publicly, as they can contain current page contents.`;
}

/**
 * Collects failure-only page context, occlusion info, text snapshot, and screenshot.
 */
export async function collectStepFailureDiagnostics({
  page,
  step,
  index,
  viewport,
  outDir,
  resolvedLocator = null,
  code = "STEP_FAILED",
  baseHint = "",
  executionState = "none",
  priorActionsExecuted = false,
  currentMayHaveExecuted = false,
}) {
  const diagnosticsDir = path.join(outDir, "diagnostics");
  await mkdir(diagnosticsDir, { recursive: true }).catch(() => {});

  const rawUrl = await Promise.resolve().then(() => page.url()).catch(() => "");
  const title = await page.title().catch(() => "");
  const pageInfo = { url: sanitizeUrl(rawUrl), title: sanitizeTextUrls(title) };
  const locator = extractLocatorSpec(step);
  const view = { width: viewport.width, height: viewport.height };

  const { resolved, coveredBy } = await inspectTargetAndOcclusion(page, step, resolvedLocator)
    .catch(() => ({ resolved: null, coveredBy: null }));

  const prefix = `step-${index + 1}`;
  const snapshotTarget = path.join(diagnosticsDir, `${prefix}-snapshot.txt`);
  const screenshotTarget = path.join(diagnosticsDir, `${prefix}-failure.png`);

  const secrets = await passwordValues(page).catch(() => null);
  const hints = secrets && step.action !== "waitFor" && ["TARGET_NOT_FOUND", "TARGET_AMBIGUOUS"].includes(code) && !page.isClosed()
    ? await repairHints(page, step, secrets).catch(() => ({}))
    : {};
  const snapshotPath = !secrets || page.isClosed() ? null : await capturePageSnapshot(page, step, snapshotTarget, {
    stepIndex: index,
    action: step.action,
    locator,
    page: pageInfo,
    viewport: view,
  }, secrets);
  const screenshotPath = page.isClosed() ? null : await page.screenshot({ path: screenshotTarget, timeout: 3000 })
    .then(() => screenshotTarget)
    .catch(() => null);

  const diagnostics = {
    ...hints,
    stepIndex: index,
    action: step.action,
    locator,
    resolved,
    coveredBy,
    page: pageInfo,
    viewport: view,
    snapshotPath,
    screenshotPath,
  };

  return {
    diagnostics,
    messageSuffix: formatDiagnosticLines(diagnostics),
    hint: buildDiagnosticHint(code, diagnostics, diagnosticsDir, baseHint, {
      executionState,
      priorActionsExecuted,
      currentMayHaveExecuted,
    }),
  };
}
