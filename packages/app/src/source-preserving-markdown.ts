import type { JSONContent } from "@tiptap/core";
import { diffArrays } from "diff";
import {
  attributeMetadataBlock,
  type CriticComment,
  criticCommentText,
  type criticMarkdownToEditorState,
  editorStateToCriticBody,
  editorStateToCriticMarkdown,
  foldCommentLines,
  serializeReviewEndmatter,
} from "./critic-markup";
import { findLinkDefinitions, textElementTag } from "./markdown";

type EditorState = ReturnType<typeof criticMarkdownToEditorState>;

/** Replaces the lines `start` up to `end` with `lines`. */
interface Hunk {
  start: number;
  end: number;
  lines: string[];
}

/** Lines with the same key are the same line, even if written differently. */
function diffLines(
  from: string[],
  to: string[],
  toKeys = (lines: string[]) => lines,
): Hunk[] {
  const hunks: Hunk[] = [];
  let position = 0;
  let toPosition = 0;
  let open: Hunk | null = null;

  for (const change of diffArrays(toKeys(from), toKeys(to))) {
    const count = change.value.length;
    if (!change.added && !change.removed) {
      for (let index = 0; index < count; index += 1) {
        const start = position + index;
        const line = to[toPosition + index] ?? "";
        if (from[start] !== line) {
          hunks.push({ start, end: start + 1, lines: [line] });
        }
      }
      position += count;
      toPosition += count;
      open = null;
      continue;
    }
    if (!open) {
      open = { start: position, end: position, lines: [] };
      hunks.push(open);
    }
    if (change.added) {
      open.lines.push(...to.slice(toPosition, toPosition + count));
      toPosition += count;
    } else {
      position += count;
      open.end = position;
    }
  }

  return hunks;
}

/**
 * Identifies each line by its words, without the tags, escapes, bullets and
 * padding that differ between the author's version and the editor's. A blank
 * line goes with the text above it, or any two blank lines would match.
 */
function keysByWords(lines: string[]): string[] {
  let above = "";
  return lines.map((line) => {
    if (isBlank(line)) return `\n${above}`;
    const words = line
      .replace(/(?<!\\)<[^<>]*>|&#?\w+;/g, "")
      .replace(/[^\p{L}\p{N}]+/gu, "");
    // The end of the text is the same however the author wrapped it.
    above = words.slice(-8);
    // A line of only tags has no words to tell it apart from other such lines.
    return words || (/^\s*<.*>\s*$/.test(line) ? line.trim() : "-");
  });
}

const isBlank = (line: string | undefined) => !line?.trim();

/**
 * Applies the reader's edits and the author's formatting to the lines they
 * both started from. Where the two meet, the edit wins.
 */
function mergeLines(
  base: string[],
  formatting: Hunk[],
  edits: Hunk[],
): string[] {
  const hunks = [...edits];
  for (const hunk of formatting) {
    if (edits.some((edit) => overlaps(hunk, edit))) continue;
    // Between words, a blank line or indentation before a text goes before
    // anything the edit puts there, and indentation goes with a deleted line.
    const startsLine = (base[hunk.start - 1] ?? "\n") === "\n";
    const space = hunk.start === hunk.end ? hunk.lines.join("") : "";
    const edit = edits.find((candidate) => candidate.start === hunk.start);
    if (startsLine && /^\s+$/.test(space)) {
      const isDeleted =
        edit?.lines.length === 0 &&
        !space.includes("\n") &&
        (base[edit.end - 1] === "\n" || base[edit.end] === "\n");
      if (isDeleted) continue;
      if (edit?.lines.length || !space.includes("\n")) {
        hunks.unshift(hunk);
        continue;
      }
    }
    hunks.push(hunk);
  }
  hunks.sort((a, b) => a.start - b.start || a.end - b.end);

  const merged: string[] = [];
  let position = 0;
  for (const hunk of hunks) {
    merged.push(...base.slice(position, hunk.start), ...hunk.lines);
    position = hunk.end;
  }
  return [...merged, ...base.slice(position)];
}

const overlaps = (a: Hunk, b: Hunk) => a.start < b.end && a.end > b.start;

// Match comment text and attributes as separate units so a reply's internal
// spaces can't match document spaces, and editing its text leaves metadata alone.
// A tag such as `</div>` is one unit too, so it is kept or removed as a whole.
const wordPattern = new RegExp(
  String.raw`${criticCommentText.source}|${attributeMetadataBlock.source}|${textElementTag}|\n|[^\S\n]+|[\p{L}\p{N}]+|.`,
  "giu",
);

const toWords = (lines: string[]) =>
  lines
    .map((line) => `${line}\n`)
    .join("")
    .match(wordPattern) ?? [];

const isTextElementTag = (word: string) =>
  new RegExp(`^${textElementTag}$`, "i").test(word);

/**
 * Of two like paragraphs, a diff can take out `B</p><p>` for `<p>B</p>`. Starts
 * such a deletion at the tag, so that nothing is put between a tag and its text.
 */
function startAtTag(words: string[], edit: Hunk): Hunk {
  const last = words[edit.end - 1] ?? "";
  const canMove =
    edit.lines.length === 0 &&
    words[edit.start - 1] === last &&
    isTextElementTag(last) &&
    !last.startsWith("</");
  return canMove
    ? { start: edit.start - 1, end: edit.end - 1, lines: [] }
    : edit;
}

/**
 * Formatting that a deletion covers goes with it, except the tags of elements
 * around the deleted text. Without the `</div>` after the last text in a
 * `<div>`, the rest of the file would end up in it.
 */
function keepSurroundingTags(
  words: string[],
  formatting: Hunk[],
  edits: Hunk[],
): Hunk[] {
  return formatting.map((hunk) => {
    const edit = edits.find((candidate) => overlaps(hunk, candidate));
    if (!edit) return hunk;
    const own = words.slice(hunk.start, hunk.end);
    const tags: string[] = [];
    for (const word of hunk.lines.filter(isTextElementTag)) {
      const index = own.indexOf(word);
      if (index >= 0) {
        own.splice(index, 1);
      } else if (word.startsWith("</") && /^<[^/]/.test(tags.at(-1) ?? "")) {
        // Opened and closed around deleted text only.
        tags.pop();
      } else {
        tags.push(word);
      }
    }
    return tags.length > 0
      ? { start: edit.end, end: edit.end, lines: tags }
      : hunk;
  });
}

/**
 * Where the reader edited a line the author had formatted, applies the edit to
 * the author's line word by word, so `&lt;` or `\*` elsewhere on it survives.
 */
function editWithinLines(
  base: string[],
  formatting: Hunk[],
  edits: Hunk[],
): Hunk[] {
  const result: Hunk[] = [];

  for (const edit of edits) {
    const previous = result.at(-1);
    if (previous && overlaps(previous, edit)) continue;

    const region: Hunk = { ...edit, lines: [] };
    const within = (hunks: Hunk[]) =>
      hunks.filter((hunk) => overlaps(hunk, region));
    for (let size = -1; size !== region.end - region.start; ) {
      size = region.end - region.start;
      for (const hunk of [...within(formatting), ...within(edits)]) {
        region.start = Math.min(region.start, hunk.start);
        region.end = Math.max(region.end, hunk.end);
      }
    }
    if (within(formatting).length === 0) {
      result.push(edit);
      continue;
    }

    const wordsWith = (hunks: Hunk[]) => {
      const lines: string[] = [];
      let position = region.start;
      for (const hunk of within(hunks)) {
        lines.push(...base.slice(position, hunk.start), ...hunk.lines);
        position = hunk.end;
      }
      return toWords([...lines, ...base.slice(position, region.end)]);
    };
    const words = wordsWith([]);
    const formatted = wordsWith(formatting);
    const wordEdits = diffLines(words, wordsWith(edits)).map((edit) =>
      startAtTag(words, edit),
    );
    const wordFormatting = keepSurroundingTags(
      words,
      diffLines(words, formatted),
      wordEdits,
    );
    let text = mergeLines(words, wordFormatting, wordEdits).join("");
    // Deleting the last text can take the author's blank line with it, but
    // Markdown right below a tag would be read as HTML.
    if (text && /\n\n$/.test(formatted.join("")) && !/\n\n$/.test(text)) {
      text = text.replace(/\n*$/, "\n\n");
    }
    region.lines = text ? text.replace(/\n$/, "").split("\n") : [];
    result.push(region);
  }

  return result;
}

/**
 * The document's text and how it is marked up, leaving out whitespace. Saved
 * Markdown can't always tell these apart: a literal `**` looks like bold.
 */
function outline(node: JSONContent): string {
  let result = "";
  let currentMarks = "";
  const add = (tag: string) => {
    result += `\0${tag}\0`;
    currentMarks = "";
  };
  const visit = ({ type, text, marks, content }: JSONContent) => {
    if (text !== undefined) {
      const solidText = text.replace(/\s+/g, "");
      if (!solidText) return;
      const markTypes = (marks ?? []).map((mark) => mark.type).sort();
      const nextMarks = markTypes.join(" ");
      if (nextMarks !== currentMarks) add(nextMarks);
      currentMarks = nextMarks;
      result += solidText;
      return;
    }
    // The editor keeps empty paragraphs that a file has no way to hold.
    if (type === "paragraph" && !content?.length) return;
    add(type ?? "");
    content?.forEach(visit);
    add(`/${type}`);
  };
  visit(node);
  return result;
}

/**
 * Markdown without the tags of text elements. Which text they belong to depends
 * on its neighbors: once the `<p>` beside it is deleted, loose text in a `<div>`
 * is all that the `<div>` holds.
 */
const withoutTextElements = (markdown: string) =>
  markdown
    .replace(new RegExp(`\\s*${textElementTag}\\s*`, "gi"), "\n\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

const withoutTimestamps = (markdown: string) =>
  markdown.replace(/\d{4}-\d{2}-\d{2}T[\d:.]+Z/g, "");

/**
 * What a document looks like once it is saved and opened again: without the
 * spaces at the edges of a text, and without the empty paragraphs of a page.
 */
function comparable(nodes: JSONContent[]): string {
  const trim = (node: JSONContent): JSONContent => {
    if (!node.content || node.type === "codeBlock") return node;
    const content = node.content.map(trim);
    const [first, last] = [content[0], content.at(-1)];
    if (first?.text) first.text = first.text.trimStart();
    if (last?.text) last.text = last.text.trimEnd();
    return { ...node, content: content.filter((child) => child.text !== "") };
  };
  const written = withoutTimestamps(
    JSON.stringify(
      structuredClone(nodes)
        .map(trim)
        .filter((node) => !isEmptyParagraph(node)),
    ),
  );
  // The editor writes a local path as `./a.md`, and the author perhaps `a.md`.
  return written.replaceAll('"dataMarkdownSrc":"./', '"dataMarkdownSrc":"');
}

const isEmptyParagraph = (node: JSONContent) =>
  node.type === "paragraph" && !node.content?.length;

/** The blocks `from` up to `to` of the file, and the nodes they are now. */
interface Region {
  from: number;
  to: number;
  nodes: JSONContent[];
}

/** Which node of `after` each node of `before` still is, if any. */
function findKeptNodes(before: string[], after: string[]): number[] {
  const kept: number[] = [];
  let position = 0;
  for (const { added, removed, value } of diffArrays(before, after)) {
    for (const _ of value) {
      if (!added) kept.push(removed ? -1 : position);
      if (!removed) position += 1;
    }
  }
  return kept;
}

/**
 * Turns the rich text editor's document back into Markdown without reformatting
 * what the reader didn't touch (ADR 0003).
 *
 * Blocks that are the same as when the file was opened are copied from the file,
 * byte for byte. Only the blocks in between are written anew, and each of those
 * is checked by reading it back along with the blocks next to it.
 */
export function createSourcePreservingSerializer(
  source: string,
  original: EditorState,
): (doc: JSONContent, comments: Map<string, CriticComment>) => string {
  const serializeAll = createLineSerializer(source, original);
  const { blocks, frontmatter, endmatter, reread } = original;
  const before = original.doc.content;
  const crlf = source.includes("\r\n");
  if (!blocks?.length || !before || (crlf && /(^|[^\r])\n/.test(source))) {
    return serializeAll;
  }

  // Keep the author's spacing before the footer with the body.
  const body = source
    .slice(frontmatter?.length ?? 0, source.length - (endmatter?.length ?? 0))
    .replaceAll("\r\n", "\n");
  const beforeKeys = before.map((node) => JSON.stringify(node));
  const commentIds = before.map(findCommentIds);

  /** Finds the blocks that changed. Those in `rewritten` count as changed. */
  const findRegions = (
    after: JSONContent[],
    keptNodes: number[],
    rewritten: Set<number>,
  ): Region[] => {
    const regions: Region[] = [];
    let from = 0;
    let fromAfter = 0;
    const addRegion = (to: number, toAfter: number) => {
      const nodes = after.slice(fromAfter, toAfter);
      if (from < to || nodes.some((node) => !isEmptyParagraph(node))) {
        regions.push({ from, to, nodes });
      }
    };
    for (const [index, { fromNode, toNode }] of blocks.entries()) {
      const first = keptNodes[fromNode];
      const isKept =
        !rewritten.has(index) &&
        first >= 0 &&
        keptNodes
          .slice(fromNode, toNode)
          .every((position, offset) => position === first + offset);
      if (!isKept) continue;
      addRegion(index, first);
      from = index + 1;
      fromAfter = first + toNode - fromNode;
    }
    addRegion(blocks.length, after.length);
    return regions;
  };

  /**
   * Writes a region, or returns null if it only makes sense with more text.
   * Its link definitions stay, as links elsewhere can depend on them and the
   * reader can't see that they are there.
   */
  const writeRegion = (
    { from, to, nodes }: Region,
    comments: Map<string, CriticComment>,
    nextEndmatter: string | null,
  ) => {
    const previous = blocks[from - 1];
    const next = blocks[to];
    let start = blocks[from]?.start ?? body.length;
    let end = blocks[to - 1]?.end ?? 0;
    const read = (markdown: string) =>
      readBlock(reread, markdown, nextEndmatter ?? endmatter);
    const write = (content: JSONContent[]) =>
      editorStateToCriticBody(
        { type: "doc", content },
        comments,
        Boolean(endmatter),
      );

    let markdown = "";
    // An older comment can have a line that looks like a definition.
    const definitions = findLinkDefinitions(
      foldCommentLines(body.slice(start, end)).markdown,
    );
    const own = before.slice(
      blocks[from]?.fromNode ?? 0,
      blocks[to - 1]?.toNode ?? 0,
    );
    // The tags around a deleted text can belong to more than that text.
    const canCutOut = !own.some(
      ({ attrs }) => attrs?.sourceElement || attrs?.sourceTag,
    );
    if (from === to) {
      markdown = write(nodes).trim();
      start = previous?.end ?? next.start;
      end = start;
      markdown = previous ? `\n\n${markdown}` : `${markdown}\n\n`;
      // A link definition right below would turn into text of the paragraph.
      if (previous && /^\n[ \t]*[^ \t\n]/.test(body.slice(end))) {
        markdown += "\n";
      }
    } else if (canCutOut && nodes.every(isEmptyParagraph) && definitions[0]) {
      markdown = definitions.join("\n");
    } else if (canCutOut && nodes.every(isEmptyParagraph)) {
      // One of the gaps around the deleted text goes with it.
      const gapStart = previous?.end ?? 0;
      const gapEnd = next?.start ?? body.length;
      if (next && isBlank(body.slice(end, gapEnd))) end = gapEnd;
      else if (previous && isBlank(body.slice(gapStart, start)))
        start = gapStart;
    } else {
      const part = body.slice(start, end);
      const state = readBlock(reread, part, endmatter);
      if (JSON.stringify(state.doc.content) !== JSON.stringify(own)) {
        return null;
      }
      markdown = createLineSerializer(
        part,
        { ...state, comments: original.comments },
        endmatter && (nextEndmatter ?? endmatter),
      )({ type: "doc", content: nodes }, comments).replace(/\n$/, "");
      const kept = findLinkDefinitions(markdown);
      const lost = definitions.filter((text) => !kept.includes(text));
      if (lost.length > 0) markdown += `\n\n${lost.join("\n")}`;
    }

    const between = (content: JSONContent[]) =>
      comparable([
        ...before.slice(previous?.fromNode ?? 0, previous?.toNode ?? 0),
        ...content,
        ...before.slice(next?.fromNode ?? 0, next?.toNode ?? 0),
      ]);
    const actual = comparable(
      read(
        body.slice(previous?.start ?? start, start) +
          markdown +
          body.slice(end, next?.end),
      ).doc.content ?? [],
    );
    // Typed Markdown such as `**` is read back as formatting, however the
    // blocks around it are written.
    const isAsExpected =
      actual === between(nodes) ||
      actual === between(read(write(nodes)).doc.content ?? []);
    return isAsExpected ? { start, end, markdown } : null;
  };

  // A long review can touch many blocks. Reuse their verified Markdown on
  // later saves, unless the inline feedback stored outside the doc changes.
  type WrittenRegions = Map<string, ReturnType<typeof writeRegion>>;
  let previouslyWritten: WrittenRegions = new Map();
  let previousComments = original.comments;

  return (doc, comments) => {
    const after = doc.content;
    if (!after) return serializeAll(doc, comments);

    // Build the metadata once from all marks, including untouched blocks.
    const nextEndmatter = serializeReviewEndmatter(endmatter, comments, doc);

    if (comments !== previousComments) {
      previouslyWritten.clear();
      previousComments = comments;
    }
    // An anchor doesn't show that the text of its comment has changed.
    const changedIds = findChangedThreads(original.comments, comments);
    const keptNodes = findKeptNodes(
      beforeKeys,
      after.map((node) => JSON.stringify(node)),
    ).map((position, index) =>
      commentIds[index].some((id) => changedIds.has(id)) ? -1 : position,
    );
    rewriteSharedComments(keptNodes, commentIds, after.map(findCommentIds));

    const written: WrittenRegions = new Map();
    const rewritten = new Set<number>();
    let result: string | null = null;
    while (result === null) {
      result = "";
      let cursor = 0;
      for (const region of findRegions(after, keptNodes, rewritten)) {
        const { from, to, nodes } = region;
        const key = JSON.stringify([from, to, nodes]);
        let edit = previouslyWritten.get(key);
        if (edit === undefined) {
          edit = writeRegion(region, comments, nextEndmatter);
        }
        written.set(key, edit);
        if (!edit) {
          if (from === 0 && to === blocks.length) {
            return serializeAll(doc, comments);
          }
          // Text next to it changes its meaning, so write that anew as well.
          const reach = Math.max(1, to - from);
          for (let index = from - reach; index < to + reach; index += 1) {
            rewritten.add(index);
          }
          result = null;
          break;
        }
        result += body.slice(cursor, edit.start) + edit.markdown;
        cursor = edit.end;
      }
      if (result !== null) result += body.slice(cursor);
    }
    previouslyWritten = written;

    // A legacy inline comment with a YAML reply would acquire a new YAML
    // entry on serialization. Undo must restore the actual source bytes.
    if (
      result === body &&
      (nextEndmatter === endmatter ||
        nextEndmatter ===
          serializeReviewEndmatter(endmatter, original.comments, original.doc))
    )
      return source;
    if (endmatter && !nextEndmatter) result = result.trimEnd();
    const edited = (
      result + (nextEndmatter ?? "").replaceAll("\r\n", "\n")
    ).replace(/\n?$/, "\n");
    return (
      (frontmatter ?? "") + (crlf ? edited.replaceAll("\n", "\r\n") : edited)
    );
  };
}

function readBlock(
  reread: EditorState["reread"],
  body: string,
  endmatter: string | null,
) {
  return reread(endmatter ? { body, endmatter, frontmatter: null } : body);
}

function findCommentIds(node: JSONContent): string[] {
  return [
    ...(node.marks ?? [])
      .filter((mark) => mark.type === "commentRef")
      .flatMap((mark) => mark.attrs?.commentIds ?? []),
    ...(node.content ?? []).flatMap(findCommentIds),
  ];
}

/**
 * A comment on several blocks is written in the first and referred to in the
 * others. If one of them changes, all of them are written anew, together with
 * what is in between. Takes the comments of each node before and after.
 */
function rewriteSharedComments(
  keptNodes: number[],
  before: string[][],
  after: string[][],
) {
  const shared = [...new Set([...before.flat(), ...after.flat()])]
    .map((id) =>
      [before, after].map((nodes) =>
        nodes.flatMap((ids, index) => (ids.includes(id) ? index : [])),
      ),
    )
    .filter((places) => places.some((indexes) => indexes.length > 1));
  const isBetween = (index: number, places: number[]) =>
    index >= places[0] && index <= places[places.length - 1];

  // Writing one comment's blocks anew can take in a block of another comment.
  for (let isDone = false; !isDone; ) {
    isDone = true;
    for (const [from, to] of shared) {
      const isKept =
        from.every((index) => keptNodes[index] >= 0) &&
        to.every((index) => keptNodes.includes(index));
      if (isKept) continue;
      for (const [index, position] of keptNodes.entries()) {
        if (position < 0) continue;
        if (!isBetween(index, from) && !isBetween(position, to)) continue;
        keptNodes[index] = -1;
        isDone = false;
      }
    }
  }
}

/** The comments that were added, changed or removed, and those they reply to. */
function findChangedThreads(
  before: Map<string, CriticComment>,
  after: Map<string, CriticComment>,
): Set<string> {
  const changed = new Set<string>();
  for (const id of new Set([...before.keys(), ...after.keys()])) {
    if (JSON.stringify(before.get(id)) === JSON.stringify(after.get(id))) {
      continue;
    }
    let next: string | null | undefined = id;
    while (next && !changed.has(next)) {
      changed.add(next);
      next = (after.get(next) ?? before.get(next))?.parentCommentId;
    }
  }
  return changed;
}

function createLineSerializer(
  source: string,
  original: EditorState,
  blockEndmatter: string | null = null,
) {
  const usesCrlf = /\r\n/.test(source) && !/(^|[^\r])\n/.test(source);
  const toLf = (markdown: string) =>
    usesCrlf ? markdown.replaceAll("\r\n", "\n") : markdown;
  const serialize = (
    doc: JSONContent,
    comments: Map<string, CriticComment>,
    { frontmatter, endmatter }: EditorState,
  ) =>
    blockEndmatter
      ? editorStateToCriticBody(doc, comments, true)
      : toLf(
          editorStateToCriticMarkdown(doc, comments, {
            frontmatter,
            endmatter,
          }),
        );
  // What the editor would read back from a file, in its own formatting.
  const reread = (markdown: string) => {
    const state = readBlock(original.reread, markdown, blockEndmatter);
    return {
      doc: state.doc,
      markdown: withoutTimestamps(serialize(state.doc, state.comments, state)),
    };
  };

  let base: { markdown: string; lines: string[]; formatting: Hunk[] } | null =
    null;

  return (doc: JSONContent, comments: Map<string, CriticComment>) => {
    if (!base) {
      const markdown = serialize(original.doc, original.comments, original);
      const lines = markdown.split("\n");
      base = {
        markdown,
        lines,
        // An edited file always ends in a newline, even if it didn't before.
        formatting: diffLines(
          lines,
          toLf(source).replace(/\n?$/, "\n").split("\n"),
          keysByWords,
        ),
      };
    }

    const next = serialize(doc, comments, original);
    if (next === base.markdown) return source;

    const { lines, formatting } = base;
    const edits = diffLines(lines, next.split("\n"), keysByWords);
    const expected = withoutTimestamps(next);
    const merge = (changes: Hunk[]) =>
      mergeLines(lines, formatting, changes).join("\n");
    const toFile = (markdown: string) =>
      usesCrlf ? markdown.replaceAll("\n", "\r\n") : markdown;

    // Within a line, the author's escapes can land on the edit's own markup, so
    // the document has to match too, not only the way it is written.
    const wordEdits = editWithinLines(lines, formatting, edits);
    if (wordEdits.some((edit, index) => edit !== edits[index])) {
      const markdown = merge(wordEdits);
      const actual = reread(markdown);
      if (
        withoutTextElements(actual.markdown) ===
          withoutTextElements(expected) &&
        outline(actual.doc) === outline(doc)
      ) {
        return toFile(markdown);
      }
    }

    // The author's formatting beside an edit can change what the edit means: a
    // "- " item in a "* " list starts a second list. Then the editor's own
    // formatting is used.
    const markdown = merge(edits);
    const actual = reread(markdown).markdown;
    const isAsExpected =
      actual === expected || actual === reread(next).markdown;
    return toFile(isAsExpected ? markdown : next);
  };
}
