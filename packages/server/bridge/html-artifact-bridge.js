// Roughdraft HTML artifact bridge.
//
// The server injects this script at the top of an HTML artifact before serving
// it into a sandboxed, opaque-origin iframe. It is the only Roughdraft code that
// runs inside the artifact. It never sees comment bodies and has no access to
// the Roughdraft API; it only answers a few questions for the parent window
// over postMessage: which element is under the pointer, which element did the
// reviewer click, where are the elements that comments are pinned to now,
// which parts of the page carry ids (so Roughdraft can show what changed
// between review rounds), and which files the page failed to load.
//
// Artifact scripts share this realm and can forge any message this bridge
// sends, so the parent treats every message as untrusted input.
// biome-ignore lint/correctness/noUnusedVariables: the frame response calls this function with its source snapshot.
function installArtifactBridge(sourceSnapshot) {
  if (window.__roughdraftArtifactBridge) return;

  const SOURCE = "roughdraft-artifact";
  const MAX_TEXT_LENGTH = 500;
  const MAX_HTML_LENGTH = 1000;
  const MAX_ID_LENGTH = 200;
  const MAX_LABEL_LENGTH = 120;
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

  // An agent writing an artifact can put an id on every section, list item,
  // table row, figure and option it may revise, and keep those ids across a
  // rewrite. That is a promise markup alone can't make: the agent is saying
  // "this is the same thing" even after it rewrote every word. So a comment
  // made on or inside an element with an id holds on to that id first.
  function elementById(id) {
    if (typeof id !== "string" || !id || id.length > MAX_ID_LENGTH) {
      return null;
    }
    try {
      const matches = document.querySelectorAll(`#${cssEscape(id)}`);
      // A rewrite that duplicated the id made it ambiguous; never guess.
      return matches.length === 1 ? matches[0] : null;
    } catch {
      return null;
    }
  }

  const FRAME_ONLY_TAGS = new Set([
    "SCRIPT",
    "STYLE",
    "TEMPLATE",
    "NOSCRIPT",
    "LINK",
    "META",
  ]);

  function contentChildren(element) {
    return Array.from(element.children).filter(
      (child) => !FRAME_ONLY_TAGS.has(child.tagName),
    );
  }

  // An id on the page's own frame names the whole page, not a part of it:
  // any <main>, and a generic <div> that is the only content child of <body>
  // (or of such a <div> or <main>, and so on down), like <div id="root">.
  // Holding a comment on the frame would let a deleted paragraph fall back
  // onto the whole page. Only those two tags qualify: a <section>, <article>,
  // list item or figure is a part the agent named, even when it is the only
  // one on the page. The rule depends on nothing else, so adding an unrelated
  // id or changing how much prose a section holds never moves a comment.
  function isPageWrapper(element) {
    if (element.tagName === "MAIN") return true;
    if (element.tagName !== "DIV") return false;
    let current = document.body;
    while (current) {
      const children = contentChildren(current);
      if (children.length !== 1) return false;
      current = children[0];
      if (current === element) return true;
      if (current.tagName !== "DIV" && current.tagName !== "MAIN") return false;
    }
    return false;
  }

  // The id a new comment holds on to: the clicked element's own id, or the
  // closest ancestor's, unless that closest id is the page's own frame.
  function owningIdElement(element) {
    if (element.id && elementById(element.id) === element) return element;
    for (
      let current = element.parentElement;
      current &&
      current !== document.body &&
      current !== document.documentElement;
      current = current.parentElement
    ) {
      if (!current.id || elementById(current.id) !== current) continue;
      return isPageWrapper(current) ? null : current;
    }
    return null;
  }

  function partLabel(element) {
    const heading = element.querySelector(
      "h1, h2, h3, h4, h5, h6, summary, caption, figcaption, legend",
    );
    // Rendered text keeps table cells and blocks apart ("2 Add the route",
    // not "2Add the route").
    const label =
      normalizeText(heading?.textContent) ||
      elementText(element) ||
      element.getAttribute("aria-label") ||
      element.getAttribute("title") ||
      "";
    return label.slice(0, MAX_LABEL_LENGTH);
  }

  // A label can use the rendered heading or table cells. The identity, order
  // and fingerprint always describe the file served with this bridge.
  function describeParts() {
    return sourceSnapshot.parts.map((part) => {
      const element = document.getElementById(part.id);
      return {
        ...part,
        label: element ? partLabel(element) : part.id,
        ...(element ? { excerpt: revisionText(element) } : {}),
      };
    });
  }

  function reportParts(request = null) {
    post({
      type: "parts",
      request,
      parts: describeParts(),
      outsidePartsHash: sourceSnapshot.outsidePartsHash,
      version: sourceSnapshot.version,
    });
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
    const owner = owningIdElement(element);
    return {
      selector,
      tag,
      text,
      html,
      ...(owner ? { id: owner.id } : {}),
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

  // Where a saved comment belongs on this page. A comment that holds an id
  // stays with that id for as long as the page has exactly one element with
  // it, however much the agent rewrote. If the part inside it that was
  // clicked can still be recognized the pin goes there; otherwise the pin
  // widens to the element with the id. When the id is gone the comment
  // detaches. Comments without an id fall back to matching the saved
  // evidence, and never move to a look-alike.
  function locateAnchor(anchor) {
    if (!anchor || typeof anchor.selector !== "string") return null;
    if (typeof anchor.id === "string" && anchor.id) {
      const owner = elementById(anchor.id);
      if (!owner) return null;
      if (anchor.selector === `#${cssEscape(anchor.id)}`) {
        return { element: owner, widened: false };
      }
      const part = resolveEvidence(anchor);
      return part && part !== owner && owner.contains(part)
        ? { element: part, widened: false }
        : { element: owner, widened: true };
    }
    const element = resolveEvidence(anchor);
    return element ? { element, widened: false } : null;
  }

  function resolveAnchor(anchor) {
    return locateAnchor(anchor)?.element ?? null;
  }

  function resolveEvidence(anchor) {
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

  // ---------------------------------------------------------------------
  // Quotes: comments on the exact words a reviewer selected.
  //
  // A quote is saved on an ordinary element anchor (the smallest element
  // holding the whole selection), so finding the element again follows the
  // rules above unchanged. The words are then looked for only inside that
  // element, or inside the element with the comment's id, never anywhere
  // else on the page: a short quote matching somewhere else is exactly the
  // look-alike failure those rules exist to prevent.
  //
  // Capture and lookup read visible text the same way (textOf below).

  const MAX_QUOTE_LENGTH = 1000;
  const QUOTE_CONTEXT_LENGTH = 32;
  const MAX_QUOTE_RECTS = 40;
  const SKIPPED_TEXT_TAGS = new Set([
    "SCRIPT",
    "STYLE",
    "TEMPLATE",
    "NOSCRIPT",
    "TEXTAREA",
    "SELECT",
  ]);
  const INLINE_TAGS = new Set([
    "A",
    "ABBR",
    "B",
    "BDI",
    "BDO",
    "CITE",
    "CODE",
    "DATA",
    "DEL",
    "DFN",
    "EM",
    "FONT",
    "I",
    "INS",
    "KBD",
    "LABEL",
    "MARK",
    "Q",
    "S",
    "SAMP",
    "SMALL",
    "SPAN",
    "STRONG",
    "SUB",
    "SUP",
    "TIME",
    "U",
    "VAR",
    "WBR",
  ]);

  function rendersSubtree(element, style) {
    if (
      element.hidden ||
      style.display === "none" ||
      style.contentVisibility === "hidden"
    ) {
      return false;
    }
    // A display: contents wrapper can render text without a box of its own.
    return (
      style.display === "contents" || (element.checkVisibility?.() ?? true)
    );
  }

  // Collapse whitespace and leave a space at block boundaries. Each
  // character keeps its DOM position so a match can turn back into a Range.
  function textOf(root, visibleOnly = false, limit = Infinity) {
    let text = "";
    const nodes = [];
    const offsets = [];
    let pendingSpace = false;
    const visit = (node, textVisible = true) => {
      if (node.nodeType === 3) {
        if (!textVisible) return;
        const data = node.data;
        for (
          let index = 0;
          index < data.length && text.length < limit;
          index += 1
        ) {
          const character = data[index];
          if (/\s/.test(character)) {
            pendingSpace = true;
            continue;
          }
          if (pendingSpace && text) {
            text += " ";
            nodes.push(node);
            offsets.push(index);
          }
          pendingSpace = false;
          text += character;
          nodes.push(node);
          offsets.push(index);
        }
        return;
      }
      if (node.nodeType !== 1 || SKIPPED_TEXT_TAGS.has(node.tagName)) return;
      const style = visibleOnly ? getComputedStyle(node) : null;
      if (style && !rendersSubtree(node, style)) return;
      // A descendant can override inherited visibility and show its own text.
      const showText =
        style?.visibility !== "hidden" && style?.visibility !== "collapse";
      const block =
        !INLINE_TAGS.has(node.tagName) && node.localName !== "tspan";
      if (block || node.tagName === "BR") pendingSpace = true;
      if (visibleOnly && node.tagName === "DETAILS" && !node.open) {
        const summary = node.querySelector(":scope > summary");
        if (summary) visit(summary);
      } else {
        for (const child of node.childNodes) {
          if (text.length >= limit) break;
          visit(child, showText);
        }
      }
      if (block) pendingSpace = true;
    };
    visit(root);
    return { text, nodes, offsets };
  }

  function revisionText(element) {
    // innerText on the surrounding HTML can omit SVG labels entirely.
    return element.closest("svg") || element.querySelector("svg")
      ? textOf(element, true, MAX_TEXT_LENGTH).text
      : elementText(element);
  }

  // Things agents change without meaning to: typographic quotes, dashes and
  // ellipses. Letters, case and wording still have to match exactly.
  const FOLDED_CHARACTERS = new Map([
    ["‘", "'"],
    ["’", "'"],
    ["‚", "'"],
    ["‛", "'"],
    ["′", "'"],
    ["“", '"'],
    ["”", '"'],
    ["„", '"'],
    ["‟", '"'],
    ["″", '"'],
    ["‐", "-"],
    ["‑", "-"],
    ["‒", "-"],
    ["–", "-"],
    ["—", "-"],
    ["―", "-"],
    ["−", "-"],
    ["…", "..."],
  ]);

  // Folded text, and for each folded character the index it came from.
  function fold(text) {
    let folded = "";
    const origins = [];
    for (let index = 0; index < text.length; index += 1) {
      const replacement = FOLDED_CHARACTERS.get(text[index]) ?? text[index];
      folded += replacement;
      for (let count = 0; count < replacement.length; count += 1) {
        origins.push(index);
      }
    }
    return { folded, origins };
  }

  function foldedText(text) {
    return fold(normalizeText(text)).folded;
  }

  // Context is compared as saved, edges included: a prefix that begins
  // with a space still has to be preceded by one.
  function foldedContext(text) {
    return fold(String(text || "").replace(/\s+/g, " ")).folded;
  }

  function countOccurrences(haystack, needle) {
    let count = 0;
    for (
      let index = haystack.indexOf(needle);
      index >= 0;
      index = haystack.indexOf(needle, index + 1)
    ) {
      count += 1;
    }
    return count;
  }

  function closestElement(node) {
    return node?.nodeType === 1 ? node : node?.parentElement || null;
  }

  // Inputs, text areas and editable regions are the artifact's own UI; a
  // selection in them is someone typing, not quoting.
  function isEditableNode(node) {
    const element = closestElement(node);
    return (
      !!element &&
      (element.isContentEditable ||
        !!element.closest("input, textarea, select, [contenteditable]"))
    );
  }

  // The part of the element's text a Range covers, as indexes into textOf.
  function rangeSpan(content, range) {
    let first = -1;
    let last = -1;
    for (let index = 0; index < content.text.length; index += 1) {
      const node = content.nodes[index];
      const offset = content.offsets[index];
      let inside = false;
      try {
        inside =
          range.comparePoint(node, offset) >= 0 &&
          range.comparePoint(node, offset + 1) <= 0;
      } catch {}
      if (!inside) continue;
      if (first < 0) first = index;
      last = index;
    }
    if (first < 0) return null;
    // A selection never starts or ends on the space between two blocks.
    while (first <= last && content.text[first] === " ") first += 1;
    while (last >= first && content.text[last] === " ") last -= 1;
    return first <= last ? { start: first, end: last + 1 } : null;
  }

  function rangeFor(content, start, end) {
    const range = document.createRange();
    range.setStart(content.nodes[start], content.offsets[start]);
    range.setEnd(content.nodes[end - 1], content.offsets[end - 1] + 1);
    return range;
  }

  // A selection as an anchor: the element anchor of the smallest element
  // holding it, plus the words. Null when there are no words to quote.
  function describeSelection(range, clientX, clientY) {
    if (!range || range.collapsed) return null;
    const container = closestElement(range.commonAncestorContainer);
    if (
      !container ||
      container === document.documentElement ||
      isEditableNode(range.startContainer) ||
      isEditableNode(range.endContainer)
    ) {
      return null;
    }
    // Only the text the reviewer could see: a hidden span inside the
    // selection is not part of what they quoted.
    const content = textOf(container, true);
    const span = rangeSpan(content, range);
    if (!span) return null;
    const full = content.text.slice(span.start, span.end);
    const exact = full.slice(0, MAX_QUOTE_LENGTH).trimEnd();
    const truncated = exact.length < full.length;
    const end = span.start + exact.length;
    // Context is kept exactly as it reads, so a shorter prefix or suffix
    // than QUOTE_CONTEXT_LENGTH means the words began or ended the element.
    const quote = {
      exact,
      prefix: content.text.slice(
        Math.max(0, span.start - QUOTE_CONTEXT_LENGTH),
        span.start,
      ),
      suffix: content.text.slice(end, end + QUOTE_CONTEXT_LENGTH),
      start: span.start,
      ...(truncated ? { truncated: true } : {}),
      // The same words appeared more than once here, so only the text on
      // either side says which one the reviewer meant.
      ...(countOccurrences(fold(content.text).folded, foldedText(exact)) > 1
        ? { repeated: true }
        : {}),
    };
    // The pin falls back to where the words began if they are rewritten.
    const firstBox = rangeFor(
      content,
      span.start,
      span.start + 1,
    ).getBoundingClientRect?.();
    const anchor = describeElement(
      container,
      typeof clientX === "number" ? clientX : firstBox?.left,
      typeof clientY === "number" ? clientY : firstBox?.top,
    );
    return { ...anchor, quote };
  }

  const WORD_CHARACTER = /[\p{L}\p{N}_]/u;
  const isWordCharacter = (character) =>
    !!character && WORD_CHARACTER.test(character);

  // Find the quoted words inside their element, including a wholly hidden
  // match so the rail can distinguish hidden words from rewritten words.
  function matchQuote(element, quote, currentRange) {
    if (!element || !quote || typeof quote.exact !== "string") return null;
    const visible = textOf(element, true);
    const current = currentRange && rangeSpan(visible, currentRange);
    // Keep the live occurrence if it still shows the saved words. The raw
    // range text can stay the same when a word inside it is shown or hidden.
    if (
      current &&
      foldedText(visible.text.slice(current.start, current.end)) ===
        foldedText(quote.exact)
    ) {
      return { range: currentRange, hidden: false };
    }
    const match = locateQuoteIn(visible, quote);
    if (match) return { range: match, hidden: false };

    // A wholly hidden quote can still belong to a closed disclosure. A
    // partial match would paint a highlight on different words.
    const hidden = locateQuoteIn(textOf(element), quote);
    return hidden && !rangeSpan(visible, hidden)
      ? { range: hidden, hidden: true }
      : null;
  }

  function locateQuoteIn(content, quote) {
    const needle = foldedText(quote.exact);
    if (!needle) return null;
    const { folded, origins } = fold(content.text);
    const prefix = foldedContext(quote.prefix);
    const suffix = foldedContext(quote.suffix);
    // A selection of whole words stays whole words: "Pro" is not the start
    // of "Proxy".
    const wholeLeft =
      isWordCharacter(needle[0]) && !isWordCharacter(prefix[prefix.length - 1]);
    const wholeRight =
      isWordCharacter(needle[needle.length - 1]) && !isWordCharacter(suffix[0]);
    const matches = [];
    for (
      let index = folded.indexOf(needle);
      index >= 0;
      index = folded.indexOf(needle, index + 1)
    ) {
      const end = index + needle.length;
      if (wholeLeft && isWordCharacter(folded[index - 1])) continue;
      if (wholeRight && isWordCharacter(folded[end])) continue;
      matches.push(index);
    }
    if (matches.length === 0) return null;
    let chosen = matches[0];
    // Words that were unique when quoted and still are need no more proof;
    // they may have moved, with new text around them. Otherwise the text
    // saved on one side has to still border them, in full (to the edge of
    // the element when the saved text reached it). One look-alike surviving
    // a rewrite is not the reviewer's words.
    if (quote.repeated === true || matches.length > 1) {
      const prefixReachesStart =
        String(quote.prefix || "").length < QUOTE_CONTEXT_LENGTH;
      const suffixReachesEnd =
        String(quote.suffix || "").length < QUOTE_CONTEXT_LENGTH;
      const fits = (index) => {
        const before = folded.slice(0, index);
        const after = folded.slice(index + needle.length);
        const prefixFits = prefixReachesStart
          ? before === prefix
          : before.endsWith(prefix);
        const suffixFits = suffixReachesEnd
          ? after === suffix
          : after.startsWith(suffix);
        return prefixFits || suffixFits;
      };
      const candidates = matches.filter(fits);
      if (candidates.length === 0) return null;
      if (candidates.length > 1) {
        const start = typeof quote.start === "number" ? quote.start : 0;
        const distance = (index) => Math.abs(origins[index] - start);
        candidates.sort((left, right) => distance(left) - distance(right));
        if (distance(candidates[0]) === distance(candidates[1])) return null;
      }
      chosen = candidates[0];
    }
    const start = origins[chosen];
    const end = origins[chosen + needle.length - 1] + 1;
    return rangeFor(content, start, end);
  }

  function uniqueContextIndex(text, context) {
    const index = text.indexOf(context);
    return index >= 0 && text.indexOf(context, index + 1) === -1 ? index : -1;
  }

  // Look for the replacement between the quote's surviving neighbors. A
  // widened pin can use those neighbors anywhere in its section, but only
  // the original element can stand in for context at a missing edge.
  function locateRevision(element, quote, widened) {
    if (quote.truncated || (widened && (!quote.prefix || !quote.suffix))) {
      return null;
    }
    const content = textOf(element, true);
    const prefix = quote.prefix
      ? uniqueContextIndex(content.text, quote.prefix)
      : 0;
    const end = quote.suffix
      ? uniqueContextIndex(content.text, quote.suffix)
      : content.text.length;
    const start = prefix + quote.prefix.length;
    if (prefix < 0 || end <= start || end - start > MAX_QUOTE_LENGTH) {
      return null;
    }
    const passage = content.text.slice(start, end);
    const text = passage.trim();
    if (!text || text === quote.exact) return null;
    const offset = start + passage.indexOf(text);
    return { text, range: rangeFor(content, offset, offset + text.length) };
  }

  // Where a quote comment belongs now: the words if they are still in the
  // element (or the id's element), otherwise that element with the words
  // marked lost. Null when the element is gone too, as for any comment.
  function locateQuoteAnchor(anchor) {
    const located = locateAnchor(anchor);
    if (!located || !anchor.quote || anchor.quote.figurePin) return located;
    const match = matchQuote(located.element, anchor.quote);
    return match
      ? { ...located, widened: false, range: match.range }
      : { ...located, quoteLost: true };
  }

  Object.defineProperty(window, "__roughdraftArtifactBridge", {
    value: Object.freeze({
      buildSelector,
      describeElement,
      describeParts,
      describeSelection,
      locateAnchor,
      locateQuote: (element, quote) =>
        matchQuote(element, quote)?.range ?? null,
      locateQuoteAnchor,
      resolveAnchor,
    }),
  });

  if (window.parent === window) return;

  let commenting = false;
  let hovered = null;
  let tracked = new Map();
  let domChanged = true;
  let reportScheduled = false;
  let quoteRefreshScheduled = false;

  const cursorStyle = document.createElement("style");
  cursorStyle.textContent =
    "*, *::before, *::after { cursor: crosshair !important; }";

  function post(message) {
    window.parent.postMessage({ source: SOURCE, ...message }, "*");
  }

  function resolveTracked(refreshQuotes = false) {
    for (const item of tracked.values()) {
      // Once found, the node is authoritative for this document. A widget can
      // change in place, and a replacement node can copy its saved markup.
      if (
        item.active &&
        !item.element &&
        !(item.element === null && !domChanged)
      ) {
        const located = locateAnchor(item.anchor);
        item.element = located?.element ?? null;
        item.widened = located?.widened === true;
        item.quoteMatch = undefined;
        item.revision = undefined;
      }
      if (item.active && item.anchor.quote && !item.anchor.quote.figurePin) {
        resolveQuote(item, domChanged || refreshQuotes);
      }
    }
    domChanged = false;
  }

  // A live Range follows its nodes through layout changes. After a change
  // that could affect the words, verify the range before drawing it again.
  function resolveQuote(item, refresh) {
    const element = connectedElement(item.element);
    if (!element) {
      item.quoteMatch = undefined;
      item.revision = undefined;
      return;
    }
    const range = item.quoteMatch?.range;
    const usable =
      range &&
      !range.collapsed &&
      range.startContainer.isConnected &&
      element.contains(range.commonAncestorContainer);
    if (!refresh && (usable || item.quoteMatch === null)) return;
    item.quoteMatch = matchQuote(
      element,
      item.anchor.quote,
      usable ? range : null,
    );
    item.revision = item.quoteMatch
      ? null
      : locateRevision(element, item.anchor.quote, item.widened);
  }

  function connectedElement(element) {
    return element?.isConnected && element.ownerDocument === document
      ? element
      : null;
  }

  // The words' line boxes, one per line, so a highlight reads as marked
  // text rather than a stack of per-node slivers.
  function lineRects(range) {
    const lines = [];
    for (const rect of range.getClientRects()) {
      if (rect.width < 0.5 || rect.height < 0.5) continue;
      const line = lines.find(
        (item) =>
          Math.abs(item.y - rect.top) < 3 &&
          Math.abs(item.y + item.height - rect.bottom) < 3,
      );
      if (line) {
        const right = Math.max(line.x + line.width, rect.right);
        line.x = Math.min(line.x, rect.left);
        line.width = right - line.x;
      } else {
        if (lines.length >= MAX_QUOTE_RECTS) break;
        lines.push({
          x: rect.left,
          y: rect.top,
          width: rect.width,
          height: rect.height,
        });
      }
    }
    return lines;
  }

  function boundingRect(rects) {
    const left = Math.min(...rects.map((rect) => rect.x));
    const top = Math.min(...rects.map((rect) => rect.y));
    const right = Math.max(...rects.map((rect) => rect.x + rect.width));
    const bottom = Math.max(...rects.map((rect) => rect.y + rect.height));
    return { x: left, y: top, width: right - left, height: bottom - top };
  }

  // The left edge of the text block a quote starts in. Its pin sits in the
  // margin just left of it, so the pin never covers the words.
  function gutterX(range) {
    for (
      let element = closestElement(range.startContainer);
      element && element !== document.documentElement;
      element = element.parentElement
    ) {
      const style = getComputedStyle(element);
      if (style.display.startsWith("inline") || style.display === "contents") {
        continue;
      }
      // A list item's marker sits left of its text, inside the list's
      // padding; measure from the list's outer edge so the pin clears it.
      if (style.display === "list-item" && element.parentElement) {
        return element.parentElement.getBoundingClientRect().left;
      }
      return (
        element.getBoundingClientRect().left +
        (Number.parseFloat(style.borderLeftWidth) || 0) +
        (Number.parseFloat(style.paddingLeft) || 0)
      );
    }
    return 0;
  }

  function quotePosition(range) {
    const quoteRects = lineRects(range);
    if (quoteRects.length === 0) return null;
    return {
      rect: boundingRect(quoteRects),
      quoteRects,
      gutterX: gutterX(range),
    };
  }

  function reportPositions() {
    if (!document.body) return;
    resolveTracked(quoteRefreshScheduled);
    quoteRefreshScheduled = false;
    const positions = [];
    for (const [id, item] of tracked) {
      if (!item.active) continue;
      const element = connectedElement(item.element);
      if (!element) {
        positions.push({ id, status: "detached" });
        continue;
      }
      const widened = item.widened ? { widened: true } : {};
      if (
        item.excerpt === undefined &&
        (item.anchor.text || item.anchor.quote)
      ) {
        item.excerpt = revisionText(element);
      }
      const excerpt =
        item.excerpt === undefined ? {} : { excerpt: item.excerpt };
      if (item.quoteMatch) {
        // CSS visibility can hide words while their range still has line boxes.
        const quote = item.quoteMatch.hidden
          ? null
          : quotePosition(item.quoteMatch.range);
        positions.push(
          quote
            ? { id, status: "anchored", ...quote, ...excerpt }
            : { id, status: "hidden" },
        );
        continue;
      }
      // Width presets, tabs and native disclosures can hide a target.
      const rect = viewportRect(element);
      const hidden = rect.width === 0 && rect.height === 0;
      const lost =
        item.anchor.quote && !item.anchor.quote.figurePin
          ? { ...widened, quoteLost: true }
          : widened;
      const revisionRects = item.revision && lineRects(item.revision.range);
      const revision = revisionRects?.length
        ? { revision: { text: item.revision.text, quoteRects: revisionRects } }
        : {};
      positions.push(
        hidden
          ? { id, status: "hidden", ...lost }
          : { id, status: "anchored", rect, ...lost, ...excerpt, ...revision },
      );
    }
    post({ type: "anchors", positions });
    if (commenting && hovered) reportHover();
    if (reportedSelection) reportSelection();
  }

  function scheduleReport() {
    if (reportScheduled) return;
    reportScheduled = true;
    requestAnimationFrame(() => {
      reportScheduled = false;
      reportPositions();
    });
  }

  function scheduleQuoteRefresh() {
    quoteRefreshScheduled = true;
    scheduleReport();
  }

  function revealRange(range) {
    const firstLine = () => range.getClientRects()[0];
    if (!firstLine()) return false;
    for (
      let parent = closestElement(range.startContainer);
      parent && parent !== document.scrollingElement;
      parent = parent.parentElement
    ) {
      if (
        parent.scrollHeight <= parent.clientHeight ||
        !/^(auto|scroll|hidden|overlay)$/.test(
          getComputedStyle(parent).overflowY,
        )
      ) {
        continue;
      }
      const bounds = parent.getBoundingClientRect();
      parent.scrollBy({
        top:
          firstLine().top -
          bounds.top -
          parent.clientTop -
          parent.clientHeight / 2,
        behavior: "instant",
      });
    }
    window.scrollBy({
      top: firstLine().top - window.innerHeight / 2,
      behavior: "smooth",
    });
    return true;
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
    tap = null;
    drag = null;
    if (commenting) {
      (document.head || document.documentElement).appendChild(cursorStyle);
      // A selection made before comment mode was turned on is not a comment.
      clearSelection();
    } else {
      cursorStyle.remove();
      hovered = null;
      reportHover();
    }
  }

  window.addEventListener(
    "pointermove",
    (event) => {
      if (!commenting || event.pointerType === "touch" || drag?.selecting)
        return;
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

  // ---------------------------------------------------------------------
  // Selecting words.
  //
  // In comment mode mouse presses are swallowed (below), which stops the
  // browser from starting a selection. So the bridge builds the selection
  // itself from the caret under the pointer: a drag across words quotes
  // them, a second press quotes the word under it, and a press that doesn't
  // move is still a click on an element. Outside comment mode selection is
  // the browser's own, and the bridge only reports it once it settles.

  const DRAG_THRESHOLD_PX = 4;
  const SELECTION_SETTLE_MS = 120;
  let drag = null;
  let suppressClick = false;
  let lastPointerType = "mouse";
  let pointerDown = false;
  let reportedSelection = null;
  let copiedSelectionKey = null;
  let settleTimer = 0;

  function caretAt(clientX, clientY) {
    let node = null;
    let offset = 0;
    if (typeof document.caretPositionFromPoint === "function") {
      const position = document.caretPositionFromPoint(clientX, clientY);
      node = position?.offsetNode ?? null;
      offset = position?.offset ?? 0;
    } else if (typeof document.caretRangeFromPoint === "function") {
      const range = document.caretRangeFromPoint(clientX, clientY);
      node = range?.startContainer ?? null;
      offset = range?.startOffset ?? 0;
    }
    if (!node || !document.body?.contains(node) || isEditableNode(node)) {
      return null;
    }
    return { node, offset };
  }

  // The word under the pointer, by the browser's own word boundaries.
  function wordRangeAt(clientX, clientY) {
    const caret = caretAt(clientX, clientY);
    if (
      !caret ||
      caret.node.nodeType !== 3 ||
      typeof Intl?.Segmenter !== "function"
    ) {
      return null;
    }
    const data = caret.node.data;
    const segmenter = new Intl.Segmenter(
      document.documentElement.lang || undefined,
      {
        granularity: "word",
      },
    );
    for (const segment of segmenter.segment(data)) {
      const end = segment.index + segment.segment.length;
      if (caret.offset < segment.index || caret.offset > end) continue;
      if (caret.offset === end && end < data.length) continue;
      if (!segment.isWordLike) return null;
      const range = document.createRange();
      range.setStart(caret.node, segment.index);
      range.setEnd(caret.node, end);
      return range;
    }
    return null;
  }

  function currentRange() {
    const selection = document.getSelection();
    return selection && selection.rangeCount > 0 && !selection.isCollapsed
      ? selection.getRangeAt(0)
      : null;
  }

  function clearSelection() {
    window.clearTimeout(settleTimer);
    try {
      document.getSelection()?.removeAllRanges();
    } catch {}
    if (reportedSelection) {
      reportedSelection = null;
      post({ type: "selection", selection: null });
    }
  }

  function selectionKey(anchor) {
    return `${anchor.selector}\n${anchor.quote.start}\n${anchor.quote.exact}`;
  }

  function selectionForRange(range, clientX, clientY) {
    if (!range) return null;
    const anchor = describeSelection(range, clientX, clientY);
    const position = anchor && quotePosition(range);
    if (position) return { anchor, ...position };

    // Some SVG selections have selected text but no usable line boxes.
    // Keep the actual words and pin the figure instead of drawing a guess.
    const svg = closestElement(range.startContainer)?.closest("svg");
    if (!svg?.contains(range.endContainer)) return null;
    const words = normalizeText(range.toString());
    if (!words) return null;
    const figure = svg.closest("figure") || svg;
    const rect = viewportRect(figure);
    if (!rect.width || !rect.height) return null;
    const figureAnchor = describeElement(figure, clientX, clientY);
    return {
      anchor: {
        ...figureAnchor,
        quote: {
          exact: words.slice(0, MAX_QUOTE_LENGTH).trimEnd(),
          prefix: "",
          suffix: "",
          start: 0,
          truncated: words.length > MAX_QUOTE_LENGTH,
          figurePin: true,
        },
      },
      rect,
    };
  }

  // What Roughdraft needs to offer a Comment button beside a selection.
  function reportSelection() {
    if (pointerDown) return;
    const selection =
      !commenting || lastPointerType === "touch"
        ? selectionForRange(currentRange())
        : null;
    const anchor = selection?.anchor;
    if (!anchor || selectionKey(anchor) === copiedSelectionKey) {
      if (reportedSelection) {
        reportedSelection = null;
        post({ type: "selection", selection: null });
      }
      return;
    }
    if (copiedSelectionKey && selectionKey(anchor) !== copiedSelectionKey) {
      copiedSelectionKey = null;
    }
    reportedSelection = anchor;
    post({
      type: "selection",
      selection: { ...selection, touch: lastPointerType === "touch" },
    });
  }

  // Report once the selection has settled: the pointer was released, or a
  // moment after the last key, not on every frame of a drag.
  document.addEventListener("selectionchange", () => {
    if (commenting && lastPointerType !== "touch") return;
    window.clearTimeout(settleTimer);
    if (pointerDown) return;
    settleTimer = window.setTimeout(reportSelection, SELECTION_SETTLE_MS);
  });

  // Copying is what most selections are for; once a selection is copied,
  // its Comment button stays away until the selection changes.
  document.addEventListener(
    "copy",
    () => {
      if (!reportedSelection) return;
      copiedSelectionKey = selectionKey(reportedSelection);
      reportedSelection = null;
      post({ type: "selection", selection: null });
    },
    true,
  );

  function pickElement(element, event) {
    post({
      type: "pick",
      anchor: describeElement(element, event.clientX, event.clientY),
      rect: viewportRect(element),
    });
  }

  // WebKit can end a tap on prose without ever dispatching click. Use the
  // touch pointer pair, leaving native panning and selection handles alone.
  // In reading mode only plain content is a shortcut. The artifact still
  // owns its links and controls until the reviewer switches on pin mode.
  function touchTarget(target) {
    const element = pickableElement(target);
    if (!element) return null;
    const interactive = element.closest(
      "a[href], button, input, textarea, select, label, summary, [contenteditable], [onclick], [tabindex], [role=button], [role=link], video, audio",
    );
    if (interactive || getComputedStyle(element).cursor === "pointer") {
      return commenting ? element : null;
    }
    return (
      element.closest("p, li, tr, figure") ?? (commenting ? element : null)
    );
  }

  let tap = null;
  const TAP_SLOP_PX = 10;
  const LONG_PRESS_MS = 500;
  function movedBeyondTap(start, event) {
    return (
      Math.hypot(event.clientX - start.x, event.clientY - start.y) > TAP_SLOP_PX
    );
  }

  window.addEventListener(
    "pointermove",
    (event) => {
      if (tap && tap.id === event.pointerId && movedBeyondTap(tap, event))
        tap = null;
    },
    true,
  );
  function cancelTap() {
    tap = null;
  }
  window.addEventListener("scroll", cancelTap, true);
  window.addEventListener("contextmenu", cancelTap, true);

  function handleTouch(type, event) {
    if (type === "pointerdown") {
      const target =
        event.isPrimary && !currentRange() && touchTarget(event.target);
      tap = target
        ? {
            target,
            id: event.pointerId,
            x: event.clientX,
            y: event.clientY,
            at: event.timeStamp,
          }
        : null;
      return;
    }
    const start = tap;
    tap = null;
    if (
      !start ||
      type !== "pointerup" ||
      start.id !== event.pointerId ||
      event.timeStamp - start.at >= LONG_PRESS_MS ||
      movedBeyondTap(start, event) ||
      currentRange() ||
      !start.target.isConnected
    )
      return;
    pickElement(start.target, event);
  }

  // Touch handles can adjust the native selection after the finger lifts.
  for (const type of ["pointerdown", "pointerup", "pointercancel"]) {
    window.addEventListener(
      type,
      (event) => {
        lastPointerType = event.pointerType || "mouse";
        pointerDown = type === "pointerdown";
        if (lastPointerType === "touch") handleTouch(type, event);
        if (
          type !== "pointerdown" &&
          (!commenting || lastPointerType === "touch")
        ) {
          window.clearTimeout(settleTimer);
          settleTimer = window.setTimeout(
            reportSelection,
            lastPointerType === "touch" ? SELECTION_SETTLE_MS : 0,
          );
        }
      },
      true,
    );
  }

  window.addEventListener(
    "pointermove",
    (event) => {
      if (!commenting || !drag || (event.buttons & 1) === 0) return;
      if (!drag.selecting) {
        const distance = Math.hypot(
          event.clientX - drag.x,
          event.clientY - drag.y,
        );
        if (distance < DRAG_THRESHOLD_PX || !drag.caret) return;
        drag.selecting = true;
        // The element box would fight the selection for attention.
        hovered = null;
        reportHover();
      }
      const caret = caretAt(event.clientX, event.clientY);
      if (!caret) return;
      try {
        document
          .getSelection()
          ?.setBaseAndExtent(
            drag.caret.node,
            drag.caret.offset,
            caret.node,
            caret.offset,
          );
      } catch {}
    },
    true,
  );

  function quotePick(range, clientX, clientY, refine) {
    const selection = selectionForRange(range, clientX, clientY);
    if (!selection) return false;
    post({
      type: "pick",
      ...selection,
      ...(refine ? { refine: true } : {}),
    });
    return true;
  }

  // Comment mode's own handling of a press, before it is swallowed. It runs
  // on pointer events: preventing pointerdown also stops the browser from
  // sending mousedown and mouseup at all, so those never arrive.
  const DOUBLE_PRESS_MS = 500;
  let lastPress = null;

  function handleCommentPress(type, event) {
    if (type === "pointerdown") {
      suppressClick = false;
      drag = null;
      if (event.button !== 0) return;
      const now = event.timeStamp;
      const second =
        lastPress &&
        now - lastPress.at < DOUBLE_PRESS_MS &&
        Math.hypot(event.clientX - lastPress.x, event.clientY - lastPress.y) <
          DRAG_THRESHOLD_PX;
      lastPress = second
        ? null
        : { at: now, x: event.clientX, y: event.clientY };
      if (second) {
        // The second press of a double-click narrows the composer the
        // first click opened to the word under the pointer.
        const word = wordRangeAt(event.clientX, event.clientY);
        if (word) quotePick(word, event.clientX, event.clientY, true);
        suppressClick = true;
        return;
      }
      drag = {
        x: event.clientX,
        y: event.clientY,
        caret: caretAt(event.clientX, event.clientY),
        selecting: false,
      };
      return;
    }
    if (type === "pointerup" && drag) {
      const finished = drag;
      drag = null;
      if (!finished.selecting) return;
      lastPress = null;
      const range = currentRange();
      if (range && quotePick(range, finished.x, finished.y, false)) {
        suppressClick = true;
        return;
      }
      // Across an image or a gap: no words, so it is an ordinary click.
      clearSelection();
    }
  }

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
        event.stopImmediatePropagation();
        // Canceling touch presses or their context menu can prevent the
        // browser from selecting words on a long press.
        if (type.startsWith("pointer") && event.pointerType === "touch") return;
        if (type === "contextmenu" && lastPointerType === "touch") return;
        event.preventDefault();
        // Chromium follows a touch release with a compatibility click.
        if (
          type === "click" &&
          lastPointerType === "touch" &&
          event.detail !== 0
        )
          return;
        handleCommentPress(type, event);
        if (type !== "click") return;
        // A drag that quoted words, or the second click of a double-click,
        // already said what it picked.
        if (suppressClick) {
          suppressClick = false;
          return;
        }
        const element = pickableElement(event.target);
        if (element) pickElement(element, event);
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
      const original = ["target", "rel"].map((name) => [
        name,
        link.getAttribute(name),
      ]);
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      // Comments are matched on the page's own markup, so put it back once the
      // browser has followed the link.
      setTimeout(() => {
        for (const [name, value] of original) {
          if (value === null) link.removeAttribute(name);
          else link.setAttribute(name, value);
        }
      }, 0);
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
        return;
      }
      // Selecting words moves keyboard focus into this frame, where
      // Roughdraft's own C shortcut can't hear it. With words selected, a
      // plain C comments on them; this comes before any other use of C
      // (such as toggling comment mode). The quote and its highlight are
      // both read from the live selection at this moment, never from a
      // report that may predate the last adjustment. Copy (Cmd/Ctrl+C)
      // is left alone.
      if (
        commenting ||
        (event.key !== "c" && event.key !== "C") ||
        event.metaKey ||
        event.ctrlKey ||
        event.altKey ||
        event.shiftKey ||
        isEditableNode(event.target)
      ) {
        return;
      }
      const selection = selectionForRange(currentRange());
      if (!selection) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      window.clearTimeout(settleTimer);
      reportedSelection = selection.anchor;
      post({
        type: "comment-selection",
        selection,
      });
    },
    true,
  );

  // Once the reviewer clicks into the artifact, keys go to this frame, not to
  // Roughdraft's window, so C would stop toggling comment mode. Pass a bare C
  // up unless the reviewer is typing or the artifact claimed the key itself.
  // Caps Lock still counts as bare, so accept either case of the key.
  function isTyping(event) {
    // The composed path reaches into open shadow roots, where event.target
    // would only name the component's host.
    return event
      .composedPath()
      .some(
        (node) =>
          node instanceof Element &&
          (node.isContentEditable ||
            node.matches("input, textarea, select, [contenteditable]")),
      );
  }

  window.addEventListener("keydown", (event) => {
    if (event.key !== "c" && event.key !== "C") return;
    if (event.shiftKey || event.metaKey || event.ctrlKey || event.altKey) {
      return;
    }
    if (event.repeat || event.isComposing || isTyping(event)) return;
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
  function invalidateAnchors() {
    domChanged = true;
    scheduleReport();
  }
  window.addEventListener("resize", invalidateAnchors);
  // Native control state can change which words CSS shows, without a mutation.
  window.addEventListener("input", scheduleQuoteRefresh, true);
  new MutationObserver(invalidateAnchors).observe(document.documentElement, {
    attributes: true,
    characterData: true,
    childList: true,
    subtree: true,
  });
  // CSS can move elements or change the visible words without a DOM mutation.
  // Recheck quote matches on this tick while scroll reports reuse their ranges.
  setInterval(() => {
    for (const item of tracked.values()) {
      if (!item.active) continue;
      scheduleQuoteRefresh();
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
          widened: previous?.key === key ? previous.widened : false,
          quoteMatch: previous?.key === key ? previous.quoteMatch : undefined,
          revision: previous?.key === key ? previous.revision : undefined,
          excerpt: previous?.key === key ? previous.excerpt : undefined,
        });
      }
      tracked = next;
      domChanged = true;
      scheduleReport();
      return;
    }

    if (message.type === "describe-parts") {
      reportParts(typeof message.request === "string" ? message.request : null);
      return;
    }

    if (message.type === "clear-selection") {
      clearSelection();
      return;
    }

    if (message.type === "reveal" && typeof message.id === "string") {
      resolveTracked();
      const item = tracked.get(message.id);
      const range = item?.quoteMatch?.hidden
        ? null
        : (item?.quoteMatch?.range ?? item?.revision?.range);
      if (range && revealRange(range)) return;
      connectedElement(item?.element)?.scrollIntoView({
        block: "center",
        behavior: "smooth",
      });
    }
  });

  let announced = false;
  function announceReady() {
    post({ type: "ready", title: document.title, path: location.pathname });
    announced = true;
    reportParts();
    // Module scripts and early fetches can fail before the page announces
    // itself, when Roughdraft isn't listening to this document yet.
    for (const url of failedResources) post({ type: "resource-failed", url });
    scheduleReport();
  }

  // An artifact is meant to be one self-contained file. Say which files it
  // asked for and could not get (a sibling module, a font, a fetch), so the
  // reviewer knows the page they see is incomplete instead of guessing.
  const failedResources = new Set();
  function reportFailedResource(url) {
    if (typeof url !== "string" || !url || failedResources.has(url)) return;
    if (failedResources.size >= 20) return;
    failedResources.add(url.slice(0, 500));
    if (announced) post({ type: "resource-failed", url: url.slice(0, 500) });
  }

  window.addEventListener(
    "error",
    (event) => {
      const target = event.target;
      if (!(target instanceof Element)) return;
      reportFailedResource(
        target.getAttribute("src") || target.getAttribute("href") || "",
      );
    },
    true,
  );

  const pageFetch = window.fetch;
  if (typeof pageFetch === "function") {
    window.fetch = function fetch(input, init) {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : input?.url;
      return pageFetch.call(this, input, init).catch((error) => {
        reportFailedResource(String(url ?? ""));
        throw error;
      });
    };
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", announceReady);
  } else {
    announceReady();
  }
  window.addEventListener("load", () => {
    reportParts();
    scheduleReport();
  });
}
