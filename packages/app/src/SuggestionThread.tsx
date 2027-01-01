import { Check, X } from "lucide-react";
import { type ComponentProps, useLayoutEffect, useRef } from "react";
import {
  type CommentActionDefinition,
  type CommentActionsRenderContext,
  type CommentContentRenderContext,
  CommentEditorList,
} from "./CommentEditorList";
import { Textarea } from "./components/ui/textarea";
import type {
  CriticChangeAttrs,
  CriticChangeKind,
  CriticComment,
} from "./critic-markup";
import { SUGGESTED_PARAGRAPH_SENTINEL } from "./editor-extensions";
import type { Range } from "./suggesting-mode";

const SUGGESTION_QUOTE_PREVIEW_LIMIT = 140;

export interface CriticChangeRailItem {
  changeId: string;
  change: CriticChangeAttrs;
  kind: CriticChangeKind;
  oldText: string;
  newText: string;
  /** Where the text links to, if it does. */
  oldLink?: string;
  newLink?: string;
  commentIds: string[];
  anchorTop: number;
  anchorBottom: number;
}

export interface DraftSuggestionState {
  /** Tells one draft from the next, so each takes focus as it opens. */
  startedAt: number;
  type: "insertion" | "replacement";
  /** The text to replace, one range for each table cell, or a caret. */
  ranges: Range[];
  sourceText: string;
  text: string;
}

/** Names a line break, which has no text to quote. */
function getSuggestionText(text: string) {
  return text.trim() || (text.includes("\n") ? "Line break" : "");
}

/** Whether the words stay the same and only their link is different. */
function changesOnlyLink({
  oldText,
  newText,
  oldLink,
  newLink,
}: CriticChangeRailItem) {
  return Boolean(oldText) && oldText === newText && oldLink !== newLink;
}

function getSuggestionPreview(suggestion: CriticChangeRailItem) {
  const oldText = getSuggestionText(suggestion.oldText);
  const newText = getSuggestionText(suggestion.newText);

  if (suggestion.kind === "addition") return newText || "Inserted text";
  if (suggestion.kind === "deletion") return oldText || "Deleted text";
  if (oldText && newText) return `${oldText} -> ${newText}`;
  return oldText || newText || "Changed text";
}

function getSuggestionRootComment(
  suggestion: CriticChangeRailItem,
): CriticComment {
  return {
    id: suggestion.changeId,
    content: getSuggestionPreview(suggestion),
    createdAt: suggestion.change.createdAt,
    authorType: suggestion.change.authorType,
    authorId: suggestion.change.authorId,
    extraMetadata: suggestion.change.extraMetadata,
  };
}

function truncateSuggestionQuote(text: string) {
  if (text.length <= SUGGESTION_QUOTE_PREVIEW_LIMIT) return text;
  return `${text.slice(0, SUGGESTION_QUOTE_PREVIEW_LIMIT)}...`;
}

function renderQuotedSuggestionText(text: string, fallback: string) {
  const withoutParagraphSentinels = text.replaceAll(
    SUGGESTED_PARAGRAPH_SENTINEL,
    "",
  );
  const fullDisplayText =
    withoutParagraphSentinels.trim() ||
    (text.includes(SUGGESTED_PARAGRAPH_SENTINEL)
      ? "Inserted paragraph"
      : fallback);
  const displayText = truncateSuggestionQuote(fullDisplayText);

  return (
    <span className="italic text-slate-600 dark:text-slate-400">
      "{displayText}"
    </span>
  );
}

function SuggestionCommentContent({
  suggestion,
}: {
  suggestion: CriticChangeRailItem;
}) {
  const oldText = getSuggestionText(suggestion.oldText);
  const newText = getSuggestionText(suggestion.newText);

  if (suggestion.kind === "addition") {
    return (
      <>
        <span className="font-semibold text-slate-800 dark:text-slate-200">
          Insert:
        </span>{" "}
        {renderQuotedSuggestionText(newText, "Inserted text")}
      </>
    );
  }

  if (suggestion.kind === "deletion") {
    return (
      <>
        <span className="font-semibold text-slate-800 dark:text-slate-200">
          Delete:
        </span>{" "}
        {renderQuotedSuggestionText(oldText, "Deleted text")}
      </>
    );
  }

  if (changesOnlyLink(suggestion)) {
    const { newLink } = suggestion;
    return (
      <>
        <span className="font-semibold text-slate-800 dark:text-slate-200">
          {newLink ? "Link:" : "Remove link:"}
        </span>{" "}
        {renderQuotedSuggestionText(oldText, "Original text")}
        {newLink ? (
          <>
            {" "}
            <span className="text-slate-500 dark:text-slate-400">to</span>{" "}
            <span className="wrap-anywhere">
              {truncateSuggestionQuote(newLink)}
            </span>
          </>
        ) : null}
      </>
    );
  }

  return (
    <>
      <span className="font-semibold text-slate-800 dark:text-slate-200">
        Replace:
      </span>{" "}
      {renderQuotedSuggestionText(oldText, "Original text")}{" "}
      <span className="text-slate-500 dark:text-slate-400">with</span>{" "}
      {renderQuotedSuggestionText(newText, "Changed text")}
    </>
  );
}

type CommentListProps = ComponentProps<typeof CommentEditorList>;

interface SuggestionThreadProps
  extends Omit<
    CommentListProps,
    "comments" | "renderCommentContent" | "getCommentActions"
  > {
  suggestion: CriticChangeRailItem;
  comments: Map<string, CriticComment>;
  onAcceptSuggestion: (changeId: string) => void;
  onRejectSuggestion: (changeId: string) => void;
  onReplySuggestion: (changeId: string) => void;
  onSetSuggestionResolved: (changeId: string, resolved: boolean) => void;
  onSelectSuggestion?: (changeId: string) => void;
  onFocusSuggestion?: (changeId: string) => void;
  onHoverSuggestion?: (changeId: string | null) => void;
}

/** A suggestion as the first entry in a thread, with its replies below it. */
export function SuggestionThread({
  suggestion,
  comments,
  variant,
  onDeleteComment,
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
  onHoverSuggestion,
  ...listProps
}: SuggestionThreadProps) {
  const { changeId } = suggestion;
  // A file can give a comment the same id as the suggestion it's on.
  let rootId = changeId;
  while (comments.has(rootId)) rootId += "'";
  const suggestionComments = suggestion.commentIds
    .map((commentId) => comments.get(commentId))
    .filter((comment): comment is CriticComment => Boolean(comment));
  const suggestionCommentIds = new Set(
    suggestionComments.map((comment) => comment.id),
  );
  const threadComments = [
    { ...getSuggestionRootComment(suggestion), id: rootId },
    ...suggestionComments.map((comment) =>
      comment.parentCommentId &&
      suggestionCommentIds.has(comment.parentCommentId)
        ? comment
        : { ...comment, parentCommentId: rootId },
    ),
  ];

  const renderCommentContent = ({
    comment,
    defaultContent,
  }: CommentContentRenderContext) =>
    comment.id === rootId ? (
      <SuggestionCommentContent suggestion={suggestion} />
    ) : (
      defaultContent
    );

  // The rail names its icons in tooltips, which a touch screen never shows.
  const labelled = variant === "banner";
  const getCommentActions = ({
    comment,
    defaultActions,
  }: CommentActionsRenderContext): CommentActionDefinition[] =>
    comment.id === rootId
      ? [
          {
            key: "accept",
            label: labelled ? "Accept" : "Accept suggestion",
            icon: <Check className="size-3.5" />,
            compact: !labelled,
            onClick: (event) => {
              event.stopPropagation();
              onAcceptSuggestion(changeId);
            },
          },
          {
            key: "reject",
            label: labelled ? "Reject" : "Reject suggestion",
            tone: "danger",
            icon: <X className="size-3.5" />,
            compact: !labelled,
            onClick: (event) => {
              event.stopPropagation();
              onRejectSuggestion(changeId);
            },
          },
          // Reply while it's open, Reopen once it's resolved. The change
          // is still pending in the text either way.
          ...defaultActions
            .filter(({ key }) => key === "reply" || key === "reopen")
            .map((action) =>
              labelled ? { ...action, compact: false } : action,
            ),
        ]
      : defaultActions;

  return (
    <CommentEditorList
      {...listProps}
      comments={threadComments}
      variant={variant}
      onDeleteComment={(commentId) =>
        commentId === rootId
          ? onRejectSuggestion(changeId)
          : onDeleteComment(commentId)
      }
      onReplyComment={(commentId) =>
        commentId === rootId
          ? onReplySuggestion(changeId)
          : onReplyComment?.(commentId)
      }
      onSetCommentResolved={(commentId, resolved) =>
        commentId === rootId
          ? onSetSuggestionResolved(changeId, resolved)
          : onSetCommentResolved?.(commentId, resolved)
      }
      onSelectComment={(commentId) =>
        commentId === rootId
          ? onSelectSuggestion?.(changeId)
          : onSelectComment?.(commentId)
      }
      onFocusComment={(commentId) =>
        commentId === rootId
          ? onFocusSuggestion?.(changeId)
          : onFocusComment?.(commentId)
      }
      onHoverComment={(commentId) =>
        commentId === rootId
          ? onHoverSuggestion?.(changeId)
          : onHoverComment?.(commentId)
      }
      renderCommentContent={renderCommentContent}
      getCommentActions={getCommentActions}
    />
  );
}

interface DraftSuggestionEditorProps {
  draft: DraftSuggestionState;
  onTextChange?: (text: string) => void;
  onApply?: () => void;
  onCancel?: () => void;
}

/** Where a new insertion or replacement is typed. */
export function DraftSuggestionEditor({
  draft,
  onTextChange,
  onApply,
  onCancel,
}: DraftSuggestionEditorProps) {
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  // In the same step as the click that started it, so the first letters typed
  // don't land in the document. A copy that isn't on screen can't take focus.
  useLayoutEffect(() => {
    const textarea = textareaRef.current;
    textarea?.focus({ preventScroll: true });
    textarea?.setSelectionRange(textarea.value.length, textarea.value.length);
  }, []);

  return (
    <>
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="text-[11px] font-semibold tracking-[0.08em] text-stone-500 dark:text-stone-400 uppercase">
            {draft.type === "replacement" ? "Replacement" : "Insertion"}
          </div>
          <div className="mt-1 line-clamp-2 text-sm leading-5 text-slate-700 dark:text-slate-300">
            {draft.sourceText || "Current cursor position"}
          </div>
        </div>
        <button
          type="button"
          data-testid="draft-suggestion-action-dismiss"
          className="flex size-7 shrink-0 items-center justify-center rounded-full text-stone-500 dark:text-stone-400 transition hover:bg-stone-100 dark:hover:bg-slate-700 focus:outline-none focus-visible:ring-2 focus-visible:ring-stone-300 dark:focus-visible:ring-slate-600"
          aria-label="Cancel suggestion"
          onClick={() => onCancel?.()}
        >
          <X className="size-4" />
        </button>
      </div>
      <Textarea
        ref={textareaRef}
        data-testid="draft-suggestion-editor"
        value={draft.text}
        rows={2}
        // --box is only set in the dock, where the buttons have to stay in reach.
        className="mt-3 max-h-[calc(var(--box)-9rem)]! rounded-lg border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 text-base leading-6 md:text-sm md:leading-6 text-slate-800 dark:text-slate-200 focus-visible:border-emerald-300 dark:focus-visible:border-emerald-600 focus-visible:ring-emerald-100 dark:focus-visible:ring-emerald-900"
        placeholder={
          draft.type === "replacement" ? "Replacement text" : "Inserted text"
        }
        onChange={(event) => {
          onTextChange?.(event.target.value);
        }}
        onKeyDown={(event) => {
          if (
            (event.metaKey || event.ctrlKey) &&
            event.key.toLowerCase() === "enter"
          ) {
            event.preventDefault();
            onApply?.();
          }
        }}
      />
      <div className="mt-3 flex justify-end gap-2">
        <button
          type="button"
          data-testid="draft-suggestion-action-cancel"
          className="inline-flex h-8 items-center gap-1 rounded-lg px-3 text-sm font-medium text-stone-600 dark:text-stone-400 transition hover:bg-stone-100 dark:hover:bg-slate-700 focus:outline-none focus-visible:ring-2 focus-visible:ring-stone-300 dark:focus-visible:ring-slate-600"
          onClick={() => onCancel?.()}
        >
          Cancel
        </button>
        <button
          type="button"
          data-testid="draft-suggestion-action-apply"
          className="inline-flex h-8 items-center gap-1 rounded-lg bg-emerald-600 dark:bg-emerald-700 px-3 text-sm font-medium text-white transition hover:bg-emerald-700 dark:hover:bg-emerald-600 focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-300 dark:focus-visible:ring-emerald-800 disabled:cursor-not-allowed disabled:opacity-50"
          disabled={!draft.text}
          onClick={() => onApply?.()}
        >
          <Check className="size-4" />
          Suggest
        </button>
      </div>
    </>
  );
}
