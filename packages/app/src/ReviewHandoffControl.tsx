import { AlertTriangle, CheckCheck, ChevronDown, Loader2 } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "./components/ui/button";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "./components/ui/popover";
import { Textarea } from "./components/ui/textarea";
import { cn } from "./lib/utils";
import type { DocumentSaveState } from "./PageCard";
import { RobotsHighFiveToy } from "./RobotsHighFiveToy";
import type {
  CompleteReviewOptions,
  CompleteReviewResult,
  StorageBackend,
} from "./storage";
import type { UnfinishedText } from "./unsaved-text";

// The Done Reviewing control: the split button that tells a watching agent the
// reviewer is finished, with an optional overall comment, and the status
// popover afterwards. Shared by Markdown documents and HTML artifacts.

export type DiskChangeState =
  | "clean"
  | "changed"
  | "conflict"
  | "missing-feedback"
  | "moved-feedback"
  | "feedback-conflict"
  | "paused"
  | "deleted";
type ReviewHandoffState =
  | "idle"
  | "notifying"
  | "notified"
  | "undelivered"
  | "error";
const reviewCompleteTitles = [
  "Great work!",
  "Nice one!",
  "Well done!",
  "All set!",
  "Review complete!",
  "That’ll do!",
  "Lovely stuff!",
  "Job done!",
  "Done and dusted!",
  "Nailed it!",
  "Good stuff!",
  "Sorted!",
  "Cracking work!",
  "Top work!",
  "Brilliant!",
  "Ace!",
  "Spot on!",
  "Beauty!",
  "Too easy!",
  "Good on ya!",
  "You’re golden!",
  "That’s the ticket!",
  "And that’s that!",
  "Wrapped!",
  "In the bag!",
  "Shipshape!",
  "Right as rain!",
] as const;
type ReviewCompleteTitle = (typeof reviewCompleteTitles)[number];

/** Something the reviewer has to do before their review can go. */
export class ReviewNotReadyError extends Error {
  constructor(
    message: string,
    /** What they still have to finish, if that's the reason. */
    readonly unfinishedText?: UnfinishedText,
  ) {
    super(message);
  }
}

export function unfinishedTextError(unfinishedText: UnfinishedText) {
  return new ReviewNotReadyError(
    `You’re still writing a ${unfinishedText.kind}. Finish or discard it, then send your review.`,
    unfinishedText,
  );
}

export function buildReviewHandoffCopyMessage(documentPath: string) {
  return `I am done reviewing this file: ${documentPath}`;
}

function getRandomReviewCompleteTitle(random: () => number = Math.random) {
  const index = Math.floor(random() * reviewCompleteTitles.length);
  return reviewCompleteTitles[Math.min(index, reviewCompleteTitles.length - 1)];
}

function getRandomReviewCompleteTitleExcept(
  currentTitle: ReviewCompleteTitle,
  random: () => number = Math.random,
): ReviewCompleteTitle {
  const otherTitles = reviewCompleteTitles.filter(
    (title) => title !== currentTitle,
  );
  if (otherTitles.length === 0) return currentTitle;

  const index = Math.floor(random() * otherTitles.length);
  return otherTitles[Math.min(index, otherTitles.length - 1)];
}

export async function writePlainTextToClipboard(text: string) {
  await navigator.clipboard.writeText(text);
}

export function isReviewHandoffDisabled({
  saveState,
  documentDiskChangeState,
  reviewHandoffState,
}: {
  saveState: DocumentSaveState;
  documentDiskChangeState: DiskChangeState;
  reviewHandoffState: ReviewHandoffState;
}) {
  // Transient save states ("saving"/"unsaved") intentionally do NOT disable the
  // button. Disabling on them dims the whole control on every keystroke while
  // autosave debounces. Instead the button stays enabled and flushes the
  // pending save on click, so the agent still receives the latest content.
  return (
    saveState === "error" ||
    reviewHandoffState !== "idle" ||
    documentDiskChangeState !== "clean"
  );
}

export function getReviewHandoffButtonLabel({
  reviewHandoffState,
  documentChangedSinceOpen,
}: {
  reviewHandoffState: ReviewHandoffState;
  documentChangedSinceOpen: boolean;
}) {
  return reviewHandoffState === "notifying"
    ? "Sending"
    : reviewHandoffState === "notified"
      ? "Sent"
      : reviewHandoffState === "error" || reviewHandoffState === "undelivered"
        ? "Not sent"
        : documentChangedSinceOpen
          ? "I'm done"
          : "Approve";
}

interface ReviewHandoffControlProps {
  /** Path the agent is watching; the control hides without one. */
  documentPath: string | null;
  backend: StorageBackend | null;
  /** Changing this resets the control, e.g. when another document opens. */
  resetKey: string;
  saveState: DocumentSaveState;
  documentDiskChangeState: DiskChangeState;
  /** Whether the reviewer changed anything; picks "I'm done" over "Approve". */
  documentChangedSinceOpen: boolean;
  reviewLabel?: string;
  submissionPending?: boolean;
  showSuccessPopover?: boolean;
  /** The review is kept until an agent asks for it, so it can always be sent. */
  savesWithoutAgent?: boolean;
  /** False until the document the review is about is on screen. */
  documentShown?: boolean;
  onCompleteReview: (
    options?: CompleteReviewOptions,
  ) => Promise<CompleteReviewResult>;
}

export function ReviewHandoffControl({
  documentPath,
  backend,
  resetKey,
  saveState,
  documentDiskChangeState,
  documentChangedSinceOpen,
  reviewLabel,
  submissionPending = false,
  showSuccessPopover = true,
  savesWithoutAgent = false,
  documentShown = true,
  onCompleteReview,
}: ReviewHandoffControlProps) {
  const [reviewHandoffState, setReviewHandoffState] =
    useState<ReviewHandoffState>("idle");
  const [reviewWatcherCount, setReviewWatcherCount] = useState(0);
  // An agent's command can be cut off mid-review. The button stays put once it
  // has been offered; it doesn't vanish from under the reviewer.
  const [agentWasWatching, setAgentWasWatching] = useState(false);
  const [reviewHandoffPopoverOpen, setReviewHandoffPopoverOpen] =
    useState(false);
  const [reviewCompleteTitle, setReviewCompleteTitle] = useState(() =>
    getRandomReviewCompleteTitle(),
  );
  const [overallComment, setOverallComment] = useState("");
  const [commentSaved, setCommentSaved] = useState(false);
  const [handoffError, setHandoffError] = useState<string | null>(null);
  const [notReady, setNotReady] = useState<ReviewNotReadyError | null>(null);
  // Going back to a box puts the cursor there, so closing mustn't take it.
  const wentToTextRef = useRef(false);
  const sawNoWatcherAfterNotifiedRef = useRef(false);
  const handoffCountRef = useRef(0);

  // A new document starts a new handoff.
  // biome-ignore lint/correctness/useExhaustiveDependencies: resetKey is the trigger
  useEffect(() => {
    setReviewHandoffState("idle");
    setReviewHandoffPopoverOpen(false);
    setAgentWasWatching(false);
  }, [resetKey]);

  useEffect(() => {
    if (!backend?.getReviewWatchStatus || !documentPath) {
      setReviewWatcherCount(0);
      return;
    }

    let cancelled = false;
    const refreshWatchStatus = async () => {
      const handoffCount = handoffCountRef.current;
      try {
        const status = await backend.getReviewWatchStatus?.(documentPath);
        // An answer from before the handoff would count the agent that just
        // left as a new one, and take "Sent" back.
        if (!cancelled && handoffCount === handoffCountRef.current) {
          setReviewWatcherCount(status?.watcherCount ?? 0);
          if (status?.watcherCount) setAgentWasWatching(true);
        }
      } catch {
        if (!cancelled) {
          setReviewWatcherCount(0);
        }
      }
    };

    void refreshWatchStatus();
    const interval = window.setInterval(refreshWatchStatus, 1500);
    return () => {
      cancelled = true;
      window.clearInterval(interval);
    };
  }, [documentPath, backend]);

  useEffect(() => {
    if (submissionPending) return;
    if (reviewHandoffState === "undelivered" && reviewWatcherCount > 0) {
      setReviewHandoffState("idle");
      return;
    }

    if (reviewHandoffState !== "notified") {
      sawNoWatcherAfterNotifiedRef.current = false;
      return;
    }

    if (reviewWatcherCount === 0) {
      sawNoWatcherAfterNotifiedRef.current = true;
      return;
    }

    if (sawNoWatcherAfterNotifiedRef.current) {
      sawNoWatcherAfterNotifiedRef.current = false;
      setReviewHandoffState("idle");
    }
  }, [reviewHandoffState, reviewWatcherCount, submissionPending]);

  useEffect(() => {
    if (reviewHandoffState === "notified") {
      setReviewCompleteTitle((currentTitle) =>
        getRandomReviewCompleteTitleExcept(currentTitle),
      );
    }
  }, [reviewHandoffState]);

  const handleCompleteReview = useCallback(
    async (options?: CompleteReviewOptions) => {
      if (
        !documentPath ||
        !documentShown ||
        reviewHandoffState === "notifying"
      ) {
        return;
      }

      setReviewHandoffState("notifying");
      wentToTextRef.current = false;
      try {
        const result = await onCompleteReview(options);
        handoffCountRef.current += 1;
        setCommentSaved(!!result.commentSaved);
        // Sending it again would put a second copy in the file.
        if (result.commentSaved) setOverallComment("");
        if (result.delivered) {
          setReviewWatcherCount(0);
          setReviewHandoffState("notified");
          setOverallComment("");
          setReviewHandoffPopoverOpen(showSuccessPopover);
        } else {
          setReviewWatcherCount(0);
          setReviewHandoffState("undelivered");
          setReviewHandoffPopoverOpen(true);
        }
      } catch (error) {
        const isNotReady = error instanceof ReviewNotReadyError;
        if (!isNotReady) console.error("Failed to complete review:", error);
        setNotReady(isNotReady ? error : null);
        setHandoffError(error instanceof Error ? error.message : null);
        setReviewHandoffState("error");
        setReviewHandoffPopoverOpen(true);
      }
    },
    [
      documentPath,
      documentShown,
      onCompleteReview,
      reviewHandoffState,
      showSuccessPopover,
    ],
  );

  const showReviewHandoffButton =
    !!documentPath &&
    (reviewWatcherCount > 0 ||
      reviewHandoffState !== "idle" ||
      agentWasWatching ||
      (savesWithoutAgent && documentChangedSinceOpen));
  const reviewHandoffButtonLabel =
    reviewHandoffState === "idle" && documentChangedSinceOpen && reviewLabel
      ? reviewLabel
      : getReviewHandoffButtonLabel({
          reviewHandoffState,
          documentChangedSinceOpen,
        });
  const ReviewHandoffButtonIcon =
    reviewHandoffState === "notifying"
      ? Loader2
      : reviewHandoffState === "error" || reviewHandoffState === "undelivered"
        ? AlertTriangle
        : null;
  const showsRobots =
    reviewHandoffState === "notifying" || reviewHandoffState === "notified";
  const reviewHandoffStatusTitle =
    reviewHandoffState === "undelivered"
      ? "No agent is watching now"
      : reviewHandoffState === "error"
        ? notReady
          ? "Your review wasn’t sent"
          : "Could not notify agent"
        : reviewHandoffState === "notifying"
          ? "Sending your review"
          : reviewCompleteTitle;
  const reviewHandoffStatusBody =
    reviewHandoffState === "undelivered"
      ? `The handoff was not delivered because the watcher is no longer connected.${commentSaved ? " Your comment is saved in the file." : ""}`
      : reviewHandoffState === "error"
        ? ((reviewLabel || notReady) && handoffError) ||
          "Roughdraft could not send the handoff. Check that the local server is still running."
        : reviewHandoffState === "notifying"
          ? "Keep this window open until it’s sent."
          : null;
  const reviewHandoffCopyMessage = buildReviewHandoffCopyMessage(
    documentPath ?? "",
  );
  const reviewHandoffDisabled =
    isReviewHandoffDisabled({
      saveState,
      documentDiskChangeState,
      reviewHandoffState,
    }) ||
    (!documentShown && reviewHandoffState === "idle");
  const reviewHandoffButtonDisabled =
    reviewHandoffDisabled && reviewHandoffState !== "notified";
  const trimmedOverallComment = overallComment.trim();
  const quietApproval =
    !!reviewLabel && reviewHandoffState === "idle" && !documentChangedSinceOpen;
  const buttonColors = quietApproval
    ? "bg-[#E8E3DB] text-stone-800 hover:bg-[#DED8CE]"
    : "bg-[#2B2420] text-white hover:bg-[#3a322b]";

  // The page says where a submitted review stands, including one saved for
  // later, so "Not sent" next to it would be wrong.
  if (
    !showReviewHandoffButton ||
    (submissionPending &&
      (reviewHandoffState === "idle" || reviewHandoffState === "undelivered"))
  )
    return null;

  return (
    <Popover
      open={reviewHandoffPopoverOpen}
      onOpenChange={(open) => {
        setReviewHandoffPopoverOpen(open);
        if (open) wentToTextRef.current = false;
        // Closing the message is enough to try again.
        if (!open && reviewHandoffState === "error") {
          setReviewHandoffState("idle");
        }
      }}
    >
      <div
        data-testid="review-handoff-split-button"
        className={cn(
          "relative flex items-center overflow-hidden rounded-[7px] transition-opacity after:pointer-events-none after:absolute after:top-px after:right-8 after:bottom-px after:z-10 after:w-px after:content-[''] dark:after:bg-slate-600",
          quietApproval
            ? "after:bg-stone-300"
            : "shadow-[0_10px_28px_rgba(0,0,0,0.18)] after:bg-[#4a4038]",
          reviewHandoffDisabled && "opacity-50",
        )}
      >
        <Button
          type="button"
          data-testid="review-handoff-button"
          size="lg"
          className={cn(
            "h-9 rounded-r-none rounded-l-[7px] border-0 px-3 text-sm font-bold focus-visible:ring-slate-300 disabled:opacity-100 dark:bg-slate-700 dark:text-slate-100 dark:hover:bg-slate-600 dark:focus-visible:ring-slate-600",
            buttonColors,
          )}
          disabled={reviewHandoffButtonDisabled}
          aria-disabled={reviewHandoffButtonDisabled || undefined}
          onClick={() => {
            if (reviewHandoffState === "notified") {
              setReviewHandoffPopoverOpen(true);
              return;
            }

            void handleCompleteReview(
              trimmedOverallComment
                ? { overallComment: trimmedOverallComment }
                : undefined,
            );
          }}
        >
          {ReviewHandoffButtonIcon ? (
            <ReviewHandoffButtonIcon
              className={cn(
                "size-4",
                reviewHandoffState === "notifying" && "animate-spin",
              )}
            />
          ) : null}
          {reviewHandoffButtonLabel}
        </Button>
        <PopoverTrigger
          render={
            <Button
              type="button"
              data-testid="review-handoff-comment-trigger"
              size="icon-lg"
              className={cn(
                "h-9 w-8 rounded-l-none rounded-r-[7px] border-0 focus-visible:ring-slate-300 disabled:opacity-100 dark:bg-slate-700 dark:text-slate-100 dark:hover:bg-slate-600 dark:focus-visible:ring-slate-600",
                buttonColors,
              )}
              disabled={reviewHandoffDisabled}
              aria-label="Add overall handoff comment"
            >
              <ChevronDown className="size-4" />
            </Button>
          }
        />
      </div>
      <PopoverContent
        className={showsRobots ? "pt-0" : undefined}
        finalFocus={() => !wentToTextRef.current}
        aria-label={
          reviewHandoffState === "idle"
            ? "Review handoff comment"
            : "Review handoff status"
        }
        data-testid={
          reviewHandoffState === "idle"
            ? "review-handoff-comment-popover"
            : "review-handoff-status"
        }
      >
        {reviewHandoffState === "idle" ? (
          <form
            className="space-y-3"
            onSubmit={(event) => {
              event.preventDefault();
              void handleCompleteReview({
                overallComment: trimmedOverallComment,
              });
            }}
          >
            <div>
              <Textarea
                id="review-handoff-overall-comment"
                data-testid="review-handoff-overall-comment"
                aria-label="Overall comment"
                placeholder="Overall comment"
                value={overallComment}
                onChange={(event) =>
                  setOverallComment(event.currentTarget.value)
                }
                maxLength={4000}
                rows={4}
                className="min-h-24 resize-none"
              />
            </div>
            <Button
              type="submit"
              data-testid="review-handoff-submit-comment"
              size="lg"
              className="w-full rounded-[7px] bg-black text-sm font-bold text-white hover:bg-black/85 focus-visible:ring-black/25 dark:bg-white dark:text-black dark:hover:bg-white/90"
              disabled={!trimmedOverallComment || !documentShown}
            >
              <CheckCheck className="size-4" />
              Submit with comment
            </Button>
          </form>
        ) : (
          <div>
            {showsRobots ? (
              <div className="mb-3 flex h-[170px] items-center justify-center overflow-hidden">
                <RobotsHighFiveToy
                  onHighFive={() =>
                    setReviewCompleteTitle((currentTitle) =>
                      getRandomReviewCompleteTitleExcept(currentTitle),
                    )
                  }
                />
              </div>
            ) : null}
            <div className="flex items-start gap-3">
              {reviewHandoffState === "notifying" ||
              reviewHandoffState === "error" ||
              reviewHandoffState === "undelivered" ? (
                <span className="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-full bg-black text-white dark:bg-white dark:text-black">
                  {reviewHandoffState === "notifying" ? (
                    <Loader2 className="size-4 animate-spin" />
                  ) : (
                    <AlertTriangle className="size-4" />
                  )}
                </span>
              ) : null}
              <div>
                <div className="text-xl font-semibold leading-6 text-stone-950 dark:text-slate-50">
                  {reviewHandoffStatusTitle}
                </div>
                {reviewHandoffStatusBody ? (
                  <>
                    <p className="mt-1 text-sm leading-6 text-stone-600 dark:text-slate-300">
                      {reviewHandoffStatusBody}
                    </p>
                    {reviewHandoffState === "error" && !submissionPending ? (
                      <Button
                        type="button"
                        data-testid="review-handoff-back"
                        variant="outline"
                        className="mt-3"
                        onClick={() => {
                          setReviewHandoffPopoverOpen(false);
                          setReviewHandoffState("idle");
                          if (!notReady?.unfinishedText) return;
                          wentToTextRef.current = true;
                          notReady.unfinishedText.reveal();
                        }}
                      >
                        {notReady?.unfinishedText
                          ? `Back to your ${notReady.unfinishedText.kind}`
                          : "Back to review"}
                      </Button>
                    ) : null}
                  </>
                ) : (
                  <div className="mt-1">
                    <p className="text-sm leading-[1.32rem] text-stone-500 dark:text-slate-400">
                      Roughdraft sent your review. You can also{" "}
                      <button
                        type="button"
                        data-testid="review-handoff-copy-message"
                        className="font-normal text-inherit underline decoration-stone-300 underline-offset-4 hover:decoration-stone-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-stone-950/25 dark:decoration-slate-600 dark:hover:decoration-slate-200 dark:focus-visible:ring-slate-50/30"
                        onClick={() =>
                          void writePlainTextToClipboard(
                            reviewHandoffCopyMessage,
                          )
                        }
                      >
                        copy a message for your agent
                      </button>
                      .
                    </p>
                    <Button
                      type="button"
                      data-testid="review-handoff-close-window"
                      size="lg"
                      variant="outline"
                      className="mt-4 w-full rounded-[7px] text-sm font-semibold"
                      onClick={() => window.close()}
                    >
                      Close window
                    </Button>
                  </div>
                )}
              </div>
            </div>
          </div>
        )}
      </PopoverContent>
    </Popover>
  );
}
