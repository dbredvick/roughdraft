/**
 * An inline comment sits in the middle of a paragraph, list item, table cell or
 * HTML element, and a line break can end any of those. So a line break in a
 * comment is written as `&NewLine;`, HTML's name for one. Unlike `<br>`, it
 * isn't something a comment is likely to be about. In the same way, a `<<}` or
 * `==}` in a comment would end it, or the highlight it is in, so each is written
 * with its first character as an entity. The app and the CLI both read and write
 * comments with the functions here, so that they agree.
 */
const marks = { "&NewLine;": "\n", "&lt;<}": "<<}", "&equals;=}": "==}" };

/** The text of a comment, from the way it is written between `{>>` and `<<}`. */
export function readCommentText(written: string): string {
  return written.replace(
    /&(amp;)?((?:amp;)*(?:NewLine;|lt;<\}|equals;=\}))/g,
    (mark, escaped, rest) =>
      escaped ? `&${rest}` : marks[mark as keyof typeof marks],
  );
}

/** The reverse of `readCommentText`. The result has no line breaks. */
export function writeCommentText(text: string): string {
  return text
    .replace(/&((?:amp;)*(?:NewLine;|lt;<\}|equals;=\}))/g, "&amp;$1")
    .replace(/\r\n?|\n/g, "&NewLine;")
    .replaceAll("<<}", "&lt;<}")
    .replaceAll("==}", "&equals;=}");
}

/**
 * Joins the lines of a comment that was written over several, by hand or by an
 * older version. `before` is the document up to the comment: a list item or a
 * quote there puts an indent or a `>` in front of each further line.
 */
export function unindentCommentLines(written: string, before: string): string {
  if (!/[\r\n]/.test(written)) return written;

  const line = before.slice(before.lastIndexOf("\n") + 1);
  const container =
    /^(?:[ \t]*(?:>|(?:[-*+]|\d{1,9}[.)])(?=[ \t])))*[ \t]*/.exec(line)?.[0] ??
    "";
  // Any further `>` belongs to the comment.
  const quoteDepth = container.split(">").length - 1;
  const prefix = quoteDepth
    ? new RegExp(String.raw`\n(?:[ \t]*>){1,${quoteDepth}}[ \t]?`, "g")
    : new RegExp(String.raw`\n[ \t]{0,${container.length}}`, "g");
  return written.replace(/\r\n?/g, "\n").replace(prefix, "\n");
}
