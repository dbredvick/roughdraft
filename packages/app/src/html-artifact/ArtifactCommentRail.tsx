import {
  AlertTriangle,
  Bot,
  Check,
  ChevronRight,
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

  const renderThread = (thread: HtmlReviewThread) => (
    <ThreadCard
      key={thread.id}
      thread={thread}
      // Only claim an element is gone once the frame has had a chance to look.
      detached={
        frameReady &&
        !!thread.anchor &&
        thread.status === "open" &&
        positions.get(thread.id)?.status === "detached"
      }
      selected={thread.id === selectedThreadId}
      onSelect={() => onSelectThread(thread.id)}
      onHover={(hovering) => onHoverThread(hovering ? thread.id : null)}
      onReply={(body) => onReply(thread.id, body)}
      onSetResolved={(resolved) => onSetResolved(thread.id, resolved)}
      onDelete={() => onDelete(thread.id)}
    />
  );

  return (
    <aside
      data-testid="html-artifact-rail"
      className="flex min-h-0 flex-col gap-2 overflow-y-auto pr-1 pb-6"
    >
      {openThreads.length === 0 ? (
        <p
          data-testid="html-artifact-rail-empty"
          className="rounded-xl border border-dashed border-[#DFDFDC] px-3 py-4 text-[13px] leading-5 text-stone-500 dark:border-slate-700 dark:text-slate-400"
        >
          {resolvedThreads.length > 0
            ? "Everything here is resolved."
            : "Press C, or click Comment, then click any part of the page to pin a comment to it."}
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
  selected,
  onSelect,
  onHover,
  onReply,
  onSetResolved,
  onDelete,
}: {
  thread: HtmlReviewThread;
  detached: boolean;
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
          ? "-translate-x-1 border-[#DFDFDC] bg-white shadow-[0_20px_48px_rgba(57,47,38,0.14)] dark:border-slate-600 dark:bg-slate-800 dark:shadow-[0_20px_48px_rgba(0,0,0,0.4)]"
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
      {detached ? (
        <div
          data-testid={`html-artifact-thread-${thread.id}-detached`}
          className="mt-2 flex items-start gap-1.5 rounded-lg bg-amber-50 px-2 py-1.5 text-[11.5px] leading-4 text-amber-900 dark:bg-amber-950 dark:text-amber-200"
        >
          <AlertTriangle className="mt-px size-3.5 shrink-0" />
          <span>
            This element isn't on the page anymore. The comment is kept, and the
            agent still gets it.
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
