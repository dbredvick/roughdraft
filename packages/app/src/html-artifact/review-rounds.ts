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
  /** Same content, new place: reordered among its siblings or re-parented. */
  moved: ArtifactPart[];
}

/** Start near the edited words when the part begins with unchanged text. */
export function changeExcerpts(before?: string, after?: string) {
  if (!before || !after || before === after) return null;
  let shared = 0;
  while (
    shared < Math.min(before.length, after.length) &&
    before[shared] === after[shared]
  ) {
    shared += 1;
  }
  let endContext = 0;
  while (
    endContext < Math.min(before.length, after.length) - shared &&
    before[before.length - 1 - endContext] ===
      after[after.length - 1 - endContext]
  ) {
    endContext += 1;
  }
  // At a whole word if one is near. A long URL has none, and starting at its
  // first letter would cut the excerpt off before the edit.
  const word = before.lastIndexOf(" ", shared - 32) + 1;
  const start = shared > 48 ? Math.max(word, shared - 64) : 0;
  const excerpt = (value: string) => {
    const end = Math.min(
      value.length - Math.max(0, endContext - 42),
      start + 180,
    );
    return `${start ? "…" : ""}${value.slice(start, end).trim()}${end < value.length ? "…" : ""}`;
  };
  return { before: excerpt(before), after: excerpt(after) };
}

/**
 * Compare the page now with the page as it was when the last round ended.
 * Changed, new and moved parts come in page order; removed parts in their
 * old order. A part whose content changed is reported as changed even if it
 * also moved.
 */
export function compareParts(
  previous: ArtifactPart[],
  current: ArtifactPart[],
): PartChanges {
  const before = new Map(
    previous.map((part, index) => [part.id, { part, index }]),
  );
  const now = new Set(current.map((part) => part.id));
  const changed: ArtifactPart[] = [];
  const added: ArtifactPart[] = [];
  for (const part of current) {
    const old = before.get(part.id)?.part;
    if (!old) added.push(part);
    else if (old.hash !== part.hash) changed.push(part);
  }
  const relocated = movedParts(previous, current, before);
  return {
    changed,
    added,
    removed: previous.filter((part) => !now.has(part.id)),
    moved: current.filter(
      (part) => relocated.has(part.id) && !changed.includes(part),
    ),
  };
}

/**
 * Ids of surviving parts that changed place. Within each group of siblings
 * (parts that share an enclosing part now and did before), the longest run
 * that kept its old relative order stayed put; everything else moved. So
 * swapping two steps marks one of them, and moving a whole section marks the
 * section, not every item inside it.
 */
function movedParts(
  previous: ArtifactPart[],
  current: ArtifactPart[],
  before: Map<string, { part: ArtifactPart; index: number }>,
): Set<string> {
  const moved = new Set<string>();
  // Snapshots saved before parents were recorded can only compare order.
  const knowsParents = previous.every(
    (part) => typeof part.parent === "string",
  );
  const groups = new Map<string, Array<{ id: string; index: number }>>();
  for (const part of current) {
    const old = before.get(part.id);
    if (!old) continue;
    const parent = part.parent ?? "";
    if (knowsParents && old.part.parent !== parent) {
      moved.add(part.id);
      continue;
    }
    const group = groups.get(parent) ?? [];
    group.push({ id: part.id, index: old.index });
    groups.set(parent, group);
  }
  for (const group of groups.values()) {
    const kept = new Set(longestIncreasingRun(group.map((item) => item.index)));
    group.forEach((item, position) => {
      if (!kept.has(position)) moved.add(item.id);
    });
  }
  return moved;
}

/** Positions of one longest strictly increasing subsequence. */
function longestIncreasingRun(values: number[]): number[] {
  const tails: number[] = [];
  const previousOf: number[] = new Array(values.length).fill(-1);
  values.forEach((value, position) => {
    let low = 0;
    let high = tails.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if ((values[tails[middle] as number] as number) < value) low = middle + 1;
      else high = middle;
    }
    if (low > 0) previousOf[position] = tails[low - 1] as number;
    tails[low] = position;
  });
  const run: number[] = [];
  for (let at = tails.at(-1) ?? -1; at >= 0; at = previousOf[at] as number) {
    run.unshift(at);
  }
  return run;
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
