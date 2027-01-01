import { getSchema } from "@tiptap/core";
import {
  Fragment,
  type Mark,
  type Node as ProseMirrorNode,
} from "@tiptap/pm/model";
import type { Transaction } from "@tiptap/pm/state";
import { Transform } from "@tiptap/pm/transform";
import { diffArrays } from "diff";
import { nextId } from "../../rfm/src/ids";
import { findCommentsInCode } from "../../rfm/src/index";
import {
  attributeMetadataBlock,
  type CriticComment,
  collectCriticChangesFromDoc,
  criticMarkdownToEditorState,
  editorStateToCriticBody,
  getCommentDescendantIds,
  isResolved,
  parseReviewEndmatter,
  withResolved,
} from "./critic-markup";
import { splitYamlDocumentMetadata } from "./markdown";
import { markdownSourceOffset } from "./markdown-source";
import { compareSavedFeedback, indexSavedFeedback } from "./saved-review";
import { createSourcePreservingSerializer } from "./source-preserving-markdown";
import {
  createEditorExtensions,
  type CriticChangeAttrs,
} from "./editor-extensions";
import { getDocumentCriticChanges, getUsedIds } from "./suggestion-parts";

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
    diskSource,
  }: {
    unfinished?: UnfinishedReview;
    /** Ids in the new file that its document doesn't show. */
    reservedIds?: Iterable<string>;
    /** Explicitly move this draft onto the paragraph shown in the notice. */
    reattachId?: string;
    /** Quote the written Markdown when matching saved feedback for Restore. */
    diskSource?: { markdown: string; content: FileContent };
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
    if (!block) return null;
    const quote = (blocks: Passage[]) =>
      diskSource
        ? quoteDiskPassages(theirs.doc, blocks, diskSource)
        : blocks.map((item) => passageText(item, theirs.comments)).join("\n\n");
    if (Array.isArray(block)) {
      const passage = quote(block);
      return passage?.trim() ? { passage } : null;
    }
    if (typeof block === "string" || !block.isTextblock) return null;
    const passage = quote([block]);
    if (!passage?.trim()) return null;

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

function quoteDiskPassages(
  doc: ProseMirrorNode,
  passages: Passage[],
  {
    markdown,
    content: { blocks, frontmatter, nestedSourceRange },
  }: {
    markdown: string;
    content: FileContent;
  },
) {
  if (!blocks) return null;
  const remaining = new Set(passages);
  let start = Infinity;
  let end = 0;
  doc.descendants((node, pos) => {
    if (!remaining.has(node)) return;
    const place = doc.resolve(pos);
    const path = Array.from({ length: place.depth + 1 }, (_, depth) =>
      place.index(depth),
    );
    const range =
      nestedSourceRange(path) ??
      blocks.find(
        ({ fromNode, toNode }) => fromNode <= path[0] && path[0] < toNode,
      );
    if (!range) return;
    remaining.delete(node);
    start = Math.min(start, range.start);
    end = Math.max(end, range.end);
  });
  if (remaining.size || !Number.isFinite(start)) return null;

  // Block offsets are in the body with LF line endings. Slice the original
  // so the excerpt preserves everything the writer typed.
  const bodyStart = frontmatter?.length ?? 0;
  return markdown.slice(
    markdownSourceOffset(markdown, bodyStart, start),
    markdownSourceOffset(markdown, bodyStart, end),
  );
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
        .replace(/\u2060/g, "");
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

function filterCommentIds(doc: ProseMirrorNode, keep: (id: string) => boolean) {
  return mapMarks(doc, (mark) => {
    if (mark.type.name !== "commentRef") return mark;
    const commentIds = (mark.attrs.commentIds as string[]).filter(keep);
    return commentIds.length
      ? mark.type.create({ ...mark.attrs, commentIds })
      : null;
  });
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
    doc: filterCommentIds(review.doc, (id) => !isUnsubmitted(id)),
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
  // A changed id looks like removing one comment and adding another. We
  // can't tell those apart, so leave the decision to the reviewer.
  if (
    [...base.keys()].some((id) => !ours.has(id)) &&
    [...ours.keys()].some((id) => !base.has(id))
  ) {
    throw new SamePassageError();
  }

  const merged = new Map<string, CriticComment>();
  for (const id of new Set([...theirs.keys(), ...ours.keys()])) {
    const before = base.get(id);
    const own = ours.get(id);
    const file = theirs.get(id);
    if (
      before &&
      own &&
      (own.id !== before.id ||
        own.authorType !== before.authorType ||
        own.authorId !== before.authorId ||
        own.createdAt !== before.createdAt)
    ) {
      throw new SamePassageError();
    }
    if (!before) {
      const comment = file ?? own;
      if (comment) merged.set(id, comment);
    } else if (own && file) {
      // Text that's still in its box counts as a change to the comment.
      const text = hasDraft(own, drafts) ? drafts.get(id) : own.content;
      mergeValue<string | undefined>(before.content, text, file.content);
      const getSource = (comment: CriticComment) => ({
        parentCommentId: comment.parentCommentId ?? null,
        scope: comment.scope,
      });
      merged.set(id, {
        ...file,
        ...mergeValue(getSource(before), getSource(own), getSource(file)),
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
export function reopenThread<
  T extends Pick<CriticComment, "parentCommentId" | "extraMetadata">,
>(replyId: string, comments: Map<string, T>) {
  const seen = new Set<string>();
  let id = comments.get(replyId)?.parentCommentId;
  while (id && !seen.has(id)) {
    seen.add(id);
    const comment = comments.get(id);
    if (!comment) return;
    if (isResolved(comment.extraMetadata)) {
      const extraMetadata = withResolved(comment.extraMetadata, false);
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

/**
 * Also finds out which items can't be told apart. Of two paragraphs that read
 * the same, either can be the one that was deleted, and comparing from the end
 * picks the other one.
 */
function findChanges<T extends Passage>(
  base: T[],
  side: T[],
  options: SequenceOptions<T>,
): Changes<T> & { isUnsure: boolean[] } {
  const { kept, ...changes } = compareItems(base, side, options, false);
  const fromEnd = compareItems(base, side, options, true).kept;
  return {
    ...changes,
    kept: kept.map((at) => (at === undefined ? undefined : side[at])),
    isUnsure: kept.map((at, index) => at !== fromEnd[index]),
  };
}

function compareItems<T extends Passage>(
  base: T[],
  side: T[],
  { getKey, isAlike }: SequenceOptions<T>,
  fromEnd: boolean,
): Omit<Changes<T>, "kept"> & { kept: Array<number | undefined> } {
  const kept = new Array<number | undefined>(base.length).fill(undefined);
  const added: T[][] = Array.from({ length: base.length + 1 }, () => []);
  const replacements = new Array<T[] | undefined>(base.length);

  const addHunk = (from: number, to: number, start: number, end: number) => {
    const items = side.slice(start, end);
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
      kept[from] = start;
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
      kept[candidate] = start + match;
      index = candidate + 1;
      itemIndex = match + 1;
    }
    replace(to, items.length);
  };

  let index = 0;
  let position = 0;
  let hunk: { from: number; start: number } | null = null;
  const closeHunk = () => {
    if (hunk) addHunk(hunk.from, index, hunk.start, position);
    hunk = null;
  };
  const keys = [base.map(getKey), side.map(getKey)];
  const parts = fromEnd
    ? diffArrays(keys[0].reverse(), keys[1].reverse()).reverse()
    : diffArrays(keys[0], keys[1]);
  for (const change of parts) {
    const count = change.value.length;
    if (!change.added && !change.removed) {
      closeHunk();
      for (let offset = 0; offset < count; offset += 1) {
        kept[index + offset] = position + offset;
      }
      index += count;
      position += count;
      continue;
    }
    hunk ??= { from: index, start: position };
    if (change.added) position += count;
    else index += count;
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
    const isChanged = ({ kept, added }: Changes<T>) =>
      kept[index] === undefined ||
      !isSame(kept[index], item) ||
      added[index].length > 0 ||
      added[index + 1].length > 0;
    const ownChanged =
      isChanged(own) || (ownItem !== undefined && isTouched?.(ownItem));
    if (
      (own.isUnsure[index] && isChanged(file)) ||
      (file.isUnsure[index] && ownChanged)
    ) {
      throw new SamePassageError();
    }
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
      if (!isSame(ownItem, item) || isTouched?.(ownItem)) {
        throw new SamePassageError(file.replacements[index] ?? null);
      }
    } else if (fileItem !== undefined) {
      if (!isSame(fileItem, item)) throw new SamePassageError(fileItem);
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

/**
 * What has to go from `from` and what has to come in to get `to`. Which of two
 * same words went doesn't matter, as the text is the same either way.
 */
function listChanges(from: string[], to: string[]) {
  const changes: string[] = [];
  for (const { added, removed, value } of diffArrays(from, to)) {
    if (added || removed) {
      changes.push(...value.map((text) => (added ? "+" : "-") + text));
    }
  }
  return changes.sort().join("\0");
}

/**
 * Whether the merge differs from the file by what the reviewer changed, and
 * from the reviewer's version by what the file changed. It doesn't rely on how
 * the merge was made, so it also notices a change that the merge overlooked.
 */
function hasBothChanges(
  base: string,
  ours: string,
  theirs: string,
  merged: string,
) {
  // By word, an edit can look different next to another one on its line. By
  // line, there can't be two edits on one.
  return [/[^\n]*\n|[^\n]+$/g, /\n|[^\S\n]+|[\p{L}\p{N}]+|./gu].some((unit) => {
    const split = (text: string) => text.match(unit) ?? [];
    const [before, own, file, result] = [base, ours, theirs, merged].map(split);
    return (
      listChanges(file, result) === listChanges(before, own) &&
      listChanges(own, result) === listChanges(before, file)
    );
  });
}

const feedbackMetadata = String.raw`(?:${attributeMetadataBlock.source}|\{@[\s\S]+?@\}|\{#[A-Za-z][\w-]*\})`;
const placedComment = new RegExp(
  String.raw`\{>>[\s\S]*?<<\}(${feedbackMetadata})?`,
  "g",
);
const placedSuggestion = new RegExp(
  String.raw`(\+\+|--|~~)\}(${feedbackMetadata})`,
  "g",
);

/**
 * A file's text, and apart from that what its comments and suggestions say. The
 * same comment can be in the text of one version and in the YAML of another.
 */
function readFeedback(
  markdown: string,
  { doc, comments, frontmatter, endmatter }: FileContent,
  rename = (id: string) => id,
) {
  const items = new Map<string, FeedbackItem>();
  const ids = new Set(comments.keys());
  const add = (
    { id, ...item }: Omit<CriticComment, "createdAt"> & { createdAt: string },
    kind: string,
  ) => {
    ids.add(id);
    const { with: partner, ...details } = item.extraMetadata ?? {};
    if (partner) details.with = rename(partner);
    items.set(rename(id), {
      kind,
      content: item.content,
      author: [item.authorType, item.authorId ?? null],
      // One without a time gets the time it's read.
      createdAt: markdown.includes(item.createdAt) ? item.createdAt : null,
      parentCommentId: item.parentCommentId && rename(item.parentCommentId),
      scope: item.scope ?? null,
      extraMetadata: Object.keys(details).length > 0 ? details : null,
    });
  };
  for (const comment of comments.values()) {
    // Not written yet, so it isn't saved either.
    if (comment.content.trim()) add(comment, "comment");
    else ids.add(comment.id);
  }
  for (const { changeId: id, kind, ...change } of collectCriticChangesFromDoc(
    doc,
  ).values()) {
    add({ id, content: "", ...change }, kind);
  }

  const getKnownId = (metadata?: string) => {
    const match = metadata?.match(/^\{#([\w-]+)|\bid(?:="|:\s*)([\w-]+)/);
    const id = match?.[1] ?? match?.[2];
    return id !== undefined && ids.has(id) ? id : null;
  };
  const isKnown = (metadata?: string) => getKnownId(metadata) !== null;
  // Only one of two comments with the same id is in `comments`.
  const placedIds = new Set<string>();
  const isFirst = (metadata?: string) => {
    const id = getKnownId(metadata);
    if (!id || placedIds.has(id)) return false;
    placedIds.add(id);
    return true;
  };
  const { body } = splitYamlDocumentMetadata(markdown);
  let text = body
    .replaceAll("\r\n", "\n")
    .replace(placedComment, (raw, metadata) => (isFirst(metadata) ? "\0" : raw))
    .replace(/==\}((?:\{#[\w-]+\})+)/g, (raw, references) =>
      isKnown(references) ? "==}\0" : raw,
    )
    .replace(placedSuggestion, (raw, marker, metadata) =>
      isKnown(metadata) ? `${marker}}` : raw,
    );
  for (let previous = ""; previous !== text; ) {
    previous = text;
    text = text.replace(
      /\{==((?:(?!\{==|==\})[\s\S])*)==\}(?=\0)/g,
      (_raw, highlighted) => highlighted,
    );
  }

  // What else is in the YAML, such as details that aren't text.
  const other: string[] = [];
  const { data = {} } = parseReviewEndmatter(endmatter);
  for (const [name, value] of Object.entries(data)) {
    const isFeedback = name === "comments" || name === "suggestions";
    if (!isFeedback || !value || typeof value !== "object") {
      other.push(`${name}: ${JSON.stringify(value)}\n`);
      continue;
    }
    for (const [id, entry] of Object.entries(value)) {
      if (!ids.has(id) || !entry || typeof entry !== "object") {
        other.push(`${rename(id)}: ${JSON.stringify(entry)}\n`);
        continue;
      }
      for (const [key, detail] of Object.entries(entry)) {
        if (typeof detail === "string" || key === "occurrence") continue;
        other.push(`${rename(id)}.${key}: ${JSON.stringify(detail)}\n`);
      }
    }
  }
  return {
    items,
    text: [frontmatter ?? "", text.replaceAll("\0", ""), ...other].join(""),
  };
}

type FileContent = ReturnType<typeof criticMarkdownToEditorState>;

interface FeedbackItem
  extends Omit<
    CriticComment,
    "id" | "createdAt" | "authorType" | "authorId" | "scope"
  > {
  kind: string;
  author: unknown[];
  createdAt: string | null;
  scope: string | null;
}

/** Each side's changes to what the comments and suggestions say. */
function mergeFeedback(
  base: ReadonlyMap<string, FeedbackItem>,
  ours: ReadonlyMap<string, FeedbackItem>,
  theirs: ReadonlyMap<string, FeedbackItem>,
) {
  const merged = new Map<string, FeedbackItem>();
  for (const id of new Set([
    ...base.keys(),
    ...ours.keys(),
    ...theirs.keys(),
  ])) {
    const [before, own, file] = [base, ours, theirs].map((side) =>
      side.get(id),
    );
    if (before && own && file) {
      const item = Object.fromEntries(
        (Object.keys(file) as Array<keyof FeedbackItem>).map((key) => [
          key,
          mergeExactly(before[key], own[key], file[key]),
        ]),
      ) as unknown as FeedbackItem;
      merged.set(id, item);
    } else {
      const item = mergeExactly(before, own, file);
      if (item) merged.set(id, item);
    }
  }
  return merged;
}

const toExact = (value: unknown) =>
  JSON.stringify(value, (_key, item) =>
    item && typeof item === "object" && !Array.isArray(item)
      ? Object.fromEntries(Object.entries(item).sort())
      : item,
  );

/** Like `mergeValue`, but the time that something was written counts as well. */
function mergeExactly<T>(base: T, ours: T, theirs: T): T {
  const [before, own, file] = [base, ours, theirs].map(toExact);
  if (own === before || own === file) return theirs;
  if (file === before) return ours;
  throw new SamePassageError();
}

/**
 * The last check on a merge, just before it's used: whether the Markdown that
 * would be saved has everything that the reviewer and the agent each changed.
 * If not, the reviewer is asked. That costs a click, and a lost edit is worse.
 */
export function keepsBothSides(
  {
    base,
    ours,
    theirs,
    merged,
  }: { base: string; ours: string; theirs: string; merged: string },
  renamed: ReadonlyMap<string, string> = new Map(),
  /** Reading a long file takes a while, so pass on what's been read. */
  read: (markdown: string) => FileContent = criticMarkdownToEditorState,
): boolean {
  const before = readFeedback(base, read(base));
  const own = readFeedback(ours, read(ours), (id) => renamed.get(id) ?? id);
  const file = readFeedback(theirs, read(theirs));
  const result = readFeedback(merged, read(merged));
  if (!hasBothChanges(before.text, own.text, file.text, result.text)) {
    return false;
  }

  let expected: Map<string, FeedbackItem>;
  try {
    expected = mergeFeedback(before.items, own.items, file.items);
  } catch (error) {
    if (error instanceof SamePassageError) return false;
    throw error;
  }
  for (const id of own.items.keys()) {
    if (!before.items.has(id)) reopenThread(id, expected);
  }
  return (
    expected.size === result.items.size &&
    [...expected].every(([id, item]) => {
      const saved = result.items.get(id);
      // Saving gives a time to a comment that had none.
      const hadNoTime = before.items.get(id)?.createdAt === null;
      const createdAt =
        item.createdAt === null || hadNoTime
          ? saved?.createdAt
          : item.createdAt;
      return toExact(saved) === toExact({ ...item, createdAt });
    })
  );
}

/** Code view has no live rich editor. Preview the saved feedback against the
 * incoming source, with the same final Markdown check as the rich editor. */
export function previewSavedFeedback(
  base: string,
  ours: string,
  theirs: string,
) {
  const schema = getSchema(createEditorExtensions(""));
  const read = (markdown: string) => {
    const content = criticMarkdownToEditorState(markdown);
    return {
      content,
      doc: schema.nodeFromJSON(content.doc),
      comments: content.comments,
    };
  };
  const file = read(theirs);
  const before = read(base);
  const own = read(ours);
  const review = mergeReview(before, own, file, {
    reservedIds: findCommentsInCode(theirs).flatMap(({ ids }) => ids),
    diskSource: { markdown: theirs, content: file.content },
  });
  if (!review || "passage" in review) return review;
  return serializeMergedReview(
    { base, ours, theirs },
    review,
    (text) => {
      if (text === base) return before.content;
      if (text === ours) return own.content;
      if (text === theirs) return file.content;
      return criticMarkdownToEditorState(text);
    },
    { restoring: true },
  );
}

export function serializeMergedReview(
  { base, ours, theirs }: { base: string; ours: string; theirs: string },
  review: MergedReview,
  read: (markdown: string) => FileContent,
  { restoring = false } = {},
): string | null {
  let merged: string;
  const own = restoring ? indexSavedFeedback(read(ours)) : undefined;
  const before =
    own && compareSavedFeedback(own, indexSavedFeedback(read(base)));
  const anonymous =
    own && before
      ? [...own.groups.keys()].filter(
          (key) => key.startsWith("anonymous:") && before.missing(key).length,
        )
      : [];
  if (own && anonymous.length > 0) {
    // A rewritten editor block would give hand-written feedback an ID. Reuse
    // its source passage when the prose on disk leaves that passage intact.
    try {
      merged = mergeSequences(
        toCopiedPassages(base),
        toCopiedPassages(ours),
        toCopiedPassages(theirs),
        { getKey: (text) => text, isAlike: shareWords, merge: mergeExactly },
      ).join("");
    } catch (error) {
      if (error instanceof SamePassageError) return null;
      throw error;
    }
    const kept = compareSavedFeedback(own, indexSavedFeedback(read(merged)));
    if (anonymous.some((key) => kept.missing(key).length)) return null;
  } else {
    merged = createSourcePreservingSerializer(theirs, read(theirs))(
      review.doc.toJSON(),
      review.comments,
    );
  }
  return keepsBothSides({ base, ours, theirs, merged }, review.renamed, read)
    ? merged
    : null;
}

/** Passages, but with a code block in one piece even if it has blank lines. */
function toCopiedPassages(markdown: string) {
  const passages: string[] = [];
  let fence = "";
  for (const passage of toPassages(markdown)) {
    if (fence) passages.push(passages.pop() + passage);
    else passages.push(passage);
    for (const [, marker, info] of passage.matchAll(
      /^(?:[\s>]|[-*+] |\d+[.)] )*(`{3,}|~{3,})(.*)$/gm,
    )) {
      if (!fence) fence = marker;
      else if (marker.startsWith(fence) && !info.trim()) fence = "";
    }
  }
  return passages;
}

/** Code edits still require a decision. Only use the passage match to
 * explain the conflict, since merging could lose source-only changes. */
export function getMarkdownConflict(
  base: string,
  ours: string,
  theirs: string,
): PassageConflict | null {
  const passages = (text: string) =>
    toCopiedPassages(text).map((passage) => passage.trimEnd());
  try {
    mergeSequences(passages(base), passages(ours), passages(theirs), {
      getKey: (text) => text,
      isAlike: shareWords,
      merge: mergeValue,
    });
    return null;
  } catch (error) {
    if (!(error instanceof SamePassageError)) throw error;
    if (error.file === null) return { passage: null };
    const passage = Array.isArray(error.file)
      ? error.file.join("\n\n")
      : error.file;
    return typeof passage === "string" && passage.trim() ? { passage } : null;
  }
}

interface MarkdownChange {
  /** Both positions refer to the starting file. */
  offset: number;
  line: number;
  before: string;
  after: string;
}

/** Keep separators as tokens so adding a paragraph at EOF doesn't replace the
 * preceding one. Nothing is normalized, including the final line ending. */
function copyTokens(markdown: string) {
  return toCopiedPassages(markdown).flatMap((passage) => {
    const body = passage.replace(/(?:\r?\n)+$/, "");
    const breaks = passage.slice(body.length).match(/\r?\n/g) ?? [];
    return body ? [body, ...breaks] : breaks;
  });
}

export function getMarkdownChanges(
  base: string,
  ours: string,
): MarkdownChange[] {
  const runs: MarkdownChange[][] = [];
  let run: MarkdownChange[] | undefined;
  let offset = 0;
  let line = 1;
  let open: MarkdownChange | undefined;
  for (const part of diffArrays(copyTokens(base), copyTokens(ours))) {
    const text = part.value.join("");
    if (part.added || part.removed) {
      if (!open) {
        open = { offset, line, before: "", after: "" };
        if (!run) {
          run = [];
          runs.push(run);
        }
        run.push(open);
      }
      if (part.removed) open.before += text;
      else open.after += text;
    } else {
      open = undefined;
      if (text.trim()) run = undefined;
    }
    if (!part.added) {
      offset += text.length;
      line += text.split("\n").length - 1;
    }
  }
  // A matching blank line doesn't tell us which paragraph was replaced
  // when its neighbor was inserted or deleted. Quote that whole run.
  return runs.flatMap((run) => {
    if (run.length === 1 || run.every(({ before, after }) => before && after))
      return run;
    const first = run[0];
    for (const change of run.slice(1)) {
      const gap = base.slice(first.offset + first.before.length, change.offset);
      first.before += gap + change.before;
      first.after += gap + change.after;
    }
    // Keep the shared paragraph break outside the quoted replacement.
    while (first.before.endsWith("\n")) {
      const ending = first.before.endsWith("\r\n") ? "\r\n" : "\n";
      if (!first.after.endsWith(ending)) break;
      first.before = first.before.slice(0, -ending.length);
      first.after = first.after.slice(0, -ending.length);
    }
    return [first];
  });
}

/** Plain comment text is useful on its own. Only take that shortcut when
 * adding the comments to the original accounts for the entire pending save. */
function commentsOnly(base: string, ours: string): string | null {
  if (!ours.includes("{>>") && !ours.includes("comments:")) return null;
  const before = criticMarkdownToEditorState(base);
  const after = criticMarkdownToEditorState(ours);
  const texts: string[] = [];
  for (const [id, comment] of after.comments) {
    if (comment.content !== before.comments.get(id)?.content)
      texts.push(comment.content);
  }
  if (!texts.length) return null;
  for (const [id, comment] of before.comments) {
    const next = after.comments.get(id);
    if (!next || !isSame(comment, { ...next, content: comment.content }))
      return null;
  }

  const schema = getSchema(createEditorExtensions(""));
  const withoutAdded = filterCommentIds(schema.nodeFromJSON(after.doc), (id) =>
    before.comments.has(id),
  );
  if (!withoutAdded.eq(schema.nodeFromJSON(before.doc))) return null;
  // Check the source in both directions. A serializer may normalize a list
  // marker while adding a comment to that same item.
  const add = createSourcePreservingSerializer(base, before);
  const undo = createSourcePreservingSerializer(ours, after);
  if (
    add(after.doc, after.comments) !== ours ||
    undo(before.doc, before.comments) !== base
  )
    return null;
  return texts.join("\n\n");
}

/** Quote a neighbor so an addition can still be placed if lines moved on disk. */
function additionLocation(lines: string[], line: number, atLineStart: boolean) {
  let index = line - 1;
  if (atLineStart) {
    while (index < lines.length && !lines[index].trim()) index++;
  }
  const before = atLineStart && index < lines.length;
  if (!before) {
    // A final newline starts an empty line in the split, not another passage.
    index = line - 1;
    while (index >= 0 && !lines[index].trim()) index--;
    if (index < 0)
      return line === 1 ? "at the start of the file" : "at the end of the file";
  }
  const text = lines[index].trim();
  const quote = text.length > 140 ? `${text.slice(0, 140)}…` : text;
  return `${before ? "before" : "after"} “${quote}” (original line ${index + 1})`;
}

function formatChange(
  { line, offset, before, after }: MarkdownChange,
  base: string,
  lines: string[],
) {
  // A final paragraph can take its preceding blank line with it. Label
  // the line with the words, and quote differences made of whitespace.
  const leading = before.match(/^(?:\r?\n)+/)?.[0] ?? "";
  const start = before.trim() ? line + leading.split("\n").length - 1 : line;
  const whitespace = before.trim() === after.trim();
  const show = (text: string) =>
    whitespace || !text.trim() ? JSON.stringify(text) : text;
  if (!after) return `Deleted (original line ${start})\n${show(before)}`;
  if (!before) {
    const at = additionLocation(
      lines,
      line,
      offset === 0 || base[offset - 1] === "\n",
    );
    return `Added ${at}\n${show(after)}`;
  }
  return `Before (original line ${start})\n${show(before)}\n\nAfter\n${show(after)}`;
}

export function getOwnMarkdown(base: string, ours: string): string {
  if (base === ours) return "";
  try {
    const comments = commentsOnly(base, ours);
    if (comments) return comments;
  } catch {
    // A partial edit in code view needn't parse to be copied.
  }
  let copy = "";
  const lines = base.split("\n");
  for (const change of getMarkdownChanges(base, ours)) {
    if (copy && !copy.endsWith("\n\n"))
      copy += copy.endsWith("\n") ? "\n" : "\n\n";
    copy += formatChange(change, base, lines);
  }
  return copy;
}
