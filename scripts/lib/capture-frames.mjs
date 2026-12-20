import { selectFrameElement } from "./capture-locators.mjs";

const DETACHED_ERROR_RE = /detach|destroyed|cannot find context|target closed|page closed|frame was detached/i;

export function normalizeFrameChain(frame) {
  if (typeof frame === "string") {
    const trimmed = frame.trim();
    return trimmed ? trimmed : undefined;
  }
  if (Array.isArray(frame)) {
    const parts = frame.map((item) => (typeof item === "string" ? item.trim() : "")).filter(Boolean);
    if (parts.length !== frame.length || parts.length === 0) return undefined;
    return parts.length === 1 ? parts[0] : parts;
  }
  return undefined;
}

export function isDescendantFrame(candidate, ancestor) {
  let current = candidate;
  while (current) {
    if (current === ancestor) return true;
    current = current.parentFrame?.() || null;
  }
  return false;
}

export function isFrameOrAncestorDetached(frame, mainFrame) {
  let current = frame;
  while (current && current !== mainFrame) {
    if (current.isDetached?.()) return true;
    current = current.parentFrame?.() || null;
  }
  return false;
}

export async function resolveFrameChainLive(frame, mainFrame) {
  if (!frame || frame === mainFrame) return { frame: undefined, unresolved: false, detached: false };
  const chain = [];
  let current = frame;
  let sawDetached = false;
  while (current && current !== mainFrame) {
    if (current.isDetached?.()) {
      return { frame: undefined, unresolved: true, detached: true };
    }
    let selector = "";
    let handle = null;
    try {
      handle = await current.frameElement();
      if (handle) {
        selector = await handle.evaluate(selectFrameElement);
      } else if (current.isDetached?.()) {
        sawDetached = true;
      }
    } catch (error) {
      // The page can close before Playwright marks its child frames detached.
      if (current.page().isClosed() || current.isDetached?.() || DETACHED_ERROR_RE.test(String(error?.message || error || ""))) {
        sawDetached = true;
      }
      selector = "";
    } finally {
      if (handle) await handle.dispose().catch(() => {});
    }
    if (!selector) {
      return {
        frame: undefined,
        unresolved: true,
        detached: sawDetached || isFrameOrAncestorDetached(frame, mainFrame),
      };
    }
    chain.unshift(selector);
    current = current.parentFrame();
  }
  return { frame: chain.length === 1 ? chain[0] : chain, unresolved: false, detached: false };
}

// Verify after a frame detaches that a candidate pre-interaction selector chain
// does NOT match another surviving sibling/transferred frame in the live page.
export async function verifyDetachedChainUnambiguous(page, detachedFrame, chain) {
  const normalized = normalizeFrameChain(chain);
  if (!normalized || !page || page.isClosed?.()) return false;
  const segments = Array.isArray(normalized) ? normalized : [normalized];
  const mainFrame = page.mainFrame();

  // Walk the detached frame's ancestor chain to locate the outermost detached level.
  const ancestry = [];
  let cur = detachedFrame;
  while (cur && cur !== mainFrame) {
    ancestry.unshift(cur);
    cur = cur.parentFrame?.() || null;
  }
  const outermostDetachedIdx = ancestry.length === segments.length
    ? ancestry.findIndex((f) => f.isDetached?.())
    : -1;

  try {
    let scope = page;
    for (let i = 0; i < segments.length; i += 1) {
      const count = await scope.locator(segments[i]).count();
      if (i === outermostDetachedIdx) {
        // At the detached boundary, any surviving match belongs to another frame (e.g. transferred id/name or duplicate sibling).
        return count === 0;
      }
      if (i === segments.length - 1) {
        return count === 0;
      }
      if (count === 0) return true;
      if (count > 1) return false;
      scope = scope.frameLocator(segments[i]);
    }
    return false;
  } catch {
    return false;
  }
}

export function createUnresolvedIframeStep(payload, { reason = "unresolved" } = {}) {
  const action = payload?.action || "interaction";
  const detail = payload?.name || payload?.label || payload?.text || payload?.selector || "";
  const subject = detail ? ` (${String(detail).replace(/\s+/g, " ").trim().slice(0, 60)})` : "";
  const why = reason === "close"
    ? "browser closed while resolving its iframe selector"
    : reason === "timeout"
      ? "iframe selector resolution timed out"
      : reason === "interrupted"
        ? "its iframe detached before click completed"
        : reason === "stale" || reason === "ambiguous"
          ? "its iframe selector became ambiguous or transferred to another frame"
          : "its iframe selector could not be resolved reliably";
  const matchText = `Manual step required: iframe ${action}${subject} skipped automatic targeting because ${why}; verify and restore or remove this step before replay`;
  const selector = typeof payload?.selector === "string" && payload.selector.trim()
    ? payload.selector.trim()
    : "iframe";
  return {
    action: "focus",
    within: null,
    selector,
    matchText,
    caption: matchText,
    manualRequired: "unresolved-iframe",
    at: payload?.at ?? Date.now(),
  };
}

export function createUnsupportedPopupStep(payload) {
  const action = payload?.action || "interaction";
  const detail = payload?.name || payload?.label || payload?.text || payload?.selector || "";
  const subject = detail ? ` (${String(detail).replace(/\s+/g, " ").trim().slice(0, 60)})` : "";
  const matchText = `Manual step required: popup tab ${action}${subject} cannot be replayed automatically; keep the flow in one tab or replace this step before replay`;
  const selector = typeof payload?.selector === "string" && payload.selector.trim()
    ? payload.selector.trim()
    : "body";
  return {
    action: "focus",
    within: null,
    selector,
    matchText,
    caption: matchText,
    manualRequired: "popup-page",
    at: payload?.at ?? Date.now(),
  };
}

export function createFrameIdentityCache(page) {
  const cache = new WeakMap();
  const inFlight = new WeakMap();
  let epoch = 0;

  const remember = (frame, chain, expectedEpoch = epoch) => {
    if (!frame || expectedEpoch !== epoch) return;
    const normalized = normalizeFrameChain(chain);
    if (normalized) {
      cache.set(frame, { chain: normalized, epoch: expectedEpoch });
    } else {
      cache.delete(frame);
    }
  };

  const invalidate = (frame) => {
    if (frame) cache.delete(frame);
  };

  const invalidateAll = () => {
    epoch += 1;
  };

  const get = (frame) => {
    if (!frame) return undefined;
    const entry = cache.get(frame);
    if (!entry || entry.epoch !== epoch) return undefined;
    return entry.chain;
  };

  const refresh = (frame) => {
    if (!frame || frame === page.mainFrame() || frame.isDetached?.() || page.isClosed?.()) {
      return Promise.resolve(undefined);
    }
    const startEpoch = epoch;
    const existing = inFlight.get(frame);
    if (existing && existing.epoch === startEpoch) return existing.promise;
    const promise = resolveFrameChainLive(frame, page.mainFrame())
      .then((res) => {
        if (startEpoch !== epoch) return undefined;
        if (!res.unresolved && res.frame) {
          remember(frame, res.frame, startEpoch);
          return res.frame;
        }
        if (res.unresolved && !res.detached) {
          cache.delete(frame);
        }
        return undefined;
      })
      .catch(() => undefined)
      .finally(() => {
        if (inFlight.get(frame)?.promise === promise) inFlight.delete(frame);
      });
    inFlight.set(frame, { epoch: startEpoch, promise });
    return promise;
  };

  const refreshAll = async () => {
    if (page.isClosed?.()) return;
    const frames = page.frames().filter((f) => f !== page.mainFrame() && !f.isDetached?.());
    await Promise.all(frames.map((f) => refresh(f)));
  };

  return {
    get,
    getEpoch() {
      return epoch;
    },
    async waitPending(frame, timeoutMs = 100) {
      if (!frame) return undefined;
      const existing = get(frame);
      if (existing) return existing;
      const pending = inFlight.get(frame);
      if (!pending || pending.epoch !== epoch) return undefined;
      let timer;
      try {
        const res = await Promise.race([
          pending.promise,
          new Promise((resolve) => { timer = setTimeout(() => resolve(undefined), timeoutMs); }),
        ]);
        return res || get(frame);
      } finally {
        clearTimeout(timer);
      }
    },
    remember,
    invalidate,
    invalidateAll,
    refresh,
    refreshAll,
  };
}
