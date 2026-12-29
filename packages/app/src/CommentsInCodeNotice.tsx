import { X } from "lucide-react";
import type { CommentInCode } from "../../rfm/src/index";
import { Button } from "./components/ui/button";
import { cn } from "./lib/utils";

interface CommentsInCodeNoticeProps {
  comments: CommentInCode[];
  className?: string;
  /** Moving a comment reloads the document, which would drop a draft. */
  hasDraft: boolean;
  onMove: (commentId: string) => void;
  onDismiss: () => void;
}

/**
 * Earlier versions saved comments on code inside the fence, where an example
 * of review markup looks just the same. Only the reader can tell which is which.
 */
export function CommentsInCodeNotice({
  comments,
  className,
  hasDraft,
  onMove,
  onDismiss,
}: CommentsInCodeNoticeProps) {
  return (
    <section
      data-testid="comments-in-code"
      aria-label="Comments inside code"
      className={cn(
        "relative cursor-default rounded-xl border border-[#DFDFDC] bg-white px-4 py-3 text-[13px] leading-5 text-slate-800 dark:border-slate-600 dark:bg-card dark:text-slate-200",
        className,
      )}
    >
      <h2 className="pr-8 font-semibold">Is this feedback?</h2>
      <p className="pr-8 text-stone-500 dark:text-slate-400">
        Agents skip anything written as a comment inside a code block. If they
        should read it, make it a comment on the code. If it's an example, leave
        it.
      </p>
      {hasDraft ? (
        <p data-testid="comments-in-code-draft-hint" className="mt-1 pr-8">
          Save or discard your open draft first.
        </p>
      ) : null}
      <Button
        type="button"
        variant="ghost"
        size="icon-xs"
        aria-label="Dismiss"
        data-testid="comments-in-code-dismiss"
        className="absolute top-2.5 right-2.5 rounded-full text-stone-500 dark:text-slate-400"
        onClick={onDismiss}
      >
        <X className="size-3.5" />
      </Button>
      <ul className="mt-2 divide-y divide-slate-200/80 dark:divide-slate-700/80">
        {comments.map(({ id, text, code }) => (
          <li
            key={id}
            data-testid={`comment-in-code-${id}`}
            className="flex items-center gap-3 py-2 last:pb-0"
          >
            <div className="min-w-0 flex-1">
              <p className="line-clamp-2">{text}</p>
              <code className="block truncate text-xs text-stone-500 dark:text-slate-400">
                {code}
              </code>
            </div>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={hasDraft}
              aria-label={`Make it a comment: ${text}`}
              data-testid={`comment-in-code-${id}-move`}
              onClick={() => onMove(id)}
            >
              Make it a comment
            </Button>
          </li>
        ))}
      </ul>
    </section>
  );
}
