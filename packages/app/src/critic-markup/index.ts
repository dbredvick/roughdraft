import { generateJSON, getSchema, type JSONContent } from "@tiptap/core";
import {
  DOMSerializer,
  Fragment,
  Mark,
  type Node as EditorNode,
} from "@tiptap/pm/model";
import {
  Marked,
  type RendererThis,
  type Token,
  type TokenizerAndRendererExtension,
  type TokenizerThis,
  type Tokens,
} from "marked";
import type TurndownService from "turndown";
import {
  parseDocument,
  parse as parseYaml,
  stringify as stringifyYaml,
} from "yaml";
import {
  type CodeQuote,
  createCodeQuote,
  findCodeQuote,
} from "../../../rfm/src/index";
import {
  createEditorExtensions,
  type CriticChangeAttrs,
  type CriticChangeKind,
  readExtraMetadata,
} from "../editor-extensions";
import {
  codeBlockText,
  createMarkedRenderer,
  escapeHtml,
  createTurndownService,
  endsInIndentedCode,
  editorInlineExtension,
  literalTextPattern,
  normalizeBlockSpacing,
  appendYamlEndmatter,
  prependYamlFrontmatter,
  protectSourceTags,
  richTextBlockExtension,
  splitYamlDocumentMetadata,
  type MarkdownOptions,
  type YamlDocumentMetadataSplit,
} from "../markdown";
import { convertMarkdownEscapes, markdownEscapes } from "../markdown-escapes";
import { nestedMarkdownSourceRange } from "../markdown-source";
import { createNextChangeId } from "../suggestion-parts";
import { nextId } from "../../../rfm/src/ids";
import {
  readCommentText,
  unindentCommentLines,
  writeCommentText,
} from "../../../rfm/src/comment-text";

export interface CriticComment {
  id: string;
  content: string;
  createdAt: string;
  authorType?: "user" | "ai";
  authorId?: string | null;
  parentCommentId?: string | null;
  scope?: "document";
  /** Details beyond id, author, time and parent, such as `status`. */
  extraMetadata?: Record<string, string> | null;
}

export interface CriticCommentThread {
  comment: CriticComment;
  replies: CriticCommentThread[];
}

export type { CriticChangeAttrs, CriticChangeKind };

type ExtraMetadata = Record<string, string> | null | undefined;

export function isResolved(metadata: ExtraMetadata): boolean {
  return metadata?.status === "resolved";
}

/** The one-line summary left by whoever resolved the item. */
export function getResolution(metadata: ExtraMetadata): string | null {
  return (isResolved(metadata) && metadata?.resolved?.trim()) || null;
}

/** An open item has no status at all, so reopening leaves no trace of one. */
export function withResolved(
  metadata: ExtraMetadata,
  resolved: boolean,
): Record<string, string> | null {
  const { status: _status, resolved: _resolved, ...rest } = metadata ?? {};
  if (resolved) return { ...rest, status: "resolved" };
  return Object.keys(rest).length > 0 ? rest : null;
}

interface CriticCommentToken {
  type: "criticCommentAnchor";
  raw: string;
  commentIds: string[];
  tokens: Token[];
}

interface CriticStandaloneCommentToken {
  type: "criticStandaloneComment";
  raw: string;
  commentIds: string[];
}

/** The part of a code block that `commentIds` are about. */
interface CodeCommentAnchor {
  start: number;
  end: number;
  commentIds: string[];
}

interface CommentedCodeToken extends Tokens.Code {
  commentAnchors?: CodeCommentAnchor[];
}

interface CriticCodeCommentsToken {
  type: "criticCodeComments";
  raw: string;
  /** Comments whose code has changed too much to find. */
  unplacedCommentIds: string[];
}

interface CriticChangeToken {
  type: "criticChange";
  raw: string;
  change: CriticChangeAttrs;
  commentIds: string[];
  tokens?: Token[];
  oldTokens?: Token[];
  newTokens?: Token[];
}

const extensions = createEditorExtensions("");
const criticCommentAnchorPattern = /^\{==([\s\S]+?)==\}/;
export const criticCommentText = /\{>>([\s\S]*?)<<\}/;
export const attributeMetadataBlock =
  /\{(?:\s*[A-Za-z][A-Za-z0-9_-]*="(?:\\[\s\S]|[^"\\])*")+\s*\}/;
const criticCommentBlockPattern = new RegExp(
  String.raw`^${criticCommentText.source}(?:(\{@([\s\S]+?)@\})|(${attributeMetadataBlock.source})|(\{#[A-Za-z][A-Za-z0-9_-]*\}))?`,
);
const criticAdditionPattern = /^\{\+\+([\s\S]+?)\+\+\}/;
const criticDeletionPattern = /^\{--([\s\S]+?)--\}/;
const criticSubstitutionPattern = /^\{~~([\s\S]+?)~>([\s\S]+?)~~\}/;
const attributeMetadataBlockPattern = new RegExp(
  `^${attributeMetadataBlock.source}`,
);
const metadataAttributePattern =
  /([A-Za-z][A-Za-z0-9_-]*)="((?:\\[\s\S]|[^"\\])*)"/g;
const metadataReferencePattern = /^\{#([A-Za-z][A-Za-z0-9_-]*)\}$/;
const highlightReferencesPattern = /^(?:\{#[A-Za-z][A-Za-z0-9_-]*\})+/;
const unanchoredCommentSentinel = "\u2060";

interface ParsedEndmatter {
  comments: Map<string, Record<string, unknown>>;
  suggestions: Map<string, Record<string, unknown>>;
  data?: Record<string, unknown>;
}

const interpretedMetadataKeys = new Set(["id", "by", "at", "re"]);

function commentPartialFromFields(
  fields: ReadonlyMap<string, string>,
): Partial<Omit<CriticComment, "content">> {
  const author = fields.get("by") ?? "user";
  const extraFields = [...fields].filter(
    ([key]) => !interpretedMetadataKeys.has(key),
  );

  return {
    id: fields.get("id") || undefined,
    createdAt: fields.get("at") ?? new Date().toISOString(),
    authorType: author.toUpperCase() === "AI" ? "ai" : "user",
    authorId: author.toUpperCase() === "AI" ? null : author,
    parentCommentId: fields.get("re") ?? null,
    extraMetadata:
      extraFields.length > 0 ? Object.fromEntries(extraFields) : null,
  };
}

function parseLegacyMetadata(
  metadataText?: string,
): Partial<Omit<CriticComment, "content">> {
  const fields = new Map<string, string>();

  for (const part of metadataText?.split(";") ?? []) {
    const [rawKey, ...valueParts] = part.split(":");
    const key = rawKey?.trim();
    const value = valueParts.join(":").trim();

    if (!key || !value) continue;
    fields.set(key, value);
  }

  return commentPartialFromFields(fields);
}

function unescapeMetadataAttributeValue(value: string): string {
  return value.replaceAll(/\\([\s\S])/g, "$1");
}

function escapeMetadataAttributeValue(value: string): string {
  return value.replaceAll("\\", "\\\\").replaceAll('"', '\\"');
}

function parseAttributeMetadata(
  metadataText?: string,
): Partial<Omit<CriticComment, "content">> {
  if (!metadataText?.startsWith("{") || !metadataText.endsWith("}")) {
    return {};
  }

  const fields = new Map<string, string>();
  const content = metadataText.slice(1, -1);

  for (const match of content.matchAll(metadataAttributePattern)) {
    fields.set(match[1], unescapeMetadataAttributeValue(match[2]));
  }

  return commentPartialFromFields(fields);
}

function commentPartialFromEndmatterEntry(
  id: string,
  entry: Record<string, unknown> = {},
  options?: { includeParent?: boolean },
): Partial<Omit<CriticComment, "content">> {
  const fields = new Map(
    Object.entries(entry).filter(
      (field): field is [string, string] =>
        typeof field[1] === "string" && field[0] !== "body",
    ),
  );
  if (typeof entry.occurrence === "number") {
    fields.set("occurrence", String(entry.occurrence));
  }
  fields.set("id", id);
  if (options?.includeParent === false) fields.delete("re");

  return commentPartialFromFields(fields);
}

function parseMetadata(
  legacyMetadataText?: string,
  attributeMetadataText?: string,
  referenceMetadataText?: string,
  endmatter?: ParsedEndmatter,
  kind: "comment" | "suggestion" = "comment",
): Partial<Omit<CriticComment, "content">> {
  const reference = referenceMetadataText?.match(metadataReferencePattern);
  if (reference) {
    const id = reference[1] ?? "";
    const entry =
      kind === "comment"
        ? endmatter?.comments.get(id)
        : endmatter?.suggestions.get(id);
    return commentPartialFromEndmatterEntry(id, entry, {
      includeParent: false,
    });
  }

  if (attributeMetadataText) {
    return parseAttributeMetadata(attributeMetadataText);
  }

  return parseLegacyMetadata(legacyMetadataText);
}

function serializeMetadata(comment: CriticComment): string {
  const fields = [
    ["id", comment.id],
    ["by", comment.authorType === "ai" ? "AI" : comment.authorId || "user"],
    ["at", comment.createdAt || new Date().toISOString()],
  ];

  if (comment.parentCommentId) {
    fields.push(["re", comment.parentCommentId]);
  }

  fields.push(...Object.entries(comment.extraMetadata ?? {}));

  return `{${fields
    .map(([key, value]) => `${key}="${escapeMetadataAttributeValue(value)}"`)
    .join(" ")}}`;
}

function serializeChangeMetadata(change: CriticChangeAttrs): string {
  return serializeMetadata({
    id: change.changeId,
    content: "",
    createdAt: change.createdAt,
    authorType: change.authorType,
    authorId: change.authorId,
    extraMetadata: change.extraMetadata,
  });
}

const withoutYamlMarker = (endmatter: string) =>
  endmatter.replace(/^---[ \t]*(?:\r\n|\n)/, "");

export function parseReviewEndmatter(
  endmatter?: string | null,
): ParsedEndmatter {
  if (!endmatter) {
    return { comments: new Map(), suggestions: new Map() };
  }

  const yamlText = withoutYamlMarker(endmatter);
  let parsed: unknown;
  try {
    parsed = parseYaml(yamlText);
  } catch {
    return { comments: new Map(), suggestions: new Map() };
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { comments: new Map(), suggestions: new Map() };
  }

  const record = parsed as Record<string, unknown>;
  return {
    comments: parseEndmatterMap(record.comments),
    suggestions: parseEndmatterMap(record.suggestions),
    data: record,
  };
}

function parseEndmatterMap(
  value: unknown,
): Map<string, Record<string, unknown>> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return new Map();
  }

  return new Map(
    Object.entries(value as Record<string, unknown>).filter(
      (entry): entry is [string, Record<string, unknown>] =>
        Boolean(entry[1]) &&
        typeof entry[1] === "object" &&
        !Array.isArray(entry[1]),
    ),
  );
}

function addEndmatterFeedback(
  comments: Map<string, CriticComment>,
  endmatter: ParsedEndmatter,
) {
  for (const [id, entry] of endmatter.comments) {
    if (typeof entry.body !== "string") {
      continue;
    }
    if (comments.has(id)) {
      continue;
    }

    comments.set(
      id,
      createCommentWithContext({
        ...commentPartialFromEndmatterEntry(id, entry),
        content: entry.body,
        parentCommentId: typeof entry.re === "string" ? entry.re : null,
        scope: typeof entry.re === "string" ? undefined : "document",
      }),
    );
  }
}

function withoutCodeQuote(metadata: ExtraMetadata): Record<string, string> {
  const { quote: _quote, occurrence: _occurrence, ...rest } = metadata ?? {};
  return rest;
}

function areEndmatterEntriesEqual(
  left: Record<string, unknown>,
  right: Record<string, unknown>,
): boolean {
  const keys = new Set([...Object.keys(left), ...Object.keys(right)]);

  for (const key of keys) {
    if (left[key] !== right[key]) return false;
  }

  return true;
}

function areEndmatterMapsEqual(
  left: Map<string, Record<string, unknown>>,
  right: Map<string, Record<string, unknown>>,
): boolean {
  if (left.size !== right.size) return false;

  for (const [id, leftEntry] of left) {
    const rightEntry = right.get(id);
    if (!rightEntry || !areEndmatterEntriesEqual(leftEntry, rightEntry)) {
      return false;
    }
  }

  return true;
}

/**
 * Keeps whatever the YAML already says, including values the editor can't
 * represent, except for what the reviewer can change in the app: the status,
 * and the code a comment is on.
 */
function mergeEndmatterEntry(
  extraMetadata: ExtraMetadata,
  existing: Record<string, unknown>,
): Record<string, unknown> {
  const {
    quote: _quote,
    occurrence: _occurrence,
    ...merged
  }: Record<string, unknown> = existing;
  for (const [key, value] of Object.entries(extraMetadata ?? {})) {
    merged[key] ??= value;
  }
  if ((merged.status === "resolved") === isResolved(extraMetadata)) {
    return merged;
  }

  delete merged.status;
  delete merged.resolved;
  if (isResolved(extraMetadata)) {
    merged.status = "resolved";
    const resolution = getResolution(extraMetadata);
    if (resolution) merged.resolved = resolution;
  }
  return merged;
}

function endmatterEntryForComment(
  comment: CriticComment,
  existing: Record<string, unknown> = {},
): Record<string, unknown> {
  const by = comment.authorType === "ai" ? "AI" : comment.authorId || "user";
  const next: Record<string, unknown> = {
    ...mergeEndmatterEntry(comment.extraMetadata, existing),
    by,
    at: comment.createdAt,
  };

  if (comment.scope === "document") {
    next.body = comment.content;
    delete next.re;
  } else if (comment.parentCommentId) {
    next.body = comment.content;
    next.re = comment.parentCommentId;
  } else {
    delete next.body;
    delete next.re;
  }

  return next;
}

function endmatterEntryForChange(
  change: CriticChangeAttrs,
  existing: Record<string, unknown> = {},
): Record<string, unknown> {
  const by = change.authorType === "ai" ? "AI" : change.authorId || "user";

  return {
    ...mergeEndmatterEntry(change.extraMetadata, existing),
    by,
    at: change.createdAt,
  };
}

export function serializeReviewEndmatter(
  existingEndmatter: string | null,
  editorComments: Map<string, CriticComment>,
  doc: JSONContent,
): string | null {
  if (!existingEndmatter) return null;

  const { comments } = placeCommentsBelowCode(doc, editorComments);
  const parsed = parseReviewEndmatter(existingEndmatter);
  const commentEntries = new Map<string, Record<string, unknown>>();
  const suggestionEntries = new Map<string, Record<string, unknown>>();

  for (const comment of comments.values()) {
    commentEntries.set(
      comment.id,
      endmatterEntryForComment(comment, parsed.comments.get(comment.id)),
    );
  }

  // Markup in code isn't feedback, but it still needs its details.
  const otherEntries = [...parsed.comments].filter(
    ([id]) => !commentEntries.has(id),
  );
  if (otherEntries.length > 0) {
    const text = JSON.stringify(doc.content);
    for (const [id, entry] of otherEntries) {
      if (text.includes(`{#${id}}`)) commentEntries.set(id, entry);
    }
  }

  for (const change of collectCriticChangesFromDoc(doc).values()) {
    suggestionEntries.set(
      change.changeId,
      endmatterEntryForChange(change, parsed.suggestions.get(change.changeId)),
    );
  }

  if (
    areEndmatterMapsEqual(parsed.comments, commentEntries) &&
    areEndmatterMapsEqual(parsed.suggestions, suggestionEntries)
  ) {
    return existingEndmatter;
  }

  const data = { ...parsed.data };
  for (const [section, entries] of [
    ["comments", commentEntries],
    ["suggestions", suggestionEntries],
  ] as const) {
    // In the order they had, with new ones at the end.
    const existing = parsed[section];
    const kept = [...existing.keys()].filter((id) => entries.has(id));
    const ids = new Set([...kept, ...entries.keys()]);
    data[section] = Object.fromEntries(
      [...ids].map((id) => {
        const [current, entry] = [existing.get(id), entries.get(id) ?? {}];
        const isSame = current && areEndmatterEntriesEqual(current, entry);
        return [id, isSame ? current : entry];
      }),
    );
    if (ids.size === 0) delete data[section];
  }
  if (Object.keys(data).length === 0) return null;

  const yaml =
    updateYaml(withoutYamlMarker(existingEndmatter), parsed, data) ??
    stringifyYaml(data);
  return `---\n${yaml}`;
}

/**
 * Changes only the entries that differ, so that the others keep their quotes
 * and comments. Returns null if that doesn't give `data`: other YAML can refer
 * to an entry with an alias, and would lose its value or get another one.
 */
function updateYaml(
  yaml: string,
  before: ParsedEndmatter,
  data: Record<string, unknown>,
): string | null {
  const document = parseDocument(yaml);
  try {
    for (const section of ["comments", "suggestions"] as const) {
      if (!data[section]) {
        document.delete(section);
        continue;
      }
      const entries = parseEndmatterMap(data[section]);
      for (const id of before[section].keys()) {
        if (!entries.has(id)) document.deleteIn([section, id]);
      }
      for (const [id, entry] of entries) {
        if (entry !== before[section].get(id)) {
          document.setIn([section, id], document.createNode(entry));
        }
      }
    }
    const updated = document.toString();
    const isAsExpected =
      JSON.stringify(parseYaml(updated)) === JSON.stringify(data);
    return isAsExpected ? updated : null;
  } catch {
    return null;
  }
}

export function createNextCommentId(
  existingComments: Iterable<Pick<CriticComment, "id">>,
): string {
  return nextId(
    "c",
    [...existingComments].map(({ id }) => id),
  );
}

function createCommentWithContext(
  partial?: Partial<CriticComment>,
  existingComments: Iterable<Pick<CriticComment, "id">> = [],
): CriticComment {
  const authorType = partial?.authorType ?? "user";

  return {
    id: partial?.id ?? createNextCommentId(existingComments),
    content: partial?.content ?? "",
    createdAt: partial?.createdAt ?? new Date().toISOString(),
    authorType,
    authorId: partial?.authorId ?? (authorType === "ai" ? null : "user"),
    parentCommentId: partial?.parentCommentId ?? null,
    scope: partial?.scope,
    extraMetadata: partial?.extraMetadata,
  };
}

function createChangeWithContext(
  kind: CriticChangeKind,
  partial?: Partial<CriticChangeAttrs>,
  usedIds: Iterable<string> = [],
): CriticChangeAttrs {
  const authorType = partial?.authorType ?? "user";

  return {
    kind,
    changeId: partial?.changeId ?? createNextChangeId(usedIds),
    createdAt: partial?.createdAt ?? new Date().toISOString(),
    authorType,
    authorId: partial?.authorId ?? (authorType === "ai" ? null : "user"),
    extraMetadata: partial?.extraMetadata,
  };
}

function parseChangeMetadata(
  metadataText?: string,
  endmatter?: ParsedEndmatter,
): Partial<CriticChangeAttrs> {
  const id = metadataText?.match(metadataReferencePattern)?.[1];
  const parsed = id
    ? commentPartialFromEndmatterEntry(id, endmatter?.suggestions.get(id))
    : parseAttributeMetadata(metadataText);

  return {
    changeId: parsed.id,
    createdAt: parsed.createdAt,
    authorType: parsed.authorType,
    authorId: parsed.authorId,
    extraMetadata: parsed.extraMetadata,
  };
}

function buildCommentThreadsFromOrderedComments(
  orderedComments: CriticComment[],
): CriticCommentThread[] {
  const validCommentIds = new Set(orderedComments.map((comment) => comment.id));
  const repliesByParentId = new Map<string, CriticComment[]>();
  const rootComments: CriticComment[] = [];

  for (const comment of orderedComments) {
    const parentCommentId = comment.parentCommentId;

    if (
      !parentCommentId ||
      parentCommentId === comment.id ||
      !validCommentIds.has(parentCommentId)
    ) {
      rootComments.push(comment);
      continue;
    }

    const replies = repliesByParentId.get(parentCommentId) ?? [];
    replies.push(comment);
    repliesByParentId.set(parentCommentId, replies);
  }

  // Ids come from the file, so replies can lead back to where they started.
  const placed = new Set<CriticComment>();
  const answeredIds = new Set<string>();
  const buildNode = (comment: CriticComment): CriticCommentThread => {
    placed.add(comment);
    const replies = answeredIds.has(comment.id)
      ? []
      : (repliesByParentId.get(comment.id) ?? []);
    answeredIds.add(comment.id);
    return {
      comment,
      replies: replies.flatMap((reply) =>
        placed.has(reply) ? [] : buildNode(reply),
      ),
    };
  };

  const threads = rootComments.map(buildNode);
  // Comments that only reply to each other have no first one to start from.
  for (const comment of orderedComments) {
    if (!placed.has(comment)) threads.push(buildNode(comment));
  }
  return threads;
}

export function buildCommentThreads(
  comments: Iterable<CriticComment>,
): CriticCommentThread[] {
  return buildCommentThreadsFromOrderedComments([...comments]);
}

export function flattenCommentThreads(
  threads: Iterable<CriticCommentThread>,
): CriticComment[] {
  const orderedComments: CriticComment[] = [];

  const visit = (thread: CriticCommentThread) => {
    orderedComments.push(thread.comment);
    for (const reply of thread.replies) {
      visit(reply);
    }
  };

  for (const thread of threads) {
    visit(thread);
  }

  return orderedComments;
}

function getOrderedAnchorComments(
  commentIds: string[],
  comments: ReadonlyMap<string, CriticComment>,
): CriticComment[] {
  const visibleComments = commentIds
    .map((commentId) => comments.get(commentId))
    .filter((comment): comment is CriticComment => Boolean(comment));

  return flattenCommentThreads(buildCommentThreads(visibleComments));
}

function serializeCommentBlocks(
  commentIds: string[],
  comments: ReadonlyMap<string, CriticComment>,
  useEndmatter = false,
): string {
  const orderedComments = useEndmatter
    ? commentIds
        .map((commentId) => comments.get(commentId))
        .filter(
          (comment): comment is CriticComment =>
            comment !== undefined && !comment.parentCommentId,
        )
    : getOrderedAnchorComments(commentIds, comments);
  let result = "";

  for (const comment of orderedComments) {
    result += `{>>${writeCommentText(comment.content)}<<}${
      useEndmatter ? `{#${comment.id}}` : serializeMetadata(comment)
    }`;
  }

  return result;
}

export function getCommentDescendantIds(
  commentId: string,
  comments: ReadonlyMap<string, CriticComment>,
): string[] {
  const childrenByParentId = new Map<string, string[]>();

  for (const comment of comments.values()) {
    if (!comment.parentCommentId || comment.parentCommentId === comment.id) {
      continue;
    }

    const childIds = childrenByParentId.get(comment.parentCommentId) ?? [];
    childIds.push(comment.id);
    childrenByParentId.set(comment.parentCommentId, childIds);
  }

  const descendantIds: string[] = [];
  const seenIds = new Set([commentId]);
  const stack = [...(childrenByParentId.get(commentId) ?? [])].reverse();

  while (stack.length > 0) {
    const nextCommentId = stack.pop();
    if (!nextCommentId || seenIds.has(nextCommentId)) continue;

    seenIds.add(nextCommentId);
    descendantIds.push(nextCommentId);

    const childIds = childrenByParentId.get(nextCommentId) ?? [];
    for (let index = childIds.length - 1; index >= 0; index -= 1) {
      const childId = childIds[index];
      if (childId) {
        stack.push(childId);
      }
    }
  }

  return descendantIds;
}

/**
 * Reads what is inside a marker. Marked leaves out a line break at the end, as
 * at the end of a paragraph, but here the line goes on after the marker.
 */
function markerTokens(lexer: TokenizerThis["lexer"], text: string): Token[] {
  const [lineBreak] = text.match(/(?: {2,}|(?<=(?<!\\)(?:\\\\)*)\\)\n$/) ?? [];
  if (!lineBreak) return lexer.inlineTokens(text);
  return [
    ...lexer.inlineTokens(text.slice(0, -lineBreak.length)),
    { type: "br", raw: lineBreak },
  ];
}

function tokenizeCriticCommentAnchor(
  lexer: TokenizerThis["lexer"],
  src: string,
  existingComments: ReadonlyMap<string, CriticComment>,
  usedIds: ReadonlySet<string>,
  endmatter?: ParsedEndmatter,
):
  | {
      token: CriticCommentToken;
      comments: CriticComment[];
    }
  | undefined {
  const anchorMatch = src.match(criticCommentAnchorPattern);

  if (!anchorMatch) return undefined;

  const [highlight, anchor] = anchorMatch;
  // Comments that started in an earlier highlight and continue in this one.
  const [references = ""] =
    src.slice(highlight.length).match(highlightReferencesPattern) ?? [];
  const continuedIds = [...references.matchAll(/[^{}#]+/g)]
    .map(([id]) => id)
    .filter((id) => existingComments.has(id));
  const blocks = tokenizeCriticCommentBlocks(
    src,
    highlight.length + references.length,
    usedIds,
    endmatter,
  );
  const commentIds = [
    ...continuedIds,
    ...blocks.comments.map((comment) => comment.id),
  ];
  if (!commentIds.length) return undefined;

  return {
    token: {
      type: "criticCommentAnchor",
      raw: highlight + references + blocks.raw,
      commentIds,
      tokens: markerTokens(lexer, anchor),
    },
    comments: blocks.comments,
  };
}

function getTrailingAttributeMetadata(src: string, offset: number) {
  const reference = src.slice(offset).match(/^\{#[A-Za-z][A-Za-z0-9_-]*\}/);
  if (reference) {
    return {
      metadataText: reference[0],
      raw: reference[0],
    };
  }

  const match = src.slice(offset).match(attributeMetadataBlockPattern);

  if (!match) {
    return {
      metadataText: undefined,
      raw: "",
    };
  }

  return {
    metadataText: match[0],
    raw: match[0],
  };
}

function tokenizeCriticCommentBlocks(
  src: string,
  offset: number,
  usedIds: ReadonlySet<string>,
  endmatter?: ParsedEndmatter,
) {
  let raw = "";
  let nextOffset = offset;
  const parsedComments: CriticComment[] = [];

  while (nextOffset < src.length) {
    const nextMatch = src.slice(nextOffset).match(criticCommentBlockPattern);
    if (!nextMatch) break;

    const [
      ,
      commentText,
      ,
      legacyMetadataText,
      attributeMetadataText,
      referenceMetadataText,
    ] = nextMatch;
    const metadata = parseMetadata(
      legacyMetadataText,
      attributeMetadataText,
      referenceMetadataText,
      endmatter,
      "comment",
    );
    const comment = createCommentWithContext({
      ...metadata,
      id:
        metadata.id ??
        nextId("c", [...usedIds, ...parsedComments.map(({ id }) => id)]),
      content: readCommentText(commentText),
    });
    parsedComments.push(comment);
    raw += nextMatch[0];
    nextOffset += nextMatch[0].length;
  }

  return {
    raw,
    comments: parsedComments,
  };
}

function tokenizeCriticStandaloneComment(
  src: string,
  usedIds: ReadonlySet<string>,
  endmatter?: ParsedEndmatter,
):
  | {
      token: CriticStandaloneCommentToken;
      comments: CriticComment[];
    }
  | undefined {
  const result = tokenizeCriticCommentBlocks(src, 0, usedIds, endmatter);

  if (result.comments.length === 0) return undefined;

  return {
    token: {
      type: "criticStandaloneComment",
      raw: result.raw,
      commentIds: result.comments.map((comment) => comment.id),
    },
    comments: result.comments,
  };
}

function tokenizeCriticChange(
  lexer: TokenizerThis["lexer"],
  src: string,
  usedIds: ReadonlySet<string>,
  endmatter?: ParsedEndmatter,
):
  | {
      token: CriticChangeToken;
      comments: CriticComment[];
    }
  | undefined {
  const additionMatch = src.match(criticAdditionPattern);

  if (additionMatch) {
    const [, text] = additionMatch;
    const metadata = getTrailingAttributeMetadata(src, additionMatch[0].length);
    const trailingComments = tokenizeCriticCommentBlocks(
      src,
      additionMatch[0].length + metadata.raw.length,
      usedIds,
      endmatter,
    );
    const change = createChangeWithContext(
      "addition",
      parseChangeMetadata(metadata.metadataText, endmatter),
      usedIds,
    );

    return {
      token: {
        type: "criticChange",
        raw: additionMatch[0] + metadata.raw + trailingComments.raw,
        change,
        commentIds: trailingComments.comments.map((comment) => comment.id),
        tokens: markerTokens(lexer, text),
      },
      comments: trailingComments.comments,
    };
  }

  const deletionMatch = src.match(criticDeletionPattern);

  if (deletionMatch) {
    const [, text] = deletionMatch;
    const metadata = getTrailingAttributeMetadata(src, deletionMatch[0].length);
    const trailingComments = tokenizeCriticCommentBlocks(
      src,
      deletionMatch[0].length + metadata.raw.length,
      usedIds,
      endmatter,
    );
    const change = createChangeWithContext(
      "deletion",
      parseChangeMetadata(metadata.metadataText, endmatter),
      usedIds,
    );

    return {
      token: {
        type: "criticChange",
        raw: deletionMatch[0] + metadata.raw + trailingComments.raw,
        change,
        commentIds: trailingComments.comments.map((comment) => comment.id),
        tokens: markerTokens(lexer, text),
      },
      comments: trailingComments.comments,
    };
  }

  const substitutionMatch = src.match(criticSubstitutionPattern);

  if (substitutionMatch) {
    const [, oldText, newText] = substitutionMatch;
    const metadata = getTrailingAttributeMetadata(
      src,
      substitutionMatch[0].length,
    );
    const trailingComments = tokenizeCriticCommentBlocks(
      src,
      substitutionMatch[0].length + metadata.raw.length,
      usedIds,
      endmatter,
    );
    const change = createChangeWithContext(
      "substitution-old",
      parseChangeMetadata(metadata.metadataText, endmatter),
      usedIds,
    );

    return {
      token: {
        type: "criticChange",
        raw: substitutionMatch[0] + metadata.raw + trailingComments.raw,
        change,
        commentIds: trailingComments.comments.map((comment) => comment.id),
        oldTokens: markerTokens(lexer, oldText),
        newTokens: markerTokens(lexer, newText),
      },
      comments: trailingComments.comments,
    };
  }

  return undefined;
}

function renderCriticChangeSpan(
  change: CriticChangeAttrs,
  content: string,
  kind: CriticChangeKind = change.kind,
  commentIds: string[] = [],
) {
  const by = change.authorType === "ai" ? "AI" : change.authorId || "user";
  const extraMetadata = change.extraMetadata
    ? ` data-critic-change-extra="${escapeHtml(JSON.stringify(change.extraMetadata))}"`
    : "";
  const changeSpan = `<span data-critic-change-kind="${escapeHtml(kind)}" data-critic-change-id="${escapeHtml(
    change.changeId,
  )}" data-critic-change-by="${escapeHtml(by)}" data-critic-change-at="${escapeHtml(
    change.createdAt,
  )}"${extraMetadata}>${content}</span>`;

  if (commentIds.length === 0) {
    return changeSpan;
  }

  return `<span data-comment-ids="${escapeHtml(
    JSON.stringify(commentIds),
  )}">${changeSpan}</span>`;
}

/**
 * Reads the comments below a code block, each of which quotes the code it's
 * on, and places them on that code.
 */
function tokenizeCriticCodeComments(
  src: string,
  code: CommentedCodeToken,
  usedIds: ReadonlySet<string>,
  endmatter?: ParsedEndmatter,
): { token: CriticCodeCommentsToken; comments: CriticComment[] } | undefined {
  const { raw, comments } = tokenizeCriticCommentBlocks(
    src,
    0,
    usedIds,
    endmatter,
  );
  const lineEnd = src.slice(raw.length).match(/^[ \t]*(?:\n|$)/);
  if (!comments[0]?.extraMetadata?.quote || !lineEnd) return undefined;

  const unplacedCommentIds: string[] = [];
  const anchors: CodeCommentAnchor[] = [];
  let commentIds = unplacedCommentIds;
  const placedComments = comments.map((comment) => {
    const { quote, occurrence } = comment.extraMetadata ?? {};
    if (!quote) {
      // A reply has no quote of its own and stays with the comment before it.
      commentIds.push(comment.id);
      return comment;
    }

    const range = findCodeQuote(code.text, { quote, occurrence });
    if (!range) {
      commentIds = unplacedCommentIds;
      commentIds.push(comment.id);
      return comment;
    }

    commentIds = [comment.id];
    anchors.push({ ...range, commentIds });
    // From here on, the highlighted code says what the comment is about.
    return {
      ...comment,
      extraMetadata: withoutCodeQuote(comment.extraMetadata),
    };
  });
  code.commentAnchors = [...(code.commentAnchors ?? []), ...anchors];

  return {
    token: {
      type: "criticCodeComments",
      raw: raw + lineEnd[0],
      unplacedCommentIds,
    },
    comments: placedComments,
  };
}

function renderUnanchoredComments(commentIds: string[]): string {
  return `<span data-comment-ids="${escapeHtml(
    JSON.stringify(commentIds),
  )}" data-comment-anchorless="true">${unanchoredCommentSentinel}</span>`;
}

function renderCodeWithComments(code: string, anchors: CodeCommentAnchor[]) {
  const edges = [
    ...new Set([
      0,
      ...anchors.flatMap(({ start, end }) => [start, end]),
      code.length,
    ]),
  ].sort((left, right) => left - right);

  return edges
    .slice(0, -1)
    .map((start, index) => {
      const end = edges[index + 1] ?? code.length;
      const content = escapeHtml(code.slice(start, end));
      const commentIds = anchors
        .filter((anchor) => anchor.start <= start && anchor.end >= end)
        .flatMap((anchor) => anchor.commentIds);
      return commentIds.length > 0
        ? `<span data-comment-ids="${escapeHtml(
            JSON.stringify(commentIds),
          )}">${content}</span>`
        : content;
    })
    .join("");
}

function renderCriticCodeBlock(token: CommentedCodeToken) {
  const language = (token.lang || "").match(/\S+/)?.[0];
  const classAttr = language ? ` class="language-${escapeHtml(language)}"` : "";
  const text = codeBlockText(token);
  const content = token.escaped
    ? text
    : renderCodeWithComments(text, token.commentAnchors ?? []);

  return `<pre><code${classAttr}>${content}</code></pre>\n`;
}

/** Whether a suggestion is all there is, apart from the spaces around it. */
function holdsOneSuggestion(element: HTMLElement): boolean {
  const [first, second, ...rest] = [...element.childNodes].filter(
    (node) => !(node instanceof Text && /^[ \t\r\n]*$/.test(node.data)),
  );
  if (!(first instanceof HTMLElement) || rest.length > 0) return false;

  const change = getElementChangeAttrs(first);
  if (!change) return false;
  if (!second) return true;

  return (
    change.kind === "substitution-old" &&
    second instanceof HTMLElement &&
    isPairedSubstitutionElement(second, "substitution-new", change.changeId)
  );
}

function addCriticCommentRule(
  service: TurndownService,
  comments: Map<string, CriticComment>,
  useEndmatter = false,
) {
  service.addRule("criticComment", {
    filter: (node) =>
      node.nodeName === "SPAN" &&
      (node as HTMLElement).hasAttribute("data-comment-ids"),
    replacement(content, node) {
      const commentIdsText = (node as HTMLElement).getAttribute(
        "data-comment-ids",
      );

      if (!commentIdsText) return content;

      let commentIds: string[] = [];

      try {
        commentIds = JSON.parse(commentIdsText) as string[];
      } catch {
        return content;
      }

      const commentBlocks = serializeCommentBlocks(
        commentIds,
        comments,
        useEndmatter,
      );
      if (content === unanchoredCommentSentinel) return commentBlocks;
      const { references } = (node as HTMLElement).dataset;
      if (references !== undefined) return content + references + commentBlocks;
      if (!commentBlocks) return content;
      // A comment on a suggestion follows it directly, with no highlight.
      if (holdsOneSuggestion(node as HTMLElement)) {
        return `${content}${commentBlocks}`;
      }

      return `{==${content}==}${commentBlocks}`;
    },
  });
}

function getElementChangeAttrs(element: HTMLElement): CriticChangeAttrs | null {
  const kind = element.getAttribute("data-critic-change-kind");
  const changeId = element.getAttribute("data-critic-change-id");
  const createdAt = element.getAttribute("data-critic-change-at");

  if (
    kind !== "addition" &&
    kind !== "deletion" &&
    kind !== "substitution-old" &&
    kind !== "substitution-new"
  ) {
    return null;
  }

  if (!changeId || !createdAt) return null;

  const rawBy = element.getAttribute("data-critic-change-by") || "user";
  const authorType = rawBy.toUpperCase() === "AI" ? "ai" : "user";

  return {
    kind,
    changeId,
    createdAt,
    authorType,
    authorId: authorType === "ai" ? null : rawBy,
    extraMetadata: readExtraMetadata(element),
  };
}

function isPairedSubstitutionElement(
  element: Element | null,
  kind: CriticChangeKind,
  changeId: string,
) {
  return (
    element instanceof HTMLElement &&
    element.getAttribute("data-critic-change-kind") === kind &&
    element.getAttribute("data-critic-change-id") === changeId
  );
}

function serializeCriticChangeElement(
  service: TurndownService,
  element: HTMLElement,
  content: string,
  useEndmatter = false,
) {
  const change = getElementChangeAttrs(element);

  if (!change) return content;

  const metadata = useEndmatter
    ? `{#${change.changeId}}`
    : serializeChangeMetadata(change);

  if (change.kind === "addition") {
    return `{++${content}++}${metadata}`;
  }

  if (change.kind === "deletion") {
    return `{--${content}--}${metadata}`;
  }

  if (change.kind === "substitution-new") {
    return isPairedSubstitutionElement(
      element.previousElementSibling,
      "substitution-old",
      change.changeId,
    )
      ? ""
      : `{++${content}++}${
          useEndmatter
            ? `{#${change.changeId}}`
            : serializeChangeMetadata({
                ...change,
                kind: "addition",
              })
        }`;
  }

  const nextElement = element.nextElementSibling;

  if (
    nextElement instanceof HTMLElement &&
    isPairedSubstitutionElement(
      nextElement,
      "substitution-new",
      change.changeId,
    )
  ) {
    const replacement = service.turndown(nextElement.innerHTML).trim();
    return `{~~${content}~>${replacement}~~}${metadata}`;
  }

  return `{--${content}--}${
    useEndmatter
      ? `{#${change.changeId}}`
      : serializeChangeMetadata({
          ...change,
          kind: "deletion",
        })
  }`;
}

function addCriticChangeRule(service: TurndownService, useEndmatter = false) {
  service.addRule("criticChange", {
    filter: (node) =>
      node.nodeName === "SPAN" &&
      (node as HTMLElement).hasAttribute("data-critic-change-kind"),
    replacement(content, node) {
      const element = node as HTMLElement;
      return serializeCriticChangeElement(
        service,
        element,
        content,
        useEndmatter,
      );
    },
  });
}

interface CommentFold {
  /** Where the comment ends once its lines are joined. */
  end: number;
  /** How many characters shorter that made it, or below zero if longer. */
  removed: number;
}

/**
 * Puts comments written over several lines on one line, the way they are saved
 * now. Otherwise a blank line in one would end its paragraph and lose it.
 */
export function foldCommentLines(source: string) {
  const body = source.replaceAll("\r\n", "\n");
  const folds: CommentFold[] = [];
  if (!/\{>>(?:(?!<<\})[^\n])*\n/.test(body)) return { markdown: body, folds };

  let removed = 0;
  // A code fence only counts after a line break, so give the first line one.
  const markdown = `\n${body}`
    .replace(new RegExp(literalTextPattern, "g"), (literal, ...args) => {
      const [offset, text] = args.slice(-3) as [number, string];
      if (!literal.startsWith("{>>") || !literal.includes("\n")) return literal;
      if (endsInIndentedCode(text.slice(0, offset + 3))) return literal;

      // The comment's details can come after it, and stay as they are.
      const close = literal.indexOf("<<}");
      const lines = unindentCommentLines(
        literal.slice(3, close),
        text.slice(0, offset),
      );
      const folded = `{>>${writeCommentText(readCommentText(lines))}<<}`;
      const end = offset - 1 - removed + folded.length;
      const shortened = close + 3 - folded.length;
      removed += shortened;
      folds.push({ end, removed: shortened });
      return folded + literal.slice(close + 3);
    })
    .slice(1);
  return { markdown, folds };
}

/** Ids written anywhere in a document, so that none is given out before it. */
function findWrittenIds(body: string, endmatter: ParsedEndmatter): Set<string> {
  const ids = new Set([
    ...endmatter.comments.keys(),
    ...endmatter.suggestions.keys(),
  ]);
  for (const { with: suggestionId } of endmatter.suggestions.values()) {
    if (typeof suggestionId === "string") ids.add(suggestionId);
  }
  for (const [, reference, attribute, legacy] of body.matchAll(
    /\{#([\w-]+)\}|\b(?:id|with)="([\w-]+)"|\{@[^@]*?\bid:\s*([\w-]+)/g,
  )) {
    ids.add(reference ?? attribute ?? legacy);
  }
  return ids;
}

function createCriticMarked(
  body: string,
  markdownOptions: MarkdownOptions | undefined,
  endmatter: ParsedEndmatter,
) {
  const comments = new Map<string, CriticComment>();
  const changes = new Map<string, CriticChangeAttrs>();
  const writtenIds = findWrittenIds(body, endmatter);
  const usedIds = new Set(writtenIds);
  const addComments = (added: CriticComment[]) => {
    for (const comment of added) {
      comments.set(comment.id, comment);
      usedIds.add(comment.id);
    }
  };
  const renderer = createMarkedRenderer(markdownOptions);
  renderer.code = renderCriticCodeBlock;
  const parser = new Marked({
    gfm: true,
    async: false,
    renderer,
  });

  parser.use(richTextBlockExtension);
  parser.use({
    extensions: [
      {
        name: "criticCodeComments",
        level: "block",
        tokenizer(src: string, tokens: Token[]) {
          const code = tokens
            .filter(
              ({ type }) => type !== "space" && type !== "criticCodeComments",
            )
            .at(-1);
          if (code?.type !== "code") return undefined;

          const result = tokenizeCriticCodeComments(
            src,
            code as CommentedCodeToken,
            usedIds,
            endmatter,
          );
          if (!result) return undefined;

          addComments(result.comments);
          return result.token;
        },
        renderer(token: Tokens.Generic) {
          const { unplacedCommentIds } = token as CriticCodeCommentsToken;
          return unplacedCommentIds.length > 0
            ? `<p>${renderUnanchoredComments(unplacedCommentIds)}</p>\n`
            : "";
        },
      } satisfies TokenizerAndRendererExtension,
      {
        name: "criticCommentAnchor",
        level: "inline",
        start(src: string) {
          return src.indexOf("{==");
        },
        tokenizer(this: TokenizerThis, src: string) {
          const result = tokenizeCriticCommentAnchor(
            this.lexer,
            src,
            comments,
            usedIds,
            endmatter,
          );
          if (!result) return undefined;

          addComments(result.comments);
          return result.token;
        },
        renderer(this: RendererThis, token: Tokens.Generic) {
          const criticToken = token as CriticCommentToken;
          return `<span data-comment-ids="${escapeHtml(
            JSON.stringify(criticToken.commentIds),
          )}">${this.parser.parseInline(criticToken.tokens)}</span>`;
        },
        childTokens: ["tokens"],
      } satisfies TokenizerAndRendererExtension,
      {
        name: "criticStandaloneComment",
        level: "inline",
        start(src: string) {
          return src.indexOf("{>>");
        },
        tokenizer(src: string) {
          const result = tokenizeCriticStandaloneComment(
            src,
            usedIds,
            endmatter,
          );
          if (!result) return undefined;

          addComments(result.comments);
          return result.token;
        },
        renderer(token: Tokens.Generic) {
          const criticToken = token as CriticStandaloneCommentToken;
          return renderUnanchoredComments(criticToken.commentIds);
        },
      } satisfies TokenizerAndRendererExtension,
      {
        name: "criticChange",
        level: "inline",
        start(src: string) {
          const starts = ["{++", "{--", "{~~"]
            .map((marker) => src.indexOf(marker))
            .filter((index) => index >= 0);

          return starts.length > 0 ? Math.min(...starts) : undefined;
        },
        tokenizer(this: TokenizerThis, src: string) {
          const result = tokenizeCriticChange(
            this.lexer,
            src,
            usedIds,
            endmatter,
          );
          if (!result) return undefined;

          addComments(result.comments);
          changes.set(result.token.change.changeId, result.token.change);
          usedIds.add(result.token.change.changeId);
          // Marked needs every list in `childTokens` to be there.
          return { tokens: [], oldTokens: [], newTokens: [], ...result.token };
        },
        renderer(this: RendererThis, token: Tokens.Generic) {
          const criticToken = token as CriticChangeToken;

          if (criticToken.change.kind === "substitution-old") {
            const oldContent = this.parser.parseInline(
              criticToken.oldTokens ?? [],
            );
            const newContent = this.parser.parseInline(
              criticToken.newTokens ?? [],
            );
            const substitutionHtml = `${renderCriticChangeSpan(
              criticToken.change,
              oldContent,
              "substitution-old",
            )}${renderCriticChangeSpan(
              criticToken.change,
              newContent,
              "substitution-new",
            )}`;

            if (criticToken.commentIds.length === 0) {
              return substitutionHtml;
            }

            return `<span data-comment-ids="${escapeHtml(
              JSON.stringify(criticToken.commentIds),
            )}">${substitutionHtml}</span>`;
          }

          return renderCriticChangeSpan(
            criticToken.change,
            this.parser.parseInline(criticToken.tokens ?? []),
            criticToken.change.kind,
            criticToken.commentIds,
          );
        },
        childTokens: ["tokens", "oldTokens", "newTokens"],
      } satisfies TokenizerAndRendererExtension,
    ],
  });

  return { parser, comments, changes, writtenIds };
}

export function criticMarkdownHasReviewRail(
  markdown: string,
  options?: MarkdownOptions,
): boolean {
  const { body, endmatter } = splitYamlDocumentMetadata(markdown);
  const parsedEndmatter = parseReviewEndmatter(endmatter);
  const { parser, comments, changes } = createCriticMarked(
    body,
    options,
    parsedEndmatter,
  );
  parser.parse(foldCommentLines(body).markdown);
  addEndmatterFeedback(comments, parsedEndmatter);
  return comments.size > 0 || changes.size > 0;
}

export function criticMarkdownToRenderedHtml(
  markdown: string,
  options?: MarkdownOptions,
): {
  html: string;
  comments: Map<string, CriticComment>;
  changes: Map<string, CriticChangeAttrs>;
  frontmatter: string | null;
  endmatter: string | null;
} {
  const { frontmatter, body, endmatter } = splitYamlDocumentMetadata(markdown);
  const parsedEndmatter = parseReviewEndmatter(endmatter);
  const { parser, comments, changes } = createCriticMarked(
    body,
    options,
    parsedEndmatter,
  );
  const html = parser.parse(foldCommentLines(body).markdown) as string;
  addEndmatterFeedback(comments, parsedEndmatter);

  return { html, comments, changes, frontmatter, endmatter };
}

function unwrapElement(element: HTMLElement) {
  element.replaceWith(...element.childNodes);
}

/** What the author wrote, without comments or proposed edits. */
export function markdownToCleanRichHtml(markdown: string) {
  const template = document.createElement("template");
  template.innerHTML = criticMarkdownToRenderedHtml(markdown).html;

  for (const element of Array.from(
    template.content.querySelectorAll<HTMLElement>(
      "[data-comment-anchorless='true']",
    ),
  )) {
    element.remove();
  }

  for (const element of Array.from(
    template.content.querySelectorAll<HTMLElement>("[data-comment-ids]"),
  )) {
    unwrapElement(element);
  }

  for (const element of Array.from(
    template.content.querySelectorAll<HTMLElement>(
      "[data-critic-change-kind='addition'], [data-critic-change-kind='substitution-new']",
    ),
  )) {
    element.remove();
  }

  for (const element of Array.from(
    template.content.querySelectorAll<HTMLElement>("[data-critic-change-kind]"),
  )) {
    unwrapElement(element);
  }

  return template.innerHTML;
}

/**
 * The rail shows the comments named on the highlighted text. A reply written in
 * YAML names only its parent, so give it the parent's place in the document.
 */
function anchorRepliesWithTheirRoot(
  node: JSONContent,
  comments: ReadonlyMap<string, CriticComment>,
) {
  for (const mark of node.marks ?? []) {
    if (mark.type !== "commentRef" || !Array.isArray(mark.attrs?.commentIds)) {
      continue;
    }

    const anchoredIds = mark.attrs.commentIds as string[];
    mark.attrs.commentIds = [
      ...new Set([
        ...anchoredIds,
        ...anchoredIds.flatMap((id) => getCommentDescendantIds(id, comments)),
      ]),
    ];
  }

  for (const child of node.content ?? []) {
    anchorRepliesWithTheirRoot(child, comments);
  }
}

interface SourceBlock {
  start: number;
  end: number;
  fromNode: number;
  toNode: number;
}

// Marked normalizes line endings and can omit source (e.g. reference
// definitions). Only index a complete mapping to editor nodes.
function sourceBlocks(body: string, tokens: Token[], doc: JSONContent) {
  const blocks: SourceBlock[] = [];
  const roots: Array<{ token: Token; offset: number } | undefined> = [];
  let offset = 0;
  let index = 0;
  for (const token of tokens) {
    if (!body.startsWith(token.raw, offset)) return null;
    const start = offset;
    offset += token.raw.length;
    if (token.type === "space" || token.type === "def") continue;

    // Comments below a code block are highlights on its code in the editor,
    // so they belong to the same block. Lost ones have a paragraph as well.
    const previous = blocks.at(-1);
    if (token.type === "criticCodeComments") {
      if (!previous) return null;
      previous.end = start + token.raw.trimEnd().length;
      const { unplacedCommentIds } = token as CriticCodeCommentsToken;
      if (unplacedCommentIds.length > 0) {
        index++;
        previous.toNode = index;
      }
      continue;
    }

    // HTML can hold several paragraphs and headings, or only tags. A whole
    // table or list is one node.
    const nodeCount =
      token.type === "htmlTextBlock" && "nodeCount" in token
        ? token.nodeCount
        : 1;
    if (nodeCount === 0) continue;

    const node = doc.content?.[index];
    if (!node) return null;
    const type =
      { code: "codeBlock", hr: "horizontalRule" }[token.type] ?? token.type;
    if (type === "list") {
      if (!node.type?.endsWith("List")) return null;
    } else if (type === "htmlTextBlock") {
      const nodes = doc.content?.slice(index, index + nodeCount) ?? [];
      if (
        nodes.length !== nodeCount ||
        nodes.some(
          (block) => !block.attrs?.sourceElement && !block.attrs?.sourceTag,
        )
      ) {
        return null;
      }
    } else if (type !== node.type) return null;
    if (["list", "blockquote", "table"].includes(token.type))
      roots[index] = { token, offset: start };

    // Keep neighboring lines together. Even across a blank line, changing
    // a list marker can join two previously separate lists.
    const end = start + token.raw.replace(/\n+$/, "").length;
    if (
      previous &&
      (start - previous.end < 2 ||
        (type === "list" && doc.content?.[index - 1].type?.endsWith("List")))
    ) {
      previous.end = end;
      previous.toNode = index + nodeCount;
    } else {
      blocks.push({ start, end, fromNode: index, toNode: index + nodeCount });
    }
    index += nodeCount;
  }
  return offset === body.length && index === doc.content?.length
    ? { blocks, roots }
    : null;
}

export function criticMarkdownToEditorState(
  markdown: string | YamlDocumentMetadataSplit,
  options?: MarkdownOptions,
): {
  doc: JSONContent;
  blocks: SourceBlock[] | null;
  nestedSourceRange: (
    path: number[],
  ) => { start: number; end: number } | undefined;
  comments: Map<string, CriticComment>;
  writtenIds: ReadonlySet<string>;
  frontmatter: string | null;
  endmatter: string | null;
  /** Reads other Markdown with the same options, so that links come out alike. */
  reread: (
    markdown: string | YamlDocumentMetadataSplit,
  ) => ReturnType<typeof criticMarkdownToEditorState>;
} {
  const { frontmatter, body, endmatter } =
    typeof markdown === "string"
      ? splitYamlDocumentMetadata(markdown)
      : markdown;
  const parsedEndmatter = parseReviewEndmatter(endmatter);
  const { parser, comments, writtenIds } = createCriticMarked(
    body,
    options,
    parsedEndmatter,
  );
  parser.use(editorInlineExtension, markdownEscapes);
  const { markdown: foldedBody, folds } = foldCommentLines(body);
  const tokens = parser.lexer(foldedBody);
  // Only `parser.parse` does this by itself, and it doesn't return the tokens.
  const { walkTokens } = parser.defaults;
  if (walkTokens) parser.walkTokens(tokens, walkTokens);
  const html = parser.parser(tokens);
  const doc = convertMarkdownEscapes(
    generateJSON(html, extensions),
    "literal",
  ) as JSONContent & {
    yamlFrontmatter?: string;
    yamlEndmatter?: string;
  };
  addEndmatterFeedback(comments, parsedEndmatter);
  anchorRepliesWithTheirRoot(doc, comments);
  if (frontmatter) {
    doc.yamlFrontmatter = frontmatter;
  }
  if (endmatter) {
    doc.yamlEndmatter = endmatter;
  }

  const toSource = (offset: number) =>
    folds.reduce(
      (position, { end, removed }) =>
        end <= offset ? position + removed : position,
      offset,
    );
  const source = sourceBlocks(foldedBody, tokens, doc);
  const blocks =
    source?.blocks.map((block) => ({
      ...block,
      start: toSource(block.start),
      end: toSource(block.end),
    })) ?? null;
  const nestedSourceRange = ([root, ...path]: number[]) => {
    const entry = source?.roots[root];
    const node = doc.content?.[root];
    if (!path.length || !entry || !node) return;
    const range = nestedMarkdownSourceRange(
      entry.token,
      node,
      path,
      entry.offset,
    );
    if (range)
      return { start: toSource(range.start), end: toSource(range.end) };
  };
  const reread = (other: string | YamlDocumentMetadataSplit) =>
    criticMarkdownToEditorState(other, options);
  return {
    doc,
    comments,
    writtenIds,
    frontmatter,
    endmatter,
    blocks,
    nestedSourceRange,
    reread,
  };
}

export function collectCriticChangesFromDoc(
  doc: JSONContent,
): Map<string, CriticChangeAttrs> {
  const changes = new Map<string, CriticChangeAttrs>();
  const visit = (node: JSONContent) => {
    for (const mark of node.marks ?? []) {
      if (mark.type !== "criticChange") continue;

      const attrs = mark.attrs as Partial<CriticChangeAttrs> | undefined;
      if (
        attrs?.changeId &&
        attrs.kind &&
        attrs.createdAt &&
        attrs.authorType
      ) {
        changes.set(attrs.changeId, {
          kind: attrs.kind,
          changeId: attrs.changeId,
          createdAt: attrs.createdAt,
          authorType: attrs.authorType,
          authorId: attrs.authorId ?? null,
          extraMetadata: attrs.extraMetadata,
        });
      }
    }

    for (const child of node.content ?? []) {
      visit(child);
    }
  };

  visit(doc);
  return changes;
}

function getCommentIds(node: JSONContent): string[] {
  return (node.marks ?? []).flatMap((mark) =>
    mark.type === "commentRef" && Array.isArray(mark.attrs?.commentIds)
      ? (mark.attrs.commentIds as string[])
      : [],
  );
}

/** Takes the comments off a code block, and says what each thread quotes. */
function separateCommentsFromCode(
  codeBlock: JSONContent,
  comments: ReadonlyMap<string, CriticComment>,
) {
  const ranges = new Map<string, { start: number; end: number }>();
  let code = "";
  const content = (codeBlock.content ?? []).map((node) => {
    const start = code.length;
    code += node.text ?? "";
    for (const id of getCommentIds(node)) {
      ranges.set(id, {
        start: ranges.get(id)?.start ?? start,
        end: code.length,
      });
    }
    return {
      ...node,
      marks: node.marks?.filter((mark) => mark.type !== "commentRef"),
    };
  });

  const threads = buildCommentThreads(
    [...ranges.keys()].flatMap((id) => comments.get(id) ?? []),
  ).map((thread) => {
    const range = ranges.get(thread.comment.id);
    return {
      root: thread.comment,
      commentIds: flattenCommentThreads([thread]).map(({ id }) => id),
      quote: range ? createCodeQuote(code, range.start, range.end) : null,
    };
  });

  return { codeBlock: { ...codeBlock, content }, threads };
}

/**
 * Markup in a fence is literal, so comments on code are written below the code
 * block, quoting the code they're on.
 */
function placeCommentsBelowCode(
  doc: JSONContent,
  comments: ReadonlyMap<string, CriticComment>,
): { doc: JSONContent; comments: Map<string, CriticComment> } {
  const quotedComments = new Map(comments);
  // A selection that runs on past the code is already anchored in the text.
  const placedIds = new Set<string>();
  const collectAnchorsInText = (node: JSONContent) => {
    if (node.type === "codeBlock") return;
    for (const id of getCommentIds(node)) placedIds.add(id);
    node.content?.forEach(collectAnchorsInText);
  };
  collectAnchorsInText(doc);

  const withQuote = (comment: CriticComment, quote: CodeQuote | null) => ({
    ...comment,
    extraMetadata: { ...quote, ...withoutCodeQuote(comment.extraMetadata) },
  });
  const visit = (node: JSONContent): JSONContent => {
    if (!node.content) return node;

    return {
      ...node,
      content: node.content.flatMap((child) => {
        if (child.type !== "codeBlock") return [visit(child)];

        const { codeBlock, threads } = separateCommentsFromCode(
          child,
          comments,
        );
        const paragraphs = threads
          .filter(({ root }) => !placedIds.has(root.id))
          .map(({ root, commentIds, quote }) => {
            placedIds.add(root.id);
            quotedComments.set(root.id, withQuote(root, quote));
            return {
              type: "paragraph",
              content: [
                {
                  type: "text",
                  text: unanchoredCommentSentinel,
                  marks: [{ type: "commentRef", attrs: { commentIds } }],
                },
              ],
            };
          });
        return [codeBlock, ...paragraphs];
      }),
    };
  };

  return { doc: visit(doc), comments: quotedComments };
}

export function editorStateToCriticMarkdown(
  doc: JSONContent,
  comments: Map<string, CriticComment>,
  options?: { frontmatter?: string | null; endmatter?: string | null },
): string {
  const frontmatter =
    options?.frontmatter ??
    (doc as JSONContent & { yamlFrontmatter?: string }).yamlFrontmatter ??
    null;
  const sourceEndmatter =
    options?.endmatter ??
    (doc as JSONContent & { yamlEndmatter?: string }).yamlEndmatter ??
    null;
  const body = editorStateToCriticBody(doc, comments, Boolean(sourceEndmatter));
  return appendYamlEndmatter(
    prependYamlFrontmatter(body, frontmatter),
    serializeReviewEndmatter(sourceEndmatter, comments, doc),
  );
}

function getMarkAttrs(node: JSONContent, type: string) {
  return node.marks?.find((mark) => mark.type === type)?.attrs;
}

/**
 * The editor gives each piece of text one list of its comments, so a comment on
 * a suggestion breaks up the list of a wider comment around it. Give the
 * suggestion's own comments a mark inside the wider one, which then stays in
 * one piece and is written once.
 */
function nestSuggestionComments(
  node: JSONContent,
  comments: ReadonlyMap<string, CriticComment>,
): JSONContent {
  const content = node.content;
  if (!content) return node;
  if (!content.some((child) => getMarkAttrs(child, "commentRef"))) {
    return {
      ...node,
      content: content.map((child) => nestSuggestionComments(child, comments)),
    };
  }

  // A suggestion is written as one piece, so a comment on any of it is on all
  // of it. A comment without a highlight is a piece of its own as well.
  const pieces: Array<{ key: unknown; nodes: JSONContent[]; ids: string[] }> =
    [];
  for (const child of content) {
    const key =
      getMarkAttrs(child, "criticChange")?.changeId ??
      (child.text === unanchoredCommentSentinel ? child : null);
    const ids = (
      (getMarkAttrs(child, "commentRef")?.commentIds ?? []) as string[]
    ).filter((id) => comments.has(id));
    const previous = pieces.at(-1);
    if (key && previous && previous.key === key) {
      previous.nodes.push(child);
      previous.ids = [...new Set([...previous.ids, ...ids])];
    } else {
      pieces.push({ key, nodes: [child], ids });
    }
  }

  let lastShared: string[] = [];
  return {
    ...node,
    content: pieces.flatMap(({ key, nodes, ids }, index) => {
      const before = pieces[index - 1]?.ids ?? [];
      const after = pieces[index + 1]?.ids ?? [];
      const own = key
        ? ids.filter((id) => !before.includes(id) && !after.includes(id))
        : [];
      let shared = ids.filter((id) => !own.includes(id));
      // Neighbors with the same comments only join up if the order matches.
      if (
        shared.length === lastShared.length &&
        shared.every((id) => lastShared.includes(id))
      ) {
        shared = lastShared;
      }
      lastShared = shared;

      const commentMarks = [shared, own]
        .filter((commentIds) => commentIds.length > 0)
        .map((commentIds) => ({ type: "commentRef", attrs: { commentIds } }));
      return nodes.map((child) => ({
        ...child,
        marks: [
          ...commentMarks,
          ...(child.marks ?? []).filter((mark) => mark.type !== "commentRef"),
        ],
      }));
    }),
  };
}

function isFeedback(mark: Mark) {
  return mark.type.name === "commentRef" || mark.type.name === "criticChange";
}

function startsSameFeedback(first: Mark, next: Mark | undefined) {
  return first.type.name === "criticChange"
    ? next?.type === first.type && next.attrs.changeId === first.attrs.changeId
    : next !== undefined && first.eq(next);
}

/**
 * A tag continuing into a selection must stay outside its highlight. Follow
 * each such tag from the edge until it ends. Keep suggestions (including
 * both halves of a replacement) together even when they span formats.
 *
 * Takes the marks on each of a line's nodes, and returns them in the order to
 * nest them. What is inside a comment is a line of its own: a suggestion there
 * can cover part of a tag that the comment covers whole.
 */
function orderFeedbackMarks(line: Array<readonly Mark[]>): Mark[][] {
  const ordered: Mark[][] = [];
  for (let start = 0; start < line.length; start = ordered.length) {
    const first = line[start][0];
    if (!first || !isFeedback(first)) {
      ordered.push([...line[start]]);
      continue;
    }

    let end = start + 1;
    while (end < line.length && startsSameFeedback(first, line[end][0])) end++;

    const range = line.slice(start, end);
    const changeAt = (i: number) =>
      range[i]?.find((mark) => mark.type.name === "criticChange");
    const depths = range.map(() => 0);
    function followTags(
      neighbor: readonly Mark[] | undefined,
      from: number,
      step: number,
    ) {
      for (const tag of neighbor ?? []) {
        if (!tag.attrs.sourceTag) continue;
        let edge = from;
        while (range[edge] && tag.isInSet(range[edge])) edge += step;
        // A comment may include a suggestion. Only a cut through the
        // suggestion itself would break its delimiters.
        const id = changeAt(edge)?.attrs.changeId;
        if (id && id === changeAt(edge - step)?.attrs.changeId) continue;
        for (let i = from; i !== edge; i += step) {
          const index = range[i].findIndex((mark) => mark.eq(tag));
          depths[i] = Math.max(depths[i], index + 1);
        }
      }
    }
    followTags(line[start - 1], 0, 1);
    followTags(line[end], range.length - 1, -1);

    // The marks that go outermost on each node, and those left inside them.
    const split = range.map((marks, i) => {
      const outer = marks.slice(0, depths[i]);
      return depths[i]
        ? {
            outer: outer.filter((mark) => !isFeedback(mark)),
            inner: [...outer.filter(isFeedback), ...marks.slice(depths[i])],
          }
        : { outer: [marks[0]], inner: marks.slice(1) };
    });
    for (let from = 0; from < split.length; ) {
      const { outer } = split[from];
      let to = from + 1;
      while (
        to < split.length &&
        (depths[from] && depths[to]
          ? Mark.sameSet(outer, split[to].outer)
          : !depths[from] && !depths[to])
      ) {
        to++;
      }
      const inner = orderFeedbackMarks(
        split.slice(from, to).map((marks) => marks.inner),
      );
      ordered.push(
        ...inner.map((marks, i) => [...split[from + i].outer, ...marks]),
      );
      from = to;
    }
  }
  return ordered;
}

function nestFeedbackInTags(parent: EditorNode): EditorNode {
  if (parent.isLeaf) return parent;
  const children = parent.content.content.map(nestFeedbackInTags);
  const marks = orderFeedbackMarks(children.map((child) => child.marks));
  return parent.copy(
    Fragment.fromArray(children.map((child, i) => child.mark(marks[i]))),
  );
}

/**
 * A comment is written once, on the first highlight it covers. Where a tag, a
 * new block or another comment's edge splits its text, the later highlights
 * refer back to it.
 */
function linkSplitHighlights(
  root: ParentNode,
  comments: ReadonlyMap<string, CriticComment>,
  useEndmatter: boolean,
) {
  // A reply goes wherever the comment it answers does.
  const startsThread = (id: string) => {
    const parentId = comments.get(id)?.parentCommentId;
    return !parentId || (!useEndmatter && !comments.has(parentId));
  };

  const firstHighlights = new Map<string, HTMLElement>();
  for (const span of root.querySelectorAll<HTMLElement>(
    "span[data-comment-ids]",
  )) {
    // A suggestion's own comment sits inside a wider one without ending it.
    if (span.parentElement?.closest("span[data-comment-ids]")) continue;

    const ids = JSON.parse(span.dataset.commentIds ?? "[]") as string[];
    const references = ids.filter(
      (id) => firstHighlights.has(id) && startsThread(id),
    );
    for (const id of references) {
      const first = firstHighlights.get(id);
      if (first) first.dataset.references ??= "";
    }
    if (references.length > 0) {
      span.dataset.references = references.map((id) => `{#${id}}`).join("");
    }
    const added = ids.filter((id) => !firstHighlights.has(id));
    span.dataset.commentIds = JSON.stringify(added);
    for (const id of added) firstHighlights.set(id, span);
  }

  // With the delimiters already in place, Turndown won't move a space at the
  // edge of a split out of the highlight.
  for (const span of root.querySelectorAll("span[data-references]")) {
    span.prepend("{==");
    span.append("==}");
  }
}

export function editorStateToCriticBody(
  editorDoc: JSONContent,
  editorComments: Map<string, CriticComment>,
  useEndmatter: boolean,
): string {
  const { doc, comments } = placeCommentsBelowCode(editorDoc, editorComments);
  const schema = getSchema(extensions);
  const root = schema.nodeFromJSON(
    nestSuggestionComments(convertMarkdownEscapes(doc, "source"), comments),
  );
  const html = DOMSerializer.fromSchema(schema).serializeFragment(
    nestFeedbackInTags(root).content,
  );
  protectSourceTags(html);
  linkSplitHighlights(html, comments, useEndmatter);
  const service = createTurndownService();
  addCriticCommentRule(service, comments, useEndmatter);
  addCriticChangeRule(service, useEndmatter);
  return normalizeBlockSpacing(`${service.turndown(html).trimEnd()}\n`);
}

export function createCriticComment(
  partial?: Partial<CriticComment>,
  options?: {
    existingComments?: Iterable<Pick<CriticComment, "id">>;
  },
): CriticComment {
  return createCommentWithContext(partial, options?.existingComments);
}

export function createCriticChange(
  kind: CriticChangeKind,
  partial?: Partial<CriticChangeAttrs>,
  options?: {
    usedIds?: Iterable<string>;
  },
): CriticChangeAttrs {
  return createChangeWithContext(kind, partial, options?.usedIds);
}
