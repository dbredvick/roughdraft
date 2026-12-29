import { diffArrays } from "diff";
import type { JSONContent } from "@tiptap/core";
import {
  attributeMetadataBlock,
  type CriticComment,
  criticCommentText,
  criticMarkdownToEditorState,
  editorStateToCriticBody,
  editorStateToCriticMarkdown,
  hasCommentAcrossBlocks,
  serializeReviewEndmatter,
} from "./critic-markup";
import { textElementTag } from "./markdown";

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
 * both started from. Where the two meet, the edit wins. `reach` widens that to
 * formatting within so many lines of an edit.
 */
function mergeLines(
  base: string[],
  formatting: Hunk[],
  edits: Hunk[],
  reach: number,
): string[] {
  const kept = formatting.filter(
    (hunk) =>
      !edits.some(
        (edit) =>
          hunk.start < edit.end + reach && hunk.end > edit.start - reach,
      ),
  );
  // A blank line the author put right beside an edit is only a separator, so
  // it is offered on both sides and used where the lines don't have one yet.
  const separators = new Map<number, string[]>();
  const hunks = [...edits];
  for (const hunk of kept) {
    // Within a line, indentation goes before anything the edit puts there. So
    // does a blank line above, if the edit only adds to the start of the line.
    const previous = base[hunk.start - 1] ?? "\n";
    const addsToLine = edits.some(
      (edit) =>
        edit.start === hunk.start &&
        edit.end === hunk.start &&
        !edit.lines.includes("\n"),
    );
    if (
      previous === "\n" &&
      hunk.start === hunk.end &&
      (addsToLine ? /^\s+$/ : /^[^\S\n]+$/).test(hunk.lines.join(""))
    ) {
      // It goes with its line when that is deleted.
      const isDeleted = edits.some(
        (edit) =>
          edit.start === hunk.start &&
          edit.lines.length === 0 &&
          (base[edit.end - 1] === "\n" || base[edit.end] === "\n"),
      );
      if (!isDeleted) hunks.unshift(hunk);
      continue;
    }
    const touchesEdit = edits.some(
      (edit) => hunk.start === edit.start || hunk.start === edit.end,
    );
    if (touchesEdit && hunk.start === hunk.end && hunk.lines.every(isBlank)) {
      separators.set(hunk.start, hunk.lines);
    } else {
      hunks.push(hunk);
    }
  }
  hunks.sort((a, b) => a.start - b.start || a.end - b.end);

  const merged: string[] = [];
  let pendingSeparator: string[] | undefined;
  const push = (lines: string[]) => {
    if (lines.length === 0) return;
    if (pendingSeparator && !isBlank(merged.at(-1)) && !isBlank(lines[0])) {
      merged.push(...pendingSeparator);
    }
    pendingSeparator = undefined;
    for (const line of lines) merged.push(line);
  };

  let position = 0;
  const copyBaseUntil = (end: number) => {
    for (; position < end; position += 1) {
      pendingSeparator = separators.get(position) ?? pendingSeparator;
      push(base.slice(position, position + 1));
    }
    pendingSeparator = separators.get(end) ?? pendingSeparator;
  };

  for (const hunk of hunks) {
    copyBaseUntil(hunk.start);
    push(hunk.lines);
    position = hunk.end;
  }
  copyBaseUntil(base.length);

  return merged;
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
    let text = mergeLines(words, wordFormatting, wordEdits, 0).join("");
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
 * Turns the rich text editor's document back into Markdown without reformatting
 * what the reader didn't touch (ADR 0003).
 *
 * The editor knows nothing of the author's formatting, such as blank lines
 * around headings, table padding, bullet style or escapes. So this compares
 * the document with how it would have been written before any edit, and applies
 * only that difference to the original file. No difference means the original
 * file, byte for byte.
 */
export function createSourcePreservingSerializer(
  source: string,
  original: EditorState,
): (doc: JSONContent, comments: Map<string, CriticComment>) => string {
  const serializeAll = createLineSerializer(source, original);
  const { blocks, frontmatter, endmatter } = original;
  const before = original.doc.content;
  const crlf = source.includes("\r\n");
  if (
    !blocks ||
    blocks.length < 2 ||
    !before ||
    (crlf && /(^|[^\r])\n/.test(source)) ||
    hasCommentAcrossBlocks(original.doc)
  ) {
    return serializeAll;
  }

  // Keep the author's spacing before the footer with the body.
  const body = source
    .slice(frontmatter?.length ?? 0, source.length - (endmatter?.length ?? 0))
    .replaceAll("\r\n", "\n");
  const originalKeys = blocks.map(({ fromNode, toNode }) =>
    JSON.stringify(before.slice(fromNode, toNode)),
  );
  // A long review can touch many blocks. Reuse their verified Markdown on
  // later saves, unless the inline feedback stored outside the doc changes.
  const edits = new Map<number, { key: string; markdown: string }>();
  let previousComments = original.comments;

  return (doc, comments) => {
    const after = doc.content;
    if (!after) return serializeAll(doc, comments);
    // Tiptap adds a trailing empty paragraph after a final table.
    const trailing =
      after.length === before.length + 1 &&
      after.at(-1)?.type === "paragraph" &&
      !after.at(-1)?.content;
    if (!trailing && after.length !== before.length) {
      return serializeAll(doc, comments);
    }
    if (hasCommentAcrossBlocks(doc)) return serializeAll(doc, comments);

    // References in a single block need the entire review's metadata. Build
    // it once from all marks, including suggestions in untouched blocks.
    const nextEndmatter = serializeReviewEndmatter(endmatter, comments, doc);
    if (endmatter && !nextEndmatter) return serializeAll(doc, comments);

    if (comments !== previousComments) {
      edits.clear();
      previousComments = comments;
    }
    let result = "";
    let cursor = 0;
    for (const [index, { start, end, fromNode, toNode }] of blocks.entries()) {
      const nodes = after.slice(fromNode, toNode);
      const key = JSON.stringify(nodes);
      if (
        key === originalKeys[index] &&
        (comments === original.comments || !nodes.some(hasComment))
      ) {
        continue;
      }
      if (nodes.some((node, i) => node.type !== before[fromNode + i].type)) {
        return serializeAll(doc, comments);
      }

      let edit = edits.get(index);
      if (edit?.key !== key) {
        // Check both sides in isolation. If a block depends on surrounding
        // Markdown, leave the decision to the whole-file round trip.
        const part = body.slice(start, end);
        const state = readBlock(part, endmatter);
        if (JSON.stringify(state.doc.content) !== originalKeys[index]) {
          return serializeAll(doc, comments);
        }
        const serializeBlock = createLineSerializer(
          part,
          { ...state, comments: original.comments },
          nextEndmatter,
        );
        const markdown = serializeBlock(
          { type: "doc", content: nodes },
          comments,
        ).replace(/\n$/, "");
        if (
          JSON.stringify(readBlock(markdown, nextEndmatter).doc.content) !== key
        ) {
          return serializeAll(doc, comments);
        }
        edit = { key, markdown };
        edits.set(index, edit);
      }
      result += body.slice(cursor, start) + edit.markdown;
      cursor = end;
    }

    result += body.slice(cursor);
    // A legacy inline comment with a YAML reply would acquire a new YAML
    // entry on serialization. Undo must restore the actual source bytes.
    if (
      result === body &&
      (nextEndmatter === endmatter ||
        nextEndmatter ===
          serializeReviewEndmatter(endmatter, original.comments, original.doc))
    )
      return source;
    const edited = (
      result + (nextEndmatter ?? "").replaceAll("\r\n", "\n")
    ).replace(/\n?$/, "\n");
    return (
      (frontmatter ?? "") + (crlf ? edited.replaceAll("\n", "\r\n") : edited)
    );
  };
}

function readBlock(body: string, endmatter: string | null) {
  return criticMarkdownToEditorState(
    endmatter ? { body, endmatter, frontmatter: null } : body,
  );
}

function hasComment(node: JSONContent): boolean {
  return Boolean(
    node.marks?.some((mark) => mark.type === "commentRef") ||
      node.content?.some(hasComment),
  );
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
    const state = readBlock(markdown, blockEndmatter);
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
    const edits = diffLines(lines, next.split("\n"));
    const expected = withoutTimestamps(next);
    let rereadNext: string | undefined;
    const merge = (changes: Hunk[], reach: number) => {
      const markdown = mergeLines(lines, formatting, changes, reach).join("\n");
      return {
        markdown,
        file: usesCrlf ? markdown.replaceAll("\n", "\r\n") : markdown,
      };
    };

    // Within a line, the author's escapes can land on the edit's own markup, so
    // the document has to match too, not only the way it is written.
    const wordEdits = editWithinLines(lines, formatting, edits);
    if (wordEdits.some((edit, index) => edit !== edits[index])) {
      const { markdown, file } = merge(wordEdits, 0);
      const actual = reread(markdown);
      if (
        withoutTextElements(actual.markdown) ===
          withoutTextElements(expected) &&
        outline(actual.doc) === outline(doc)
      ) {
        return file;
      }
    }

    // The author's formatting beside an edit can change what the edit means: a
    // "- " item in a "* " list starts a second list. Give up formatting further
    // out until the file reads the same as the editor. At the furthest reach
    // all of it is gone and the result is `next`.
    for (let reach = 0; ; reach = reach === 0 ? 4 : reach * 4) {
      const { markdown, file } = merge(edits, reach);
      if (markdown === next) return file;

      const actual = reread(markdown).markdown;
      if (actual === expected) return file;
      rereadNext ??= reread(next).markdown;
      if (actual === rereadNext) return file;
    }
  };
}
