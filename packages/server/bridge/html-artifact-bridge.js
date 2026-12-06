// Roughdraft HTML artifact bridge.
//
// The server injects this script at the top of an HTML artifact before serving
// it into a sandboxed, opaque-origin iframe. It is the only Roughdraft code that
// runs inside the artifact. It never sees comment bodies and has no access to
// the Roughdraft API; it only answers three questions for the parent window
// over postMessage: which element is under the pointer, which element did the
// reviewer click, and where are the elements that comments are pinned to now.
//
// Artifact scripts share this realm and can forge any message this bridge
// sends, so the parent treats every message as untrusted input.
(() => {
  if (window.__roughdraftArtifactBridge) return;

  const SOURCE = "roughdraft-artifact";
  const MAX_TEXT_LENGTH = 500;
  const MAX_HTML_LENGTH = 1000;
  const STABLE_ATTRIBUTES = [
    "data-testid",
    "data-test",
    "data-id",
    "name",
    "aria-label",
  ];

  // Opaque-origin documents throw on localStorage/sessionStorage access. Many
  // artifacts read a saved theme on load, so give them an in-memory stand-in
  // instead of letting the whole page fail.
  for (const name of ["localStorage", "sessionStorage"]) {
    try {
      void window[name];
    } catch {
      try {
        Object.defineProperty(window, name, {
          configurable: true,
          value: createMemoryStorage(),
        });
      } catch {}
    }
  }

  function createMemoryStorage() {
    const values = new Map();
    return {
      get length() {
        return values.size;
      },
      key: (index) => Array.from(values.keys())[index] ?? null,
      getItem: (key) =>
        values.has(String(key)) ? values.get(String(key)) : null,
      setItem: (key, value) => values.set(String(key), String(value)),
      removeItem: (key) => values.delete(String(key)),
      clear: () => values.clear(),
    };
  }

  function normalizeText(value) {
    return (value || "").replace(/\s+/g, " ").trim();
  }

  function elementText(element) {
    const rendered = element.innerText;
    const raw =
      typeof rendered !== "string" ||
      (!rendered && element.checkVisibility?.() === false)
        ? element.textContent
        : rendered;
    return normalizeText(raw).slice(0, MAX_TEXT_LENGTH);
  }

  function cssEscape(value) {
    if (window.CSS && typeof window.CSS.escape === "function") {
      return window.CSS.escape(value);
    }
    return value.replace(/[^a-zA-Z0-9_-]/g, (character) => `\\${character}`);
  }

  function selectsOnly(selector, element) {
    try {
      const matches = document.querySelectorAll(selector);
      return matches.length === 1 && matches[0] === element;
    } catch {
      return false;
    }
  }

  function idSelector(element) {
    if (!element.id) return null;
    const selector = `#${cssEscape(element.id)}`;
    return selectsOnly(selector, element) ? selector : null;
  }

  function attributeSelector(element) {
    const tag = element.tagName.toLowerCase();
    for (const attribute of STABLE_ATTRIBUTES) {
      const value = element.getAttribute(attribute);
      if (!value) continue;
      const selector = `${tag}[${attribute}="${value.replace(/["\\]/g, "\\$&")}"]`;
      if (selectsOnly(selector, element)) return selector;
    }
    return null;
  }

  function positionalSegment(element) {
    const tag = element.tagName.toLowerCase();
    const parent = element.parentElement;
    if (!parent) return tag;
    let index = 0;
    let total = 0;
    for (const sibling of parent.children) {
      if (sibling.tagName !== element.tagName) continue;
      total += 1;
      if (sibling === element) index = total;
    }
    return total > 1 ? `${tag}:nth-of-type(${index})` : tag;
  }

  // Prefer what an author is likely to keep across a rewrite (an id, a test
  // id, a name), and fall back to a structural path anchored at the nearest
  // unique id or at <body>.
  function buildSelector(element) {
    const direct = idSelector(element) || attributeSelector(element);
    if (direct) return direct;
    return structuralSelector(element);
  }

  function structuralSelector(element) {
    const segments = [];
    let current = element;
    while (current && current !== document.documentElement) {
      if (current !== element) {
        const anchor = idSelector(current);
        if (anchor) {
          segments.unshift(anchor);
          break;
        }
      }
      segments.unshift(positionalSegment(current));
      if (current === document.body) break;
      current = current.parentElement;
    }
    return segments.join(" > ");
  }

  function viewportRect(element) {
    // Closed disclosures can report a nonzero rectangle for hidden content.
    if (element.checkVisibility?.() === false) {
      return { x: 0, y: 0, width: 0, height: 0 };
    }
    const rect = element.getBoundingClientRect();
    return {
      x: rect.left,
      y: rect.top,
      width: rect.width,
      height: rect.height,
    };
  }

  function contextText(element) {
    return normalizeText(element?.textContent).slice(0, MAX_TEXT_LENGTH);
  }

  function matchesContext(element, context) {
    return (
      element?.tagName.toLowerCase() === context.tag &&
      contextText(element) === context.text
    );
  }

  function ancestorWithin(element, scope) {
    const parent = element?.parentElement;
    return parent === scope || parent === document.body ? null : parent;
  }

  function surroundingText(ancestor, element) {
    const range = document.createRange();
    range.selectNodeContents(ancestor);
    range.setEndBefore(element);
    const before = range.toString();
    range.selectNodeContents(ancestor);
    range.setStartAfter(element);
    return normalizeText(before + range.toString()).slice(0, MAX_TEXT_LENGTH);
  }

  function findAncestorContext(element, peers, scope) {
    let ancestor = ancestorWithin(element, scope);
    let placements = peers.map((peer) => ({
      peer,
      ancestor: ancestorWithin(peer, scope),
    }));
    for (let depth = 1; ancestor; depth += 1) {
      // Peers that share this node also share every ancestor above it.
      placements = placements.filter(
        (placement) => placement.ancestor !== ancestor,
      );
      if (placements.length === 0) break;
      const tag = ancestor.tagName;
      // A different button label alone cannot distinguish two cards. Find
      // context outside the control, then store the existing context format.
      const surrounding = surroundingText(ancestor, element);
      const shared = placements.some(
        ({ peer, ancestor: other }) =>
          other?.tagName === tag &&
          surroundingText(other, peer) === surrounding,
      );
      if (!shared) {
        return { depth, tag: tag.toLowerCase(), text: contextText(ancestor) };
      }
      ancestor = ancestorWithin(ancestor, scope);
      placements = placements.map(({ peer, ancestor: other }) => ({
        peer,
        ancestor: ancestorWithin(other, scope),
      }));
    }
    return null;
  }

  function matchesAncestorContext(element, context, scope) {
    let ancestor = element;
    for (let level = 0; level < context.depth && ancestor; level += 1) {
      ancestor = ancestorWithin(ancestor, scope);
    }
    return matchesContext(ancestor, context);
  }

  function fingerprintMarkup(markup) {
    // Keep image data and long SVG paths out of the sidecar while comparing
    // the full markup. Two rolling hashes distinguish incidental changes.
    let fnv = 0x811c9dc5;
    let polynomial = 0;
    for (let index = 0; index < markup.length; index += 1) {
      const code = markup.charCodeAt(index);
      fnv = Math.imul(fnv ^ code, 0x01000193);
      polynomial = (Math.imul(polynomial, 31) + code) | 0;
    }
    return `${markup.length}:${fnv >>> 0}:${polynomial >>> 0}`;
  }

  function hasMatchingMarkup(element, html, fingerprint) {
    if (!html) return false;
    const markup = element.outerHTML;
    if (fingerprint) {
      return (
        markup.startsWith(html) && fingerprintMarkup(markup) === fingerprint
      );
    }
    return html.length === MAX_HTML_LENGTH
      ? markup.startsWith(html)
      : markup === html;
  }

  function anchorScope(selector) {
    // Structural selectors already store their nearest unique ancestor ID
    // as the first segment, including in anchors saved by earlier builds.
    const separator = selector.indexOf(" > ");
    if (separator < 0 || !selector.startsWith("#")) return document;
    try {
      const matches = document.querySelectorAll(selector.slice(0, separator));
      return matches.length === 1 ? matches[0] : null;
    } catch {
      return null;
    }
  }

  function matchingElements(elements, text, html, fingerprint) {
    return elements.filter(
      (candidate) =>
        (!text || elementText(candidate) === text) &&
        (html ? hasMatchingMarkup(candidate, html, fingerprint) : !!text),
    );
  }

  function describeElement(element, clientX, clientY) {
    const rect = element.getBoundingClientRect();
    const selector = buildSelector(element);
    const tag = element.tagName.toLowerCase();
    const text = elementText(element);
    const markup = element.outerHTML;
    const html = markup.slice(0, MAX_HTML_LENGTH);
    const markupFingerprint =
      markup.length >= MAX_HTML_LENGTH ? fingerprintMarkup(markup) : null;
    const scope = !isStableSelector(selector) && anchorScope(selector);
    const elements = scope ? Array.from(scope.getElementsByTagName(tag)) : [];
    const candidates = matchingElements(
      elements,
      text,
      html,
      markupFingerprint,
    );
    const parentText =
      candidates.length > 1 ? contextText(element.parentElement) : null;
    const matchingParents =
      parentText === null
        ? candidates
        : candidates.filter(
            (candidate) => contextText(candidate.parentElement) === parentText,
          );
    // A different control can acquire the same markup in a rewrite. Compare
    // placements even when only the clicked control matches today.
    const peers = elements.filter((candidate) => candidate !== element);
    const context = peers.length
      ? findAncestorContext(element, peers, scope)
      : null;
    const matchCount = context
      ? matchingParents.filter((candidate) =>
          matchesAncestorContext(candidate, context, scope),
        ).length
      : matchingParents.length;
    const pointX =
      rect.width > 0 && typeof clientX === "number"
        ? (clientX - rect.left) / rect.width
        : 0.5;
    const pointY =
      rect.height > 0 && typeof clientY === "number"
        ? (clientY - rect.top) / rect.height
        : 0.5;
    return {
      selector,
      tag,
      text,
      html,
      ...(parentText !== null ? { parentText } : {}),
      ...(context || matchCount > 1 ? { ancestorContext: context } : {}),
      ...(markupFingerprint ? { markupFingerprint } : {}),
      ...(matchCount > 0 ? { matchCount } : {}),
      rect: {
        x: rect.left + window.scrollX,
        y: rect.top + window.scrollY,
        width: rect.width,
        height: rect.height,
      },
      viewport: { width: window.innerWidth, height: window.innerHeight },
      point: {
        x: Math.min(1, Math.max(0, pointX)),
        y: Math.min(1, Math.max(0, pointY)),
      },
    };
  }

  // A selector built from an id or a stable attribute names the element
  // itself; a structural path (`body > main > button:nth-of-type(2)`) only
  // names a position, which some other element can take over after a rewrite.
  function isStableSelector(selector) {
    return !(
      selector.startsWith("body > ") ||
      (selector.startsWith("#") && selector.includes(" > "))
    );
  }

  function elementBySelector(selector, tag) {
    try {
      const matches = document.querySelectorAll(selector);
      if (matches.length === 1 && matches[0].tagName.toLowerCase() === tag) {
        return matches[0];
      }
    } catch {}
    return null;
  }

  function resolveAnchor(anchor) {
    if (!anchor || typeof anchor.selector !== "string") return null;
    const tag = String(anchor.tag || "").toLowerCase();
    if (isStableSelector(anchor.selector)) {
      return elementBySelector(anchor.selector, tag);
    }

    const scope = anchorScope(anchor.selector);
    if (!scope) return null;
    const text = normalizeText(anchor.text).slice(0, MAX_TEXT_LENGTH);
    const html = anchor.html;
    const hasParentContext = typeof anchor.parentText === "string";
    const legacyMarkup =
      !!html &&
      anchor.matchCount === undefined &&
      !hasParentContext &&
      !anchor.markupFingerprint &&
      anchor.ancestorContext === undefined;

    let candidates = matchingElements(
      Array.from(scope.getElementsByTagName(tag)),
      text,
      html,
      anchor.markupFingerprint,
    );
    if (hasParentContext) {
      candidates = candidates.filter(
        (element) => contextText(element.parentElement) === anchor.parentText,
      );
    }
    if (anchor.ancestorContext) {
      candidates = candidates.filter((element) =>
        matchesAncestorContext(element, anchor.ancestorContext, scope),
      );
    }
    if (
      anchor.matchCount !== undefined &&
      candidates.length !== anchor.matchCount
    ) {
      return null;
    }

    if (
      legacyMarkup ||
      anchor.ancestorContext === null ||
      candidates.length > 1
    ) {
      // The index was part of the captured structure. On deletion a CSS
      // query with :nth-of-type(1) can still match a former sibling that is
      // now alone, but its canonical selector will have lost that index.
      const atPosition = elementBySelector(anchor.selector, tag);
      return atPosition &&
        candidates.includes(atPosition) &&
        structuralSelector(atPosition) === anchor.selector
        ? atPosition
        : null;
    }
    return candidates[0] ?? null;
  }

  Object.defineProperty(window, "__roughdraftArtifactBridge", {
    value: Object.freeze({ buildSelector, describeElement, resolveAnchor }),
  });

  if (window.parent === window) return;

  let commenting = false;
  let hovered = null;
  let tracked = new Map();
  let domChanged = true;
  let reportScheduled = false;

  const cursorStyle = document.createElement("style");
  cursorStyle.textContent =
    "*, *::before, *::after { cursor: crosshair !important; }";

  function post(message) {
    window.parent.postMessage({ source: SOURCE, ...message }, "*");
  }

  function resolveTracked() {
    for (const item of tracked.values()) {
      // Once found, the node is authoritative for this document. A widget can
      // change in place, and a replacement node can copy its saved markup.
      if (
        !item.active ||
        item.element ||
        (item.element === null && !domChanged)
      ) {
        continue;
      }
      item.element = resolveAnchor(item.anchor);
    }
    domChanged = false;
  }

  function connectedElement(element) {
    return element?.isConnected && element.ownerDocument === document
      ? element
      : null;
  }

  function reportPositions() {
    if (!document.body) return;
    resolveTracked();
    const positions = [];
    for (const [id, item] of tracked) {
      if (!item.active) continue;
      const element = connectedElement(item.element);
      if (!element) {
        positions.push({ id, status: "detached" });
        continue;
      }
      // Width presets, tabs and native disclosures can hide a target.
      const rect = viewportRect(element);
      const hidden = rect.width === 0 && rect.height === 0;
      positions.push(
        hidden ? { id, status: "hidden" } : { id, status: "anchored", rect },
      );
    }
    post({ type: "anchors", positions });
    if (commenting && hovered) reportHover();
  }

  function scheduleReport() {
    if (reportScheduled) return;
    reportScheduled = true;
    requestAnimationFrame(() => {
      reportScheduled = false;
      reportPositions();
    });
  }

  function reportHover() {
    post({
      type: "hover",
      rect: hovered ? viewportRect(hovered) : null,
      tag: hovered ? hovered.tagName.toLowerCase() : null,
    });
  }

  function pickableElement(target) {
    let element = target;
    if (element && element.nodeType !== 1) element = element.parentElement;
    if (!element || element === document.documentElement) return null;
    return element;
  }

  function setCommenting(next) {
    commenting = next;
    if (commenting) {
      (document.head || document.documentElement).appendChild(cursorStyle);
    } else {
      cursorStyle.remove();
      hovered = null;
      reportHover();
    }
  }

  window.addEventListener(
    "pointermove",
    (event) => {
      if (!commenting) return;
      const element = pickableElement(event.target);
      if (element === hovered) return;
      hovered = element;
      reportHover();
    },
    true,
  );

  document.addEventListener("pointerleave", () => {
    if (!commenting) return;
    hovered = null;
    reportHover();
  });

  // In comment mode a click picks an element instead of doing what the page
  // would normally do, so swallow the whole press before artifact handlers.
  for (const type of [
    "pointerdown",
    "pointerup",
    "mousedown",
    "mouseup",
    "click",
    "dblclick",
    "auxclick",
    "contextmenu",
  ]) {
    window.addEventListener(
      type,
      (event) => {
        if (!commenting) return;
        event.preventDefault();
        event.stopImmediatePropagation();
        if (type !== "click") return;
        const element = pickableElement(event.target);
        if (!element) return;
        post({
          type: "pick",
          anchor: describeElement(element, event.clientX, event.clientY),
          rect: viewportRect(element),
        });
      },
      true,
    );
  }

  // Review is bound to this one document. A link to another page opens in a
  // new tab instead of replacing the artifact inside Roughdraft's frame.
  window.addEventListener(
    "click",
    (event) => {
      if (commenting || event.defaultPrevented) return;
      const link =
        event.target instanceof Element
          ? event.target.closest("a[href]")
          : null;
      if (!link || (link.target && link.target !== "_self")) return;
      const destination = new URL(link.href, location.href);
      const here = new URL(location.href);
      destination.hash = "";
      here.hash = "";
      if (destination.href === here.href) return;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
    },
    true,
  );

  // Tell Roughdraft before anything replaces this document (a script
  // navigation, a form post), so it stops treating the frame as the artifact.
  window.addEventListener("pagehide", () => post({ type: "leaving" }));

  window.addEventListener(
    "keydown",
    (event) => {
      if (commenting && event.key === "Escape") {
        event.preventDefault();
        post({ type: "escape" });
      }
    },
    true,
  );

  // Once the reviewer clicks into the artifact, keys go to this frame, not to
  // Roughdraft's window, so C would stop toggling comment mode. Pass a bare C
  // up unless the reviewer is typing or the artifact claimed the key itself.
  function isTypingTarget(target) {
    return (
      target instanceof Element &&
      (target.isContentEditable ||
        !!target.closest("input, textarea, select, [contenteditable]"))
    );
  }

  window.addEventListener("keydown", (event) => {
    if (event.key !== "c" && event.key !== "C") return;
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    if (event.repeat || event.isComposing) return;
    if (isTypingTarget(event.target)) return;
    // Artifact listeners added after this one run later in the same dispatch,
    // so check whether anything prevented the key once dispatch is over.
    setTimeout(() => {
      if (!event.defaultPrevented) post({ type: "toggle-comment-mode" });
    }, 0);
  });

  window.addEventListener("scroll", scheduleReport, {
    capture: true,
    passive: true,
  });
  window.addEventListener("resize", scheduleReport);
  new MutationObserver(() => {
    domChanged = true;
    scheduleReport();
  }).observe(document.documentElement, {
    attributes: true,
    characterData: true,
    childList: true,
    subtree: true,
  });
  // Transitions and animations move elements without a DOM mutation.
  setInterval(() => {
    for (const item of tracked.values()) {
      if (!item.active) continue;
      scheduleReport();
      break;
    }
  }, 500);

  window.addEventListener("message", (event) => {
    if (event.source !== window.parent) return;
    const message = event.data;
    if (!message || message.source !== "roughdraft-app") return;

    if (message.type === "set-mode") {
      setCommenting(message.commenting === true);
      return;
    }

    if (message.type === "track" && Array.isArray(message.anchors)) {
      const next = new Map();
      for (const item of message.anchors) {
        if (!item || typeof item.id !== "string" || !item.anchor) continue;
        const key = JSON.stringify(item.anchor);
        const previous = tracked.get(item.id);
        next.set(item.id, {
          anchor: item.anchor,
          active: item.active !== false,
          key,
          element: previous?.key === key ? previous.element : undefined,
        });
      }
      tracked = next;
      domChanged = true;
      scheduleReport();
      return;
    }

    if (message.type === "reveal" && typeof message.id === "string") {
      resolveTracked();
      const element = connectedElement(tracked.get(message.id)?.element);
      if (element) {
        element.scrollIntoView({ block: "center", behavior: "smooth" });
      }
    }
  });

  function announceReady() {
    post({ type: "ready", title: document.title, path: location.pathname });
    scheduleReport();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", announceReady);
  } else {
    announceReady();
  }
  window.addEventListener("load", scheduleReport);
})();
