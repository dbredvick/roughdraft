import { createHash } from "node:crypto";
import { type DefaultTreeAdapterTypes, parse, serializeOuter } from "parse5";
import {
  type HtmlReviewPart,
  MAX_ID_LENGTH,
  MAX_PARTS,
} from "./html-review.js";

type Element = DefaultTreeAdapterTypes.Element;
type Child = DefaultTreeAdapterTypes.ChildNode;
type SourcePart = Pick<HtmlReviewPart, "id" | "tag" | "hash" | "parent">;

const nonReviewableTags = new Set(
  "defs script style template noscript clipPath mask marker linearGradient radialGradient pattern filter symbol".split(
    " ",
  ),
);
const preformattedTags = new Set(
  "pre textarea listing xmp plaintext script style".split(" "),
);
// Every way a file can name the white-space property: CSS and inline styles
// (white-space, white-space-collapse, any case), scripts (whiteSpace), and the
// XML attribute that does the same job. The prose word "whitespace" is not one.
const whitespaceMentions = [/white-space|xml:space/gi, /whiteSpace/g];
// The only mentions Roughdraft can vouch for: a plain declaration of a value
// that collapses whitespace, ending where a declaration ends.
const collapsingDeclaration =
  /(?:white-space\s*:\s*(?:normal|nowrap)|white-space-collapse\s*:\s*collapse)\s*(?:!important\s*)?(?=[;}"']|$)|xml:space\s*=\s*["']?default["'\s>/]/iy;

/**
 * Whitespace runs may be collapsed only when the file proves that is safe:
 * every mention of white-space anywhere in its text is a plain declaration
 * of normal or nowrap (or a collapsing white-space-collapse, or
 * xml:space="default"). Anything else, a var(), inherit, a value Roughdraft
 * doesn't know, a script that touches the property, a linked or imported
 * stylesheet, means whitespace may show somewhere, so all of it counts.
 * This reads the raw text, so a mention in a template, an event handler or
 * a comment counts too.
 */
function sourceVouchesForCollapsing(html: string, elements: Element[]) {
  if (/@import/i.test(html)) return false;
  const linksStylesheet = elements.some(
    (el) =>
      el.tagName === "link" &&
      attribute(el, "rel").toLowerCase().split(/\s+/).includes("stylesheet"),
  );
  if (linksStylesheet) return false;
  return whitespaceMentions.every((mention) =>
    [...html.matchAll(mention)].every(({ index }) => {
      collapsingDeclaration.lastIndex = index;
      return collapsingDeclaration.test(html);
    }),
  );
}

function isElement(node: Child | undefined): node is Element {
  return !!node && "tagName" in node;
}

function attribute(element: Element, name: string): string {
  return element.attrs.find((attr) => attr.name === name)?.value ?? "";
}

function elementsInOrder(root: DefaultTreeAdapterTypes.Document): Element[] {
  const pending = root.childNodes.filter(isElement).reverse();
  const elements: Element[] = [];
  while (pending.length) {
    const element = pending.pop() as Element;
    elements.push(element);
    for (let i = element.childNodes.length - 1; i >= 0; i--) {
      const child = element.childNodes[i];
      if (isElement(child)) pending.push(child);
    }
  }
  return elements;
}

// What a reader can see in an element's own content: its text with source
// comments dropped, each run of HTML whitespace as one space (or exactly as
// written where it may show), and a boundary wherever a named child stood.
// Nothing is trimmed and nothing is dropped beside an element, however
// block-like its tag: hidden, display: contents or any stylesheet rule can put
// the words on either side of it on one line.
function ownChildren(
  element: Element,
  parts: Map<Element, SourcePart>,
  exactWhitespace: boolean,
): Child[] {
  const own: Child[] = [];
  for (const child of element.childNodes) {
    const previous = own.at(-1);
    if (child.nodeName === "#comment") continue;
    if ("value" in child) {
      // Removing a comment can leave two text nodes side by side.
      if (previous && "value" in previous) previous.value += child.value;
      else own.push(child);
    } else if (!isElement(child) || !parts.has(child)) {
      own.push(child);
    } else if (previous?.nodeName !== "#comment") {
      // Adjacent named children share one boundary, so adding or removing a
      // sibling with nothing between them is reported on the sibling alone.
      // Source comments were removed above, so this marker is unambiguous.
      own.push({ nodeName: "#comment", data: "part", parentNode: element });
    }
  }
  if (!exactWhitespace) {
    for (const node of own) {
      // HTML whitespace excludes reader-visible characters such as NBSP.
      if ("value" in node)
        node.value = node.value.replace(/[\t\n\f\r ]+/g, " ");
    }
  }
  return own.length === 1 && own[0].nodeName === "#comment" ? [] : own;
}

function indexParts(elements: Element[]) {
  const reviewable = new Set<Element>();
  const byId = new Map<string, Element | null>();
  for (const element of elements) {
    const parent = element.parentNode;
    const parentElement = parent && "tagName" in parent ? parent : null;
    if (element.tagName === "body") {
      reviewable.add(element);
    } else if (
      parentElement &&
      reviewable.has(parentElement) &&
      !nonReviewableTags.has(element.tagName)
    ) {
      reviewable.add(element);
      const id = attribute(element, "id");
      if (id && id.length <= MAX_ID_LENGTH)
        byId.set(id, byId.has(id) ? null : element);
    }
  }

  const parts = new Map<Element, SourcePart>();
  for (const [id, element] of byId) {
    if (!element) continue;
    parts.set(element, {
      id,
      tag: element.tagName.toLowerCase(),
      hash: "",
      parent: "",
    });
    if (parts.size === MAX_PARTS) break;
  }
  return parts;
}

type PartSourceRange = {
  startOffset: number;
  endOffset: number;
  startsPart?: boolean;
};

// Remove the source tokens owned by parts. A whole element's start-to-end
// range is too broad: HTML can move text written inside a table outside it.
function collectPartSource(
  element: Element,
  ranges: PartSourceRange[],
  topLevelPart: boolean,
) {
  const location = element.sourceCodeLocation;
  // A template has its own document fragment, serialized with its owner.
  if (element.tagName === "template" && location?.endTag) {
    ranges.push(location);
    return;
  }
  if (location?.startTag) {
    ranges.push(
      topLevelPart
        ? { ...location.startTag, startsPart: true }
        : location.startTag,
    );
  }
  if (location?.endTag) ranges.push(location.endTag);
  for (const child of element.childNodes) {
    if (!isElement(child) && child.sourceCodeLocation) {
      ranges.push(child.sourceCodeLocation);
    }
  }
}

function hashOutsideParts(html: string, ranges: PartSourceRange[]) {
  // Keep each gap separate so moving unnamed text across a part still counts.
  // Hash slices of the original file: reserializing would normalize whitespace,
  // character references, line endings and the spelling of attributes.
  const gaps: string[] = [];
  let end = 0;
  for (const range of ranges.sort((a, b) => a.startOffset - b.startOffset)) {
    if (range.startOffset > end || range.startsPart) {
      gaps.push(html.slice(end, range.startOffset));
    }
    end = Math.max(end, range.endOffset);
  }
  gaps.push(html.slice(end));
  return createHash("sha256").update(JSON.stringify(gaps)).digest("hex");
}

/** Snapshot the bytes served into this frame, before any artifact script runs. */
export function artifactSourceSnapshot(html: string) {
  const elements = elementsInOrder(
    parse(html, { sourceCodeLocationInfo: true }),
  );
  const parts = indexParts(elements);
  const ownedSource: PartSourceRange[] = [];
  const exactEverywhere = !sourceVouchesForCollapsing(html, elements);
  const insidePreformatted = new Set<Element>();
  const owner = new Map<Element, string>();
  for (const element of elements) {
    const parent = element.parentNode;
    const parentElement = parent && "tagName" in parent ? parent : null;
    const enclosingId = (parentElement && owner.get(parentElement)) || "";
    const part = parts.get(element);
    if (part || enclosingId) {
      collectPartSource(element, ownedSource, !enclosingId);
    }
    if (part) part.parent = enclosingId;
    owner.set(element, part?.id ?? enclosingId);
    if (
      preformattedTags.has(element.tagName) ||
      (parentElement && insidePreformatted.has(parentElement))
    ) {
      insidePreformatted.add(element);
    }
    // Canonicalize the private parse tree only. serializeOuter takes care of
    // namespace prefixes, escaped text, attribute quotes and template content.
    element.attrs.sort((a, b) => {
      const left = `${a.prefix ?? ""}:${a.name}`;
      const right = `${b.prefix ?? ""}:${b.name}`;
      return left < right ? -1 : left > right ? 1 : 0;
    });
    element.childNodes = ownChildren(
      element,
      parts,
      exactEverywhere || insidePreformatted.has(element),
    );
  }
  for (const [element, part] of parts) {
    part.hash = createHash("sha256")
      .update(serializeOuter(element))
      .digest("hex");
  }
  return {
    parts: [...parts.values()],
    outsidePartsHash: hashOutsideParts(html, ownedSource),
  };
}
