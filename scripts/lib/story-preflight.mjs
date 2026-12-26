import { commandError } from "./report.mjs";

export const MANUAL_STEP_PREFIX = "Manual step required:";
const LEGACY_POSITIONAL_ITEM_RE = /(?:^|>\s*)(?:li|tr)(?:\.[\w-]+)*:nth-of-type\(\d+\)/i;
const LOCATOR_ACTIONS = new Set(["click", "dblclick", "type", "select", "hover", "focus", "drag", "upload"]);
const STEP_ID_RE = /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/;

export function assignStableStepIds(steps = []) {
  if (!Array.isArray(steps)) return steps;
  const used = new Set();
  for (const step of steps) {
    if (step && typeof step.id === "string" && STEP_ID_RE.test(step.id) && !used.has(step.id)) {
      used.add(step.id);
    }
  }
  const counters = new Map();
  const keptExisting = new Set();
  return steps.map((step) => {
    if (!step || typeof step !== "object") return step;
    if (typeof step.id === "string" && STEP_ID_RE.test(step.id) && !keptExisting.has(step.id)) {
      keptExisting.add(step.id);
      return step;
    }
    const rawAction = typeof step.action === "string" && /^[A-Za-z][A-Za-z0-9_]*$/.test(step.action)
      ? step.action
      : "step";
    let n = (counters.get(rawAction) || 0) + 1;
    while (used.has(`${rawAction}_${n}`)) {
      n += 1;
    }
    counters.set(rawAction, n);
    const id = `${rawAction}_${n}`;
    used.add(id);
    keptExisting.add(id);
    const { id: _ignored, ...rest } = step;
    return { id, ...rest };
  });
}

export function stripSelectorStrings(selector) {
  return String(selector || "").replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g, '""');
}

export function hasPositionalNthSelector(selector) {
  const stripped = stripSelectorStrings(selector);
  return (
    /:(?:nth-child|nth-of-type|nth-last-child|nth-last-of-type|nth-match)\s*\(/i.test(stripped) ||
    /(?:^|>>)\s*nth\s*=/i.test(stripped)
  );
}

export function hasLegacyPositionalItemSelector(selector) {
  return LEGACY_POSITIONAL_ITEM_RE.test(stripSelectorStrings(selector));
}

function isManualPlaceholderStep(step) {
  return Boolean(
    step &&
    step.action === "focus" &&
    typeof step.matchText === "string" &&
    step.matchText.startsWith(MANUAL_STEP_PREFIX),
  );
}

function isUploadPlaceholder(step) {
  return isManualPlaceholderStep(step) && /upload step/i.test(step.matchText);
}

function isNativeInputPlaceholder(step) {
  return isManualPlaceholderStep(step) && /^Manual step required:\s*native\b/i.test(step.matchText);
}

function isIframePlaceholder(step) {
  return isManualPlaceholderStep(step) && /^Manual step required:\s*iframe\b/i.test(step.matchText);
}

function joinList(items) {
  if (items.length <= 1) return items[0] || "";
  if (items.length === 2) return `${items[0]} and ${items[1]}`;
  return `${items.slice(0, -1).join(", ")}, and ${items.at(-1)}`;
}

function describeManualPlaceholderMessage(manualSteps) {
  let hasIframe = false;
  let hasNative = false;
  let hasUpload = false;
  let hasOther = false;
  for (const { step } of manualSteps) {
    const iframe = isIframePlaceholder(step);
    const nativeInput = isNativeInputPlaceholder(step);
    const upload = isUploadPlaceholder(step);
    if (iframe) hasIframe = true;
    if (nativeInput) hasNative = true;
    if (upload) hasUpload = true;
    if (!iframe && !nativeInput && !upload) hasOther = true;
  }
  const categories = [];
  if (hasIframe) categories.push("unresolved iframe interaction");
  if (hasNative) categories.push("unsupported native input");
  if (hasUpload) categories.push("file upload");
  if (categories.length === 0) {
    return `Story contains ${manualSteps.length} manual placeholder step(s) requiring manual completion; replay stopped before running.`;
  }
  if (hasOther) {
    categories.push("other manual steps");
  }
  return `Story contains ${manualSteps.length} manual placeholder step(s) for ${joinList(categories)}; replay stopped before running.`;
}

function hasNullWithin(step) {
  return Boolean(
    step &&
    (step.within === null || (typeof step.within === "string" && !step.within.trim())),
  );
}

export function usesStrictTarget(step) {
  if (!step || step.within === null) return false;
  return step.strictTarget ?? (Boolean(step.id) && LOCATOR_ACTIONS.has(step.action));
}

function hasStrictPositionalSelector(step) {
  if (!usesStrictTarget(step) && !step.within?.selector) return false;
  return hasPositionalNthSelector(step.selector) || hasPositionalNthSelector(step.within?.selector ?? step.within);
}

function hasUnscopedLegacyPositionalSelector(step) {
  if (!step || "within" in step) return false;
  if (step.action && !LOCATOR_ACTIONS.has(step.action)) return false;
  return hasLegacyPositionalItemSelector(step.selector);
}

export function findIncompleteSteps(story) {
  if (!Array.isArray(story?.steps)) return [];
  const found = [];
  for (const [index, step] of story.steps.entries()) {
    if (!step || typeof step !== "object") continue;
    if (
      hasNullWithin(step) ||
      isManualPlaceholderStep(step) ||
      hasStrictPositionalSelector(step) ||
      hasUnscopedLegacyPositionalSelector(step)
    ) {
      found.push({ index, step });
    }
  }
  return found;
}

export function incompleteStoryHint(storyPath, entries = []) {
  const list = Array.isArray(entries) ? entries : [];
  const manualSteps = list.filter(({ step }) => isManualPlaceholderStep(step));
  const hasUpload = manualSteps.some(({ step }) => isUploadPlaceholder(step));
  const hasIframe = manualSteps.some(({ step }) => isIframePlaceholder(step));
  const nullWithinSteps = list.filter(({ step }) => hasNullWithin(step) && !isManualPlaceholderStep(step));
  const strictPositionalSteps = list.filter(({ step }) => hasStrictPositionalSelector(step));
  const legacyPositionalSteps = list.filter(
    ({ step }) => hasUnscopedLegacyPositionalSelector(step) && !hasStrictPositionalSelector(step),
  );
  const stepLabel = list.length === 1
    ? `step ${list[0].index + 1}`
    : list.length > 1
      ? `steps ${list.map(({ index }) => index + 1).join(", ")}`
      : "incomplete steps";
  const targetRef = storyPath ? JSON.stringify(storyPath) : "the story file";

  const lines = [
    `Story requires manual completion (${list.length} incomplete step(s): ${stepLabel}) before preview, record, or run.`,
  ];

  let mentionedFile = false;
  if (manualSteps.length > 0) {
    lines.push(`Edit ${targetRef} and replace each "${MANUAL_STEP_PREFIX}" placeholder step before replaying.`);
    mentionedFile = true;
  }
  if (hasIframe) {
    lines.push("For unresolved iframe steps, set the frame selector and restore the intended action before replaying.");
  }
  if (hasUpload) {
    lines.push("For file uploads, replace the placeholder with an upload step and pass --allow-upload with the story-relative demo file.");
  }
  if (nullWithinSteps.length > 0) {
    lines.push(
      mentionedFile
        ? "Replace each within: null step with a stable within item selector or unique target locator before replaying."
        : `Edit ${targetRef} and replace each within: null step with a stable within item selector or unique target locator before replaying.`,
    );
    mentionedFile = true;
  }
  if (strictPositionalSteps.length > 0) {
    lines.push(
      mentionedFile
        ? "Replace positional nth selectors on strictTarget steps with an exact accessible name, a stable selector, or a stable within item selector."
        : `Edit ${targetRef} and replace positional nth selectors on strictTarget steps with an exact accessible name, a stable selector, or a stable within item selector.`,
    );
    mentionedFile = true;
  }
  if (legacyPositionalSteps.length > 0) {
    lines.push(
      mentionedFile
        ? "Replace positional list/table item selectors (li/tr :nth-of-type) with a stable within item selector and a control relative to it before replaying."
        : `Edit ${targetRef} and replace positional list/table item selectors (li/tr :nth-of-type) with a stable within item selector and a control relative to it before replaying.`,
    );
  }
  if (storyPath) {
    lines.push(`Story saved: ${JSON.stringify(storyPath)}`);
  }
  return lines.join("\n");
}

export function stepReference(step, index) {
  return { index, action: step.action, path: `/steps/${index}`, ...(step.id && { stepId: step.id }) };
}

export function assertStoryComplete(story, storyPath, { stage } = {}) {
  const incomplete = findIncompleteSteps(story);
  if (incomplete.length === 0) return story;
  const first = incomplete[0];
  const allManual = incomplete.every(({ step }) => isManualPlaceholderStep(step));
  const message = allManual
    ? describeManualPlaceholderMessage(incomplete)
    : `Story contains ${incomplete.length} incomplete step(s) requiring manual completion (first at step ${first.index + 1}); replay stopped before running.`;
  throw commandError("CAPTURE_INCOMPLETE", message, {
    ...(stage ? { stage } : {}),
    step: stepReference(first.step, first.index),
    hint: incompleteStoryHint(storyPath, incomplete),
  });
}
