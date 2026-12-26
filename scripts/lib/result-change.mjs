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
      const hasHiddenAncestor = (node) => {
        for (let cur = node; cur && cur.nodeType === 1; cur = cur.parentElement || cur.getRootNode?.()?.host || null) {
          if (cur.hasAttribute?.("hidden")) return true;
        }
        return false;
      };
      const isVisiblyRendered = (node) => {
        if (!node || node.nodeType !== 1 || !node.isConnected) return false;
        if (hasHiddenAncestor(node)) return false;
        const win = node.ownerDocument?.defaultView || window;
        const style = win.getComputedStyle(node);
        if (typeof node.checkVisibility === "function") {
          if (!node.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return false;
        } else {
          for (let cur = node; cur && cur.nodeType === 1; cur = cur.parentElement || cur.getRootNode?.()?.host || null) {
            const st = win.getComputedStyle(cur);
            if (st.display === "none" || st.visibility === "hidden" || st.visibility === "collapse" || Number(st.opacity) === 0) {
              return false;
            }
          }
        }
        if (style.display === "contents") {
          const r = node.getBoundingClientRect();
          return r.width > 0 || r.height > 0 || [...node.childNodes].some((c) =>
            c.nodeType === 1 ? isVisiblyRendered(c) : Boolean(clean(c.nodeValue)));
        }
        const r = node.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      };
      const readNodeVisibleTexts = (node) => {
        if (!isVisiblyRendered(node)) return null;
        if (node.tagName === "INPUT") {
          const t = (node.getAttribute("type") || "text").toLowerCase();
          const val = ["button", "submit", "reset"].includes(t) ? clean(node.value) : "";
          return { rendered: val, dom: val };
        }
        const win = node.ownerDocument?.defaultView || window;
        let domRaw = "";
        let renderedRaw = "";
        let skippedTransparentOrShadow = Boolean(node.shadowRoot);
        const walk = (current) => {
          if (current.shadowRoot) skippedTransparentOrShadow = true;
          const nodes = current.shadowRoot ? current.shadowRoot.childNodes : current.childNodes;
          for (const child of nodes) {
            if (child.nodeType === 3) {
              const txt = child.nodeValue || "";
              if (!txt) continue;
              domRaw += txt;
              const tf = win.getComputedStyle(current).textTransform;
              renderedRaw += tf === "uppercase"
                ? txt.toUpperCase()
                : tf === "lowercase"
                  ? txt.toLowerCase()
                  : txt;
            } else if (child.nodeType === 1) {
              const tag = child.tagName.toLowerCase();
              if (tag === "script" || tag === "style" || tag === "noscript" || tag === "template") continue;
              if (tag === "br") {
                domRaw += " ";
                renderedRaw += " ";
                continue;
              }
              if (!isVisiblyRendered(child)) {
                const st = win.getComputedStyle(child);
                if (st.display !== "none" && st.visibility !== "hidden" && st.visibility !== "collapse" && !hasHiddenAncestor(child)) {
                  skippedTransparentOrShadow = true;
                }
                continue;
              }
              const display = win.getComputedStyle(child).display;
              const pad = display !== "inline" && display !== "contents";
              if (pad) {
                domRaw += " ";
                renderedRaw += " ";
              }
              if (tag === "input") {
                const t = (child.getAttribute("type") || "text").toLowerCase();
                if (["button", "submit", "reset"].includes(t)) {
                  const v = child.value || "";
                  domRaw += v;
                  renderedRaw += v;
                }
              } else {
                walk(child);
              }
              if (pad) {
                domRaw += " ";
                renderedRaw += " ";
              }
            }
          }
        };
        walk(node);
        const dom = clean(domRaw);
        const rendered = skippedTransparentOrShadow
          ? clean(renderedRaw)
          : clean(node.innerText ?? renderedRaw);
        return { rendered, dom };
      };
      const matchesExpectedText = (texts, expected) =>
        Boolean(texts && (texts.rendered === expected || texts.dom === expected));
      const collectMatchingVisibleNodes = (root) => {
        if (!isVisiblyRendered(root)) return [];
        if (matchSpec.selector) {
          try {
            if (!root.matches(matchSpec.selector)) return [];
          } catch {
            // Playwright selector engines (such as :text-is) are not plain DOM .matches selectors; rely on text check below.
          }
        }
        if (matchSpec.matchText) {
          const matches = [];
          const visit = (el) => {
            if (!isVisiblyRendered(el)) return false;
            let childMatched = false;
            const childEls = [...(el.shadowRoot ? el.shadowRoot.children : []), ...el.children];
            for (const child of childEls) {
              const tag = child.tagName.toLowerCase();
              if (tag === "script" || tag === "style" || tag === "noscript" || tag === "template") continue;
              if (visit(child)) childMatched = true;
            }
            if (childMatched) return true;
            const texts = readNodeVisibleTexts(el);
            if (matchesExpectedText(texts, matchSpec.matchText)) {
              matches.push({ node: el, texts });
              return true;
            }
            return false;
          };
          visit(root);
          return matches;
        }
        const texts = readNodeVisibleTexts(root);
        if (!texts) return [];
        if (matchSpec.text && !matchesExpectedText(texts, matchSpec.text)) return [];
        return [{ node: root, texts }];
      };

      const preExistingNodes = new Map();
      for (const el of els) {
        for (const { node, texts } of collectMatchingVisibleNodes(el)) {
          if (!preExistingNodes.has(node)) {
            preExistingNodes.set(node, texts);
          }
        }
      }

      const stillNodeUnchanged = (node, base) => {
        const current = readNodeVisibleTexts(node);
        if (!current) return false;
        if (current.rendered !== base.rendered || current.dom !== base.dom) return false;
        if (!matchSpec.matchText && matchSpec.selector) {
          try {
            if (!node.matches(matchSpec.selector)) return false;
          } catch {
            // Playwright selector engine syntax; text check above still applies.
          }
        }
        if (matchSpec.matchText) return matchesExpectedText(current, matchSpec.matchText);
        if (matchSpec.text) return matchesExpectedText(current, matchSpec.text);
        return true;
      };

      const sweep = () => {
        for (const [node, base] of [...preExistingNodes.entries()]) {
          if (!stillNodeUnchanged(node, base)) {
            preExistingNodes.delete(node);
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
          const matches = collectMatchingVisibleNodes(candidate);
          if (matches.length === 0) return false;
          return matches.every(({ node }) => preExistingNodes.has(node));
        },
        dispose() {
          observer.disconnect();
          preExistingNodes.clear();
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
      spec: {
        selector: step.selector || "",
        text: step.text || "",
        matchText: step.matchText || "",
      },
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
        for (const [frame, frameHandles] of byFrame.entries()) {
          const probe = await installFramePreExistingProbe(frame, frameHandles, state.spec).catch(() => null);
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

  async function isHandleVisiblyRendered(elementHandle, matchSpec) {
    return elementHandle.evaluate((root, spec) => {
      const clean = (v) => String(v ?? "").replace(/\s+/g, " ").trim();
      const hasHiddenAncestor = (node) => {
        for (let cur = node; cur && cur.nodeType === 1; cur = cur.parentElement || cur.getRootNode?.()?.host || null) {
          if (cur.hasAttribute?.("hidden")) return true;
        }
        return false;
      };
      const isVisiblyRendered = (node) => {
        if (!node || node.nodeType !== 1 || !node.isConnected) return false;
        if (hasHiddenAncestor(node)) return false;
        const win = node.ownerDocument?.defaultView || window;
        const style = win.getComputedStyle(node);
        if (typeof node.checkVisibility === "function") {
          if (!node.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return false;
        } else {
          for (let cur = node; cur && cur.nodeType === 1; cur = cur.parentElement || cur.getRootNode?.()?.host || null) {
            const st = win.getComputedStyle(cur);
            if (st.display === "none" || st.visibility === "hidden" || st.visibility === "collapse" || Number(st.opacity) === 0) {
              return false;
            }
          }
        }
        if (style.display === "contents") {
          const r = node.getBoundingClientRect();
          return r.width > 0 || r.height > 0 || [...node.childNodes].some((c) =>
            c.nodeType === 1 ? isVisiblyRendered(c) : Boolean(clean(c.nodeValue)));
        }
        const r = node.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      };
      if (!isVisiblyRendered(root)) return false;
      if (!spec?.matchText && !spec?.text) return true;
      const readNodeVisibleTexts = (node) => {
        if (!isVisiblyRendered(node)) return null;
        if (node.tagName === "INPUT") {
          const t = (node.getAttribute("type") || "text").toLowerCase();
          const val = ["button", "submit", "reset"].includes(t) ? clean(node.value) : "";
          return { rendered: val, dom: val };
        }
        const win = node.ownerDocument?.defaultView || window;
        let domRaw = "";
        let renderedRaw = "";
        let skippedTransparentOrShadow = Boolean(node.shadowRoot);
        const walk = (current) => {
          if (current.shadowRoot) skippedTransparentOrShadow = true;
          const nodes = current.shadowRoot ? current.shadowRoot.childNodes : current.childNodes;
          for (const child of nodes) {
            if (child.nodeType === 3) {
              const txt = child.nodeValue || "";
              if (!txt) continue;
              domRaw += txt;
              const tf = win.getComputedStyle(current).textTransform;
              renderedRaw += tf === "uppercase"
                ? txt.toUpperCase()
                : tf === "lowercase"
                  ? txt.toLowerCase()
                  : txt;
            } else if (child.nodeType === 1) {
              const tag = child.tagName.toLowerCase();
              if (tag === "script" || tag === "style" || tag === "noscript" || tag === "template") continue;
              if (tag === "br") {
                domRaw += " ";
                renderedRaw += " ";
                continue;
              }
              if (!isVisiblyRendered(child)) {
                const st = win.getComputedStyle(child);
                if (st.display !== "none" && st.visibility !== "hidden" && st.visibility !== "collapse" && !hasHiddenAncestor(child)) {
                  skippedTransparentOrShadow = true;
                }
                continue;
              }
              const display = win.getComputedStyle(child).display;
              const pad = display !== "inline" && display !== "contents";
              if (pad) {
                domRaw += " ";
                renderedRaw += " ";
              }
              if (tag === "input") {
                const t = (child.getAttribute("type") || "text").toLowerCase();
                if (["button", "submit", "reset"].includes(t)) {
                  const v = child.value || "";
                  domRaw += v;
                  renderedRaw += v;
                }
              } else {
                walk(child);
              }
              if (pad) {
                domRaw += " ";
                renderedRaw += " ";
              }
            }
          }
        };
        walk(node);
        const dom = clean(domRaw);
        const rendered = skippedTransparentOrShadow
          ? clean(renderedRaw)
          : clean(node.innerText ?? renderedRaw);
        return { rendered, dom };
      };
      const matchesExpectedText = (texts, expected) =>
        Boolean(texts && (texts.rendered === expected || texts.dom === expected));
      if (spec.matchText) {
        const hasVisibleMatch = (el) => {
          if (!isVisiblyRendered(el)) return false;
          const childEls = [...(el.shadowRoot ? el.shadowRoot.children : []), ...el.children];
          for (const child of childEls) {
            const tag = child.tagName.toLowerCase();
            if (tag === "script" || tag === "style" || tag === "noscript" || tag === "template") continue;
            if (hasVisibleMatch(child)) return true;
          }
          return matchesExpectedText(readNodeVisibleTexts(el), spec.matchText);
        };
        return hasVisibleMatch(root);
      }
      return matchesExpectedText(readNodeVisibleTexts(root), spec.text);
    }, matchSpec).catch(() => false);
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
            if (await isHandleVisiblyRendered(h, state.spec)) visibleHandles.push(h);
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
