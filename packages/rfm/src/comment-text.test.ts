import { describe, expect, it } from "vitest";
import {
  readCommentText,
  unindentCommentLines,
  writeCommentText,
} from "./comment-text";

describe("comment text", () => {
  it.each([
    ["two paragraphs", "one\n\ntwo", "one&NewLine;&NewLine;two"],
    ["a list", "Two:\n- one\n  - two", "Two:&NewLine;- one&NewLine;  - two"],
    ["blank lines between backticks", "`\n\n`", "`&NewLine;&NewLine;`"],
    ["a backslash before a break", "C:\\\nD:", "C:\\&NewLine;D:"],
    ["breaks at either end", "\none\n", "&NewLine;one&NewLine;"],
    [
      "an HTML tag",
      "a<br>b, `<br>` and\n<br>",
      "a<br>b, `<br>` and&NewLine;<br>",
    ],
    ["the marker itself", "Use &NewLine;", "Use &amp;NewLine;"],
    ["an escaped marker", "&amp;NewLine;\n", "&amp;amp;NewLine;&NewLine;"],
    ["other entities", "&amp; &lt;br> &#10;", "&amp; &lt;br> &#10;"],
    ["the end of a comment", "Close with <<}.", "Close with &lt;<}."],
    ["the end of a highlight", "Close with ==}.", "Close with &equals;=}."],
    ["an escaped end", "&lt;<} &equals;=}", "&amp;lt;<} &amp;equals;=}"],
    ["an end after an entity", "&lt;<<} &amp;<<}", "&lt;&lt;<} &amp;&lt;<}"],
  ])("keeps %s on one line", (_name, text, written) => {
    expect(writeCommentText(text)).toBe(written);
    expect(readCommentText(written)).toBe(text);
  });

  it.each([
    ["a paragraph", "Say {==a==}", "one\n\n  two", "one\n\n  two"],
    ["a nested list", "- a\n  1. {==b==}", "one\n\n     - two", "one\n\n- two"],
    ["a quote", "> - {==a==}", "one\n>\n>   two", "one\n\n  two"],
    [
      "a quote, with a quote in the comment",
      "> {==a==}",
      "one\n> > two\n> >> three",
      "one\n> two\n>> three",
    ],
    ["a quote in a quote", "> > {==a==}", "one\n> > > two", "one\n> two"],
    ["a CRLF file", "Say\r\n{==a==}", "one\r\n\r\ntwo", "one\n\ntwo"],
  ])("takes the lines of a comment out of %s", (_name, before, written, text) => {
    expect(unindentCommentLines(written, before)).toBe(text);
  });
});
