import {
  AlertTriangle,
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
import { type KeyboardEvent, useEffect, useState } from "react";
import { Button } from "../components/ui/button";
import { Textarea } from "../components/ui/textarea";
import { cn } from "../lib/utils";
import { ElementChip } from "./ArtifactFrame";
import type { AnchorPosition } from "./artifact-protocol";
import {
  type HtmlReviewReply,
  type HtmlReviewRound,
  type HtmlReviewThread,
  threadNumber,
} from "./html-artifact-api";
import type { PartChanges, ThreadRoundStatus } from "./review-rounds";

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
  onReply: (threadId: string, body: string) => Promise<void>;
  onSetResolved: (threadId: string, resolved: boolean) => Promise<void>;
  onDelete: (threadId: string) => Promise<void>;
  /** The round the reviewer last finished, if any. */
  lastReview: HtmlReviewRound | undefined;
  /** Where each thread open at the end of that round stands now. */
  roundStatuses: Map<string, ThreadRoundStatus>;
  /** Null until both the saved and the current page are known. */
  partChanges: PartChanges | null;
  /** Whether the page itself had any ids to compare. */
  pageHasParts: boolean;
  showChanges: boolean;
  onShowChangesChange: (show: boolean) => void;
  onSelectPart: (partId: string) => void;
  onHoverPart: (partId: string | null) => void;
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
  onReply,
  onSetResolved,
  onDelete,
  lastReview,
  roundStatuses,
  partChanges,
  pageHasParts,
  showChanges,
  onShowChangesChange,
  onSelectPart,
  onHoverPart,
}: ArtifactCommentRailProps) {
  const [showResolved, setShowResolved] = useState(false);
  const openThreads = threads.filter((thread) => thread.status === "open");
  // Threads the agent resolved since the last round come first, ahead of
  // ones settled in earlier rounds.
  const resolvedThreads = threads
    .filter((thread) => thread.status === "resolved")
    .sort(
      (left, right) =>
        Number(roundStatuses.get(right.id) === "resolved") -
        Number(roundStatuses.get(left.id) === "resolved"),
    );
  // What the agent resolved since the reviewer's last round is half of what
  // they came back to see, so it is never tucked away behind the toggle.
  const resolvedThisRound = resolvedThreads.filter(
    (thread) => roundStatuses.get(thread.id) === "resolved",
  ).length;
  useEffect(() => {
    if (resolvedThisRound > 0) setShowResolved(true);
  }, [resolvedThisRound]);

  const renderThread = (thread: HtmlReviewThread) => {
    // Only claim an element is gone once the frame has had a chance to look.
    const located =
      frameReady && !!thread.anchor && thread.status === "open"
        ? positions.get(thread.id)?.status
        : undefined;
    // Any width difference can cross one of the artifact's own breakpoints,
    // so compare pixels, not layout classes. 0 means unknown (older sidecars).
    const madeAt = Math.round(thread.anchor?.viewport.width ?? 0);
    return (
      <ThreadCard
        key={thread.id}
        thread={thread}
        roundStatus={roundStatuses.get(thread.id) ?? null}
        widened={
          frameReady && thread.status === "open"
            ? (() => {
                const position = positions.get(thread.id);
                return position?.status !== "detached" && !!position?.widened;
              })()
            : false
        }
        quoteLost={
          frameReady && thread.status === "open"
            ? (() => {
                const position = positions.get(thread.id);
                return position?.status !== "detached" && !!position?.quoteLost;
              })()
            : false
        }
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
        onReply={(body) => onReply(thread.id, body)}
        onSetResolved={(resolved) => onSetResolved(thread.id, resolved)}
        onDelete={() => onDelete(thread.id)}
      />
    );
  };

  return (
    <aside
      data-testid="html-artifact-rail"
      className="-mx-3 flex min-h-0 flex-col gap-2 overflow-y-auto px-3 pt-0.5 pb-10"
    >
      {lastReview ? (
        <RoundSummary
          lastReview={lastReview}
          roundStatuses={roundStatuses}
          partChanges={partChanges}
          pageHasParts={pageHasParts}
          showChanges={showChanges}
          onShowChangesChange={onShowChangesChange}
          onSelectPart={onSelectPart}
          onHoverPart={onHoverPart}
        />
      ) : null}
      {openThreads.length === 0 ? (
        <p
          data-testid="html-artifact-rail-empty"
          className="rounded-xl border border-dashed border-[#DFDFDC] px-3 py-4 text-[13px] leading-5 text-stone-500 dark:border-slate-700 dark:text-slate-400"
        >
          {resolvedThreads.length > 0
            ? "Everything here is resolved."
            : "Press C, then click a part of the page or drag across the words you mean."}
        </p>
      ) : (
        openThreads.map(renderThread)
      )}
      {resolvedThreads.length > 0 ? (
        <div className="mt-2">
          <button
            type="button"
            data-testid="html-artifact-resolved-toggle"
            aria-expanded={showResolved}
            className="flex items-center gap-1 px-1 text-[0.75rem] font-medium text-stone-400 hover:text-stone-600 dark:text-slate-500 dark:hover:text-slate-300"
            onClick={() => setShowResolved((current) => !current)}
          >
            <ChevronRight
              className={cn(
                "size-3.5 transition-transform",
                showResolved && "rotate-90",
              )}
            />
            Resolved ({resolvedThreads.length})
          </button>
          {showResolved ? (
            <div className="mt-2 flex flex-col gap-2 opacity-75">
              {resolvedThreads.map(renderThread)}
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
  onReply,
  onSetResolved,
  onDelete,
}: {
  thread: HtmlReviewThread;
  roundStatus: ThreadRoundStatus | null;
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
  onReply: (body: string) => Promise<void>;
  onSetResolved: (resolved: boolean) => Promise<void>;
  onDelete: () => Promise<void>;
}) {
  const [reply, setReply] = useState("");
  const [busy, setBusy] = useState(false);
  const resolved = thread.status === "resolved";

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
      setReply("");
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
      {selected ? (
        <div className="mt-2.5" onClick={(event) => event.stopPropagation()}>
          {resolved ? null : (
            <Textarea
              data-testid={`html-artifact-thread-${thread.id}-reply-input`}
              value={reply}
              rows={1}
              maxLength={4000}
              placeholder="Reply"
              className="min-h-10 resize-none px-2.5 py-2 text-[13px] leading-5 shadow-none md:text-[13px]"
              onChange={(event) => setReply(event.currentTarget.value)}
              onKeyDown={handleReplyKeyDown}
            />
          )}
          <div className="mt-2 flex items-center gap-1">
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
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label="Delete thread"
              data-testid={`html-artifact-thread-${thread.id}-delete`}
              disabled={busy}
              className="ml-auto text-stone-400 hover:text-red-600 dark:text-slate-500"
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

// A long list of changed parts would push the threads out of sight, and the
// threads are what the reviewer came back to answer. The bars on the page
// still mark every change.
const COLLAPSED_PART_ROWS = 6;

const PART_CHANGE_STYLES = {
  changed: { label: "Changed", bar: "bg-sky-500" },
  added: { label: "New", bar: "bg-emerald-500" },
  removed: { label: "Removed", bar: "bg-rose-400" },
  moved: { label: "Moved", bar: "bg-stone-400" },
} as const;

/**
 * The first thing the reviewer sees when they come back to a page the agent
 * revised: what it did with their threads, and which parts of the page it
 * changed, added or removed since they pressed I'm done.
 */
function RoundSummary({
  lastReview,
  roundStatuses,
  partChanges,
  pageHasParts,
  showChanges,
  onShowChangesChange,
  onSelectPart,
  onHoverPart,
}: {
  lastReview: HtmlReviewRound;
  roundStatuses: Map<string, ThreadRoundStatus>;
  partChanges: PartChanges | null;
  pageHasParts: boolean;
  showChanges: boolean;
  onShowChangesChange: (show: boolean) => void;
  onSelectPart: (partId: string) => void;
  onHoverPart: (partId: string | null) => void;
}) {
  const [listExpanded, setListExpanded] = useState(false);
  const counts = { answered: 0, resolved: 0, unanswered: 0 };
  for (const status of roundStatuses.values()) counts[status] += 1;
  const threadParts = [
    counts.resolved ? `${counts.resolved} resolved` : null,
    counts.answered ? `${counts.answered} replied to` : null,
    counts.unanswered ? `${counts.unanswered} without a reply` : null,
  ].filter(Boolean);
  // New, removed and moved parts first: they change the shape of the plan.
  const rows = partChanges
    ? [
        ...partChanges.added.map((part) => ({ part, kind: "added" as const })),
        ...partChanges.removed.map((part) => ({
          part,
          kind: "removed" as const,
        })),
        ...partChanges.moved.map((part) => ({ part, kind: "moved" as const })),
        ...partChanges.changed.map((part) => ({
          part,
          kind: "changed" as const,
        })),
      ]
    : [];

  let pageNote: string | null = null;
  if (!lastReview.parts) {
    pageNote =
      "The page wasn't showing when you finished, so changes can't be compared.";
  } else if (!partChanges) {
    pageNote = null;
  } else if (lastReview.parts.length === 0 && !pageHasParts) {
    pageNote = "Nothing on this page has an id, so changes can't be traced.";
  } else if (rows.length === 0) {
    pageNote = "No changes to the page.";
  }

  // Nothing happened since the last round (say, right after Approve): the
  // card would only repeat that, so leave the rail to the threads.
  if (
    threadParts.length === 0 &&
    rows.length === 0 &&
    (pageNote === null || pageNote === "No changes to the page.")
  ) {
    return null;
  }

  return (
    <section
      data-testid="html-artifact-round-summary"
      className="rounded-xl border border-[#E8E3DB] bg-white/70 px-3 py-2.5 dark:border-slate-700 dark:bg-slate-800/60"
    >
      <div className="flex items-baseline gap-2">
        <h2 className="flex-1 text-xs font-semibold text-slate-900 dark:text-slate-100">
          Since your last review
        </h2>
        <span className="text-[11px] font-medium text-stone-400 tabular-nums dark:text-slate-500">
          Round {lastReview.round + 1}
        </span>
      </div>
      <p
        data-testid="html-artifact-round-threads"
        className="mt-1 text-[12px] leading-5 text-stone-600 dark:text-slate-300"
      >
        {threadParts.length > 0
          ? `Comments: ${threadParts.join(", ")}.`
          : "No earlier comments to answer."}
      </p>
      {pageNote ? (
        <p
          data-testid="html-artifact-round-page-note"
          className="mt-1 text-[12px] leading-5 text-stone-500 dark:text-slate-400"
        >
          {pageNote}
        </p>
      ) : null}
      {rows.length > 0 ? (
        <div className="mt-2">
          <div className="flex items-center gap-2">
            <span
              data-testid="html-artifact-round-page-counts"
              className="flex-1 text-[12px] leading-5 text-stone-600 dark:text-slate-300"
            >
              Page:{" "}
              {[
                partChanges?.changed.length
                  ? `${partChanges.changed.length} changed`
                  : null,
                partChanges?.added.length
                  ? `${partChanges.added.length} new`
                  : null,
                partChanges?.removed.length
                  ? `${partChanges.removed.length} removed`
                  : null,
                partChanges?.moved.length
                  ? `${partChanges.moved.length} moved`
                  : null,
              ]
                .filter(Boolean)
                .join(", ")}
              .
            </span>
            <button
              type="button"
              data-testid="html-artifact-round-marks-toggle"
              aria-pressed={showChanges}
              className="rounded-[5px] px-1 text-[11px] font-medium text-stone-500 hover:bg-[#EEE9E1] hover:text-stone-800 dark:text-slate-400 dark:hover:bg-slate-700 dark:hover:text-slate-100"
              onClick={() => onShowChangesChange(!showChanges)}
            >
              {showChanges ? "Hide marks" : "Show marks"}
            </button>
          </div>
          <ul data-testid="html-artifact-round-parts" className="mt-1 -mx-1">
            {(listExpanded ? rows : rows.slice(0, COLLAPSED_PART_ROWS)).map(
              ({ part, kind }) => {
                const style = PART_CHANGE_STYLES[kind];
                const content = (
                  <>
                    <span
                      aria-hidden="true"
                      className={cn(
                        "h-3.5 w-[3px] shrink-0 rounded-full",
                        style.bar,
                      )}
                    />
                    <span
                      className={cn(
                        "min-w-0 flex-1 truncate",
                        kind === "removed" &&
                          "line-through decoration-stone-400",
                      )}
                      title={part.label || `#${part.id}`}
                    >
                      {part.label || `#${part.id}`}
                    </span>
                    <span className="shrink-0 text-[10.5px] text-stone-400 dark:text-slate-500">
                      {style.label}
                    </span>
                  </>
                );
                return (
                  <li
                    key={`${kind}-${part.id}`}
                    data-testid={`html-artifact-round-part-${part.id}`}
                    data-change={kind}
                  >
                    {kind === "removed" ? (
                      <div className="flex items-center gap-2 px-1 py-0.5 text-[12px] leading-5 text-stone-500 dark:text-slate-400">
                        {content}
                      </div>
                    ) : (
                      <button
                        type="button"
                        className="flex w-full items-center gap-2 rounded-[5px] px-1 py-0.5 text-left text-[12px] leading-5 text-stone-700 hover:bg-[#EEE9E1] dark:text-slate-200 dark:hover:bg-slate-700"
                        onClick={() => onSelectPart(part.id)}
                        onMouseEnter={() => onHoverPart(part.id)}
                        onMouseLeave={() => onHoverPart(null)}
                      >
                        {content}
                      </button>
                    )}
                  </li>
                );
              },
            )}
          </ul>
          {rows.length > COLLAPSED_PART_ROWS ? (
            <button
              type="button"
              data-testid="html-artifact-round-parts-toggle"
              aria-expanded={listExpanded}
              className="mt-1 rounded-[5px] px-1 text-[11px] font-medium text-stone-500 hover:bg-[#EEE9E1] hover:text-stone-800 dark:text-slate-400 dark:hover:bg-slate-700 dark:hover:text-slate-100"
              onClick={() => setListExpanded((current) => !current)}
            >
              {listExpanded ? "Show fewer" : `Show all ${rows.length}`}
            </button>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
