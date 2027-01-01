import type { JSONContent } from "@tiptap/core";
import {
  type CriticChangeAttrs,
  criticMarkdownToEditorState,
} from "./critic-markup";
import { markdownSourceOffset } from "./markdown-source";
import { createSourcePreservingSerializer } from "./source-preserving-markdown";
import type { Page } from "./storage";

type EditorState = ReturnType<typeof criticMarkdownToEditorState>;
type FeedbackPart =
  | string
  | [CriticChangeAttrs["kind"], string, JSONContent["marks"]];
type FeedbackAnchor = { offset: number; parts: FeedbackPart[] };
type Occurrence = { id: string; passages: number[] };
type Passage = { key: string; root: number; section: string };

/** Track ID-less feedback by what it says and where it sits in its passage.
 * The generated editor ID is only for addressing marks in this particular parse. */
export function indexSavedFeedback(state: EditorState) {
  const { doc, comments, writtenIds } = state;
  const anchors = new Map<
    string,
    { passage: number; anchor: FeedbackAnchor }[]
  >();
  const passages: Passage[] = [];
  const headings: { level: number; key: string }[] = [];
  let section = JSON.stringify(headings);
  const visit = (node: JSONContent, root: number, topLevel = false) => {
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
    const key = JSON.stringify([node.type, original]);
    if (topLevel && node.type === "heading") {
      const level = node.attrs?.level ?? 1;
      while (headings.length && headings[headings.length - 1].level >= level)
        headings.pop();
      headings.push({ level, key });
      section = JSON.stringify(headings);
    }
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
      if (part.child.content) visit(part.child, root);
    }
    if (!original && !byId.size) return;
    const index = passages.length;
    passages.push({ key, root, section });
    for (const [id, anchor] of byId) {
      const places = anchors.get(id) ?? [];
      places.push({ passage: index, anchor });
      anchors.set(id, places);
    }
  };
  doc.content?.forEach((node, root) => {
    visit(node, root, true);
  });

  const groups = new Map<string, Occurrence[]>();
  for (const id of new Set([...anchors.keys(), ...comments.keys()])) {
    if (writtenIds.has(id)) {
      groups.set(id, [{ id, passages: [] }]);
      continue;
    }
    const places = anchors.get(id) ?? [];
    const signature = JSON.stringify([
      comments.get(id)?.content,
      places.map(({ passage, anchor }) => [passages[passage].key, anchor]),
    ]);
    // Written IDs cannot contain a colon.
    const key = `anonymous:${signature}`;
    const occurrences = groups.get(key) ?? [];
    occurrences.push({ id, passages: places.map(({ passage }) => passage) });
    groups.set(key, occurrences);
  }
  return { groups, passages };
}

type FeedbackIndex = ReturnType<typeof indexSavedFeedback>;

function positions(keys: string[]) {
  const result = new Map<string, number[]>();
  for (const [index, key] of keys.entries()) {
    const items = result.get(key) ?? [];
    items.push(index);
    result.set(key, items);
  }
  return result;
}

/** Match unique passages inside their heading hierarchy first. Use unchanged
 * neighbors to distinguish repeats within a section or around edited headings. */
function matchPassages(from: FeedbackIndex, to: FeedbackIndex) {
  const before = from.passages.map(({ key }) => key);
  const after = to.passages.map(({ key }) => key);
  const matches = new Map<number, { index: number; certain: boolean }>();
  const origins = new Map<number, number>();
  const beforeSections = new Set(from.passages.map(({ section }) => section));
  const afterSections = new Set(to.passages.map(({ section }) => section));
  const sameSection = (left: number, right: number) => {
    const oldSection = from.passages[left].section;
    const newSection = to.passages[right].section;
    return (
      oldSection === newSection ||
      !afterSections.has(oldSection) ||
      !beforeSections.has(newSection)
    );
  };
  const matchUnique = (left: string[], right: string[]) => {
    const candidates = positions(right);
    for (const [key, [original, duplicate]] of positions(left)) {
      const targets = candidates.get(key);
      if (duplicate !== undefined || targets?.length !== 1) continue;
      const [target] = targets;
      if (matches.has(original) || origins.has(target)) continue;
      if (!sameSection(original, target)) continue;
      matches.set(original, { index: target, certain: true });
      origins.set(target, original);
    }
  };
  const scopedKeys = ({ passages }: FeedbackIndex) =>
    passages.map(({ key, section }) => JSON.stringify([section, key]));
  matchUnique(scopedKeys(from), scopedKeys(to));
  matchUnique(before, after);

  const gaps = (size: number, landmarks: Map<number, number>) => {
    let following: number | undefined;
    const next: (number | undefined)[] = [];
    for (let index = size - 1; index >= 0; index--) {
      next[index] = following;
      if (landmarks.has(index)) following = landmarks.get(index);
    }
    let preceding: number | undefined;
    const result = new Map<string, number[]>();
    for (let index = 0; index < size; index++) {
      if (landmarks.has(index)) {
        preceding = landmarks.get(index);
        continue;
      }
      const key = JSON.stringify([preceding, next[index]]);
      const items = result.get(key) ?? [];
      items.push(index);
      result.set(key, items);
    }
    return result;
  };
  const beforeLandmarks = new Map([...origins.values()].map((i) => [i, i]));
  const incomingGaps = gaps(after.length, origins);
  for (const [gap, originals] of gaps(before.length, beforeLandmarks)) {
    const targets = incomingGaps.get(gap);
    if (!targets) continue;
    const candidates = positions(targets.map((index) => after[index]));
    for (const [key, offsets] of positions(originals.map((i) => before[i]))) {
      const targetOffsets = candidates.get(key);
      if (targetOffsets?.length !== offsets.length) continue;
      for (const [i, offset] of offsets.entries()) {
        const original = originals[offset];
        const target = targets[targetOffsets[i]];
        if (sameSection(original, target)) {
          matches.set(original, {
            index: target,
            certain: offsets.length === 1,
          });
          origins.set(target, original);
        }
      }
    }
    // A neighboring duplicate may have been rewritten in place. An unchanged
    // marker in the same slot can still match, but this cannot prove a move.
    if (originals.length !== targets.length) continue;
    for (const [offset, original] of originals.entries()) {
      const target = targets[offset];
      if (
        !matches.has(original) &&
        !origins.has(target) &&
        before[original] === after[target] &&
        sameSection(original, target)
      ) {
        matches.set(original, { index: target, certain: false });
      }
    }
  }
  return matches;
}

/** Finds feedback whose signature and location both survived the edit. */
export function compareSavedFeedback(from: FeedbackIndex, to: FeedbackIndex) {
  const matches = matchPassages(from, to);
  const matchesOccurrence = (before: Occurrence, after: Occurrence) =>
    before.passages.every(
      (passage, index) => matches.get(passage)?.index === after.passages[index],
    );
  return {
    missing: (key: string) => {
      const remaining = [...(to.groups.get(key) ?? [])];
      return (from.groups.get(key) ?? []).filter((before) => {
        const match = remaining.findIndex((after) =>
          matchesOccurrence(before, after),
        );
        if (match < 0) return true;
        remaining.splice(match, 1);
        return false;
      });
    },
    certain: ({ passages }: Occurrence) =>
      passages.every((passage) => matches.get(passage)?.certain),
  };
}

type MoveSource = { index: FeedbackIndex; occurrence: Occurrence };

/** Protect feedback this page saved, including a changed placement. */
export class SavedReview {
  private protectedKeys = new Set<string>();
  private moveSources = new Map<string, MoveSource>();
  private saved?: FeedbackIndex;

  record(previous: string, content: string) {
    if (content === previous) return;
    const before = indexSavedFeedback(criticMarkdownToEditorState(previous));
    const after = indexSavedFeedback(criticMarkdownToEditorState(content));
    const additions = compareSavedFeedback(after, before);
    const removals = compareSavedFeedback(before, after);
    for (const [key, occurrences] of after.groups) {
      if (!additions.missing(key).length) continue;
      this.protectedKeys.add(key);
      const [source] = removals.missing(key);
      if (
        source &&
        before.groups.get(key)?.length === 1 &&
        occurrences.length === 1
      )
        this.moveSources.set(key, { index: before, occurrence: source });
      else this.moveSources.delete(key);
    }
    this.retain(after);
  }

  /** Called after accepting a file, never while previewing a possible removal. */
  accept(content: string) {
    if (this.protectedKeys.size)
      this.retain(indexSavedFeedback(criticMarkdownToEditorState(content)));
  }

  private retain(feedback: FeedbackIndex) {
    for (const key of this.protectedKeys) {
      if (feedback.groups.has(key)) continue;
      this.protectedKeys.delete(key);
      this.moveSources.delete(key);
    }
    this.saved = this.protectedKeys.size ? feedback : undefined;
  }

  previewBase(current: Page, incoming: Page) {
    const saved = this.saved;
    if (!saved) return;
    const nextState = criticMarkdownToEditorState(incoming.content);
    const next = indexSavedFeedback(nextState);
    const comparison = compareSavedFeedback(saved, next);
    const missing = [...this.protectedKeys].filter(
      (key) => comparison.missing(key).length > 0,
    );
    if (!missing.length) return;

    // A checked write can remove feedback the writer saw. During a pending
    // choice, the disk version may itself already be missing that feedback.
    const state = criticMarkdownToEditorState(current.content);
    const present = indexSavedFeedback(state);
    const onDisk = compareSavedFeedback(saved, present);
    if (
      incoming.baseVersion &&
      incoming.baseVersion === current.version &&
      missing.every((key) => !onDisk.missing(key).length)
    )
      return;

    const remove = new Set<string>();
    const moved: Occurrence[] = [];
    for (const key of missing) {
      const occurrences = saved.groups.get(key) ?? [];
      // When identical markers cannot be separated, keep the draft available.
      if (occurrences.length !== 1) return null;
      const [expected] = occurrences;
      const existing = present.groups.get(key) ?? [];
      if (existing.length > 1) return null;
      if (existing.length && !onDisk.missing(key).length)
        remove.add(existing[0].id);
      const alternatives = next.groups.get(key) ?? [];
      const source = this.moveSources.get(key);
      // A same-looking marker elsewhere might be new. Only replay a known move.
      if (!source) {
        if (alternatives.length) return null;
        continue;
      }
      const origin = compareSavedFeedback(source.index, next);
      if (!origin.certain(source.occurrence) || !comparison.certain(expected))
        return null;
      if (!alternatives.length) continue;
      if (alternatives.length !== 1 || origin.missing(key).length) return null;
      moved.push(alternatives[0]);
    }

    // Start from today's prose, so Restore only replays changes to feedback.
    const base = removeFeedback(current.content, state, remove);
    const restoredBase = moved.length
      ? restoreMoveSources(base, incoming.content, nextState, next, moved)
      : base;
    if (restoredBase === null) return null;
    return {
      base: restoredBase,
      kind:
        moved.length === missing.length ? "moved-feedback" : "missing-feedback",
    } as const;
  }
}

function removeFeedback(source: string, state: EditorState, ids: Set<string>) {
  if (!ids.size) return source;
  const comments = new Map(state.comments);
  for (const id of ids) comments.delete(id);
  return createSourcePreservingSerializer(source, state)(
    withoutFeedback(state.doc, ids),
    comments,
  );
}

function sourceRange(source: string, state: EditorState, { root }: Passage) {
  const offset = state.frontmatter?.length ?? 0;
  const block = state.blocks?.find(
    ({ fromNode, toNode }) => fromNode === root && toNode === root + 1,
  );
  if (block)
    return {
      start: markdownSourceOffset(source, offset, block.start),
      end: markdownSourceOffset(source, offset, block.end),
    };
}

/** Put a stale marker back into the merge base so Restore moves it instead
 * of leaving a second copy. Copy source only when the surrounding block agrees. */
function restoreMoveSources(
  base: string,
  incoming: string,
  state: EditorState,
  from: FeedbackIndex,
  moved: Occurrence[],
) {
  const baseState = criticMarkdownToEditorState(base);
  const to = indexSavedFeedback(baseState);
  const matches = matchPassages(from, to);
  const stripped = removeFeedback(
    incoming,
    state,
    new Set(moved.map(({ id }) => id)),
  );
  const strippedState = criticMarkdownToEditorState(stripped);
  const plainIndex = indexSavedFeedback(strippedState);
  const plainMatches = matchPassages(from, plainIndex);
  const replacements = new Map<number, { end: number; text: string }>();
  for (const { passages } of moved) {
    if (passages.length !== 1) return null;
    const [index] = passages;
    const match = matches.get(index);
    const plainMatch = plainMatches.get(index);
    if (!match?.certain || !plainMatch?.certain) return null;
    const original = sourceRange(incoming, state, from.passages[index]);
    const plain = sourceRange(
      stripped,
      strippedState,
      plainIndex.passages[plainMatch.index],
    );
    const target = sourceRange(base, baseState, to.passages[match.index]);
    if (!original || !plain || !target) return null;
    const text = incoming.slice(original.start, original.end);
    const existing = base.slice(target.start, target.end);
    if (text === existing) continue;
    if (existing !== stripped.slice(plain.start, plain.end)) return null;
    replacements.set(target.start, { end: target.end, text });
  }
  for (const [start, { end, text }] of [...replacements].sort(
    ([a], [b]) => b - a,
  ))
    base = base.slice(0, start) + text + base.slice(end);
  return base;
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
