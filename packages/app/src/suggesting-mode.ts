import {
  Fragment,
  type Mark as ProseMirrorMark,
  type Node as ProseMirrorNode,
} from "@tiptap/pm/model";
import {
  type EditorState,
  TextSelection,
  type Transaction,
} from "@tiptap/pm/state";
import { type CriticChangeAttrs, createCriticChange } from "./critic-markup";
import { isReviewable } from "./editor-extensions";

export function getDocumentCriticChanges(
  doc: ProseMirrorNode,
): Array<Pick<CriticChangeAttrs, "changeId">> {
  const changeIds = new Set<string>();

  doc.descendants((node) => {
    if (!isReviewable(node)) return;

    for (const mark of node.marks) {
      if (mark.type.name !== "criticChange") continue;
      if (typeof mark.attrs.changeId !== "string") continue;

      changeIds.add(mark.attrs.changeId);
    }
  });

  return [...changeIds].map((changeId) => ({ changeId }));
}

const isSuggestedInsertion = (mark: ProseMirrorMark) =>
  mark.type.name === "criticChange" &&
  (mark.attrs.kind === "addition" || mark.attrs.kind === "substitution-new");

const findCommentMark = (node: ProseMirrorNode | null) =>
  node?.marks.find((mark) => mark.type.name === "commentRef");

/**
 * The comments that new suggested content at `position` belongs to. Content
 * that joins a suggestion already there takes on that suggestion's comments, so
 * that no comment covers half of it. Other content takes on the comments that
 * cover both sides of it.
 */
function getCommentMarkForSuggestion(
  doc: ProseMirrorNode,
  position: number,
  changeId: string,
): ProseMirrorMark | undefined {
  const { nodeBefore, nodeAfter } = doc.resolve(position);
  const sameSuggestion = [nodeBefore, nodeAfter].find((node) =>
    node?.marks.some((mark) => mark.attrs.changeId === changeId),
  );
  if (sameSuggestion) return findCommentMark(sameSuggestion);

  const before = findCommentMark(nodeBefore);
  const after = findCommentMark(nodeAfter);
  if (!before || !after) return undefined;

  const commentIds = (before.attrs.commentIds as string[]).filter((id) =>
    after.attrs.commentIds.includes(id),
  );
  return commentIds.length > 0 ? before.type.create({ commentIds }) : undefined;
}

/**
 * Inserts `content` as a suggestion, with the caret after it. `context` is the
 * place to read the surrounding comments from, if not where the content goes.
 */
export function insertSuggestion(
  tr: Transaction,
  position: number,
  content: ProseMirrorNode[],
  changeMark: ProseMirrorMark,
  context: { doc: ProseMirrorNode; position: number } = {
    doc: tr.doc,
    position,
  },
): Transaction {
  const commentMark = getCommentMarkForSuggestion(
    context.doc,
    context.position,
    changeMark.attrs.changeId,
  );
  const marks = commentMark ? [commentMark, changeMark] : [changeMark];
  const fragment = Fragment.from(
    content.map((node) =>
      node.mark(marks.reduce((set, mark) => mark.addToSet(set), node.marks)),
    ),
  );
  tr.insert(position, fragment);
  return tr.setSelection(
    TextSelection.create(tr.doc, position + fragment.size),
  );
}

/**
 * Typing or pasting in suggesting mode: original text in the range is marked
 * as replaced, and text that was itself only suggested is really removed.
 */
export function suggestContent(
  state: EditorState,
  from: number,
  to: number,
  content: ProseMirrorNode[],
): { tr: Transaction; changeId: string } {
  const { doc, tr } = state;
  const criticMarkType = state.schema.marks.criticChange;
  const segments: Array<{ from: number; to: number; isAddition: boolean }> = [];

  doc.nodesBetween(from, to, (node, pos) => {
    if (!isReviewable(node)) return;
    const segFrom = Math.max(pos, from);
    const segTo = Math.min(pos + node.nodeSize, to);
    if (segFrom >= segTo) return;
    const isAddition = node.marks.some(isSuggestedInsertion);
    const previous = segments.at(-1);
    if (previous?.isAddition === isAddition && previous.to === segFrom) {
      previous.to = segTo;
    } else {
      segments.push({ from: segFrom, to: segTo, isAddition });
    }
  });

  const existingChanges = getDocumentCriticChanges(doc);

  if (segments.some((segment) => !segment.isAddition)) {
    const change = createCriticChange("substitution-old", undefined, {
      existingChanges,
    });

    for (const segment of segments.reverse()) {
      if (segment.isAddition) {
        tr.delete(segment.from, segment.to);
      } else {
        tr.addMark(segment.from, segment.to, criticMarkType.create(change));
      }
    }

    insertSuggestion(
      tr,
      tr.mapping.map(to, -1),
      content,
      criticMarkType.create({ ...change, kind: "substitution-new" }),
    );
    return { tr, changeId: change.changeId };
  }

  for (const segment of segments.reverse()) {
    tr.delete(segment.from, segment.to);
  }

  // Read from the document as it was: the text just removed can be all there
  // was of the suggestion being retyped.
  const { nodeBefore, nodeAfter } = doc.resolve(from);
  const changeMark =
    nodeBefore?.marks.find(isSuggestedInsertion) ??
    nodeAfter?.marks.find(isSuggestedInsertion) ??
    criticMarkType.create(
      createCriticChange("addition", undefined, { existingChanges }),
    );
  insertSuggestion(tr, tr.mapping.map(from, -1), content, changeMark, {
    doc,
    position: from,
  });
  return { tr, changeId: changeMark.attrs.changeId };
}
