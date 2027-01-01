import {
  Fragment,
  type Mark as ProseMirrorMark,
  type Node as ProseMirrorNode,
} from "@tiptap/pm/model";
import { Selection, TextSelection, type Transaction } from "@tiptap/pm/state";
import { type CriticChangeAttrs, createCriticChange } from "./critic-markup";
import { asPartOf, getSuggestionId, getUsedIds } from "./suggestion-parts";

const isSuggestedInsertion = (mark: ProseMirrorMark) =>
  mark.type.name === "criticChange" &&
  (mark.attrs.kind === "addition" || mark.attrs.kind === "substitution-new");

const isSuggestedDeletion = (mark: ProseMirrorMark) =>
  mark.type.name === "criticChange" && mark.attrs.kind === "deletion";

export const isStruckOut = (mark: ProseMirrorMark) =>
  isSuggestedDeletion(mark) ||
  (mark.type.name === "criticChange" && mark.attrs.kind === "substitution-old");

const findCommentMark = (node: ProseMirrorNode | null) =>
  node?.marks.find((mark) => mark.type.name === "commentRef");

export interface Range {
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
    if (!node.isInline) return;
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

/** Narrows a range to the text in it, so nothing new lands outside a line. */
function trimToText(doc: ProseMirrorNode, { from, to }: Range): Range {
  let start: number | undefined;
  let end = from;
  doc.nodesBetween(from, to, (node, pos) => {
    if (!node.isInline) return;
    start ??= Math.max(from, pos);
    end = Math.min(to, pos + node.nodeSize);
  });
  return { from: start ?? from, to: end };
}

/** The ranges that have text, or a caret near the first if none do. */
function getTextRanges(doc: ProseMirrorNode, ranges: Range[]): Range[] {
  const withText = ranges
    .map((range) => trimToText(doc, range))
    .filter(({ from, to }) => from < to);
  if (withText.length > 0) return withText;

  const { from } = Selection.near(doc.resolve(ranges[0].from));
  return [{ from, to: from }];
}

/** The text a selection covers: one range, or one for each table cell. */
export function getSelectedRanges({ $from, ranges }: Selection): Range[] {
  return getTextRanges(
    $from.doc,
    ranges
      .map((range) => ({ from: range.$from.pos, to: range.$to.pos }))
      .sort((left, right) => left.from - right.from),
  );
}

/** Where ranges are after an edit, without the text it added at their edges. */
export function mapRanges(
  ranges: Range[],
  { doc, mapping }: Transaction,
): Range[] {
  return getTextRanges(
    doc,
    ranges.map((range) => {
      const from = mapping.map(range.from, 1);
      return { from, to: Math.max(from, mapping.map(range.to, -1)) };
    }),
  );
}

/**
 * The parts of a suggestion to remove these ranges: one for each, or more if
 * comments or text that is struck out already split it. With a replacement, the
 * last is where the new text goes.
 */
function createRemovals(
  doc: ProseMirrorNode,
  ranges: Range[],
  lastKind: "deletion" | "substitution-old",
): Array<Range & { change: CriticChangeAttrs }> {
  const usedIds = getUsedIds(doc);
  const parts = ranges
    .flatMap((range) => splitAroundStruckOut(doc, range))
    .flatMap((range) => splitBetweenComments(doc, range));
  let first: CriticChangeAttrs | undefined;

  return parts.map((part, index) => {
    const created = createCriticChange(
      index === parts.length - 1 ? lastKind : "deletion",
      undefined,
      { usedIds },
    );
    const change = first ? asPartOf(first.changeId, created) : created;
    first ??= change;
    usedIds.push(change.changeId);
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
    if (!node.isInline) return;
    tr.addMark(Math.max(pos, from), Math.min(pos + node.nodeSize, to), mark);
  });
}

/**
 * Really removes what was itself only suggested. Returns the ranges that have
 * original text left in them to strike out.
 */
function deleteSuggestedInsertions(tr: Transaction, ranges: Range[]): Range[] {
  const insertions: Range[] = [];
  const withOriginal = ranges.filter(({ from, to }) => {
    let hasOriginal = false;
    if (from === to) return false;

    tr.doc.nodesBetween(from, to, (node, pos) => {
      if (!node.isInline) return;
      if (node.marks.some(isSuggestedInsertion)) {
        insertions.push({
          from: Math.max(pos, from),
          to: Math.min(pos + node.nodeSize, to),
        });
      } else if (!node.marks.some(isStruckOut)) {
        hasOriginal = true;
      }
    });
    return hasOriginal;
  });

  const before = tr.mapping.maps.length;
  for (const insertion of insertions.reverse()) {
    tr.delete(insertion.from, insertion.to);
  }
  const mapping = tr.mapping.slice(before);
  return withOriginal.map(({ from, to }) => ({
    from: mapping.map(from),
    to: mapping.map(to, -1),
  }));
}

const characters = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/**
 * How long the character at `index` is. What the reader sees as one, such as an
 * emoji or a letter with an accent, can take up several places in the text.
 */
export function characterLengthAt(text: string, index: number): number {
  return characters.segment(text).containing(index)?.segment.length ?? 0;
}

/** Deleting or cutting in suggesting mode. */
export function suggestDeletion(tr: Transaction, ranges: Range[]) {
  const removals = createRemovals(
    tr.doc,
    deleteSuggestedInsertions(tr, ranges),
    "deletion",
  );
  const { criticChange } = tr.doc.type.schema.marks;
  // The text can continue a deletion beside it, or be on both sides of one.
  // Parts that each joined a different one would no longer be accepted together.
  const [beside, ...others] = removals.map((removal) =>
    findDeletionToJoin(tr.doc, removal),
  );
  const joined =
    beside &&
    others.every((mark) => mark?.eq(beside)) &&
    splitBetweenComments(tr.doc, {
      from: removals[0].from,
      to: removals[removals.length - 1].to,
    }).length === 1
      ? beside
      : undefined;

  for (const { change, ...range } of removals) {
    addChangeMark(tr, range, joined ?? criticChange.create(change));
  }
}

/**
 * Typing or pasting in suggesting mode, over a selection or at a caret. Returns
 * the id of the suggestion that holds the content.
 */
export function suggestContent(
  tr: Transaction,
  ranges: Range[],
  content: ProseMirrorNode[],
): string {
  const { doc } = tr;
  const criticMarkType = doc.type.schema.marks.criticChange;
  const before = tr.mapping.maps.length;
  const originals = deleteSuggestedInsertions(tr, ranges);

  if (originals.length > 0) {
    const removals = createRemovals(tr.doc, originals, "substitution-old");
    for (const { change, ...range } of removals) {
      addChangeMark(tr, range, criticMarkType.create(change));
      if (change.kind !== "substitution-old") continue;
      insertSuggestion(
        tr,
        range.to,
        content,
        criticMarkType.create({ ...change, kind: "substitution-new" }),
        { doc: tr.doc, ...range },
      );
    }
    return getSuggestionId(removals[0].change);
  }

  // Struck-out text stays whole, with the new text after it. Otherwise, read
  // from the document as it was: the text just removed can be all there was of
  // the suggestion being retyped.
  const { from, to } = trimToText(doc, ranges[0]);
  const position = positionAfterSuggestion(
    tr.doc,
    tr.mapping.slice(before).map(to, -1),
    isStruckOut,
  );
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
        usedIds: getUsedIds(doc),
      }),
    );
  insertSuggestion(tr, position, content, changeMark, context);
  return getSuggestionId(changeMark.attrs as CriticChangeAttrs);
}
