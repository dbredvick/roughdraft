import { describe, expect, it } from "vitest";
import {
  readCommentText,
  unindentCommentLines,
  writeCommentText,
} from "./comment-text";

describe("comment text", () => {
  it.each([
    ["two paragraphs", "one\n\ntwo", "one<br><br>two"],
    [
      "a list",
      "Two things:\n- one\n  - two",
      "Two things:<br>- one<br>  - two",
    ],
    ["code at the end of a line", "`a`\n`b`", "`a`<br>`b`"],
    ["a fence", "```\na\n```\n`b`", "```<br>a<br>```<br>`b`"],
    ["a line that ends in a backslash", "C:\\\nD:", "C:\\\\<br>D:"],
    ["a tag in a sentence", "Drop the <br> here", "Drop the <br> here"],
    ["a tag in backticks", "Use `<br>`.", "Use `<br>`."],
    ["a tag between words", "a<br>b", "a\\<br>b"],
    ["an escaped tag", "a\\<br/>b", "a\\\\\\<br/>b"],
    ["a tag next to a line break", "Drop <br>\nnow", "Drop \\<br><br>now"],
  ])("keeps %s on one line", (_name, text, written) => {
    expect(writeCommentText(text)).toBe(written);
    expect(readCommentText(written)).toBe(text);
  });

  it("drops spaces and blank lines that can't be seen", () => {
    expect(writeCommentText("\n one  \r\n \ntwo\n\n")).toBe(" one<br><br>two");
  });

  it.each([
    ["a paragraph", "Say {==a==}", "one\n\n  two", "one\n\n  two"],
    ["a nested list", "- a\n  1. {==b==}", "one\n\n     - two", "one\n\n- two"],
    ["a quote", "> - {==a==}", "one\n>\n>   two", "one\n\n  two"],
    ["a CRLF file", "Say\r\n{==a==}", "one\r\n\r\ntwo", "one\n\ntwo"],
  ])("takes the lines of a comment out of %s", (_name, before, written, text) => {
    expect(unindentCommentLines(written, before)).toBe(text);
  });
});
