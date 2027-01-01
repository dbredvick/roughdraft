import {
  Fragment,
  type Mark,
  type Node as ProseMirrorNode,
} from "@tiptap/pm/model";
import type { Transaction } from "@tiptap/pm/state";
import { Transform } from "@tiptap/pm/transform";
import { diffArrays } from "diff";
import { nextId } from "../../rfm/src/ids";
import {
  type CriticComment,
  editorStateToCriticBody,
  getCommentDescendantIds,
} from "./critic-markup";
import type { CriticChangeAttrs } from "./editor-extensions";
import { getDocumentCriticChanges, getUsedIds } from "./suggestion-parts";

/** Stands in for text where a comment or an empty paragraph has none. */
const noText = /\u2060/g;

/**
 * Takes in a file that changed on disk while the reviewer has comments or edits
 * of their own that aren't in it. Both start from `base`, the last version the
 * two had in common. A paragraph, heading, list item or table cell is one
 * passage: whoever changed it wins, and if both did, there is no merge.
 */
export interface ReviewDocument {
  doc: ProseMirrorNode;
  comments: ReadonlyMap<string, CriticComment>;
}

/** What the reviewer is still writing, which isn't in the document yet. */
export interface UnfinishedReview {
  /** The text in each comment box that's open. */
  commentDrafts: ReadonlyMap<string, string>;
  /** The text that a half-written suggestion is about. */
  suggestionRanges: ReadonlyArray<{ from: number; to: number }>;
}

export interface MergedReview {
  doc: ProseMirrorNode;
  comments: Map<string, CriticComment>;
  /** New comments and suggestions whose id the file also gave to another. */
  renamed: ReadonlyMap<string, string>;
}

export interface PassageConflict {
  /** null when the passage is missing at its original location. */
  passage: string | null;
  /** A new comment that can be moved onto this entire paragraph. */
  reattachId?: string;
}

type Passage = ProseMirrorNode | string;

/** A matched passage, an ambiguous group, a deletion, or no passage for metadata. */
class SamePassageError extends Error {
  constructor(readonly file?: Passage | Passage[] | null) {
    super();
  }
}

const nothingUnfinished: UnfinishedReview = {
  commentDrafts: new Map(),
  suggestionRanges: [],
};

export function mergeReview(
  base: ReviewDocument,
  ours: ReviewDocument,
  theirs: ReviewDocument,
  {
    unfinished = nothingUnfinished,
    reservedIds = [],
    reattachId,
  }: {
    unfinished?: UnfinishedReview;
    /** Ids in the new file that its document doesn't show. */
    reservedIds?: Iterable<string>;
    /** Explicitly move this draft onto the paragraph shown in the notice. */
    reattachId?: string;
  } = {},
): MergedReview | PassageConflict | null {
  const renamed = findNewNames(base, ours, theirs, reservedIds);
  const rename = (id: string) => renamed.get(id) ?? id;
  const drafts = new Map(
    [...unfinished.commentDrafts].map(([id, text]) => [rename(id), text]),
  );
  // The editor can add a last paragraph of its own to write in.
  const lastParagraph = getExtraParagraph(base.doc, ours.doc);
  const ownDoc = lastParagraph
    ? ours.doc.cut(0, ours.doc.content.size - lastParagraph.nodeSize)
    : ours.doc;
  const own = {
    doc: renamed.size > 0 ? renameIds(ownDoc, rename) : ownDoc,
    comments: new Map(
      [...ours.comments.values()].map((comment) => [
        rename(comment.id),
        renamed.size > 0
          ? {
              ...comment,
              id: rename(comment.id),
              parentCommentId:
                comment.parentCommentId && rename(comment.parentCommentId),
            }
          : comment,
      ]),
    ),
  };

  const finish = (
    doc: ProseMirrorNode,
    comments: Map<string, CriticComment>,
  ) => ({
    doc: lastParagraph ? doc.copy(doc.content.addToEnd(lastParagraph)) : doc,
    comments,
    renamed,
  });
  try {
    const comments = mergeComments(
      base.comments,
      own.comments,
      theirs.comments,
      drafts,
    );
    const touched = findTouched(own, base.comments, {
      commentDrafts: drafts,
      suggestionRanges: unfinished.suggestionRanges,
    });
    const doc = mergeNodes(base.doc, own.doc, theirs.doc, {
      isTouched: (node) => touched.has(node),
      comments,
    });
    if (!keepsFeedback(base, [own, theirs], { doc, comments })) return null;
    return finish(doc, comments);
  } catch (error) {
    if (!(error instanceof SamePassageError)) throw error;
    const block = error.file;
    if (block === null) return { passage: null };
    if (Array.isArray(block)) {
      const passage = block
        .map((item) => passageText(item, theirs.comments))
        .join("\n\n");
      return passage.trim() ? { passage } : null;
    }
    if (!block || typeof block === "string" || !block.isTextblock) return null;
    const passage = passageText(block, theirs.comments);
    if (!passage.trim()) return null;

    const draft = movableDraft(base, own, unfinished, block, rename);
    if (!draft || draft.id !== reattachId)
      return { passage, reattachId: draft?.id };

    // The draft stays in its box. Only its highlight moves, so the file is
    // still the starting point for the reviewer's eventual save.
    const mark = block.type.schema.marks.commentRef.create({
      commentIds: [draft.comment.id],
    });
    const tr = new Transform(theirs.doc);
    theirs.doc.descendants((node, pos) => {
      if (node === block)
        tr.addMark(pos + 1, pos + 1 + block.content.size, mark);
    });
    if (!tr.docChanged) return { passage };
    const comments = new Map(theirs.comments);
    comments.set(draft.comment.id, draft.comment);
    return finish(tr.doc, comments);
  }
}

function passageText(
  block: Passage,
  comments: ReviewDocument["comments"],
): string {
  if (typeof block === "string") return block.trimEnd();
  if (!block.isTextblock) {
    return block.children
      .map((child) => passageText(child, comments))
      .join("\n");
  }
  // A substitution's old and new words would otherwise run together.
  return block.children.some((node) =>
    node.marks.some((mark) => mark.type.name === "criticChange"),
  )
    ? editorStateToCriticBody(
        { type: "doc", content: [block.toJSON()] },
        new Map(comments),
        true,
      ).trimEnd()
    : block
        .textBetween(0, block.content.size, "\n", (node) =>
          node.type.name === "hardBreak" ? "\n" : (node.attrs.alt ?? ""),
        )
        .replace(noText, "");
}

/** Taking the file wholesale is safe only if this one draft is all we added. */
function movableDraft(
  base: ReviewDocument,
  own: Pick<MergedReview, "doc" | "comments">,
  { commentDrafts, suggestionRanges }: UnfinishedReview,
  block: ProseMirrorNode,
  rename: (id: string) => string,
) {
  if (
    commentDrafts.size !== 1 ||
    suggestionRanges.length ||
    block.type.name !== "paragraph" ||
    block.children.some((node) => !node.isText || node.marks.length)
  )
    return;
  const [[id, text]] = commentDrafts;
  const draft = own.comments.get(rename(id));
  if (
    !text.trim() ||
    !draft ||
    draft.content ||
    draft.parentCommentId ||
    base.comments.has(draft.id) ||
    getAnchors(own.doc).get(draft.id)?.length !== 1
  )
    return;
  const rest = withoutUnsubmitted(own, (key) => key === draft.id);
  if (
    getKey(rest.doc) === getKey(base.doc) &&
    rest.comments.size === base.comments.size &&
    [...rest.comments].every(([key, value]) =>
      isSame(value, base.comments.get(key)),
    )
  )
    return { id, comment: draft };
}

function getExtraParagraph(base: ProseMirrorNode, ours: ProseMirrorNode) {
  const isEmptyParagraph = (node: ProseMirrorNode | null) =>
    node?.type.name === "paragraph" && node.childCount === 0;
  const last = ours.lastChild;
  return ours.childCount > 1 &&
    isEmptyParagraph(last) &&
    !isEmptyParagraph(base.lastChild)
    ? last
    : null;
}

const getAllIds = ({ doc, comments }: ReviewDocument) =>
  new Set([...comments.keys(), ...getUsedIds(doc)]);

/** Every comment and suggestion, by its id. */
const getFeedback = ({ doc, comments }: ReviewDocument) =>
  new Map<string, unknown>([
    ...getDocumentCriticChanges(doc).map(
      (change) => [change.changeId, change] as const,
    ),
    ...comments,
  ]);

/**
 * Ids count up, so a comment written here and one the agent added to the file
 * in the meantime have the same id. The one here isn't in the file yet.
 */
function findNewNames(
  base: ReviewDocument,
  ours: ReviewDocument,
  theirs: ReviewDocument,
  reservedIds: Iterable<string>,
) {
  const baseIds = getAllIds(base);
  const ownIds = getAllIds(ours);
  const fileIds = new Set([...getAllIds(theirs), ...reservedIds]);
  const ownFeedback = getFeedback(ours);
  const fileFeedback = getFeedback(theirs);

  const usedIds = [...baseIds, ...ownIds, ...fileIds];
  const names = new Map<string, string>();
  for (const id of ownIds) {
    if (baseIds.has(id) || !fileIds.has(id)) continue;
    // A save can reach the file without its answer reaching the page.
    const own = ownFeedback.get(id);
    if (own && isSame(own, fileFeedback.get(id))) continue;
    const name = nextId(id.startsWith("s") ? "s" : "c", usedIds);
    names.set(id, name);
    usedIds.push(name);
  }
  return names;
}

function renameIds(
  node: ProseMirrorNode,
  rename: (id: string) => string,
): ProseMirrorNode {
  return mapMarks(node, (mark) => {
    if (mark.type.name === "commentRef") {
      const commentIds = (mark.attrs.commentIds as string[]).map(rename);
      return mark.type.create({ ...mark.attrs, commentIds });
    }
    if (mark.type.name !== "criticChange") return mark;
    const { changeId, extraMetadata } = mark.attrs as CriticChangeAttrs;
    return mark.type.create({
      ...mark.attrs,
      changeId: rename(changeId),
      extraMetadata: extraMetadata?.with
        ? { ...extraMetadata, with: rename(extraMetadata.with) }
        : extraMetadata,
    });
  });
}

function mapMarks(
  node: ProseMirrorNode,
  map: (mark: Mark) => Mark | null,
): ProseMirrorNode {
  const marked =
    node.marks.length > 0
      ? node.mark(node.marks.flatMap((mark) => map(mark) ?? []))
      : node;
  if (node.isLeaf) return marked;
  // Joins texts that now have the same marks, as reading a file would.
  return marked.copy(
    Fragment.fromArray(node.children.map((child) => mapMarks(child, map))),
  );
}

/** The review without the new comments whose box is still open. */
export function withoutUnsubmitted(
  review: Pick<MergedReview, "doc" | "comments">,
  isOpen: (id: string) => boolean,
): Pick<MergedReview, "doc" | "comments"> {
  const isUnsubmitted = (id: string) =>
    isOpen(id) && !review.comments.get(id)?.content;
  if (![...review.comments.keys()].some(isUnsubmitted)) return review;
  return {
    doc: mapMarks(review.doc, (mark) => {
      if (mark.type.name !== "commentRef") return mark;
      const commentIds = (mark.attrs.commentIds as string[]).filter(
        (id) => !isUnsubmitted(id),
      );
      return commentIds.length > 0
        ? mark.type.create({ ...mark.attrs, commentIds })
        : null;
    }),
    comments: new Map(
      [...review.comments].filter(([id]) => !isUnsubmitted(id)),
    ),
  };
}

/** A file that leaves out when something was written gets the time it's read. */
const toComparable = (value: unknown) =>
  JSON.stringify(value, (key, item) =>
    key === "createdAt" ? undefined : item,
  );

const isSame = (one: unknown, two: unknown) =>
  one === two || toComparable(one) === toComparable(two);

/** Whichever side changed a value has it. */
function mergeValue<T>(base: T, ours: T, theirs: T): T {
  if (isSame(ours, base) || isSame(ours, theirs)) return theirs;
  if (isSame(theirs, base)) return ours;
  throw new SamePassageError();
}

const hasDraft = (
  { id, content }: CriticComment,
  drafts: ReadonlyMap<string, string>,
) => {
  const text = drafts.get(id)?.trim();
  return !!text && text !== content;
};

function mergeComments(
  base: ReadonlyMap<string, CriticComment>,
  ours: ReadonlyMap<string, CriticComment>,
  theirs: ReadonlyMap<string, CriticComment>,
  drafts: ReadonlyMap<string, string>,
) {
  const merged = new Map<string, CriticComment>();
  for (const id of new Set([...theirs.keys(), ...ours.keys()])) {
    const before = base.get(id);
    const own = ours.get(id);
    const file = theirs.get(id);
    if (!before) {
      const comment = file ?? own;
      if (comment) merged.set(id, comment);
    } else if (own && file) {
      // Text that's still in its box counts as a change to the comment.
      const text = hasDraft(own, drafts) ? drafts.get(id) : own.content;
      mergeValue<string | undefined>(before.content, text, file.content);
      merged.set(id, {
        ...file,
        content: mergeValue(before.content, own.content, file.content),
        extraMetadata: mergeValue(
          before.extraMetadata ?? null,
          own.extraMetadata ?? null,
          file.extraMetadata ?? null,
        ),
      });
    } else if (own) {
      // Deleted from the file, which is fine unless it was being changed here.
      if (!isSame(own, before) || hasDraft(own, drafts)) {
        throw new SamePassageError();
      }
    } else if (!isSame(file, before)) {
      throw new SamePassageError();
    }
  }
  for (const comment of ours.values()) {
    if (!base.has(comment.id) && comment.content.trim()) {
      reopenThread(comment.id, merged);
    }
  }
  return merged;
}

/**
 * Opens the thread of a new reply if the agent resolved it in the meantime.
 * Otherwise nobody would look at the reply.
 */
export function reopenThread(
  replyId: string,
  comments: Map<string, CriticComment>,
) {
  const seen = new Set<string>();
  let id = comments.get(replyId)?.parentCommentId;
  while (id && !seen.has(id)) {
    seen.add(id);
    const comment = comments.get(id);
    if (!comment) return;
    if (comment.extraMetadata && "resolved" in comment.extraMetadata) {
      const { resolved: _, ...extraMetadata } = comment.extraMetadata;
      comments.set(id, { ...comment, extraMetadata });
    }
    id = comment.parentCommentId;
  }
}

/** The passages that text the document doesn't hold is about. */
function findTouched(
  { doc, comments }: ReviewDocument,
  baseComments: ReadonlyMap<string, CriticComment>,
  { commentDrafts, suggestionRanges }: UnfinishedReview,
): Set<ProseMirrorNode> {
  const touched = new Set<ProseMirrorNode>();
  const changedIds = new Set(
    [...comments.values()]
      .filter(
        (comment) =>
          hasDraft(comment, commentDrafts) ||
          comment.content !== baseComments.get(comment.id)?.content,
      )
      .map(({ id }) => id),
  );
  const touch = (position: number) => {
    const place = doc.resolve(position);
    for (let depth = 0; depth <= place.depth; depth += 1) {
      touched.add(place.node(depth));
    }
  };

  doc.descendants((node, position) => {
    if (!node.isTextblock) return;
    const end = position + node.nodeSize;
    const isTouched =
      suggestionRanges.some(({ from, to }) => from < end && to > position) ||
      node.children.some((child) =>
        child.marks.some(
          ({ type, attrs }) =>
            type.name === "commentRef" &&
            (attrs.commentIds as string[]).some((id) => changedIds.has(id)),
        ),
      );
    if (isTouched) touch(position + 1);
  });
  return touched;
}

/** The text each comment and suggestion is on, for each passage it reaches. */
function getAnchors(doc: ProseMirrorNode) {
  const anchors = new Map<string, string[]>();
  doc.descendants((block) => {
    if (!block.isTextblock) return;
    const ranges = new Map<string, { from: number; to: number }>();
    block.forEach((node, offset) => {
      for (const { type, attrs } of node.marks) {
        const ids: string[] =
          type.name === "commentRef"
            ? attrs.commentIds
            : type.name === "criticChange"
              ? [attrs.changeId]
              : [];
        for (const id of ids) {
          const from = ranges.get(id)?.from ?? offset;
          ranges.set(id, { from, to: offset + node.nodeSize });
        }
      }
    });
    for (const [id, { from, to }] of ranges) {
      const text = block.textBetween(from, to, "", "\ufffc");
      anchors.set(id, [...(anchors.get(id) ?? []), text]);
    }
    return false;
  });
  return anchors;
}

/**
 * Whether what either side said is still about the same words, and still
 * answers something. One can replace the words the other commented on, even if
 * only one of them changed the text.
 */
function keepsFeedback(
  base: ReviewDocument,
  sides: ReviewDocument[],
  merged: ReviewDocument,
) {
  const before = getFeedback(base);
  const anchors = getAnchors(merged.doc);
  const keepsAnchors = sides.every((side) => {
    const ownAnchors = getAnchors(side.doc);
    return [...getFeedback(side)].every(
      ([id, feedback]) =>
        isSame(feedback, before.get(id)) ||
        isSame(ownAnchors.get(id), anchors.get(id)),
    );
  });
  const mergedIds = getAllIds(merged);
  const knownIds = new Set(
    [base, ...sides].flatMap((side) => [...getAllIds(side)]),
  );
  return (
    keepsAnchors &&
    [...merged.comments.values()].every(
      ({ parentCommentId: id }) =>
        !id || mergedIds.has(id) || !knownIds.has(id),
    )
  );
}

interface MergeContext {
  isTouched: (node: ProseMirrorNode) => boolean;
  comments: ReadonlyMap<string, CriticComment>;
}

const nodeKeys = new WeakMap<ProseMirrorNode, string>();

function getKey(node: ProseMirrorNode) {
  let key = nodeKeys.get(node);
  if (key === undefined) {
    key = toComparable(node.toJSON());
    nodeKeys.set(node, key);
  }
  return key;
}

function mergeNodes(
  base: ProseMirrorNode,
  ours: ProseMirrorNode,
  theirs: ProseMirrorNode,
  context: MergeContext,
): ProseMirrorNode {
  const isUnchanged = getKey(ours) === getKey(base);
  if (isUnchanged && !context.isTouched(ours)) return theirs;
  if (getKey(theirs) === getKey(base)) return ours;
  if (getKey(ours) === getKey(theirs)) return theirs;
  if (base.type !== ours.type || base.type !== theirs.type || base.isLeaf) {
    throw new SamePassageError();
  }

  const attrs = Object.fromEntries(
    Object.keys(theirs.attrs).map((name) => [
      name,
      mergeValue(base.attrs[name], ours.attrs[name], theirs.attrs[name]),
    ]),
  );
  const content = base.isTextblock
    ? mergeText(base, ours, theirs, context)
    : mergeSequences(
        [...base.children],
        [...ours.children],
        [...theirs.children],
        {
          getKey,
          isTouched: context.isTouched,
          isAlike,
          merge: (one, two, three) => mergeNodes(one, two, three, context),
        },
      );
  return theirs.type.create(attrs, content, theirs.marks);
}

/** Whether a node can still be the other one, after an edit inside it. */
function isAlike(one: ProseMirrorNode, two: ProseMirrorNode) {
  if (one.type !== two.type) return false;
  return shareWords(one.textContent, two.textContent);
}

function shareWords(one: string, two: string) {
  const words = one.match(/[\p{L}\p{N}]+/gu) ?? [];
  const others = two.match(/[\p{L}\p{N}]+/gu) ?? [];
  if (words.length === 0 || others.length === 0) {
    return one === two;
  }
  const counts = new Map<string, number>();
  for (const word of words) counts.set(word, (counts.get(word) ?? 0) + 1);
  let shared = 0;
  for (const word of others) {
    const count = counts.get(word) ?? 0;
    if (count > 0) shared += 1;
    counts.set(word, count - 1);
  }
  return shared * 2 >= Math.min(words.length, others.length);
}

interface SequenceOptions<T> {
  getKey: (item: T) => string;
  isTouched?: (item: T) => boolean;
  /** Whether an item can be another one that was edited. */
  isAlike: (one: T, two: T) => boolean;
  merge: (base: T, ours: T, theirs: T) => T;
}

/** What became of each item of the base, and what was added in between. */
interface Changes<T> {
  kept: Array<T | undefined>;
  /** Added before the base item at each index, and at the end. */
  added: T[][];
  /** Keep ambiguous replacements together for the notice. */
  replacements: Array<T[] | undefined>;
}

function findChanges<T extends Passage>(
  base: T[],
  side: T[],
  { getKey, isAlike }: SequenceOptions<T>,
): Changes<T> {
  const kept = new Array<T | undefined>(base.length).fill(undefined);
  const added: T[][] = Array.from({ length: base.length + 1 }, () => []);
  const replacements = new Array<T[] | undefined>(base.length);

  const addHunk = (from: number, to: number, items: T[]) => {
    let index = from;
    let itemIndex = 0;
    const replace = (endIndex: number, endItem: number) => {
      const others = items.slice(itemIndex, endItem);
      added[index].push(...others);
      if (others.length) replacements.fill(others, index, endIndex);
    };
    // Equal counts can hide an insertion and a deletion. Pair a rewrite
    // only if neither side has another plausible match in this hunk.
    const before = base.slice(from, to);
    // Descend into a single list or table to match its children.
    if (
      before.length === 1 &&
      items.length === 1 &&
      typeof before[0] !== "string" &&
      !before[0].isTextblock &&
      typeof items[0] !== "string" &&
      before[0].type === items[0].type
    ) {
      kept[from] = items[0];
      return;
    }
    for (let candidate = from; candidate < to; candidate += 1) {
      const original = base[candidate];
      const match = items.findIndex((item) => isAlike(original, item));
      if (match < itemIndex) continue;
      if (
        items.some((item, i) => i !== match && isAlike(original, item)) ||
        before.some(
          (item, i) => from + i !== candidate && isAlike(item, items[match]),
        )
      )
        continue;
      replace(candidate, match);
      kept[candidate] = items[match];
      index = candidate + 1;
      itemIndex = match + 1;
    }
    replace(to, items.length);
  };

  let index = 0;
  let position = 0;
  let hunk: { from: number; items: T[] } | null = null;
  const closeHunk = () => {
    if (hunk) addHunk(hunk.from, index, hunk.items);
    hunk = null;
  };
  for (const change of diffArrays(base.map(getKey), side.map(getKey))) {
    const count = change.value.length;
    if (!change.added && !change.removed) {
      closeHunk();
      for (let offset = 0; offset < count; offset += 1) {
        kept[index + offset] = side[position + offset];
      }
      index += count;
      position += count;
      continue;
    }
    hunk ??= { from: index, items: [] };
    if (change.added) {
      hunk.items.push(...side.slice(position, position + count));
      position += count;
    } else {
      index += count;
    }
  }
  closeHunk();
  return { kept, added, replacements };
}

function mergeSequences<T extends Passage>(
  base: T[],
  ours: T[],
  theirs: T[],
  options: SequenceOptions<T>,
): T[] {
  const { getKey, isTouched, merge } = options;
  const own = findChanges(base, ours, options);
  const file = findChanges(base, theirs, options);
  const merged: T[] = [];

  for (let index = 0; index <= base.length; index += 1) {
    const ownAdded = own.added[index];
    const fileAdded = file.added[index];
    const isSameAddition =
      ownAdded.length === fileAdded.length &&
      ownAdded.every((item, at) => getKey(item) === getKey(fileAdded[at]));
    // What the reviewer adds goes with the text above it.
    if (!isSameAddition) merged.push(...ownAdded);
    merged.push(...fileAdded);
    if (index === base.length) break;

    const item = base[index];
    const ownItem = own.kept[index];
    const fileItem = file.kept[index];
    if (ownItem !== undefined && fileItem !== undefined) {
      try {
        merged.push(merge(item, ownItem, fileItem));
      } catch (error) {
        // Keep the innermost match, e.g. a paragraph inside a list item.
        if (!(error instanceof SamePassageError) || error.file !== undefined)
          throw error;
        throw new SamePassageError(fileItem);
      }
    } else if (ownItem !== undefined) {
      if (getKey(ownItem) !== getKey(item) || isTouched?.(ownItem)) {
        throw new SamePassageError(file.replacements[index] ?? null);
      }
    } else if (fileItem !== undefined) {
      if (getKey(fileItem) !== getKey(item))
        throw new SamePassageError(fileItem);
    } else if (
      !isSameAddition &&
      (own.replacements[index] || file.replacements[index])
    ) {
      // A replacement also conflicts with a deletion on the other side.
      throw new SamePassageError(file.replacements[index] ?? null);
    }
  }
  return merged;
}

/** One character, or one image, line break or tag. */
interface Unit {
  key: string;
  text: string | null;
  node: ProseMirrorNode;
  marks: readonly Mark[];
}

function toUnits(block: ProseMirrorNode): Unit[] {
  return block.children.flatMap((node): Unit | Unit[] =>
    node.isText
      ? (node.text ?? "")
          .split("")
          .map((text) => ({ key: text, text, node, marks: node.marks }))
      : {
          key: toComparable(node.mark([]).toJSON()),
          text: null,
          node,
          marks: node.marks,
        },
  );
}

/**
 * Both sides changed this passage. That's fine as long as the file's text is
 * the same, such as when the agent replied to a comment on it.
 */
function mergeText(
  base: ProseMirrorNode,
  ours: ProseMirrorNode,
  theirs: ProseMirrorNode,
  { comments }: MergeContext,
): ProseMirrorNode[] {
  const before = toUnits(base);
  const own = toUnits(ours);
  const file = toUnits(theirs);
  if (
    before.length !== file.length ||
    before.some(({ key }, index) => key !== file[index].key)
  ) {
    throw new SamePassageError();
  }

  const merged: Unit[] = [];
  let index = 0;
  let position = 0;
  const getKeys = (units: Unit[]) => units.map(({ key }) => key);
  for (const change of diffArrays(getKeys(before), getKeys(own))) {
    const count = change.value.length;
    for (let offset = 0; offset < count && !change.removed; offset += 1) {
      const unit = own[position + offset];
      merged.push({
        ...unit,
        marks: withReplies(
          change.added
            ? unit.marks
            : mergeMarks(
                before[index + offset].marks,
                unit.marks,
                file[index + offset].marks,
              ),
          comments,
        ),
      });
    }
    if (!change.added) index += count;
    if (!change.removed) position += count;
  }

  const { schema } = base.type;
  return Fragment.fromArray(
    merged.map(({ text, node, marks }) =>
      text === null ? node.mark(marks) : schema.text(text, marks),
    ),
  ).content.slice();
}

function mergeMarks(
  base: readonly Mark[],
  ours: readonly Mark[],
  theirs: readonly Mark[],
): readonly Mark[] {
  const merged: Mark[] = [];
  for (const type of new Set(
    [...base, ...theirs, ...ours].map((mark) => mark.type),
  )) {
    const [before, own, file] = [base, ours, theirs].map((marks) =>
      type.isInSet(marks),
    );
    if (type.name === "commentRef") {
      const [beforeIds, ownIds, fileIds] = [before, own, file].map(
        (mark) => (mark?.attrs.commentIds ?? []) as string[],
      );
      const commentIds = [
        ...fileIds.filter(
          (id) => !beforeIds.includes(id) || ownIds.includes(id),
        ),
        ...ownIds.filter(
          (id) => !beforeIds.includes(id) && !fileIds.includes(id),
        ),
      ];
      if (commentIds.length > 0) merged.push(type.create({ commentIds }));
      continue;
    }
    const mark = mergeValue(before, own, file);
    if (mark) merged.push(mark);
  }
  return merged.reduce<readonly Mark[]>(
    (marks, mark) => mark.addToSet(marks),
    [],
  );
}

/** A reply is kept on the same text as the comment it answers. */
function withReplies(
  marks: readonly Mark[],
  comments: ReadonlyMap<string, CriticComment>,
): readonly Mark[] {
  return marks.map((mark) => {
    if (mark.type.name !== "commentRef") return mark;
    const ids = mark.attrs.commentIds as string[];
    const commentIds = new Set([
      ...ids,
      ...ids.flatMap((id) => getCommentDescendantIds(id, comments)),
    ]);
    return commentIds.size === ids.length
      ? mark
      : mark.type.create({ ...mark.attrs, commentIds: [...commentIds] });
  });
}

/**
 * Turns the open document into `next`, touching only what differs. The cursor,
 * a half-written suggestion and the reader's place hold on to the rest.
 */
export function updateDocument(tr: Transaction, next: ProseMirrorNode) {
  patchContent(tr, tr.doc, next, 0);
}

function patchContent(
  tr: Transaction,
  current: ProseMirrorNode,
  next: ProseMirrorNode,
  start: number,
) {
  if (current.isTextblock) {
    patchText(tr, current, next, start);
    return;
  }

  const ends = [start];
  for (const child of current.children) {
    ends.push(ends[ends.length - 1] + child.nodeSize);
  }
  const toKeys = (node: ProseMirrorNode) =>
    node.children.map((child) => JSON.stringify(child.toJSON()));
  const hunks: Array<{ from: number; to: number; nodes: ProseMirrorNode[] }> =
    [];
  let index = 0;
  let position = 0;
  let isOpen = false;
  for (const change of diffArrays(toKeys(current), toKeys(next))) {
    const count = change.value.length;
    if (change.added || change.removed) {
      if (!isOpen) hunks.push({ from: index, to: index, nodes: [] });
      const hunk = hunks[hunks.length - 1];
      if (change.added) {
        hunk.nodes.push(...next.children.slice(position, position + count));
      } else {
        hunk.to = index + count;
      }
    }
    isOpen = !!(change.added || change.removed);
    if (!change.added) index += count;
    if (!change.removed) position += count;
  }

  // From the end, so the positions before each change still hold.
  for (const { from, to, nodes } of hunks.reverse()) {
    const nodesBefore = current.children.slice(from, to);
    const canPatch =
      nodesBefore.length === nodes.length &&
      nodesBefore.every(
        (node, at) => node.type === nodes[at].type && !node.isLeaf,
      );
    if (!canPatch) {
      tr.replaceWith(ends[from], ends[to], nodes);
      continue;
    }
    for (let at = nodes.length - 1; at >= 0; at -= 1) {
      const place = ends[from + at];
      patchContent(tr, nodesBefore[at], nodes[at], place + 1);
      if (!nodesBefore[at].sameMarkup(nodes[at])) {
        tr.setNodeMarkup(place, null, nodes[at].attrs, nodes[at].marks);
      }
    }
  }
}

function patchText(
  tr: Transaction,
  current: ProseMirrorNode,
  next: ProseMirrorNode,
  start: number,
) {
  const units = toUnits(current);
  const nextUnits = toUnits(next);
  const isSameText =
    units.length === nextUnits.length &&
    units.every(({ key }, index) => key === nextUnits[index].key);
  if (!isSameText) {
    const from = current.content.findDiffStart(next.content);
    const end = current.content.findDiffEnd(next.content);
    if (from === null || !end) return;
    // In `aa` and `aaa`, what's the same at the start and the end overlaps.
    const overlap = Math.max(0, from - Math.min(end.a, end.b));
    tr.replace(
      start + from,
      start + end.a + overlap,
      next.slice(from, end.b + overlap),
    );
    return;
  }

  let position = 0;
  for (const child of next.children) {
    const end = position + child.nodeSize;
    const isMarked = units
      .slice(position, end)
      .every(({ marks }) => sameMarks(marks, child.marks));
    if (!isMarked) {
      tr.removeMark(start + position, start + end);
      for (const mark of child.marks) {
        tr.addMark(start + position, start + end, mark);
      }
    }
    position = end;
  }
}

const sameMarks = (one: readonly Mark[], two: readonly Mark[]) =>
  one.length === two.length && one.every((mark, index) => mark.eq(two[index]));

/** The Markdown between blank lines, each with the blank lines after it. */
const toPassages = (markdown: string) =>
  markdown.match(/(?:[^\n]*\S[^\n]*(?:\n|$))+(?:[^\S\n]*\n)*|\s+/g) ?? [];

/** The same merge for the code view, where the text is all there is. */
export function mergeMarkdown(
  base: string,
  ours: string,
  theirs: string,
): string | PassageConflict | null {
  if (ours === base || ours === theirs) return theirs;
  if (theirs === base) return ours;
  // The code view has already made every line ending the same.
  if (theirs.includes("\r")) return null;

  let passages: string[];
  try {
    passages = mergeSequences(
      toPassages(base),
      toPassages(ours),
      toPassages(theirs),
      {
        // What follows a passage can add a blank line after it.
        getKey: (passage) => passage.trimEnd(),
        isAlike: shareWords,
        merge: (before, own, file) => {
          const text = mergeValue(
            before.trimEnd(),
            own.trimEnd(),
            file.trimEnd(),
          );
          const space = [own, file]
            .map((passage) => passage.slice(passage.trimEnd().length))
            .reduce((one, two) => (two.length > one.length ? two : one));
          return text + space;
        },
      },
    );
  } catch (error) {
    if (!(error instanceof SamePassageError)) throw error;
    if (error.file === null) return { passage: null };
    if (Array.isArray(error.file))
      return { passage: error.file.join("").trimEnd() };
    return typeof error.file === "string"
      ? { passage: error.file.trimEnd() }
      : null;
  }
  const merged = passages
    .map((passage, index) =>
      index === passages.length - 1 || /\n[^\S\n]*\n$/.test(passage)
        ? passage
        : `${passage.trimEnd()}\n\n`,
    )
    .join("");
  // Both can have given a new comment or suggestion the same id.
  const [ownIds, fileIds] = [countIds(ours), countIds(theirs)];
  const isRepeated = [...countIds(merged)].some(
    ([id, count]) =>
      count > Math.max(ownIds.get(id) ?? 0, fileIds.get(id) ?? 0),
  );
  return isRepeated ? null : merged;
}

/** How often each id is given to a comment or suggestion, in either form. */
function countIds(markdown: string) {
  const counts = new Map<string, number>();
  for (const [, , inline, reference] of markdown.matchAll(
    /(<<|\+\+|--|~~)\}\{(?:[^{}]*?\bid="([^"]*)"|#([\w-]+)\})/g,
  )) {
    const id = inline ?? reference;
    counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  return counts;
}

/** What the reviewer wrote that the file doesn't have, for copying. */
export function getOwnText(base: ReviewDocument, ours: ReviewDocument): string {
  const baseIds = new Set(
    getDocumentCriticChanges(base.doc).map(({ changeId }) => changeId),
  );
  const isAddition = ({ type, attrs }: Mark) =>
    type.name === "criticChange" &&
    (attrs.kind === "addition" || attrs.kind === "substitution-new");
  const readBlocks = (doc: ProseMirrorNode) => {
    const blocks: Array<{ text: string; added: string }> = [];
    doc.descendants((node) => {
      if (!node.isTextblock) return;
      let text = "";
      let added = "";
      let lastId = "";
      for (const child of node.children) {
        const content =
          child.type.name === "hardBreak" ? "\n" : child.textContent;
        const change = child.marks.find(isAddition);
        if (!change) {
          text += content;
        } else if (!baseIds.has(change.attrs.changeId)) {
          if (added && lastId !== change.attrs.changeId) added += "\n";
          lastId = change.attrs.changeId;
          added += content;
        }
      }
      blocks.push({
        text: text.replace(noText, ""),
        added: added.replace(noText, ""),
      });
      return false;
    });
    return blocks;
  };

  const before = readBlocks(base.doc);
  const blocks = readBlocks(ours.doc);
  const parts: string[] = [];
  let position = 0;
  for (const change of diffArrays(
    before.map(({ text }) => text),
    blocks.map(({ text }) => text),
  )) {
    if (change.removed) continue;
    for (const block of blocks.slice(
      position,
      position + change.value.length,
    )) {
      if (change.added) parts.push(block.text);
      parts.push(block.added);
    }
    position += change.value.length;
  }
  for (const { id, content } of ours.comments.values()) {
    if (content !== base.comments.get(id)?.content) parts.push(content);
  }
  return parts.filter((part) => part.trim()).join("\n\n");
}

/** The same for the code view: the passages that aren't in the file. */
export function getOwnMarkdown(base: string, ours: string): string {
  const passages = toPassages(ours);
  let position = 0;
  const own: string[] = [];
  for (const change of diffArrays(
    toPassages(base).map((passage) => passage.trimEnd()),
    passages.map((passage) => passage.trimEnd()),
  )) {
    if (change.removed) continue;
    const end = position + change.value.length;
    if (change.added) own.push(...passages.slice(position, end));
    position = end;
  }
  return own.join("").trim();
}
