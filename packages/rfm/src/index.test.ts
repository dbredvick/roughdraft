import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  appendRoughdraftReply,
  appendRoughdraftDocumentComment,
  extractRoughdraftReviewIndex,
  findCommentsInCode,
  moveCommentOutOfCode,
  nextRoughdraftCommentId,
  markRoughdraftResolved,
  validateRoughdraftMarkdown,
} from "./index";

function codes(markdown: string): string[] {
  return validateRoughdraftMarkdown(markdown).diagnostics.map(
    (diagnostic) => diagnostic.code,
  );
}

describe("validateRoughdraftMarkdown", () => {
  it("accepts valid comments, anchored comments, and suggestions", () => {
    const result = validateRoughdraftMarkdown(
      [
        'Please revisit {==this sentence==}{>>Needs a source.<<}{id="c1" by="user" at="2026-04-28T12:00:00.000Z"}.',
        'Add {++one concrete example++}{id="s1" by="AI" at="2026-04-28T12:05:00.000Z"}.',
        'Use {~~rough~>specific~~}{id="s2" by="user" at="2026-04-28T12:07:00.000Z"} wording.',
      ].join("\n"),
    );

    expect(result.ok).toBe(true);
    expect(result.errors).toEqual([]);
    expect(result.summary).toMatchObject({
      comments: 1,
      suggestions: 2,
      legacyMetadata: 0,
    });
  });

  it("accepts root comments and suggestions backed by YAML endmatter", () => {
    const result = validateRoughdraftMarkdown(
      [
        "Please revisit {==this sentence==}{>>Needs a source.<<}{#c1}.",
        "Add {++one concrete example++}{#s1}.",
        "",
        "---",
        "comments:",
        "  c1:",
        "    by: user",
        '    at: "2026-04-28T12:00:00.000Z"',
        "suggestions:",
        "  s1:",
        "    by: AI",
        '    at: "2026-04-28T12:05:00.000Z"',
        "",
      ].join("\n"),
    );

    expect(result.ok).toBe(true);
    expect(result.errors).toEqual([]);
    expect(result.summary).toMatchObject({
      comments: 1,
      suggestions: 1,
    });
  });

  it("does not validate CriticMarkup-looking text inside YAML endmatter bodies", () => {
    const result = validateRoughdraftMarkdown(
      [
        "Please revisit {==this sentence==}{>>Needs a source.<<}{#c1}.",
        "",
        "---",
        "comments:",
        "  c1:",
        "    by: user",
        '    at: "2026-04-28T12:00:00.000Z"',
        "  c2:",
        "    body: Contains {++not a live suggestion++} in the reply.",
        "    by: AI",
        '    at: "2026-04-28T12:05:00.000Z"',
        "    re: c1",
        "",
      ].join("\n"),
    );

    expect(result.ok).toBe(true);
    expect(result.diagnostics).toEqual([]);
    expect(result.summary).toMatchObject({
      comments: 2,
      suggestions: 0,
    });
  });

  it("reports the RFM 0.2 format version", () => {
    expect(validateRoughdraftMarkdown("").version).toBe("0.2");
  });

  it("reports a missing YAML endmatter entry for compact references", () => {
    expect(codes("{>>Needs metadata<<}{#c1}\n")).toContain(
      "missing-endmatter-entry",
    );
  });

  it("accepts body-only endmatter comments as document-level feedback", () => {
    const result = validateRoughdraftMarkdown(
      [
        "{>>Root<<}{#c1}",
        "",
        "---",
        "comments:",
        "  c1:",
        "    by: user",
        '    at: "2026-04-28T12:00:00.000Z"',
        "  c2:",
        "    body: Reply without parent",
        "    by: AI",
        '    at: "2026-04-28T12:01:00.000Z"',
        "",
      ].join("\n"),
    );

    expect(result.errors).toEqual([]);
    expect(result.ok).toBe(true);
    expect(result.summary).toMatchObject({ comments: 2 });
  });

  it("ignores review markers inside fenced code blocks and inline code spans", () => {
    const result = validateRoughdraftMarkdown(
      [
        "```md",
        "This is {>>not a comment<<}.",
        "This is {++not a suggestion++}.",
        "```",
        "Literal `{>>not a comment<<}` text.",
      ].join("\n"),
    );

    expect(result.ok).toBe(true);
    expect(result.diagnostics).toEqual([]);
    expect(result.summary).toMatchObject({
      comments: 0,
      suggestions: 0,
    });
  });

  it("does not treat fenced YAML examples as invalid review endmatter", () => {
    const result = validateRoughdraftMarkdown(
      [
        "Doc",
        "",
        "```yaml",
        "---",
        "comments:",
        "  c1:",
        "    by: user",
        '    at: "2026-04-28T12:00:00.000Z"',
        "```",
        "",
      ].join("\n"),
    );

    expect(result.ok).toBe(true);
    expect(result.diagnostics).toEqual([]);
    expect(result.summary).toMatchObject({
      comments: 0,
      suggestions: 0,
    });
  });

  it("does not treat ordinary final comments sections as review endmatter without compact references", () => {
    const result = validateRoughdraftMarkdown(
      [
        "Release notes",
        "",
        "---",
        "comments:",
        "  c1:",
        "    by: docs",
        '    at: "not review metadata"',
        "",
      ].join("\n"),
    );

    expect(result.ok).toBe(true);
    expect(result.diagnostics).toEqual([]);
    expect(result.summary).toMatchObject({
      comments: 0,
      suggestions: 0,
    });
  });

  it("accepts document-level comments backed only by YAML endmatter", () => {
    const result = validateRoughdraftMarkdown(
      [
        "# Draft",
        "",
        "---",
        "comments:",
        "  c1:",
        "    body: Please address the risk section.",
        "    by: user",
        '    at: "2026-05-24T12:00:00.000Z"',
        "",
      ].join("\n"),
    );

    expect(result.ok).toBe(true);
    expect(result.errors).toEqual([]);
    expect(result.summary).toMatchObject({
      comments: 1,
      suggestions: 0,
    });
  });

  it("reports missing canonical metadata attributes", () => {
    expect(codes("{>>Needs metadata<<}\n")).toEqual([
      "missing-metadata-id",
      "missing-metadata-by",
      "missing-metadata-at",
    ]);
  });

  it("reports invalid timestamps", () => {
    expect(
      codes('{>>Bad time<<}{id="c1" by="user" at="yesterday"}\n'),
    ).toContain("invalid-metadata-at");
  });

  it("reports unclosed review markers", () => {
    expect(codes("{++unfinished\n")).toEqual(["unclosed-addition"]);
    expect(codes("{--unfinished\n")).toEqual(["unclosed-deletion"]);
    expect(codes("{~~old text\n")).toEqual(["unclosed-substitution"]);
  });

  it("reports duplicate ids across comments and suggestions", () => {
    expect(
      codes(
        [
          '{>>First<<}{id="c1" by="user" at="2026-04-28T12:00:00.000Z"}',
          '{++Second++}{id="c1" by="user" at="2026-04-28T12:01:00.000Z"}',
        ].join("\n"),
      ),
    ).toContain("duplicate-id");
  });

  it("reports self replies as errors and missing reply targets as warnings", () => {
    const result = validateRoughdraftMarkdown(
      [
        '{>>Self<<}{id="c1" by="user" at="2026-04-28T12:00:00.000Z" re="c1"}',
        '{>>Missing parent<<}{id="c2" by="user" at="2026-04-28T12:01:00.000Z" re="missing"}',
      ].join("\n"),
    );

    expect(result.errors.map((diagnostic) => diagnostic.code)).toContain(
      "self-reply",
    );
    expect(result.warnings.map((diagnostic) => diagnostic.code)).toContain(
      "missing-reply-target",
    );
    expect(result.ok).toBe(false);
  });

  it("accepts legacy metadata with a warning", () => {
    const result = validateRoughdraftMarkdown(
      "{>>Legacy<<}{@id:c1; by:AI; at:2026-04-28T12:00:00.000Z@}\n",
    );

    expect(result.ok).toBe(true);
    expect(result.warnings.map((diagnostic) => diagnostic.code)).toEqual([
      "legacy-metadata",
    ]);
    expect(result.summary.legacyMetadata).toBe(1);
  });

  it("reports CRLF source locations with one-based line and column", () => {
    const result = validateRoughdraftMarkdown(
      "First line\r\n{>>Needs metadata<<}\r\n",
    );

    expect(result.errors[0]).toMatchObject({
      line: 2,
      column: 1,
    });
  });
});

describe("extractRoughdraftReviewIndex", () => {
  it("reads the full phrase when a highlight continues outside an HTML tag", () => {
    const markdown =
      'Ship <b id="tag">one {==two==}{>>Why?<<}{id="c1" by="user" at="2026-04-28T12:00:00.000Z"}</b>{== now==}{#c1}.\n';
    const { items, diagnostics } = extractRoughdraftReviewIndex(markdown);
    expect(diagnostics).toEqual([]);
    expect(items).toMatchObject([{ id: "c1", anchorText: "two now" }]);
  });

  it("reads all the words of comments that overlap", () => {
    const { source, comments } = JSON.parse(
      readFileSync(
        new URL(
          "../../../docs/spec/fixtures/overlapping-comments.json",
          import.meta.url,
        ),
        "utf8",
      ),
    );
    const { items, diagnostics } = extractRoughdraftReviewIndex(
      source.markdown,
    );

    expect(diagnostics).toEqual([]);
    expect(
      items.map(({ id, text, anchorText }) => ({ id, text, anchorText })),
    ).toEqual(
      comments.map(
        (comment: { id: string; body: string; anchor: { text: string } }) => ({
          id: comment.id,
          text: comment.body,
          anchorText: comment.anchor.text,
        }),
      ),
    );
  });

  it.each([
    ["paragraphs", "{==one==}C\n\n{==two==}{#c1}\n"],
    ["list items", "- {==one==}C\n- {==two==}{#c1}\n"],
    ["table cells", "| {==one==}C | {==two==}{#c1} |\n| --- | --- |\n"],
    ["HTML cells", "<td>{==one==}C</td><td>{==two==}{#c1}</td>\n"],
  ])("keeps the words apart when a comment covers two %s", (_, markdown) => {
    const { items } = extractRoughdraftReviewIndex(
      markdown.replace(
        "C",
        '{>>Why?<<}{id="c1" by="user" at="2026-04-28T12:00:00.000Z"}',
      ),
    );

    expect(items).toMatchObject([{ id: "c1", anchorText: "one\ntwo" }]);
  });

  it("warns about a highlight that continues a missing comment, and keeps the other one on it", () => {
    const { items, diagnostics } = extractRoughdraftReviewIndex(
      'Use {==two==}{#c1}{>>New<<}{id="c2" by="user" at="2026-04-28T12:00:00.000Z"}.\n',
    );

    expect(diagnostics).toMatchObject([
      { severity: "warning", code: "missing-continued-comment", column: 14 },
    ]);
    expect(items).toMatchObject([{ id: "c2", anchorText: "two" }]);
  });

  it("extracts comments, anchored comments, replies, and suggestions", () => {
    const index = extractRoughdraftReviewIndex(
      [
        'Please revisit {==this sentence==}{>>Needs a source.<<}{id="c1" by="user" at="2026-04-28T12:00:00.000Z"}.',
        '{>>I added one.<<}{id="c2" by="AI" at="2026-04-28T12:02:00.000Z" re="c1"}',
        'Add {++one concrete example++}{id="s1" by="AI" at="2026-04-28T12:05:00.000Z"}.',
        'Use {~~rough~>specific~~}{id="s2" by="user" at="2026-04-28T12:07:00.000Z"} wording.',
      ].join("\n"),
    );

    expect(index.summary).toMatchObject({
      comments: 1,
      replies: 1,
      suggestions: 2,
      unresolved: 4,
    });
    expect(index.items.map((item) => [item.id, item.kind])).toEqual([
      ["c1", "comment"],
      ["c2", "reply"],
      ["s1", "suggestion"],
      ["s2", "suggestion"],
    ]);
    expect(index.items[0]).toMatchObject({
      anchorText: "this sentence",
      author: "user",
      line: 1,
      column: 35,
      text: "Needs a source.",
    });
    expect(index.items[3]).toMatchObject({
      suggestionKind: "substitution",
      originalText: "rough",
      replacementText: "specific",
    });
  });

  describe("when commented text holds a suggestion", () => {
    const details = 'by="user" at="2026-04-28T12:00:00.000Z"';
    const markdown = `{==Use one {++two++}{id="s1" ${details}} three.==}{>>Why?<<}{id="c1" ${details}}\n`;

    it("lists both, in document order", () => {
      expect(extractRoughdraftReviewIndex(markdown).items).toMatchObject([
        { id: "s1", kind: "suggestion", text: "two" },
        { id: "c1", kind: "comment", text: "Why?" },
      ]);
      expect(validateRoughdraftMarkdown(markdown)).toMatchObject({
        ok: true,
        summary: { comments: 1, suggestions: 1 },
      });
    });

    it("resolves the suggestion", () => {
      const resolved = markRoughdraftResolved(markdown, { targetId: "s1" });

      expect(extractRoughdraftReviewIndex(resolved).items).toMatchObject([
        { id: "s1", status: "resolved" },
        { id: "c1", status: null },
      ]);
    });

    it("resolves every part of an edit across paragraphs, from any of them", () => {
      const markdown = `One {--two.--}{id="s1" ${details}}\n\n{--Three--}{id="s2" ${details} with="s1"} {--four--}{id="s3" ${details}}.\n`;
      expect(validateRoughdraftMarkdown(markdown).diagnostics).toEqual([]);

      for (const targetId of ["s1", "s2"]) {
        const resolved = markRoughdraftResolved(markdown, { targetId });
        expect(extractRoughdraftReviewIndex(resolved).items).toMatchObject([
          { id: "s1", status: "resolved" },
          { id: "s2", status: "resolved", with: "s1" },
          { id: "s3", status: null },
        ]);
      }
    });

    it("doesn't pair a marker in the commented text with one after it", () => {
      const { items } = extractRoughdraftReviewIndex(
        `{==Use {++ here==}{>>Why?<<}{id="c1" ${details}} and {++two++}{id="s1" ${details}}.\n`,
      );

      expect(items.map((item) => item.id)).toEqual(["c1", "s1"]);
    });
  });

  it("extracts equivalent review items from YAML endmatter metadata", () => {
    const index = extractRoughdraftReviewIndex(
      [
        "Please revisit {==this sentence==}{>>Needs a source.<<}{#c1}.",
        "Add {++one concrete example++}{#s1}.",
        "",
        "---",
        "comments:",
        "  c1:",
        "    by: user",
        '    at: "2026-04-28T12:00:00.000Z"',
        "  c2:",
        "    body: I added one.",
        "    by: AI",
        '    at: "2026-04-28T12:02:00.000Z"',
        "    re: c1",
        "suggestions:",
        "  s1:",
        "    by: AI",
        '    at: "2026-04-28T12:05:00.000Z"',
        "    status: resolved",
        "",
      ].join("\n"),
    );

    expect(index.summary).toMatchObject({
      comments: 1,
      replies: 1,
      suggestions: 1,
      unresolved: 2,
    });
    expect(index.items.map((item) => [item.id, item.kind])).toEqual([
      ["c1", "comment"],
      ["s1", "suggestion"],
      ["c2", "reply"],
    ]);
    expect(index.items[0]).toMatchObject({
      anchorText: "this sentence",
      author: "user",
      text: "Needs a source.",
    });
    expect(index.items[2]).toMatchObject({
      parentId: "c1",
      author: "AI",
      text: "I added one.",
    });
  });

  it("extracts a YAML endmatter reply to a root comment with inline attributes", () => {
    const index = extractRoughdraftReviewIndex(
      [
        'Cap at {==five cards==}{>>Why five?<<}{id="c1" by="user" at="2026-12-28T10:00:00.000Z"} per room.',
        "",
        "---",
        "comments:",
        "  c2:",
        "    body: Agreed, now three.",
        "    by: AI",
        '    at: "2026-12-28T10:05:00.000Z"',
        "    re: c1",
        "",
      ].join("\n"),
    );

    expect(
      index.items.map(({ id, kind, parentId, author, text }) => ({
        id,
        kind,
        parentId,
        author,
        text,
      })),
    ).toEqual([
      {
        id: "c1",
        kind: "comment",
        parentId: null,
        author: "user",
        text: "Why five?",
      },
      {
        id: "c2",
        kind: "reply",
        parentId: "c1",
        author: "AI",
        text: "Agreed, now three.",
      },
    ]);
  });

  it("extracts document-level comments backed only by YAML endmatter", () => {
    const index = extractRoughdraftReviewIndex(
      [
        "# Draft",
        "",
        "---",
        "comments:",
        "  c1:",
        "    body: Please address the risk section.",
        "    by: user",
        '    at: "2026-05-24T12:00:00.000Z"',
        "",
      ].join("\n"),
    );

    expect(index.summary).toMatchObject({
      comments: 1,
      replies: 0,
      suggestions: 0,
      unresolved: 1,
    });
    expect(index.items[0]).toMatchObject({
      id: "c1",
      kind: "comment",
      parentId: null,
      author: "user",
      createdAt: "2026-05-24T12:00:00.000Z",
      text: "Please address the risk section.",
    });
  });

  const comment =
    '{==text==}{>>Not this<<}{id="c1" by="user" at="2026-04-28T12:00:00.000Z"}';

  it.each([
    [
      "a stray backtick above",
      `A stray \` here.\n\n${comment}\n\nAnd \`code\`.`,
    ],
    ["an escaped backtick", `An escaped \\\` and ${comment}, then \`code\`.`],
    ["a longer run of backticks", `One \` and ${comment} and \`\`two\`\`.`],
    ["unclosed backticks", `Two \`\` and ${comment} and \`one.`],
    ["a stray backtick in the item above", `- One \`\n- ${comment} \`code\``],
    ["a stray backtick in the heading above", `# One \`\n${comment} \`a\``],
    ["a stray backtick above a heading", `One \`\n## ${comment} \`a\``],
    ["a stray backtick in a quote", `> One \`\n>\n> ${comment} \`a\``],
    [
      "a stray backtick in another table cell",
      `| A | B |\n| - | - |\n| a \` | ${comment} \` |\n`,
    ],
  ])("reads a comment beside %s", (_name, markdown) => {
    expect(extractRoughdraftReviewIndex(markdown).items).toMatchObject([
      { id: "c1", text: "Not this" },
    ]);
    expect(validateRoughdraftMarkdown(markdown).summary.comments).toBe(1);
  });

  it.each([
    ["over two lines", `\`one\n${comment}\``],
    ["with backticks in it", `\`\` a \` ${comment} \`\``],
    ["that ends in a backslash", `\`${comment}\\\``],
    ["in a list item, over two lines", `- \`one\n  ${comment}\``],
  ])("leaves out markup in code %s", (_name, markdown) => {
    expect(extractRoughdraftReviewIndex(markdown).items).toEqual([]);
  });

  it("does not read an empty `with` as the first part of an edit", () => {
    const details = 'by="user" at="2026-04-28T12:00:00.000Z" with=""';
    const markdown = `{++a++}{id="s1" ${details}} {++b++}{id="s2" ${details}}\n`;

    const resolved = markRoughdraftResolved(markdown, { targetId: "s1" });

    expect(extractRoughdraftReviewIndex(resolved).items).toMatchObject([
      { id: "s1", status: "resolved" },
      { id: "s2", status: null },
    ]);
  });

  it("does not extract CriticMarkup-looking text inside YAML endmatter bodies", () => {
    const index = extractRoughdraftReviewIndex(
      [
        "Please revisit {==this sentence==}{>>Needs a source.<<}{#c1}.",
        "",
        "---",
        "comments:",
        "  c1:",
        "    by: user",
        '    at: "2026-04-28T12:00:00.000Z"',
        "  c2:",
        "    body: Contains {++not a live suggestion++} in the reply.",
        "    by: AI",
        '    at: "2026-04-28T12:05:00.000Z"',
        "    re: c1",
        "",
      ].join("\n"),
    );

    expect(index.version).toBe("0.2");
    expect(index.summary).toMatchObject({
      comments: 1,
      replies: 1,
      suggestions: 0,
    });
    expect(index.items.map((item) => [item.id, item.kind])).toEqual([
      ["c1", "comment"],
      ["c2", "reply"],
    ]);
    expect(index.items[1]).toMatchObject({
      text: "Contains {++not a live suggestion++} in the reply.",
    });
  });

  it("preserves literal CriticMarkup inside inline code and fenced code blocks", () => {
    const index = extractRoughdraftReviewIndex(
      [
        "```md",
        '{>>not a comment<<}{id="c1" by="user" at="2026-04-28T12:00:00.000Z"}',
        "```",
        'Literal `{++not a suggestion++}{id="s1" by="AI" at="2026-04-28T12:01:00.000Z"}` text.',
      ].join("\n"),
    );

    expect(index.items).toEqual([]);
    expect(index.summary).toMatchObject({
      comments: 0,
      replies: 0,
      suggestions: 0,
      unresolved: 0,
    });
  });

  it.each([
    ["on a bullet's own line", "1. ```md\n   CODE\n   ```\n2. AFTER\n"],
    ["deep in a list", "- a\n  - b\n\n    ```md\n    CODE\n    ```\n\nAFTER\n"],
    ["in a quote", "> ```md\n> CODE\n> ```\n\nAFTER\n"],
    [
      "holding another fence",
      "````md\n```ts\nCODE\n```\nCODE\n````\n\nAFTER\n",
    ],
  ])("reads a fence %s as code, and what follows as feedback", (_, layout) => {
    const details = (id: string) =>
      `{id="${id}" by="user" at="2026-04-28T12:00:00.000Z"}`;
    const index = extractRoughdraftReviewIndex(
      layout
        .replaceAll("CODE", `{==a==}{>>Example<<}${details("c1")}`)
        .replace("AFTER", `{==b==}{>>Real<<}${details("c2")}`),
    );

    expect(index.items).toMatchObject([{ id: "c2", text: "Real" }]);
    expect(index.diagnostics).toEqual([]);
  });

  it("says which line of the file a comment on code is about", () => {
    const at = '"2026-04-28T12:00:00.000Z"';
    const index = extractRoughdraftReviewIndex(
      [
        "```ts",
        "open(a);",
        "open(b);",
        "```",
        "",
        `{>>Both?<<}{id="c1" by="user" at=${at} quote="open" occurrence="2"}{>>Yes.<<}{id="c2" by="AI" at=${at} re="c1"}`,
        "",
        "{>>And this?<<}{#c3}",
        "",
        "Unrelated text.",
        "",
        `{>>Lost.<<}{id="c4" by="user" at=${at} quote="open"}`,
        "",
        "---",
        "comments:",
        "  c3:",
        "    by: user",
        `    at: ${at}`,
        "    quote: b",
        "    occurrence: 1",
        "",
      ].join("\n"),
    );

    expect(
      index.items.map((item) => [item.id, item.anchorText, item.anchorLine]),
    ).toEqual([
      ["c1", "open", 3],
      ["c2", "open", 3],
      ["c3", "b", 3],
      ["c4", "open", null],
    ]);
    expect(index.diagnostics).toEqual([]);
  });

  it.each([
    ["a quote", "> ", "> "],
    ["a quote with no space after its markers", ">", ">"],
    ["a quote in a quote", "> > ", "> > "],
    ["a quote in a list", "- > ", "  > "],
  ])("finds code that spans lines in %s", (_, first, prefix) => {
    const lines = [
      `${first}\`\`\`ts`,
      `${prefix}const a = 1;`,
      // A marker of the code's own is part of what the reader sees.
      `${prefix}> const b = 2;`,
      `${prefix}const b = 3;`,
      `${prefix}\`\`\``,
      prefix.trimEnd(),
      `${prefix}{>>Why?<<}{id="c1" by="user" at="2026-04-28T12:00:00.000Z" quote="2; const b"}{>>Or this?<<}{id="c2" by="user" at="2026-04-28T12:00:00.000Z" quote="1; > const"}`,
    ];

    expect(
      extractRoughdraftReviewIndex(lines.join("\n")).items.map((item) => [
        item.id,
        item.anchorLine,
      ]),
    ).toEqual([
      ["c1", 3],
      ["c2", 2],
    ]);
  });

  it("gives the line that commented text starts on, however far it runs", () => {
    const { items } = extractRoughdraftReviewIndex(
      `One.\n\nRun {==this\ncommand==}{>>Where?<<}{id="c1" by="user" at="2026-04-28T12:00:00.000Z"}.\n`,
    );

    expect(items).toMatchObject([{ id: "c1", anchorLine: 3, line: 4 }]);
  });

  it("does not end a fence at a quoted fence shown inside it", () => {
    const { items } = extractRoughdraftReviewIndex(
      '```text\n> ```\n> {>>Not feedback<<}{id="c1" by="user" at="2026-04-28T12:00:00.000Z"}\n```\n',
    );

    expect(items).toEqual([]);
  });

  describe("markup inside a fence that may be an old comment", () => {
    const mark = (id: string, extra = "") =>
      `{==open==}{>>Why ${id}?<<}{id="${id}" by="user" at="2026-04-28T12:00:00.000Z"${extra}}`;
    const fence = (code: string, language = "ts") =>
      `\`\`\`${language}\n${code}\n\`\`\`\n`;

    it.each([
      ["a backtick fence", "```", "```"],
      ["a tilde fence", "~~~", "~~~"],
    ])("moves the listed comment, not an example with its id in %s", (_, open, close) => {
      const example = `${open}markdown\n${mark("c1")}\n${close}\n\n`;

      const moved = moveCommentOutOfCode(
        `${example}${fence(`${mark("c1")}(b);`)}`,
        "c1",
      );

      expect(moved.startsWith(`${example}${fence("open(b);")}`)).toBe(true);
      expect(extractRoughdraftReviewIndex(moved).items).toMatchObject([
        { id: "c1", text: "Why c1?", anchorText: "open", anchorLine: 6 },
      ]);
    });

    it("moves the listed comment, not an example with its id in the same fence", () => {
      const example = "// {==word==}{>>Example<<}{#c1}\n";

      const moved = moveCommentOutOfCode(
        fence(`${example}${mark("c1")}(b);`),
        "c1",
      );

      expect(moved.startsWith(fence(`${example}open(b);`))).toBe(true);
      expect(extractRoughdraftReviewIndex(moved).items).toMatchObject([
        { id: "c1", text: "Why c1?", anchorText: "open" },
      ]);
    });

    it("spans lines in a quote without picking up the quote's markers", () => {
      const markdown =
        '> ```ts\n> const a = {==1;\n> const b==}{>>Why?<<}{id="c1" by="user" at="2026-04-28T12:00:00.000Z"} = 2;\n> ```\n';

      expect(findCommentsInCode(markdown)).toMatchObject([
        { id: "c1", code: "1;\n const b" },
      ]);
      const moved = moveCommentOutOfCode(markdown, "c1");
      expect(moved).toContain(
        "> ```ts\n> const a = 1;\n> const b = 2;\n> ```\n",
      );
      expect(extractRoughdraftReviewIndex(moved).items).toMatchObject([
        { id: "c1", anchorText: "1; const b", anchorLine: 2 },
      ]);
    });

    it.each([
      ["a plain fence", ""],
      ["a fence in a quote", "> "],
    ])("keeps the paragraphs of a comment and its reply when moved out of %s", (_, prefix) => {
      const at = "2026-04-28T12:00:00.000Z";
      const markdown =
        `\`\`\`ts\n{==open==}{>>One.\n\nTwo.<<}{id="c1" by="user" at="${at}"}{>>Three.\n\nFour.<<}{id="c2" by="AI" at="${at}" re="c1"}(b);\n\`\`\`\n`.replace(
          /^(?=.|\n.)/gm,
          prefix,
        );

      expect(findCommentsInCode(markdown)).toMatchObject([
        { id: "c1", text: "One.\n\nTwo." },
      ]);
      const moved = moveCommentOutOfCode(markdown, "c1");

      expect(moved).toContain(
        `\n${prefix}{>>One.&NewLine;&NewLine;Two.<<}{id="c1"`,
      );
      expect(moved).toContain("}{>>Three.&NewLine;&NewLine;Four.<<}{");
      expect(extractRoughdraftReviewIndex(moved).items).toMatchObject([
        { id: "c1", text: "One.\n\nTwo.", anchorText: "open" },
        { id: "c2", text: "Three.\n\nFour.", parentId: "c1" },
      ]);
    });

    it("is listed for the reader, and isn't feedback", () => {
      const markdown = fence(`open(a);\n${mark("c1")}(b);`);

      expect(findCommentsInCode(markdown)).toEqual([
        { id: "c1", ids: ["c1"], text: "Why c1?", code: "open" },
      ]);
      expect(extractRoughdraftReviewIndex(markdown).items).toEqual([]);
    });

    it.each([
      ["without details", fence("{==open==}{>>Why?<<}{#c1}")],
      ["in Markdown", fence(mark("c1"), "markdown")],
      ["that repeats an id", fence(mark("c1")) + fence(mark("c1"))],
      ["with the id of real feedback", `${mark("c1")}\n\n${fence(mark("c1"))}`],
    ])("isn't listed when it's an example %s", (_, markdown) => {
      expect(findCommentsInCode(markdown)).toEqual([]);
      expect(moveCommentOutOfCode(markdown, "c1")).toBe(markdown);
    });

    it("moves only the one the reader picked", () => {
      const code = `${mark("c1")}(a);\n${mark("c2")}(b);`;
      const moved = moveCommentOutOfCode(`${fence(code)}Next.\n`, "c2");

      expect(moved).toBe(
        `${fence(`${mark("c1")}(a);\nopen(b);`)}\n${mark("c2", ' quote="open" occurrence="2"').replace("{==open==}", "")}\n\nNext.\n`,
      );
      expect(findCommentsInCode(moved).map(({ id }) => id)).toEqual(["c1"]);
      expect(
        extractRoughdraftReviewIndex(moved).items.map(({ id }) => id),
      ).toEqual(["c2"]);
    });

    describe.each([
      [
        "inline",
        (id: string) => `{id="${id}" by="user" at="2026-04-28T12:00:00.000Z"}`,
        "",
      ],
      [
        "in endmatter",
        (id: string) => `{#${id}}`,
        '\n---\ncomments:\n  c1:\n    by: user\n    at: "2026-04-28T12:00:00.000Z"\n  c2:\n    by: user\n    at: "2026-04-28T12:00:00.000Z"\n',
      ],
    ])("on the same word on two lines, with details %s", (_, details, endmatter) => {
      const markdown = `# Guide\n\n${fence(
        `{==const==}{>>Why const?<<}${details("c1")} a = 1;\n{==const==}{>>Why again?<<}${details("c2")} b = 2;`,
      )}\nDone.\n${endmatter}`;
      const linesById = (moved: string) =>
        Object.fromEntries(
          extractRoughdraftReviewIndex(moved).items.map((item) => [
            item.id,
            item.anchorLine,
          ]),
        );

      it.each([
        ["c1", "c2"],
        ["c2", "c1"],
      ])("keeps each on its line when %s is moved before %s", (first, second) => {
        const moved = [first, second].reduce(moveCommentOutOfCode, markdown);

        expect(moved).toContain(fence("const a = 1;\nconst b = 2;"));
        expect(linesById(moved)).toEqual({ c1: 4, c2: 5 });
      });

      it("finds the second one's line while the first is still in the code", () => {
        expect(linesById(moveCommentOutOfCode(markdown, "c2"))).toEqual({
          c2: 5,
        });
      });
    });

    it("keeps its id free for when it's moved", () => {
      expect(nextRoughdraftCommentId(fence(mark("c1")))).toBe("c2");
    });
  });

  it("uses only the final YAML block as Roughdraft endmatter", () => {
    const index = extractRoughdraftReviewIndex(
      [
        "Intro",
        "",
        "---",
        "",
        "Please revisit {==this sentence==}{>>Needs a source.<<}{#c1}.",
        "",
        "---",
        "comments:",
        "  c1:",
        "    by: user",
        '    at: "2026-04-28T12:00:00.000Z"',
        "",
      ].join("\n"),
    );

    expect(index.items).toHaveLength(1);
    expect(index.items[0]).toMatchObject({
      id: "c1",
      author: "user",
    });
  });
});

describe("RFM mutation helpers", () => {
  it("appends a reply without rewriting unrelated Markdown", () => {
    const markdown =
      '# Plan\n\nKeep {==this claim==}{>>Needs proof<<}{id="c1" by="user" at="2026-04-28T12:00:00.000Z"} as written.\n';

    const updated = appendRoughdraftReply(markdown, {
      parentId: "c1",
      id: "c2",
      author: "AI",
      at: "2026-04-28T12:10:00.000Z",
      message: "Added a citation in the next paragraph.",
    });

    expect(updated).toBe(
      '# Plan\n\nKeep {==this claim==}{>>Needs proof<<}{id="c1" by="user" at="2026-04-28T12:00:00.000Z"}{>>Added a citation in the next paragraph.<<}{id="c2" by="AI" at="2026-04-28T12:10:00.000Z" re="c1"} as written.\n',
    );
  });

  it("appends a reply to YAML endmatter without adding inline reply markup", () => {
    const markdown = [
      "# Plan",
      "",
      "Keep {==this claim==}{>>Needs proof<<}{#c1} as written.",
      "",
      "---",
      "workflow:",
      "  owner: editorial",
      "comments:",
      "  c1:",
      "    by: user",
      '    at: "2026-04-28T12:00:00.000Z"',
      "",
    ].join("\n");

    const updated = appendRoughdraftReply(markdown, {
      parentId: "c1",
      id: "c2",
      author: "AI",
      at: "2026-04-28T12:10:00.000Z",
      message: "Added a citation in the next paragraph.",
    });

    expect(updated).not.toContain("{>>Added a citation");
    expect(updated).toContain("workflow:\n  owner: editorial");
    expect(updated).toContain("body: Added a citation in the next paragraph.");
    expect(extractRoughdraftReviewIndex(updated).items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "c2",
          kind: "reply",
          parentId: "c1",
        }),
      ]),
    );
  });

  it("appends a document-level comment to YAML endmatter with the next comment id", () => {
    const output = appendRoughdraftDocumentComment(
      [
        "# Draft",
        "",
        "Needs {==support==}{>>Add a source<<}{#c1}.",
        "",
        "---",
        "comments:",
        "  c1:",
        "    by: user",
        '    at: "2026-04-28T12:00:00.000Z"',
        "workflow:",
        "  owner: editorial",
        "",
      ].join("\n"),
      {
        message: "Please address the risk section.",
        author: "user",
        at: "2026-05-24T12:00:00.000Z",
      },
    );

    expect(output).toContain("workflow:\n  owner: editorial");
    expect(output).toContain("  c2:");
    expect(output).toContain("    body: Please address the risk section.");
    expect(output).toContain("    by: user");
    expect(output).toContain("    at: 2026-05-24T12:00:00.000Z");
  });

  it("keeps an existing YAML reply to an inline-attribute comment when adding a document-level comment", () => {
    const updated = appendRoughdraftDocumentComment(
      [
        'Cap at {==five cards==}{>>Why five?<<}{id="c1" by="user" at="2026-12-28T10:00:00.000Z"} per room.',
        "",
        "---",
        "comments:",
        "  c2:",
        "    body: Agreed, now three.",
        "    by: AI",
        '    at: "2026-12-28T10:05:00.000Z"',
        "    re: c1",
        "",
      ].join("\n"),
      {
        message: "Looks good overall.",
        author: "user",
        at: "2026-12-28T11:00:00.000Z",
      },
    );

    expect(
      extractRoughdraftReviewIndex(updated).items.map((item) => item.text),
    ).toEqual(["Why five?", "Agreed, now three.", "Looks good overall."]);
  });

  it.each([
    { parentId: "c1", parent: "a whole-document comment" },
    { parentId: "c2", parent: "a reply under a whole-document comment" },
  ])("keeps a reply to $parent out of the document text", ({ parentId }) => {
    const body = "# Draft\n\nThe last paragraph.\n";
    const markdown = [
      `${body}`,
      "---",
      "comments:",
      "  c1:",
      "    body: Please address the risk section.",
      "    by: user",
      '    at: "2026-05-24T12:00:00.000Z"',
      "  c2:",
      "    body: Which risk?",
      "    by: AI",
      '    at: "2026-05-24T12:01:00.000Z"',
      "    re: c1",
      "",
    ].join("\n");

    const updated = appendRoughdraftReply(markdown, {
      parentId,
      message: "Added a section on it.",
    });

    expect(updated.slice(0, updated.indexOf("---"))).toBe(`${body}\n`);
    expect(extractRoughdraftReviewIndex(updated).items).toMatchObject([
      { id: "c1" },
      { id: "c2" },
      { id: "c3", parentId, text: "Added a section on it." },
    ]);
  });

  it.each([
    ["a comment", "{>>Needs proof<<}", ""],
    ["a comment inside a highlight", "{=={++a++}{>>Needs proof<<}", " b==}"],
  ])("keeps a reply to %s whole when it quotes review markup", (_name, comment, after) => {
    const message = "Write {==a==}{>>b<<}, {++c++}, {--d--} or {~~e~>f~~}.";
    const details = 'id="c1" by="user" at="2026-04-28T12:00:00.000Z"';

    const updated = appendRoughdraftReply(
      `${comment}{${details}}${after} The rest.\n`,
      { parentId: "c1", message },
    );

    expect(
      extractRoughdraftReviewIndex(updated).items.find(
        ({ parentId }) => parentId === "c1",
      ),
    ).toMatchObject({ id: "c2", text: message });
    expect(updated).toMatch(/ The rest\.\n$/);
  });

  describe("picking an id", () => {
    const at = "2026-04-28T12:00:00.000Z";

    it.each([
      ["the largest exact number", "c9007199254740991", "c9007199254740992"],
      ["a number past it", "c9007199254740992", "c9007199254740993"],
      ["another kind of id", "c1x", "c1"],
    ])("counts on from %s", (_name, id, next) => {
      expect(
        nextRoughdraftCommentId(`{>>One<<}{id="${id}" by="user" at="${at}"}\n`),
      ).toBe(next);
    });

    it("passes over ids that only the YAML still has", () => {
      const markdown = `Text {==a==}{>>One<<}{#c1}.\n\n---\ncomments:\n  c1: { by: user, at: "${at}" }\n  c2: { by: user, at: "${at}" }\nsuggestions:\n  c3: { by: user, at: "${at}" }\n`;

      expect(nextRoughdraftCommentId(markdown)).toBe("c4");
    });

    it("refuses an id that is in use, rather than replace its comment", () => {
      const markdown = appendRoughdraftDocumentComment("Text.\n", {
        message: "First",
      });

      expect(() =>
        appendRoughdraftDocumentComment(markdown, { message: "x", id: "c1" }),
      ).toThrow("The id c1 is already in use");
      expect(() =>
        appendRoughdraftReply(markdown, {
          parentId: "c1",
          message: "x",
          id: "c1",
        }),
      ).toThrow("The id c1 is already in use");
    });
  });

  describe("when a reply would break the text around an inline comment", () => {
    const at = "2026-04-28T12:00:00.000Z";
    it.each([
      "First paragraph.\n\nSecond paragraph.",
      "Use a | b.",
    ])("leaves the paragraph or table row around an inline comment whole for %j", (message) => {
      const body = `| Plan | {==Friday==}{>>Why?<<}{id="c1" by="user" at="${at}"} |\n`;

      const updated = appendRoughdraftReply(body, { parentId: "c1", message });

      expect(updated.startsWith(`${body}\n---\n`)).toBe(true);
      expect(extractRoughdraftReviewIndex(updated).items.at(-1)).toMatchObject({
        parentId: "c1",
        text: message,
      });
    });
  });

  it("keeps the paragraphs of a reply written beside a comment", () => {
    const updated = appendRoughdraftReply(
      "Ship {>>Why?<<}{@id:c1;by:user@}.\n",
      {
        parentId: "c1",
        message: "One.\n\nTwo.",
      },
    );

    expect(updated).toContain("{>>One.&NewLine;&NewLine;Two.<<}");
    expect(extractRoughdraftReviewIndex(updated).items.at(-1)).toMatchObject({
      parentId: "c1",
      text: "One.\n\nTwo.",
    });
  });

  it("keeps replies to an inline comment in the order they were written", () => {
    const markdown =
      'Ship {>>Why?<<}{id="c1" by="user" at="2026-04-28T12:00:00.000Z"}.\n';

    const updated = ["One.\n\nMore.", "Two."].reduce(
      (current, message) =>
        appendRoughdraftReply(current, { parentId: "c1", message }),
      markdown,
    );

    expect(
      extractRoughdraftReviewIndex(updated).items.map((item) => item.text),
    ).toEqual(["Why?", "One.\n\nMore.", "Two."]);
  });

  it("keeps everything after a divider when the document has no review YAML yet", () => {
    const markdown =
      "# Plan {#plan}\n\nIntro.\n\n---\n\n## Risks: ours {#risks}\n\nOne: cost: high.\n";

    const updated = appendRoughdraftDocumentComment(markdown, {
      message: "Looks good.",
    });

    expect(updated.startsWith(`${markdown}\n---\n`)).toBe(true);
  });

  it("refuses a reply when the comment's YAML details are missing or broken", () => {
    const markdown =
      'Ship {==it==}{>>Why?<<}{#c1}.\n\n---\ncomments:\n  c1: { by: "user\n';

    expect(() =>
      appendRoughdraftReply(markdown, { parentId: "c1", message: "Done." }),
    ).toThrow(/c1 has no readable details/);
  });

  it("rejects an empty reply", () => {
    expect(() =>
      appendRoughdraftReply("{>>Why?<<}{#c1}", {
        parentId: "c1",
        message: " \n",
      }),
    ).toThrow(/Reply text is empty/);
  });

  it.each([
    ["comment", "{==Friday==}{>>Why?<<}", "c1"],
    ["suggestion", "{~~Friday~>Monday~~}", "s1"],
  ])("keeps a table row whole when a %s in it is resolved with a pipe in the summary", (_, markup, id) => {
    const at = "2026-04-28T12:00:00.000Z";
    const row = (details: string) =>
      `| Phase | Date |\n| --- | --- |\n| Launch | ${markup}${details} |\n`;

    const updated = markRoughdraftResolved(
      row(`{id="${id}" by="user" at="${at}"}`),
      { targetId: id, summary: "Use Friday | Monday" },
    );

    expect(updated.startsWith(`${row(`{#${id}}`)}\n---\n`)).toBe(true);
    expect(updated).toContain("resolved: Use Friday | Monday");
    expect(extractRoughdraftReviewIndex(updated)).toMatchObject({
      diagnostics: [],
      items: [{ id, author: "user", createdAt: at, status: "resolved" }],
    });
  });

  it("leaves YAML that isn't review data alone when details move out of a table", () => {
    const markdown =
      '| {>>Why?<<}{id="c1" by="user" at="2026-04-28T12:00:00.000Z"} | b |\n| --- | --- |\n\n---\ncomments:\n  policy: { owner: Sam }\n';

    const updated = markRoughdraftResolved(markdown, {
      targetId: "c1",
      summary: "a | b",
    });

    expect(updated).toContain("  policy: { owner: Sam }\n");
  });

  it("keeps a table row whole when a reply's author has a pipe in their name", () => {
    const body =
      '| {>>Why?<<}{id="c1" by="user" at="2026-04-28T12:00:00.000Z"} | b |\n| --- | --- |\n';

    const updated = appendRoughdraftReply(body, {
      parentId: "c1",
      message: "Done",
      author: "Claude | QA",
    });

    expect(updated.startsWith(`${body}\n---\n`)).toBe(true);
  });

  it("keeps a resolution summary on one line so the comment stays readable", () => {
    const markdown =
      'Ship {>>Why?<<}{id="c1" by="user" at="2026-04-28T12:00:00.000Z"}.\n';

    const updated = markRoughdraftResolved(markdown, {
      targetId: "c1",
      summary: "Moved it.\nSee step 2.",
    });

    expect(updated).toContain('resolved="Moved it. See step 2."');
    expect(extractRoughdraftReviewIndex(updated).items).toMatchObject([
      { id: "c1", status: "resolved" },
    ]);
  });

  describe("when the thread is resolved", () => {
    const at = "2026-04-28T12:00:00.000Z";
    const threads = {
      inline: `Check {==this==}{>>Why?<<}{id="c1" by="user" at="${at}" status="resolved"}{>>Fixed.<<}{id="c2" by="AI" at="${at}" re="c1"}.\n`,
      YAML: [
        "Check {==this==}{>>Why?<<}{#c1}.",
        "",
        "---",
        "comments:",
        `  c1: { by: user, at: "${at}", status: resolved }`,
        `  c2: { body: Fixed., by: AI, at: "${at}", re: c1 }`,
        "",
      ].join("\n"),
    };

    it.each([
      ["inline", "c1"],
      ["inline", "c2"],
      ["YAML", "c1"],
      ["YAML", "c2"],
    ] as const)("rejects a reply in a thread with %s details to %s until it is reopened", (format, parentId) => {
      const reply = { parentId, message: "One more question?" };

      expect(() => appendRoughdraftReply(threads[format], reply)).toThrow(
        /Thread c1 is resolved.*Reopen it first/,
      );

      const reopened = threads[format].replace(
        / status="resolved"|, status: resolved/,
        "",
      );
      expect(
        extractRoughdraftReviewIndex(
          appendRoughdraftReply(reopened, reply),
        ).items.find((item) => item.text === reply.message)?.status,
      ).toBeNull();
    });

    it("still takes replies when only one reply in it was resolved", () => {
      const markdown = `{>>Why?<<}{id="c1" by="user" at="${at}"}{>>Fixed.<<}{id="c2" by="AI" at="${at}" re="c1" status="resolved"}\n`;

      expect(
        appendRoughdraftReply(markdown, { parentId: "c2", message: "More?" }),
      ).toContain("{>>More?<<}");
    });
  });

  it("marks a target resolved without changing unrelated markup", () => {
    const markdown =
      'Add {++one example++}{id="s1" by="AI" at="2026-04-28T12:05:00.000Z"} and keep {>>open question<<}{id="c1" by="user" at="2026-04-28T12:06:00.000Z"}.\n';

    const updated = markRoughdraftResolved(markdown, {
      targetId: "s1",
      summary: "Accepted in draft.",
    });

    expect(updated).toBe(
      'Add {++one example++}{id="s1" by="AI" at="2026-04-28T12:05:00.000Z" status="resolved" resolved="Accepted in draft."} and keep {>>open question<<}{id="c1" by="user" at="2026-04-28T12:06:00.000Z"}.\n',
    );
  });

  it("settles the replies in a thread along with the comment it starts from", () => {
    const markdown = [
      "Check {==this==}{>>Why?<<}{#c1} and {==that==}{>>Sure?<<}{#c4}.",
      "",
      "---",
      "comments:",
      "  c1: { by: user, at: '2026-04-28T12:00:00.000Z' }",
      "  c2: { body: Fixed., by: AI, at: '2026-04-28T12:01:00.000Z', re: c1 }",
      "  c3: { body: Thanks., by: user, at: '2026-04-28T12:02:00.000Z', re: c2 }",
      "  c4: { by: user, at: '2026-04-28T12:03:00.000Z' }",
      "  c5: { body: Looking., by: AI, at: '2026-04-28T12:04:00.000Z', re: c4 }",
      "",
    ].join("\n");

    const index = extractRoughdraftReviewIndex(
      markRoughdraftResolved(markdown, { targetId: "c1" }),
    );

    expect(
      index.items
        .filter((item) => item.status !== "resolved")
        .map((item) => item.id),
    ).toEqual(["c4", "c5"]);
    expect(index.summary.unresolved).toBe(2);
  });

  it("marks an endmatter-backed target resolved in YAML", () => {
    const markdown = [
      "Add {++one example++}{#s1}.",
      "",
      "---",
      "workflow:",
      "  owner: editorial",
      "suggestions:",
      "  s1:",
      "    by: AI",
      '    at: "2026-04-28T12:05:00.000Z"',
      "",
    ].join("\n");

    const updated = markRoughdraftResolved(markdown, {
      targetId: "s1",
      summary: "Accepted in draft.",
    });

    expect(updated).toContain("status: resolved");
    expect(updated).toContain("resolved: Accepted in draft.");
    expect(updated).toContain("workflow:\n  owner: editorial");
    expect(extractRoughdraftReviewIndex(updated).items[0]).toMatchObject({
      id: "s1",
      status: "resolved",
    });
  });
});
