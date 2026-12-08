// Messages between Roughdraft and the bridge script inside a sandboxed HTML
// artifact frame (packages/server/bridge/html-artifact-bridge.js).
//
// Artifact scripts run in the same realm as the bridge and can post anything,
// so every inbound message is parsed defensively here. The worst a forged
// message can do is misplace a highlight or offer the reviewer a composer for
// an element they did not click; nothing is saved without the reviewer typing
// and submitting a comment.

const FRAME_MESSAGE_SOURCE = "roughdraft-artifact";
const APP_MESSAGE_SOURCE = "roughdraft-app";

const MAX_SELECTOR_LENGTH = 2_000;
const MAX_TEXT_LENGTH = 500;
const MAX_HTML_LENGTH = 1_000;
const MAX_TRACKED_POSITIONS = 1_000;
const MAX_ID_LENGTH = 200;
const MAX_LABEL_LENGTH = 120;
const MAX_PARTS = 2_000;

export interface FrameRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ElementAnchor {
  /** The agent-written id the comment holds on to, if one was near. */
  id?: string;
  selector: string;
  tag: string;
  text: string;
  html: string;
  parentText?: string;
  ancestorContext?: { depth: number; tag: string; text: string } | null;
  markupFingerprint?: string;
  matchCount?: number;
  rect: FrameRect;
  viewport: { width: number; height: number };
  point: { x: number; y: number };
}

/**
 * Where a tracked anchor is now. `widened` means the part that was clicked
 * was rewritten, so the pin sits on the element whose id the comment holds.
 */
export type AnchorPosition =
  | { id: string; status: "anchored"; rect: FrameRect; widened?: boolean }
  | { id: string; status: "hidden"; widened?: boolean }
  | { id: string; status: "detached" };

/** A part of the page with an id, fingerprinted for round-to-round diffs. */
export interface ArtifactPart {
  id: string;
  tag: string;
  label: string;
  hash: string;
  /** Id of the closest enclosing part, "" at the top level. */
  parent?: string;
}

export interface ArtifactSnapshot {
  parts: ArtifactPart[];
  outsidePartsHash: string;
}

export type FrameMessage =
  | { type: "ready"; title: string; path: string }
  | { type: "leaving" }
  | { type: "hover"; rect: FrameRect | null; tag: string | null }
  | { type: "pick"; anchor: ElementAnchor; rect: FrameRect }
  | { type: "anchors"; positions: AnchorPosition[] }
  | ({ type: "parts"; request: string | null } & ArtifactSnapshot)
  | { type: "resource-failed"; url: string }
  | { type: "escape" }
  | { type: "toggle-comment-mode" };

export type AppMessage =
  | { type: "set-mode"; commenting: boolean }
  | {
      type: "track";
      anchors: Array<{
        id: string;
        active: boolean;
        anchor: Pick<
          ElementAnchor,
          | "id"
          | "selector"
          | "tag"
          | "text"
          | "html"
          | "parentText"
          | "ancestorContext"
          | "markupFingerprint"
          | "matchCount"
        >;
      }>;
    }
  | { type: "reveal"; id: string }
  | { type: "describe-parts"; request: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function finite(value: unknown, fallback = 0): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function parseRect(value: unknown): FrameRect | null {
  if (!isRecord(value)) return null;
  return {
    x: finite(value.x),
    y: finite(value.y),
    width: Math.max(0, finite(value.width)),
    height: Math.max(0, finite(value.height)),
  };
}

function text(value: unknown, max: number): string {
  return typeof value === "string" ? value.slice(0, max) : "";
}

function parseAncestorContext(
  value: unknown,
): ElementAnchor["ancestorContext"] {
  if (value === undefined) return undefined;
  if (!isRecord(value)) return null;
  const { depth, tag, text: contextText } = value;
  if (
    typeof depth !== "number" ||
    !Number.isSafeInteger(depth) ||
    depth < 1 ||
    typeof tag !== "string" ||
    !/^[a-z][a-z0-9-]{0,63}$/.test(tag) ||
    typeof contextText !== "string"
  ) {
    return null;
  }
  return { depth, tag, text: text(contextText, MAX_TEXT_LENGTH) };
}

function parseAnchor(value: unknown): ElementAnchor | null {
  if (!isRecord(value)) return null;
  const selector = text(value.selector, MAX_SELECTOR_LENGTH + 1);
  const tag = text(value.tag, 64).toLowerCase();
  if (!selector || selector.length > MAX_SELECTOR_LENGTH) return null;
  if (!/^[a-z][a-z0-9-]*$/.test(tag)) return null;
  const rect = parseRect(value.rect);
  if (!rect) return null;
  const viewport = isRecord(value.viewport) ? value.viewport : {};
  const point = isRecord(value.point) ? value.point : {};
  const id =
    typeof value.id === "string" &&
    value.id.length > 0 &&
    value.id.length <= MAX_ID_LENGTH
      ? value.id
      : null;
  return {
    ...(id ? { id } : {}),
    selector,
    tag,
    text: text(value.text, MAX_TEXT_LENGTH),
    html: text(value.html, MAX_HTML_LENGTH),
    ...(typeof value.parentText === "string"
      ? { parentText: text(value.parentText, MAX_TEXT_LENGTH) }
      : {}),
    ancestorContext: parseAncestorContext(value.ancestorContext),
    ...(typeof value.markupFingerprint === "string"
      ? { markupFingerprint: text(value.markupFingerprint, 64) }
      : {}),
    ...(typeof value.matchCount === "number" &&
    Number.isSafeInteger(value.matchCount) &&
    value.matchCount > 0
      ? { matchCount: value.matchCount }
      : {}),
    rect,
    viewport: {
      width: Math.max(0, finite(viewport.width)),
      height: Math.max(0, finite(viewport.height)),
    },
    point: {
      x: Math.min(1, Math.max(0, finite(point.x, 0.5))),
      y: Math.min(1, Math.max(0, finite(point.y, 0.5))),
    },
  };
}

function parsePositions(value: unknown): AnchorPosition[] | null {
  if (!Array.isArray(value)) return null;
  const positions: AnchorPosition[] = [];
  for (const item of value.slice(0, MAX_TRACKED_POSITIONS)) {
    if (!isRecord(item) || typeof item.id !== "string") continue;
    const widened = item.widened === true ? { widened: true } : {};
    if (item.status === "anchored") {
      const rect = parseRect(item.rect);
      if (rect) {
        positions.push({ id: item.id, status: "anchored", rect, ...widened });
      }
    } else if (item.status === "hidden") {
      positions.push({ id: item.id, status: "hidden", ...widened });
    } else if (item.status === "detached") {
      positions.push({ id: item.id, status: "detached" });
    }
  }
  return positions;
}

function parseParts(value: unknown): ArtifactPart[] | null {
  if (!Array.isArray(value)) return null;
  const parts: ArtifactPart[] = [];
  const seen = new Set<string>();
  for (const item of value.slice(0, MAX_PARTS)) {
    if (!isRecord(item)) continue;
    const { id, tag, label, hash, parent } = item;
    if (
      typeof id !== "string" ||
      !id ||
      id.length > MAX_ID_LENGTH ||
      seen.has(id) ||
      typeof tag !== "string" ||
      !/^[a-z][a-z0-9-]{0,63}$/i.test(tag) ||
      typeof hash !== "string" ||
      !hash ||
      hash.length > 64
    ) {
      continue;
    }
    seen.add(id);
    parts.push({
      id,
      tag: tag.toLowerCase(),
      label: text(label, MAX_LABEL_LENGTH),
      hash,
      ...(typeof parent === "string" && parent.length <= MAX_ID_LENGTH
        ? { parent }
        : {}),
    });
  }
  return parts;
}

export function parseFrameMessage(data: unknown): FrameMessage | null {
  if (!isRecord(data) || data.source !== FRAME_MESSAGE_SOURCE) return null;

  switch (data.type) {
    case "ready":
      return {
        type: "ready",
        title: text(data.title, 300),
        path: text(data.path, 4_000),
      };
    case "leaving":
      return { type: "leaving" };
    case "hover":
      return {
        type: "hover",
        rect: data.rect === null ? null : parseRect(data.rect),
        tag: typeof data.tag === "string" ? data.tag.slice(0, 64) : null,
      };
    case "pick": {
      const anchor = parseAnchor(data.anchor);
      const rect = parseRect(data.rect);
      return anchor && rect ? { type: "pick", anchor, rect } : null;
    }
    case "anchors": {
      const positions = parsePositions(data.positions);
      return positions ? { type: "anchors", positions } : null;
    }
    case "parts": {
      const parts = parseParts(data.parts);
      return parts &&
        typeof data.outsidePartsHash === "string" &&
        /^[a-f0-9]{64}$/.test(data.outsidePartsHash)
        ? {
            type: "parts",
            request:
              typeof data.request === "string"
                ? data.request.slice(0, 100)
                : null,
            parts,
            outsidePartsHash: data.outsidePartsHash,
          }
        : null;
    }
    case "resource-failed":
      return typeof data.url === "string" && data.url
        ? { type: "resource-failed", url: data.url.slice(0, 500) }
        : null;
    case "escape":
      return { type: "escape" };
    case "toggle-comment-mode":
      return { type: "toggle-comment-mode" };
    default:
      return null;
  }
}

export function postToFrame(
  frame: HTMLIFrameElement | null,
  message: AppMessage,
): void {
  // The frame has an opaque origin, so "*" is the only target origin that
  // reaches it. Nothing sent here is secret: selectors and text the artifact
  // already contains, and on/off for comment mode. Comment bodies never cross.
  frame?.contentWindow?.postMessage(
    { source: APP_MESSAGE_SOURCE, ...message },
    "*",
  );
}

/** Where a pin sits inside the frame viewport for an anchored comment. */
export function pinPoint(
  rect: FrameRect,
  point: { x: number; y: number },
): { x: number; y: number } {
  return {
    x: rect.x + rect.width * point.x,
    y: rect.y + rect.height * point.y,
  };
}
