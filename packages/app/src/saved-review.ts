import type { JSONContent } from "@tiptap/core";
import { extractRoughdraftReviewIndex } from "../../rfm/src/index";
import { criticMarkdownToEditorState } from "./critic-markup";
import { createSourcePreservingSerializer } from "./source-preserving-markdown";
import type { Page } from "./storage";

function feedbackIds(content: string) {
  return new Set(
    extractRoughdraftReviewIndex(content).items.map(({ id }) => id),
  );
}

/** Only feedback added by this page needs protection from an older copy. */
export class SavedReview {
  private ids = new Set<string>();

  record(previous: string, content: string) {
    if (content === previous) return;
    const before = feedbackIds(previous);
    const after = feedbackIds(content);
    for (const id of after) if (!before.has(id)) this.ids.add(id);
    this.retain(after);
  }

  /** Called after accepting a file, never while previewing a possible removal. */
  accept(content: string) {
    if (this.ids.size) this.retain(feedbackIds(content));
  }

  private retain(ids: Set<string>) {
    for (const id of this.ids) if (!ids.has(id)) this.ids.delete(id);
  }

  previewBase(current: Page, incoming: Page) {
    if (!this.ids.size) return;
    const next = feedbackIds(incoming.content);
    const missing = new Set([...this.ids].filter((id) => !next.has(id)));
    if (!missing.size) return;

    // A checked write can remove feedback the writer saw. During a pending
    // choice, the disk version may itself already be missing that feedback.
    const present = feedbackIds(current.content);
    if (
      incoming.baseVersion &&
      incoming.baseVersion === current.version &&
      [...missing].every((id) => present.has(id))
    )
      return;

    // Start from today's prose, even after another writer has edited it.
    // The existing three-way merge then sees only these items as additions.
    if (![...missing].some((id) => present.has(id))) return current.content;
    const state = criticMarkdownToEditorState(current.content);
    const comments = new Map(state.comments);
    for (const id of missing) comments.delete(id);
    return createSourcePreservingSerializer(current.content, state)(
      withoutFeedback(state.doc, missing),
      comments,
    );
  }
}

/** Remove comment marks and reject only the missing suggestions. */
function withoutFeedback(node: JSONContent, missing: Set<string>): JSONContent {
  if (node.content) {
    return {
      ...node,
      content: node.content.flatMap((child) => {
        const change = child.marks?.find(
          (mark) => mark.type === "criticChange",
        )?.attrs;
        if (
          change &&
          missing.has(change.changeId) &&
          (change.kind === "addition" || change.kind === "substitution-new")
        )
          return [];
        return withoutFeedback(child, missing);
      }),
    };
  }
  if (!node.marks) return node;
  const marks = node.marks.flatMap((mark) => {
    if (mark.type === "criticChange" && missing.has(mark.attrs?.changeId))
      return [];
    if (mark.type !== "commentRef") return mark;
    const commentIds = (mark.attrs?.commentIds as string[]).filter(
      (id) => !missing.has(id),
    );
    return commentIds.length
      ? { ...mark, attrs: { ...mark.attrs, commentIds } }
      : [];
  });
  return { ...node, marks };
}
