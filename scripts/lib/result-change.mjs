import { buildLocatorCandidates, resolveScope } from "./browser.mjs";
import { commandError } from "./report.mjs";

export const BASELINE_ACTION_KINDS = new Set([
  "click",
  "dblclick",
  "type",
  "select",
  "hover",
  "drag",
  "scroll",
  "press",
  "goto",
  "upload",
]);

export function findBaselineStepIndex(steps, waitIndex) {
  const waitStep = steps[waitIndex];
  if (!waitStep || waitStep.action !== "waitFor" || !waitStep.changed) return -1;
  if (waitStep.after) {
    return steps.findIndex((s, i) => i < waitIndex && s?.id === waitStep.after);
  }
  for (let i = waitIndex - 1; i >= 0; i -= 1) {
    if (BASELINE_ACTION_KINDS.has(steps[i]?.action)) return i;
  }
  return -1;
}

export function buildWaitTargetLocator(page, step) {
  const scope = resolveScope(page, step.frame);
  const exactText = Boolean(step.id || step.changed);
  return (step.matchText
    ? buildLocatorCandidates(page, step)[0]
    : step.selector
      ? scope.locator(step.selector)
      : scope.getByText(step.text, { exact: exactText })).filter({ visible: true });
}

async function installFramePreExistingProbe(frame, handlesInFrame, spec) {
  const arrayHandle = await frame.evaluateHandle(
    ({ count }) => new Array(count),
    { count: handlesInFrame.length },
  );
  try {
    for (let i = 0; i < handlesInFrame.length; i += 1) {
      await frame.evaluate(
        ([arr, idx, el]) => { arr[idx] = el; },
        [arrayHandle, i, handlesInFrame[i]],
      );
    }
    return await frame.evaluateHandle(([els, matchSpec]) => {
      const clean = (v) => String(v ?? "").replace(/\s+/g, " ").trim();
      const isVisiblyRendered = (node) => {
        if (!node || node.nodeType !== 1 || !node.isConnected) return false;
        if (node.closest("[hidden]")) return false;
        if (typeof node.checkVisibility === "function") {
          if (!node.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return false;
        } else {
          for (let cur = node; cur && cur.nodeType === 1; cur = cur.parentElement) {
            const st = window.getComputedStyle(cur);
            if (st.display === "none" || st.visibility === "hidden" || st.visibility === "collapse" || Number(st.opacity) === 0) {
              return false;
            }
          }
        }
        const r = node.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      };
      const readVisibleText = (node) => {
        if (!node || node.nodeType !== 1) return "";
        if (node.tagName === "INPUT") {
          const t = (node.getAttribute("type") || "text").toLowerCase();
          return ["button", "submit", "reset"].includes(t) ? clean(node.value) : "";
        }
        return clean(node.innerText ?? node.textContent ?? "");
      };
      const readDomVisibleText = (node) => {
        if (!node || node.nodeType !== 1) return "";
        if (node.tagName === "INPUT") {
          const t = (node.getAttribute("type") || "text").toLowerCase();
          return ["button", "submit", "reset"].includes(t) ? clean(node.value) : "";
        }
        const doc = node.ownerDocument || document;
        const walker = doc.createTreeWalker(node, NodeFilter.SHOW_TEXT);
        let raw = "";
        for (let textNode; (textNode = walker.nextNode());) {
          const parent = textNode.parentElement;
          if (!parent) continue;
          if (parent.closest("script, style, noscript, template, [hidden]")) continue;
          if (!isVisiblyRendered(parent)) continue;
          raw += textNode.textContent || "";
        }
        return clean(raw);
      };
      const matchesExpectedText = (node, expected) =>
        readVisibleText(node) === expected || readDomVisibleText(node) === expected;
      const hasExactVisibleText = (root, expected) => {
        if (isVisiblyRendered(root) && matchesExpectedText(root, expected)) return true;
        for (const child of root.querySelectorAll("*")) {
          if (isVisiblyRendered(child) && matchesExpectedText(child, expected)) return true;
        }
        return false;
      };

      const preExisting = new Set();
      const initialTexts = new Map();
      for (const el of els) {
        if (!el || !isVisiblyRendered(el)) continue;
        preExisting.add(el);
        initialTexts.set(el, {
          inner: readVisibleText(el),
          dom: readDomVisibleText(el),
        });
      }

      const stillMatchesUnchanged = (el) => {
        if (!isVisiblyRendered(el)) return false;
        const base = initialTexts.get(el);
        if (!base) return false;
        if (readVisibleText(el) !== base.inner || readDomVisibleText(el) !== base.dom) {
          return false;
        }
        if (matchSpec.selector) {
          try {
            if (!el.matches(matchSpec.selector)) return false;
          } catch {
            // Playwright selector engines (such as :text-is) are not plain DOM .matches selectors; rely on text check below.
          }
        }
        if (matchSpec.matchText) {
          return hasExactVisibleText(el, matchSpec.matchText);
        }
        if (matchSpec.text) {
          return matchesExpectedText(el, matchSpec.text);
        }
        return true;
      };

      const sweep = () => {
        for (const el of [...preExisting]) {
          if (!stillMatchesUnchanged(el)) {
            preExisting.delete(el);
          }
        }
      };

      const observer = new MutationObserver(sweep);
      if (document.documentElement) {
        observer.observe(document.documentElement, {
          subtree: true,
          childList: true,
          characterData: true,
          attributes: true,
        });
      }

      return {
        sweep,
        isUnchanged(candidate) {
          sweep();
          return preExisting.has(candidate);
        },
        dispose() {
          observer.disconnect();
          preExisting.clear();
          initialTexts.clear();
        },
      };
    }, [arrayHandle, spec]);
  } finally {
    await arrayHandle.dispose().catch(() => {});
  }
}

export function createResultChangePlan(page, steps) {
  const watchersByWaitIndex = new Map();
  const watchersByBaselineIndex = new Map();

  for (const [index, step] of steps.entries()) {
    if (step?.action !== "waitFor" || !step.changed) continue;
    const baselineIndex = findBaselineStepIndex(steps, index);
    if (baselineIndex < 0) continue;

    const state = {
      waitIndex: index,
      baselineIndex,
      waitStep: step,
      prepared: false,
      sinceT: 0,
      baselineUrl: "",
      navigated: false,
      navListener: null,
      frameProbes: [],
    };

    watchersByWaitIndex.set(index, state);
    const list = watchersByBaselineIndex.get(baselineIndex) || [];
    list.push(state);
    watchersByBaselineIndex.set(baselineIndex, list);
  }

  async function prepareBeforeStep(stepIndex, startedAt) {
    const list = watchersByBaselineIndex.get(stepIndex);
    if (!list?.length) return;

    for (const state of list) {
      if (state.prepared) continue;
      state.prepared = true;
      state.sinceT = Math.max(0, Date.now() - startedAt);
      const { waitStep } = state;

      if (waitStep.url) {
        state.baselineUrl = page.url();
        const onNav = (frame) => {
          if (frame === page.mainFrame()) state.navigated = true;
        };
        state.navListener = onNav;
        page.on("framenavigated", onNav);
        continue;
      }

      const target = buildWaitTargetLocator(page, waitStep);
      const handles = await target.elementHandles().catch(() => []);
      try {
        if (handles.length === 0) continue;
        const byFrame = new Map();
        for (const h of handles) {
          const owner = await h.ownerFrame().catch(() => null);
          if (!owner) continue;
          const group = byFrame.get(owner) || [];
          group.push(h);
          byFrame.set(owner, group);
        }
        const spec = {
          selector: waitStep.selector || "",
          text: waitStep.text || "",
          matchText: waitStep.matchText || "",
        };
        for (const [frame, frameHandles] of byFrame.entries()) {
          const probe = await installFramePreExistingProbe(frame, frameHandles, spec).catch(() => null);
          if (probe) state.frameProbes.push({ frame, probe });
        }
      } finally {
        await Promise.all(handles.map((h) => h.dispose().catch(() => {})));
      }
    }
  }

  async function sweepAllProbes(state) {
    for (const entry of state.frameProbes) {
      await entry.probe.evaluate((p) => p.sweep()).catch(() => {});
    }
  }

  async function isHandleVisiblyRendered(elementHandle) {
    return elementHandle.evaluate((node) => {
      if (!node || node.nodeType !== 1 || !node.isConnected) return false;
      if (node.closest("[hidden]")) return false;
      if (typeof node.checkVisibility === "function") {
        if (!node.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return false;
      } else {
        for (let cur = node; cur && cur.nodeType === 1; cur = cur.parentElement) {
          const st = window.getComputedStyle(cur);
          if (st.display === "none" || st.visibility === "hidden" || st.visibility === "collapse" || Number(st.opacity) === 0) {
            return false;
          }
        }
      }
      const r = node.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    }).catch(() => false);
  }

  async function isHandleUnchangedPreExisting(state, elementHandle) {
    if (!state.frameProbes.length) return false;
    const owner = await elementHandle.ownerFrame().catch(() => null);
    if (!owner) return false;
    for (const entry of state.frameProbes) {
      if (entry.frame !== owner) continue;
      const unchanged = await entry.probe
        .evaluate((p, el) => p.isUnchanged(el), elementHandle)
        .catch(() => false);
      if (unchanged) return true;
    }
    return false;
  }

  async function disposeWatcher(state) {
    if (!state) return;
    if (state.navListener) {
      page.off("framenavigated", state.navListener);
      state.navListener = null;
    }
    for (const entry of state.frameProbes) {
      await entry.probe.evaluate((p) => p.dispose()).catch(() => {});
      await entry.probe.dispose().catch(() => {});
    }
    state.frameProbes.length = 0;
  }

  async function waitForChangedResult(waitIndex, waitTimeout, startedAt) {
    const state = watchersByWaitIndex.get(waitIndex);
    if (!state) {
      throw commandError(
        "INVALID_CONFIG",
        "waitFor with changed: true requires a preceding browser action step to establish a baseline.",
      );
    }
    const { waitStep } = state;
    const deadline = Date.now() + waitTimeout;

    try {
      if (waitStep.url) {
        let sawUnchangedUrl = false;
        for (let attempt = 0; ; attempt += 1) {
          const remaining = deadline - Date.now();
          if (remaining <= 0 || page.isClosed?.()) break;
          await page.waitForURL(waitStep.url, { timeout: remaining });
          if (state.navigated || page.url() !== state.baselineUrl) {
            return {
              target: null,
              sinceT: state.sinceT,
              observedAt: Math.max(state.sinceT, Date.now() - startedAt),
            };
          }
          sawUnchangedUrl = true;
          const left = deadline - Date.now();
          if (left <= 0 || page.isClosed?.()) break;
          await new Promise((r) => setTimeout(r, Math.min(left, attempt < 6 ? 25 : 60)));
        }
        const msg = sawUnchangedUrl
          ? "Timed out waiting for an observable URL change on waitFor; the page was already at the target URL before the action."
          : "Timed out waiting for waitFor step.";
        throw Object.assign(new Error(msg), {
          name: "TimeoutError",
          ...(sawUnchangedUrl ? { safeMessage: true, unchangedPreExisting: true } : {}),
        });
      }

      const target = buildWaitTargetLocator(page, waitStep);
      let sawUnchangedPreExisting = false;

      for (let attempt = 0; ; attempt += 1) {
        await sweepAllProbes(state);
        const handles = await target.elementHandles().catch(() => []);
        try {
          const visibleHandles = [];
          for (const h of handles) {
            if (await isHandleVisiblyRendered(h)) visibleHandles.push(h);
          }
          if (visibleHandles.length > 1) {
            throw commandError(
              "TARGET_AMBIGUOUS",
              "Multiple visible results match this waitFor step. Use a unique selector or more specific exact text.",
            );
          }
          if (visibleHandles.length === 1) {
            const unchanged = await isHandleUnchangedPreExisting(state, visibleHandles[0]);
            if (!unchanged) {
              return {
                target,
                sinceT: state.sinceT,
                observedAt: Math.max(state.sinceT, Date.now() - startedAt),
              };
            }
            sawUnchangedPreExisting = true;
          }
        } finally {
          await Promise.all(handles.map((h) => h.dispose().catch(() => {})));
        }

        const left = deadline - Date.now();
        if (left <= 0 || page.isClosed?.()) break;
        await new Promise((r) => setTimeout(r, Math.min(left, attempt < 4 ? 20 : attempt < 16 ? 40 : 80)));
      }

      const msg = sawUnchangedPreExisting
        ? "Timed out waiting for an observable page state change on waitFor; matching content was already visible before the action and did not change."
        : "Timed out waiting for waitFor step.";
      throw Object.assign(new Error(msg), {
        name: "TimeoutError",
        ...(sawUnchangedPreExisting ? { safeMessage: true, unchangedPreExisting: true } : {}),
      });
    } finally {
      await disposeWatcher(state);
    }
  }

  async function disposeAll() {
    for (const state of watchersByWaitIndex.values()) {
      await disposeWatcher(state);
    }
  }

  return {
    prepareBeforeStep,
    waitForChangedResult,
    disposeAll,
  };
}
