// A final element wait names the result. Without one, look only for a
// changed announcement after a submit-like action. Never inspect page text
// for a keyword or make another interaction to find a target.
export function resultStep(steps, tail, transition) {
  if (tail < transition * 1000 + 500 || steps.some(step => step.action === "focus")) return;
  const last = steps.findLast(step => !["wait", "screenshot"].includes(step.action));
  if (!last || last.zoom === false) return;
  if (last.action === "waitFor") {
    // Waiting for the result also serves as an assertion in overview shots.
    const action = steps.findLast(step => !["wait", "waitFor", "screenshot"].includes(step.action));
    if (last.url || action?.zoom === false) return;
    return last;
  }
  if (["click", "dblclick", "select", "upload", "drag"].includes(last.action) ||
      (last.action === "press" && (last.key ?? "Enter") === "Enter")) return last;
}

export async function watchStatus(page) {
  // The handle lives only in this document. Neither the before nor after
  // message crosses the browser boundary. Navigation invalidates the probe.
  const probe = await page.evaluateHandle(() => {
    const selector = 'output,[role="status"],[role="alert"],[aria-live="polite"],[aria-live="assertive"]';
    const snapshot = () => {
      const visible = new Map();
      for (const el of document.querySelectorAll(selector)) {
        const text = el.textContent.trim();
        if (!text || el.closest('[aria-hidden="true"],[aria-busy="true"]')) continue;
        const { x, y, width, height } = el.getBoundingClientRect();
        if (width < 4 || height < 4 || !el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) continue;
        const hit = document.elementFromPoint(x + width / 2, y + height / 2);
        if (hit && el.contains(hit)) visible.set(el, { text, box: { x, y, width, height } });
      }
      return visible;
    };
    const before = snapshot();
    let first;
    return () => {
      const changed = [...snapshot()].filter(([el, item]) => before.get(el)?.text !== item.text);
      if (changed.length !== 1) return;
      const [el, item] = changed[0];
      if (first && (el !== first.el || item.text !== first.text)) return;
      first = { el, text: item.text };
      return item.box;
    };
  });
  return () => probe.evaluate(read => read());
}

export async function uniqueWaitBounds(locator) {
  // waitFor already succeeded. Snapshot the current matches without polling
  // for a missing result or timing out a queued query on a busy renderer.
  const matches = await locator.filter({ visible: true }).elementHandles();
  try {
    if (matches.length !== 1) return;
    const [target] = matches;
    const visible = await target.evaluate(el => {
      if (!el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return false;
      const { x, y, width, height } = el.getBoundingClientRect();
      return el.contains(document.elementFromPoint(x + width / 2, y + height / 2));
    });
    // The DOM hit test is local to the frame. Playwright supplies page coordinates.
    if (visible) return await target.boundingBox();
  } finally {
    await Promise.all(matches.map(handle => handle.dispose()));
  }
}

// Compare both ends of the existing tail. A disappearing notice or moving
// result is not a reliable final shot. Leave the page and the story unchanged.
export async function recordTail(page, tail, startedAt, viewport, read) {
  const start = Date.now();
  const box = await read?.().catch(() => undefined);
  const t = Date.now() - startedAt;
  await page.waitForTimeout(Math.max(0, tail - (Date.now() - start)));
  if (!box || box.width <= 0 || box.height <= 0 || box.x < 0 || box.y < 0 ||
      box.x + box.width > viewport.width || box.y + box.height > viewport.height) return;
  const final = await read().catch(() => undefined);
  if (!final || ["x", "y", "width", "height"].some(k => Math.abs(box[k] - final[k]) > 1)) return;
  return { action: "focus", t, tEnd: t, x: box.x + box.width / 2, y: box.y + box.height / 2,
    focusBounds: box, label: "Automatic result" };
}
