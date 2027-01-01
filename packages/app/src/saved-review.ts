import { extractRoughdraftReviewIndex } from "../../rfm/src/index";
import { markdownToCleanRichHtml } from "./critic-markup";

/** Identify the review independently of its position in the file. */
function feedback(content: string) {
  const { items } = extractRoughdraftReviewIndex(content);
  const ids = new Set(items.map(({ id }) => id));
  const key = JSON.stringify(
    items.map(
      ({ offset, endOffset, line, column, anchorLine, ...item }) => item,
    ),
  );
  return { ids, key };
}

/**
 * The watcher doesn't know which copy a writer read. Keep the copy before
 * each addition to the review. Taking an outside version or removing
 * feedback here starts a new history.
 */
export class SavedReview {
  private before = new Map<string, string>();
  private saved?: { content: string; review: ReturnType<typeof feedback> };

  clear() {
    this.before.clear();
    this.saved = undefined;
  }

  record(previous: string, content: string) {
    if (content === previous) return;
    const prior = this.saved?.review ?? feedback(previous);
    const next = feedback(content);
    if ([...prior.ids].some((id) => !next.ids.has(id))) {
      this.before.clear();
    } else if (next.ids.size > prior.ids.size) {
      this.before.set(prior.key, previous);
    }
    this.saved = { content, review: next };
  }

  staleBase(incoming: string) {
    if (!this.saved || !this.before.size) return;
    const base = this.before.get(feedback(incoming).key);
    if (base === undefined || base === incoming) return;

    // A removal alone is intentional. Require an independent edit to the
    // document, and never replay ordinary edits made here as part of a review.
    const original = markdownToCleanRichHtml(base);
    if (
      original === markdownToCleanRichHtml(incoming) ||
      original !== markdownToCleanRichHtml(this.saved.content)
    )
      return;
    return base;
  }
}
