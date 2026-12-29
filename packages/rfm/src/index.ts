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
  parentId: string | null;
  author: string | null;
  createdAt: string | null;
  status: string | null;
  text: string;
  originalText?: string;
  replacementText?: string;
  anchorText?: string;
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

const CRITICMARKUP_CLOSE_DELIMITER_PATTERN = /<<}|\+\+}|--}|~~}|==}/;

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
}

interface ParsedComment {
  content: string;
  metadata: Metadata | null;
  offset: number;
  markerEndOffset: number;
  endOffset: number;
}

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

      let nextOffset = end + 3;
      let anchoredComments = 0;
      while (markdown.startsWith("{>>", nextOffset)) {
        const parsed = parseComment(markdown, nextOffset, addDiagnostic);
        if (!parsed) break;
        summary.comments += 1;
        anchoredComments += 1;
        validateMetadata(parsed.metadata, "comment", nextOffset);
        nextOffset = parsed.endOffset;
      }

      offset = anchoredComments > 0 ? nextOffset : end + 3;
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

  const addComment = (parsed: ParsedComment, anchorText?: string) => {
    const attrs = hydrateMetadataAttrs(parsed.metadata, endmatter, "comment");
    const id = attrs.get("id") ?? `comment-${parsed.offset.toString()}`;
    const parentId = attrs.get("re") ?? null;

    items.push({
      id,
      kind: parentId ? "reply" : "comment",
      parentId,
      author: attrs.get("by") ?? null,
      createdAt: attrs.get("at") ?? null,
      status: attrs.get("status") ?? null,
      text: readCommentText(
        unindentCommentLines(parsed.content, markdown.slice(0, parsed.offset)),
      ),
      anchorText,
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
        offset += 3;
        continue;
      }

      const anchorText = markdown.slice(offset + 3, end);
      for (const item of parseHighlightedFeedback(
        markdown,
        offset + 3,
        end,
        noopDiagnostic,
      )) {
        if ("suggestionKind" in item) addSuggestion(item);
        else addComment(item);
      }

      let nextOffset = end + 3;
      let anchoredComments = 0;
      while (markdown.startsWith("{>>", nextOffset)) {
        const parsed = parseComment(markdown, nextOffset, noopDiagnostic);
        if (!parsed) break;
        addComment(parsed, anchorText);
        anchoredComments += 1;
        nextOffset = parsed.endOffset;
      }

      // A highlight can continue a thread across an HTML tag. The comment
      // itself stays at its original offset for replies and resolution.
      if (!anchoredComments) {
        let ref = parseIdReference(markdown, nextOffset);
        while (ref) {
          const id = ref.attrs.get("id");
          const thread = items.find(
            (item) => item.id === id && item.kind === "comment",
          );
          if (thread?.anchorText === undefined) break;
          thread.anchorText += anchorText;
          nextOffset = ref.endOffset;
          ref = parseIdReference(markdown, nextOffset);
        }
      }
      offset = nextOffset;
      continue;
    }

    if (markdown.startsWith("{>>", offset)) {
      const parsed = parseComment(markdown, offset, noopDiagnostic);
      if (parsed) {
        addComment(parsed);
        offset = parsed.endOffset;
        continue;
      }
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
function findThreadRoot(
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
  assertSafeCommentBodyText(options.message);

  const index = extractRoughdraftReviewIndex(markdown);
  const endmatter = parseRoughdraftEndmatter(markdown);
  const commentId = options.id ?? nextCommentId(index.items);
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
  assertSafeCommentBodyText(message);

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
  if (isEndmatterBackedItem(markdown, parent) || belongsInYaml) {
    const replyId = options.id ?? nextCommentId(index.items);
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
      id: options.id ?? nextCommentId(index.items),
      by: options.author ?? "AI",
      at: options.at ?? new Date().toISOString(),
      re: options.parentId,
    },
  )}`;

  return `${markdown.slice(0, parent.endOffset)}${reply}${markdown.slice(parent.endOffset)}`;
}

function assertSafeCommentBodyText(message: string): void {
  const match = message.match(CRITICMARKUP_CLOSE_DELIMITER_PATTERN);
  if (!match) return;

  throw new Error(
    `Reply text contains CriticMarkup close delimiter "${match[0]}". Rewrite the reply without raw CriticMarkup delimiters.`,
  );
}

export function markRoughdraftResolved(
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

function matchFence(
  markdown: string,
  offset: number,
  fence: FenceState | null,
): { fence: FenceState } | null {
  const lineEnd = nextLineOffset(markdown, offset);
  const line = markdown.slice(offset, lineEnd).replace(/\r?\n$/, "");
  const match = line.match(/^[ \t]{0,3}(`{3,}|~{3,})/);
  if (!match) return null;

  const markerText = match[1] ?? "";
  const marker = markerText[0] as "`" | "~";

  if (!fence) {
    return {
      fence: {
        marker,
        length: markerText.length,
      },
    };
  }

  if (fence.marker !== marker || markerText.length < fence.length) {
    return null;
  }

  return { fence };
}

function matchInlineCodeSpan(markdown: string, offset: number): number | null {
  if (markdown[offset] !== "`") return null;

  let length = 1;
  while (markdown[offset + length] === "`") {
    length += 1;
  }

  const closing = markdown.indexOf("`".repeat(length), offset + length);
  return closing === -1 ? null : closing + length;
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
  return nextCommentId(extractRoughdraftReviewIndex(markdown).items);
}

function nextCommentId(items: RfmReviewItem[]): string {
  let maxId = 0;

  for (const item of items) {
    const match = item.id.match(/^c(\d+)$/);
    if (!match) continue;

    const parsed = Number.parseInt(match[1] ?? "0", 10);
    maxId = Math.max(maxId, parsed);
  }

  return `c${maxId + 1}`;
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
