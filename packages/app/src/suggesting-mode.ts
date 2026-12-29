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

const isSuggestedDeletion = (mark: ProseMirrorMark) =>
  mark.type.name === "criticChange" && mark.attrs.kind === "deletion";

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

interface Range {
  from: number;
  to: number;
}

/** The comments on the text at both sides of `position`. */
function getCommentIdsAcross(doc: ProseMirrorNode, position: number) {
  const { nodeBefore, nodeAfter } = doc.resolve(position);
  const before: string[] = findCommentMark(nodeBefore)?.attrs.commentIds ?? [];
  const after: string[] = findCommentMark(nodeAfter)?.attrs.commentIds ?? [];
  return before.filter((id) => after.includes(id));
}

/**
 * A suggestion is saved inside one highlight, and highlights can't overlap. So
 * a range that runs out of one comment and into another is split where the
 * second begins, and both comments keep their words.
 */
function splitBetweenComments(
  doc: ProseMirrorNode,
  { from, to }: Range,
): Range[] {
  const splits: number[] = [];

  doc.nodesBetween(from, to, (block, pos) => {
    if (!block.isTextblock) return;
    const start = Math.max(from, pos + 1);
    const end = Math.min(to, pos + 1 + block.content.size);
    const entering = getCommentIdsAcross(doc, start);
    const leaving = getCommentIdsAcross(doc, end);
    if (entering.every((id) => leaving.includes(id))) return;

    const next = leaving.filter((id) => !entering.includes(id));
    let split: number | null = null;
    doc.nodesBetween(start, end, (node, nodePos) => {
      const ids: string[] = findCommentMark(node)?.attrs.commentIds ?? [];
      if (next.some((id) => ids.includes(id))) split ??= nodePos;
    });
    if (split !== null && split > start) splits.push(split);
  });

  return [from, ...splits].map((start, index) => ({
    from: start,
    to: splits[index] ?? to,
  }));
}

/**
 * The suggestions it takes to remove a range: one, unless comments split it.
 * With a replacement, the last one is where the new text goes.
 */
export function createRemovals(
  doc: ProseMirrorNode,
  range: Range,
  lastKind: "deletion" | "substitution-old",
): Array<Range & { change: CriticChangeAttrs }> {
  const existingChanges = getDocumentCriticChanges(doc);
  const ranges = splitBetweenComments(doc, range);

  return ranges.map((part, index) => {
    const change = createCriticChange(
      index === ranges.length - 1 ? lastKind : "deletion",
      undefined,
      { existingChanges },
    );
    existingChanges.push(change);
    return { ...part, change };
  });
}

/** The deletion beside `range` that it can join without crossing comments. */
function findDeletionToJoin(
  doc: ProseMirrorNode,
  range: Range,
): ProseMirrorMark | undefined {
  const marks = [
    doc.resolve(range.from).nodeBefore?.marks.find(isSuggestedDeletion),
    doc.resolve(range.to).nodeAfter?.marks.find(isSuggestedDeletion),
  ];

  return marks.find((mark) => {
    if (!mark) return false;
    let { from, to } = range;
    for (;;) {
      const { nodeBefore } = doc.resolve(from);
      if (!nodeBefore || !mark.isInSet(nodeBefore.marks)) break;
      from -= nodeBefore.nodeSize;
    }
    for (;;) {
      const { nodeAfter } = doc.resolve(to);
      if (!nodeAfter || !mark.isInSet(nodeAfter.marks)) break;
      to += nodeAfter.nodeSize;
    }
    return splitBetweenComments(doc, { from, to }).length === 1;
  });
}

function addChangeMark(
  tr: Transaction,
  { from, to }: Range,
  mark: ProseMirrorMark,
) {
  tr.doc.nodesBetween(from, to, (node, pos) => {
    if (!isReviewable(node)) return;
    tr.addMark(Math.max(pos, from), Math.min(pos + node.nodeSize, to), mark);
  });
}

/** Really removes what was itself only suggested. */
function deleteSuggestedInsertions(
  tr: Transaction,
  { from, to }: Range,
): Range & { hasOriginal: boolean } {
  if (from === to) return { from, to, hasOriginal: false };

  const insertions: Range[] = [];
  let hasOriginal = false;

  tr.doc.nodesBetween(from, to, (node, pos) => {
    if (!isReviewable(node)) return;
    if (node.marks.some(isSuggestedInsertion)) {
      insertions.push({
        from: Math.max(pos, from),
        to: Math.min(pos + node.nodeSize, to),
      });
    } else {
      hasOriginal = true;
    }
  });

  for (const insertion of insertions.reverse()) {
    tr.delete(insertion.from, insertion.to);
  }
  return { from, to: tr.mapping.map(to, -1), hasOriginal };
}

/** Deleting or cutting in suggesting mode. */
export function suggestDeletion(
  state: EditorState,
  from: number,
  to: number,
): Transaction {
  const { tr } = state;
  const range = deleteSuggestedInsertions(tr, { from, to });
  if (!range.hasOriginal) return tr;

  for (const removal of createRemovals(tr.doc, range, "deletion")) {
    addChangeMark(
      tr,
      removal,
      findDeletionToJoin(tr.doc, removal) ??
        state.schema.marks.criticChange.create(removal.change),
    );
  }
  return tr;
}

/** Typing or pasting in suggesting mode, over a range or at a caret. */
export function suggestContent(
  state: EditorState,
  from: number,
  to: number,
  content: ProseMirrorNode[],
): { tr: Transaction; changeId: string } {
  const { doc, tr } = state;
  const criticMarkType = state.schema.marks.criticChange;
  const range = deleteSuggestedInsertions(tr, { from, to });

  if (range.hasOriginal) {
    let changeId = "";
    for (const removal of createRemovals(tr.doc, range, "substitution-old")) {
      const { change } = removal;
      changeId = change.changeId;
      addChangeMark(tr, removal, criticMarkType.create(change));
      if (change.kind !== "substitution-old") continue;
      insertSuggestion(
        tr,
        removal.to,
        content,
        criticMarkType.create({ ...change, kind: "substitution-new" }),
      );
    }
    return { tr, changeId };
  }

  // Read from the document as it was: the text just removed can be all there
  // was of the suggestion being retyped.
  const { nodeBefore, nodeAfter } = doc.resolve(from);
  const changeMark =
    nodeBefore?.marks.find(isSuggestedInsertion) ??
    nodeAfter?.marks.find(isSuggestedInsertion) ??
    criticMarkType.create(
      createCriticChange("addition", undefined, {
        existingChanges: getDocumentCriticChanges(doc),
      }),
    );
  insertSuggestion(tr, from, content, changeMark, { doc, position: from });
  return { tr, changeId: changeMark.attrs.changeId };
}
