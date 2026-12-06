import { createHash } from "node:crypto";
import { type DefaultTreeAdapterTypes, parse, serializeOuter } from "parse5";
import {
  MAX_ID_LENGTH,
  MAX_PARTS,
  type HtmlReviewPart,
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
// Under HTML's default layout, whitespace adjacent to a block separates lines
// already. A gap between two inline elements, even a whitespace-only text
// node, can separate words.
const blockTags = new Set(
  "address article aside blockquote dd details dialog div dl dt fieldset figcaption figure footer form h1 h2 h3 h4 h5 h6 header hgroup hr li main menu nav ol p pre section table tbody td th thead tfoot tr ul".split(
    " ",
  ),
);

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

function isUnstyledBlock(node: Child | undefined) {
  return (
    isElement(node) && blockTags.has(node.tagName) && !attribute(node, "style")
  );
}

function normalizeChildren(element: Element, exactWhitespace: boolean) {
  const children = element.childNodes.filter(
    (node) => node.nodeName !== "#comment",
  );
  if (exactWhitespace) return children;
  return children.filter((node, index) => {
    if (!("value" in node)) return true;
    // HTML whitespace excludes reader-visible characters such as NBSP.
    node.value = node.value.replace(/[\t\n\f\r ]+/g, " ");
    return (
      node.value !== " " ||
      !(
        isUnstyledBlock(children[index - 1]) ||
        isUnstyledBlock(children[index + 1])
      )
    );
  });
}

// A named child owns its own markup. In prose its position still separates
// the words on either side: "Click [action]." differs from "Click[action] .".
function ownChildren(
  element: Element,
  parts: Map<Element, SourcePart>,
  exactWhitespace: boolean,
): Child[] {
  const own: Child[] = [];
  for (const child of normalizeChildren(element, exactWhitespace)) {
    if (!isElement(child) || !parts.has(child)) {
      own.push(child);
    } else if (
      (exactWhitespace || !isUnstyledBlock(child)) &&
      own.at(-1)?.nodeName !== "#comment"
    ) {
      // Source comments were removed above, so this boundary is unambiguous.
      own.push({ nodeName: "#comment", data: "part", parentNode: element });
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

/** Snapshot the bytes served into this frame, before any artifact script runs. */
export function artifactSourceParts(html: string): SourcePart[] {
  const elements = elementsInOrder(parse(html));
  const parts = indexParts(elements);
  if (!parts.size) return [];
  // A stylesheet could preserve whitespace or turn a block into inline text,
  // even only at one breakpoint. Keep the text in that case. This avoids
  // implementing a second CSS cascade just to discard possible formatting.
  const hasStylesheet = elements.some(
    (el) =>
      el.tagName === "style" ||
      (el.tagName === "link" &&
        attribute(el, "rel").toLowerCase().split(/\s+/).includes("stylesheet")),
  );
  const preserveWhitespace = new Set<Element>();
  const owner = new Map<Element, string>();
  for (const element of elements) {
    const parent = element.parentNode;
    const parentElement = parent && "tagName" in parent ? parent : null;
    const enclosingId = (parentElement && owner.get(parentElement)) || "";
    const part = parts.get(element);
    if (part) part.parent = enclosingId;
    owner.set(element, part?.id ?? enclosingId);
    if (
      preformattedTags.has(element.tagName) ||
      attribute(element, "style") ||
      element.attrs.some((a) => a.prefix === "xml" && a.name === "space") ||
      (parentElement && preserveWhitespace.has(parentElement))
    ) {
      preserveWhitespace.add(element);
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
      hasStylesheet || preserveWhitespace.has(element),
    );
  }
  for (const [element, part] of parts) {
    part.hash = createHash("sha256")
      .update(serializeOuter(element))
      .digest("hex");
  }
  return [...parts.values()];
}
