import {
  AlertTriangle,
  Bot,
  Check,
  ChevronRight,
  EyeOff,
  MoveHorizontal,
  RotateCcw,
  Trash2,
  User,
} from "lucide-react";
import { type KeyboardEvent, useState } from "react";
import { Button } from "../components/ui/button";
import { Textarea } from "../components/ui/textarea";
import { cn } from "../lib/utils";
import { ElementChip } from "./ArtifactFrame";
import type { AnchorPosition } from "./artifact-protocol";
import {
  type HtmlReviewReply,
  type HtmlReviewThread,
  threadNumber,
} from "./html-artifact-api";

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
}: ArtifactCommentRailProps) {
  const [showResolved, setShowResolved] = useState(false);
  const openThreads = threads.filter((thread) => thread.status === "open");
  const resolvedThreads = threads.filter(
    (thread) => thread.status === "resolved",
  );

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
      {openThreads.length === 0 ? (
        <p
          data-testid="html-artifact-rail-empty"
          className="rounded-xl border border-dashed border-[#DFDFDC] px-3 py-4 text-[13px] leading-5 text-stone-500 dark:border-slate-700 dark:text-slate-400"
        >
          {resolvedThreads.length > 0
            ? "Everything here is resolved."
            : "Choose Comment or press C, then select a part of the page."}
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
        <ElementChip anchor={thread.anchor} className="flex-1" />
      </div>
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
          <span>The pinned element is hidden.</span>
        </div>
      ) : null}
      {detached ? (
        <div
          data-testid={`html-artifact-thread-${thread.id}-detached`}
          className="mt-2 flex items-start gap-1.5 rounded-lg bg-amber-50 px-2 py-1.5 text-[11.5px] leading-4 text-amber-900 dark:bg-amber-950 dark:text-amber-200"
        >
          <AlertTriangle className="mt-px size-3.5 shrink-0" />
          <span>Couldn't find where this comment was pinned.</span>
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
