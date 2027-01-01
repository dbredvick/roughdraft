import type { JSONContent } from "@tiptap/core";
import {
  type CriticChangeAttrs,
  criticMarkdownToEditorState,
} from "./critic-markup";
import { createSourcePreservingSerializer } from "./source-preserving-markdown";
import type { Page } from "./storage";

type EditorState = ReturnType<typeof criticMarkdownToEditorState>;
type FeedbackPart =
  | string
  | [CriticChangeAttrs["kind"], string, JSONContent["marks"]];
type FeedbackAnchor = { offset: number; parts: FeedbackPart[] };

/** Track ID-less feedback by what it says and where it sits in its passage.
 * The generated editor ID is only for addressing marks in this particular parse. */
export function savedFeedback(state: EditorState) {
  const { doc, comments, writtenIds } = state;
  const anchors = new Map<
    string,
    [type: JSONContent["type"], original: string, anchor: FeedbackAnchor][]
  >();
  const visit = (node: JSONContent) => {
    const children = node.content ?? [];
    const passage = children.map((child) => {
      const change = child.marks?.find(({ type }) => type === "criticChange")
        ?.attrs as CriticChangeAttrs | undefined;
      const text = child.text ?? (child.type === "hardBreak" ? "\n" : "");
      const original =
        change?.kind === "addition" || change?.kind === "substitution-new"
          ? ""
          : text;
      return { child, change, text, original };
    });
    const original = passage.map((part) => part.original).join("");
    const byId = new Map<string, FeedbackAnchor>();
    let offset = 0;
    for (const part of passage) {
      const add = (id: string, detail: FeedbackPart) => {
        const anchor = byId.get(id) ?? { offset, parts: [] };
        anchor.parts.push(detail);
        byId.set(id, anchor);
      };
      if (part.change) {
        const formatting = part.child.marks?.filter(
          ({ type }) => type !== "criticChange" && type !== "commentRef",
        );
        add(part.change.changeId, [part.change.kind, part.text, formatting]);
      }
      for (const mark of part.child.marks ?? []) {
        if (mark.type !== "commentRef") continue;
        for (const id of mark.attrs?.commentIds ?? []) add(id, part.text);
      }
      offset += part.original.length;
      if (part.child.content) visit(part.child);
    }
    for (const [id, anchor] of byId) {
      const places = anchors.get(id) ?? [];
      places.push([node.type, original, anchor]);
      anchors.set(id, places);
    }
  };
  visit(doc);

  const feedback = new Map<string, string[]>();
  for (const id of new Set([...anchors.keys(), ...comments.keys()])) {
    if (writtenIds.has(id)) {
      feedback.set(id, [id]);
      continue;
    }
    const signature = JSON.stringify([
      comments.get(id)?.content,
      anchors.get(id),
    ]);
    // Written IDs cannot contain a colon.
    const key = `anonymous:${signature}`;
    const editorIds = feedback.get(key) ?? [];
    editorIds.push(id);
    feedback.set(key, editorIds);
  }
  return feedback;
}

/** Only feedback added by this page needs protection from an older copy. */
export class SavedReview {
  private counts = new Map<string, number>();

  record(previous: string, content: string) {
    if (content === previous) return;
    const before = savedFeedback(criticMarkdownToEditorState(previous));
    const after = savedFeedback(criticMarkdownToEditorState(content));
    for (const [key, ids] of after) {
      if (ids.length > (before.get(key)?.length ?? 0))
        this.counts.set(key, ids.length);
    }
    this.retain(after);
  }

  /** Called after accepting a file, never while previewing a possible removal. */
  accept(content: string) {
    if (this.counts.size)
      this.retain(savedFeedback(criticMarkdownToEditorState(content)));
  }

  private retain(feedback: ReturnType<typeof savedFeedback>) {
    for (const key of this.counts.keys()) {
      const ids = feedback.get(key);
      if (ids) this.counts.set(key, ids.length);
      else this.counts.delete(key);
    }
  }

  previewBase(current: Page, incoming: Page) {
    if (!this.counts.size) return;
    const next = savedFeedback(criticMarkdownToEditorState(incoming.content));
    const missing = [...this.counts].filter(
      ([key, count]) => (next.get(key)?.length ?? 0) < count,
    );
    if (!missing.length) return;

    // A checked write can remove feedback the writer saw. During a pending
    // choice, the disk version may itself already be missing that feedback.
    const state = criticMarkdownToEditorState(current.content);
    const present = savedFeedback(state);
    if (
      incoming.baseVersion &&
      incoming.baseVersion === current.version &&
      missing.every(([key, count]) => (present.get(key)?.length ?? 0) >= count)
    )
      return;

    // An identical suggestion in an identical passage can hide the one we
    // saved. Keep the draft available without guessing which copy disappeared.
    if (missing.some(([, count]) => count > 1)) return null;

    // Start from today's prose, even after another writer has edited it.
    // The existing three-way merge then sees only these items as additions.
    const editorIds = new Set(
      missing.flatMap(([key]) => present.get(key) ?? []),
    );
    if (!editorIds.size) return current.content;
    const comments = new Map(state.comments);
    for (const id of editorIds) comments.delete(id);
    return createSourcePreservingSerializer(current.content, state)(
      withoutFeedback(state.doc, editorIds),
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
