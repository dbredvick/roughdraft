import {
  Fragment,
  type Mark as ProseMirrorMark,
  type Node as ProseMirrorNode,
  type Slice,
} from "@tiptap/pm/model";
import { TextSelection, type Transaction } from "@tiptap/pm/state";
import type { Editor } from "@tiptap/react";
import { EditorContent, useEditor, useEditorState } from "@tiptap/react";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";

import { CommentDock } from "./CommentDock";
import { CommentEditorList } from "./CommentEditorList";
import {
  type CommentInCode,
  findCommentsInCode,
  moveCommentOutOfCode,
} from "../../rfm/src/index";
import {
  type CriticChangeAttrs,
  type CriticComment,
  createCriticChange,
  createCriticComment,
  criticMarkdownHasReviewRail,
  criticMarkdownToEditorState,
  getCommentDescendantIds,
  withResolved,
} from "./critic-markup";
import { DocumentReviewRail } from "./DocumentReviewRail";
import {
  getDocumentThreads,
  getPreferredCommentId,
  getResolvedThreadCommentIds,
  getVisibleAnchorRect,
  isInDocumentThread,
  parseCommentIds,
} from "./document-comments";
import { DocumentThreadList } from "./DocumentThreadList";
import { EditorContextMenu } from "./EditorContextMenu";
import {
  commentHighlightPluginKey,
  createEditorExtensions,
  criticChangeHighlightPluginKey,
  isReviewable,
  SUGGESTED_PARAGRAPH_SENTINEL,
  revealInDetails,
  selectsText,
  touchesCode,
} from "./editor-extensions";
import { keepInPlace } from "./lib/keep-in-place";
import { cn } from "./lib/utils";
import { MarkdownCodeEditor } from "./MarkdownCodeEditor";
import { buildLocationForLinkedMarkdownDocument } from "./app-navigation";
import { toHtml } from "./markdown";
import { CommentsInCodeNotice } from "./CommentsInCodeNotice";
import { SuggestionHint, type SuggestionHintTarget } from "./SuggestionHint";
import { createSourcePreservingSerializer } from "./source-preserving-markdown";
import {
  type CriticChangeRailItem,
  DraftSuggestionEditor,
  type DraftSuggestionState,
  SuggestionThread,
} from "./SuggestionThread";
import {
  MarkdownFileConflictError,
  type Page,
  type StorageBackend,
} from "./storage";
import { createDraftRecovery, DraftRecoveryDialog } from "./DraftRecovery";
import { useCommentAnchorLayout } from "./useCommentAnchorLayout";
import { useReviewLayoutShiftAnimation } from "./useReviewLayoutShiftAnimation";

export type DocumentSaveState = "saved" | "unsaved" | "saving" | "error";

export type ManualSaveResult =
  | { status: "saved" }
  | { status: "blocked" }
  | { status: "error"; error: unknown };

export interface DocumentSaveController {
  getMarkdown: () => string;
  flushSave: () => Promise<ManualSaveResult>;
}

type EditorViewMode = "rich-text" | "code";
export type DocumentInteractionMode = "viewing" | "suggesting" | "editing";

interface PageCardProps {
  page: Page;
  activeDocumentPath?: string | null;
  selected?: boolean;
  layout?: "default" | "embedded-demo";
  focusRequestKey?: string | null;
  onSave: (id: string, content: string) => Promise<void>;
  onSaveStateChange?: (state: DocumentSaveState) => void;
  editorViewMode?: EditorViewMode;
  interactionMode?: DocumentInteractionMode;
  backend: StorageBackend;
  onEditorReady?: (editor: Editor | null) => void;
  onCommentRailPresenceChange?: (hasCommentRailSpace: boolean) => void;
  onDirtyStateChange?: (isDirty: boolean) => void;
  onLocalContentChange?: (markdown: string) => void;
  onSaveControllerChange?: (controller: DocumentSaveController | null) => void;
  onPauseAutosave?: () => void;
  saveBlocked?: boolean;
  forceResetKey?: string | null;
}

interface PageCardEditorSurfaceProps {
  page: Page;
  activeDocumentPath: string | null;
  selected: boolean;
  layout: "default" | "embedded-demo";
  focusRequestKey: string | null;
  onSave: (id: string, content: string) => Promise<void>;
  onSaveStateChange: (state: DocumentSaveState) => void;
  editorViewMode: EditorViewMode;
  interactionMode: DocumentInteractionMode;
  backend: StorageBackend;
  onEditorReady?: (editor: Editor | null) => void;
  onCommentRailPresenceChange?: (hasCommentRailSpace: boolean) => void;
  onDirtyStateChange?: (isDirty: boolean) => void;
  onLocalContentChange?: (markdown: string) => void;
  onSaveControllerChange?: (controller: DocumentSaveController | null) => void;
  onPauseAutosave?: () => void;
  saveBlocked?: boolean;
  forceResetKey?: string | null;
}

interface RichTextEditorSurfaceProps {
  page: Page;
  activeDocumentPath: string | null;
  selected: boolean;
  layout: "default" | "embedded-demo";
  focusRequestKey: string | null;
  sourceMarkdown: string;
  onMarkdownChange: (serialize: () => string) => void;
  interactionMode: DocumentInteractionMode;
  backend: StorageBackend;
  onEditorReady?: (editor: Editor | null) => void;
  onCommentRailPresenceChange?: (hasCommentRailSpace: boolean) => void;
  commentsInCode: CommentInCode[];
  showCommentsInCode: boolean;
  onMoveCommentOutOfCode: (commentId: string) => void;
  onDismissCommentsInCode: () => void;
}

interface CodeEditorSurfaceProps {
  markdown: string;
  hasCommentRailSpace: boolean;
  interactionMode: DocumentInteractionMode;
  layout: "default" | "embedded-demo";
  onMarkdownChange: (markdown: string) => void;
}

/** What a draft shows of the document: the text it replaces, or its place. */
function getDraftSourceText(
  doc: ProseMirrorNode,
  { type, from, to }: Pick<DraftSuggestionState, "type" | "from" | "to">,
) {
  if (type === "replacement") return doc.textBetween(from, to, "\n");
  const before = doc.textBetween(Math.max(1, from - 24), from, " ");
  const after = doc.textBetween(
    from,
    Math.min(doc.content.size, from + 24),
    " ",
  );
  return `${before}▮${after}`.trim();
}

/** Stands in for an image, so offsets in the text match the document's. */
const IMAGE_CHARACTER = "\ufffc";

function areCommentIdListsEqual(
  current: string[] | null | undefined,
  next: string[] | null | undefined,
) {
  if (!current || !next) return current === next;
  if (current.length !== next.length) return false;
  return current.every((commentId, index) => commentId === next[index]);
}

function getSelectionCommentIds(editor: Editor | null): string[] {
  if (!editor) return [];

  const directAttributes = editor.getAttributes("commentRef").commentIds;

  if (Array.isArray(directAttributes) && directAttributes.length > 0) {
    return directAttributes;
  }

  const { from, to, empty, $from } = editor.state.selection;
  const commentIds = new Set<string>();

  if (empty) {
    for (const mark of $from.marks()) {
      if (mark.type.name !== "commentRef") continue;

      for (const commentId of mark.attrs.commentIds ?? []) {
        commentIds.add(commentId);
      }
    }
  } else {
    editor.state.doc.nodesBetween(from, to, (node) => {
      if (!isReviewable(node)) return;

      for (const mark of node.marks) {
        if (mark.type.name !== "commentRef") continue;

        for (const commentId of mark.attrs.commentIds ?? []) {
          commentIds.add(commentId);
        }
      }
    });
  }

  return [...commentIds];
}

function getSelectionCriticChangeIds(editor: Editor | null): string[] {
  if (!editor) return [];

  const directChangeId = editor.getAttributes("criticChange").changeId;

  if (typeof directChangeId === "string" && directChangeId.length > 0) {
    return [directChangeId];
  }

  const { from, to, empty, $from } = editor.state.selection;
  const changeIds = new Set<string>();

  if (empty) {
    for (const mark of $from.marks()) {
      if (mark.type.name !== "criticChange") continue;
      if (typeof mark.attrs.changeId === "string") {
        changeIds.add(mark.attrs.changeId);
      }
    }
  } else {
    editor.state.doc.nodesBetween(from, to, (node) => {
      if (!isReviewable(node)) return;

      for (const mark of node.marks) {
        if (mark.type.name !== "criticChange") continue;
        if (typeof mark.attrs.changeId === "string") {
          changeIds.add(mark.attrs.changeId);
        }
      }
    });
  }

  return [...changeIds];
}

function getPreferredCriticChangeId(
  changeIds: string[],
  currentChangeId: string | null,
): string | null {
  if (currentChangeId && changeIds.includes(currentChangeId)) {
    return currentChangeId;
  }

  return changeIds[0] ?? null;
}

function findMarkedRange(
  editor: Editor | null,
  isMatch: (mark: ProseMirrorMark) => boolean,
) {
  if (!editor) return null;

  let from: number | null = null;
  let to: number | null = null;

  editor.state.doc.descendants((node, pos) => {
    if (!isReviewable(node) || !node.marks.some(isMatch)) return;

    from ??= pos;
    to = pos + node.nodeSize;
  });

  if (from == null || to == null) return null;

  return { from, to };
}

function findCommentRange(editor: Editor | null, commentId: string) {
  return findMarkedRange(
    editor,
    (mark) =>
      mark.type.name === "commentRef" &&
      Array.isArray(mark.attrs.commentIds) &&
      mark.attrs.commentIds.includes(commentId),
  );
}

function findCommentAnchorElement(editor: Editor | null, commentId: string) {
  if (!editor) return null;

  const anchors = editor.view.dom.querySelectorAll<HTMLElement>(
    ".comment-anchor[data-comment-ids]",
  );

  return (
    [...anchors].find((anchor) =>
      parseCommentIds(anchor.dataset.commentIds).includes(commentId),
    ) ?? null
  );
}

function findCriticChangeElement(editor: Editor | null, changeId: string) {
  const elements = editor?.view.dom.querySelectorAll<HTMLElement>(
    ".critic-change[data-critic-change-id]",
  );

  return (
    [...(elements ?? [])].find(
      (element) => element.dataset.criticChangeId === changeId,
    ) ?? null
  );
}

function getAnchorCommentIds(
  editor: Editor | null,
  commentId: string,
): string[] {
  const anchorElement = findCommentAnchorElement(editor, commentId);
  if (!anchorElement) return [];
  return parseCommentIds(anchorElement.dataset.commentIds);
}

function addCommentIdsToAnchor(
  editor: Editor | null,
  anchorCommentId: string,
  commentIdsToAdd: string[],
): string[] | null {
  if (!editor) return null;

  const commentMarkType = editor.state.schema.marks.commentRef;
  const anchorCommentIds = getAnchorCommentIds(editor, anchorCommentId);
  const nextCommentIds = [
    ...new Set([...anchorCommentIds, ...commentIdsToAdd]),
  ];
  if (!commentMarkType || anchorCommentIds.length === 0) return null;

  let found = false;
  const tr = editor.state.tr;

  editor.state.doc.descendants((node, pos) => {
    if (!isReviewable(node)) return;

    const mark = node.marks.find(
      (candidate) =>
        candidate.type === commentMarkType &&
        Array.isArray(candidate.attrs.commentIds) &&
        candidate.attrs.commentIds.includes(anchorCommentId),
    );

    if (!mark) return;

    found = true;

    const from = pos;
    const to = pos + node.nodeSize;
    tr.removeMark(from, to, commentMarkType);
    tr.addMark(
      from,
      to,
      commentMarkType.create({ ...mark.attrs, commentIds: nextCommentIds }),
    );
  });

  if (!found) return null;

  editor.view.dispatch(tr);
  return nextCommentIds;
}

function getDocumentCriticChanges(
  doc: ProseMirrorNode,
): Array<Pick<CriticChangeAttrs, "changeId">> {
  const changes = new Map<string, Pick<CriticChangeAttrs, "changeId">>();

  doc.descendants((node) => {
    if (!isReviewable(node)) return;

    for (const mark of node.marks) {
      if (mark.type.name !== "criticChange") continue;
      if (typeof mark.attrs.changeId !== "string") continue;

      changes.set(mark.attrs.changeId, { changeId: mark.attrs.changeId });
    }
  });

  return [...changes.values()];
}

function getReusableSuggestionInputMark(
  doc: ProseMirrorNode,
  position: number,
): ProseMirrorMark | null {
  const markType = doc.type.schema.marks.criticChange;
  if (!markType) return null;

  const isReusableSuggestionMark = (mark: ProseMirrorMark) =>
    mark.type === markType &&
    (mark.attrs.kind === "addition" || mark.attrs.kind === "substitution-new");
  const $position = doc.resolve(position);
  const previousMark = $position.nodeBefore?.marks.find(
    isReusableSuggestionMark,
  );

  if (previousMark) return previousMark;

  return $position.nodeAfter?.marks.find(isReusableSuggestionMark) ?? null;
}

/** Keep suggested input inside the HTML element being edited. */
function suggestionTags(
  doc: ProseMirrorNode,
  from: number,
  to: number,
  change: ProseMirrorMark,
) {
  const start = doc.resolve(from);
  const end = doc.resolve(to);
  if (!start.sameParent(end)) return [];
  const before = start.nodeBefore?.marks ?? [];
  const after = end.nodeAfter?.marks ?? [];
  if (from === to) {
    // Continuing a replacement at the end of a link still belongs to it.
    for (const marks of [before, after]) {
      if (change.isInSet(marks)) return marks.filter((m) => m.attrs.sourceTag);
    }
    return before.filter((m) => m.attrs.sourceTag && m.isInSet(after));
  }

  let tags = (start.nodeAfter?.marks ?? []).filter(
    (m) => m.attrs.sourceTag && (m.isInSet(before) || m.isInSet(after)),
  );
  if (tags.length) {
    doc.nodesBetween(from, to, (node) => {
      if (node.isInline) tags = tags.filter((m) => m.isInSet(node.marks));
    });
  }
  return tags;
}

function getReusableSuggestionDeletionMark(
  doc: ProseMirrorNode,
  from: number,
  to: number,
): ProseMirrorMark | null {
  const markType = doc.type.schema.marks.criticChange;
  if (!markType) return null;

  const isReusableDeletionMark = (mark: ProseMirrorMark) =>
    mark.type === markType && mark.attrs.kind === "deletion";
  const beforeRange = doc
    .resolve(from)
    .nodeBefore?.marks.find(isReusableDeletionMark);

  if (beforeRange) return beforeRange;

  return doc.resolve(to).nodeAfter?.marks.find(isReusableDeletionMark) ?? null;
}

// Suggested additions can be removed outright. The author's words stay in
// the document, marked as a deletion or as the old side of a replacement.
function suggestionSegments(doc: ProseMirrorNode, from: number, to: number) {
  const segments: { from: number; to: number; isAddition: boolean }[] = [];
  const criticMark = doc.type.schema.marks.criticChange;
  doc.nodesBetween(from, to, (node, pos) => {
    if (!isReviewable(node)) return;
    const start = Math.max(pos, from);
    const end = Math.min(pos + node.nodeSize, to);
    if (start >= end) return;
    const isAddition = node.marks.some(
      (mark) =>
        mark.type === criticMark &&
        (mark.attrs.kind === "addition" ||
          mark.attrs.kind === "substitution-new"),
    );
    const prev = segments.at(-1);
    if (prev && prev.isAddition === isAddition && prev.to === start) {
      prev.to = end;
    } else {
      segments.push({ from: start, to: end, isAddition });
    }
  });
  return segments;
}

function suggestDeletion(tr: Transaction, from: number, to: number) {
  const segments = suggestionSegments(tr.doc, from, to);
  // Work backwards so deleting an addition doesn't shift the next range.
  for (const segment of segments.reverse()) {
    if (segment.isAddition) {
      tr.delete(segment.from, segment.to);
    } else {
      const mark =
        getReusableSuggestionDeletionMark(tr.doc, segment.from, segment.to) ??
        tr.doc.type.schema.marks.criticChange.create(
          createCriticChange("deletion", undefined, {
            existingChanges: getDocumentCriticChanges(tr.doc),
          }),
        );
      tr.addMark(segment.from, segment.to, mark);
    }
  }
}

function suggestInput(
  tr: Transaction,
  from: number,
  to: number,
  nodes: ProseMirrorNode[],
) {
  const { doc } = tr;
  const criticMark = doc.type.schema.marks.criticChange;
  let position = from;
  let mark: ProseMirrorMark | null = null;
  if (from !== to) {
    const segments = suggestionSegments(doc, from, to);
    const replacement = segments.some((segment) => !segment.isAddition)
      ? createCriticChange("substitution-old", undefined, {
          existingChanges: getDocumentCriticChanges(doc),
        })
      : null;
    for (const segment of segments.reverse()) {
      if (segment.isAddition) {
        tr.delete(segment.from, segment.to);
      } else if (replacement) {
        tr.addMark(segment.from, segment.to, criticMark.create(replacement));
      }
    }
    if (replacement) {
      position = tr.mapping.map(to, -1);
      mark = criticMark.create({ ...replacement, kind: "substitution-new" });
    }
  }

  insertSuggestedContent(
    tr,
    position,
    nodes,
    mark ?? getReusableSuggestionInputMark(doc, position),
    { doc, from, to },
  );
}

function insertSuggestedContent(
  tr: Transaction,
  position: number,
  nodes: ProseMirrorNode[],
  mark?: ProseMirrorMark | null,
  range = { doc: tr.doc, from: position, to: position },
) {
  const { doc } = tr;
  const inputMark =
    mark ??
    doc.type.schema.marks.criticChange.create(
      createCriticChange("addition", undefined, {
        existingChanges: getDocumentCriticChanges(doc),
      }),
    );
  // Replacements inherit tags from the original selection. Drops use the
  // mapped insertion point after any deletion in the same transaction.
  const tags = suggestionTags(range.doc, range.from, range.to, inputMark);
  const content = Fragment.from(
    nodes.map((node) => {
      let marks = inputMark.addToSet(node.marks);
      for (const tag of tags) {
        if (!tag.type.isInSet(marks)) marks = tag.addToSet(marks);
      }
      return node.mark(marks);
    }),
  );
  tr.insert(position, content);
  tr.setSelection(TextSelection.create(tr.doc, position + content.size));
}

function getDocumentCriticChangeRailItems(
  editor: Editor | null,
  comments: ReadonlyMap<string, CriticComment>,
): CriticChangeRailItem[] {
  if (!editor) return [];

  const changes = new Map<string, CriticChangeRailItem>();
  const anchors = new Map<
    string,
    {
      anchorTop: number;
      anchorBottom: number;
    }
  >();
  let editorElement: HTMLElement;

  try {
    editorElement = editor.view.dom as HTMLElement;
  } catch {
    return [];
  }

  const changeElements = editorElement.querySelectorAll<HTMLElement>(
    ".critic-change[data-critic-change-id]",
  );
  const editorRect = editorElement.getBoundingClientRect();

  for (const element of changeElements) {
    const changeId = element.dataset.criticChangeId;
    if (!changeId) continue;

    const rect = getVisibleAnchorRect(element);
    const existing = anchors.get(changeId);
    const anchorTop = rect.top - editorRect.top;
    const anchorBottom = rect.bottom - editorRect.top;

    if (existing) {
      existing.anchorTop = Math.min(existing.anchorTop, anchorTop);
      existing.anchorBottom = Math.max(existing.anchorBottom, anchorBottom);
    } else {
      anchors.set(changeId, {
        anchorTop,
        anchorBottom,
      });
    }
  }

  editor.state.doc.descendants((node) => {
    if (!isReviewable(node)) return;

    const changeMark = node.marks.find(
      (mark) =>
        mark.type.name === "criticChange" &&
        typeof mark.attrs.changeId === "string",
    );
    if (!changeMark) return;

    const change = changeMark.attrs as CriticChangeAttrs;
    const changeId = change.changeId;
    const kind =
      change.kind === "substitution-new" ? "substitution-old" : change.kind;
    const existing =
      changes.get(changeId) ??
      ({
        changeId,
        change,
        kind,
        oldText: "",
        newText: "",
        commentIds: [],
        anchorTop: anchors.get(changeId)?.anchorTop ?? 0,
        anchorBottom: anchors.get(changeId)?.anchorBottom ?? 24,
      } satisfies CriticChangeRailItem);

    existing.change = {
      ...change,
      kind,
    };
    existing.kind = kind;

    const text = node.textContent || node.attrs.alt || "Image";
    if (change.kind === "addition" || change.kind === "substitution-new") {
      existing.newText += text;
    } else {
      existing.oldText += text;
    }

    for (const mark of node.marks) {
      if (mark.type.name !== "commentRef") continue;
      if (!Array.isArray(mark.attrs.commentIds)) continue;

      existing.commentIds = [
        ...new Set([...existing.commentIds, ...mark.attrs.commentIds]),
      ];
    }

    changes.set(changeId, existing);
  });

  for (const change of changes.values()) {
    const rootCommentIds = [...comments.values()]
      .filter((comment) => comment.parentCommentId === change.changeId)
      .map((comment) => comment.id);
    const descendantIds = rootCommentIds.flatMap((commentId) =>
      getCommentDescendantIds(commentId, comments),
    );

    change.commentIds = [
      ...new Set([...change.commentIds, ...rootCommentIds, ...descendantIds]),
    ];
  }

  return [...changes.values()].sort(
    (left, right) => left.anchorTop - right.anchorTop,
  );
}

function getCriticChangeRange(editor: Editor | null, changeId: string) {
  return findMarkedRange(
    editor,
    (mark) =>
      mark.type.name === "criticChange" && mark.attrs.changeId === changeId,
  );
}

/**
 * What a slice cut or copied from the editor adds to a line. Links, formatting
 * and images come along, but not the comments and suggestions on the original.
 */
function getPastedContent(slice: Slice): ProseMirrorNode[] {
  const content: ProseMirrorNode[] = [];

  slice.content.descendants((node) => {
    const { schema, spec } = node.type;
    if (
      content.length > 0 &&
      (node.isTextblock || (node.isBlock && node.isLeaf))
    )
      content.push(schema.text("\n\n"));

    if (isReviewable(node)) {
      content.push(
        node.mark(
          node.marks.filter(
            ({ type }) =>
              type.name !== "commentRef" && type.name !== "criticChange",
          ),
        ),
      );
      return;
    }

    const text = spec.toText?.({ node });
    if (text) content.push(schema.text(text));
  });

  return content;
}

function addCommentIdsToCriticChange(
  editor: Editor | null,
  changeId: string,
  commentIdsToAdd: string[],
) {
  if (!editor) return false;

  const commentMarkType = editor.state.schema.marks.commentRef;
  if (!commentMarkType) return false;

  let found = false;
  const tr = editor.state.tr;

  editor.state.doc.descendants((node, pos) => {
    if (!isReviewable(node)) return;

    const hasChange = node.marks.some(
      (mark) =>
        mark.type.name === "criticChange" && mark.attrs.changeId === changeId,
    );
    if (!hasChange) return;

    found = true;
    const existingMark = node.marks.find(
      (mark) => mark.type === commentMarkType,
    );
    const existingCommentIds = Array.isArray(existingMark?.attrs.commentIds)
      ? existingMark.attrs.commentIds
      : [];
    const nextCommentIds = [
      ...new Set([...existingCommentIds, ...commentIdsToAdd]),
    ];
    const from = pos;
    const to = pos + node.nodeSize;

    if (existingMark) {
      tr.removeMark(from, to, commentMarkType);
    }
    tr.addMark(
      from,
      to,
      commentMarkType.create({ commentIds: nextCommentIds }),
    );
  });

  if (!found) return false;

  editor.view.dispatch(tr);
  return true;
}

function setCriticChangeResolved(
  editor: Editor,
  changeId: string,
  resolved: boolean,
) {
  const tr = editor.state.tr;

  editor.state.doc.descendants((node, pos) => {
    for (const mark of isReviewable(node) ? node.marks : []) {
      if (mark.type.name !== "criticChange") continue;
      if (mark.attrs.changeId !== changeId) continue;

      // Adding a mark replaces the one of the same type already there.
      tr.addMark(
        pos,
        pos + node.nodeSize,
        mark.type.create({
          ...mark.attrs,
          extraMetadata: withResolved(mark.attrs.extraMetadata, resolved),
        }),
      );
    }
  });

  editor.view.dispatch(tr);
}

export function shouldDismissCommentThread(target: EventTarget | null) {
  if (!(target instanceof Element)) return true;

  return !target.closest(
    '[data-comment-thread-container="true"], [data-suggestion-thread-container="true"], .comment-anchor[data-comment-ids], .critic-change[data-critic-change-id]',
  );
}

const RichTextEditorSurface = memo(function RichTextEditorSurface({
  page,
  activeDocumentPath,
  selected,
  layout,
  focusRequestKey,
  sourceMarkdown,
  onMarkdownChange,
  interactionMode,
  backend,
  onEditorReady,
  onCommentRailPresenceChange,
  commentsInCode,
  showCommentsInCode,
  onMoveCommentOutOfCode,
  onDismissCommentsInCode,
}: RichTextEditorSurfaceProps) {
  const editorRef = useRef<Editor | null>(null);
  const criticChangeFrameRef = useRef<number | null>(null);
  const interactionModeRef = useRef<DocumentInteractionMode>(interactionMode);
  const commentsRef = useRef<Map<string, CriticComment>>(new Map());
  const suppressNextMarkdownUpdateRef = useRef(false);
  const lastFocusRequestKeyRef = useRef<string | null>(null);
  const selectedCommentIdRef = useRef<string | null>(null);
  const selectedChangeIdRef = useRef<string | null>(null);
  const [selectedCommentId, setSelectedCommentId] = useState<string | null>(
    null,
  );
  const [hoveredCommentId, setHoveredCommentId] = useState<string | null>(null);
  const [selectedChangeId, setSelectedChangeId] = useState<string | null>(null);
  const [hoveredChangeId, setHoveredChangeId] = useState<string | null>(null);
  const [criticChanges, setCriticChanges] = useState<CriticChangeRailItem[]>(
    [],
  );
  const [draftSuggestion, setDraftSuggestion] =
    useState<DraftSuggestionState | null>(null);
  const [pendingFocusCommentId, setPendingFocusCommentId] = useState<
    string | null
  >(null);
  const [newCommentDraftIds, setNewCommentDraftIds] = useState<string[]>([]);
  const [commentDockDismissed, setCommentDockDismissed] = useState(false);
  // The suggestion shown in the dock. Not always the selected one: typing a
  // suggestion selects it, and its card would cover what's being typed.
  const [dockedChangeId, setDockedChangeId] = useState<string | null>(null);
  const cursorMovedByEditRef = useRef(false);
  const [suggestionHint, setSuggestionHint] =
    useState<SuggestionHintTarget | null>(null);
  const hideSuggestionHint = useCallback(() => setSuggestionHint(null), []);

  const resolveFileUrl = useCallback(
    (path: string) => backend.resolveFileUrl(path),
    [backend],
  );
  const resolveLinkUrl = useCallback(
    (path: string) =>
      buildLocationForLinkedMarkdownDocument({
        projectPath: backend.info.projectPath,
        currentDocumentPath: activeDocumentPath,
        href: path,
      }),
    [activeDocumentPath, backend],
  );

  const parsedContent = useMemo(
    () =>
      criticMarkdownToEditorState(sourceMarkdown, {
        resolveFileUrl,
        resolveLinkUrl,
      }),
    [resolveFileUrl, resolveLinkUrl, sourceMarkdown],
  );
  const [comments, setComments] = useState<Map<string, CriticComment>>(
    () => parsedContent.comments,
  );
  const serializeEditor = useMemo(
    () => createSourcePreservingSerializer(sourceMarkdown, parsedContent),
    [parsedContent, sourceMarkdown],
  );

  useEffect(() => {
    commentsRef.current = comments;
  }, [comments]);

  useEffect(() => {
    interactionModeRef.current = interactionMode;
    setSuggestionHint(null);
  }, [interactionMode]);

  // A document's first suggestion needs the room while it's still being written.
  const hasReviewRail =
    comments.size > 0 || criticChanges.length > 0 || draftSuggestion !== null;

  useEffect(() => {
    onCommentRailPresenceChange?.(hasReviewRail);
  }, [hasReviewRail, onCommentRailPresenceChange]);

  /** Comments whose ids a new one can't take, shown in the rail or not. */
  const getExistingComments = useCallback(
    () => [
      ...commentsRef.current.values(),
      ...commentsInCode.flatMap(({ ids }) => ids.map((id) => ({ id }))),
    ],
    [commentsInCode],
  );

  const emitMarkdownChange = useCallback(
    (nextComments = commentsRef.current) => {
      // Hold the immutable document and comments from this edit. Reading the
      // live editor later could include an unsubmitted comment or a new file.
      const doc = editorRef.current?.state.doc;
      if (!doc) return;
      onMarkdownChange(() => serializeEditor(doc.toJSON(), nextComments));
    },
    [onMarkdownChange, serializeEditor],
  );

  const insertFiles = useCallback(
    async (files: File[]) => {
      const currentEditor = editorRef.current;
      if (!currentEditor || files.length === 0) return;

      const assets = await Promise.all(
        files.map((file) => backend.saveAsset(file)),
      );
      if (currentEditor.isDestroyed || interactionModeRef.current !== "editing")
        return;
      const markdown = assets
        .map((asset, index) => {
          const file = files[index];
          if (asset.mimeType.startsWith("image/")) {
            return `![${file?.name || "Image"}](${asset.markdownPath})`;
          }
          return `[${file?.name || "Attachment"}](${asset.markdownPath})`;
        })
        .join("\n\n");

      currentEditor
        .chain()
        .focus()
        .insertContent(
          toHtml(markdown, {
            resolveFileUrl,
            resolveLinkUrl,
          }),
        )
        .run();
    },
    [backend, resolveFileUrl, resolveLinkUrl],
  );

  function handleAttachments(files: FileList | undefined, position?: number) {
    if (!files?.length) return false;
    if (interactionModeRef.current === "suggesting") {
      setSuggestionHint({ kind: "attachment", position });
    } else if (interactionModeRef.current === "editing") {
      void insertFiles(Array.from(files));
    }
    return true;
  }

  const refreshCriticChangesNow = useCallback(() => {
    if (criticChangeFrameRef.current != null) {
      cancelAnimationFrame(criticChangeFrameRef.current);
      criticChangeFrameRef.current = null;
    }

    setCriticChanges(
      getDocumentCriticChangeRailItems(editorRef.current, commentsRef.current),
    );
  }, []);

  const refreshCriticChanges = useCallback(() => {
    if (criticChangeFrameRef.current != null) {
      cancelAnimationFrame(criticChangeFrameRef.current);
    }

    criticChangeFrameRef.current = requestAnimationFrame(
      refreshCriticChangesNow,
    );
  }, [refreshCriticChangesNow]);

  useEffect(() => {
    return () => {
      if (criticChangeFrameRef.current != null) {
        cancelAnimationFrame(criticChangeFrameRef.current);
      }
    };
  }, []);

  const editor = useEditor(
    {
      extensions: createEditorExtensions("Start writing..."),
      content: parsedContent.doc,
      immediatelyRender: false,
      shouldRerenderOnTransaction: false,
      editorProps: {
        attributes: {
          class: "tiptap min-h-[70vh]",
        },
        handleDOMEvents: {
          cut: (view, event) => {
            if (interactionModeRef.current !== "suggesting") return false;

            const { selection } = view.state;
            if (selection.empty) return false;
            if (touchesCode(view.state.doc, selection)) {
              event.preventDefault();
              setSuggestionHint({ kind: "code" });
              return true;
            }

            event.preventDefault();
            const { dom, text } = view.serializeForClipboard(
              selection.content(),
            );
            event.clipboardData?.setData("text/html", dom.innerHTML);
            event.clipboardData?.setData("text/plain", text);

            const tr = view.state.tr;
            suggestDeletion(tr, selection.from, selection.to);
            view.dispatch(tr.scrollIntoView());
            return true;
          },
        },
        handleDrop: (view, event, slice, moved) => {
          const target = view.posAtCoords({
            left: event.clientX,
            top: event.clientY,
          })?.pos;
          if (handleAttachments(event.dataTransfer?.files, target)) return true;
          if (interactionModeRef.current !== "suggesting") return false;
          if (target === undefined) return true;

          const { doc, selection } = view.state;
          const dropsInCode = touchesCode(doc, { from: target, to: target });
          if (dropsInCode || (moved && touchesCode(doc, selection))) {
            event.preventDefault();
            // The hint opens at the cursor, so bring it to the code.
            if (dropsInCode) {
              view.dispatch(
                view.state.tr.setSelection(TextSelection.create(doc, target)),
              );
            }
            view.focus();
            setSuggestionHint({ kind: "code" });
            return true;
          }

          // A move is a cut and paste in one undoable transaction.
          if (moved && target >= selection.from && target <= selection.to)
            return true;
          const pasted = getPastedContent(slice);
          if (!pasted.length || !doc.resolve(target).parent.inlineContent)
            return true;
          const tr = view.state.tr;
          if (moved) suggestDeletion(tr, selection.from, selection.to);
          const position = tr.mapping.map(target);
          // A drop stays independently reviewable even beside another addition.
          insertSuggestedContent(tr, position, pasted);
          view.dispatch(tr.scrollIntoView());
          view.focus();
          return true;
        },
        handlePaste: (view, event, slice) => {
          if (handleAttachments(event.clipboardData?.files)) return true;
          if (interactionModeRef.current !== "suggesting") return false;
          if (touchesCode(view.state.doc, view.state.selection)) {
            event.preventDefault();
            setSuggestionHint({ kind: "code" });
            return true;
          }

          const text = event.clipboardData?.getData("text/plain");
          const isFromEditor = event.clipboardData
            ?.getData("text/html")
            .includes("data-pm-slice");
          const pasted =
            isFromEditor || !text
              ? getPastedContent(slice)
              : [view.state.schema.text(text)];
          if (pasted.length === 0) return true;

          event.preventDefault();
          const { selection, tr } = view.state;
          suggestInput(tr, selection.from, selection.to, pasted);
          view.dispatch(tr.scrollIntoView());
          return true;
        },
        handleTextInput: (view, from, to, text) => {
          if (interactionModeRef.current !== "suggesting") return false;
          if (!text) return false;
          if (touchesCode(view.state.doc, { from, to })) {
            setSuggestionHint({ kind: "code" });
            return true;
          }

          const tr = view.state.tr;
          suggestInput(tr, from, to, [view.state.schema.text(text)]);
          view.dispatch(tr.scrollIntoView());
          return true;
        },
        handleKeyDown: (view, event) => {
          if (interactionModeRef.current !== "suggesting") return false;

          if (
            ["Enter", "Backspace", "Delete"].includes(event.key) &&
            touchesCode(view.state.doc, view.state.selection)
          ) {
            event.preventDefault();
            setSuggestionHint({ kind: "code" });
            return true;
          }

          if (event.key === "Enter") {
            event.preventDefault();

            const { selection } = view.state;
            if (!selection.empty) return true;

            const $from = selection.$from;
            if (!$from.parent.isTextblock) return true;
            if ($from.parentOffset !== $from.parent.content.size) return true;

            const change = createCriticChange("addition", undefined, {
              existingChanges: getDocumentCriticChanges(view.state.doc),
            });
            const mark = view.state.schema.marks.criticChange.create(change);
            // A details block has one heading, so what follows it is body text.
            const tr = view.state.tr.split(
              selection.from,
              1,
              $from.parent.type.name === "detailsSummary"
                ? [{ type: view.state.schema.nodes.paragraph }]
                : undefined,
            );
            const insertPos = tr.selection.from;

            tr.insert(
              insertPos,
              view.state.schema.text(SUGGESTED_PARAGRAPH_SENTINEL, [mark]),
            );
            tr.setSelection(
              TextSelection.create(
                tr.doc,
                insertPos + SUGGESTED_PARAGRAPH_SENTINEL.length,
              ),
            );
            tr.scrollIntoView();
            view.dispatch(tr);
            return true;
          }

          if (event.key !== "Backspace" && event.key !== "Delete") return false;

          const { selection } = view.state;
          let from = selection.from;
          let to = selection.to;

          if (selection.empty) {
            const $pos = view.state.doc.resolve(selection.from);
            const blockStart = $pos.start($pos.depth);
            const blockEnd = $pos.end($pos.depth);

            if (event.key === "Backspace") {
              if (event.ctrlKey || event.altKey) {
                // One character for each position, so lengths are distances.
                const textBefore = view.state.doc.textBetween(
                  blockStart,
                  selection.from,
                  undefined,
                  IMAGE_CHARACTER,
                );
                const match = textBefore.match(/\S+\s*$/);
                from = match
                  ? selection.from - match[0].length
                  : Math.max(blockStart, selection.from - 1);
              } else {
                from = Math.max(blockStart, selection.from - 1);
              }
            } else {
              if (event.ctrlKey || event.altKey) {
                const textAfter = view.state.doc.textBetween(
                  selection.to,
                  blockEnd,
                  undefined,
                  IMAGE_CHARACTER,
                );
                const match = textAfter.match(/^\s*\S+/);
                to = match
                  ? selection.to + match[0].length
                  : Math.min(blockEnd, selection.to + 1);
              } else {
                to = Math.min(blockEnd, selection.to + 1);
              }
            }
          }

          if (from === to) {
            event.preventDefault();
            return true;
          }

          event.preventDefault();

          const tr = view.state.tr;
          suggestDeletion(tr, from, to);

          const basePos = event.key === "Backspace" ? from : to;
          const mappedPos = tr.mapping.map(basePos, -1);
          tr.setSelection(TextSelection.create(tr.doc, mappedPos));
          tr.scrollIntoView();

          view.dispatch(tr);
          return true;
        },
      },
      onCreate: ({ editor: currentEditor }) => {
        currentEditor.on("detailsToggle", refreshCriticChanges);
      },
      onTransaction: ({ transaction }) => {
        if (!transaction.docChanged) {
          if (transaction.selectionSet) cursorMovedByEditRef.current = false;
          return;
        }
        cursorMovedByEditRef.current = true;
        // The document can be edited while a suggestion is being written. Keep
        // showing what it will replace, or where it goes if that's deleted.
        const { mapping, doc } = transaction;
        setDraftSuggestion((current) => {
          if (!current) return current;
          const from = mapping.map(current.from, 1);
          const to = Math.max(from, mapping.map(current.to, -1));
          const type = from === to ? "insertion" : current.type;
          const sourceText = getDraftSourceText(doc, { type, from, to });
          return { ...current, type, from, to, sourceText };
        });
      },
      onUpdate: ({ transaction }) => {
        if (suppressNextMarkdownUpdateRef.current) {
          suppressNextMarkdownUpdateRef.current = false;
          return;
        }

        // Tiptap can append its trailing paragraph on a selection-only
        // transaction. Opening a file must not mark it dirty.
        if (!transaction.docChanged) return;
        emitMarkdownChange();
        refreshCriticChanges();
      },
    },
    [page.id],
  );

  editorRef.current = editor;
  selectedCommentIdRef.current = selectedCommentId;
  selectedChangeIdRef.current = selectedChangeId;

  useEffect(() => {
    editor?.setEditable(interactionMode !== "viewing", false);
  }, [editor, interactionMode]);

  const activeCommentIds =
    useEditorState({
      editor,
      selector: ({ editor: currentEditor }) =>
        getSelectionCommentIds(currentEditor),
      equalityFn: areCommentIdListsEqual,
    }) ?? [];
  const activeChangeIds =
    useEditorState({
      editor,
      selector: ({ editor: currentEditor }) =>
        getSelectionCriticChangeIds(currentEditor),
      equalityFn: areCommentIdListsEqual,
    }) ?? [];

  const { commentGroups, contentHeight, measureLayout, measureLayoutNow } =
    useCommentAnchorLayout(editor, comments.size > 0);

  useEffect(() => {
    onEditorReady?.(editor);

    return () => {
      onEditorReady?.(null);
    };
  }, [editor, onEditorReady]);

  useEffect(() => {
    setSelectedCommentId((current) =>
      getPreferredCommentId(activeCommentIds, current),
    );
    setCommentDockDismissed(false);
  }, [activeCommentIds]);

  useEffect(() => {
    setSelectedChangeId((current) =>
      getPreferredCriticChangeId(activeChangeIds, current),
    );
    const editing = cursorMovedByEditRef.current;
    setDockedChangeId((current) =>
      editing && !(current && activeChangeIds.includes(current))
        ? null
        : getPreferredCriticChangeId(activeChangeIds, current),
    );
  }, [activeChangeIds]);

  useEffect(() => {
    if (!editor) return;

    commentsRef.current = parsedContent.comments;
    setComments(parsedContent.comments);
    setSelectedCommentId(null);
    setHoveredCommentId(null);
    setSelectedChangeId(null);
    setHoveredChangeId(null);
    setDockedChangeId(null);
    setDraftSuggestion(null);
    setPendingFocusCommentId(null);

    const nextDoc = parsedContent.doc;
    if (JSON.stringify(editor.getJSON()) !== JSON.stringify(nextDoc)) {
      editor.commands.setContent(nextDoc, { emitUpdate: false });
    }

    refreshCriticChanges();
  }, [editor, parsedContent, refreshCriticChanges]);

  useEffect(() => {
    if (!editor || !selected || !focusRequestKey) return;
    if (lastFocusRequestKeyRef.current === focusRequestKey) return;
    lastFocusRequestKeyRef.current = focusRequestKey;

    requestAnimationFrame(() => {
      editor.chain().focus("end").run();
    });
  }, [editor, focusRequestKey, selected]);

  useEffect(() => {
    if (selectedCommentId && !comments.has(selectedCommentId)) {
      setSelectedCommentId(null);
    }

    if (hoveredCommentId && !comments.has(hoveredCommentId)) {
      setHoveredCommentId(null);
    }
    refreshCriticChanges();
  }, [comments, hoveredCommentId, refreshCriticChanges, selectedCommentId]);

  useEffect(() => {
    if (!editor) return;

    const effectiveHoveredCommentId = selectedCommentId
      ? hoveredCommentId
      : null;

    editor.view.dispatch(
      editor.state.tr.setMeta(commentHighlightPluginKey, {
        selectedCommentId,
        hoveredCommentId: effectiveHoveredCommentId,
        resolvedCommentIds: getResolvedThreadCommentIds(comments),
      }),
    );
  }, [comments, editor, hoveredCommentId, selectedCommentId]);

  useEffect(() => {
    if (!editor) return;

    const effectiveHoveredChangeId = selectedChangeId ? hoveredChangeId : null;

    editor.view.dispatch(
      editor.state.tr.setMeta(criticChangeHighlightPluginKey, {
        selectedChangeId,
        hoveredChangeId: effectiveHoveredChangeId,
      }),
    );
  }, [editor, hoveredChangeId, selectedChangeId]);

  useEffect(() => {
    if (!editor) return;

    // Listens on the editor because highlights come and go with comments and
    // suggestions.
    const editorElement = editor.view.dom;
    const getCommentIdsAt = (target: EventTarget | null) =>
      target instanceof Element
        ? parseCommentIds(
            target.closest<HTMLElement>(".comment-anchor[data-comment-ids]")
              ?.dataset.commentIds,
          )
        : [];
    const getChangeIdAt = (target: EventTarget | null) =>
      (target instanceof Element &&
        target.closest<HTMLElement>(".critic-change[data-critic-change-id]")
          ?.dataset.criticChangeId) ||
      null;

    const handleMouseOver = (event: MouseEvent) => {
      const nextCommentId = getPreferredCommentId(
        getCommentIdsAt(event.target),
        selectedCommentIdRef.current,
      );
      if (nextCommentId) setHoveredCommentId(nextCommentId);
      const nextChangeId = getChangeIdAt(event.target);
      if (nextChangeId) setHoveredChangeId(nextChangeId);
    };

    const handleMouseOut = (event: MouseEvent) => {
      const commentIds = getCommentIdsAt(event.target);
      setHoveredCommentId((current) =>
        current && commentIds.includes(current) ? null : current,
      );
      const changeId = getChangeIdAt(event.target);
      setHoveredChangeId((current) => (current === changeId ? null : current));
    };

    // Moving the cursor into a highlight opens its thread by itself. This is
    // for a tap that doesn't. Redrawing the highlight any sooner would put the
    // cursor back before the editor had seen it move.
    const handleClick = (event: MouseEvent) => {
      // Phones put the cursor at the nearest end of the word that was tapped,
      // which is just outside a one-word suggestion.
      const nextChangeId = getChangeIdAt(event.target);
      if (nextChangeId) {
        requestAnimationFrame(() => {
          setSelectedChangeId(nextChangeId);
          setDockedChangeId(nextChangeId);
        });
      }

      const nextCommentId = getPreferredCommentId(
        getCommentIdsAt(event.target),
        selectedCommentIdRef.current,
      );
      if (
        !nextCommentId ||
        !getSelectionCommentIds(editor).includes(nextCommentId)
      ) {
        return;
      }
      setSelectedCommentId(nextCommentId);
      setCommentDockDismissed(false);
    };

    editorElement.addEventListener("mouseover", handleMouseOver);
    editorElement.addEventListener("mouseout", handleMouseOut);
    editorElement.addEventListener("click", handleClick);
    return () => {
      editorElement.removeEventListener("mouseover", handleMouseOver);
      editorElement.removeEventListener("mouseout", handleMouseOut);
      editorElement.removeEventListener("click", handleClick);
    };
  }, [editor]);

  useEffect(() => {
    const handleDocumentPointerDown = (event: PointerEvent) => {
      if (!selectedCommentIdRef.current && !selectedChangeIdRef.current) return;
      if (!shouldDismissCommentThread(event.target)) return;

      const dismiss = () => {
        setSelectedCommentId(null);
        setHoveredCommentId(null);
        setSelectedChangeId(null);
        setHoveredChangeId(null);
        setDockedChangeId(null);
        setPendingFocusCommentId(null);
        setCommentDockDismissed(true);
      };
      if (event.target instanceof Element) keepInPlace(event.target, dismiss);
      else dismiss();
    };

    document.addEventListener("pointerdown", handleDocumentPointerDown, true);

    return () => {
      document.removeEventListener(
        "pointerdown",
        handleDocumentPointerDown,
        true,
      );
    };
  }, []);

  const handleAddComment = useCallback(() => {
    const currentEditor = editorRef.current;
    if (!currentEditor || !selectsText(currentEditor.state.selection)) return;

    const existingIds = getSelectionCommentIds(currentEditor);
    const comment = createCriticComment(undefined, {
      existingComments: getExistingComments(),
    });
    const nextComments = new Map(commentsRef.current);
    nextComments.set(comment.id, comment);
    commentsRef.current = nextComments;
    setComments(nextComments);
    setNewCommentDraftIds((current) =>
      current.includes(comment.id) ? current : [...current, comment.id],
    );

    suppressNextMarkdownUpdateRef.current = true;
    // Don't focus the editor here. Tiptap does that a frame later, which would
    // take focus back from the comment box.
    currentEditor.commands.setCommentRef({
      commentIds: [...existingIds, comment.id],
    });
    if (suppressNextMarkdownUpdateRef.current) {
      suppressNextMarkdownUpdateRef.current = false;
    }

    setSelectedCommentId(comment.id);
    setPendingFocusCommentId(comment.id);
    // Anything typed next belongs to the comment, so its box has to mount and
    // take focus before the browser handles another key. Suggestions refresh in
    // the same step because a comment on one is shown in its card.
    refreshCriticChangesNow();
    measureLayoutNow();
  }, [getExistingComments, measureLayoutNow, refreshCriticChangesNow]);

  const handleSuggestDeletion = useCallback(() => {
    const currentEditor = editorRef.current;
    if (!currentEditor || currentEditor.state.selection.empty) return;

    const change = createCriticChange("deletion", undefined, {
      existingChanges: getDocumentCriticChanges(currentEditor.state.doc),
    });

    currentEditor.chain().focus().setCriticChange(change).run();
    emitMarkdownChange();
    refreshCriticChanges();
  }, [emitMarkdownChange, refreshCriticChanges]);

  const handleSuggestReplacement = useCallback(() => {
    const currentEditor = editorRef.current;
    if (!currentEditor || currentEditor.state.selection.empty) return;

    const { from, to } = currentEditor.state.selection;
    const target = { type: "replacement", from, to } as const;
    setDraftSuggestion({
      ...target,
      startedAt: Date.now(),
      sourceText: getDraftSourceText(currentEditor.state.doc, target),
      text: "",
    });
  }, []);

  const applyDraftSuggestion = useCallback(() => {
    const currentEditor = editorRef.current;
    if (!currentEditor || !draftSuggestion) return;

    const showAppliedSuggestion = (changeId: string) => {
      setSelectedChangeId(changeId);
      setDockedChangeId(changeId);
      setDraftSuggestion(null);
      emitMarkdownChange();
      // In the same step, so its card takes the draft's place without a gap.
      refreshCriticChangesNow();
    };

    const nextText = draftSuggestion.text;
    if (!nextText) {
      setDraftSuggestion(null);
      return;
    }

    if (draftSuggestion.type === "insertion") {
      const change = createCriticChange("addition", undefined, {
        existingChanges: getDocumentCriticChanges(currentEditor.state.doc),
      });

      currentEditor
        .chain()
        .focus()
        .insertContentAt(draftSuggestion.from, {
          type: "text",
          text: nextText,
          marks: [
            {
              type: "criticChange",
              attrs: change,
            },
          ],
        })
        .run();
      showAppliedSuggestion(change.changeId);
      return;
    }

    const change = createCriticChange("substitution-old", undefined, {
      existingChanges: getDocumentCriticChanges(currentEditor.state.doc),
    });
    const replacementChange: CriticChangeAttrs = {
      ...change,
      kind: "substitution-new",
    };

    currentEditor
      .chain()
      .focus()
      .setTextSelection({ from: draftSuggestion.from, to: draftSuggestion.to })
      .setCriticChange(change)
      .insertContentAt(draftSuggestion.to, {
        type: "text",
        text: nextText,
        marks: [
          {
            type: "criticChange",
            attrs: replacementChange,
          },
        ],
      })
      .run();
    showAppliedSuggestion(change.changeId);
  }, [draftSuggestion, emitMarkdownChange, refreshCriticChangesNow]);

  const handleSuggestInsertion = useCallback(() => {
    const currentEditor = editorRef.current;
    if (!currentEditor) return;

    const { from } = currentEditor.state.selection;
    const target = { type: "insertion", from, to: from } as const;
    setDraftSuggestion({
      ...target,
      startedAt: Date.now(),
      sourceText: getDraftSourceText(currentEditor.state.doc, target),
      text: "",
    });
  }, []);

  const updateComment = useCallback(
    (commentId: string, updater: (comment: CriticComment) => CriticComment) => {
      const existingComment = commentsRef.current.get(commentId);
      if (!existingComment) return;

      const nextComments = new Map(commentsRef.current);
      nextComments.set(commentId, updater(existingComment));
      commentsRef.current = nextComments;
      setComments(nextComments);
      setNewCommentDraftIds((current) =>
        current.filter((currentCommentId) => currentCommentId !== commentId),
      );
      emitMarkdownChange(nextComments);
    },
    [emitMarkdownChange],
  );

  const setCommentResolved = useCallback(
    (commentId: string, resolved: boolean) => {
      updateComment(commentId, (current) => ({
        ...current,
        extraMetadata: withResolved(current.extraMetadata, resolved),
      }));
    },
    [updateComment],
  );

  const setSuggestionResolved = useCallback(
    (changeId: string, resolved: boolean) => {
      if (!editorRef.current) return;
      setCriticChangeResolved(editorRef.current, changeId, resolved);
    },
    [],
  );

  const replyToComment = useCallback(
    (commentId: string) => {
      const currentEditor = editorRef.current;
      if (!currentEditor) return;

      const comment = createCriticComment(
        {
          parentCommentId: commentId,
        },
        {
          existingComments: getExistingComments(),
        },
      );
      if (!isInDocumentThread(commentId, commentsRef.current)) {
        suppressNextMarkdownUpdateRef.current = true;
        const nextAnchorCommentIds = addCommentIdsToAnchor(
          currentEditor,
          commentId,
          [comment.id],
        );
        if (suppressNextMarkdownUpdateRef.current) {
          suppressNextMarkdownUpdateRef.current = false;
        }
        if (!nextAnchorCommentIds) return;
      }

      const nextComments = new Map(commentsRef.current);
      nextComments.set(comment.id, comment);
      commentsRef.current = nextComments;
      setComments(nextComments);
      setSelectedCommentId(comment.id);
      setHoveredCommentId(null);
      setPendingFocusCommentId(comment.id);
      measureLayoutNow();
    },
    [getExistingComments, measureLayoutNow],
  );

  const removeSuggestionComments = useCallback(
    (changeId: string, currentEditor: Editor) => {
      const directCommentIds = [...commentsRef.current.values()]
        .filter((comment) => comment.parentCommentId === changeId)
        .map((comment) => comment.id);
      const commentIdsToDelete = [
        ...directCommentIds,
        ...directCommentIds.flatMap((commentId) =>
          getCommentDescendantIds(commentId, commentsRef.current),
        ),
      ];

      if (commentIdsToDelete.length === 0) return commentsRef.current;

      const nextComments = new Map(commentsRef.current);
      for (const id of commentIdsToDelete) {
        nextComments.delete(id);
      }

      const chain = currentEditor.chain().focus();
      for (const id of commentIdsToDelete) {
        chain.removeCommentId(id);
      }
      chain.run();

      commentsRef.current = nextComments;
      setComments(nextComments);
      return nextComments;
    },
    [],
  );

  const acceptSuggestion = useCallback(
    (changeId: string) => {
      const currentEditor = editorRef.current;
      if (!currentEditor) return;

      currentEditor.chain().focus().acceptCriticChange(changeId).run();
      const nextComments = removeSuggestionComments(changeId, currentEditor);
      setSelectedChangeId((current) => (current === changeId ? null : current));
      setHoveredChangeId((current) => (current === changeId ? null : current));
      emitMarkdownChange(nextComments);
      refreshCriticChanges();
    },
    [emitMarkdownChange, refreshCriticChanges, removeSuggestionComments],
  );

  const rejectSuggestion = useCallback(
    (changeId: string) => {
      const currentEditor = editorRef.current;
      if (!currentEditor) return;

      currentEditor.chain().focus().rejectCriticChange(changeId).run();
      const nextComments = removeSuggestionComments(changeId, currentEditor);
      setSelectedChangeId((current) => (current === changeId ? null : current));
      setHoveredChangeId((current) => (current === changeId ? null : current));
      emitMarkdownChange(nextComments);
      refreshCriticChanges();
    },
    [emitMarkdownChange, refreshCriticChanges, removeSuggestionComments],
  );

  const replyToSuggestion = useCallback(
    (changeId: string) => {
      const currentEditor = editorRef.current;
      if (!currentEditor) return;

      const comment = createCriticComment(
        {
          parentCommentId: changeId,
        },
        {
          existingComments: getExistingComments(),
        },
      );
      suppressNextMarkdownUpdateRef.current = true;
      const didAddCommentId = addCommentIdsToCriticChange(
        currentEditor,
        changeId,
        [comment.id],
      );
      if (suppressNextMarkdownUpdateRef.current) {
        suppressNextMarkdownUpdateRef.current = false;
      }
      if (!didAddCommentId) {
        return;
      }

      const nextComments = new Map(commentsRef.current);
      nextComments.set(comment.id, comment);
      commentsRef.current = nextComments;
      setComments(nextComments);
      setSelectedChangeId(changeId);
      setDockedChangeId(changeId);
      setSelectedCommentId(comment.id);
      setHoveredCommentId(null);
      setPendingFocusCommentId(comment.id);
      refreshCriticChangesNow();
      measureLayoutNow();
    },
    [getExistingComments, measureLayoutNow, refreshCriticChangesNow],
  );

  const deleteComment = useCallback(
    (commentId: string) => {
      const currentEditor = editorRef.current;
      if (!currentEditor) return;

      const descendantIds = getCommentDescendantIds(
        commentId,
        commentsRef.current,
      );
      const commentIdsToDelete = [commentId, ...descendantIds];
      const deletedIds = new Set(commentIdsToDelete);
      const inDocumentThread = isInDocumentThread(
        commentId,
        commentsRef.current,
      );
      const nextComments = new Map(commentsRef.current);
      for (const id of commentIdsToDelete) {
        nextComments.delete(id);
      }
      commentsRef.current = nextComments;
      setComments(nextComments);

      // Nothing in the text to clear, so leave the reader's place alone.
      if (!inDocumentThread) {
        const chain = currentEditor.chain().focus();
        for (const id of commentIdsToDelete) {
          chain.removeCommentId(id);
        }
        chain.run();
      }
      setSelectedCommentId((current) =>
        current && deletedIds.has(current) ? null : current,
      );
      setHoveredCommentId((current) =>
        current && deletedIds.has(current) ? null : current,
      );
      setPendingFocusCommentId((current) =>
        current && deletedIds.has(current) ? null : current,
      );
      setNewCommentDraftIds((current) =>
        current.filter((commentId) => !deletedIds.has(commentId)),
      );
      emitMarkdownChange(nextComments);
      requestAnimationFrame(() => {
        measureLayout();
      });
    },
    [emitMarkdownChange, measureLayout],
  );

  const selectComment = useCallback((commentId: string) => {
    setSelectedCommentId(commentId);
  }, []);

  const selectSuggestion = useCallback((changeId: string) => {
    setSelectedChangeId(changeId);
    setSelectedCommentId(null);
  }, []);

  const focusComment = useCallback((commentId: string) => {
    const currentEditor = editorRef.current;
    if (!currentEditor) return;

    setSelectedCommentId(commentId);

    if (isInDocumentThread(commentId, commentsRef.current)) {
      // The cursor stays put, so a suggestion under it has to be let go here.
      setSelectedChangeId(null);
      return;
    }

    const range = findCommentRange(currentEditor, commentId);
    if (range) {
      currentEditor.commands.focus(undefined, { scrollIntoView: false });
      currentEditor.view.dispatch(
        currentEditor.state.tr.setSelection(
          TextSelection.create(currentEditor.state.doc, range.from, range.to),
        ),
      );
      return;
    }

    if (!findCommentAnchorElement(currentEditor, commentId)) return;

    currentEditor.commands.focus(undefined, { scrollIntoView: false });
  }, []);

  const focusSuggestion = useCallback((changeId: string) => {
    const currentEditor = editorRef.current;
    if (!currentEditor) return;

    setSelectedChangeId(changeId);
    setSelectedCommentId(null);

    const range = getCriticChangeRange(currentEditor, changeId);
    if (!range) return;

    currentEditor.commands.focus(undefined, { scrollIntoView: false });
    currentEditor.view.dispatch(
      currentEditor.state.tr.setSelection(
        TextSelection.create(currentEditor.state.doc, range.from, range.to),
      ),
    );
  }, []);

  const revealAnchor = useCallback((id: string) => {
    const currentEditor = editorRef.current;
    const anchor =
      findCommentAnchorElement(currentEditor, id) ??
      findCriticChangeElement(currentEditor, id);
    if (anchor) revealInDetails(anchor);
  }, []);

  const documentShellRef =
    useReviewLayoutShiftAnimation<HTMLDivElement>(hasReviewRail);
  const textComments = useMemo(
    () =>
      [...comments.values()].filter(
        (comment) => !isInDocumentThread(comment.id, comments),
      ),
    [comments],
  );
  const activeTextCommentIds = commentDockDismissed
    ? []
    : textComments
        .map((comment) => comment.id)
        .filter((commentId) => activeCommentIds.includes(commentId));
  const isWritingNewComment = activeTextCommentIds.some((commentId) =>
    newCommentDraftIds.includes(commentId),
  );
  // Comments on a suggestion are shown in its card, as in the rail.
  const suggestionCommentIds = new Set(
    criticChanges.flatMap((suggestion) => suggestion.commentIds),
  );
  const standaloneComments = textComments.filter(
    (comment) => !suggestionCommentIds.has(comment.id),
  );
  const activeStandaloneCommentIds = activeTextCommentIds.filter(
    (commentId) => !suggestionCommentIds.has(commentId),
  );
  const activeSuggestion =
    criticChanges.find(({ changeId }) => changeId === dockedChangeId) ??
    criticChanges.find(({ commentIds }) =>
      commentIds.some((commentId) => activeTextCommentIds.includes(commentId)),
    );
  // Focusing a draft selects it, even when an older highlight overlaps it.
  const commentId = getPreferredCommentId(
    activeStandaloneCommentIds,
    selectedCommentId,
  );
  // Leave room for the editor and Save while the keyboard is up.
  const writingStandalone =
    commentId &&
    commentId === selectedCommentId &&
    newCommentDraftIds.includes(commentId);
  const dockedSuggestion = writingStandalone ? undefined : activeSuggestion;
  const suggestionId = dockedSuggestion?.changeId;
  const getThreadRange = useCallback(
    (currentEditor: Editor) => {
      if (suggestionId)
        return getCriticChangeRange(currentEditor, suggestionId);
      if (commentId) return findCommentRange(currentEditor, commentId);
      return null;
    },
    [suggestionId, commentId],
  );
  const updateDraftSuggestionText = (text: string) => {
    setDraftSuggestion((current) => (current ? { ...current, text } : current));
  };
  const cancelDraftSuggestion = () => setDraftSuggestion(null);
  const documentThreads = useMemo(
    () => getDocumentThreads(comments),
    [comments],
  );
  const bannerCommentProps = {
    selectedCommentId,
    hoveredCommentId,
    onDeleteComment: deleteComment,
    onUpdateComment: (commentId: string, nextContent: string) => {
      updateComment(commentId, (current) => ({
        ...current,
        content: nextContent,
      }));
    },
    onReplyComment: replyToComment,
    onSetCommentResolved: setCommentResolved,
    onSelectComment: selectComment,
    onHoverComment: setHoveredCommentId,
    pendingFocusCommentId,
    newCommentDraftIds,
    onAutoFocusComment: (commentId: string) => {
      setPendingFocusCommentId((current) =>
        current === commentId ? null : current,
      );
    },
  };
  const contentCardClass =
    "rounded-[0.75rem] border border-[#E9E9E8] dark:border-slate-800 bg-white dark:bg-card shadow-[0_18px_44px_rgba(57,47,38,0.08)] dark:shadow-[0_18px_44px_rgba(0,0,0,0.35)]";
  const documentShellClass = cn(
    "document-page-shell",
    layout === "embedded-demo"
      ? "grid grid-cols-1 gap-3 p-4 min-[900px]:grid-cols-[minmax(0,min(100%,42rem))_minmax(13rem,16rem)] min-[900px]:items-start min-[900px]:justify-start"
      : "review-layout-grid",
    !hasReviewRail && "document-page-shell-no-comments",
    layout !== "embedded-demo" &&
      !hasReviewRail &&
      "review-layout-grid--centered",
  );
  const documentMainClass = cn(
    "document-page-main w-full min-w-0",
    layout === "embedded-demo"
      ? "max-w-none"
      : "review-layout-main max-w-[46.5rem]",
  );
  const contentInsetClass = layout === "embedded-demo" ? "pb-0" : "pb-24";
  const dockedThreadClass = cn(
    "border-0 bg-transparent shadow-none dark:bg-transparent dark:shadow-none",
    !draftSuggestion && !isWritingNewComment && "pt-0",
  );
  const narrowOnlyClass =
    layout === "embedded-demo" ? "hidden" : "min-[1100px]:hidden";
  const reviewRailClass = cn(
    "document-comment-rail",
    layout === "embedded-demo"
      ? "block px-4 pb-4 min-[900px]:p-0"
      : "review-layout-rail hidden min-[1100px]:block",
  );

  return (
    <div
      className="cursor-text bg-transparent"
      data-testid="page-card-rich-text"
    >
      <div
        ref={documentShellRef}
        data-testid="document-page-shell"
        className={documentShellClass}
      >
        <div className={documentMainClass}>
          {showCommentsInCode && commentsInCode.length > 0 ? (
            <CommentsInCodeNotice
              comments={commentsInCode}
              className={layout === "embedded-demo" ? "hidden" : "mb-4"}
              hasDraft={
                draftSuggestion !== null ||
                [...comments.values()].some(({ content }) => !content.trim())
              }
              onMove={onMoveCommentOutOfCode}
              onDismiss={onDismissCommentsInCode}
            />
          ) : null}
          {documentThreads.length > 0 ? (
            <DocumentThreadList
              className={cn(narrowOnlyClass, "mb-4")}
              threads={documentThreads}
              commentProps={bannerCommentProps}
              onOpenThread={focusComment}
              onCloseThread={() => setSelectedCommentId(null)}
            />
          ) : null}
          <div className={contentInsetClass}>
            <div
              data-testid="document-content-card"
              className={cn(contentCardClass, "px-10 py-10 sm:px-14 sm:py-14")}
            >
              <EditorContextMenu
                interactionMode={interactionMode}
                editor={editor}
                backend={backend}
                resolveLinkUrl={resolveLinkUrl}
                onAddComment={
                  interactionMode === "viewing" ? undefined : handleAddComment
                }
                onSuggestDeletion={
                  interactionMode === "viewing"
                    ? undefined
                    : handleSuggestDeletion
                }
                onSuggestReplacement={
                  interactionMode === "viewing"
                    ? undefined
                    : handleSuggestReplacement
                }
                onSuggestInsertion={
                  interactionMode === "viewing"
                    ? undefined
                    : handleSuggestInsertion
                }
              >
                <div data-testid="rich-text-editor">
                  <EditorContent editor={editor} />
                </div>
              </EditorContextMenu>
              {editor && suggestionHint ? (
                <SuggestionHint
                  {...suggestionHint}
                  editor={editor}
                  onClose={hideSuggestionHint}
                />
              ) : null}
            </div>
          </div>
          {textComments.length > 0 ||
          criticChanges.length > 0 ||
          draftSuggestion ? (
            <CommentDock
              className={narrowOnlyClass}
              editor={editor}
              getThreadRange={getThreadRange}
              open={
                Boolean(draftSuggestion || dockedSuggestion) ||
                activeStandaloneCommentIds.length > 0
              }
              onClose={
                draftSuggestion || isWritingNewComment
                  ? undefined
                  : () => {
                      setSelectedCommentId(null);
                      setSelectedChangeId(null);
                      setDockedChangeId(null);
                      setCommentDockDismissed(true);
                    }
              }
            >
              {draftSuggestion ? (
                <div className="px-4 py-3">
                  <DraftSuggestionEditor
                    key={draftSuggestion.startedAt}
                    draft={draftSuggestion}
                    onTextChange={updateDraftSuggestionText}
                    onApply={applyDraftSuggestion}
                    onCancel={cancelDraftSuggestion}
                  />
                </div>
              ) : null}
              {criticChanges.map((suggestion) => (
                <SuggestionThread
                  key={suggestion.changeId}
                  {...bannerCommentProps}
                  suggestion={suggestion}
                  comments={comments}
                  variant="banner"
                  visibleCommentIds={
                    suggestion === dockedSuggestion ? undefined : []
                  }
                  className={dockedThreadClass}
                  onAcceptSuggestion={acceptSuggestion}
                  onRejectSuggestion={rejectSuggestion}
                  onReplySuggestion={replyToSuggestion}
                  onSetSuggestionResolved={setSuggestionResolved}
                  onSelectSuggestion={selectSuggestion}
                />
              ))}
              <CommentEditorList
                {...bannerCommentProps}
                comments={standaloneComments}
                visibleCommentIds={
                  writingStandalone ? [commentId] : activeStandaloneCommentIds
                }
                className={dockedThreadClass}
              />
            </CommentDock>
          ) : null}
        </div>
        <DocumentReviewRail
          className={reviewRailClass}
          layout={layout === "embedded-demo" ? "flow" : "anchored"}
          testId="document-review-rail"
          commentGroups={commentGroups}
          comments={comments}
          suggestions={criticChanges}
          selectedCommentId={selectedCommentId}
          hoveredCommentId={hoveredCommentId}
          selectedChangeId={selectedChangeId}
          hoveredChangeId={hoveredChangeId}
          contentHeight={contentHeight}
          onDeleteComment={deleteComment}
          onUpdateComment={(commentId, nextContent) => {
            updateComment(commentId, (current) => ({
              ...current,
              content: nextContent,
            }));
          }}
          onReplyComment={replyToComment}
          onSetCommentResolved={setCommentResolved}
          onSelectComment={selectComment}
          onFocusComment={focusComment}
          onHoverComment={setHoveredCommentId}
          onAcceptSuggestion={acceptSuggestion}
          onRejectSuggestion={rejectSuggestion}
          onReplySuggestion={replyToSuggestion}
          onSetSuggestionResolved={setSuggestionResolved}
          onSelectSuggestion={selectSuggestion}
          onFocusSuggestion={focusSuggestion}
          onRevealAnchor={revealAnchor}
          onHoverSuggestion={setHoveredChangeId}
          pendingFocusCommentId={pendingFocusCommentId}
          newCommentDraftIds={newCommentDraftIds}
          onAutoFocusComment={(commentId) => {
            setPendingFocusCommentId((current) =>
              current === commentId ? null : current,
            );
          }}
          draftSuggestion={draftSuggestion}
          onDraftSuggestionTextChange={updateDraftSuggestionText}
          onApplyDraftSuggestion={applyDraftSuggestion}
          onCancelDraftSuggestion={cancelDraftSuggestion}
          editor={editor}
        />
      </div>
    </div>
  );
});

const CodeEditorSurface = memo(function CodeEditorSurface({
  markdown,
  hasCommentRailSpace,
  interactionMode,
  layout,
  onMarkdownChange,
}: CodeEditorSurfaceProps) {
  const documentShellClass = cn(
    "document-page-shell",
    layout === "embedded-demo"
      ? "grid grid-cols-1 gap-3 p-4 min-[900px]:grid-cols-[minmax(0,min(100%,42rem))_minmax(13rem,16rem)] min-[900px]:items-start min-[900px]:justify-start"
      : "review-layout-grid",
    !hasCommentRailSpace && "document-page-shell-no-comments",
    layout !== "embedded-demo" &&
      !hasCommentRailSpace &&
      "review-layout-grid--centered",
  );
  const documentMainClass = cn(
    "document-page-main w-full min-w-0",
    layout === "embedded-demo"
      ? "max-w-none"
      : "review-layout-main max-w-[46.5rem]",
  );
  const contentInsetClass = layout === "embedded-demo" ? "pb-0" : "pb-24";
  const reviewRailClass = cn(
    "document-comment-rail pointer-events-none invisible",
    layout === "embedded-demo"
      ? "block px-4 pb-4 min-[900px]:p-0"
      : "review-layout-rail hidden min-[1100px]:block",
  );
  const documentShellRef =
    useReviewLayoutShiftAnimation<HTMLDivElement>(hasCommentRailSpace);

  return (
    <div className="cursor-text bg-transparent" data-testid="page-card-code">
      <div
        ref={documentShellRef}
        data-testid="document-page-shell"
        className={documentShellClass}
      >
        <div className={documentMainClass}>
          <div className={contentInsetClass}>
            <div
              className="min-h-[calc(70vh+4rem)] rounded-[0.75rem] border border-[#E9E9E8] dark:border-slate-800 bg-white dark:bg-card py-10 pr-6 pl-5 shadow-[0_18px_44px_rgba(57,47,38,0.08)] dark:shadow-[0_18px_44px_rgba(0,0,0,0.35)] sm:py-14 sm:pr-10 sm:pl-8"
              data-testid="document-content-card"
            >
              <MarkdownCodeEditor
                testId="markdown-code-editor"
                value={markdown}
                onChange={onMarkdownChange}
                readOnly={interactionMode === "viewing"}
                autoFocus
              />
            </div>
          </div>
        </div>
        {hasCommentRailSpace ? (
          <div
            data-testid="document-review-rail"
            className={reviewRailClass}
            aria-hidden="true"
          />
        ) : null}
      </div>
    </div>
  );
});

const noCommentsInCode: CommentInCode[] = [];

const PageCardEditorSurface = memo(function PageCardEditorSurface({
  page,
  activeDocumentPath,
  selected,
  layout,
  focusRequestKey,
  onSave,
  onSaveStateChange,
  editorViewMode,
  interactionMode,
  backend,
  onEditorReady,
  onCommentRailPresenceChange,
  onDirtyStateChange,
  onLocalContentChange,
  onSaveControllerChange,
  onPauseAutosave,
  saveBlocked = false,
  forceResetKey = null,
}: PageCardEditorSurfaceProps) {
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const inFlightSaveRef = useRef<{
    markdown: string;
    result: Promise<ManualSaveResult>;
  } | null>(null);
  const blockedRef = useRef(saveBlocked);
  blockedRef.current = saveBlocked;
  const [recovery] = useState(() =>
    createDraftRecovery(backend.info, activeDocumentPath),
  );
  const [draft, setDraft] = useState(() => recovery?.current ?? null);
  const pendingMarkdownRef = useRef<string | (() => string)>(page.content);
  const recentMarkdownRef = useRef<Set<string>>(new Set());
  const previousEditorViewModeRef = useRef<EditorViewMode>(editorViewMode);
  const lastAcceptedMarkdownRef = useRef(page.content);
  const localDirtyRef = useRef(false);
  const forceResetKeyRef = useRef(forceResetKey);
  const [markdown, setMarkdown] = useState(page.content);
  const [richTextSourceMarkdown, setRichTextSourceMarkdown] = useState(
    page.content,
  );
  const [richTextSourceVersion, setRichTextSourceVersion] = useState(0);
  const [commentsInCodeDismissed, setCommentsInCodeDismissed] = useState(false);
  // Most files have none, and a new empty list would render the editor again
  // after every save.
  const commentsInCode = useMemo(() => {
    const found = findCommentsInCode(markdown);
    return found.length > 0 ? found : noCommentsInCode;
  }, [markdown]);
  const dismissCommentsInCode = useCallback(
    () => setCommentsInCodeDismissed(true),
    [],
  );

  const reportDirtyState = useCallback(
    (isDirty: boolean) => {
      if (localDirtyRef.current === isDirty) return;
      localDirtyRef.current = isDirty;
      onDirtyStateChange?.(isDirty);
    },
    [onDirtyStateChange],
  );

  const acceptMarkdown = useCallback(
    (nextMarkdown: string) => {
      pendingMarkdownRef.current = nextMarkdown;
      lastAcceptedMarkdownRef.current = nextMarkdown;
      setMarkdown(nextMarkdown);
      setRichTextSourceMarkdown(nextMarkdown);
      setRichTextSourceVersion((current) => current + 1);
      onLocalContentChange?.(nextMarkdown);
      reportDirtyState(false);
      onSaveStateChange("saved");
    },
    [onLocalContentChange, onSaveStateChange, reportDirtyState],
  );

  const rememberRecentMarkdown = useCallback((nextMarkdown: string) => {
    recentMarkdownRef.current.add(nextMarkdown);
    if (recentMarkdownRef.current.size > 10) {
      const iterator = recentMarkdownRef.current.values();
      recentMarkdownRef.current.delete(iterator.next().value as string);
    }
  }, []);

  const performSave = useCallback(
    async (nextMarkdown: string): Promise<ManualSaveResult> => {
      if (blockedRef.current) {
        onSaveStateChange(
          nextMarkdown === lastAcceptedMarkdownRef.current
            ? "saved"
            : "unsaved",
        );
        return { status: "blocked" };
      }

      if (recovery?.current) recovery.remember(nextMarkdown, page.version);
      rememberRecentMarkdown(nextMarkdown);
      onSaveStateChange("saving");

      try {
        await onSave(page.id, nextMarkdown);
        recovery?.clear(nextMarkdown);
        lastAcceptedMarkdownRef.current = nextMarkdown;
        reportDirtyState(pendingMarkdownRef.current !== nextMarkdown);
        onSaveStateChange(
          pendingMarkdownRef.current === nextMarkdown ? "saved" : "saving",
        );
        return { status: "saved" };
      } catch (error) {
        console.error("Failed to save page:", error);
        onSaveStateChange("error");
        return { status: "error", error };
      }
    },
    [
      onSave,
      onSaveStateChange,
      page.id,
      page.version,
      recovery,
      rememberRecentMarkdown,
      reportDirtyState,
    ],
  );

  const getMarkdown = useCallback(() => {
    const pending = pendingMarkdownRef.current;
    if (typeof pending === "string") return pending;

    const nextMarkdown = pending();
    pendingMarkdownRef.current = nextMarkdown;
    setMarkdown(nextMarkdown);
    onLocalContentChange?.(nextMarkdown);
    reportDirtyState(nextMarkdown !== lastAcceptedMarkdownRef.current);
    return nextMarkdown;
  }, [onLocalContentChange, reportDirtyState]);

  const flushSave = useCallback(async (): Promise<ManualSaveResult> => {
    if (saveTimer.current) {
      clearTimeout(saveTimer.current);
      saveTimer.current = null;
    }

    // Serialize only the latest edit, after any previous write has supplied
    // the version for this one. Shortcuts and autosave share the same queue.
    while (inFlightSaveRef.current) {
      const previous = inFlightSaveRef.current;
      const result = await previous.result;
      if (result.status === "blocked") return result;
      // A conflict stops the queue before React can publish saveBlocked.
      // Otherwise a newer draft still gets its own attempt.
      if (
        result.status === "error" &&
        (result.error instanceof MarkdownFileConflictError ||
          pendingMarkdownRef.current === previous.markdown)
      ) {
        return result;
      }
    }

    const nextMarkdown = getMarkdown();
    if (nextMarkdown === lastAcceptedMarkdownRef.current) {
      onSaveStateChange("saved");
      return { status: "saved" };
    }

    const result = performSave(nextMarkdown).finally(() => {
      inFlightSaveRef.current = null;
    });
    inFlightSaveRef.current = { markdown: nextMarkdown, result };
    return result;
  }, [getMarkdown, onSaveStateChange, performSave]);

  useEffect(() => {
    onSaveControllerChange?.({ flushSave, getMarkdown });
    return () => onSaveControllerChange?.(null);
  }, [flushSave, getMarkdown, onSaveControllerChange]);

  const handleMarkdownChange = useCallback(
    (change: string | (() => string), paused = saveBlocked) => {
      if (saveTimer.current) {
        clearTimeout(saveTimer.current);
        saveTimer.current = null;
      }

      // The embedded demo mirrors edits in a live source pane.
      const pending =
        layout === "embedded-demo" && typeof change === "function"
          ? change()
          : change;
      pendingMarkdownRef.current = pending;
      if (typeof pending === "string") {
        setMarkdown(pending);
        onLocalContentChange?.(pending);
      }

      const dirty = pending !== lastAcceptedMarkdownRef.current;
      reportDirtyState(dirty);
      if (!dirty && !inFlightSaveRef.current) {
        onSaveStateChange("saved");
        return;
      }
      if (paused) {
        onSaveStateChange("unsaved");
        return;
      }

      onSaveStateChange("saving");
      saveTimer.current = setTimeout(() => void flushSave(), 500);
    },
    [
      flushSave,
      layout,
      onLocalContentChange,
      onSaveStateChange,
      reportDirtyState,
      saveBlocked,
    ],
  );

  const handleMoveCommentOutOfCode = useCallback(
    (commentId: string) => {
      const nextMarkdown = moveCommentOutOfCode(getMarkdown(), commentId);
      handleMarkdownChange(nextMarkdown);
      setRichTextSourceMarkdown(nextMarkdown);
      setRichTextSourceVersion((current) => current + 1);
    },
    [getMarkdown, handleMarkdownChange],
  );

  useEffect(() => {
    const forceResetChanged = forceResetKeyRef.current !== forceResetKey;
    forceResetKeyRef.current = forceResetKey;

    if (forceResetChanged) {
      // Explicit reload or overwrite resolves the local draft.
      recovery?.clear();
      recentMarkdownRef.current.delete(page.content);
      acceptMarkdown(page.content);
      return;
    }

    if (recentMarkdownRef.current.has(page.content)) {
      recentMarkdownRef.current.delete(page.content);
      lastAcceptedMarkdownRef.current = page.content;
      reportDirtyState(pendingMarkdownRef.current !== page.content);
      return;
    }

    // Only incoming content can replace the editor. Publishing the local
    // Markdown may render before the parent echoes a successful save.
    if (pendingMarkdownRef.current === page.content) {
      lastAcceptedMarkdownRef.current = page.content;
      reportDirtyState(false);
    } else if (!localDirtyRef.current) {
      acceptMarkdown(page.content);
    }
  }, [acceptMarkdown, forceResetKey, page.content, recovery, reportDirtyState]);

  useEffect(() => {
    if (!saveBlocked || !saveTimer.current) return;
    clearTimeout(saveTimer.current);
    saveTimer.current = null;
    onSaveStateChange(
      pendingMarkdownRef.current === lastAcceptedMarkdownRef.current
        ? "saved"
        : "unsaved",
    );
  }, [onSaveStateChange, saveBlocked]);

  useEffect(() => {
    const previousEditorViewMode = previousEditorViewModeRef.current;
    previousEditorViewModeRef.current = editorViewMode;

    if (previousEditorViewMode !== "code" || editorViewMode !== "rich-text") {
      return;
    }

    setRichTextSourceMarkdown(markdown);
    setRichTextSourceVersion((current) => current + 1);
  }, [editorViewMode, markdown]);

  useEffect(() => {
    const flushPending = () => {
      // The timer may have fired while a previous PUT is still outstanding.
      // Capture synchronously before the browser can cancel either request.
      if (localDirtyRef.current || inFlightSaveRef.current) {
        recovery?.remember(
          getMarkdown(),
          saveBlocked ? undefined : page.version,
        );
      }
      if (saveTimer.current) void flushSave();
    };
    const handleVisibility = () => {
      if (document.hidden) flushPending();
    };
    window.addEventListener("beforeunload", flushPending);
    window.addEventListener("pagehide", flushPending);
    document.addEventListener("visibilitychange", handleVisibility);
    return () => {
      window.removeEventListener("beforeunload", flushPending);
      window.removeEventListener("pagehide", flushPending);
      document.removeEventListener("visibilitychange", handleVisibility);
    };
  }, [flushSave, getMarkdown, page.version, recovery, saveBlocked]);

  useEffect(() => {
    return () => {
      if (saveTimer.current) {
        clearTimeout(saveTimer.current);
      }
    };
  }, []);

  const hasCommentRailSpace = useMemo(
    () => editorViewMode === "code" && criticMarkdownHasReviewRail(markdown),
    [editorViewMode, markdown],
  );

  useEffect(() => {
    if (editorViewMode !== "code") return;
    onCommentRailPresenceChange?.(hasCommentRailSpace);
  }, [editorViewMode, hasCommentRailSpace, onCommentRailPresenceChange]);

  useEffect(() => {
    if (draft && draft.content === page.content) {
      recovery?.clear(draft.content);
      setDraft(null);
    }
  }, [draft, page.content, recovery]);

  const changed = saveBlocked || draft?.version !== page.version;
  const editor =
    editorViewMode === "code" ? (
      <CodeEditorSurface
        markdown={markdown}
        hasCommentRailSpace={hasCommentRailSpace}
        interactionMode={interactionMode}
        layout={layout}
        onMarkdownChange={handleMarkdownChange}
      />
    ) : (
      <RichTextEditorSurface
        key={`${page.id}:${richTextSourceVersion}`}
        page={page}
        activeDocumentPath={activeDocumentPath}
        selected={selected}
        layout={layout}
        focusRequestKey={focusRequestKey}
        sourceMarkdown={richTextSourceMarkdown}
        onMarkdownChange={handleMarkdownChange}
        interactionMode={interactionMode}
        onCommentRailPresenceChange={onCommentRailPresenceChange}
        backend={backend}
        onEditorReady={onEditorReady}
        commentsInCode={commentsInCode}
        showCommentsInCode={
          !commentsInCodeDismissed && interactionMode !== "viewing"
        }
        onMoveCommentOutOfCode={handleMoveCommentOutOfCode}
        onDismissCommentsInCode={dismissCommentsInCode}
      />
    );
  return (
    <>
      {editor}
      {draft && draft.content !== page.content && (
        <DraftRecoveryDialog
          filename={activeDocumentPath ?? page.title}
          changed={changed}
          onDiscard={() => {
            recovery?.clear(draft.content);
            setDraft(null);
          }}
          onRestore={() => {
            setDraft(null);
            setRichTextSourceMarkdown(draft.content);
            setRichTextSourceVersion((current) => current + 1);
            handleMarkdownChange(draft.content, changed);
            if (changed) onPauseAutosave?.();
            else void flushSave();
          }}
        />
      )}
    </>
  );
});

export function PageCard({
  page,
  activeDocumentPath = null,
  selected = false,
  layout = "default",
  focusRequestKey = null,
  onSave,
  onSaveStateChange,
  editorViewMode = "rich-text",
  interactionMode = "editing",
  backend,
  onEditorReady,
  onCommentRailPresenceChange,
  onDirtyStateChange,
  onLocalContentChange,
  onSaveControllerChange,
  onPauseAutosave,
  saveBlocked,
  forceResetKey,
}: PageCardProps) {
  const [saveState, setSaveState] = useState<DocumentSaveState>("saved");

  useEffect(() => {
    onSaveStateChange?.(saveState);
  }, [onSaveStateChange, saveState]);

  return (
    <div className="w-full">
      <PageCardEditorSurface
        page={page}
        activeDocumentPath={activeDocumentPath}
        selected={selected}
        layout={layout}
        focusRequestKey={focusRequestKey}
        onSave={onSave}
        onSaveStateChange={setSaveState}
        editorViewMode={editorViewMode}
        interactionMode={interactionMode}
        backend={backend}
        onEditorReady={onEditorReady}
        onCommentRailPresenceChange={onCommentRailPresenceChange}
        onDirtyStateChange={onDirtyStateChange}
        onLocalContentChange={onLocalContentChange}
        onSaveControllerChange={onSaveControllerChange}
        onPauseAutosave={onPauseAutosave}
        saveBlocked={saveBlocked}
        forceResetKey={forceResetKey}
      />
    </div>
  );
}
