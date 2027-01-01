import type {
  Mark as ProseMirrorMark,
  Node as ProseMirrorNode,
  Slice,
} from "@tiptap/pm/model";
import { TextSelection } from "@tiptap/pm/state";
import type { Editor } from "@tiptap/react";
import { EditorContent, useEditor, useEditorState } from "@tiptap/react";
import {
  memo,
  type RefObject,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from "react";
import { flushSync } from "react-dom";

import { CommentDock } from "./CommentDock";
import { CommentEditorList, getUnsavedComments } from "./CommentEditorList";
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
  isResolved,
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
import { getScrollParent, keepInPlace } from "./lib/keep-in-place";
import { cn } from "./lib/utils";
import { MarkdownCodeEditor } from "./MarkdownCodeEditor";
import {
  getMarkdownConflict,
  getOwnMarkdown,
  type MergedReview,
  mergeReview,
  type PassageConflict,
  previewSavedFeedback,
  reopenThread,
  serializeMergedReview,
  updateDocument,
  withoutUnsubmitted,
} from "./merge-review";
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
import {
  characterLengthAt,
  getSelectedRanges,
  insertSuggestion,
  mapRanges,
  positionAfterSuggestion,
  suggestContent,
  suggestDeletion,
} from "./suggesting-mode";
import {
  getDocumentCriticChanges,
  getElementSuggestionId,
  getSuggestionId,
  getSuggestionPartIds,
  getUsedIds,
} from "./suggestion-parts";
import { useCommentAnchorLayout } from "./useCommentAnchorLayout";
import type { UnsavedText } from "./unsaved-text";
import { useReviewLayoutShiftAnimation } from "./useReviewLayoutShiftAnimation";

export type DocumentSaveState = "saved" | "unsaved" | "saving" | "error";

export type ManualSaveResult =
  | { status: "saved" }
  | { status: "blocked" }
  | { status: "error"; error: unknown };

export interface DocumentSaveController {
  getMarkdown: () => string;
  flushSave: (intent?: "restore") => Promise<ManualSaveResult>;
  /**
   * Takes in a newer version of the file and keeps what's unsaved here. Returns
   * the document with both, the conflicting passage, or null if unknown.
   * Pass a base without the missing feedback to preview a restore with autosave paused.
   */
  mergeFile: (
    content: string,
    options?: { base?: string; reattachId?: string },
  ) => string | PassageConflict | null;
  rememberConflictDraft: () => void;
  /** What the reviewer wrote that isn't in the file, for copying. */
  getUnsavedEdits: () => string;
}

/** What the rich text editor can do that its Markdown alone can't. */
interface RichTextMerger {
  /**
   * Merges `next` into the open document. `own` is the unsaved Markdown, or
   * null if only boxes hold unsaved text. Returns the Markdown to save.
   */
  merge: (
    base: string,
    next: string,
    own: string | null,
    options: { reattachId?: string; restoring: boolean },
  ) => string | PassageConflict | null;
  /** What's still in a box. */
  getUnsavedText: (withLabels: boolean) => string;
}

type EditorViewMode = "rich-text" | "code";
export type DocumentInteractionMode = "viewing" | "suggesting" | "editing";

interface PageCardProps {
  page: Page;
  activeDocumentPath?: string | null;
  selected?: boolean;
  layout?: "default" | "embedded-demo";
  focusRequestKey?: string | null;
  /** Resolves with what was saved, if that's more than what was asked. */
  onSave: (id: string, content: string) => Promise<string | undefined>;
  onSaveStateChange?: (state: DocumentSaveState) => void;
  editorViewMode?: EditorViewMode;
  interactionMode?: DocumentInteractionMode;
  backend: StorageBackend;
  onEditorReady?: (editor: Editor | null) => void;
  onCommentRailPresenceChange?: (hasCommentRailSpace: boolean) => void;
  onDirtyStateChange?: (isDirty: boolean) => void;
  /** Whether a comment or suggestion box holds text that isn't saved. */
  onUnsavedTextChange?: (unsavedText: UnsavedText | null) => void;
  onPendingEdit?: () => void;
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
  onSave: (id: string, content: string) => Promise<string | undefined>;
  onSaveStateChange: (state: DocumentSaveState) => void;
  editorViewMode: EditorViewMode;
  interactionMode: DocumentInteractionMode;
  backend: StorageBackend;
  onEditorReady?: (editor: Editor | null) => void;
  onCommentRailPresenceChange?: (hasCommentRailSpace: boolean) => void;
  onDirtyStateChange?: (isDirty: boolean) => void;
  /** Whether a comment or suggestion box holds text that isn't saved. */
  onUnsavedTextChange?: (unsavedText: UnsavedText | null) => void;
  onPendingEdit?: () => void;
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
  onUnsavedTextChange?: (unsavedText: UnsavedText | null) => void;
  onPendingEdit?: () => void;
  commentsInCode: CommentInCode[];
  showCommentsInCode: boolean;
  onMoveCommentOutOfCode: (commentId: string) => void;
  onDismissCommentsInCode: () => void;
  mergerRef: RefObject<RichTextMerger | null>;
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
  { type, ranges }: Pick<DraftSuggestionState, "type" | "ranges">,
) {
  if (type === "replacement") {
    return ranges
      .map(({ from, to }) =>
        doc.textBetween(from, to, "\n", (node) =>
          node.type.name === "hardBreak" ? "\n" : "",
        ),
      )
      .join("\n");
  }
  const [{ from }] = ranges;
  const before = doc.textBetween(Math.max(1, from - 24), from, " ");
  const after = doc.textBetween(
    from,
    Math.min(doc.content.size, from + 24),
    " ",
  );
  return `${before}▮${after}`.trim();
}

/**
 * Stands in for what isn't text, so offsets in the text match the document's. A
 * line break separates words, and an image doesn't.
 */
const getLeafCharacter = (node: ProseMirrorNode) =>
  node.type.name === "hardBreak" ? "\n" : "\ufffc";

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

  const direct = editor.getAttributes("criticChange");

  if (typeof direct.changeId === "string" && direct.changeId.length > 0) {
    return [getSuggestionId(direct as CriticChangeAttrs)];
  }

  const { from, to, empty, $from } = editor.state.selection;
  const changeIds = new Set<string>();

  if (empty) {
    for (const mark of $from.marks()) {
      if (mark.type.name !== "criticChange") continue;
      if (typeof mark.attrs.changeId === "string") {
        changeIds.add(getSuggestionId(mark.attrs as CriticChangeAttrs));
      }
    }
  } else {
    editor.state.doc.nodesBetween(from, to, (node) => {
      if (!isReviewable(node)) return;

      for (const mark of node.marks) {
        if (mark.type.name !== "criticChange") continue;
        if (typeof mark.attrs.changeId === "string") {
          changeIds.add(getSuggestionId(mark.attrs as CriticChangeAttrs));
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
  doc: ProseMirrorNode | undefined,
  isMatch: (mark: ProseMirrorMark) => boolean,
) {
  if (!doc) return null;

  let from: number | null = null;
  let to: number | null = null;

  doc.descendants((node, pos) => {
    if (!isReviewable(node) || !node.marks.some(isMatch)) return;

    from ??= pos;
    to = pos + node.nodeSize;
  });

  if (from == null || to == null) return null;

  return { from, to };
}

function findCommentRange(doc: ProseMirrorNode, commentId: string) {
  return findMarkedRange(
    doc,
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
      (element) => getElementSuggestionId(element) === changeId,
    ) ?? null
  );
}

function addCommentIdsToAnchor(
  editor: Editor,
  anchorCommentId: string,
  commentIdsToAdd: string[],
): boolean {
  const { tr, doc, schema } = editor.state;
  const commentMarkType = schema.marks.commentRef;

  // A line break in the text carries the comment too.
  doc.descendants((node, pos) => {
    if (!node.isInline) return;

    const commentIds: string[] | undefined = node.marks.find(
      (mark) => mark.type === commentMarkType,
    )?.attrs.commentIds;
    if (!commentIds?.includes(anchorCommentId)) return;

    // Parts of the text can have comments of their own, so each keeps its ids.
    tr.addMark(
      pos,
      pos + node.nodeSize,
      commentMarkType.create({
        commentIds: [...new Set([...commentIds, ...commentIdsToAdd])],
      }),
    );
  });

  if (!tr.docChanged) return false;

  editor.view.dispatch(tr);
  return true;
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
    const changeId = getElementSuggestionId(element);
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

  /** The suggestions each comment is on, and undefined for any other text. */
  const commentPlaces = new Map<string, Set<string | undefined>>();
  const lastPartIds = new Map<string, string>();
  editor.state.doc.descendants((node) => {
    if (!isReviewable(node)) return;

    const changeMark = node.marks.find(
      (mark) =>
        mark.type.name === "criticChange" &&
        typeof mark.attrs.changeId === "string",
    );
    const commentIds: string[] =
      node.marks.find((mark) => mark.type.name === "commentRef")?.attrs
        .commentIds ?? [];
    for (const commentId of commentIds) {
      const places = commentPlaces.get(commentId) ?? new Set();
      commentPlaces.set(
        commentId,
        places.add(
          changeMark && getSuggestionId(changeMark.attrs as CriticChangeAttrs),
        ),
      );
    }
    if (!changeMark) return;

    const change = changeMark.attrs as CriticChangeAttrs;
    const changeId = getSuggestionId(change);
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

    // Parts can differ: one paragraph loses text, another has it replaced.
    if (existing.kind !== kind) existing.kind = "substitution-old";
    // It stays open until every part of it is resolved.
    if (isResolved(existing.change.extraMetadata)) existing.change = change;

    // Words from two paragraphs or table cells would otherwise run together.
    const lastPartId = lastPartIds.get(changeId) ?? change.changeId;
    if (lastPartId !== change.changeId) existing.oldText += " ";
    lastPartIds.set(changeId, change.changeId);

    const text =
      node.type.name === "hardBreak"
        ? "\n"
        : node.textContent || node.attrs.alt || "Image";
    const link = node.marks.find((mark) => mark.type.name === "link")?.attrs;
    const address: string | undefined = link?.dataMarkdownSrc || link?.href;
    if (change.kind === "addition" || change.kind === "substitution-new") {
      existing.newText += text;
      existing.newLink ??= address;
    } else {
      existing.oldText += text;
      existing.oldLink ??= address;
    }

    existing.commentIds = [...new Set([...existing.commentIds, ...commentIds])];

    changes.set(changeId, existing);
  });

  const suggestionIds = new Map(
    getDocumentCriticChanges(editor.state.doc).map((part) => [
      part.changeId,
      getSuggestionId(part),
    ]),
  );
  for (const change of changes.values()) {
    // An agent can answer any part of the suggestion.
    const rootCommentIds = [...comments.values()]
      .filter(
        ({ parentCommentId }) =>
          suggestionIds.get(parentCommentId ?? "") === change.changeId,
      )
      .map((comment) => comment.id);
    const descendantIds = rootCommentIds.flatMap((commentId) =>
      getCommentDescendantIds(commentId, comments),
    );

    // A comment that also covers other text is not about this suggestion, so it
    // keeps its own place in the rail.
    const ownCommentIds = change.commentIds.filter(
      (commentId) => commentPlaces.get(commentId)?.size === 1,
    );
    change.commentIds = [
      ...new Set([...ownCommentIds, ...rootCommentIds, ...descendantIds]),
    ];
  }

  return [...changes.values()].sort(
    (left, right) => left.anchorTop - right.anchorTop,
  );
}

function getCriticChangeRange(editor: Editor | null, changeId: string) {
  return findMarkedRange(
    editor?.state.doc,
    (mark) =>
      mark.type.name === "criticChange" &&
      getSuggestionId(mark.attrs as CriticChangeAttrs) === changeId,
  );
}

/** Scrolls to this text, unless the reader can see it past the focused box. */
function scrollIntoReach(
  editor: Editor,
  { from, to }: { from: number; to: number },
) {
  const scrollParent = getScrollParent(editor.view.dom);
  if (!scrollParent) return;
  const { top, bottom } = scrollParent.getBoundingClientRect();
  const textTop = editor.view.coordsAtPos(from).top;
  const textBottom = editor.view.coordsAtPos(to, -1).bottom;
  const box = document.activeElement?.getBoundingClientRect();
  // The dock's box is over the page, where the rail's is next to it.
  const isOverText =
    box && box.left < editor.view.dom.getBoundingClientRect().right;
  const clearTo = isOverText ? box.top : bottom;
  if (textTop >= top && textBottom <= clearTo) return;
  scrollParent.scrollTop += textTop - top - (bottom - top) / 3;
}

/** Where the reader is: at the text they're writing about, or the first line. */
function getReadingPosition(editor: Editor, preferred?: number) {
  const scrollParent = getScrollParent(editor.view.dom);
  if (!scrollParent) return null;
  const { top, bottom } = scrollParent.getBoundingClientRect();
  if (preferred !== undefined) {
    const place = editor.view.coordsAtPos(preferred).top;
    if (place >= top && place <= bottom) {
      return { position: preferred, top: place };
    }
  }
  const { left, top: editorTop } = editor.view.dom.getBoundingClientRect();
  // With the start of the document in view, there's nothing above to hold.
  if (editorTop >= top) return null;
  const position = editor.view.posAtCoords({ left: left + 1, top })?.pos;
  return position === undefined
    ? null
    : { position, top: editor.view.coordsAtPos(position).top };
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
    for (const mark of node.marks) {
      if (mark.type.name !== "criticChange") continue;
      if (getSuggestionId(mark.attrs as CriticChangeAttrs) !== changeId) {
        continue;
      }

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
  onUnsavedTextChange,
  onPendingEdit,
  commentsInCode,
  showCommentsInCode,
  onMoveCommentOutOfCode,
  onDismissCommentsInCode,
  mergerRef,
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
  // What's being written in each comment that's open for editing. The rail and
  // the narrow window's box each show a comment, and only one is on screen.
  const [commentDrafts, setCommentDrafts] = useState<
    ReadonlyMap<string, string>
  >(new Map());
  const changeCommentDraft = useCallback(
    (commentId: string, text: string | null) => {
      setCommentDrafts((current) => {
        const next = new Map(current);
        if (text === null) next.delete(commentId);
        else next.set(commentId, text);
        return next;
      });
    },
    [],
  );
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

  const readMarkdown = useCallback(
    (markdown: string) =>
      criticMarkdownToEditorState(markdown, { resolveFileUrl, resolveLinkUrl }),
    [resolveFileUrl, resolveLinkUrl],
  );
  // A file that was merged into the open document, which already shows it.
  const mergedFileRef = useRef<{
    source: string;
    content: ReturnType<typeof readMarkdown>;
  } | null>(null);
  const parsedContent = useMemo(
    () =>
      mergedFileRef.current?.source === sourceMarkdown
        ? mergedFileRef.current.content
        : readMarkdown(sourceMarkdown),
    [readMarkdown, sourceMarkdown],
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
      ...(editorRef.current
        ? getUsedIds(editorRef.current.state.doc).map((id) => ({ id }))
        : []),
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

      const uploads = await Promise.allSettled(
        files.map((file) => backend.saveAsset(file)),
      );
      if (currentEditor.isDestroyed || interactionModeRef.current !== "editing")
        return;
      const links: string[] = [];
      const failed: string[] = [];
      for (const [index, upload] of uploads.entries()) {
        const name = files[index]?.name;
        if (upload.status === "rejected") {
          console.error("Failed to upload attachment:", upload.reason);
          failed.push(name || "the file");
          continue;
        }
        const { mimeType, markdownPath } = upload.value;
        links.push(
          mimeType.startsWith("image/")
            ? `![${name || "Image"}](${markdownPath})`
            : `[${name || "Attachment"}](${markdownPath})`,
        );
      }

      if (links.length > 0) {
        currentEditor
          .chain()
          .focus()
          .insertContent(
            toHtml(links.join("\n\n"), {
              resolveFileUrl,
              resolveLinkUrl,
            }),
          )
          .run();
      }
      // After the cursor has moved past the new links, which closes a hint.
      if (failed.length > 0) setSuggestionHint({ kind: "upload", failed });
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
            suggestDeletion(tr, getSelectedRanges(selection));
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
          if (moved) suggestDeletion(tr, getSelectedRanges(selection));
          const position = positionAfterSuggestion(
            tr.doc,
            tr.mapping.map(target),
          );
          // A drop stays independently reviewable even beside another addition.
          insertSuggestion(
            tr,
            position,
            pasted,
            view.state.schema.marks.criticChange.create(
              createCriticChange("addition", undefined, {
                usedIds: getUsedIds(tr.doc),
              }),
            ),
          );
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
          suggestContent(tr, getSelectedRanges(selection), pasted);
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

          const { selection, tr } = view.state;
          // Autocorrect can replace a word that isn't selected.
          const ranges =
            from === selection.from && to === selection.to
              ? getSelectedRanges(selection)
              : [{ from, to }];
          suggestContent(tr, ranges, [view.state.schema.text(text)]);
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
              usedIds: getUsedIds(view.state.doc),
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

            const isWord = event.ctrlKey || event.altKey;

            // One character for each position, so lengths are distances.
            if (event.key === "Backspace") {
              const textBefore = view.state.doc.textBetween(
                blockStart,
                selection.from,
                undefined,
                getLeafCharacter,
              );
              from -=
                (isWord && textBefore.match(/\S+\s*$/)?.[0].length) ||
                characterLengthAt(textBefore, textBefore.length - 1);
            } else {
              const textAfter = view.state.doc.textBetween(
                selection.to,
                blockEnd,
                undefined,
                getLeafCharacter,
              );
              to +=
                (isWord && textAfter.match(/^\s*\S+/)?.[0].length) ||
                characterLengthAt(textAfter, 0);
            }
          }

          if (from === to) {
            event.preventDefault();
            return true;
          }

          event.preventDefault();

          const tr = view.state.tr;
          suggestDeletion(
            tr,
            selection.empty ? [{ from, to }] : getSelectedRanges(selection),
          );

          const basePos = event.key === "Backspace" ? from : to;
          const mappedPos = tr.mapping.map(basePos, -1);
          tr.setSelection(TextSelection.near(tr.doc.resolve(mappedPos)));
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
        setDraftSuggestion((current) => {
          if (!current) return current;
          const ranges = mapRanges(current.ranges, transaction);
          const [{ from, to }] = ranges;
          const type = from === to ? "insertion" : current.type;
          const sourceText = getDraftSourceText(transaction.doc, {
            type,
            ranges,
          });
          return { ...current, type, ranges, sourceText };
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
    setCommentDrafts((current) => {
      const next = new Map(current);
      for (const id of current.keys()) if (!comments.has(id)) next.delete(id);
      return next.size === current.size ? current : next;
    });
  }, [comments]);

  const revealAnchor = useCallback((id: string) => {
    const currentEditor = editorRef.current;
    const anchor =
      findCommentAnchorElement(currentEditor, id) ??
      findCriticChangeElement(currentEditor, id);
    if (anchor) revealInDetails(anchor);
  }, []);

  const unsavedSuggestion = draftSuggestion?.text.trim()
    ? draftSuggestion.text
    : null;
  const unsavedComments = getUnsavedComments(comments.values(), commentDrafts);
  // The one the reviewer was last in, if there are several.
  const unsavedComment =
    unsavedComments.find(({ id }) => id === selectedCommentId) ??
    unsavedComments[0];
  const unsavedKind = unsavedSuggestion
    ? "suggestion"
    : unsavedComment
      ? unsavedComment.parentCommentId
        ? "reply"
        : "comment"
      : null;
  const revealUnsavedText = () => {
    const currentEditor = editorRef.current;
    if (!currentEditor) return;

    let range: { from: number; to: number } | null = null;
    flushSync(() => {
      if (draftSuggestion && unsavedSuggestion) {
        range = draftSuggestion.ranges[0];
        // Starting its box again puts the cursor in it.
        setDraftSuggestion({ ...draftSuggestion, startedAt: Date.now() });
        return;
      }
      if (!unsavedComment) return;

      const { id } = unsavedComment;
      const suggestionId = criticChanges.find(({ commentIds }) =>
        commentIds.includes(id),
      )?.changeId;
      revealAnchor(id);
      range = findCommentRange(currentEditor.state.doc, id);
      if (range) {
        // The dock shows the threads under the cursor. Moving it with a
        // command would also give the editor focus, a frame after the box.
        currentEditor.view.dispatch(
          currentEditor.state.tr.setSelection(
            TextSelection.create(currentEditor.state.doc, range.from, range.to),
          ),
        );
      }
      setSelectedCommentId(id);
      setSelectedChangeId(suggestionId ?? null);
      setDockedChangeId(suggestionId ?? null);
      setCommentDockDismissed(false);
      setPendingFocusCommentId(id);
    });
    if (range) scrollIntoReach(currentEditor, range);
  };
  const getDraftText = (withLabels = false) => {
    const format = (
      kind: UnsavedText["kind"],
      text: string | null | undefined,
    ) => (withLabels && text ? `Draft ${kind}\n${text}` : text);
    return [
      format("suggestion", unsavedSuggestion),
      ...unsavedComments.map(({ id, parentCommentId }) =>
        format(parentCommentId ? "reply" : "comment", commentDrafts.get(id)),
      ),
    ]
      .filter(Boolean)
      .join("\n\n");
  };
  const revealRef = useRef(revealUnsavedText);
  revealRef.current = revealUnsavedText;
  const draftText = getDraftText();
  // Replacing the workspace's draft on every key can hit React's nested
  // update limit during fast typing. Register it only when the kind changes
  // and let Copy read the latest text, even if a previous copy is in flight.
  const draftTextRef = useRef(draftText);
  useEffect(() => {
    if (draftTextRef.current === draftText) return;
    draftTextRef.current = draftText;
    onPendingEdit?.();
  }, [draftText, onPendingEdit]);
  const hasUnsavedTextRef = useRef(false);
  hasUnsavedTextRef.current = unsavedKind !== null;
  useEffect(() => {
    if (!unsavedKind) return;
    onUnsavedTextChange?.({
      kind: unsavedKind,
      reveal: () => revealRef.current(),
      getText: () => draftTextRef.current,
    });
    return () => onUnsavedTextChange?.(null);
  }, [unsavedKind, onUnsavedTextChange]);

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
    if (mergedFileRef.current?.content === parsedContent) return;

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
      target instanceof Element
        ? getElementSuggestionId(
            target.closest<HTMLElement>(
              ".critic-change[data-critic-change-id]",
            ),
          )
        : null;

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
      // Hiding a half-written comment would look like losing it.
      if (hasUnsavedTextRef.current) return;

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
    currentEditor.commands.addCommentId(comment.id);
    if (suppressNextMarkdownUpdateRef.current) {
      suppressNextMarkdownUpdateRef.current = false;
    }

    setSelectedCommentId(comment.id);
    changeCommentDraft(comment.id, "");
    setPendingFocusCommentId(comment.id);
    // Anything typed next belongs to the comment, so its box has to mount and
    // take focus before the browser handles another key. Suggestions refresh in
    // the same step because a comment on one is shown in its card.
    refreshCriticChangesNow();
    measureLayoutNow();
  }, [
    changeCommentDraft,
    getExistingComments,
    measureLayoutNow,
    refreshCriticChangesNow,
  ]);

  const handleSuggestDeletion = useCallback(() => {
    const currentEditor = editorRef.current;
    if (!currentEditor || currentEditor.state.selection.empty) return;

    currentEditor
      .chain()
      .focus()
      .command(({ tr, state }) => {
        suggestDeletion(tr, getSelectedRanges(state.selection));
        return true;
      })
      .run();
    emitMarkdownChange();
    refreshCriticChanges();
  }, [emitMarkdownChange, refreshCriticChanges]);

  const handleSuggestReplacement = useCallback(() => {
    const currentEditor = editorRef.current;
    if (!currentEditor || currentEditor.state.selection.empty) return;

    const ranges = getSelectedRanges(currentEditor.state.selection);
    const target = { type: "replacement", ranges } as const;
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

    const { tr } = currentEditor.state;
    const changeId = suggestContent(tr, draftSuggestion.ranges, [
      currentEditor.schema.text(nextText),
    ]);
    currentEditor.view.dispatch(tr);
    currentEditor.commands.focus();
    showAppliedSuggestion(changeId);
  }, [draftSuggestion, emitMarkdownChange, refreshCriticChangesNow]);

  const handleSuggestInsertion = useCallback(() => {
    const currentEditor = editorRef.current;
    if (!currentEditor) return;

    const { from } = currentEditor.state.selection;
    const ranges = [{ from, to: from }];
    const target = { type: "insertion", ranges } as const;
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
      // The agent can resolve the thread while a reply to it is being written.
      if (!existingComment.content.trim()) {
        reopenThread(commentId, nextComments);
      }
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
        const didAddCommentId = addCommentIdsToAnchor(
          currentEditor,
          commentId,
          [comment.id],
        );
        if (suppressNextMarkdownUpdateRef.current) {
          suppressNextMarkdownUpdateRef.current = false;
        }
        if (!didAddCommentId) return;
      }

      const nextComments = new Map(commentsRef.current);
      nextComments.set(comment.id, comment);
      commentsRef.current = nextComments;
      setComments(nextComments);
      setSelectedCommentId(comment.id);
      setHoveredCommentId(null);
      changeCommentDraft(comment.id, "");
      setPendingFocusCommentId(comment.id);
      measureLayoutNow();
    },
    [changeCommentDraft, getExistingComments, measureLayoutNow],
  );

  const removeSuggestionComments = useCallback(
    (partIds: string[], currentEditor: Editor) => {
      const directCommentIds = [...commentsRef.current.values()]
        .filter(({ parentCommentId }) =>
          partIds.includes(parentCommentId ?? ""),
        )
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

      const partIds = getSuggestionPartIds(currentEditor.state.doc, changeId);
      currentEditor.chain().focus().acceptCriticChange(changeId).run();
      const nextComments = removeSuggestionComments(partIds, currentEditor);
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

      const partIds = getSuggestionPartIds(currentEditor.state.doc, changeId);
      currentEditor.chain().focus().rejectCriticChange(changeId).run();
      const nextComments = removeSuggestionComments(partIds, currentEditor);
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

      // A reply is written once, beside the first part of the suggestion.
      const [partId = changeId] = getSuggestionPartIds(
        currentEditor.state.doc,
        changeId,
      );
      const comment = createCriticComment(
        {
          parentCommentId: partId,
        },
        {
          existingComments: getExistingComments(),
        },
      );
      suppressNextMarkdownUpdateRef.current = true;
      const didAddCommentId = addCommentIdsToCriticChange(
        currentEditor,
        partId,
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
      changeCommentDraft(comment.id, "");
      setPendingFocusCommentId(comment.id);
      refreshCriticChangesNow();
      measureLayoutNow();
    },
    [
      changeCommentDraft,
      getExistingComments,
      measureLayoutNow,
      refreshCriticChangesNow,
    ],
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

    const range = findCommentRange(currentEditor.state.doc, commentId);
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

  const readReview = (markdown: string, currentEditor: Editor) => {
    // Reuse the original parse, including the time assigned to undated comments.
    const content =
      markdown === sourceMarkdown ? parsedContent : readMarkdown(markdown);
    return {
      content,
      doc: currentEditor.schema.nodeFromJSON(content.doc),
      comments: content.comments,
    };
  };

  /**
   * Whether the document shows every edit in `own`. The code view can change
   * what it doesn't show, such as a list's bullets.
   */
  const showsEdits = (
    base: string,
    before: ReturnType<typeof readReview>,
    live: Pick<MergedReview, "doc" | "comments">,
    own: string,
  ) => {
    const serialize = createSourcePreservingSerializer(base, before.content);
    return [withoutUnsubmitted(live, (id) => commentDrafts.has(id)), live].some(
      ({ doc, comments }) => serialize(doc.toJSON(), comments) === own,
    );
  };

  const mergeFile: RichTextMerger["merge"] = (
    base,
    source,
    own,
    { reattachId, restoring },
  ) => {
    const currentEditor = editorRef.current;
    if (!currentEditor) return null;

    const live = {
      doc: currentEditor.state.doc,
      comments: commentsRef.current,
    };
    const before = readReview(base, currentEditor);
    if (own !== null) {
      const draftSource = restoring ? own : base;
      const draft = restoring ? readReview(own, currentEditor) : before;
      if (!showsEdits(draftSource, draft, live, own)) return null;
    }
    const file = readReview(source, currentEditor);

    const merged = mergeReview(before, live, file, {
      reattachId: own === null ? reattachId : undefined,
      diskSource: restoring
        ? { markdown: source, content: file.content }
        : undefined,
      unfinished: {
        commentDrafts,
        suggestionRanges: draftSuggestion?.ranges ?? [],
      },
      reservedIds: findCommentsInCode(source).flatMap(({ ids }) => ids),
    });
    if (!merged) return null;
    if ("passage" in merged) {
      return own === null ? merged : { passage: merged.passage };
    }

    const { tr } = currentEditor.state;
    updateDocument(tr, merged.doc);
    if (!tr.doc.eq(merged.doc)) return null;
    // Undo is for the reviewer's own edits.
    tr.setMeta("addToHistory", false).setMeta("preventUpdate", true);

    const rename = (id: string) => merged.renamed.get(id) ?? id;
    const openIds = [...commentDrafts.keys()].map(rename);
    let markdown = source;
    if (own !== null) {
      const review = withoutUnsubmitted(merged, (id) => openIds.includes(id));
      const serialized = serializeMergedReview(
        { base, ours: own, theirs: source },
        { ...review, renamed: merged.renamed },
        (text) =>
          text === base
            ? before.content
            : text === source
              ? file.content
              : readMarkdown(text),
        { restoring },
      );
      if (serialized === null) return null;
      markdown = serialized;
    }

    const renameOrNull = (id: string | null) => id && rename(id);
    const box = document.activeElement;
    const caret =
      box instanceof HTMLTextAreaElement
        ? ([box.selectionStart, box.selectionEnd] as const)
        : null;
    const focusedId =
      caret && selectedCommentId && commentDrafts.has(selectedCommentId)
        ? rename(selectedCommentId)
        : null;
    // The phone dock follows the editor selection. Replacing a whole block
    // can map that selection past the comment, even though its anchor survived.
    const focusedRange = focusedId && findCommentRange(tr.doc, focusedId);
    if (focusedRange) {
      tr.setSelection(
        TextSelection.create(tr.doc, focusedRange.from, focusedRange.to),
      );
    }
    const update = () => {
      mergedFileRef.current = { source, content: file.content };
      currentEditor.view.dispatch(tr);
      commentsRef.current = merged.comments;
      setComments(merged.comments);
      if (merged.renamed.size > 0) {
        setCommentDrafts(
          (drafts) =>
            new Map([...drafts].map(([id, text]) => [rename(id), text])),
        );
        setNewCommentDraftIds((ids) => ids.map(rename));
        setSelectedCommentId(renameOrNull);
        setHoveredCommentId(renameOrNull);
        setSelectedChangeId(renameOrNull);
        setHoveredChangeId(renameOrNull);
        setDockedChangeId(renameOrNull);
        // A box with another id is a new one, so it has to take focus again.
        if (focusedId) setPendingFocusCommentId(focusedId);
      }
      refreshCriticChangesNow();
      measureLayoutNow();
    };
    // Text added above what the reviewer is reading would push it away.
    const scrollParent = getScrollParent(currentEditor.view.dom);
    const anchor = selectedCommentId
      ? findCommentRange(currentEditor.state.doc, selectedCommentId)?.from
      : undefined;
    const place = getReadingPosition(
      currentEditor,
      draftSuggestion?.ranges[0].from ?? anchor,
    );
    flushSync(update);
    if (scrollParent && place) {
      const { top } = currentEditor.view.coordsAtPos(
        focusedRange && place.position === anchor
          ? focusedRange.from
          : tr.mapping.map(place.position),
      );
      scrollParent.scrollTop += top - place.top;
    }
    const nextBox = document.activeElement;
    if (caret && nextBox !== box && nextBox instanceof HTMLTextAreaElement) {
      nextBox.setSelectionRange(...caret);
    }

    return markdown;
  };
  useImperativeHandle(mergerRef, () => ({
    merge: mergeFile,
    getUnsavedText: getDraftText,
  }));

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
  const draftId = draftSuggestion?.startedAt;
  // The box checks its place again for each new range function. A new one while
  // the same draft is typed, or the text moves, would undo the reader's scroll.
  const draftRangesRef = useRef(draftSuggestion?.ranges);
  draftRangesRef.current = draftSuggestion?.ranges;
  const getThreadRange = useCallback(
    (currentEditor: Editor) => {
      const draftRanges = draftId ? draftRangesRef.current : undefined;
      if (draftRanges)
        return {
          from: draftRanges[0].from,
          to: draftRanges[draftRanges.length - 1].to,
        };
      if (suggestionId)
        return getCriticChangeRange(currentEditor, suggestionId);
      if (commentId)
        return findCommentRange(currentEditor.state.doc, commentId);
      return null;
    },
    [draftId, suggestionId, commentId],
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
    commentDrafts,
    onCommentDraftChange: changeCommentDraft,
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
                [...comments.values()].some(
                  ({ id, content }) =>
                    !content.trim() ||
                    (commentDrafts.get(id) ?? content) !== content,
                )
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
          commentDrafts={commentDrafts}
          onCommentDraftChange={changeCommentDraft}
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
  onUnsavedTextChange,
  onPendingEdit,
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
  const [drafts, setDrafts] = useState(() => recovery?.leftovers() ?? []);
  const draft = drafts[0];
  const pendingMarkdownRef = useRef<string | (() => string)>(page.content);
  const recentMarkdownRef = useRef<Set<string>>(new Set());
  const previousEditorViewModeRef = useRef<EditorViewMode>(editorViewMode);
  const lastAcceptedMarkdownRef = useRef(page.content);
  const localDirtyRef = useRef(false);
  // The source may contain edits the rich editor cannot represent. Switching
  // views doesn't make those edits safe to merge.
  const hasSourceEditsRef = useRef(false);
  const forceResetKeyRef = useRef(forceResetKey);
  const mergerRef = useRef<RichTextMerger | null>(null);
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
      if (!isDirty) hasSourceEditsRef.current = false;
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
    async (
      nextMarkdown: string,
      intent?: "restore",
    ): Promise<ManualSaveResult> => {
      if (blockedRef.current && intent !== "restore") {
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
        // The file may have changed first, and then both are saved.
        const savedMarkdown =
          (await onSave(page.id, nextMarkdown)) ?? nextMarkdown;
        recovery?.clear(nextMarkdown);
        recovery?.clear(savedMarkdown);
        lastAcceptedMarkdownRef.current = savedMarkdown;
        reportDirtyState(pendingMarkdownRef.current !== savedMarkdown);
        onSaveStateChange(
          pendingMarkdownRef.current === savedMarkdown ? "saved" : "saving",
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

  const flushSave = useCallback(
    async (intent?: "restore"): Promise<ManualSaveResult> => {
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
        recovery?.clear();
        onSaveStateChange("saved");
        return { status: "saved" };
      }

      const result = performSave(nextMarkdown, intent).finally(() => {
        inFlightSaveRef.current = null;
      });
      inFlightSaveRef.current = { markdown: nextMarkdown, result };
      return result;
    },
    [getMarkdown, onSaveStateChange, performSave, recovery],
  );

  const handleMarkdownChange = useCallback(
    (change: string | (() => string), paused = saveBlocked) => {
      if (saveTimer.current) {
        clearTimeout(saveTimer.current);
        saveTimer.current = null;
      }

      onPendingEdit?.();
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
      reportDirtyState(dirty || !!inFlightSaveRef.current);
      if (!dirty && !inFlightSaveRef.current) {
        // Undo can bring back the saved draft even while disk holds another
        // version. Keep any recovery copy until that conflict is resolved.
        if (paused && recovery?.current && typeof pending === "string")
          recovery.remember(pending);
        else if (!paused) recovery?.clear();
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
      onPendingEdit,
      onLocalContentChange,
      onSaveStateChange,
      recovery,
      reportDirtyState,
      saveBlocked,
    ],
  );

  const handleSourceChange = useCallback(
    (markdown: string, paused = saveBlocked) => {
      hasSourceEditsRef.current = true;
      handleMarkdownChange(markdown, paused);
    },
    [handleMarkdownChange, saveBlocked],
  );

  const mergeFile = useCallback<DocumentSaveController["mergeFile"]>(
    (content, { base: previewBase, reattachId } = {}) => {
      const base = previewBase ?? lastAcceptedMarkdownRef.current;
      const own = getMarkdown();
      let merged: string;
      // A preview base omits saved feedback. It cannot establish that the
      // file came back unchanged while the reviewer was editing the source.
      if (hasSourceEditsRef.current && previewBase !== undefined) return null;
      if (previewBase !== undefined && !mergerRef.current) {
        const preview = previewSavedFeedback(base, own, content);
        if (typeof preview !== "string") return preview;
        merged = preview;
      } else if (hasSourceEditsRef.current || !mergerRef.current) {
        // A moved file can come back unchanged. Resume saving in that case.
        if (own !== base && content !== base)
          return getMarkdownConflict(base, own, content);
        merged = content === base ? own : content;
      } else {
        const review = mergerRef.current.merge(
          base,
          content,
          own === base ? null : own,
          { reattachId, restoring: previewBase !== undefined },
        );
        if (typeof review !== "string") return review;
        merged = review;
        setRichTextSourceMarkdown(content);
      }

      lastAcceptedMarkdownRef.current = content;
      handleMarkdownChange(merged, previewBase !== undefined);
      return merged;
    },
    [getMarkdown, handleMarkdownChange],
  );

  const getUnsavedEdits = useCallback(() => {
    const base = lastAcceptedMarkdownRef.current;
    const own = getMarkdown();
    const edits = getOwnMarkdown(base, own);
    const drafts = mergerRef.current?.getUnsavedText(Boolean(edits));
    return [edits, drafts].filter(Boolean).join("\n\n");
  }, [getMarkdown]);

  const rememberConflictDraft = useCallback(() => {
    // The last save may still look clean to the editor, but it is no longer
    // on disk. Reopening this draft must require a decision before any write.
    recovery?.remember(getMarkdown());
  }, [getMarkdown, recovery]);

  useEffect(() => {
    onSaveControllerChange?.({
      flushSave,
      getMarkdown,
      mergeFile,
      getUnsavedEdits,
      rememberConflictDraft,
    });
    return () => onSaveControllerChange?.(null);
  }, [
    flushSave,
    getMarkdown,
    getUnsavedEdits,
    mergeFile,
    onSaveControllerChange,
    rememberConflictDraft,
  ]);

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
      // After an overwrite the editor already shows this. Starting it again
      // would close a comment that's still being written.
      if (pendingMarkdownRef.current === page.content) {
        lastAcceptedMarkdownRef.current = page.content;
        reportDirtyState(false);
        onSaveStateChange("saved");
      } else {
        acceptMarkdown(page.content);
      }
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
  }, [
    acceptMarkdown,
    forceResetKey,
    onSaveStateChange,
    page.content,
    recovery,
    reportDirtyState,
  ]);

  useEffect(() => {
    if (!saveBlocked) {
      // Edits made while a restore was saving had no autosave timer.
      if (localDirtyRef.current && !saveTimer.current) void flushSave();
      return;
    }
    if (!saveTimer.current) return;
    clearTimeout(saveTimer.current);
    saveTimer.current = null;
    onSaveStateChange(
      pendingMarkdownRef.current === lastAcceptedMarkdownRef.current
        ? "saved"
        : "unsaved",
    );
  }, [flushSave, onSaveStateChange, saveBlocked]);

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
        const nextMarkdown = getMarkdown();
        if (localDirtyRef.current || inFlightSaveRef.current) {
          recovery?.remember(
            nextMarkdown,
            saveBlocked ? undefined : page.version,
          );
        } else {
          recovery?.clear();
        }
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
      recovery?.discard(draft);
      setDrafts((current) => current.slice(1));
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
        onMarkdownChange={handleSourceChange}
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
        onUnsavedTextChange={onUnsavedTextChange}
        onPendingEdit={onPendingEdit}
        backend={backend}
        onEditorReady={onEditorReady}
        commentsInCode={commentsInCode}
        showCommentsInCode={
          !commentsInCodeDismissed && interactionMode !== "viewing"
        }
        onMoveCommentOutOfCode={handleMoveCommentOutOfCode}
        onDismissCommentsInCode={dismissCommentsInCode}
        mergerRef={mergerRef}
      />
    );
  return (
    <>
      {editor}
      {draft && draft.content !== page.content && (
        <DraftRecoveryDialog
          filename={activeDocumentPath ?? page.title}
          changed={changed}
          count={drafts.length}
          onDiscard={() => {
            recovery?.discard(draft);
            setDrafts((current) => current.slice(1));
          }}
          onRestore={() => {
            // Any others are offered the next time the file is opened.
            recovery?.adopt(draft);
            setDrafts([]);
            setRichTextSourceMarkdown(draft.content);
            setRichTextSourceVersion((current) => current + 1);
            // Recovery drafts don't record which editor wrote them.
            handleSourceChange(draft.content, changed);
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
  onUnsavedTextChange,
  onPendingEdit,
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
        onUnsavedTextChange={onUnsavedTextChange}
        onPendingEdit={onPendingEdit}
        onLocalContentChange={onLocalContentChange}
        onSaveControllerChange={onSaveControllerChange}
        onPauseAutosave={onPauseAutosave}
        saveBlocked={saveBlocked}
        forceResetKey={forceResetKey}
      />
    </div>
  );
}
