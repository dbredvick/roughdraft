import { Check, ChevronDown, MessageSquare } from "lucide-react";
import { type ComponentProps, useId } from "react";
import { CommentEditorList, WholeDocumentLabel } from "./CommentEditorList";
import {
  type CriticCommentThread,
  flattenCommentThreads,
  isResolved,
} from "./critic-markup";
import { keepInPlace } from "./lib/keep-in-place";
import { cn } from "./lib/utils";

interface DocumentThreadListProps {
  threads: CriticCommentThread[];
  className?: string;
  commentProps: Omit<ComponentProps<typeof CommentEditorList>, "comments">;
  onOpenThread: (commentId: string) => void;
  onCloseThread: () => void;
}

/**
 * Whole-document threads for windows too narrow for the rail. Each is one line
 * until it's opened, so the document stays close to the top.
 */
export function DocumentThreadList({
  threads,
  className,
  commentProps,
  onOpenThread,
  onCloseThread,
}: DocumentThreadListProps) {
  const listId = useId();

  return (
    <section
      className={className}
      data-testid="document-threads"
      aria-label="Comments on the whole document"
    >
      <WholeDocumentLabel className="px-3 pt-2 pb-1" />
      {threads.map((thread) => {
        const { comment } = thread;
        const comments = flattenCommentThreads([thread]);
        const isOpen = comments.some(
          ({ id }) => id === commentProps.selectedCommentId,
        );
        const resolved = isResolved(comment.extraMetadata);
        const replies = comments.slice(1);
        const savedReplies = replies.filter(({ content }) => content.trim());
        const status = [
          resolved && "Resolved",
          savedReplies.length > 0 &&
            `${savedReplies.length} ${savedReplies.length === 1 ? "reply" : "replies"}`,
          savedReplies.length < replies.length && "Unsaved reply",
        ].filter(Boolean);
        const panelId = `${listId}-${comment.id}`;
        const Icon = resolved ? Check : MessageSquare;

        return (
          <div
            key={comment.id}
            data-comment-thread-container="true"
            className={cn(
              "rounded-xl border border-transparent",
              isOpen &&
                "my-1 border-[#DFDFDC] dark:border-slate-600 bg-white dark:bg-card shadow-[0_20px_48px_rgba(57,47,38,0.14)] dark:shadow-[0_20px_48px_rgba(0,0,0,0.4)]",
            )}
          >
            <button
              type="button"
              data-testid={`document-thread-${comment.id}-toggle`}
              aria-expanded={isOpen}
              aria-controls={panelId}
              className="flex min-h-11 w-full cursor-pointer items-center gap-2 rounded-xl px-3 text-left text-[13px] leading-5 focus:outline-none focus-visible:ring-2 focus-visible:ring-stone-300 dark:focus-visible:ring-slate-600"
              onClick={({ currentTarget }) => {
                if (isOpen) {
                  onCloseThread();
                  return;
                }
                // A long thread above may close as this one opens.
                keepInPlace(currentTarget, () => onOpenThread(comment.id));
                currentTarget.parentElement?.scrollIntoView({
                  block: "nearest",
                });
              }}
            >
              <Icon
                aria-hidden="true"
                className="size-3.5 shrink-0 text-stone-500 dark:text-slate-400"
              />
              <span
                className={cn(
                  "min-w-0 flex-1 truncate",
                  resolved || isOpen
                    ? "text-stone-500 dark:text-slate-400"
                    : "text-slate-800 dark:text-slate-200",
                )}
              >
                {isOpen ? "Close" : comment.content.trim().split("\n")[0]}
              </span>
              <span className="shrink-0 text-xs text-stone-500 dark:text-slate-400">
                {status.join(" · ")}
              </span>
              <ChevronDown
                aria-hidden="true"
                className={cn(
                  "size-3.5 shrink-0 text-stone-500 transition-transform dark:text-slate-400",
                  isOpen && "rotate-180",
                )}
              />
            </button>
            {/* Stays mounted while closed, so a half-written reply is kept. */}
            <div id={panelId} hidden={!isOpen}>
              <CommentEditorList
                {...commentProps}
                comments={comments}
                className="border-0 bg-transparent pt-0 shadow-none dark:bg-transparent dark:shadow-none"
              />
            </div>
          </div>
        );
      })}
    </section>
  );
}
