import type { Editor } from "@tiptap/react";
import {
  type CSSProperties,
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { CommentEditorList, hasUnsavedCommentText } from "./CommentEditorList";
import { type CriticComment, flattenCommentThreads } from "./critic-markup";
import {
  buildCommentThreadRailItems,
  type CommentGroupAnchor,
  type CommentThreadRailItem,
  getDocumentThreads,
  getPreferredCommentId,
  getRootThreadIdForCommentId,
  isInDocumentThread,
  normalizeCommentMeasurement,
  resolveAnchoredRailLayouts,
} from "./document-comments";
import { cn } from "./lib/utils";
import {
  type CriticChangeRailItem,
  DraftSuggestionEditor,
  type DraftSuggestionState,
  SuggestionThread,
} from "./SuggestionThread";

interface DocumentReviewRailProps {
  commentGroups: CommentGroupAnchor[];
  comments: Map<string, CriticComment>;
  suggestions: CriticChangeRailItem[];
  selectedCommentId: string | null;
  hoveredCommentId: string | null;
  selectedChangeId: string | null;
  hoveredChangeId: string | null;
  contentHeight: number;
  className?: string;
  layout?: "anchored" | "flow";
  testId?: string;
  commentDrafts: ReadonlyMap<string, string>;
  onCommentDraftChange: (commentId: string, text: string | null) => void;
  onDeleteComment: (commentId: string) => void;
  onUpdateComment: (commentId: string, nextContent: string) => void;
  onReplyComment: (commentId: string) => void;
  onSetCommentResolved: (commentId: string, resolved: boolean) => void;
  onSelectComment: (commentId: string) => void;
  onFocusComment: (commentId: string) => void;
  onHoverComment: (commentId: string | null) => void;
  onAcceptSuggestion: (changeId: string) => void;
  onRejectSuggestion: (changeId: string) => void;
  onReplySuggestion: (changeId: string) => void;
  onSetSuggestionResolved: (changeId: string, resolved: boolean) => void;
  onSelectSuggestion: (changeId: string) => void;
  onFocusSuggestion: (changeId: string) => void;
  /** Brings a comment's or suggestion's text into view if it is folded away. */
  onRevealAnchor?: (id: string) => void;
  onHoverSuggestion: (changeId: string | null) => void;
  pendingFocusCommentId?: string | null;
  newCommentDraftIds?: string[];
  onAutoFocusComment?: (commentId: string) => void;
  draftSuggestion?: DraftSuggestionState | null;
  onDraftSuggestionTextChange?: (text: string) => void;
  onApplyDraftSuggestion?: () => void;
  onCancelDraftSuggestion?: () => void;
  editor?: Editor | null;
}

function railLayoutItemClass(layout: "anchored" | "flow") {
  return cn(
    "left-0 right-0 rounded-xl border border-transparent bg-transparent shadow-none transition-all duration-200 ease-out will-change-transform",
    layout === "anchored" ? "absolute" : "relative",
  );
}

function railLayoutItemStyle(
  layout: "anchored" | "flow",
  railTop: number,
): CSSProperties | undefined {
  return layout === "anchored" ? { top: railTop } : undefined;
}

export function DocumentReviewRail({
  commentGroups,
  comments,
  suggestions,
  selectedCommentId,
  hoveredCommentId,
  selectedChangeId,
  hoveredChangeId,
  contentHeight,
  className,
  layout: railLayout = "anchored",
  testId,
  commentDrafts,
  onCommentDraftChange,
  onDeleteComment,
  onUpdateComment,
  onReplyComment,
  onSetCommentResolved,
  onSelectComment,
  onFocusComment,
  onHoverComment,
  onAcceptSuggestion,
  onRejectSuggestion,
  onReplySuggestion,
  onSetSuggestionResolved,
  onSelectSuggestion,
  onFocusSuggestion,
  onRevealAnchor,
  onHoverSuggestion,
  pendingFocusCommentId = null,
  newCommentDraftIds = [],
  onAutoFocusComment,
  draftSuggestion = null,
  onDraftSuggestionTextChange,
  onApplyDraftSuggestion,
  onCancelDraftSuggestion,
  editor = null,
}: DocumentReviewRailProps) {
  const itemRefs = useRef(new Map<string, HTMLDivElement>());
  const [itemHeights, setItemHeights] = useState<Record<string, number>>({});

  const activeRootThreadId = useMemo(
    () => getRootThreadIdForCommentId(selectedCommentId, comments),
    [comments, selectedCommentId],
  );

  const suggestionCommentIds = useMemo(
    () => new Set(suggestions.flatMap((suggestion) => suggestion.commentIds)),
    [suggestions],
  );

  const visibleCommentThreads = useMemo(
    () =>
      buildCommentThreadRailItems(
        commentGroups
          .map((group) => ({
            ...group,
            commentIds: group.commentIds.filter(
              (commentId) =>
                !suggestionCommentIds.has(commentId) &&
                !isInDocumentThread(commentId, comments),
            ),
          }))
          .filter((group) => group.commentIds.length > 0),
        comments,
      )
        .map((item) => {
          const visibleComments = item.commentIds
            .map((commentId) => comments.get(commentId))
            .filter((comment): comment is CriticComment => Boolean(comment));

          if (visibleComments.length === 0) return null;

          return {
            ...item,
            visibleComments,
          };
        })
        .filter(
          (
            item,
          ): item is CommentThreadRailItem & {
            visibleComments: CriticComment[];
          } => Boolean(item),
        ),
    [commentGroups, comments, suggestionCommentIds],
  );

  const commentEntries = useMemo(
    () =>
      visibleCommentThreads.map((thread) => ({
        type: "comment" as const,
        key: `comment:${thread.key}`,
        wholeDocument: false,
        anchorTop: thread.anchorTop,
        anchorBottom: thread.anchorBottom,
        thread,
      })),
    [visibleCommentThreads],
  );

  const documentEntries = useMemo(
    () =>
      getDocumentThreads(comments).map((thread) => {
        const visibleComments = flattenCommentThreads([thread]);
        return {
          type: "comment" as const,
          key: `comment:${thread.comment.id}`,
          wholeDocument: true,
          anchorTop: 0,
          anchorBottom: 0,
          thread: {
            rootCommentId: thread.comment.id,
            commentIds: visibleComments.map((comment) => comment.id),
            visibleComments,
          },
        };
      }),
    [comments],
  );

  const suggestionEntries = useMemo(
    () =>
      suggestions.map((suggestion) => ({
        type: "suggestion" as const,
        key: `suggestion:${suggestion.changeId}`,
        anchorTop: suggestion.anchorTop,
        anchorBottom: suggestion.anchorBottom,
        suggestion,
      })),
    [suggestions],
  );

  const draftAnchorTop = useMemo(() => {
    if (!draftSuggestion || !editor) return 0;
    try {
      const editorElement = editor.view.dom as HTMLElement;
      const editorRect = editorElement.getBoundingClientRect();
      const coords = editor.view.coordsAtPos(draftSuggestion.ranges[0].from);
      return coords.top - editorRect.top;
    } catch {
      return 0;
    }
  }, [draftSuggestion, editor]);

  const draftEntry = useMemo(() => {
    if (!draftSuggestion) return null;
    return {
      type: "draft" as const,
      key: "__draft_suggestion__",
      anchorTop: draftAnchorTop,
      anchorBottom: draftAnchorTop + 20,
    };
  }, [draftSuggestion, draftAnchorTop]);

  const activeSuggestionIdForComment = useMemo(
    () =>
      selectedCommentId
        ? (suggestions.find((suggestion) =>
            suggestion.commentIds.includes(selectedCommentId),
          )?.changeId ?? null)
        : null,
    [selectedCommentId, suggestions],
  );

  const layouts = useMemo(() => {
    const entries = [
      ...documentEntries,
      ...[
        ...suggestionEntries,
        ...commentEntries,
        ...(draftEntry ? [draftEntry] : []),
      ].sort((left, right) => left.anchorTop - right.anchorTop),
    ];
    const activeSuggestionId = selectedChangeId ?? activeSuggestionIdForComment;
    const activeKey =
      draftEntry?.key ??
      (activeSuggestionId && `suggestion:${activeSuggestionId}`) ??
      (activeRootThreadId && `comment:${activeRootThreadId}`);

    return resolveAnchoredRailLayouts(entries, itemHeights, activeKey);
  }, [
    activeRootThreadId,
    activeSuggestionIdForComment,
    commentEntries,
    documentEntries,
    draftEntry,
    itemHeights,
    selectedChangeId,
    suggestionEntries,
  ]);

  const setItemRef = useCallback((key: string, node: HTMLDivElement | null) => {
    if (node) {
      itemRefs.current.set(key, node);
    } else {
      itemRefs.current.delete(key);
    }
  }, []);

  useLayoutEffect(() => {
    if (layouts.length === 0) {
      setItemHeights((current) =>
        Object.keys(current).length === 0 ? current : {},
      );
      return;
    }

    const updateHeights = () => {
      setItemHeights((current) => {
        const next: Record<string, number> = {};
        let changed = false;

        for (const layout of layouts) {
          const element = itemRefs.current.get(layout.key);
          const measuredHeight = Math.ceil(
            element?.getBoundingClientRect().height ?? 0,
          );
          const height =
            measuredHeight > 0
              ? Math.ceil(normalizeCommentMeasurement(measuredHeight, 1))
              : (current[layout.key] ?? 0);
          next[layout.key] = height;
          if (current[layout.key] !== height) {
            changed = true;
          }
        }

        if (
          !changed &&
          Object.keys(current).length === Object.keys(next).length
        ) {
          return current;
        }

        return next;
      });
    };

    updateHeights();

    const resizeObserver = new ResizeObserver(() => {
      updateHeights();
    });

    for (const layout of layouts) {
      const element = itemRefs.current.get(layout.key);
      if (element) {
        resizeObserver.observe(element);
      }
    }

    return () => {
      resizeObserver.disconnect();
    };
  }, [layouts]);

  const railHeight =
    railLayout === "flow"
      ? undefined
      : Math.max(contentHeight, layouts.at(-1)?.railBottom ?? 0) + 24;

  const hasDraftOnly = layouts.length === 0 && !draftSuggestion;
  if (hasDraftOnly) {
    return <aside className={cn("min-w-0", className)} aria-hidden="true" />;
  }

  return (
    <aside className={cn("min-w-0", className)} data-testid={testId}>
      <div
        className={cn(railLayout === "flow" ? "grid gap-3" : "relative")}
        style={railHeight ? { minHeight: railHeight } : undefined}
      >
        {layouts.map((layout) => {
          if (layout.type === "comment") {
            const isSelected =
              !!activeRootThreadId &&
              layout.thread.rootCommentId === activeRootThreadId;
            // Folding a half-written comment would look like losing it.
            const isExpanded =
              isSelected ||
              hasUnsavedCommentText(
                layout.thread.visibleComments,
                commentDrafts,
              );
            const primaryCommentId =
              getPreferredCommentId(
                layout.thread.commentIds,
                selectedCommentId,
              ) ?? layout.thread.visibleComments[0]?.id;

            return (
              <div
                key={layout.key}
                ref={(node) => setItemRef(layout.key, node)}
                data-testid={`comment-thread-${layout.thread.rootCommentId}`}
                data-comment-thread-container="true"
                className={cn(
                  railLayoutItemClass(railLayout),
                  isSelected
                    ? "border-[#DFDFDC] dark:border-slate-600 bg-white dark:bg-card shadow-[0_20px_48px_rgba(57,47,38,0.14)] dark:shadow-[0_20px_48px_rgba(0,0,0,0.4)]"
                    : "",
                  isSelected && "-translate-x-2",
                  isExpanded ? "cursor-default" : "cursor-pointer",
                )}
                style={railLayoutItemStyle(railLayout, layout.railTop)}
                onMouseEnter={() => {
                  if (primaryCommentId) {
                    onHoverComment(primaryCommentId);
                  }
                }}
                onMouseLeave={() => onHoverComment(null)}
                onClick={() => {
                  if (!primaryCommentId) return;
                  onRevealAnchor?.(primaryCommentId);
                  if (isExpanded) return;
                  onFocusComment(primaryCommentId);
                }}
              >
                <CommentEditorList
                  comments={layout.thread.visibleComments}
                  wholeDocument={layout.wholeDocument}
                  variant="rail"
                  className={cn(!isExpanded && "pointer-events-none")}
                  interactive={isExpanded}
                  collapseResolved={!isExpanded}
                  selectedCommentId={selectedCommentId}
                  hoveredCommentId={hoveredCommentId}
                  commentDrafts={commentDrafts}
                  onCommentDraftChange={onCommentDraftChange}
                  onDeleteComment={onDeleteComment}
                  onUpdateComment={onUpdateComment}
                  onReplyComment={onReplyComment}
                  onSetCommentResolved={onSetCommentResolved}
                  onSelectComment={onSelectComment}
                  onFocusComment={onFocusComment}
                  onHoverComment={onHoverComment}
                  pendingFocusCommentId={pendingFocusCommentId}
                  newCommentDraftIds={newCommentDraftIds}
                  onAutoFocusComment={onAutoFocusComment}
                />
              </div>
            );
          }

          if (layout.type === "draft") {
            return (
              <div
                key={layout.key}
                ref={(node) => setItemRef(layout.key, node)}
                data-testid="draft-suggestion-thread"
                data-suggestion-thread-container="true"
                className={cn(
                  railLayoutItemClass(railLayout),
                  "-translate-x-2 border-[#DFDFDC] dark:border-slate-600 bg-white dark:bg-card px-4 py-3 shadow-[0_20px_48px_rgba(57,47,38,0.14)] dark:shadow-[0_20px_48px_rgba(0,0,0,0.4)]",
                )}
                style={railLayoutItemStyle(railLayout, layout.railTop)}
              >
                {draftSuggestion ? (
                  <DraftSuggestionEditor
                    key={draftSuggestion.startedAt}
                    draft={draftSuggestion}
                    onTextChange={onDraftSuggestionTextChange}
                    onApply={onApplyDraftSuggestion}
                    onCancel={onCancelDraftSuggestion}
                  />
                ) : null}
              </div>
            );
          }

          const suggestion = layout.suggestion;
          const isSelected = selectedChangeId === suggestion.changeId;
          const isHovered = hoveredChangeId === suggestion.changeId;

          return (
            <div
              key={layout.key}
              ref={(node) => setItemRef(layout.key, node)}
              data-testid={`suggestion-thread-${suggestion.changeId}`}
              data-suggestion-thread-container="true"
              className={cn(
                railLayoutItemClass(railLayout),
                isSelected
                  ? "-translate-x-2 border-[#DFDFDC] dark:border-slate-600 bg-white dark:bg-card shadow-[0_20px_48px_rgba(57,47,38,0.14)] dark:shadow-[0_20px_48px_rgba(0,0,0,0.4)]"
                  : "",
                isHovered && !isSelected && "cursor-pointer",
              )}
              style={railLayoutItemStyle(railLayout, layout.railTop)}
              onMouseEnter={() => onHoverSuggestion(suggestion.changeId)}
              onMouseLeave={() => onHoverSuggestion(null)}
              onPointerDown={() => onSelectSuggestion(suggestion.changeId)}
              onClick={() => {
                onRevealAnchor?.(suggestion.changeId);
                if (isSelected) return;
                onFocusSuggestion(suggestion.changeId);
              }}
            >
              <SuggestionThread
                suggestion={suggestion}
                comments={comments}
                variant="rail"
                collapseResolved={
                  !isSelected &&
                  !suggestion.commentIds.includes(selectedCommentId ?? "")
                }
                selectedCommentId={
                  selectedCommentId ?? (isSelected ? suggestion.changeId : null)
                }
                hoveredCommentId={
                  hoveredCommentId ?? (isHovered ? suggestion.changeId : null)
                }
                commentDrafts={commentDrafts}
                onCommentDraftChange={onCommentDraftChange}
                onDeleteComment={onDeleteComment}
                onUpdateComment={onUpdateComment}
                onReplyComment={onReplyComment}
                onSetCommentResolved={onSetCommentResolved}
                onSelectComment={onSelectComment}
                onFocusComment={onFocusComment}
                onHoverComment={onHoverComment}
                onAcceptSuggestion={onAcceptSuggestion}
                onRejectSuggestion={onRejectSuggestion}
                onReplySuggestion={onReplySuggestion}
                onSetSuggestionResolved={onSetSuggestionResolved}
                onSelectSuggestion={onSelectSuggestion}
                onFocusSuggestion={onFocusSuggestion}
                onHoverSuggestion={onHoverSuggestion}
                pendingFocusCommentId={pendingFocusCommentId}
                newCommentDraftIds={newCommentDraftIds}
                onAutoFocusComment={onAutoFocusComment}
              />
            </div>
          );
        })}
      </div>
    </aside>
  );
}
