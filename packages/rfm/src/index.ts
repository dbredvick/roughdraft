export type RfmDiagnosticSeverity = "error" | "warning";

export interface RfmDiagnostic {
  severity: RfmDiagnosticSeverity;
  code: string;
  message: string;
  offset: number;
  line: number;
  column: number;
}

export interface RfmValidationSummary {
  comments: number;
  suggestions: number;
  legacyMetadata: number;
}

export interface RfmValidationResult {
  format: "roughdraft-flavored-markdown";
  version: "0.2";
  ok: boolean;
  diagnostics: RfmDiagnostic[];
  errors: RfmDiagnostic[];
  warnings: RfmDiagnostic[];
  summary: RfmValidationSummary;
}

export type RfmReviewItemKind = "comment" | "suggestion" | "reply";
export type RfmSuggestionKind = "addition" | "deletion" | "substitution";

export interface RfmReviewItem {
  id: string;
  kind: RfmReviewItemKind;
  suggestionKind?: RfmSuggestionKind;
  /**
   * The first part of the edit this suggestion belongs to, when one edit covers
   * several paragraphs, list items or table cells. Apply all of it or none.
   */
  with?: string;
  parentId: string | null;
  author: string | null;
  createdAt: string | null;
  status: string | null;
  text: string;
  originalText?: string;
  replacementText?: string;
  anchorText?: string;
  /**
   * The line of the file where the commented text starts. Null for a comment
   * on code that has since been changed.
   */
  anchorLine?: number | null;
  offset: number;
  endOffset: number;
  line: number;
  column: number;
}

export interface RfmReviewIndexSummary {
  comments: number;
  replies: number;
  suggestions: number;
  unresolved: number;
}

export interface RfmReviewIndex {
  format: "roughdraft-flavored-markdown";
  version: "0.2";
  items: RfmReviewItem[];
  diagnostics: RfmDiagnostic[];
  summary: RfmReviewIndexSummary;
}

export interface AppendRoughdraftReplyOptions {
  parentId: string;
  message: string;
  author?: string;
  at?: string;
  id?: string;
}

export interface AppendRoughdraftDocumentCommentOptions {
  message: string;
  author?: string;
  at?: string;
  id?: string;
}

export interface MarkRoughdraftResolvedOptions {
  targetId: string;
  summary?: string;
}

interface Metadata {
  attrs: Map<string, string>;
  kind: "canonical" | "legacy" | "reference";
  offset: number;
  endOffset: number;
}

interface IdReference {
  id: string;
  kind: "comment" | "suggestion";
  offset: number;
}

interface ReplyReference {
  id: string;
  parentId: string;
  offset: number;
}

interface FenceState {
  marker: "`" | "~";
  length: number;
  language: string;
  /** How many block quotes the fence is in. */
  quoteDepth: number;
}

/** A closed fence. `start` and `end` are the code between its fence lines. */
interface CodeBlock {
  language: string;
  quoteDepth: number;
  start: number;
  end: number;
  /** The end of the closing fence line. */
  afterOffset: number;
}

interface CommentAnchor {
  text: string;
  line: number | null;
}

/** What a comment below a code block says about the code it's on. */
export interface CodeQuote {
  quote: string;
  /** Which match of the quote is meant. Left out for the first. */
  occurrence?: string;
}

interface ParsedComment {
  content: string;
  metadata: Metadata | null;
  offset: number;
  markerEndOffset: number;
  endOffset: number;
}

/** A comment and any replies written right after it. */
type CommentRun = [ParsedComment, ...ParsedComment[]];

interface ParsedSuggestion {
  suggestionKind: RfmSuggestionKind;
  text: string;
  originalText?: string;
  replacementText?: string;
  metadata: Metadata | null;
  offset: number;
  markerEndOffset: number;
  endOffset: number;
}

interface YamlMetadataEntry {
  body?: string;
  by?: string;
  at?: string;
  re?: string;
  status?: string;
  resolved?: string;
  [key: string]: unknown;
}

interface RoughdraftEndmatter {
  comments: Map<string, YamlMetadataEntry>;
  suggestions: Map<string, YamlMetadataEntry>;
  data: Record<string, unknown> | null;
  raw: string | null;
  offset: number | null;
  diagnostics: Array<{ code: string; message: string; offset: number }>;
}

const RFM_VERSION = "0.2" as const;
const requiredMetadataAttributes = ["id", "by", "at"] as const;
const dateTimePattern =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
const attributeNamePattern = /^[A-Za-z][A-Za-z0-9_-]*$/;

export function validateRoughdraftMarkdown(
  markdown: string,
): RfmValidationResult {
  const lineStarts = createLineStarts(markdown);
  const endmatter = parseRoughdraftEndmatter(markdown);
  const diagnostics: RfmDiagnostic[] = [];
  const ids = new Map<string, IdReference>();
  const replies: ReplyReference[] = [];
  const summary: RfmValidationSummary = {
    comments: 0,
    suggestions: 0,
    legacyMetadata: 0,
  };

  const addDiagnostic = (
    severity: RfmDiagnosticSeverity,
    code: string,
    message: string,
    offset: number,
  ) => {
    diagnostics.push({
      severity,
      code,
      message,
      offset,
      ...locationForOffset(lineStarts, offset),
    });
  };

  for (const diagnostic of endmatter.diagnostics) {
    addDiagnostic(
      "error",
      diagnostic.code,
      diagnostic.message,
      diagnostic.offset,
    );
  }

  const validateMetadata = (
    metadata: Metadata | null,
    kind: "comment" | "suggestion",
    markerOffset: number,
  ) => {
    if (!metadata) {
      for (const attribute of requiredMetadataAttributes) {
        addDiagnostic(
          "error",
          `missing-metadata-${attribute}`,
          `Missing required metadata attribute \`${attribute}\`.`,
          markerOffset,
        );
      }
      return;
    }

    if (metadata.kind === "reference") {
      const id = metadata.attrs.get("id");
      const entry =
        kind === "comment"
          ? endmatter.comments.get(id ?? "")
          : endmatter.suggestions.get(id ?? "");

      if (!id || !entry) {
        addDiagnostic(
          "error",
          "missing-endmatter-entry",
          `Missing YAML endmatter entry for review id \`${id ?? ""}\`.`,
          metadata.offset,
        );
        return;
      }

      const existing = ids.get(id);
      if (existing) {
        addDiagnostic(
          "error",
          "duplicate-id",
          `Duplicate review id \`${id}\`.`,
          metadata.offset,
        );
      } else {
        ids.set(id, { id, kind, offset: metadata.offset });
      }

      validateEndmatterEntry(id, entry, metadata.offset, addDiagnostic, false);
      return;
    }

    if (metadata.kind === "legacy") {
      summary.legacyMetadata += 1;
      addDiagnostic(
        "warning",
        "legacy-metadata",
        "Legacy metadata is accepted, but canonical attribute metadata is preferred.",
        metadata.offset,
      );
    }

    for (const attribute of requiredMetadataAttributes) {
      if (!metadata.attrs.get(attribute)) {
        addDiagnostic(
          "error",
          `missing-metadata-${attribute}`,
          `Missing required metadata attribute \`${attribute}\`.`,
          metadata.offset,
        );
      }
    }

    const at = metadata.attrs.get("at");
    if (at && !isValidDateTime(at)) {
      addDiagnostic(
        "error",
        "invalid-metadata-at",
        `Metadata attribute \`at\` must be an ISO 8601 date-time.`,
        metadata.offset,
      );
    }

    const id = metadata.attrs.get("id");
    if (id) {
      const existing = ids.get(id);
      if (existing) {
        addDiagnostic(
          "error",
          "duplicate-id",
          `Duplicate review id \`${id}\`.`,
          metadata.offset,
        );
      } else {
        ids.set(id, { id, kind, offset: metadata.offset });
      }
    }

    const parentId = metadata.attrs.get("re");
    if (kind === "comment" && id && parentId) {
      replies.push({ id, parentId, offset: metadata.offset });
    }
  };

  let offset = 0;
  const scanEndOffset = endmatter.offset ?? markdown.length;
  let fence: FenceState | null = null;

  while (offset < scanEndOffset) {
    if (isLineStart(markdown, offset)) {
      const fenceMatch = matchFence(markdown, offset, fence);
      if (fenceMatch) {
        fence = fence ? null : fenceMatch.fence;
        offset = nextLineOffset(markdown, offset);
        continue;
      }
    }

    if (fence) {
      offset = nextLineOffset(markdown, offset);
      continue;
    }

    const codeSpanEnd = matchInlineCodeSpan(markdown, offset);
    if (codeSpanEnd !== null) {
      offset = codeSpanEnd;
      continue;
    }

    if (markdown.startsWith("{==", offset)) {
      const end = markdown.indexOf("==}", offset + 3);
      if (end === -1) {
        addDiagnostic(
          "error",
          "unclosed-highlight",
          "Highlight marker is missing closing `==}`.",
          offset,
        );
        offset += 3;
        continue;
      }

      const nested = parseHighlightedFeedback(
        markdown,
        offset + 3,
        end,
        addDiagnostic,
      );
      for (const item of nested) {
        const isSuggestion = "suggestionKind" in item;
        summary[isSuggestion ? "suggestions" : "comments"] += 1;
        validateMetadata(
          item.metadata,
          isSuggestion ? "suggestion" : "comment",
          item.offset,
        );
      }

      offset = end + 3;
      for (const reference of parseHighlightReferences(markdown, offset)) {
        const id = reference.attrs.get("id") ?? "";
        if (ids.get(id)?.kind !== "comment") {
          addDiagnostic(
            "warning",
            "missing-continued-comment",
            `Highlight continues comment \`${id}\`, which isn't written before it.`,
            reference.offset,
          );
        }
        offset = reference.endOffset;
      }
      while (markdown.startsWith("{>>", offset)) {
        const parsed = parseComment(markdown, offset, addDiagnostic);
        if (!parsed) break;
        summary.comments += 1;
        validateMetadata(parsed.metadata, "comment", offset);
        offset = parsed.endOffset;
      }
      continue;
    }

    if (markdown.startsWith("{>>", offset)) {
      const parsed = parseComment(markdown, offset, addDiagnostic);
      if (parsed) {
        summary.comments += 1;
        validateMetadata(parsed.metadata, "comment", offset);
        offset = parsed.endOffset;
        continue;
      }
    }

    const parsedSuggestion = parseSuggestion(markdown, offset, addDiagnostic);
    if (parsedSuggestion) {
      summary.suggestions += 1;
      validateMetadata(parsedSuggestion.metadata, "suggestion", offset);
      offset = parsedSuggestion.endOffset;
      continue;
    }

    offset += 1;
  }

  for (const [id, entry] of endmatter.comments) {
    if (!entry.body && !entry.re) continue;

    const existing = ids.get(id);
    if (existing) {
      addDiagnostic(
        "error",
        "duplicate-id",
        `Duplicate review id \`${id}\`.`,
        endmatter.offset ?? 0,
      );
      continue;
    }

    ids.set(id, { id, kind: "comment", offset: endmatter.offset ?? 0 });
    summary.comments += 1;
    validateEndmatterEntry(
      id,
      entry,
      endmatter.offset ?? 0,
      addDiagnostic,
      Boolean(entry.re),
    );
    if (entry.re) {
      replies.push({
        id,
        parentId: String(entry.re),
        offset: endmatter.offset ?? 0,
      });
    }
  }

  for (const reply of replies) {
    if (reply.id === reply.parentId) {
      addDiagnostic(
        "error",
        "self-reply",
        `Comment \`${reply.id}\` must not reply to itself.`,
        reply.offset,
      );
      continue;
    }

    if (reply.parentId && !ids.has(reply.parentId)) {
      addDiagnostic(
        "warning",
        "missing-reply-target",
        `Comment reply \`re="${reply.parentId}"\` points to a missing id.`,
        reply.offset,
      );
    }
  }

  for (const [id] of endmatter.suggestions) {
    if (endmatter.comments.has(id)) {
      addDiagnostic(
        "error",
        "duplicate-id",
        `Duplicate review id \`${id}\` across comments and suggestions endmatter.`,
        endmatter.offset ?? 0,
      );
    }
  }

  diagnostics.sort((a, b) => a.offset - b.offset);
  const errors = diagnostics.filter(
    (diagnostic) => diagnostic.severity === "error",
  );
  const warnings = diagnostics.filter(
    (diagnostic) => diagnostic.severity === "warning",
  );

  return {
    format: "roughdraft-flavored-markdown",
    version: RFM_VERSION,
    ok: errors.length === 0,
    diagnostics,
    errors,
    warnings,
    summary,
  };
}

export function extractRoughdraftReviewIndex(markdown: string): RfmReviewIndex {
  const lineStarts = createLineStarts(markdown);
  const validation = validateRoughdraftMarkdown(markdown);
  const endmatter = parseRoughdraftEndmatter(markdown);
  const items: RfmReviewItem[] = [];
  const noopDiagnostic = () => {};

  const addComment = (
    parsed: ParsedComment,
    attrs: Map<string, string>,
    anchor?: CommentAnchor,
  ) => {
    const id = attrs.get("id") ?? `comment-${parsed.offset.toString()}`;
    const parentId = attrs.get("re") ?? null;

    items.push({
      id,
      kind: parentId ? "reply" : "comment",
      parentId,
      author: attrs.get("by") ?? null,
      createdAt: attrs.get("at") ?? null,
      status: attrs.get("status") ?? null,
      text: commentText(markdown, parsed),
      anchorText: anchor?.text,
      anchorLine: anchor?.line,
      offset: parsed.offset,
      endOffset: parsed.endOffset,
      ...locationForOffset(lineStarts, parsed.offset),
    });
  };

  const addSuggestion = (parsed: ParsedSuggestion) => {
    const attrs = hydrateMetadataAttrs(
      parsed.metadata,
      endmatter,
      "suggestion",
    );
    const id = attrs.get("id") ?? `suggestion-${parsed.offset.toString()}`;

    items.push({
      id,
      kind: "suggestion",
      suggestionKind: parsed.suggestionKind,
      with: attrs.get("with") || undefined,
      parentId: null,
      author: attrs.get("by") ?? null,
      createdAt: attrs.get("at") ?? null,
      status: attrs.get("status") ?? null,
      text: parsed.text,
      originalText: parsed.originalText,
      replacementText: parsed.replacementText,
      offset: parsed.offset,
      endOffset: parsed.endOffset,
      ...locationForOffset(lineStarts, parsed.offset),
    });
  };

  const metadataOf = (parsed: ParsedComment) =>
    hydrateMetadataAttrs(parsed.metadata, endmatter, "comment");

  const anchorInCode = (
    attrs: Map<string, string>,
    code: CodeBlock | null,
  ): CommentAnchor | undefined => {
    const quote = attrs.get("quote");
    if (!quote) return undefined;

    if (!code) return { text: quote, line: null };

    const shownCode = withoutQuoteMarkers(
      markdown.slice(code.start, code.end),
      code.quoteDepth,
    );
    const occurrence = attrs.get("occurrence");
    const found = findCodeQuote(shownCode, { quote, occurrence });
    if (!found) return { text: quote, line: null };

    const linesAbove = shownCode.slice(0, found.start).split("\n").length - 1;
    return {
      text: quote,
      line: locationForOffset(lineStarts, code.start).line + linesAbove,
    };
  };

  let offset = 0;
  const scanEndOffset = endmatter.offset ?? markdown.length;
  // Where the last highlight of each comment ends, with its feedback.
  const highlightEnds = new Map<string, number>();
  let fence: FenceState | null = null;
  let codeStart = 0;
  // The code block just passed, and where the comments on it are.
  let codeAbove: CodeBlock | null = null;
  let onCodeAbove = new Set<number>();

  while (offset < scanEndOffset) {
    if (isLineStart(markdown, offset)) {
      const fenceMatch = matchFence(markdown, offset, fence);
      if (fenceMatch) {
        const nextLine = nextLineOffset(markdown, offset);
        if (fence) {
          codeAbove = {
            language: fence.language,
            quoteDepth: fence.quoteDepth,
            start: codeStart,
            end: offset,
            afterOffset: nextLine,
          };
          onCodeAbove = new Set(
            commentsBelowCode(markdown, codeAbove, endmatter).map(
              (comment) => comment.offset,
            ),
          );
          fence = null;
        } else {
          fence = fenceMatch.fence;
          codeStart = nextLine;
        }
        offset = nextLine;
        continue;
      }
    }

    if (fence) {
      offset = nextLineOffset(markdown, offset);
      continue;
    }

    const codeSpanEnd = matchInlineCodeSpan(markdown, offset);
    if (codeSpanEnd !== null) {
      offset = codeSpanEnd;
      continue;
    }

    if (markdown.startsWith("{==", offset)) {
      const end = markdown.indexOf("==}", offset + 3);
      if (end === -1) {
        offset += 3;
        continue;
      }

      const highlightStart = offset;
      const anchor = {
        text: markdown.slice(offset + 3, end),
        line: locationForOffset(lineStarts, offset).line,
      };
      for (const item of parseHighlightedFeedback(
        markdown,
        offset + 3,
        end,
        noopDiagnostic,
      )) {
        if ("suggestionKind" in item) addSuggestion(item);
        else addComment(item, metadataOf(item));
      }

      offset = end + 3;
      // The comment itself stays at its original offset for replies and
      // resolution.
      const ids: string[] = [];
      for (const reference of parseHighlightReferences(markdown, offset)) {
        const id = reference.attrs.get("id") ?? "";
        const comment = items.find((item) => item.id === id);
        if (comment?.anchorText !== undefined) {
          const between = markdown.slice(highlightEnds.get(id), highlightStart);
          comment.anchorText += isWithinText(between)
            ? anchor.text
            : `\n${anchor.text}`;
        }
        ids.push(id);
        offset = reference.endOffset;
      }
      for (const parsed of parseCommentRun(markdown, offset)) {
        const attrs = metadataOf(parsed);
        addComment(parsed, attrs, anchor);
        ids.push(attrs.get("id") ?? "");
        offset = parsed.endOffset;
      }
      for (const id of ids) highlightEnds.set(id, offset);
      continue;
    }

    const run = parseCommentRun(markdown, offset);
    if (run.length > 0) {
      let anchor: CommentAnchor | undefined;
      for (const parsed of run) {
        const attrs = metadataOf(parsed);
        const code = onCodeAbove.has(parsed.offset) ? codeAbove : null;
        anchor = anchorInCode(attrs, code) ?? anchor;
        addComment(parsed, attrs, anchor);
        offset = parsed.endOffset;
      }
      continue;
    }

    const parsedSuggestion = parseSuggestion(markdown, offset, noopDiagnostic);
    if (parsedSuggestion) {
      addSuggestion(parsedSuggestion);
      offset = parsedSuggestion.endOffset;
      continue;
    }

    offset += 1;
  }

  for (const [id, entry] of endmatter.comments) {
    if (!entry.body) continue;

    items.push({
      id,
      kind: entry.re ? "reply" : "comment",
      parentId: entry.re ? String(entry.re) : null,
      author: typeof entry.by === "string" ? entry.by : null,
      createdAt: typeof entry.at === "string" ? entry.at : null,
      status: typeof entry.status === "string" ? entry.status : null,
      text: String(entry.body),
      offset: endmatter.offset ?? markdown.length,
      endOffset: endmatter.offset ?? markdown.length,
      ...locationForOffset(lineStarts, endmatter.offset ?? markdown.length),
    });
  }

  resolveRepliesWithTheirThread(items);

  return {
    format: "roughdraft-flavored-markdown",
    version: RFM_VERSION,
    items,
    diagnostics: validation.diagnostics,
    summary: {
      comments: items.filter((item) => item.kind === "comment").length,
      replies: items.filter((item) => item.kind === "reply").length,
      suggestions: items.filter((item) => item.kind === "suggestion").length,
      unresolved: items.filter((item) => item.status !== "resolved").length,
    },
  };
}

/** The comment or suggestion a thread starts from. */
export function findThreadRoot(
  item: RfmReviewItem,
  items: RfmReviewItem[],
): RfmReviewItem {
  const itemsById = new Map(items.map((entry) => [entry.id, entry]));
  const seen = new Set<RfmReviewItem>();
  let root = item;
  while (root.parentId && !seen.has(root)) {
    seen.add(root);
    // A reply to a missing id starts its own thread.
    root = itemsById.get(root.parentId) ?? root;
  }
  return root;
}

/**
 * Only the item a thread starts from is marked resolved in the file. Its
 * replies are settled with it, so they must not read as open feedback.
 */
function resolveRepliesWithTheirThread(items: RfmReviewItem[]): void {
  for (const item of items) {
    if (findThreadRoot(item, items).status === "resolved") {
      item.status = "resolved";
    }
  }
}

export function appendRoughdraftDocumentComment(
  markdown: string,
  options: AppendRoughdraftDocumentCommentOptions,
): string {
  const endmatter = parseRoughdraftEndmatter(markdown);
  const commentId = newCommentId(markdown, options.id);
  const comments = new Map(endmatter.comments);
  comments.set(commentId, {
    body: options.message,
    by: options.author ?? "user",
    at: options.at ?? new Date().toISOString(),
  });

  return writeRoughdraftEndmatter(markdown, {
    comments,
    suggestions: endmatter.suggestions,
  });
}

export function appendRoughdraftReply(
  markdown: string,
  options: AppendRoughdraftReplyOptions,
): string {
  const message = options.message.trim();
  if (!message) throw new Error("Reply text is empty.");

  const index = extractRoughdraftReviewIndex(markdown);
  const parent = index.items.find((item) => item.id === options.parentId);
  if (!parent) {
    throw new Error(`Review item not found: ${options.parentId}`);
  }

  // A resolved thread reads as settled, so a new reply in it would go unseen.
  const root = findThreadRoot(parent, index.items);
  if (root.status === "resolved") {
    throw new Error(
      `Thread ${root.id} is resolved, so a reply would not show as open feedback. Reopen it first by removing \`status\` and \`resolved\` from ${root.id} in the file, or with Reopen in Roughdraft.`,
    );
  }

  const endmatter = parseRoughdraftEndmatter(markdown);
  const parentSource = markdown.slice(parent.offset, parent.endOffset);
  const isReference = parentSource.includes(`{#${parent.id}}`);
  if (
    isReference &&
    !endmatter.comments.has(parent.id) &&
    !endmatter.suggestions.has(parent.id)
  ) {
    throw new Error(
      `${parent.id} has no readable details in the YAML at the end of the file. Run \`roughdraft doctor <file>\` to see what to fix, then reply again.`,
    );
  }

  // An overall comment, or a reply kept in YAML, has no place in the text to
  // reply beside. Next to an inline comment, a line break or a pipe would split
  // the paragraph or table row, and a reply would sort above any kept in YAML.
  const belongsInYaml =
    parentSource.includes(`id="${parent.id}"`) &&
    (endmatter.comments.size > 0 ||
      /[\r\n|]/.test(`${message}${options.author ?? ""}`));
  const replyId = newCommentId(markdown, options.id);
  if (isEndmatterBackedItem(markdown, parent) || belongsInYaml) {
    const comments = new Map(endmatter.comments);
    comments.set(replyId, {
      body: message,
      by: options.author ?? "AI",
      at: options.at ?? new Date().toISOString(),
      re: options.parentId,
    });
    return writeRoughdraftEndmatter(markdown, {
      comments,
      suggestions: endmatter.suggestions,
    });
  }

  const reply = `{>>${writeCommentText(message)}<<}${serializeMetadataAttributes(
    {
      id: replyId,
      by: options.author ?? "AI",
      at: options.at ?? new Date().toISOString(),
      re: options.parentId,
    },
  )}`;

  return `${markdown.slice(0, parent.endOffset)}${reply}${markdown.slice(parent.endOffset)}`;
}

/**
 * Marks an item resolved. A suggestion that is one part of an edit is resolved
 * with the rest of it, because the reader sees them as one.
 */
export function markRoughdraftResolved(
  markdown: string,
  options: MarkRoughdraftResolvedOptions,
): string {
  const { items } = extractRoughdraftReviewIndex(markdown);
  const target = items.find((item) => item.id === options.targetId);
  const editId = target?.with ?? options.targetId;
  const parts = items.filter(
    (item) => item.kind === "suggestion" && (item.with ?? item.id) === editId,
  );
  const targetIds = new Set([options.targetId, ...parts.map(({ id }) => id)]);
  return [...targetIds].reduce(
    (updated, targetId) => markItemResolved(updated, { ...options, targetId }),
    markdown,
  );
}

function markItemResolved(
  markdown: string,
  options: MarkRoughdraftResolvedOptions,
): string {
  // Inline details can't hold a line break: the whole comment would stop parsing.
  const summary = options.summary?.trim().replace(/\s+/g, " ");
  const index = extractRoughdraftReviewIndex(markdown);
  const target = index.items.find((item) => item.id === options.targetId);
  if (!target) {
    throw new Error(`Review item not found: ${options.targetId}`);
  }

  const endmatter = parseRoughdraftEndmatter(markdown);
  const endmatterKind = endmatter.comments.has(options.targetId)
    ? "comment"
    : endmatter.suggestions.has(options.targetId)
      ? "suggestion"
      : null;

  if (endmatterKind) {
    const comments = new Map(endmatter.comments);
    const suggestions = new Map(endmatter.suggestions);
    const map = endmatterKind === "comment" ? comments : suggestions;
    const current = map.get(options.targetId) ?? {};
    map.set(options.targetId, {
      ...current,
      status: "resolved",
      ...(summary ? { resolved: summary } : {}),
    });
    return writeRoughdraftEndmatter(markdown, { comments, suggestions });
  }

  const metadataStart = findCanonicalMetadataStart(markdown, target.endOffset);
  if (metadataStart === null) {
    throw new Error(
      `Review item has no canonical metadata: ${options.targetId}`,
    );
  }

  const metadata = parseCanonicalMetadata(markdown, metadataStart);
  if (!metadata) {
    throw new Error(`Review item has invalid metadata: ${options.targetId}`);
  }

  metadata.attrs.set("status", "resolved");
  if (summary) {
    metadata.attrs.set("resolved", summary);
  }

  // A pipe would end the table cell the comment is in, so the details move to
  // the YAML. The reference left behind sits before the YAML just written.
  if (summary?.includes("|")) {
    const { id: _id, ...details } = Object.fromEntries(metadata.attrs);
    const comments = new Map(endmatter.comments);
    const suggestions = new Map(endmatter.suggestions);
    const map = target.kind === "suggestion" ? suggestions : comments;
    map.set(target.id, details);
    const updated = writeRoughdraftEndmatter(markdown, {
      comments,
      suggestions,
    });
    return `${updated.slice(0, metadata.offset)}{#${target.id}}${updated.slice(metadata.endOffset)}`;
  }

  return `${markdown.slice(0, metadata.offset)}${serializeMetadataAttributes(
    Object.fromEntries(metadata.attrs),
  )}${markdown.slice(metadata.endOffset)}`;
}

function findCodeQuotes(
  code: string,
  quote: string,
): Array<{ start: number; end: number }> {
  const words = quote.split(/\s+/).filter(Boolean);
  if (words.length === 0) return [];

  const pattern = new RegExp(
    words
      .map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
      .join("\\s+"),
    "g",
  );
  const matches: Array<{ start: number; end: number }> = [];
  for (let match = pattern.exec(code); match; match = pattern.exec(code)) {
    matches.push({ start: match.index, end: match.index + match[0].length });
    // Matches can overlap, so that any selection can be told apart.
    pattern.lastIndex = match.index + 1;
  }
  return matches;
}

/** Where the quoted code is, or null if it has since been changed. */
export function findCodeQuote(
  code: string,
  { quote, occurrence }: CodeQuote,
): { start: number; end: number } | null {
  return findCodeQuotes(code, quote)[Number(occurrence ?? 1) - 1] ?? null;
}

/**
 * Describes a stretch of code so that `findCodeQuote` can find it again. The
 * quote is kept in an attribute, which can't hold a line break. Null if there
 * is nothing but whitespace to quote.
 */
export function createCodeQuote(
  code: string,
  start: number,
  end: number,
): CodeQuote | null {
  const selected = code.slice(start, end);
  const quote = selected.trim().replace(/\s+/g, " ");
  if (!quote) return null;

  const quoteStart = start + selected.search(/\S/);
  const index = findCodeQuotes(code, quote).findIndex(
    (match) => match.start === quoteStart,
  );
  return index > 0 ? { quote, occurrence: String(index + 1) } : { quote };
}

/** What may be a comment that an earlier version of the editor saved in a fence. */
export interface CommentInCode {
  id: string;
  /** The ids of the comment and any replies written beside it. */
  ids: string[];
  text: string;
  /** The code it's on. */
  code: string;
}

/** Fences in these languages hold examples of review markup, not comments. */
const markdownLanguagePattern = /^(?:md|markdown|mdx)$/i;

const noCommentsInCode: CommentInCode[] = [];

/**
 * Lists the markup inside fences that may be old comments. An example can look
 * exactly the same, so this is a question for the reader and never feedback.
 * The editor always wrote an id, author and time, and never used an id twice.
 */
export function findCommentsInCode(markdown: string): CommentInCode[] {
  if (!markdown.includes("==}{>>")) return noCommentsInCode;

  return locateCommentsInCode(markdown).map(({ comment }) => comment);
}

/** The comments the reader may move, and exactly where each one is written. */
function locateCommentsInCode(
  markdown: string,
  endmatter = parseRoughdraftEndmatter(markdown),
): Array<{ comment: CommentInCode; block: CodeBlock; offset: number }> {
  const isComplete = (comment: ParsedComment) => {
    const attrs = hydrateMetadataAttrs(comment.metadata, endmatter, "comment");
    return requiredMetadataAttributes.every((name) => attrs.get(name));
  };
  const found = findCodeBlocks(
    markdown,
    endmatter.offset ?? markdown.length,
  ).flatMap((block) => {
    if (markdownLanguagePattern.test(block.language)) return [];
    const source = markdown.slice(block.start, block.end);
    const { code, comments } = separateCommentsFromCode(source, (run) =>
      run.every(isComplete),
    );
    return comments.map((located) => {
      const [root] = located.run;
      const shown = asShownInEditor(code, located, block);
      return {
        comment: {
          id: commentId(root),
          ids: located.run.map(commentId),
          text: commentText(source, root),
          code: shown.code.slice(shown.start, shown.end),
        },
        block,
        offset: root.offset,
      };
    });
  });

  const uses = new Map<string, number>();
  for (const id of [
    ...extractRoughdraftReviewIndex(markdown).items.map((item) => item.id),
    ...found.flatMap(({ comment }) => comment.ids),
  ]) {
    uses.set(id, (uses.get(id) ?? 0) + 1);
  }
  return found.filter(({ comment }) =>
    comment.ids.every((id) => uses.get(id) === 1),
  );
}

/** A stretch of a block's code, and where it is in what the editor shows. */
function asShownInEditor(
  code: string,
  { start, end }: { start: number; end: number },
  { quoteDepth }: CodeBlock,
) {
  const shown = (source: string) => withoutQuoteMarkers(source, quoteDepth);
  return {
    code: shown(code),
    start: shown(code.slice(0, start)).length,
    end: shown(code.slice(0, end)).length,
  };
}

/** The comments right below a block that quote its code, with their replies. */
function commentsBelowCode(
  markdown: string,
  { afterOffset }: CodeBlock,
  endmatter: RoughdraftEndmatter,
): ParsedComment[] {
  const comments: ParsedComment[] = [];
  let offset = afterOffset;
  for (;;) {
    while (/[\s>]/.test(markdown[offset] ?? "")) offset += 1;
    const run = parseCommentRun(markdown, offset);
    const quotesCode = run.some((comment) =>
      hydrateMetadataAttrs(comment.metadata, endmatter, "comment").get("quote"),
    );
    if (!quotesCode) return comments;

    comments.push(...run);
    offset = run.at(-1)?.endOffset ?? offset;
  }
}

function commentId(comment: ParsedComment): string {
  return comment.metadata?.attrs.get("id") ?? "";
}

/**
 * Moves one of the comments from `findCommentsInCode` to below its fence, where
 * agents read it. Only do this when the reader has said it is a comment.
 */
export function moveCommentOutOfCode(markdown: string, id: string): string {
  const endmatter = parseRoughdraftEndmatter(markdown);
  // An example may use the same id, so go by where the comment is written.
  const located = locateCommentsInCode(markdown, endmatter).find(
    ({ comment }) => comment.id === id,
  );
  if (!located) return markdown;

  const { block, offset } = located;
  const source = markdown.slice(block.start, block.end);
  const { code, comments } = separateCommentsFromCode(
    source,
    ([root]) => root.offset === offset,
  );
  const [comment] = comments;
  if (!comment) return markdown;

  const [root, ...replies] = comment.run;
  const shown = asShownInEditor(code, comment, block);
  const quote = createCodeQuote(shown.code, shown.start, shown.end);
  const isReference = root.metadata?.kind === "reference";
  const below = requoteCommentsBelow(markdown, block, endmatter, (quote) =>
    quoteWithoutMarkup(markdown, block, comment, shown.code, quote),
  );
  const details = isReference
    ? `{#${id}}`
    : serializeMetadataAttributes({
        ...Object.fromEntries(root.metadata?.attrs ?? []),
        ...quote,
      });
  const closingLine = markdown.slice(block.end, block.afterOffset);
  // Older versions wrote a comment's own line breaks as they were typed.
  const onOneLine = (comment: ParsedComment) =>
    `{>>${writeCommentText(commentText(source, comment))}<<}`;
  const lineBreak = markdown.includes("\r\n") ? "\r\n" : "\n";
  const indent = closingLine.match(/^[ \t>]*/)?.[0] ?? "";
  const blankLine = `${indent.trimEnd()}${lineBreak}`;
  const rest = below.markdown;
  const moved = [
    markdown.slice(0, block.start),
    code,
    closingLine.replace(/\r?\n$/, ""),
    lineBreak,
    blankLine,
    `${indent}${onOneLine(root)}${details}`,
    ...replies.map(
      (reply) =>
        onOneLine(reply) + source.slice(reply.markerEndOffset, reply.endOffset),
    ),
    lineBreak,
    // Text right below would otherwise join the comment's paragraph.
    /^[ \t>]*[^\s>]/.test(rest) ? blankLine : "",
    rest,
  ].join("");

  const { entries } = below;
  if (isReference) {
    entries.set(id, { ...endmatter.comments.get(id), ...quote });
  }
  return entries.size > 0
    ? writeRoughdraftEndmatter(moved, {
        comments: new Map([...endmatter.comments, ...entries]),
        suggestions: endmatter.suggestions,
      })
    : moved;
}

/**
 * Updates the quotes of the comments already below a block. Returns the
 * Markdown after the block, and the YAML entries of those that keep it there.
 */
function requoteCommentsBelow(
  markdown: string,
  block: CodeBlock,
  endmatter: RoughdraftEndmatter,
  requote: (quote: CodeQuote) => CodeQuote | null,
): { markdown: string; entries: Map<string, YamlMetadataEntry> } {
  const entries = new Map<string, YamlMetadataEntry>();
  let updated = "";
  let offset = block.afterOffset;

  for (const { metadata } of commentsBelowCode(markdown, block, endmatter)) {
    const { quote, occurrence, ...details } = Object.fromEntries(
      hydrateMetadataAttrs(metadata, endmatter, "comment"),
    );
    if (!metadata || !quote) continue;

    const next = requote({ quote, occurrence });
    if (!next) continue;
    if (next.quote === quote && next.occurrence === occurrence) continue;

    if (metadata.kind === "reference") {
      const { occurrence: _, ...entry } =
        endmatter.comments.get(details.id ?? "") ?? {};
      entries.set(details.id ?? "", { ...entry, ...next });
    } else {
      updated += markdown.slice(offset, metadata.offset);
      updated += serializeMetadataAttributes({ ...details, ...next });
      offset = metadata.endOffset;
    }
  }

  return { markdown: updated + markdown.slice(offset), entries };
}

/**
 * Points a quote at the same code once one comment's markup is out of the
 * block. The markup can hold the quoted words too, so the count of matches
 * changes with it. Null if the quote isn't in the code.
 */
function quoteWithoutMarkup(
  markdown: string,
  block: CodeBlock,
  comment: { start: number; end: number; run: CommentRun },
  shownCode: string,
  quote: CodeQuote,
): CodeQuote | null {
  const source = markdown.slice(block.start, block.end);
  const shown = (text: string) => withoutQuoteMarkers(text, block.quoteDepth);
  const found = findCodeQuote(shown(source), quote);
  if (!found) return null;

  const opening = "{==".length;
  const markup = [
    [comment.start, comment.start + opening],
    [comment.end + opening, comment.run.at(-1)?.endOffset ?? 0],
  ].map((range) => range.map((at) => shown(source.slice(0, at)).length));
  const withoutMarkup = (position: number) =>
    markup.reduce(
      (moved, [start = 0, end = 0]) =>
        moved - Math.max(0, Math.min(position, end) - start),
      position,
    );
  return createCodeQuote(
    shownCode,
    withoutMarkup(found.start),
    withoutMarkup(found.end),
  );
}

function separateCommentsFromCode(
  source: string,
  isComment: (run: CommentRun) => boolean,
) {
  const comments: Array<{ start: number; end: number; run: CommentRun }> = [];
  let code = "";
  let offset = 0;

  for (;;) {
    const open = source.indexOf("{==", offset);
    const close = open === -1 ? -1 : source.indexOf("==}", open + 3);
    if (close === -1) break;

    const [root, ...replies] = parseCommentRun(source, close + 3);
    const run: CommentRun | null = root ? [root, ...replies] : null;
    if (!run || !isComment(run)) {
      code += source.slice(offset, open + 3);
      offset = open + 3;
      continue;
    }

    code += source.slice(offset, open);
    const start = code.length;
    code += source.slice(open + 3, close);
    comments.push({ start, end: code.length, run });
    offset = run.at(-1)?.endOffset ?? close + 3;
  }

  return { code: code + source.slice(offset), comments };
}

function createLineStarts(markdown: string): number[] {
  const lineStarts = [0];

  for (let index = 0; index < markdown.length; index += 1) {
    if (markdown[index] === "\n") {
      lineStarts.push(index + 1);
    }
  }

  return lineStarts;
}

function locationForOffset(
  lineStarts: readonly number[],
  offset: number,
): { line: number; column: number } {
  let low = 0;
  let high = lineStarts.length - 1;

  while (low <= high) {
    const middle = Math.floor((low + high) / 2);
    const lineStart = lineStarts[middle] ?? 0;
    const nextLineStart = lineStarts[middle + 1] ?? Number.POSITIVE_INFINITY;

    if (offset < lineStart) {
      high = middle - 1;
    } else if (offset >= nextLineStart) {
      low = middle + 1;
    } else {
      return {
        line: middle + 1,
        column: offset - lineStart + 1,
      };
    }
  }

  const lastLineStart = lineStarts[lineStarts.length - 1] ?? 0;
  return {
    line: lineStarts.length,
    column: offset - lastLineStart + 1,
  };
}

function isLineStart(markdown: string, offset: number): boolean {
  return offset === 0 || markdown[offset - 1] === "\n";
}

function nextLineOffset(markdown: string, offset: number): number {
  const nextNewline = markdown.indexOf("\n", offset);
  return nextNewline === -1 ? markdown.length : nextNewline + 1;
}

// A fence can sit in a list item or a quote, even on the line of its bullet.
const fenceOpenPattern =
  /^((?:[ \t>]|(?:[-*+]|\d{1,9}[.)])(?:[ \t]+\[[ xX]\])?(?=[ \t]))*)(?:(`{3,})([^`]*)|(~{3,})(.*))$/;
const fenceClosePattern = /^[ \t]*(`{3,}|~{3,})[ \t]*$/;

/**
 * Code as the editor shows it: without the `>` markers of the block quotes its
 * fence is in. Any further ones belong to the code.
 */
function withoutQuoteMarkers(source: string, quoteDepth: number): string {
  if (quoteDepth === 0) return source;
  const markers = new RegExp(`^(?:[ \\t]*>){1,${quoteDepth}}`, "gm");
  return source.replace(markers, "");
}

/** The fence that opens on this line, or the open one if this line closes it. */
function matchFence(
  markdown: string,
  offset: number,
  fence: FenceState | null,
): { fence: FenceState } | null {
  const lineEnd = nextLineOffset(markdown, offset);
  const line = markdown.slice(offset, lineEnd).replace(/\r?\n$/, "");

  if (fence) {
    const closing = withoutQuoteMarkers(line, fence.quoteDepth).match(
      fenceClosePattern,
    )?.[1];
    return closing?.startsWith(fence.marker.repeat(fence.length))
      ? { fence }
      : null;
  }

  const opening = line.match(fenceOpenPattern);
  if (!opening) return null;

  const [, prefix = "", backticks, backtickInfo, tildes, tildeInfo] = opening;
  const markerText = backticks ?? tildes ?? "";
  return {
    fence: {
      marker: markerText[0] as "`" | "~",
      length: markerText.length,
      language: (backtickInfo ?? tildeInfo ?? "").trim().split(/\s/)[0] ?? "",
      quoteDepth: prefix.split(">").length - 1,
    },
  };
}

function findCodeBlocks(markdown: string, endOffset: number): CodeBlock[] {
  const blocks: CodeBlock[] = [];
  let fence: FenceState | null = null;
  let start = 0;

  for (let offset = 0; offset < endOffset; ) {
    const nextLine = nextLineOffset(markdown, offset);
    const match = matchFence(markdown, offset, fence);
    if (match && fence) {
      blocks.push({
        language: fence.language,
        quoteDepth: fence.quoteDepth,
        start,
        end: offset,
        afterOffset: nextLine,
      });
      fence = null;
    } else if (match) {
      fence = match.fence;
      start = nextLine;
    }
    offset = nextLine;
  }

  return blocks;
}

/**
 * Where a paragraph, heading, list item or table row ends: at a blank line, or
 * one that starts something else. Anything right below a heading is new as well.
 */
const textBlockEndPattern =
  /\n(?=[ \t>]*(?:\r?\n|$|#{1,6}[ \t]|(?:[-*+]|\d{1,9}[.)])[ \t]|`{3}|~{3}|\|))/g;
const headingLinePattern =
  /^[ \t>]*(?:(?:[-*+]|\d{1,9}[.)])[ \t]+)*#{1,6}[ \t]/;
const tableRowPattern = /^[ \t>]*\|/;

/**
 * Skips the code span that starts here, or backticks that don't start one. As
 * in Markdown, a span ends at as many backticks as it starts with, and before
 * the end of its block. Null if there are no backticks, or they're escaped.
 */
function matchInlineCodeSpan(markdown: string, offset: number): number | null {
  if (markdown[offset] !== "`" || isEscaped(markdown, offset)) return null;

  let contentStart = offset;
  while (markdown[contentStart] === "`") contentStart += 1;
  const length = contentStart - offset;

  const blockEnd = textBlockEnd(markdown, offset);
  const runs = /`+/g;
  runs.lastIndex = contentStart;
  for (let run = runs.exec(markdown); run; run = runs.exec(markdown)) {
    if (run.index >= blockEnd) break;
    if (run[0].length === length) return run.index + length;
  }
  return contentStart;
}

function textBlockEnd(markdown: string, offset: number): number {
  const lineStart = markdown.lastIndexOf("\n", offset - 1) + 1;
  const line = markdown.slice(lineStart, offset);
  if (headingLinePattern.test(line)) return nextLineOffset(markdown, offset);
  if (tableRowPattern.test(line)) {
    // A cell ends at the next pipe, even one in code.
    for (let end = offset; end < markdown.length; end += 1) {
      if (markdown[end] === "\n") return end;
      if (markdown[end] === "|" && !isEscaped(markdown, end)) return end;
    }
    return markdown.length;
  }

  textBlockEndPattern.lastIndex = offset;
  return textBlockEndPattern.exec(markdown)?.index ?? markdown.length;
}

function isEscaped(markdown: string, offset: number): boolean {
  let start = offset;
  while (markdown[start - 1] === "\\") start -= 1;
  return (offset - start) % 2 === 1;
}

function parseComment(
  markdown: string,
  offset: number,
  addDiagnostic: (
    severity: RfmDiagnosticSeverity,
    code: string,
    message: string,
    offset: number,
  ) => void,
): ParsedComment | null {
  const close = markdown.indexOf("<<}", offset + 3);
  if (close === -1) {
    addDiagnostic(
      "error",
      "unclosed-comment",
      "Comment marker is missing closing `<<}`.",
      offset,
    );
    return null;
  }

  const metadata = parseMetadata(markdown, close + 3, true, addDiagnostic);

  return {
    content: markdown.slice(offset + 3, close),
    metadata,
    offset,
    markerEndOffset: close + 3,
    endOffset: metadata?.endOffset ?? close + 3,
  };
}

/** What a comment says, however its line breaks are written in `source`. */
function commentText(source: string, comment: ParsedComment): string {
  return readCommentText(
    unindentCommentLines(comment.content, source.slice(0, comment.offset)),
  );
}

/** The comments written one straight after another from `offset` on. */
function parseCommentRun(markdown: string, offset: number): ParsedComment[] {
  const run: ParsedComment[] = [];
  let nextOffset = offset;
  while (markdown.startsWith("{>>", nextOffset)) {
    const parsed = parseComment(markdown, nextOffset, () => {});
    if (!parsed) break;
    run.push(parsed);
    nextOffset = parsed.endOffset;
  }
  return run;
}

function parseSuggestion(
  markdown: string,
  offset: number,
  addDiagnostic: (
    severity: RfmDiagnosticSeverity,
    code: string,
    message: string,
    offset: number,
  ) => void,
): ParsedSuggestion | null {
  const addition = parseWrappedMarker(markdown, offset, "{++", "++}");
  if (addition) {
    const metadata = parseMetadata(
      markdown,
      addition.endOffset,
      false,
      addDiagnostic,
    );
    return {
      suggestionKind: "addition",
      text: markdown.slice(offset + 3, addition.endOffset - 3),
      metadata,
      offset,
      markerEndOffset: addition.endOffset,
      endOffset: metadata?.endOffset ?? addition.endOffset,
    };
  }
  if (markdown.startsWith("{++", offset)) {
    addDiagnostic(
      "error",
      "unclosed-addition",
      "Addition marker is missing closing `++}`.",
      offset,
    );
    return null;
  }

  const deletion = parseWrappedMarker(markdown, offset, "{--", "--}");
  if (deletion) {
    const metadata = parseMetadata(
      markdown,
      deletion.endOffset,
      false,
      addDiagnostic,
    );
    const text = markdown.slice(offset + 3, deletion.endOffset - 3);
    return {
      suggestionKind: "deletion",
      text,
      originalText: text,
      metadata,
      offset,
      markerEndOffset: deletion.endOffset,
      endOffset: metadata?.endOffset ?? deletion.endOffset,
    };
  }
  if (markdown.startsWith("{--", offset)) {
    addDiagnostic(
      "error",
      "unclosed-deletion",
      "Deletion marker is missing closing `--}`.",
      offset,
    );
    return null;
  }

  if (markdown.startsWith("{~~", offset)) {
    const separator = markdown.indexOf("~>", offset + 3);
    const close =
      separator === -1 ? -1 : markdown.indexOf("~~}", separator + 2);

    if (separator === -1 || close === -1) {
      addDiagnostic(
        "error",
        "unclosed-substitution",
        "Substitution marker is missing `~>` or closing `~~}`.",
        offset,
      );
      return null;
    }

    const endOffset = close + 3;
    const metadata = parseMetadata(markdown, endOffset, false, addDiagnostic);
    return {
      suggestionKind: "substitution",
      text: markdown.slice(separator + 2, close),
      originalText: markdown.slice(offset + 3, separator),
      replacementText: markdown.slice(separator + 2, close),
      metadata,
      offset,
      markerEndOffset: endOffset,
      endOffset: metadata?.endOffset ?? endOffset,
    };
  }

  return null;
}

/**
 * The suggestions inside commented text, and any comments beside them. Stops at
 * the end of the highlight, so nothing opened inside can close after it.
 */
function parseHighlightedFeedback(
  markdown: string,
  start: number,
  end: number,
  addDiagnostic: Parameters<typeof parseComment>[2],
): Array<ParsedComment | ParsedSuggestion> {
  const text = markdown.slice(0, end);
  const items: Array<ParsedComment | ParsedSuggestion> = [];
  let offset = start;

  while (offset < end) {
    const codeSpanEnd = matchInlineCodeSpan(text, offset);
    if (codeSpanEnd !== null) {
      offset = codeSpanEnd;
      continue;
    }

    const item = text.startsWith("{>>", offset)
      ? parseComment(text, offset, addDiagnostic)
      : parseSuggestion(text, offset, addDiagnostic);
    if (item) items.push(item);
    offset = item?.endOffset ?? offset + 1;
  }

  return items;
}

function parseWrappedMarker(
  markdown: string,
  offset: number,
  open: string,
  close: string,
): { endOffset: number } | null {
  if (!markdown.startsWith(open, offset)) return null;

  const closeOffset = markdown.indexOf(close, offset + open.length);
  return closeOffset === -1 ? null : { endOffset: closeOffset + close.length };
}

function parseMetadata(
  markdown: string,
  offset: number,
  allowLegacy: boolean,
  addDiagnostic: (
    severity: RfmDiagnosticSeverity,
    code: string,
    message: string,
    offset: number,
  ) => void,
): Metadata | null {
  if (allowLegacy && markdown.startsWith("{@", offset)) {
    const close = markdown.indexOf("@}", offset + 2);
    if (close === -1) {
      addDiagnostic(
        "error",
        "invalid-metadata-syntax",
        "Legacy metadata is missing closing `@}`.",
        offset,
      );
      return null;
    }

    return {
      attrs: parseLegacyAttributes(markdown.slice(offset + 2, close)),
      kind: "legacy",
      offset,
      endOffset: close + 2,
    };
  }

  if (markdown[offset] !== "{") return null;

  const reference = parseIdReference(markdown, offset);
  if (reference) {
    return reference;
  }

  const parsed = parseCanonicalMetadata(markdown, offset);
  if (parsed) return parsed;

  if (looksLikeMetadata(markdown, offset)) {
    addDiagnostic(
      "error",
      "invalid-metadata-syntax",
      "Metadata must use a compact reference such as `{#c1}` backed by final YAML endmatter, or a valid compatibility attribute block.",
      offset,
    );
  }

  return null;
}

function parseIdReference(markdown: string, offset: number): Metadata | null {
  const match = markdown.slice(offset).match(/^\{#([A-Za-z][A-Za-z0-9_-]*)\}/);
  if (!match) return null;

  return {
    attrs: new Map([["id", match[1] ?? ""]]),
    kind: "reference",
    offset,
    endOffset: offset + match[0].length,
  };
}

/**
 * Whether two highlights with this between them are one stretch of text, split
 * only by a tag such as `</b>`, and not in separate paragraphs, items or cells.
 */
function isWithinText(between: string): boolean {
  return /^(?:<\/?(?!(?:p|div|h[1-6]|li|[uo]l|d[ltd]|t[rdh])\b)[^<>]*>)*$/i.test(
    between,
  );
}

/**
 * The references right after a highlight. Each continues a comment that started
 * in an earlier one, across an HTML tag or the edge of another comment.
 */
function parseHighlightReferences(
  markdown: string,
  offset: number,
): Metadata[] {
  const references: Metadata[] = [];
  let reference = parseIdReference(markdown, offset);
  while (reference) {
    references.push(reference);
    reference = parseIdReference(markdown, reference.endOffset);
  }
  return references;
}

function parseCanonicalMetadata(
  markdown: string,
  offset: number,
): Metadata | null {
  let cursor = offset + 1;
  const attrs = new Map<string, string>();
  let sawAttribute = false;

  while (cursor < markdown.length) {
    cursor = skipSpaces(markdown, cursor);

    if (markdown[cursor] === "}") {
      if (!sawAttribute) return null;
      return {
        attrs,
        kind: "canonical",
        offset,
        endOffset: cursor + 1,
      };
    }

    const nameStart = cursor;
    while (
      cursor < markdown.length &&
      /[A-Za-z0-9_-]/.test(markdown[cursor] ?? "")
    ) {
      cursor += 1;
    }
    const name = markdown.slice(nameStart, cursor);
    if (!attributeNamePattern.test(name) || markdown[cursor] !== "=") {
      return null;
    }
    cursor += 1;

    if (markdown[cursor] !== '"') return null;
    cursor += 1;

    let value = "";
    while (cursor < markdown.length) {
      const character = markdown[cursor];
      if (character === "\\") {
        const next = markdown[cursor + 1];
        if (next === undefined) return null;
        value += next;
        cursor += 2;
        continue;
      }

      if (character === '"') {
        cursor += 1;
        attrs.set(name, value);
        sawAttribute = true;
        break;
      }

      if (character === "\n" || character === "\r") return null;
      value += character;
      cursor += 1;
    }

    if (!attrs.has(name)) return null;
  }

  return null;
}

function parseLegacyAttributes(metadata: string): Map<string, string> {
  const attrs = new Map<string, string>();

  for (const part of metadata.split(";")) {
    const [rawKey, ...valueParts] = part.split(":");
    const key = rawKey?.trim();
    const value = valueParts.join(":").trim();
    if (!key || !value) continue;
    attrs.set(key, value);
  }

  return attrs;
}

function parseRoughdraftEndmatter(markdown: string): RoughdraftEndmatter {
  const empty: RoughdraftEndmatter = {
    comments: new Map(),
    suggestions: new Map(),
    data: null,
    raw: null,
    offset: null,
    diagnostics: [],
  };
  const match = findFinalYamlEndmatter(markdown);
  if (!match) return empty;

  let parsed: unknown;
  try {
    parsed = parseYaml(match.yaml);
  } catch (error) {
    if (!match.raw.includes("{#")) return empty;

    return {
      ...empty,
      raw: match.raw,
      offset: match.offset,
      diagnostics: [
        {
          code: "invalid-endmatter-yaml",
          message: `YAML endmatter could not be parsed: ${error instanceof Error ? error.message : String(error)}`,
          offset: match.offset,
        },
      ],
    };
  }

  if (!isPlainObject(parsed)) return empty;
  const hasRoughdraftKeys = "comments" in parsed || "suggestions" in parsed;
  if (!hasRoughdraftKeys) return empty;
  const body = markdown.slice(0, match.offset);
  if (
    !body.includes("{#") &&
    !hasDocumentLevelComment(parsed) &&
    !repliesToInlineComment(parsed, body)
  ) {
    return empty;
  }

  return {
    comments: readEndmatterEntries(parsed.comments),
    suggestions: readEndmatterEntries(parsed.suggestions),
    data: parsed,
    raw: match.raw,
    offset: match.offset,
    diagnostics: [],
  };
}

function hasDocumentLevelComment(parsed: Record<string, unknown>): boolean {
  const comments = readEndmatterEntries(parsed.comments);
  for (const entry of comments.values()) {
    if (
      typeof entry.body === "string" &&
      typeof entry.by === "string" &&
      typeof entry.at === "string" &&
      !entry.re
    ) {
      return true;
    }
  }

  return false;
}

/** Documents from the editor keep `id="c1"` inline, and agents reply in YAML. */
function repliesToInlineComment(
  parsed: Record<string, unknown>,
  body: string,
): boolean {
  return [...readEndmatterEntries(parsed.comments).values()].some(
    ({ re }) => typeof re === "string" && body.includes(`id="${re}"`),
  );
}

function findFinalYamlEndmatter(
  markdown: string,
): { raw: string; yaml: string; offset: number } | null {
  const matches = [...markdown.matchAll(/\n---[ \t]*\r?\n/g)];
  const last = matches.at(-1);
  if (!last || last.index === undefined) return null;

  const raw = markdown.slice(last.index);
  return {
    raw,
    yaml: raw.replace(/^\n---[ \t]*\r?\n/, ""),
    offset: last.index,
  };
}

function readEndmatterEntries(value: unknown): Map<string, YamlMetadataEntry> {
  const entries = new Map<string, YamlMetadataEntry>();
  if (!isPlainObject(value)) return entries;

  for (const [id, entry] of Object.entries(value)) {
    if (!isPlainObject(entry)) continue;
    entries.set(id, entry as YamlMetadataEntry);
  }

  return entries;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function hydrateMetadataAttrs(
  metadata: Metadata | null,
  endmatter: RoughdraftEndmatter,
  kind: "comment" | "suggestion",
): Map<string, string> {
  const attrs = new Map(metadata?.attrs ?? []);
  if (metadata?.kind !== "reference") return attrs;

  const id = attrs.get("id");
  const entry =
    kind === "comment"
      ? endmatter.comments.get(id ?? "")
      : endmatter.suggestions.get(id ?? "");
  if (!entry) return attrs;

  for (const [key, value] of Object.entries(entry)) {
    if (typeof value === "string") {
      attrs.set(key, value);
    } else if (key === "occurrence" && typeof value === "number") {
      attrs.set(key, String(value));
    }
  }
  if (id) attrs.set("id", id);
  return attrs;
}

function validateEndmatterEntry(
  id: string,
  entry: YamlMetadataEntry,
  offset: number,
  addDiagnostic: (
    severity: RfmDiagnosticSeverity,
    code: string,
    message: string,
    offset: number,
  ) => void,
  isReply: boolean,
): void {
  for (const attribute of ["by", "at"] as const) {
    if (typeof entry[attribute] !== "string" || !entry[attribute]) {
      addDiagnostic(
        "error",
        `missing-endmatter-${attribute}`,
        `Missing required YAML endmatter attribute \`${attribute}\` for \`${id}\`.`,
        offset,
      );
    }
  }

  if (typeof entry.at === "string" && !isValidDateTime(entry.at)) {
    addDiagnostic(
      "error",
      "invalid-endmatter-at",
      `YAML endmatter attribute \`at\` for \`${id}\` must be an ISO 8601 date-time.`,
      offset,
    );
  }

  if (isReply && !entry.re) {
    addDiagnostic(
      "error",
      "missing-reply-target",
      `YAML endmatter reply \`${id}\` must include \`re\`.`,
      offset,
    );
  }
}

function writeRoughdraftEndmatter(
  markdown: string,
  endmatter: {
    comments: Map<string, YamlMetadataEntry>;
    suggestions: Map<string, YamlMetadataEntry>;
  },
): string {
  const existing = parseRoughdraftEndmatter(markdown);
  // Without data, whatever follows the last divider isn't review YAML. Keep it.
  const documentText =
    existing.data === null || existing.offset === null
      ? markdown
      : markdown.slice(0, existing.offset);
  const body = documentText.replace(/\s*$/, "\n");
  const data: Record<string, unknown> = { ...(existing.data ?? {}) };
  if (endmatter.comments.size > 0) {
    data.comments = Object.fromEntries(endmatter.comments);
  } else {
    delete data.comments;
  }
  if (endmatter.suggestions.size > 0) {
    data.suggestions = Object.fromEntries(endmatter.suggestions);
  } else {
    delete data.suggestions;
  }

  return `${body}\n---\n${stringifyYaml(data)}`;
}

function isEndmatterBackedItem(markdown: string, item: RfmReviewItem): boolean {
  // An item written only in the YAML takes up no room in the text.
  if (item.offset === item.endOffset) return true;
  return markdown.slice(item.offset, item.endOffset).includes(`{#${item.id}}`);
}

function skipSpaces(markdown: string, offset: number): number {
  let cursor = offset;
  while (markdown[cursor] === " " || markdown[cursor] === "\t") {
    cursor += 1;
  }
  return cursor;
}

function looksLikeMetadata(markdown: string, offset: number): boolean {
  const close = markdown.indexOf("}", offset + 1);
  if (close === -1) return false;

  const content = markdown.slice(offset + 1, close);
  return /\b(?:id|by|at|re)\b/.test(content);
}

function serializeMetadataAttributes(attrs: Record<string, string>): string {
  return `{${Object.entries(attrs)
    .map(([key, value]) => `${key}="${escapeMetadataAttributeValue(value)}"`)
    .join(" ")}}`;
}

function escapeMetadataAttributeValue(value: string): string {
  return value.replaceAll("\\", "\\\\").replaceAll('"', '\\"');
}

/** The id of the comment or suggestion whose thread `itemId` belongs to. */
export function findRoughdraftThreadId(
  markdown: string,
  itemId: string,
): string {
  const { items } = extractRoughdraftReviewIndex(markdown);
  const item = items.find((entry) => entry.id === itemId);
  if (!item) throw new Error(`Review item not found: ${itemId}`);
  return findThreadRoot(item, items).id;
}

/** The next free `c` id, for callers that report the id they wrote. */
export function nextRoughdraftCommentId(markdown: string): string {
  return nextId("c", findReviewIds(markdown));
}

/** Every id a new comment has to stay clear of. */
function findReviewIds(markdown: string): string[] {
  const { comments, suggestions } = parseRoughdraftEndmatter(markdown);
  return [
    ...extractRoughdraftReviewIndex(markdown).items.map((item) => item.id),
    ...comments.keys(),
    ...suggestions.keys(),
    // Free for now, but taken again if the reader moves one of these.
    ...findCommentsInCode(markdown).flatMap((comment) => comment.ids),
  ];
}

/** The id for a new comment. One in use would replace the comment that has it. */
function newCommentId(markdown: string, requestedId?: string): string {
  const ids = findReviewIds(markdown);
  if (requestedId === undefined) return nextId("c", ids);
  if (ids.includes(requestedId)) {
    throw new Error(`The id ${requestedId} is already in use in this file.`);
  }
  return requestedId;
}

function findCanonicalMetadataStart(
  markdown: string,
  itemEndOffset: number,
): number | null {
  let cursor = itemEndOffset - 1;

  while (cursor >= 0) {
    if (markdown[cursor] !== "{") {
      cursor -= 1;
      continue;
    }

    const parsed = parseCanonicalMetadata(markdown, cursor);
    if (parsed?.endOffset === itemEndOffset) {
      return cursor;
    }

    cursor -= 1;
  }

  return null;
}

function isValidDateTime(value: string): boolean {
  return dateTimePattern.test(value) && !Number.isNaN(Date.parse(value));
}
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import {
  readCommentText,
  unindentCommentLines,
  writeCommentText,
} from "./comment-text.js";
import { nextId } from "./ids.js";
