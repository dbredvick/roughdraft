import type { ArtifactPart } from "./artifact-protocol";
import type { HtmlReviewRound, HtmlReviewThread } from "./html-artifact-api";

// What happened between two review rounds of an HTML artifact. The reviewer
// presses I'm done, the agent answers and rewrites the file, and the
// reviewer opens it again. This is how they see, without hunting, what the
// agent did: which threads it answered, resolved or left alone, and which
// parts of the page (by the ids the agent wrote) changed, are new or are gone.

export interface PartChanges {
  changed: ArtifactPart[];
  added: ArtifactPart[];
  removed: ArtifactPart[];
}

/**
 * Compare the page now with the page as it was when the last round ended.
 * Changed and new parts come in page order; removed parts in their old order.
 */
export function compareParts(
  previous: ArtifactPart[],
  current: ArtifactPart[],
): PartChanges {
  const before = new Map(previous.map((part) => [part.id, part]));
  const now = new Set(current.map((part) => part.id));
  const changed: ArtifactPart[] = [];
  const added: ArtifactPart[] = [];
  for (const part of current) {
    const old = before.get(part.id);
    if (!old) added.push(part);
    else if (old.hash !== part.hash) changed.push(part);
  }
  return {
    changed,
    added,
    removed: previous.filter((part) => !now.has(part.id)),
  };
}

export function hasPartChanges(changes: PartChanges): boolean {
  return (
    changes.changed.length + changes.added.length + changes.removed.length > 0
  );
}

/**
 * Where a thread that was open when the last round ended stands now.
 * `null` for threads started since then, and for threads an earlier round
 * had already settled.
 */
export type ThreadRoundStatus = "answered" | "resolved" | "unanswered";

function isReviewer(by: string | undefined): boolean {
  return (by ?? "").toLowerCase() === "user";
}

export function threadRoundStatus(
  thread: HtmlReviewThread,
  lastReview: HtmlReviewRound | undefined,
): ThreadRoundStatus | null {
  const before = lastReview?.threads.find((item) => item.id === thread.id);
  if (!before || before.status !== "open") return null;
  if (thread.status === "resolved") {
    return isReviewer(thread.resolvedBy) ? null : "resolved";
  }
  const answered = thread.replies
    .slice(before.replies)
    .some((reply) => !isReviewer(reply.by));
  return answered ? "answered" : "unanswered";
}

export interface RoundSummary {
  answered: number;
  resolved: number;
  unanswered: number;
}

export function summarizeRound(
  threads: HtmlReviewThread[],
  lastReview: HtmlReviewRound | undefined,
): RoundSummary {
  const summary: RoundSummary = { answered: 0, resolved: 0, unanswered: 0 };
  for (const thread of threads) {
    const status = threadRoundStatus(thread, lastReview);
    if (status) summary[status] += 1;
  }
  return summary;
}
