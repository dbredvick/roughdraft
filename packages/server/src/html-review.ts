import fs from "node:fs";
import path from "node:path";
import { FileBusyError, withFileLock } from "./file-lock.js";
import { escapeTerminalControls } from "./terminal-text.js";

// Review state for an HTML artifact lives in a sidecar JSON file next to the
// artifact (`report.html` -> `report.html.roughdraft.json`). The agent owns the
// artifact and may rewrite it wholesale; Roughdraft owns the sidecar. See
// docs/adr/0005-html-artifact-review.md for why.

export const HTML_REVIEW_FORMAT = "roughdraft-html-review";
export const HTML_REVIEW_VERSION = 1;
const HTML_REVIEW_SUFFIX = ".roughdraft.json";

const MAX_BODY_LENGTH = 4_000;
const MAX_SELECTOR_LENGTH = 2_000;
const MAX_TEXT_LENGTH = 500;
const MAX_HTML_LENGTH = 1_000;
const MAX_AUTHOR_LENGTH = 80;
export const MAX_ID_LENGTH = 200;
const MAX_LABEL_LENGTH = 120;
export const MAX_PARTS = 2_000;
// Long enough for a paragraph; a longer selection keeps its opening.
const MAX_QUOTE_LENGTH = 1_000;
const MAX_QUOTE_CONTEXT_LENGTH = 64;

export interface HtmlRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * What Roughdraft knows about the element a comment is pinned to, captured in
 * the browser when the comment was made. The selector is the primary way back
 * to the element; tag, text and html let a reader (or the re-anchoring code)
 * check that the selector still points at the same thing after a rewrite.
 */
export interface HtmlElementAnchor {
  /**
   * The agent-written id this comment holds on to: the clicked element's own
   * id, or its nearest ancestor's. Absent when nothing near had an id, in
   * which case only the evidence below can find the element again.
   */
  id?: string;
  selector: string;
  tag: string;
  text: string;
  html: string;
  /** Text around a structural anchor whose content occurred more than once. */
  parentText?: string;
  /** A distinguishing ancestor for repeated targets, or null if ambiguous. */
  ancestorContext?: { depth: number; tag: string; text: string } | null;
  markupFingerprint?: string;
  matchCount?: number;
  /** Element box in CSS pixels, relative to the top-left of the page. */
  rect: HtmlRect;
  /** Viewport size when the comment was made; layout depends on it. */
  viewport: { width: number; height: number };
  /** Where inside the element the pin sits, as fractions of its box. */
  point: { x: number; y: number };
  /**
   * The words the reviewer selected, when the comment is about a span of
   * text rather than the whole element. The element above is the smallest
   * one holding the whole selection; the quote is looked for inside it (or
   * inside the element with `id`), never elsewhere on the page.
   */
  quote?: HtmlTextQuote;
}

/** A W3C-style text quote selector, whitespace collapsed. */
export interface HtmlTextQuote {
  exact: string;
  /** A little of the element's text just before the quote. */
  prefix: string;
  /** A little of the element's text just after the quote. */
  suffix: string;
  /** Where the quote started in the element's text; a last tie-breaker. */
  start: number;
  /** The selection was longer than Roughdraft keeps; `exact` is its opening. */
  truncated?: boolean;
  /**
   * The words appeared more than once in the element when quoted, so the
   * text on either side is what tells which occurrence was meant.
   */
  repeated?: boolean;
  /** The selected SVG words are kept on an element pin when they lack line boxes. */
  figurePin?: boolean;
}

export interface HtmlReviewReply {
  id: string;
  body: string;
  by: string;
  at: string;
}

export interface HtmlReviewThread {
  id: string;
  body: string;
  by: string;
  at: string;
  status: "open" | "resolved";
  resolvedAt?: string;
  resolvedBy?: string;
  resolution?: string;
  /** `null` for a page-level comment, such as the Done Reviewing note. */
  anchor: HtmlElementAnchor | null;
  replies: HtmlReviewReply[];
}

/**
 * One part of the artifact that carries an id, as the reviewer saw it when
 * they finished a round. `hash` fingerprints the part's own content (not its
 * id-carrying descendants), so comparing two snapshots says which parts the
 * agent changed, added or removed.
 */
export interface HtmlReviewPart {
  id: string;
  tag: string;
  label: string;
  excerpt?: string;
  hash: string;
  /** Id of the closest enclosing part, "" at the top level. */
  parent?: string;
}

interface HtmlReviewSubmission {
  html: string;
  threads: HtmlReviewThread[];
  status: "sent" | "saved" | "approved";
}

/** Written each time the reviewer finishes a round (I'm done / Approve). */
export interface HtmlReviewRound {
  round: number;
  at: string;
  /** Null when the page wasn't showing in Roughdraft at the time. */
  parts: HtmlReviewPart[] | null;
  /** Absent in older snapshots and when no frame was showing. */
  outsidePartsHash?: string;
  /**
   * Every thread as the round ended. Comparing against this, rather than
   * timestamps, tells which threads the agent answered or resolved even when
   * it edited the sidecar by hand.
   */
  threads: Array<{ id: string; status: "open" | "resolved"; replies: number }>;
}

export interface HtmlReviewFile {
  format: typeof HTML_REVIEW_FORMAT;
  version: typeof HTML_REVIEW_VERSION;
  artifact: string;
  /**
   * Highest thread (cN) and reply (rN) numbers ever issued. Kept apart from the
   * live threads so a deleted id is retired for good: an agent acting on an
   * id it was handed earlier can never hit an unrelated, newer thread.
   */
  lastIds: { thread: number; reply: number };
  threads: HtmlReviewThread[];
  /** The last finished round, so the next one can show what changed. */
  lastReview?: HtmlReviewRound;
  /** The copy the reviewer submitted, held until the agent opens the file. */
  submission?: HtmlReviewSubmission;
}

export interface HtmlReviewSummary {
  comments: number;
  replies: number;
  suggestions: number;
  unresolved: number;
}

export interface HtmlFeedbackItem {
  id: string;
  kind: "comment";
  status: "open" | "resolved";
  body: string;
  by: string;
  at: string;
  element: HtmlElementAnchor | null;
  replies: HtmlReviewReply[];
}

export class HtmlReviewFileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "HtmlReviewFileError";
  }
}

export function isHtmlArtifactPath(filePath: string): boolean {
  return /\.html?$/i.test(filePath);
}

export function htmlReviewPathFor(artifactPath: string): string {
  return `${artifactPath}${HTML_REVIEW_SUFFIX}`;
}

export function emptyHtmlReview(artifactPath: string): HtmlReviewFile {
  return {
    format: HTML_REVIEW_FORMAT,
    version: HTML_REVIEW_VERSION,
    artifact: path.basename(artifactPath),
    lastIds: { thread: 0, reply: 0 },
    threads: [],
  };
}

export function readHtmlReview(artifactPath: string): HtmlReviewFile {
  const reviewPath = htmlReviewPathFor(artifactPath);
  let raw: string;
  try {
    raw = fs.readFileSync(reviewPath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return emptyHtmlReview(artifactPath);
    }
    throw error;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new HtmlReviewFileError(
      `${reviewPath} is not valid JSON. Fix or remove it; Roughdraft will not overwrite it.`,
    );
  }
  return parseHtmlReview(parsed, artifactPath, reviewPath);
}

function writeHtmlReview(artifactPath: string, review: HtmlReviewFile): void {
  const reviewPath = htmlReviewPathFor(artifactPath);
  // Write-then-rename so a reader (or a crash) never sees a torn file.
  const tempPath = `${reviewPath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tempPath, `${JSON.stringify(review, null, 2)}\n`);
  fs.renameSync(tempPath, reviewPath);
}

/**
 * The only way the sidecar is changed. The Roughdraft server and an agent's
 * MCP process can both write it, so the whole read-modify-rename runs under
 * a lock file: each writer sees the other's last change and nothing is lost.
 */
export function updateHtmlReview<T>(
  artifactPath: string,
  update: (review: HtmlReviewFile) => { review: HtmlReviewFile; result: T },
): T {
  const reviewPath = htmlReviewPathFor(artifactPath);
  try {
    return withFileLock(reviewPath, `${reviewPath}.lock`, () => {
      const { review, result } = update(readHtmlReview(artifactPath));
      writeHtmlReview(artifactPath, review);
      return result;
    });
  } catch (error) {
    if (error instanceof FileBusyError) {
      throw new HtmlReviewFileError(error.message);
    }
    throw error;
  }
}

function parseHtmlReview(
  value: unknown,
  artifactPath: string,
  reviewPath: string,
): HtmlReviewFile {
  if (!isRecord(value) || value.format !== HTML_REVIEW_FORMAT) {
    throw new HtmlReviewFileError(
      `${reviewPath} is not a Roughdraft HTML review file (expected "format": "${HTML_REVIEW_FORMAT}").`,
    );
  }
  if (value.version !== HTML_REVIEW_VERSION) {
    throw new HtmlReviewFileError(
      `${reviewPath} uses review format version ${String(value.version)}; this Roughdraft reads version ${HTML_REVIEW_VERSION}.`,
    );
  }
  const threads = Array.isArray(value.threads) ? value.threads : [];
  const lastIds = isRecord(value.lastIds) ? value.lastIds : {};

  const parsedThreads = threads.map((thread, index) =>
    parseThread(thread, `${reviewPath} threads[${index}]`),
  );
  // Answering or deleting a comment goes by its id, so two can't share one.
  const ids = new Set<string>();
  for (const { id } of parsedThreads.flatMap((t) => [t, ...t.replies])) {
    if (ids.has(id)) {
      throw new HtmlReviewFileError(
        `${reviewPath}: the id "${id}" is used twice. Give each comment and reply its own id.`,
      );
    }
    ids.add(id);
  }

  const lastReview = parseRound(value.lastReview);
  const submission = value.submission;
  return {
    format: HTML_REVIEW_FORMAT,
    version: HTML_REVIEW_VERSION,
    artifact:
      typeof value.artifact === "string"
        ? value.artifact
        : path.basename(artifactPath),
    lastIds: {
      thread: countableNumber(lastIds.thread),
      reply: countableNumber(lastIds.reply),
    },
    threads: parsedThreads,
    ...(lastReview ? { lastReview } : {}),
    ...(lastReview &&
    isRecord(submission) &&
    typeof submission.html === "string" &&
    Array.isArray(submission.threads) &&
    (submission.status === "sent" ||
      submission.status === "saved" ||
      submission.status === "approved")
      ? {
          submission: {
            html: submission.html,
            status: submission.status,
            threads: submission.threads.map((thread, index) =>
              parseThread(thread, `${reviewPath} submission.threads[${index}]`),
            ),
          },
        }
      : {}),
  };
}

function snapshotFields(parts: unknown, outsidePartsHash: unknown) {
  if (!Array.isArray(parts)) return { parts: null };
  return {
    parts: normalizeParts(parts),
    outsidePartsHash:
      typeof outsidePartsHash === "string" &&
      /^[a-f0-9]{64}$/.test(outsidePartsHash)
        ? outsidePartsHash
        : undefined,
  };
}

function parseRound(value: unknown): HtmlReviewRound | null {
  if (!isRecord(value)) return null;
  const round = Math.floor(finiteNumber(value.round));
  if (round < 1 || typeof value.at !== "string") return null;
  return {
    round,
    at: value.at,
    ...snapshotFields(value.parts, value.outsidePartsHash),
    threads: (Array.isArray(value.threads) ? value.threads : []).flatMap(
      (item) =>
        isRecord(item) && typeof item.id === "string" && item.id
          ? [
              {
                id: item.id,
                status:
                  item.status === "resolved"
                    ? ("resolved" as const)
                    : ("open" as const),
                replies: Math.max(0, Math.floor(finiteNumber(item.replies))),
              },
            ]
          : [],
    ),
  };
}

/**
 * Parts arrive from the artifact frame, where artifact scripts run, so they
 * are untrusted: keep only well-formed entries and cap their size.
 */
export function normalizeParts(value: unknown): HtmlReviewPart[] {
  if (!Array.isArray(value)) return [];
  const parts: HtmlReviewPart[] = [];
  const seen = new Set<string>();
  for (const item of value.slice(0, MAX_PARTS)) {
    if (!isRecord(item)) continue;
    const { id, tag, label, excerpt, hash, parent } = item;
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
      label: truncate(typeof label === "string" ? label : "", MAX_LABEL_LENGTH),
      ...(typeof excerpt === "string"
        ? { excerpt: excerpt.slice(0, 500) }
        : {}),
      hash,
      ...(typeof parent === "string" && parent.length <= MAX_ID_LENGTH
        ? { parent }
        : {}),
    });
  }
  return parts;
}

/**
 * Marks the end of a review round. The next round compares the page and the
 * threads against this: which parts changed, which threads got an answer.
 */
export function recordHtmlReviewRound(
  review: HtmlReviewFile,
  input: {
    parts: unknown;
    outsidePartsHash?: unknown;
    at?: string;
    submission?: Pick<HtmlReviewSubmission, "html">;
  },
): { review: HtmlReviewFile; result: HtmlReviewRound } {
  const round: HtmlReviewRound = {
    round: (review.lastReview?.round ?? 0) + 1,
    at: input.at ?? new Date().toISOString(),
    ...snapshotFields(input.parts, input.outsidePartsHash),
    threads: review.threads.map((thread) => ({
      id: thread.id,
      status: thread.status,
      replies: thread.replies.length,
    })),
  };
  return {
    review: {
      ...review,
      lastReview: round,
      ...(input.submission
        ? {
            // Saved until an agent's command has actually received it.
            submission: {
              ...input.submission,
              status: "saved" as const,
              threads: review.threads,
            },
          }
        : {}),
    },
    result: round,
  };
}

/** An explicit agent open publishes the next round, even without edits or replies. */
export function reopenHtmlReview(artifactPath: string): void {
  if (!readHtmlReview(artifactPath).submission) return;
  updateHtmlReview(artifactPath, ({ submission, ...review }) => ({
    review,
    result: submission?.status,
  }));
}

/**
 * A review no agent has received yet, as long as the agent hasn't acted on it
 * since. Once the page or a thread has changed, the agent has read the
 * comments some other way.
 */
export function hasUndeliveredHtmlReview(artifactPath: string): boolean {
  const { submission, threads } = readHtmlReview(artifactPath);
  return (
    submission?.status === "saved" &&
    submission.html === fs.readFileSync(artifactPath, "utf8") &&
    JSON.stringify(submission.threads) === JSON.stringify(threads)
  );
}

/**
 * The review the reviewer submitted, until the agent opens the next round.
 * Its threads are the ones they sent: a thread the agent has resolved since
 * must not make the review read as an approval.
 */
export function pendingHtmlReview(artifactPath: string): HtmlReviewFile | null {
  const review = readHtmlReview(artifactPath);
  return review.submission
    ? { ...review, threads: review.submission.threads }
    : null;
}

/** Records that an agent's command was given the review from this round. */
export function markHtmlReviewReceived(
  artifactPath: string,
  round: number,
): void {
  const isWaiting = ({ submission, lastReview }: HtmlReviewFile) =>
    submission?.status === "saved" && lastReview?.round === round;
  if (!isWaiting(readHtmlReview(artifactPath))) return;
  updateHtmlReview(artifactPath, (review) => ({
    review:
      review.submission && isWaiting(review)
        ? {
            ...review,
            submission: {
              ...review.submission,
              status: review.submission.threads.some(
                (thread) => thread.status === "open",
              )
                ? "sent"
                : "approved",
            },
          }
        : review,
    result: undefined,
  }));
}

export function htmlReviewForReader({ submission, ...review }: HtmlReviewFile) {
  return submission
    ? {
        ...review,
        threads: submission.threads,
        submissionStatus: submission.status,
      }
    : review;
}

function parseThread(value: unknown, where: string): HtmlReviewThread {
  if (!isRecord(value)) {
    throw new HtmlReviewFileError(`${where} must be an object.`);
  }
  const id = requireText(value.id, `${where}.id`);
  const thread: HtmlReviewThread = {
    id,
    body: requireText(value.body, `${where}.body`),
    by: typeof value.by === "string" ? value.by : "unknown",
    at: typeof value.at === "string" ? value.at : "",
    status: value.status === "resolved" ? "resolved" : "open",
    anchor:
      value.anchor === null || value.anchor === undefined
        ? null
        : normalizeAnchor(value.anchor, `${where}.anchor`),
    replies: (Array.isArray(value.replies) ? value.replies : []).map(
      (reply, index) => {
        const replyWhere = `${where}.replies[${index}]`;
        if (!isRecord(reply)) {
          throw new HtmlReviewFileError(`${replyWhere} must be an object.`);
        }
        return {
          id: requireText(reply.id, `${replyWhere}.id`),
          body: requireText(reply.body, `${replyWhere}.body`),
          by: typeof reply.by === "string" ? reply.by : "unknown",
          at: typeof reply.at === "string" ? reply.at : "",
        };
      },
    ),
  };
  if (typeof value.resolvedAt === "string")
    thread.resolvedAt = value.resolvedAt;
  if (typeof value.resolvedBy === "string")
    thread.resolvedBy = value.resolvedBy;
  if (typeof value.resolution === "string")
    thread.resolution = value.resolution;
  return thread;
}

/**
 * Validates an anchor that arrived from the browser or from disk. Anchor data
 * is produced inside the artifact frame, where artifact scripts run, so it is
 * untrusted: clamp sizes and require the shapes we rely on.
 */
function normalizeAnchor(value: unknown, where = "anchor"): HtmlElementAnchor {
  if (!isRecord(value)) {
    throw new HtmlReviewFileError(`${where} must be an object.`);
  }
  const selector = requireText(value.selector, `${where}.selector`);
  if (selector.length > MAX_SELECTOR_LENGTH) {
    throw new HtmlReviewFileError(`${where}.selector is too long.`);
  }
  const tag = requireText(value.tag, `${where}.tag`).toLowerCase();
  if (!/^[a-z][a-z0-9-]{0,63}$/.test(tag)) {
    throw new HtmlReviewFileError(`${where}.tag is not an element name.`);
  }
  const rect = isRecord(value.rect) ? value.rect : {};
  const viewport = isRecord(value.viewport) ? value.viewport : {};
  const point = isRecord(value.point) ? value.point : {};
  const ancestorContext = normalizeAncestorContext(value.ancestorContext);
  const quote = normalizeQuote(value.quote);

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
    text: truncate(
      typeof value.text === "string" ? value.text : "",
      MAX_TEXT_LENGTH,
    ),
    html: truncate(
      typeof value.html === "string" ? value.html : "",
      MAX_HTML_LENGTH,
    ),
    ...(typeof value.parentText === "string"
      ? { parentText: truncate(value.parentText, MAX_TEXT_LENGTH) }
      : {}),
    ...(ancestorContext !== undefined ? { ancestorContext } : {}),
    ...(typeof value.markupFingerprint === "string"
      ? { markupFingerprint: truncate(value.markupFingerprint, 64) }
      : {}),
    ...(typeof value.matchCount === "number" &&
    Number.isSafeInteger(value.matchCount) &&
    value.matchCount > 0
      ? { matchCount: value.matchCount }
      : {}),
    rect: {
      x: finiteNumber(rect.x),
      y: finiteNumber(rect.y),
      width: Math.max(0, finiteNumber(rect.width)),
      height: Math.max(0, finiteNumber(rect.height)),
    },
    viewport: {
      width: Math.max(0, finiteNumber(viewport.width)),
      height: Math.max(0, finiteNumber(viewport.height)),
    },
    point: {
      x: clamp01(finiteNumber(point.x, 0.5)),
      y: clamp01(finiteNumber(point.y, 0.5)),
    },
    ...(quote ? { quote } : {}),
  };
}

/**
 * A malformed quote is dropped, not fatal: the comment is still a comment on
 * the element. Lengths are clamped with a plain slice, never an ellipsis,
 * because the saved words have to match the page's words again later.
 */
function normalizeQuote(value: unknown): HtmlTextQuote | null {
  if (!isRecord(value) || typeof value.exact !== "string") return null;
  const collapsed = value.exact.replace(/\s+/g, " ").trim();
  if (!collapsed) return null;
  const exact = collapsed.slice(0, MAX_QUOTE_LENGTH).trimEnd();
  const context = (text: unknown) =>
    typeof text === "string"
      ? text.replace(/\s+/g, " ").slice(0, MAX_QUOTE_CONTEXT_LENGTH)
      : "";
  return {
    exact,
    prefix: context(value.prefix),
    suffix: context(value.suffix),
    start:
      typeof value.start === "number" &&
      Number.isSafeInteger(value.start) &&
      value.start >= 0
        ? value.start
        : 0,
    ...(value.truncated === true || exact.length < collapsed.length
      ? { truncated: true }
      : {}),
    ...(value.repeated === true ? { repeated: true } : {}),
    ...(value.figurePin === true ? { figurePin: true } : {}),
  };
}

function normalizeAncestorContext(
  value: unknown,
): HtmlElementAnchor["ancestorContext"] {
  if (value === undefined) return undefined;
  if (!isRecord(value)) return null;
  const { depth, tag, text } = value;
  if (
    typeof depth !== "number" ||
    !Number.isSafeInteger(depth) ||
    depth < 1 ||
    typeof tag !== "string" ||
    !/^[a-z][a-z0-9-]{0,63}$/.test(tag) ||
    typeof text !== "string"
  ) {
    return null;
  }
  return { depth, tag, text: truncate(text, MAX_TEXT_LENGTH) };
}

function normalizeCommentBody(value: unknown): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new HtmlReviewFileError("Comment body is required.");
  }
  const body = value.trim();
  if (body.length > MAX_BODY_LENGTH) {
    throw new HtmlReviewFileError(
      `Comment body must be ${MAX_BODY_LENGTH} characters or fewer.`,
    );
  }
  return body;
}

function normalizeAuthor(value: unknown, fallback: string): string {
  return typeof value === "string" && value.trim()
    ? truncate(value.trim(), MAX_AUTHOR_LENGTH)
    : fallback;
}

/**
 * Next number for a cN/rN id: above every id ever issued (`lastIssued`) and
 * above any id an agent wrote into the file by hand. Past the largest number
 * JavaScript counts exactly, adding one can change nothing, so numbers that
 * big are skipped over and the count goes on from the rest.
 */
function nextIdNumber(
  ids: string[],
  prefix: "c" | "r",
  lastIssued: number,
): number {
  const pattern = new RegExp(`^${prefix}(\\d+)$`);
  const highest = ids.reduce(
    (max, id) => Math.max(max, countableNumber(Number(id.match(pattern)?.[1]))),
    countableNumber(lastIssued),
  );
  let next = highest + 1;
  if (!Number.isSafeInteger(next)) next = 1;
  while (ids.includes(`${prefix}${next}`)) next += 1;
  return next;
}

export function addHtmlReviewThread(
  review: HtmlReviewFile,
  input: { body: unknown; anchor: unknown; by?: unknown; at?: string },
): { review: HtmlReviewFile; result: HtmlReviewThread } {
  const number = nextIdNumber(
    review.threads.map((thread) => thread.id),
    "c",
    review.lastIds.thread,
  );
  const thread: HtmlReviewThread = {
    id: `c${number}`,
    body: normalizeCommentBody(input.body),
    by: normalizeAuthor(input.by, "user"),
    at: input.at ?? new Date().toISOString(),
    status: "open",
    anchor:
      input.anchor === null || input.anchor === undefined
        ? null
        : normalizeAnchor(input.anchor),
    replies: [],
  };
  return {
    review: {
      ...review,
      lastIds: { ...review.lastIds, thread: number },
      threads: [...review.threads, thread],
    },
    result: thread,
  };
}

function findThreadIndex(review: HtmlReviewFile, targetId: string): number {
  const index = review.threads.findIndex(
    (thread) =>
      thread.id === targetId ||
      thread.replies.some((reply) => reply.id === targetId),
  );
  if (index === -1) {
    throw new HtmlReviewFileError(`No comment with id "${targetId}".`);
  }
  return index;
}

function replaceThread(
  review: HtmlReviewFile,
  index: number,
  thread: HtmlReviewThread,
): HtmlReviewFile {
  const threads = review.threads.slice();
  threads[index] = thread;
  return { ...review, threads };
}

/** Keep the pin and any replies that arrived while the reviewer typed. */
export function editHtmlReviewThread(
  review: HtmlReviewFile,
  input: { id: string; body: unknown; previousBody: unknown },
): { review: HtmlReviewFile; result: HtmlReviewThread } {
  const index = review.threads.findIndex((item) => item.id === input.id);
  const current = review.threads[index];
  if (!current || current.by !== "user" || current.status !== "open") {
    throw new HtmlReviewFileError(
      "This comment is no longer available to edit.",
    );
  }
  if (current.body !== input.previousBody) {
    throw new HtmlReviewFileError(
      "This comment changed while you were editing. Copy your changes and reopen it.",
    );
  }
  const thread = { ...current, body: normalizeCommentBody(input.body) };
  return { review: replaceThread(review, index, thread), result: thread };
}

export function addHtmlReviewReply(
  review: HtmlReviewFile,
  input: { parentId: string; body: unknown; by?: unknown; at?: string },
): { review: HtmlReviewFile; result: HtmlReviewReply } {
  const index = findThreadIndex(review, input.parentId);
  const thread = review.threads[index] as HtmlReviewThread;
  const number = nextIdNumber(
    review.threads.flatMap((item) => item.replies.map((reply) => reply.id)),
    "r",
    review.lastIds.reply,
  );
  const reply: HtmlReviewReply = {
    id: `r${number}`,
    body: normalizeCommentBody(input.body),
    by: normalizeAuthor(input.by, "user"),
    at: input.at ?? new Date().toISOString(),
  };
  return {
    review: replaceThread(
      { ...review, lastIds: { ...review.lastIds, reply: number } },
      index,
      { ...thread, replies: [...thread.replies, reply] },
    ),
    result: reply,
  };
}

export function setHtmlReviewThreadStatus(
  review: HtmlReviewFile,
  input: {
    targetId: string;
    resolved: boolean;
    by?: unknown;
    summary?: unknown;
    at?: string;
  },
): { review: HtmlReviewFile; result: HtmlReviewThread } {
  const index = findThreadIndex(review, input.targetId);
  const current = review.threads[index] as HtmlReviewThread;
  const {
    resolvedAt: _resolvedAt,
    resolvedBy: _resolvedBy,
    resolution: _resolution,
    ...rest
  } = current;
  const thread: HtmlReviewThread = input.resolved
    ? {
        ...rest,
        status: "resolved",
        resolvedAt: input.at ?? new Date().toISOString(),
        resolvedBy: normalizeAuthor(input.by, "user"),
        ...(typeof input.summary === "string" && input.summary.trim()
          ? { resolution: truncate(input.summary.trim(), MAX_BODY_LENGTH) }
          : {}),
      }
    : { ...rest, status: "open" };
  return { review: replaceThread(review, index, thread), result: thread };
}

export function deleteHtmlReviewThread(
  review: HtmlReviewFile,
  threadId: string,
): { review: HtmlReviewFile; result: { id: string } } {
  if (!review.threads.some((thread) => thread.id === threadId)) {
    throw new HtmlReviewFileError(`No comment thread with id "${threadId}".`);
  }
  return {
    review: {
      ...review,
      threads: review.threads.filter((thread) => thread.id !== threadId),
    },
    result: { id: threadId },
  };
}

export function htmlReviewSummary(review: HtmlReviewFile): HtmlReviewSummary {
  return {
    comments: review.threads.length,
    replies: review.threads.reduce(
      (total, thread) => total + thread.replies.length,
      0,
    ),
    suggestions: 0,
    unresolved: review.threads.filter((thread) => thread.status === "open")
      .length,
  };
}

/** The review as an agent should read it: threads in creation order. */
export function htmlReviewFeedback(
  review: HtmlReviewFile,
  options: { includeResolved?: boolean } = {},
): HtmlFeedbackItem[] {
  return review.threads
    .filter((thread) => options.includeResolved || thread.status === "open")
    .map((thread) => ({
      id: thread.id,
      kind: "comment",
      status: thread.status,
      body: thread.body,
      by: thread.by,
      at: thread.at,
      element: thread.anchor,
      replies: thread.replies,
    }));
}

/** Plain-text rendering of open feedback for terminal output. */
export function formatHtmlFeedbackForTerminal(
  items: HtmlFeedbackItem[],
): string[] {
  const lines: string[] = [];
  for (const item of items) {
    const element = item.element;
    const label = element
      ? `<${element.tag}>${element.text ? ` "${truncate(element.text, 80)}"` : ""}`
      : "whole page";
    if (element?.quote) {
      // The words the reviewer selected are what the comment is about, so
      // they lead; the element they were in follows.
      const ellipsis = element.quote.truncated ? "…" : "";
      lines.push(`${item.id}  "${element.quote.exact}${ellipsis}"`);
      lines.push(`    in: ${label}`);
    } else {
      lines.push(`${item.id}  ${label}`);
    }
    if (element?.id) lines.push(`    id: ${element.id}`);
    if (element) lines.push(`    selector: ${element.selector}`);
    if (element && !element.id) {
      // Without an id the pin can only be found again by matching markup,
      // which a rewrite of this element will break.
      lines.push(
        "    no id here or around it: give it (or its section) an id next time",
      );
    }
    // Responsive artifacts look different at each width, so say which layout
    // the reviewer was looking at.
    if (element && element.viewport.width > 0) {
      lines.push(`    seen at: ${Math.round(element.viewport.width)}px wide`);
    }
    lines.push(`    ${item.by}: ${item.body}`);
    for (const reply of item.replies) {
      lines.push(`    ${reply.by}: ${reply.body}`);
    }
  }
  return lines.map(escapeTerminalControls);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function requireText(value: unknown, where: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new HtmlReviewFileError(`${where} must be a non-empty string.`);
  }
  return value;
}

function finiteNumber(value: unknown, fallback = 0): number {
  return typeof value === "number" && Number.isFinite(value)
    ? Math.round(value * 100) / 100
    : fallback;
}

/** A count Roughdraft can add one to and get a new number, or 0. */
function countableNumber(value: unknown): number {
  return Number.isSafeInteger(value) ? Math.max(0, value as number) : 0;
}

function clamp01(value: number): number {
  return Math.min(1, Math.max(0, value));
}

function truncate(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}
