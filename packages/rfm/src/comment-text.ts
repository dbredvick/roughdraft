/**
 * An inline comment sits in the middle of a paragraph, list item, table cell or
 * HTML element, and a line break can end any of those. So a line break in a
 * comment is written as `<br>`. The app and the CLI both read and write
 * comments with the functions here, which keeps them in agreement.
 */

const breakTag = String.raw`<br\s*/?>`;
const breakTagPattern = new RegExp(
  [
    String.raw`(?<backslashes>\\+)(?<tag>${breakTag})`,
    // After a space, the comment is talking about the tag: "Drop the <br> here".
    String.raw`(?<mentioned>(?:^|[ \t\n])(?:${breakTag})+)`,
    // The same goes for a tag alone in backticks.
    String.raw`(?<=(?<!\`)\`)(?<quoted>(?:${breakTag})+)(?=\`(?!\`))`,
    breakTag,
  ].join("|"),
  "gi",
);

/** The text of a comment, from the way it is written between `{>>` and `<<}`. */
export function readCommentText(written: string): string {
  return written.replace(breakTagPattern, (match, ...args) => {
    const { backslashes, tag, mentioned, quoted } = args.at(-1);
    if (backslashes) {
      const literal = backslashes.slice(0, Math.floor(backslashes.length / 2));
      return literal + (backslashes.length % 2 ? tag : "\n");
    }
    if (mentioned) return match;
    if (quoted) {
      // In "`a`<br>`b`" the backticks belong to the code on either side.
      const before = written.slice(0, args.at(-3));
      if (before.split("`").length % 2 === 0) return match;
      return match.replace(new RegExp(breakTag, "gi"), "\n");
    }
    return "\n";
  });
}

/** The reverse of `readCommentText`. The result has no line breaks. */
export function writeCommentText(text: string): string {
  const tidy = text
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/^\n+|\n+$/g, "");
  if (!tidy.includes("\n") && readCommentText(tidy) === tidy) return tidy;

  return tidy
    .replace(new RegExp(String.raw`(\\*)(${breakTag})`, "gi"), "$1$1\\$2")
    .replace(/(\\*)\n/g, "$1$1<br>");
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
  const prefix = container.includes(">")
    ? /\n(?:[ \t]*>)+[ \t]?/g
    : new RegExp(String.raw`\n[ \t]{0,${container.length}}`, "g");
  return written.replace(/\r\n?/g, "\n").replace(prefix, "\n");
}
