import {
  Fragment,
  type Mark as ProseMirrorMark,
  type Node as ProseMirrorNode,
} from "@tiptap/pm/model";
import { TextSelection, type Transaction } from "@tiptap/pm/state";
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

const isStruckOut = (mark: ProseMirrorMark) =>
  isSuggestedDeletion(mark) ||
  (mark.type.name === "criticChange" && mark.attrs.kind === "substitution-old");

const findCommentMark = (node: ProseMirrorNode | null) =>
  node?.marks.find((mark) => mark.type.name === "commentRef");

interface Range {
  from: number;
  to: number;
}

/** The place in a document that suggested content is for, or replaces. */
interface Context extends Range {
  doc: ProseMirrorNode;
}

/**
 * The comments that new suggested content belongs to. Content that joins a
 * suggestion already there takes on that suggestion's comments, so that no
 * comment covers half of it. Other content takes on the comments that cover
 * both sides of it.
 */
function getCommentMarkForSuggestion(
  { doc, from, to }: Context,
  changeId: string,
): ProseMirrorMark | undefined {
  const start = doc.resolve(from);
  const end = doc.resolve(to);
  const sameSuggestion = [
    end.nodeBefore,
    end.nodeAfter,
    start.nodeBefore,
    start.nodeAfter,
  ].find((node) =>
    node?.marks.some((mark) => mark.attrs.changeId === changeId),
  );
  if (sameSuggestion) return findCommentMark(sameSuggestion);

  const before = findCommentMark(start.nodeBefore);
  const after = findCommentMark(end.nodeAfter);
  if (!before || !after) return undefined;

  const commentIds = (before.attrs.commentIds as string[]).filter((id) =>
    after.attrs.commentIds.includes(id),
  );
  return commentIds.length > 0 ? before.type.create({ commentIds }) : undefined;
}

/** The HTML elements to keep suggested content inside. */
function getTagsForSuggestion(
  { doc, from, to }: Context,
  change: ProseMirrorMark,
): readonly ProseMirrorMark[] {
  const start = doc.resolve(from);
  const end = doc.resolve(to);
  if (!start.sameParent(end)) return [];
  const before = start.nodeBefore?.marks ?? [];
  const after = end.nodeAfter?.marks ?? [];
  if (from === to) {
    // Continuing a replacement at the end of a link still belongs to it.
    for (const marks of [before, after]) {
      if (change.isInSet(marks)) return marks.filter((m) => m.attrs.sourceTag);
    }
    return before.filter((m) => m.attrs.sourceTag && m.isInSet(after));
  }

  let tags = (start.nodeAfter?.marks ?? []).filter(
    (m) => m.attrs.sourceTag && (m.isInSet(before) || m.isInSet(after)),
  );
  if (tags.length) {
    doc.nodesBetween(from, to, (node) => {
      if (node.isInline) tags = tags.filter((m) => m.isInSet(node.marks));
    });
  }
  return tags;
}

/**
 * Where to put new content so that it doesn't cut a suggestion in two: past the
 * rest of the one `position` is inside, or `position` itself. `isPart` narrows
 * which of its text to stay out of.
 */
export function positionAfterSuggestion(
  doc: ProseMirrorNode,
  position: number,
  isPart = (mark: ProseMirrorMark) => mark.type.name === "criticChange",
): number {
  const change = doc.resolve(position).nodeBefore?.marks.find(isPart);
  if (!change) return position;

  let end = position;
  for (;;) {
    const { nodeAfter } = doc.resolve(end);
    const continues = nodeAfter?.marks.some(
      (mark) => isPart(mark) && mark.attrs.changeId === change.attrs.changeId,
    );
    if (!nodeAfter || !continues) return end;
    end += nodeAfter.nodeSize;
  }
}

/**
 * Inserts `content` as a suggestion, with the caret after it. `context` is the
 * place to read the surrounding comments and HTML elements from, if not where
 * the content goes.
 */
export function insertSuggestion(
  tr: Transaction,
  position: number,
  content: ProseMirrorNode[],
  changeMark: ProseMirrorMark,
  context: Context = { doc: tr.doc, from: position, to: position },
): Transaction {
  const commentMark = getCommentMarkForSuggestion(
    context,
    changeMark.attrs.changeId,
  );
  const tags = getTagsForSuggestion(context, changeMark);
  const fragment = Fragment.from(
    content.map((node) => {
      let marks = changeMark.addToSet(node.marks);
      if (commentMark) marks = commentMark.addToSet(marks);
      for (const tag of tags) {
        if (!tag.type.isInSet(marks)) marks = tag.addToSet(marks);
      }
      return node.mark(marks);
    }),
  );
  tr.insert(position, fragment);
  return tr.setSelection(
    TextSelection.create(tr.doc, position + fragment.size),
  );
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
  let covered: string[] = [];

  doc.nodesBetween(from, to, (node, pos) => {
    if (!node.isInline) {
      covered = [];
      return;
    }

    const ids: string[] = findCommentMark(node)?.attrs.commentIds ?? [];
    const entersComment = ids.some((id) => !covered.includes(id));
    const leftComment = covered.some((id) => !ids.includes(id));
    if (entersComment && leftComment) {
      splits.push(pos);
      covered = [];
    }
    covered = [...covered, ...ids];
  });

  return [from, ...splits].map((start, index) => ({
    from: start,
    to: splits[index] ?? to,
  }));
}

/** The parts of a range that aren't struck out by a suggestion already. */
function splitAroundStruckOut(
  doc: ProseMirrorNode,
  { from, to }: Range,
): Range[] {
  const parts: Range[] = [];
  let continues = false;

  doc.nodesBetween(from, to, (node, pos) => {
    if (!isReviewable(node)) return;
    if (node.marks.some(isStruckOut)) {
      continues = false;
      return;
    }

    const end = Math.min(pos + node.nodeSize, to);
    if (continues) parts[parts.length - 1].to = end;
    else parts.push({ from: Math.max(pos, from), to: end });
    continues = true;
  });

  return parts;
}

/**
 * The suggestions it takes to remove a range: one, unless comments or text that
 * is struck out already split it. With a replacement, the last one is where the
 * new text goes.
 */
function createRemovals(
  doc: ProseMirrorNode,
  range: Range,
  lastKind: "deletion" | "substitution-old",
): Array<Range & { change: CriticChangeAttrs }> {
  const existingChanges = getDocumentCriticChanges(doc);
  const ranges = splitAroundStruckOut(doc, range).flatMap((part) =>
    splitBetweenComments(doc, part),
  );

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

/**
 * Really removes what was itself only suggested, and says whether that leaves
 * anything to strike out.
 */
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
    } else if (!node.marks.some(isStruckOut)) {
      hasOriginal = true;
    }
  });

  for (const insertion of insertions.reverse()) {
    tr.delete(insertion.from, insertion.to);
  }
  return { from, to: tr.mapping.map(to, -1), hasOriginal };
}

/** Deleting or cutting in suggesting mode. */
export function suggestDeletion(tr: Transaction, from: number, to: number) {
  const range = deleteSuggestedInsertions(tr, { from, to });
  if (!range.hasOriginal) return;

  for (const removal of createRemovals(tr.doc, range, "deletion")) {
    addChangeMark(
      tr,
      removal,
      findDeletionToJoin(tr.doc, removal) ??
        tr.doc.type.schema.marks.criticChange.create(removal.change),
    );
  }
}

/**
 * Typing or pasting in suggesting mode, over a range or at a caret. Returns the
 * id of the suggestion that holds the content.
 */
export function suggestContent(
  tr: Transaction,
  from: number,
  to: number,
  content: ProseMirrorNode[],
): string {
  const { doc } = tr;
  const criticMarkType = doc.type.schema.marks.criticChange;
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
        { doc: tr.doc, from: removal.from, to: removal.to },
      );
    }
    return changeId;
  }

  // Struck-out text stays whole, with the new text after it. Otherwise, read
  // from the document as it was: the text just removed can be all there was of
  // the suggestion being retyped.
  const position = positionAfterSuggestion(tr.doc, range.to, isStruckOut);
  const context =
    position === from
      ? { doc, from, to }
      : { doc: tr.doc, from: position, to: position };
  const { nodeBefore, nodeAfter } = context.doc.resolve(context.from);
  const changeMark =
    nodeBefore?.marks.find(isSuggestedInsertion) ??
    nodeAfter?.marks.find(isSuggestedInsertion) ??
    criticMarkType.create(
      createCriticChange("addition", undefined, {
        existingChanges: getDocumentCriticChanges(doc),
      }),
    );
  insertSuggestion(tr, position, content, changeMark, context);
  return changeMark.attrs.changeId;
}
