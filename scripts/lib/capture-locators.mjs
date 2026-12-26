// Browser-injectable capture locator and WAI-ARIA accessible name engine.
// Every exported function injected via Playwright addInitScript / evaluate
// must remain self-contained (zero outer module closures).

export function selectFrameElement(el) {
  if (!el || el.nodeType !== 1 || !el.isConnected) return "";
  const doc = el.ownerDocument;
  if (!doc) return "";
  const escAttr = (v) => String(v).replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  const tag = el.tagName.toLowerCase();
  for (const attr of ["data-testid", "data-test", "data-cy", "id", "name", "title"]) {
    const val = el.getAttribute(attr);
    if (!val) continue;
    const sel = attr === "id" ? `#${CSS.escape(val)}` : `${tag}[${attr}="${escAttr(val)}"]`;
    if (doc.querySelectorAll(sel).length === 1) return sel;
  }
  const src = el.getAttribute("src");
  if (src) {
    // Absolute src values carry the current host/port, so match the path
    // instead: `iframe[src*="/embed"]` still works on another origin.
    let sel = `${tag}[src="${escAttr(src)}"]`;
    if (/^(?:[a-z][a-z0-9+.-]*:)?\/\//i.test(src)) {
      sel = "";
      try {
        const url = new URL(src, doc.baseURI);
        const tail = `${url.pathname}${url.search}${url.hash}`;
        if (tail.length > 1) {
          const exact = `${tag}[src="${escAttr(tail)}"]`;
          sel = doc.querySelectorAll(exact).length === 1
            ? exact
            : `${tag}[src*="${escAttr(tail)}"]`;
        }
      } catch {
        sel = "";
      }
    }
    if (sel && doc.querySelectorAll(sel).length === 1) return sel;
  }
  const all = [...doc.querySelectorAll(tag)];
  if (all.length === 1) return tag;

  const transientRe = /^(?:active|inactive|hover|hovered|focus|focused|focus-visible|focus-within|selected|unselected|checked|unchecked|open|opened|closed|expanded|collapsed|pressed|disabled|enabled|current|loading|busy|dragging|highlighted|visited|dirty|touched|valid|invalid|error|is-[a-z-]+|has-[a-z-]+|aria-[a-z-]+|mui-(?:active|selected|checked|disabled|expanded|focused|focusvisible|error))$|(?:--|[-_])(?:active|selected|focused|hovered|current|checked|expanded|open|disabled)$/i;
  const parts = [];
  let node = el;
  let positional = false;
  while (node && node.nodeType === 1 && parts.length < 8) {
    let part = node.tagName.toLowerCase();
    if (node.id && doc.querySelectorAll(`#${CSS.escape(node.id)}`).length === 1) {
      parts.unshift(`#${CSS.escape(node.id)}`);
      break;
    }
    const stableClasses = [...(node.classList || [])].filter((c) => c && !transientRe.test(c)).slice(0, 2);
    if (stableClasses.length) {
      part += "." + stableClasses.map((c) => CSS.escape(c)).join(".");
    }
    const parent = node.parentElement;
    if (parent) {
      const siblings = [...parent.children].filter((c) => c.tagName === node.tagName);
      if (siblings.length > 1) {
        positional = true;
        part += `:nth-of-type(${siblings.indexOf(node) + 1})`;
      }
    }
    parts.unshift(part);
    const candidate = parts.join(" > ");
    if (!positional && doc.querySelectorAll(candidate).length === 1) return candidate;
    node = parent;
  }
  const pathSel = parts.join(" > ");
  if (!positional && pathSel && doc.querySelectorAll(pathSel).length === 1) return pathSel;
  return "";
}

export function createCaptureLocatorEngine(doc, win, frameElementSelectorFn) {
  const escapeAttr = (value) => String(value).replace(/[\\"]/g, "\\$&")
    .replace(/[\n\r\f]/g, (char) => CSS.escape(char));
  const cleanText = (value) => String(value || "").replace(/\s+/g, " ").trim();
  const PUA_ONLY_RE = /^[\uE000-\uF8FF\u{F0000}-\u{FFFFD}\u{100000}-\u{10FFFD}\s]+$/u;
  // A unique ID in this document can still be regenerated on every replay.
  const UUID_RE = /[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}/i;
  const stableAttr = (el, attr) => {
    const value = el.getAttribute(attr);
    return value && !UUID_RE.test(value) ? value : null;
  };
  const REACT_AUTO_ID_RE = /^:r[0-9a-z]+:$/i;
  const unstableId = (id) => REACT_AUTO_ID_RE.test(id) || UUID_RE.test(id);
  const TRANSIENT_CLASS_RE = /^(?:active|inactive|hover|hovered|focus|focused|focus-visible|focus-within|selected|unselected|checked|unchecked|open|opened|closed|expanded|collapsed|pressed|disabled|enabled|current|loading|busy|dragging|highlighted|visited|dirty|touched|valid|invalid|error|is-[a-z-]+|has-[a-z-]+|aria-[a-z-]+|mui-(?:active|selected|checked|disabled|expanded|focused|focusvisible|error))$|(?:--|[-_])(?:active|selected|focused|hovered|current|checked|expanded|open|disabled)$/i;
  const stableClassesOf = (el, limit = Infinity) => {
    const out = [];
    for (const c of el?.classList || []) {
      if (!c || UUID_RE.test(c) || TRANSIENT_CLASS_RE.test(c)) continue;
      out.push(c);
      if (out.length >= limit) break;
    }
    return out;
  };
  const ROLE_SELECTORS = {
    spinbutton: 'input[type="number"], [role="spinbutton"]',
    textbox: 'input, textarea, [role="textbox"]',
    button: 'button, [role~="button"], input[type="button"], input[type="submit"], input[type="reset"], input[type="image"]',
    link: 'a[href], [role~="link"]',
    tab: '[role~="tab"]',
    menuitem: '[role~="menuitem"]',
  };

  function isElementVisible(el) {
    if (!el || el.nodeType !== 1 || !el.isConnected) return false;
    // Note: Playwright's `.filter({ visible: true })` still counts `[inert]` elements as visible,
    // so do not hide `[inert]` controls here or capture would misjudge uniqueness.
    if (el.closest("[hidden]")) return false;
    let cur = el;
    while (cur && cur.nodeType === 1) {
      const style = win.getComputedStyle(cur);
      if (style.display === "none") return false;
      cur = cur.parentElement;
    }
    const style = win.getComputedStyle(el);
    if (style.visibility === "hidden" || style.visibility === "collapse") return false;
    if (style.display === "contents") {
      const box = el.getBoundingClientRect();
      return box.width > 0 || box.height > 0;
    }
    const rects = el.getClientRects();
    for (const r of rects) {
      if (r.width > 0 && r.height > 0) return true;
    }
    return false;
  }

  function isVisuallyHiddenSrOnly(el) {
    if (!el || el.nodeType !== 1) return false;
    const style = win.getComputedStyle(el);
    const box = el.getBoundingClientRect();
    const tiny = box.width <= 1 && box.height <= 1;
    if (!tiny) return false;
    return style.overflow === "hidden" || style.clip !== "auto" || (style.clipPath && style.clipPath !== "none");
  }

  function parseCssStrings(segment) {
    let out = "";
    let i = 0;
    let parenDepth = 0;
    while (i < segment.length) {
      const ch = segment[i];
      if (parenDepth > 0) {
        if (ch === '"' || ch === "'") {
          const q = ch;
          i += 1;
          while (i < segment.length && segment[i] !== q) {
            if (segment[i] === "\\") i += 1;
            i += 1;
          }
          if (i < segment.length) i += 1;
        } else {
          if (ch === "(") parenDepth += 1;
          else if (ch === ")") parenDepth -= 1;
          i += 1;
        }
        continue;
      }
      if (ch === "(") {
        parenDepth = 1;
        i += 1;
        continue;
      }
      if (ch === '"' || ch === "'") {
        const quote = ch;
        i += 1;
        let token = "";
        while (i < segment.length && segment[i] !== quote) {
          if (segment[i] === "\\" && i + 1 < segment.length) {
            i += 1;
            if (/[0-9a-fA-F]/.test(segment[i])) {
              let hex = "";
              while (i < segment.length && hex.length < 6 && /[0-9a-fA-F]/.test(segment[i])) {
                hex += segment[i++];
              }
              if (segment[i] === " ") i += 1;
              const cp = parseInt(hex, 16);
              if (Number.isFinite(cp) && cp > 0) token += String.fromCodePoint(cp);
            } else {
              token += segment[i++];
            }
          } else {
            token += segment[i++];
          }
        }
        if (i < segment.length && segment[i] === quote) i += 1;
        out += token;
      } else {
        i += 1;
      }
    }
    return out;
  }

  function parsePseudoContent(raw) {
    if (!raw || raw === "none" || raw === "normal") return "";
    let inQuote = null;
    let parenDepth = 0;
    let slashIndex = -1;
    for (let i = 0; i < raw.length; i += 1) {
      const ch = raw[i];
      if (inQuote) {
        if (ch === "\\") { i += 1; continue; }
        if (ch === inQuote) inQuote = null;
      } else if (ch === '"' || ch === "'") {
        inQuote = ch;
      } else if (ch === "(") {
        parenDepth += 1;
      } else if (ch === ")" && parenDepth > 0) {
        parenDepth -= 1;
      } else if (ch === "/" && parenDepth === 0) {
        slashIndex = i;
        break;
      }
    }
    const target = slashIndex >= 0 ? raw.slice(slashIndex + 1) : raw;
    return parseCssStrings(target);
  }

  function isHiddenForName(el, includeHidden) {
    if (!el || el.nodeType !== 1) return true;
    if (includeHidden) return false;
    if (el.getAttribute("aria-hidden") === "true") return true;
    if (el.hasAttribute("hidden")) return true;
    const style = win.getComputedStyle(el);
    if (style.display === "none") return true;
    if (style.visibility === "hidden" || style.visibility === "collapse") return true;
    return false;
  }

  function getPseudoInfo(el, pseudo, includeHidden) {
    if (!el || el.nodeType !== 1) return { text: "", pad: false };
    if (isHiddenForName(el, includeHidden)) return { text: "", pad: false };
    const style = win.getComputedStyle(el, pseudo);
    if (style.display === "none") return { text: "", pad: false };
    if (!includeHidden && (style.visibility === "hidden" || style.visibility === "collapse")) return { text: "", pad: false };
    const text = parsePseudoContent(style.content);
    return { text, pad: Boolean(text) && style.display !== "inline" };
  }

  function computeNameRaw(el, { allowLabelledBy = true, includeHidden = false, visited = new Set(), isRoot = false } = {}) {
    if (!el || el.nodeType !== 1) return "";
    if (!isRoot && isHiddenForName(el, includeHidden)) return "";

    const tag = el.tagName.toLowerCase();
    if (tag === "script" || tag === "style" || tag === "noscript" || tag === "template") return "";

    // 2B. aria-labelledby (never recurses into nested aria-labelledby on referenced nodes)
    if (allowLabelledBy && el.hasAttribute("aria-labelledby")) {
      const ids = cleanText(el.getAttribute("aria-labelledby")).split(" ").filter(Boolean);
      if (ids.length > 0) {
        const root = el.getRootNode?.() || doc;
        const parts = [];
        for (const id of ids) {
          const ref = typeof root.getElementById === "function" ? root.getElementById(id) : doc.getElementById(id);
          if (!ref) continue;
          const refVisited = new Set(visited);
          if (ref !== el) refVisited.add(el);
          const text = cleanText(computeNameRaw(ref, {
            allowLabelledBy: false,
            includeHidden: true,
            visited: refVisited,
            isRoot: true,
          }));
          if (text) parts.push(text);
        }
        const joined = cleanText(parts.join(" "));
        if (joined) return joined;
      }
    }

    // 2C. aria-label
    const ariaLabel = cleanText(el.getAttribute("aria-label"));
    if (ariaLabel) return ariaLabel;

    // 2D. Native host-language naming
    if (tag === "img") {
      const roleAttr = cleanText(el.getAttribute("role")).toLowerCase().split(" ")[0];
      if (roleAttr === "presentation" || roleAttr === "none") return "";
      const alt = el.getAttribute("alt");
      if (alt !== null) return cleanText(alt);
    }
    if (tag === "input") {
      const type = (el.getAttribute("type") || "text").toLowerCase();
      if (type === "button" || type === "submit" || type === "reset") {
        const val = el.getAttribute("value");
        if (val !== null) return cleanText(val);
        if (type === "submit") return "Submit";
        if (type === "reset") return "Reset";
        return "";
      }
      if (type === "image") {
        const alt = el.getAttribute("alt");
        if (alt !== null) return cleanText(alt);
        const val = el.getAttribute("value");
        if (val !== null) return cleanText(val);
        return "Submit";
      }
    }
    if (tag === "svg") {
      const roleAttr = cleanText(el.getAttribute("role")).toLowerCase().split(" ")[0];
      if (roleAttr === "presentation" || roleAttr === "none") return "";
      for (const child of el.children) {
        if (child.localName === "title") {
          const t = cleanText(child.textContent);
          if (t) return t;
        }
      }
      return "";
    }

    if (isRoot && el.labels?.length) {
      const labelParts = [];
      for (const lbl of el.labels) {
        if (visited.has(lbl)) continue;
        const nextVisited = new Set(visited);
        nextVisited.add(el);
        nextVisited.add(lbl);
        const t = cleanText(computeNameRaw(lbl, {
          allowLabelledBy: true,
          includeHidden: false,
          visited: nextVisited,
          isRoot: false,
        }));
        if (t) labelParts.push(t);
      }
      const labelName = cleanText(labelParts.join(" "));
      if (labelName) return labelName;
    }

    // 2F. Name from content (::before + children + ::after)
    const nextVisited = new Set(visited);
    nextVisited.add(el);
    let acc = "";
    const appendPart = (text, pad) => {
      if (!text) return;
      acc += pad ? ` ${text} ` : text;
    };

    const beforeInfo = getPseudoInfo(el, "::before", includeHidden);
    if (beforeInfo.text) appendPart(beforeInfo.text, beforeInfo.pad);

    for (const child of el.childNodes) {
      if (child.nodeType === 3) {
        acc += child.nodeValue || "";
      } else if (child.nodeType === 1) {
        if (nextVisited.has(child)) continue;
        if (isHiddenForName(child, includeHidden)) continue;
        const childTag = child.tagName.toLowerCase();
        if (childTag === "script" || childTag === "style" || childTag === "noscript" || childTag === "template") continue;
        if (childTag === "br") {
          acc += " ";
          continue;
        }
        const childDisplay = win.getComputedStyle(child).display;
        const isPadded = childDisplay !== "inline";
        if (childTag === "input" && !["button", "submit", "reset", "image", "hidden"].includes((child.getAttribute("type") || "text").toLowerCase())) {
          appendPart(child.value || "", true);
          continue;
        }
        if (childTag === "textarea") {
          appendPart(child.value || "", true);
          continue;
        }
        if (childTag === "select") {
          const opt = child.options?.[child.selectedIndex];
          appendPart(cleanText(opt?.label || opt?.textContent || ""), true);
          continue;
        }
        const childText = computeNameRaw(child, {
          allowLabelledBy,
          includeHidden,
          visited: nextVisited,
          isRoot: false,
        });
        if (childText) appendPart(childText, isPadded);
      }
    }

    const afterInfo = getPseudoInfo(el, "::after", includeHidden);
    if (afterInfo.text) appendPart(afterInfo.text, afterInfo.pad);

    if (cleanText(acc)) return acc;

    // 2I. Tooltip title fallback (suppressed on presentational elements without global ARIA name)
    const roleAttr = cleanText(el.getAttribute("role")).toLowerCase().split(" ")[0];
    if (roleAttr !== "presentation" && roleAttr !== "none") {
      const titleAttr = cleanText(el.getAttribute("title"));
      if (titleAttr) return titleAttr;
    }

    return "";
  }

  function computeAccessibleName(el) {
    return cleanText(computeNameRaw(el, { allowLabelledBy: true, includeHidden: false, visited: new Set(), isRoot: true }));
  }

  function getControlRole(el) {
    if (!el || el.nodeType !== 1) return "";
    const explicit = cleanText(el.getAttribute("role")).toLowerCase().split(" ")[0];
    if (explicit) {
      if (explicit === "presentation" || explicit === "none") return "";
      return explicit;
    }
    const tag = el.tagName.toLowerCase();
    if (tag === "textarea") return "textbox";
    if (tag === "button") return "button";
    if (tag === "a" && el.hasAttribute("href")) return "link";
    if (tag === "input") {
      const type = (el.getAttribute("type") || "text").toLowerCase();
      if (["button", "submit", "reset", "image"].includes(type)) return "button";
      if (type === "number") return "spinbutton";
      if (["text", "tel", "url", "email"].includes(type) && !el.hasAttribute("list")) return "textbox";
      if (type === "checkbox") return "checkbox";
      if (type === "radio") return "radio";
    }
    return "";
  }

  function findVisibleByRoleAndName(scope, role, name) {
    const selector = ROLE_SELECTORS[role];
    if (!selector) return [];
    return [...scope.querySelectorAll(selector)].filter((node) => {
      if (getControlRole(node) !== role) return false;
      if (node.closest('[aria-hidden="true"]')) return false;
      if (!isElementVisible(node)) return false;
      return computeAccessibleName(node) === name;
    });
  }

  function cssPath(el) {
    if (!el || el.nodeType !== 1) return "";
    if (el.id && !unstableId(el.id) && doc.querySelectorAll(`#${CSS.escape(el.id)}`).length === 1) {
      return `#${CSS.escape(el.id)}`;
    }
    const classes = stableClassesOf(el, 2).map((name) => `.${CSS.escape(name)}`).join("");
    const leaf = `${el.tagName.toLowerCase()}${classes}`;
    const uniquelyMatches = (selector) => {
      const matches = doc.querySelectorAll(selector);
      return matches.length === 1 && matches[0] === el;
    };
    if (uniquelyMatches(leaf)) return leaf;
    const anchor = el.parentElement?.closest("[id]");
    if (anchor && !unstableId(anchor.id)) {
      const scoped = `#${CSS.escape(anchor.id)} ${leaf}`;
      if (uniquelyMatches(scoped)) return scoped;
    }
    const parts = [];
    let node = el;
    while (node && node.nodeType === 1) {
      let part = node.tagName.toLowerCase();
      const nodeClasses = stableClassesOf(node, 2);
      if (nodeClasses.length) {
        part += "." + nodeClasses.map((c) => CSS.escape(c)).join(".");
      }
      const parent = node.parentElement;
      if (parent) {
        const siblings = [...parent.children].filter((c) => c.tagName === node.tagName);
        if (siblings.length > 1) {
          part += `:nth-of-type(${siblings.indexOf(node) + 1})`;
        }
      }
      parts.unshift(part);
      if (node.id && !unstableId(node.id) && doc.querySelectorAll(`#${CSS.escape(node.id)}`).length === 1) {
        parts[0] = `#${CSS.escape(node.id)}`;
        break;
      }
      const candidate = parts.join(" > ");
      if (uniquelyMatches(candidate)) return candidate;
      node = parent;
    }
    return parts.join(" > ");
  }

  function controlLabel(el, includeContent = true) {
    if (!el || el.nodeType !== 1) return "";
    if (!includeContent) {
      if (el.hasAttribute("aria-labelledby")) {
        const ids = cleanText(el.getAttribute("aria-labelledby")).split(" ").filter(Boolean);
        const root = el.getRootNode?.() || doc;
        const text = cleanText(ids.map((id) => {
          const ref = typeof root.getElementById === "function" ? root.getElementById(id) : doc.getElementById(id);
          return ref ? computeNameRaw(ref, { allowLabelledBy: false, includeHidden: true, visited: new Set([el]), isRoot: true }) : "";
        }).join(" "));
        if (text) return text;
      }
      const aria = cleanText(el.getAttribute?.("aria-label"));
      if (aria) return aria;
      if (el.labels?.length) {
        // Naming the field excludes its own current value from a wrapping label.
        const text = computeAccessibleName(el);
        if (text) return text;
      }
      return cleanText(el.getAttribute?.("placeholder") || el.getAttribute?.("aria-placeholder"));
    }
    const accName = computeAccessibleName(el);
    if (accName) return accName;
    return cleanText(el.getAttribute?.("placeholder") || el.getAttribute?.("aria-placeholder") || el.innerText || el.textContent);
  }

  function hiddenIconTokens(node) {
    const hiddenNodes = [...node.querySelectorAll('[aria-hidden="true"]')];
    const tokens = [];
    for (const el of hiddenNodes) {
      const text = cleanText(el.textContent);
      if (!text) continue;
      // Prefer leaf-most aria-hidden elements so nested wrappers don't duplicate tokens.
      const hasChildWithSameText = [...el.querySelectorAll('[aria-hidden="true"]')]
        .some((child) => cleanText(child.textContent) === text);
      if (hasChildWithSameText) continue;
      if (!tokens.includes(text)) tokens.push(text);
    }
    return tokens;
  }

  function elementHasHiddenIconText(node, token) {
    for (const el of node.querySelectorAll('[aria-hidden="true"]')) {
      if (cleanText(el.textContent) === token) return true;
    }
    return false;
  }

  function uniqueHiddenIconControlLocator(scope, target, tag) {
    const visibleCandidates = [...scope.querySelectorAll(tag)].filter(isElementVisible);
    const tokens = hiddenIconTokens(target);
    if (tokens.length > 0) {
      // Drop pure numeric badges if non-numeric icon glyphs exist, unless needed for uniqueness.
      const nonNumeric = tokens.filter((t) => !/^\d+$/.test(t));
      const tokenSets = nonNumeric.length > 0 && nonNumeric.length < tokens.length
        ? [nonNumeric, tokens]
        : [tokens];
      for (const set of tokenSets) {
        if (set.every((t) => /^\d+$/.test(t))) continue;
        const matches = visibleCandidates.filter((cand) =>
          set.every((tok) => elementHasHiddenIconText(cand, tok)),
        );
        if (matches.length === 1 && matches[0] === target) {
          const selector = tag + set.map((t) => `:has([aria-hidden="true"]:text-is(${JSON.stringify(t)}))`).join("");
          return { selector };
        }
      }
    }
    // Pure icon elements rendered via CSS icon classes or data-icon attributes (no text)
    for (const iconEl of target.querySelectorAll('[data-icon], svg, i, span')) {
      const dataIcon = stableAttr(iconEl, "data-icon");
      if (dataIcon) {
        const sub = `[data-icon="${escapeAttr(dataIcon)}"]`;
        const matches = visibleCandidates.filter((cand) => Boolean(cand.querySelector(sub)));
        if (matches.length === 1 && matches[0] === target) {
          return { selector: `${tag}:has(${sub})` };
        }
      }
      for (const cls of iconEl.classList || []) {
        if (!cls || /\d/.test(cls) || TRANSIENT_CLASS_RE.test(cls)) continue;
        const sub = `.${CSS.escape(cls)}`;
        const matches = visibleCandidates.filter((cand) => Boolean(cand.querySelector(sub)));
        if (matches.length === 1 && matches[0] === target) {
          return { selector: `${tag}:has(${sub})` };
        }
      }
    }
    return null;
  }

  function uniqueNamedControlLocator(scope, target, tag, role, allowLink = false) {
    const labeledField = (role === "spinbutton" || role === "textbox") && target.labels?.length;
    const allowedRole = labeledField || role === "button" || role === "tab" || role === "menuitem" || (allowLink && role === "link");
    if (!allowedRole) return null;
    if (target.closest('[aria-hidden="true"]')) return null;
    const name = computeAccessibleName(target);
    if (name && name.length <= 120 && !UUID_RE.test(name)) {
      const matches = findVisibleByRoleAndName(scope, role, name);
      if (matches.length === 1 && matches[0] === target) {
        // For PUA-only CSS icon glyphs (e.g. ::before { content: "\e001" }), prefer a stable
        // non-positional selector if available; otherwise role+name still uniquely matches.
        if (PUA_ONLY_RE.test(name)) {
          for (const attr of ["data-testid", "data-test", "data-cy", "title"]) {
            const val = stableAttr(target, attr);
            if (!val) continue;
            const sel = `${tag}[${attr}="${escapeAttr(val)}"]`;
            const found = [...scope.querySelectorAll(sel)].filter(isElementVisible);
            if (found.length === 1 && found[0] === target) return { selector: sel };
          }
          if (target.id && !unstableId(target.id)) {
            const sel = `#${CSS.escape(target.id)}`;
            const found = [...scope.querySelectorAll(sel)].filter(isElementVisible);
            if (found.length === 1 && found[0] === target) return { selector: sel };
          }
        }
        return { role, name };
      }
      return null;
    }
    if (!name && !labeledField) {
      return uniqueHiddenIconControlLocator(scope, target, tag);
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
      const value = stableAttr(target, attr);
      if (!value || isIndexedAttr(attr, value, peers)) continue;
      const sel = `[${attr}="${escapeAttr(value)}"]`;
      if (doc.querySelectorAll(sel).length === 1) return { selector: sel };
    }
    for (const attr of ["name", "placeholder", "aria-placeholder", "aria-label"]) {
      const value = stableAttr(target, attr);
      if (!value || isIndexedAttr(attr, value, peers)) continue;
      const sel = `${tag}[${attr}="${escapeAttr(value)}"]`;
      if (doc.querySelectorAll(sel).length === 1) return { selector: sel };
    }
    if (target.id && !/\d/.test(target.id) && !unstableId(target.id)) {
      const sel = `#${CSS.escape(target.id)}`;
      if (doc.querySelectorAll(sel).length === 1) return { selector: sel };
    }
    return null;
  }

  // Read visible DOM text without CSS text-transform so `:text-is(...)` matches raw case-sensitive DOM text.
  function elementDomText(el) {
    if (!el || el.nodeType !== 1) return "";
    let acc = "";
    const visit = (node) => {
      for (const child of node.childNodes) {
        if (child.nodeType === 3) {
          acc += child.nodeValue || "";
        } else if (child.nodeType === 1) {
          const childTag = child.tagName.toLowerCase();
          if (childTag === "script" || childTag === "style" || childTag === "noscript" || childTag === "template") continue;
          if (childTag === "br") { acc += " "; continue; }
          if (child.hasAttribute("hidden")) continue;
          const style = win.getComputedStyle(child);
          if (style.display === "none" || style.visibility === "hidden" || style.visibility === "collapse") continue;
          visit(child);
        }
      }
    };
    visit(el);
    return cleanText(acc);
  }

  function rowMatchesDirectChildText(candidateRow, childPath, label) {
    let nodes = [candidateRow];
    for (const partTag of childPath) {
      const next = [];
      for (const cur of nodes) {
        for (const child of cur.children) {
          if (child.localName === partTag) next.push(child);
        }
      }
      nodes = next;
      if (!nodes.length) return false;
    }
    return nodes.some((node) => isElementVisible(node) && elementDomText(node) === label);
  }

  function rowHasExactVisibleText(candidateRow, label) {
    if (!candidateRow || !label) return false;
    if (isElementVisible(candidateRow) && elementDomText(candidateRow) === label) return true;
    for (const node of candidateRow.querySelectorAll("*")) {
      if (node.closest("script, style, noscript, template")) continue;
      if (!isElementVisible(node)) continue;
      if (node.tagName === "INPUT") {
        const t = (node.getAttribute("type") || "text").toLowerCase();
        if (["button", "submit", "reset"].includes(t) && cleanText(node.value) === label) return true;
        continue;
      }
      if (node.tagName === "TEXTAREA") continue;
      if (elementDomText(node) === label) return true;
    }
    return false;
  }

  function collectVisibleExactTexts() {
    const texts = new Set();
    const root = doc.documentElement;
    if (!root) return texts;
    const add = (raw) => {
      const val = cleanText(raw);
      if (val && val.length <= 120) texts.add(val);
    };
    const walker = doc.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT);
    for (let node; (node = walker.nextNode());) {
      if (node.nodeType === 3) {
        const parent = node.parentElement;
        if (!parent || parent.closest("#__tabretake_capture_hud, script, style, noscript, template")) continue;
        if (parent.closest("input, textarea") || parent.isContentEditable) continue;
        if (isElementVisible(parent)) add(node.nodeValue);
        continue;
      }
      if (node.id === "__tabretake_capture_hud" || node.closest?.("#__tabretake_capture_hud, script, style, noscript, template")) {
        continue;
      }
      const tag = node.tagName.toLowerCase();
      if (tag === "textarea" || node.isContentEditable) continue;
      if (!isElementVisible(node)) continue;
      if (tag === "input") {
        const t = (node.getAttribute("type") || "text").toLowerCase();
        if (["button", "submit", "reset"].includes(t)) add(node.value);
        continue;
      }
      add(elementDomText(node));
      if (tag === "button" || tag === "a" || node.hasAttribute("aria-label")) {
        add(computeAccessibleName(node));
      }
    }
    return texts;
  }

  const SENSITIVE_FIELD_ATTR_RE = /(?:^|[^a-z0-9])(?:pass(?:word|code|phrase)?|secret|token|api[-_]?key|private[-_]?key|access[-_]?key|credential|ssn|cvv|cvc|pin|otp|card[-_]?number)(?:$|[^a-z0-9])|密码|口令|密钥|令牌|验证码|身份证|银行卡/i;
  const SENSITIVE_AUTOCOMPLETE_RE = /\b(?:current-password|new-password|one-time-code|cc-[a-z-]+)\b/i;
  const SENSITIVE_VALUE_RE = /^(?:eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.|(?:sk|pk|ghp|gho|github_pat|glpat|xox[baprs]|AKIA)[-_A-Za-z0-9]{12,})$|^https?:\/\/[^/\s]+:[^/\s]+@/i;

  function isSensitiveField(el, value = "") {
    if (!el || el.nodeType !== 1) return false;
    const type = el.tagName === "INPUT" ? (el.getAttribute("type") || "text").toLowerCase() : "";
    if (type === "password" || type === "hidden") return true;
    const auto = cleanText(el.getAttribute?.("autocomplete"));
    if (auto && SENSITIVE_AUTOCOMPLETE_RE.test(auto)) return true;
    const hints = [
      el.getAttribute?.("name"),
      el.getAttribute?.("id"),
      el.getAttribute?.("aria-label"),
      el.getAttribute?.("placeholder"),
      el.getAttribute?.("aria-placeholder"),
      controlLabel(el, false),
    ].map(cleanText).filter(Boolean);
    if (hints.some((h) => SENSITIVE_FIELD_ATTR_RE.test(h))) return true;
    const trimmed = cleanText(value);
    if (trimmed && SENSITIVE_VALUE_RE.test(trimmed)) return true;
    return false;
  }

  function rowControlFallback(target, tag, role) {
    const name = computeAccessibleName(target);
    if ((role === "button" || role === "link" || role === "tab" || role === "menuitem") && name) {
      return { role, name };
    }
    if (target.id && !unstableId(target.id)) return { selector: "#" + CSS.escape(target.id) };
    for (const attr of ["data-testid", "data-test", "data-cy", "name", "aria-label", "placeholder", "type"]) {
      const value = stableAttr(target, attr);
      if (value) return { selector: `${tag}[${attr}="${escapeAttr(value)}"]` };
    }
    return { selector: tag + stableClassesOf(target).map((c) => "." + CSS.escape(c)).join("") };
  }

  function rowLocator(target, tag, role) {
    let row = target.closest('li, tr, article, [role="listitem"], [role="row"]');
    const semanticRow = Boolean(row);
    // Many boards use repeated divs instead of list semantics.
    if (!row && /:nth-of-type\(/.test(cssPath(target))) {
      for (let el = target.parentElement; el && el !== doc.body; el = el.parentElement) {
        if (el.matches("div, section") && [...el.parentElement.children].some((sibling) =>
          sibling !== el && sibling.tagName === el.tagName &&
          stableClassesOf(sibling).join(" ") === stableClassesOf(el).join(" ") &&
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
          target.id === column + number && doc.querySelectorAll(selector).length === 1) {
        return { selector, strictTarget: true };
      }
    }

    let within = null;
    const rowTag = row.tagName.toLowerCase();
    const rowRole = cleanText(row.getAttribute("role")).toLowerCase().split(" ")[0];
    const rowUnit = (rowRole === "row" || rowRole === "listitem") && rowTag !== "tr" && rowTag !== "li"
      ? `${rowTag}[role="${escapeAttr(rowRole)}"]`
      : rowTag;
    const parentId = row.parentElement?.id;
    let group = rowUnit;
    if (parentId && !unstableId(parentId) && doc.querySelectorAll(`#${CSS.escape(parentId)}`).length === 1) {
      group = `#${CSS.escape(parentId)} > ${rowUnit}`;
    } else if (rowTag === "tr" && row.parentElement && ["tbody", "thead", "tfoot"].includes(row.parentElement.localName)) {
      const tableId = row.closest("table")?.id;
      if (tableId && !unstableId(tableId) && doc.querySelectorAll(`#${CSS.escape(tableId)}`).length === 1) {
        group = `#${CSS.escape(tableId)} > ${row.parentElement.localName} > tr`;
      }
    }

    const peers = [...row.parentElement.children].filter((el) => el !== row && el.matches(rowUnit));
    const allGroupRows = [...doc.querySelectorAll(group)].filter(isElementVisible);

    // Prefer a unique non-numeric item label over generated row IDs.
    const walker = doc.createTreeWalker(row, NodeFilter.SHOW_TEXT);
    const labelCandidates = [];
    for (let node; (node = walker.nextNode());) {
      const nodeText = cleanText(node.textContent);
      if (!nodeText) continue;
      const el = node.parentElement;
      if (!el || !isElementVisible(el)) continue;
      if (el.closest('button, [role="button"], input, textarea, select, [contenteditable], [aria-hidden="true"], svg, script, style, noscript, template')) {
        continue;
      }
      if (el === row && el.querySelector('button, [role="button"], input, textarea, select, [contenteditable]')) {
        continue;
      }
      const label = elementDomText(el);
      if (!label || label.length > 100 || UUID_RE.test(label) || /^#?\d+[.)]?$/.test(label)) continue;
      const childPath = [];
      for (let part = el; part !== row; part = part.parentElement) childPath.unshift(part.localName);
      labelCandidates.push({ el, label, childPath, srOnly: isVisuallyHiddenSrOnly(el) });
    }
    // Check normal visible labels before visually-clipped sr-only labels.
    labelCandidates.sort((a, b) => Number(a.srOnly) - Number(b.srOnly));
    let rowMatch = null;
    let rowMatchAmbiguousText = "";
    const duplicateRowLabels = [];
    for (const { label, childPath } of labelCandidates) {
      const matchedRows = allGroupRows.filter((cand) => rowMatchesDirectChildText(cand, childPath, label));
      if (matchedRows.length === 1 && matchedRows[0] === row) {
        const exact = `:text-is(${JSON.stringify(label)})`;
        within = childPath.length ? `${group}:has(> ${childPath.join(" > ")}${exact})` : group + exact;
        const exactGroupRows = allGroupRows.filter((cand) => rowHasExactVisibleText(cand, label));
        if (exactGroupRows.length === 1 && exactGroupRows[0] === row) {
          rowMatch = { selector: group, matchText: label };
        } else if (exactGroupRows.length > 1) {
          rowMatchAmbiguousText = label;
        }
        break;
      }
      if (matchedRows.length > 1 && !duplicateRowLabels.includes(label)) {
        duplicateRowLabels.push(label);
      }
    }

    if (!within) {
      for (const attr of ["data-id", "data-testid", "data-test", "data-cy", "aria-label", "id"]) {
        const value = stableAttr(row, attr);
        if (!value) continue;
        if (attr === "id" && REACT_AUTO_ID_RE.test(value)) continue;
        if (attr !== "data-id" && peers.length && /^(?:row|item|listitem)[-_]?\d+$/i.test(value)) continue;
        const selector = `${group}[${attr}="${escapeAttr(value)}"]`;
        if (doc.querySelectorAll(selector).length === 1) { within = selector; break; }
      }
    }

    // Unlabeled layout divs, nav/menu lists, and standalone cards can wrap unique controls.
    // Table rows stay strictly guarded so row-less cells and controls fail closed.
    const inTableRow = Boolean(row.closest('tr, [role="row"]'));
    const standaloneContainer = !inTableRow && (!semanticRow || rowTag === "li" || rowTag === "article");
    if (!within && standaloneContainer) {
      const uniqueControl = uniqueNamedControlLocator(doc, target, tag, role, true);
      if (uniqueControl) return { ...uniqueControl, strictTarget: true };
      if (semanticRow) {
        const uniqueField = uniqueStableFieldLocator(target, tag, peers);
        if (uniqueField) return { ...uniqueField, strictTarget: true };
      }
    }

    const rowMeta = rowMatch
      ? { rowMatch }
      : rowMatchAmbiguousText
        ? { rowMatchAmbiguousText }
        : {};
    const nullRowMeta = duplicateRowLabels.length ? { rowAmbiguousLabels: duplicateRowLabels } : {};

    if (!within) {
      // Guarded row without reliable identity: keep within:null (and omit strictTarget).
      if (target === row) return { within: null, selector: ":scope", ...nullRowMeta };
      return { within: null, ...rowControlFallback(target, tag, role), ...nullRowMeta };
    }

    if (target === row) return { within, selector: ":scope", strictTarget: true, ...rowMeta };

    // Inside a uniquely identified row, verify the target itself is uniquely identified in the row.
    const inRowControl = uniqueNamedControlLocator(row, target, tag, role, true);
    if (inRowControl) return { within, ...inRowControl, strictTarget: true, ...rowMeta };

    const uniquelyMatchesInRow = (sel) => {
      const found = [...row.querySelectorAll(sel)].filter(isElementVisible);
      return found.length === 1 && found[0] === target;
    };

    for (const attr of ["data-testid", "data-test", "data-cy"]) {
      const value = stableAttr(target, attr);
      if (!value || isIndexedAttr(attr, value, peers)) continue;
      const sel = `${tag}[${attr}="${escapeAttr(value)}"]`;
      if (uniquelyMatchesInRow(sel)) return { within, selector: sel, strictTarget: true, ...rowMeta };
    }
    if (target.id && !unstableId(target.id) && !isIndexedAttr("id", target.id, peers)) {
      const sel = "#" + CSS.escape(target.id);
      if (uniquelyMatchesInRow(sel)) return { within, selector: sel, strictTarget: true, ...rowMeta };
    }
    for (const attr of ["name", "aria-label", "placeholder", "aria-placeholder", "type"]) {
      const value = stableAttr(target, attr);
      if (!value || isIndexedAttr(attr, value, peers)) continue;
      const sel = `${tag}[${attr}="${escapeAttr(value)}"]`;
      if (uniquelyMatchesInRow(sel)) return { within, selector: sel, strictTarget: true, ...rowMeta };
    }
    const clsSel = tag + stableClassesOf(target).map((c) => "." + CSS.escape(c)).join("");
    if (uniquelyMatchesInRow(clsSel)) return { within, selector: clsSel, strictTarget: true, ...rowMeta };

    // Could not uniquely identify the control inside this row without ordinal selection; fail closed.
    return { within: null, ...rowControlFallback(target, tag, role), ...nullRowMeta };
  }

  function buildLocator(el) {
    let target = el.closest?.("button, a, input, textarea, select, [role=button], [role=link], [role=tab], [role=menuitem], [role=textbox], [contenteditable='true'], [contenteditable=''], [contenteditable='plaintext-only']") || el;
    const labelEl = target.closest?.("label");
    if (labelEl?.control && target === el && !["INPUT", "TEXTAREA", "SELECT", "BUTTON", "A"].includes(target.tagName)) {
      target = labelEl.control;
    }
    const tag = target.tagName.toLowerCase();
    const role = getControlRole(target);
    const scoped = rowLocator(target, tag, role);
    if (scoped) return { target, locator: scoped };

    for (const attr of ["data-testid", "data-test", "data-cy"]) {
      const val = stableAttr(target, attr);
      if (val) {
        const sel = `[${attr}="${escapeAttr(val)}"]`;
        if (doc.querySelectorAll(sel).length === 1) return { target, locator: { selector: sel, strictTarget: true } };
      }
    }
    if (tag === "input" || tag === "textarea" || target.isContentEditable) {
      const inputType = tag === "input" ? (target.getAttribute("type") || "text").toLowerCase() : "";
      if (tag !== "input" || !["button", "submit", "reset", "image"].includes(inputType)) {
        // Forms can regenerate element IDs on each load while field attributes stay the same.
        for (const attr of ["name", "placeholder", "aria-placeholder", "aria-label"]) {
          const value = stableAttr(target, attr);
          if (!value) continue;
          const sel = `${tag}[${attr}="${escapeAttr(value)}"]`;
          if (doc.querySelectorAll(sel).length === 1) return { target, locator: { selector: sel, strictTarget: true } };
        }
      }
    }
    const namedControl = uniqueNamedControlLocator(doc, target, tag, role, true);
    if (namedControl) return { target, locator: { ...namedControl, strictTarget: true } };
    if (target.id && !unstableId(target.id) && doc.querySelectorAll(`#${CSS.escape(target.id)}`).length === 1) {
      return { target, locator: { selector: `#${CSS.escape(target.id)}`, strictTarget: true } };
    }
    const nameAttr = stableAttr(target, "name");
    if (tag === "select" && nameAttr) {
      const sel = `${tag}[name="${escapeAttr(nameAttr)}"]`;
      if (doc.querySelectorAll(sel).length === 1) return { target, locator: { selector: sel, strictTarget: true } };
    }
    if (tag === "select") {
      const ariaLabel = stableAttr(target, "aria-label");
      if (ariaLabel) {
        const sel = `${tag}[aria-label="${escapeAttr(ariaLabel)}"]`;
        if (doc.querySelectorAll(sel).length === 1) return { target, locator: { selector: sel, strictTarget: true } };
      }
    }
    // A regenerated identity without a stable replacement needs manual review.
    // A positional path could silently target a different item after reordering.
    if (["data-testid", "data-test", "data-cy", "id", "name"].some(attr => UUID_RE.test(target.getAttribute(attr)))) {
      return { target, locator: { within: null, ...rowControlFallback(target, tag, role) } };
    }
    return { target, locator: { selector: cssPath(target), strictTarget: true } };
  }

  function snapshotSameOriginFrameChain() {
    if (win === win.top) return { status: "top" };
    if (typeof frameElementSelectorFn !== "function") return { status: "ambiguous" };
    const chain = [];
    let cur = win;
    while (cur && cur !== win.top) {
      let el;
      try {
        el = cur.frameElement;
      } catch {
        return { status: "cross-origin" };
      }
      if (!el || !el.isConnected) return { status: "detached" };
      const sel = frameElementSelectorFn(el);
      if (!sel) return { status: "ambiguous" };
      chain.unshift(sel);
      try {
        const parent = cur.parent;
        if (!parent || parent === cur) return { status: "cross-origin" };
        cur = parent;
      } catch {
        return { status: "cross-origin" };
      }
    }
    return chain.length > 0
      ? { status: "resolved", frame: chain.length === 1 ? chain[0] : chain }
      : { status: "ambiguous" };
  }

  return {
    cleanText,
    escapeAttr,
    cssPath,
    controlLabel,
    computeAccessibleName,
    collectVisibleExactTexts,
    isSensitiveField,
    rowLocator,
    buildLocator,
    snapshotSameOriginFrameChain,
  };
}
