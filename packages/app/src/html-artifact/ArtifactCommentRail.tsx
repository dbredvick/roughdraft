import {
  AlertTriangle,
  ArrowUpRight,
  Bot,
  Check,
  ChevronRight,
  EyeOff,
  Maximize2,
  MoveHorizontal,
  RotateCcw,
  Trash2,
  User,
} from "lucide-react";
import {
  type KeyboardEvent,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { Button } from "../components/ui/button";
import { Textarea } from "../components/ui/textarea";
import { cn } from "../lib/utils";
import { ElementChip } from "./ArtifactFrame";
import type { AnchorPosition, ArtifactPart } from "./artifact-protocol";
import { RevisionExcerpt } from "./ArtifactRoundChanges";
import {
  type HtmlReviewReply,
  type HtmlReviewRound,
  type HtmlReviewThread,
  threadNumber,
} from "./html-artifact-api";
import {
  changeExcerpts,
  type PartChanges,
  type ThreadRoundStatus,
} from "./review-rounds";

interface ArtifactCommentRailProps {
  threads: HtmlReviewThread[];
  positions: Map<string, AnchorPosition>;
  frameReady: boolean;
  /** The width the artifact is rendered at now, once known. */
  frameWidth: number | null;
  /** The widest the frame can be in this window. */
  availableWidth: number | null;
  /** Switch the frame to the layout a comment was made at. */
  onShowAtWidth: (width: number) => void;
  selectedThreadId: string | null;
  onSelectThread: (threadId: string) => void;
  onHoverThread: (threadId: string | null) => void;
  /** Replies being written, by thread. Kept by the workspace, because the rail
   * goes away with its sheet and with the window's width. */
  replyDrafts: ReadonlyMap<string, string>;
  /** Null when it's no longer being written. */
  onReplyDraftChange: (threadId: string, text: string | null) => void;
  /** Bumped to put the cursor in the selected thread's reply. */
  replyFocusKey: number;
  onReply: (threadId: string, body: string) => Promise<void>;
  onSetResolved: (threadId: string, resolved: boolean) => Promise<void>;
  onEdit?: (thread: HtmlReviewThread) => void;
  onDelete: (threadId: string) => Promise<void>;
  /** The round the reviewer last finished, if any. */
  lastReview: HtmlReviewRound | undefined;
  /** Where each thread open at the end of that round stands now. */
  roundStatuses: Map<string, ThreadRoundStatus>;
  /** Null until both the saved and the current page are known. */
  partChanges: (PartChanges & { outsidePartsChanged: boolean }) | null;
  showChanges: boolean;
  onShowChangesChange: (show: boolean) => void;
  onOpenChanges: () => void;
  onJumpToThread: (threadId: string) => void;
  currentParts?: ArtifactPart[];
  readOnly: boolean;
}

export function ArtifactCommentRail({
  threads,
  positions,
  frameReady,
  frameWidth,
  availableWidth,
  onShowAtWidth,
  selectedThreadId,
  onSelectThread,
  onHoverThread,
  replyDrafts,
  onReplyDraftChange,
  replyFocusKey,
  onReply,
  onSetResolved,
  onEdit,
  onDelete,
  lastReview,
  roundStatuses,
  partChanges,
  showChanges,
  onShowChangesChange,
  onOpenChanges,
  onJumpToThread,
  currentParts,
  readOnly,
}: ArtifactCommentRailProps) {
  const [resolvedOpen, setResolvedOpen] = useState(false);
  const roundThreads = threads.filter((thread) => roundStatuses.has(thread.id));
  const otherOpen = threads.filter(
    (thread) => thread.status === "open" && !roundStatuses.has(thread.id),
  );
  const otherResolved = threads.filter(
    (thread) => thread.status === "resolved" && !roundStatuses.has(thread.id),
  );
  // Folding a half-written reply away would look like losing it.
  const showResolved =
    resolvedOpen || otherResolved.some((thread) => replyDrafts.has(thread.id));
  const previous = new Map(lastReview?.parts?.map((part) => [part.id, part]));
  const current = new Map(currentParts?.map((part) => [part.id, part]));
  const moved = new Set(partChanges?.moved.map((part) => part.id));
  const railRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    if (!selectedThreadId) return;
    railRef.current
      ?.querySelector('[data-selected="true"]')
      ?.scrollIntoView?.({ block: "nearest" });
  }, [selectedThreadId]);

  const renderThread = (thread: HtmlReviewThread) => {
    // A missing bridge response is still loading. Detached is a confirmed miss.
    const position = frameReady ? positions.get(thread.id) : undefined;
    const located = position?.status;
    const roundStatus = roundStatuses.get(thread.id) ?? null;
    const id = thread.anchor?.id;
    const before = id ? previous.get(id) : undefined;
    const after = id ? current.get(id) : undefined;
    const anchored = position?.status === "anchored" ? position : undefined;
    const textMayHaveChanged = id
      ? before?.hash !== after?.hash
      : partChanges?.outsidePartsChanged;
    let excerpts = null;
    if (roundStatus && anchored?.revision) {
      excerpts = changeExcerpts(
        thread.anchor?.quote?.exact,
        anchored.revision.text,
      );
    } else if (
      roundStatus &&
      anchored &&
      !anchored.quoteLost &&
      textMayHaveChanged
    ) {
      excerpts =
        changeExcerpts(
          anchored.widened ? before?.excerpt : thread.anchor?.text,
          anchored.widened ? after?.excerpt : anchored.excerpt,
        ) ?? changeExcerpts(before?.excerpt, after?.excerpt);
    }
    const relocated = !!id && moved.has(id);
    // Any width difference can cross one of the artifact's own breakpoints,
    // so compare pixels, not layout classes. 0 means unknown (older sidecars).
    const madeAt = Math.round(thread.anchor?.viewport.width ?? 0);
    return (
      <ThreadCard
        key={thread.id}
        thread={thread}
        roundStatus={roundStatus}
        excerpts={excerpts}
        relocated={relocated}
        readOnly={readOnly}
        onJump={
          roundStatus && anchored ? () => onJumpToThread(thread.id) : undefined
        }
        sectionJump={
          !!anchored?.widened && !anchored.revision && !anchored.quoteRects
        }
        widened={!!anchored?.widened}
        quoteLost={!!anchored?.quoteLost}
        detached={located === "detached"}
        hidden={located === "hidden"}
        madeAtWidth={
          frameReady &&
          madeAt > 0 &&
          frameWidth !== null &&
          madeAt !== Math.round(frameWidth)
            ? madeAt
            : null
        }
        availableWidth={availableWidth}
        onShowAtWidth={() => onShowAtWidth(madeAt)}
        selected={thread.id === selectedThreadId}
        onSelect={() => onSelectThread(thread.id)}
        onHover={(hovering) => onHoverThread(hovering ? thread.id : null)}
        replyDraft={replyDrafts.get(thread.id)}
        onReplyChange={(text) => onReplyDraftChange(thread.id, text)}
        focusKey={thread.id === selectedThreadId ? replyFocusKey : 0}
        onReply={(body) => onReply(thread.id, body)}
        onSetResolved={(resolved) => onSetResolved(thread.id, resolved)}
        onEdit={
          onEdit &&
          thread.by === "user" &&
          thread.anchor &&
          thread.status === "open"
            ? () => onEdit(thread)
            : undefined
        }
        onDelete={() => onDelete(thread.id)}
      />
    );
  };

  return (
    <aside
      ref={railRef}
      data-testid="html-artifact-rail"
      className="-mx-3 flex min-h-0 flex-col gap-2 overflow-y-auto px-3 pt-0.5 pb-10"
    >
      {lastReview ? (
        <RoundSummary
          lastReview={lastReview}
          roundStatuses={roundStatuses}
          partChanges={partChanges}
          showChanges={showChanges}
          onShowChangesChange={onShowChangesChange}
          onOpenChanges={onOpenChanges}
        />
      ) : null}
      {roundThreads.map(renderThread)}
      {otherOpen.map(renderThread)}
      {threads.length === 0 && !readOnly ? (
        <p
          data-testid="html-artifact-rail-empty"
          className="rounded-xl border border-dashed border-[#DFDFDC] px-3 py-4 text-[13px] leading-5 text-stone-600 dark:border-slate-700 dark:text-slate-300"
        >
          Select words on the page and choose <strong>Comment</strong>. To
          comment on a whole section or element, choose{" "}
          <strong>Pin a comment</strong> or press <kbd>C</kbd>, then click it.
        </p>
      ) : null}
      {otherResolved.length > 0 ? (
        <div className="mt-2">
          <button
            type="button"
            data-testid="html-artifact-resolved-toggle"
            aria-expanded={showResolved}
            className="flex items-center gap-1 px-1 text-[0.75rem] font-medium text-stone-400 hover:text-stone-600 dark:text-slate-500 dark:hover:text-slate-300"
            onClick={() => setResolvedOpen(!showResolved)}
          >
            <ChevronRight
              className={cn(
                "size-3.5 transition-transform",
                showResolved && "rotate-90",
              )}
            />
            Resolved ({otherResolved.length})
          </button>
          {showResolved ? (
            <div className="mt-2 flex flex-col gap-2 opacity-75">
              {otherResolved.map(renderThread)}
            </div>
          ) : null}
        </div>
      ) : null}
    </aside>
  );
}

function ThreadCard({
  thread,
  roundStatus,
  excerpts,
  relocated,
  readOnly,
  onJump,
  sectionJump,
  widened,
  quoteLost,
  detached,
  hidden,
  madeAtWidth,
  availableWidth,
  onShowAtWidth,
  selected,
  onSelect,
  onHover,
  replyDraft,
  onReplyChange,
  focusKey,
  onReply,
  onSetResolved,
  onEdit,
  onDelete,
}: {
  thread: HtmlReviewThread;
  roundStatus: ThreadRoundStatus | null;
  excerpts: ReturnType<typeof changeExcerpts>;
  relocated: boolean;
  readOnly: boolean;
  onJump?: () => void;
  sectionJump: boolean;
  /** The clicked part was rewritten; the pin marks the part around it. */
  widened: boolean;
  /** The quoted words were rewritten; the pin marks the element around them. */
  quoteLost: boolean;
  detached: boolean;
  /** On the page but not shown at the current width. */
  hidden: boolean;
  /** Set when the comment was made at a different layout than shown now. */
  madeAtWidth: number | null;
  availableWidth: number | null;
  onShowAtWidth: () => void;
  selected: boolean;
  onSelect: () => void;
  onHover: (hovering: boolean) => void;
  /** Undefined unless a reply is being written. */
  replyDraft: string | undefined;
  onReplyChange: (text: string | null) => void;
  /** Puts the cursor in the reply when it changes to anything but 0. */
  focusKey: number;
  onReply: (body: string) => Promise<void>;
  onSetResolved: (resolved: boolean) => Promise<void>;
  onEdit?: () => void;
  onDelete: () => Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const resolved = thread.status === "resolved";

  const reply = replyDraft ?? "";
  const hasReplyText = !!reply.trim();
  // Also while it's empty for a moment, so the box stays put for a new start.
  const isReplying = replyDraft !== undefined;
  const replyRef = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => {
    const input = replyRef.current;
    if (!focusKey || !input) return;
    input.focus();
    input.setSelectionRange(input.value.length, input.value.length);
  }, [focusKey]);

  const run = async (action: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    try {
      await action();
    } catch {
      // The workspace shows the error; keep the reviewer's draft reply.
    } finally {
      setBusy(false);
    }
  };

  const submitReply = () =>
    run(async () => {
      const body = reply.trim();
      if (!body) return;
      await onReply(body);
    });

  const handleReplyKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
      event.preventDefault();
      void submitReply();
    }
  };

  return (
    <div
      data-testid={`html-artifact-thread-${thread.id}`}
      data-selected={selected || undefined}
      className={cn(
        "cursor-pointer rounded-xl border px-3 py-2.5 transition-all duration-200 ease-out",
        selected
          ? "border-[#DFDFDC] bg-white shadow-[0_8px_22px_rgba(57,47,38,0.12)] dark:border-slate-600 dark:bg-slate-800 dark:shadow-[0_8px_22px_rgba(0,0,0,0.4)]"
          : "border-transparent hover:border-[#E8E3DB] hover:bg-white/70 dark:hover:border-slate-700 dark:hover:bg-slate-800/60",
      )}
      onClick={onSelect}
      onMouseEnter={() => onHover(true)}
      onMouseLeave={() => onHover(false)}
    >
      <div className="flex items-center gap-2">
        <span
          className={cn(
            "flex size-5 shrink-0 items-center justify-center rounded-full rounded-bl-[3px] text-[10px] font-bold",
            resolved
              ? "bg-stone-200 text-stone-600 dark:bg-slate-700 dark:text-slate-300"
              : "bg-[#ffd000] text-[#2B2420]",
          )}
        >
          {threadNumber(thread)}
        </span>
        {thread.anchor?.quote ? (
          <span className="min-w-0 flex-1" />
        ) : (
          <ElementChip anchor={thread.anchor} className="flex-1" />
        )}
        {roundStatus ? (
          <RoundTag threadId={thread.id} status={roundStatus} />
        ) : null}
      </div>
      {thread.anchor?.quote ? (
        <ElementChip anchor={thread.anchor} className="mt-2" />
      ) : null}
      {madeAtWidth !== null ? (
        <MadeAtWidth
          threadId={thread.id}
          width={madeAtWidth}
          availableWidth={availableWidth}
          onShow={onShowAtWidth}
        />
      ) : null}
      {hidden ? (
        <div
          data-testid={`html-artifact-thread-${thread.id}-hidden`}
          className="mt-2 flex items-start gap-1.5 rounded-lg bg-stone-100 px-2 py-1.5 text-[11.5px] leading-4 text-stone-600 dark:bg-slate-800 dark:text-slate-300"
        >
          <EyeOff className="mt-px size-3.5 shrink-0" />
          <span>
            {thread.anchor?.quote
              ? "The words you quoted are hidden."
              : "The pinned element is hidden."}
          </span>
        </div>
      ) : null}
      {quoteLost && !hidden ? (
        <div
          data-testid={`html-artifact-thread-${thread.id}-quote-lost`}
          className="mt-2 flex items-start gap-1.5 rounded-lg bg-stone-100 px-2 py-1.5 text-[11.5px] leading-4 text-stone-600 dark:bg-slate-800 dark:text-slate-300"
        >
          <Maximize2 className="mt-px size-3.5 shrink-0" />
          <span>
            The words you quoted were rewritten. The pin marks the part around
            them.
          </span>
        </div>
      ) : null}
      {widened && !quoteLost && !hidden ? (
        <div
          data-testid={`html-artifact-thread-${thread.id}-widened`}
          className="mt-2 flex items-start gap-1.5 rounded-lg bg-stone-100 px-2 py-1.5 text-[11.5px] leading-4 text-stone-600 dark:bg-slate-800 dark:text-slate-300"
        >
          <Maximize2 className="mt-px size-3.5 shrink-0" />
          <span>
            What you pinned was rewritten. The pin marks the part around it.
          </span>
        </div>
      ) : null}
      {detached ? (
        <div
          data-testid={`html-artifact-thread-${thread.id}-detached`}
          className="mt-2 flex items-start gap-1.5 rounded-lg bg-amber-50 px-2 py-1.5 text-[11.5px] leading-4 text-amber-900 dark:bg-amber-950 dark:text-amber-200"
        >
          <AlertTriangle className="mt-px size-3.5 shrink-0" />
          <span>
            {thread.anchor?.id
              ? "The part this was pinned to is no longer on the page."
              : "Couldn't find where this comment was pinned."}
          </span>
        </div>
      ) : null}
      <div className="mt-2 space-y-2.5">
        <Message by={thread.by} body={thread.body} />
        {thread.replies.map((item: HtmlReviewReply) => (
          <Message key={item.id} by={item.by} body={item.body} />
        ))}
        {resolved && thread.resolution ? (
          <p className="text-[12px] text-stone-500 italic dark:text-slate-400">
            Resolved: {thread.resolution}
          </p>
        ) : null}
      </div>
      {excerpts || onJump ? (
        <div
          data-testid={`html-artifact-thread-${thread.id}-revision`}
          className="mt-2.5"
        >
          {excerpts ? <RevisionExcerpt {...excerpts} /> : null}
          {onJump ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="mt-1"
              data-testid={`html-artifact-thread-${thread.id}-jump`}
              onClick={(event) => {
                event.stopPropagation();
                onJump();
              }}
            >
              {sectionJump
                ? "Jump to section"
                : excerpts
                  ? "Jump to revision"
                  : relocated
                    ? "Jump to moved text"
                    : "View in draft"}
              <ArrowUpRight className="size-3" />
            </Button>
          ) : null}
        </div>
      ) : null}
      {(selected || isReplying) && !readOnly ? (
        <div className="mt-2.5" onClick={(event) => event.stopPropagation()}>
          {resolved && !isReplying ? null : (
            <Textarea
              ref={replyRef}
              data-testid={`html-artifact-thread-${thread.id}-reply-input`}
              value={reply}
              rows={1}
              maxLength={4000}
              placeholder="Reply"
              className="min-h-10 resize-none px-2.5 py-2 text-base leading-5 shadow-none md:text-[13px]"
              onChange={(event) => onReplyChange(event.currentTarget.value)}
              onBlur={() => {
                if (!hasReplyText) onReplyChange(null);
              }}
              onKeyDown={handleReplyKeyDown}
            />
          )}
          <div className="mt-2 flex flex-wrap items-center gap-1 max-md:[&_button]:h-10">
            {resolved ? (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                data-testid={`html-artifact-thread-${thread.id}-reopen`}
                disabled={busy}
                onClick={() => void run(() => onSetResolved(false))}
              >
                <RotateCcw className="size-3.5" />
                Reopen
              </Button>
            ) : (
              <>
                <Button
                  type="button"
                  size="sm"
                  data-testid={`html-artifact-thread-${thread.id}-reply-submit`}
                  disabled={busy || !reply.trim()}
                  className="bg-[#2B2420] text-white hover:bg-[#3a322b] dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white"
                  onClick={() => void submitReply()}
                >
                  Reply
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  data-testid={`html-artifact-thread-${thread.id}-resolve`}
                  disabled={busy}
                  onClick={() => void run(() => onSetResolved(true))}
                >
                  <Check className="size-3.5" />
                  Resolve
                </Button>
              </>
            )}
            {onEdit && !hasReplyText ? (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                data-testid={`html-artifact-thread-${thread.id}-edit`}
                disabled={busy}
                onClick={onEdit}
              >
                Edit
              </Button>
            ) : null}
            {hasReplyText ? (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                data-testid={`html-artifact-thread-${thread.id}-reply-discard`}
                disabled={busy}
                onClick={() => onReplyChange(null)}
              >
                Discard
              </Button>
            ) : null}
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label="Delete thread"
              data-testid={`html-artifact-thread-${thread.id}-delete`}
              disabled={busy}
              className="ml-auto max-md:w-10 text-stone-400 hover:text-red-600 dark:text-slate-500"
              onClick={() => void run(onDelete)}
            >
              <Trash2 className="size-3.5" />
            </Button>
          </div>
        </div>
      ) : null}
    </div>
  );
}

/**
 * "Made at 390px wide": a comment about the phone layout can read as nonsense
 * on the desktop one. Clicking restores that exact width; when the window is
 * too narrow for it, the note says how much fits instead.
 */
function MadeAtWidth({
  threadId,
  width,
  availableWidth,
  onShow,
}: {
  threadId: string;
  width: number;
  availableWidth: number | null;
  onShow: () => void;
}) {
  const fits = availableWidth === null || width <= availableWidth;
  const className =
    "mt-1.5 flex items-center gap-1 rounded-[5px] px-1 py-0.5 text-[11px] leading-4 font-medium text-stone-500 dark:text-slate-400";
  if (!fits) {
    return (
      <div
        data-testid={`html-artifact-thread-${threadId}-made-at`}
        className={className}
      >
        <MoveHorizontal className="size-3.5 shrink-0" />
        Made at {width}px wide. This window fits up to{" "}
        {Math.floor(availableWidth ?? 0)}px.
      </div>
    );
  }
  return (
    <button
      type="button"
      data-testid={`html-artifact-thread-${threadId}-made-at`}
      title={`Show the page at ${width}px`}
      className={cn(
        className,
        "hover:bg-[#EEE9E1] hover:text-stone-800 dark:hover:bg-slate-700 dark:hover:text-slate-100",
      )}
      onClick={onShow}
    >
      <MoveHorizontal className="size-3.5 shrink-0" />
      Made at {width}px wide
    </button>
  );
}

function Message({ by, body }: { by: string; body: string }) {
  const isUser = by.toLowerCase() === "user";
  const AuthorIcon = isUser ? User : Bot;
  return (
    <div className="grid grid-cols-[1.25rem_minmax(0,1fr)] gap-x-1.5">
      <div
        className={cn(
          "flex size-5 items-center justify-center rounded-full border",
          isUser
            ? "border-[#D2C7B8] bg-[#DED8CE] text-stone-700 dark:border-slate-600 dark:bg-slate-700 dark:text-stone-300"
            : "border-sky-200 bg-sky-50 text-sky-700 dark:border-sky-700 dark:bg-sky-900 dark:text-sky-400",
        )}
      >
        <AuthorIcon className="size-2.5" />
      </div>
      <div className="min-w-0">
        <div className="truncate text-xs font-semibold text-slate-900 dark:text-slate-100">
          {isUser ? "Me" : by}
        </div>
        <div className="mt-0.5 text-[13px] leading-5 whitespace-pre-wrap text-slate-700 dark:text-slate-300">
          {body}
        </div>
      </div>
    </div>
  );
}

const ROUND_TAGS: Record<
  ThreadRoundStatus,
  { label: string; className: string }
> = {
  answered: {
    label: "Replied",
    className: "bg-sky-50 text-sky-700 dark:bg-sky-950 dark:text-sky-300",
  },
  resolved: {
    label: "Resolved",
    className:
      "bg-emerald-50 text-emerald-700 dark:bg-emerald-950 dark:text-emerald-300",
  },
  unanswered: {
    label: "No reply",
    className:
      "bg-stone-100 text-stone-500 dark:bg-slate-800 dark:text-slate-400",
  },
};

/** What the agent did with this thread since the reviewer's last round. */
function RoundTag({
  threadId,
  status,
}: {
  threadId: string;
  status: ThreadRoundStatus;
}) {
  const tag = ROUND_TAGS[status];
  return (
    <span
      data-testid={`html-artifact-thread-${threadId}-round`}
      data-round-status={status}
      className={cn(
        "shrink-0 rounded-[5px] px-1.5 py-px text-[10.5px] leading-4 font-semibold",
        tag.className,
      )}
    >
      {tag.label}
    </span>
  );
}

/** The reviewer can return to the round without scrolling through the change list. */
function RoundSummary({
  lastReview,
  roundStatuses,
  partChanges,
  showChanges,
  onShowChangesChange,
  onOpenChanges,
}: Pick<
  ArtifactCommentRailProps,
  | "roundStatuses"
  | "partChanges"
  | "showChanges"
  | "onShowChangesChange"
  | "onOpenChanges"
> & { lastReview: HtmlReviewRound }) {
  const counts = { answered: 0, resolved: 0, unanswered: 0 };
  for (const status of roundStatuses.values()) counts[status] += 1;
  const threadParts = [
    counts.unanswered ? `${counts.unanswered} without a reply` : null,
    counts.answered ? `${counts.answered} replied to` : null,
    counts.resolved ? `${counts.resolved} resolved` : null,
  ].filter(Boolean);
  const pageParts = partChanges
    ? [
        partChanges.changed.length
          ? `${partChanges.changed.length} changed`
          : null,
        partChanges.added.length ? `${partChanges.added.length} new` : null,
        partChanges.removed.length
          ? `${partChanges.removed.length} removed`
          : null,
        partChanges.moved.length ? `${partChanges.moved.length} moved` : null,
      ].filter(Boolean)
    : [];
  const hasChanges = pageParts.length > 0;

  let pageNote: string | null = null;
  if (!lastReview.parts) {
    pageNote = "Roughdraft couldn't compare the submitted draft.";
  } else if (partChanges?.outsidePartsChanged) {
    pageNote = "Styles, scripts or anything without an id changed.";
  } else if (partChanges && !hasChanges) {
    pageNote = lastReview.outsidePartsHash
      ? "No changes to the page."
      : "No changes to parts with an id.";
  }

  return (
    <section
      data-testid="html-artifact-round-summary"
      className="rounded-xl border border-[#E8E3DB] bg-white/70 px-3 py-2.5 dark:border-slate-700 dark:bg-slate-800/60"
    >
      <h2 className="text-xs font-semibold text-slate-900 dark:text-slate-100">
        Since your last review
      </h2>
      <p
        data-testid="html-artifact-round-threads"
        className="mt-1 text-[12px] leading-5 text-stone-600 dark:text-slate-300"
      >
        {threadParts.length ? threadParts.join(" · ") : "No replies to review."}
      </p>
      {pageNote ? (
        <p
          data-testid="html-artifact-round-page-note"
          className="text-[12px] leading-5 text-stone-500 dark:text-slate-400"
        >
          {pageNote}
        </p>
      ) : null}
      {hasChanges ? (
        <div className="mt-1">
          <p
            data-testid="html-artifact-round-page-counts"
            className="text-[12px] leading-5 text-stone-600 dark:text-slate-300"
          >
            {pageParts.join(" · ")}
          </p>
          <div className="mt-1 flex flex-wrap items-center gap-1">
            <Button
              type="button"
              size="xs"
              variant="outline"
              data-testid="html-artifact-round-changes-open"
              onClick={onOpenChanges}
            >
              View all changes
            </Button>
            <Button
              type="button"
              size="xs"
              variant="ghost"
              data-testid="html-artifact-round-marks-toggle"
              aria-pressed={showChanges}
              onClick={() => onShowChangesChange(!showChanges)}
            >
              {showChanges ? "Hide marks" : "Show marks"}
            </Button>
          </div>
        </div>
      ) : null}
    </section>
  );
}
