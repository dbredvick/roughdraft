import { getSchema, type JSONContent } from "@tiptap/core";
import { Transform } from "@tiptap/pm/transform";
import { describe, expect, it } from "vitest";
import {
  type CriticChangeKind,
  createCriticChange,
  createCriticComment,
  criticMarkdownToEditorState,
  editorStateToCriticMarkdown,
} from "./critic-markup";
import { createEditorExtensions } from "./editor-extensions";
import type { MarkdownOptions } from "./markdown";
import { createSourcePreservingSerializer } from "./source-preserving-markdown";
import { extractRoughdraftReviewIndex } from "../../rfm/src/index";

/** Opens `source`, lets `edit` change the editor's document, and saves it. */
function save(
  source: string,
  edit: (doc: JSONContent) => void = () => {},
  options?: MarkdownOptions,
) {
  const original = criticMarkdownToEditorState(source, options);
  const doc = structuredClone(original.doc);
  edit(doc);
  return createSourcePreservingSerializer(source, original)(
    doc,
    original.comments,
  );
}

function replaceText(from: string, to: string) {
  const visit = (node: JSONContent) => {
    if (node.text) node.text = node.text.replace(from, to);
    node.content?.forEach(visit);
  };
  return visit;
}

/** Selects `text` and comments on it, or suggests replacing it. */
function saveWithFeedbackAndMetadata(
  source: string,
  text: string,
  replacement?: string,
  content = "Why?",
): string {
  const original = criticMarkdownToEditorState(source);
  // A selection can cross several escape marks within a single word.
  const schema = getSchema(createEditorExtensions(""));
  const edit = new Transform(schema.nodeFromJSON(original.doc));
  edit.doc.descendants((node, pos) => {
    if (!node.isTextblock) return;
    // Count an image as one character, as positions in the document do.
    const index = node
      .textBetween(0, node.content.size, "", "\ufffc")
      .indexOf(text);
    if (index < 0) return;
    const from = pos + 1 + index;
    const to = from + text.length;
    if (replacement) {
      const change = createCriticChange("substitution-old");
      edit.addMark(from, to, schema.mark("criticChange", change));
      edit.insert(
        to,
        schema.text(replacement, [
          schema.mark("criticChange", { ...change, kind: "substitution-new" }),
        ]),
      );
    } else {
      edit.addMark(from, to, schema.mark("commentRef", { commentIds: ["c1"] }));
    }
  });
  const doc = edit.doc.toJSON();
  const comment = createCriticComment({ id: "c1", content });
  return createSourcePreservingSerializer(source, original)(
    doc,
    replacement
      ? original.comments
      : new Map([...original.comments, ["c1", comment]]),
  );
}

function saveWithFeedback(
  source: string,
  text: string,
  replacement?: string,
  content?: string,
) {
  return saveWithFeedbackAndMetadata(
    source,
    text,
    replacement,
    content,
  ).replace(/\{id="[cs]1"[^}]*\}/, "");
}

const textOf = (node: JSONContent): string =>
  node.text ?? node.content?.map(textOf).join("") ?? "";

const paragraph = (text: string): JSONContent => ({
  type: "paragraph",
  content: [{ type: "text", text }],
});

/** Formatting the editor would otherwise rewrite in every section. */
const authored = `---
title:   Plan
---

Plan
====

Wrapped by hand
at a narrow width, with 2 \\* 3 and __bold__.

* Alpha
* Beta

## Rooms

| Room | Seats |
|------|:-----:|
| Blue | 4 |

***

Last words.
`;

describe("saving rich text over the author's Markdown", () => {
  it("returns the file untouched when nothing was edited", () => {
    expect(save(authored)).toBe(authored);
  });

  it.each([
    [
      "tables with pipes in their cells",
      "Hi.\n\n|a|b|\n|---|---|\n|`1 | 2`|3 \\| 4|\n|5|6|7|\n\nBye.\n",
    ],
    [
      "indented text under list items",
      "Hi.\n\n- One\n\n    More on one.\n\n- Two\n\n        code\n\nBye.\n",
    ],
    [
      "HTML comments and details blocks",
      "Hi.\n<!-- note -->\n<details>\n<summary>S</summary>\n\n**x**\n</details>\n\n- One\n  <!-- in a list -->\n\nBye.\n",
    ],
  ])("keeps %s while the reader edits elsewhere", (_name, source) => {
    expect(save(source)).toBe(source);
    expect(save(source, replaceText("Bye.", "Done."))).toBe(
      source.replace("Bye.", "Done."),
    );
  });

  it.each([
    [
      "with its tags on one line",
      "<details><summary>S</summary>\n\n* One\n* Two\n\nLunch\n</details>\n",
    ],
    [
      "without blank lines",
      "<details>\n<summary>S</summary>\nLunch\n</details>\n",
    ],
    [
      "with indented tags",
      "  <details>\n    <summary>\n      <b>S</b>\n    </summary>\n\n## Lunch\n\n__Last.__\n\n  </details>\n",
    ],
  ])("changes only the edited line in a details block %s", (_name, block) => {
    const source = `Hi.\n\n${block}\nBye.\n`;

    expect(save(source)).toBe(source);
    expect(save(source, replaceText("Lunch", "Dinner"))).toBe(
      source.replace("Lunch", "Dinner"),
    );
    expect(save(source, replaceText("Bye.", "Done."))).toBe(
      source.replace("Bye.", "Done."),
    );
  });

  it("keeps the author's tags when the heading of a details block is edited", () => {
    const source =
      "<details open>\n<summary><b>Costs</b> in <code>&lt;USD&gt;</code></summary>\n\n* One\n\n</details>\n";

    expect(save(source, replaceText("Costs", "Prices"))).toBe(
      source.replace("Costs", "Prices"),
    );
  });

  it("ignores the empty paragraph the editor keeps after a final table", () => {
    const source = "# T\n\nHi.\n\n|a|b|\n|---|---|\n|1|2|\n";

    expect(
      save(source, (doc) => doc.content?.push({ type: "paragraph" })),
    ).toBe(source);
  });

  it.each([
    ["LF", "\n"],
    ["CRLF", "\r\n"],
  ])("starts the body below frontmatter that ends the file, with %s", (_name, lineBreak) => {
    const source = ["---", "title: Plan", "---"].join(lineBreak);

    expect(save(source)).toBe(source);
    expect(
      save(source, (doc) => {
        doc.content = [paragraph("Ship it")];
      }),
    ).toBe(`${source}${lineBreak}Ship it${lineBreak}`);
  });

  it("edits a details heading without its wrapper's tag", () => {
    const source =
      '<details>\n<summary><b title="1 > 0">Costs</b></summary>\n\nLunch\n\n</details>\n';

    expect(save(source, replaceText("Costs", "Prices"))).toBe(
      source.replace("Costs", "Prices"),
    );
    expect(criticMarkdownToEditorState(source).doc).toMatchObject({
      content: [{ content: [{ content: [{ text: "Costs" }] }, {}] }],
    });
  });

  it.each([
    ["Last words.", "Final words."],
    ["Rooms", "Our rooms"],
  ])("changes only the edited line: %s", (from, to) => {
    expect(save(authored, replaceText(from, to))).toBe(
      authored.replace(from, to),
    );
  });

  it("preserves backslash escapes and HTML entities on the edited line", () => {
    const source = "Ship \\<kbd> &lt;b&gt; 2 \\* 3 \\* 4\n";

    expect(save(source, replaceText("Ship", "Send"))).toBe(
      source.replace("Ship", "Send"),
    );
  });

  it("preserves existing escapes beside newly typed Markdown", () => {
    const source = "Ship \\<kbd> &lt;b&gt; \\*now\\*&#32;\n";
    expect(save(source, replaceText("Ship", "Send **x**"))).toBe(
      source.replace("Ship", "Send **x**"),
    );
  });

  it("keeps repeated escapes and entity spellings inside formatting", () => {
    const source = "Ship **\\*\\*now\\*\\* &amp; &#60;b&#x3E;**&nbsp;today\n";
    expect(save(source, replaceText("now", "soon"))).toBe(
      source.replace("now", "soon"),
    );
  });

  it("keeps escaped brackets in a link label and an extra encoded space", () => {
    const source = "Ship &#32;[\\[draft\\]](https://example.com)\n";
    expect(save(source, replaceText("Ship", "Send"))).toBe(
      source.replace("Ship", "Send"),
    );
  });

  it.each([
    ["Ship now&#32;", "Send now "],
    ["Ship now&#x20;", "Send now "],
    ["Ship &#32; now", "Send   now"],
    ["&#32;Ship&#32;&#32;", " Send  "],
  ])("keeps encoded spaces and adjacent plain spaces when editing %s", (line, visible) => {
    const source = `${line}\n`;
    const saved = save(source, replaceText("Ship", "Send"));
    expect(saved).toBe(source.replace("Ship", "Send"));
    expect(textOf(criticMarkdownToEditorState(saved).doc)).toBe(visible);
  });

  it("does not restore a literal the reader replaced", () => {
    const source = "Ship &lt; or \\* today\n";
    expect(save(source, replaceText("<", "less than"))).toBe(
      "Ship less than or \\* today\n",
    );
  });

  it("does not substitute arbitrary source from an inline HTML attribute", () => {
    const source = 'Ship <span data-markdown-escape="other">visible</span>\n';
    const saved = save(source, replaceText("Ship", "Send"));
    expect(textOf(criticMarkdownToEditorState(saved).doc)).toBe("Send visible");
    expect(saved).toBe(source.replace("Ship", "Send"));
  });

  it("leaves newly typed Markdown and ordinary punctuation unescaped", () => {
    const source = "Ship A & B, 2 * 3, foo_bar and 1 < 2.\n";
    expect(save(source, replaceText("Ship", "Send **x**"))).toBe(
      source.replace("Ship", "Send **x**"),
    );
  });

  it.each([
    ["linked and bold code", "Ship [`pnpm test`](https://a.b) and **`x`**.\n"],
    ["italic and struck code", "Ship _`x`_ and ~~`y`~~.\n"],
    ["a linked image", "[![badge](./b.png)](https://a.b) Ship\n"],
    ["an image mid-line", "Ship ![logo](./l.png) today.\n"],
    ["an image in a list item", "- Ship ![logo](./l.png) today\n- Two\n"],
    [
      "an image in a table cell",
      "| One | Two |\n| --- | --- |\n| Ship ![logo](./l.png) | 200 |\n",
    ],
    [
      "commented linked code",
      'Ship {==[`x`](https://a.b)==}{>>Why?<<}{id="c1" by="user" at="2026-01-01T10:00:00.000Z"} now.\n',
    ],
  ])("keeps %s when another word on the line is edited", (_name, source) => {
    expect(save(source, replaceText("Ship", "Send"))).toBe(
      source.replace("Ship", "Send"),
    );

    // Longer files are saved block by block.
    const longer = `# Plan\n\n${source}\n* Last\n`;
    expect(save(longer, replaceText("Ship", "Send"))).toBe(
      longer.replace("Ship", "Send"),
    );
  });

  it("keeps hand wrapping and emphasis when one word in the paragraph changes", () => {
    const source = "Compare *x* with __y__\nbefore publishing the draft.\n";

    expect(save(source, replaceText("draft", "report"))).toBe(
      source.replace("draft", "report"),
    );
  });

  it("keeps the wrapping around edits on both sides of an emphasized word", () => {
    const source =
      "# Notes\nCheck the first\n*version* and the last\nversion.\n";

    expect(
      save(source, (doc) => {
        replaceText("first", "early")(doc);
        replaceText("last", "final")(doc);
      }),
    ).toBe(source.replace("first", "early").replace("last", "final"));
  });

  it("preserves a wrapped paragraph in a Windows file with review metadata", () => {
    const source = `# Review

Compare *x* with __y__
before publishing.

---
comments:
  c1:
    body: Looks good.
    by: AI
    at: "2026-12-28T10:00:00.000Z"
`.replaceAll("\n", "\r\n");

    expect(save(source, replaceText("before", "after"))).toBe(
      source.replace("before", "after"),
    );
  });

  it("drops a wrap that would turn the edited text into a list", () => {
    const source = "The score is\nminus five.\n";
    expect(save(source, replaceText("minus", "-"))).toBe(
      "The score is - five.\n",
    );
  });

  it("keeps a wrap and both emphasis styles around a suggested replacement", () => {
    const source = "Compare *x* with __y__\nbefore publishing the draft.\n";

    expect(saveWithFeedback(source, "draft", "report")).toBe(
      source.replace("draft", "{~~draft~>report~~}"),
    );
  });

  it("keeps the rest of the file when a table cell is edited", () => {
    const saved = save(authored, replaceText("Blue", "Green"));
    const [before, after] = authored.split(/\| Room[\s\S]*4 \|\n/);

    expect(saved.startsWith(before ?? "")).toBe(true);
    expect(saved.endsWith(after ?? "")).toBe(true);
    expect(saved).toMatch(/^\| Green \| +4 +\|$/m);
  });

  it.each([
    ["paragraph", "Use &lt;Button&gt; here, first.\n"],
    ["paragraph with a backslash", "Use \\<Button> here, first.\n"],
    [
      "table cell",
      "| Part | Note |\n| --- | --- |\n| &lt;Button&gt; here | first |\n",
    ],
    ["heading", "## Use &lt;Button&gt; here, first\n"],
  ])("keeps an escaped tag as text when its %s is edited", (_name, source) => {
    const saved = save(source, replaceText("here", "there"));

    expect.soft(saved).toBe(source.replace("here", "there"));
    expect(textOf(criticMarkdownToEditorState(saved).doc)).toContain(
      "<Button> there",
    );
  });

  it.each([
    ["another word", "here", "Use &lt;Button&gt; {==here==}{>>Why?<<}.\n"],
    ["the tag", "<Button>", "Use {==&lt;Button&gt;==}{>>Why?<<} here.\n"],
    ["part of the tag", "<But", "Use {==&lt;But==}{>>Why?<<}ton&gt; here.\n"],
  ])("keeps an escaped tag when commenting on %s", (_name, text, expected) => {
    const saved = saveWithFeedback("Use &lt;Button&gt; here.\n", text);

    expect.soft(saved).toBe(expected);
    const reopened = criticMarkdownToEditorState(saved);
    expect(textOf(reopened.doc)).toBe("Use <Button> here.");
    expect(reopened.comments.size).toBe(1);
  });

  it("keeps the rest of the file when a suggestion is made on such a line", () => {
    const source =
      "# T\n\nUse &lt;Button&gt; here, first.\n\n* Then \\<Card>\n";

    expect(saveWithFeedback(source, "first", "last")).toBe(
      source.replace("first", "{~~first~>last~~}"),
    );
  });

  it("keeps an escaped tag on a line whose review details are in YAML", () => {
    const source = `# T

* Use &lt;Button&gt; {++here++}{#s1}, first \\*.

End.

---
suggestions:
  s1:
    by: AI
    at: "2026-12-28T10:00:00.000Z"
`;

    expect(save(source, replaceText("first", "last"))).toBe(
      source.replace("first", "last"),
    );
  });

  it("keeps everything else on an edited line as the author wrote it", () => {
    const source =
      "Use `<A>`, 2 \\* 3, __bold__, <https://a.b>, <kbd>K</kbd>, a < b\nand &lt;B&gt; now.\n";

    expect(save(source, replaceText("now", "later"))).toBe(
      source.replace("now", "later"),
    );
  });

  it.each([
    ["bold", "a < b **x** y > z", ["a < b ", "bold: x", " y > z"]],
    ["italic", "a < b _x_ y > z", ["a < b ", "italic: x", " y > z"]],
    ["no spaces", "5<6 **x** > 3", ["5<6 ", "bold: x", " > 3"]],
    [
      "a later comment",
      'a < b **x** {==y==}{>>Why?<<}{id="c1" by="user" at="2026-12-28T10:00:00.000Z"}',
      ["a < b ", "bold: x", " ", "commentRef: y"],
    ],
  ])("shows formatting between a bare < and a later >: %s", (_name, line, shown) => {
    const { doc } = criticMarkdownToEditorState(line);
    const pieces = doc.content?.[0].content?.map((node) =>
      [...(node.marks ?? []).map((mark) => mark.type), node.text].join(": "),
    );

    expect(pieces).toEqual(shown);
  });

  it.each([
    ["bold", "a < b __x__ word\n"],
    ["bold and escaped asterisks", "a < b __x__ \\*\\*y\\*\\* word\n"],
    ["only escaped asterisks", "a < b \\*\\*x\\*\\* word\n"],
    ["italic in a list item", "* a < b _x_ word\n* Two\n"],
    [
      "bold after an existing comment",
      'a < b {==here==}{>>When?<<}{id="c9" by="user" at="2026-12-28T10:00:00.000Z"} __x__ word\n',
    ],
  ])("changes only the reviewed word on a line with a bare < and %s", (_name, source) => {
    expect
      .soft(saveWithFeedback(source, "word"))
      .toBe(source.replace("word", "{==word==}{>>Why?<<}"));
    expect
      .soft(saveWithFeedback(source, "word", "term"))
      .toBe(source.replace("word", "{~~word~>term~~}"));
  });

  it("shows a checkbox for a task that has no text yet", () => {
    const source = "* [x] Ship\n* [ ] \n* [ ] Rest\n";
    const tasks = criticMarkdownToEditorState(source).doc.content?.[0];

    expect(tasks?.content?.map((task) => task.attrs?.checked)).toEqual([
      true,
      false,
      false,
    ]);
    expect(tasks?.content?.map(textOf)).toEqual(["Ship", "", "Rest"]);
    expect(save(source, replaceText("Rest", "Sleep"))).toBe(
      source.replace("Rest", "Sleep"),
    );
  });

  it.each([
    ["indented code right above text", "    open();\nThen rest.\n", "open();"],
    ["fenced code", "```\nopen();\n```\n", "open();"],
    [
      "fenced code ending in a blank line",
      "```\nopen();\n\n```\n",
      "open();\n",
    ],
  ])("shows no extra line at the end of %s", (_name, source, code) => {
    const [block] = criticMarkdownToEditorState(source).doc.content ?? [];

    expect(block?.type).toBe("codeBlock");
    expect(textOf(block ?? {})).toBe(code);
  });

  it("keeps hand-wrapped lines in an edited paragraph under a heading", () => {
    const source = "## `c` \\*\n\nOne &lt;B&gt; two\nthree four.\n\nEnd.\n";

    expect(save(source, replaceText("three", "3"))).toBe(
      source.replace("three", "3"),
    );
  });

  it.each([
    [
      "its heading",
      "Costs",
      "a <Button> or </summary>",
      "a &lt;Button> or &lt;/summary>",
    ],
    [
      "its body",
      "Lunch",
      "a <Button> or </details>",
      "a \\<Button> or \\</details>",
    ],
  ])("keeps a tag typed into a details block in %s", (_name, from, typed, written) => {
    const source =
      "<details>\n<summary><b>Costs</b> in <code>a</code></summary>\n\nLunch\n\nMore.\n\n</details>\n\nBye.\n";
    const saved = save(source, replaceText(from, typed));

    // Raw HTML has no backslash escapes, and a summary is raw HTML on GitHub.
    expect(saved).toBe(source.replace(from, written));
    const shown = (markdown: string) => {
      const [details, after] =
        criticMarkdownToEditorState(markdown).doc.content ?? [];
      return [...(details?.content ?? []), after].map((node) =>
        textOf(node ?? {}),
      );
    };
    expect(shown(saved)).toEqual(
      shown(source).map((text) => text.replace(from, typed)),
    );
  });

  it("keeps an escaped tag in the summary of a details block", () => {
    const source =
      "Hi.\n\n<details>\n<summary>Use &lt;Button&gt;</summary>\n\nBody\n</details>\n";

    expect(save(source, replaceText("Hi", "Bye"))).toBe(
      source.replace("Hi", "Bye"),
    );
  });

  it.each([
    ["<Button>", "\\<Button>"],
    ["</p> and <!-- x -->", "\\</p> and \\<!-- x -->"],
    ["C:\\<dir>", "C:\\\\\\<dir>"],
    ["a < b, <3 and <- c", "a < b, <3 and <- c"],
  ])("saves typed text that reads back the same: %s", (typed, written) => {
    const saved = save("Use this.\n", replaceText("this", typed));

    expect(saved).toBe(`Use ${written}.\n`);
    expect(textOf(criticMarkdownToEditorState(saved).doc)).toBe(
      `Use ${typed}.`,
    );
  });

  it("leaves a code block exactly as written when commenting on it", () => {
    const source =
      "```tsx\n\n\tif (a <b) {\n\n\t\treturn  <Button>;\n\t}\n```\n";

    expect(saveWithFeedback(source, "return")).toBe(`${source}\n{>>Why?<<}\n`);
  });

  it("keeps one blank line around a block added after a heading", () => {
    expect(
      save("# T\n\nHi.\n", (doc) =>
        doc.content?.splice(1, 0, paragraph("New")),
      ),
    ).toBe("# T\n\nNew\n\nHi.\n");
  });

  it("closes the gap when a heading is deleted", () => {
    expect(
      save("Above.\n\n# T\n\nBelow.\n", (doc) => doc.content?.splice(1, 1)),
    ).toBe("Above.\n\nBelow.\n");
  });

  it("changes one item of a list and keeps the author's bullets", () => {
    const source = "# T\n\nIntro.\n\n* One\n\n* Two\n\n* Three\n";

    expect(save(source, replaceText("Two", "2"))).toBe(
      source.replace("Two", "2"),
    );
  });

  it("does not split a list to keep its other bullets", () => {
    const source = "# T\n\nIntro.\n\n* One\n\n* Two\n\n* Three\n";
    const saved = save(source, (doc) =>
      doc.content?.[2]?.content?.splice(1, 0, {
        type: "listItem",
        content: [paragraph("New")],
      }),
    );

    const { doc } = criticMarkdownToEditorState(saved);
    expect(doc.content).toHaveLength(3);
    expect(textOf(doc)).toBe("TIntro.OneNewTwoThree");
  });

  it("forgets a list edit that was undone", () => {
    const source = "# T\n\nIntro.\n\n* One\n\n* Two\n\n* Three\n";
    const original = criticMarkdownToEditorState(source);
    const serialize = createSourcePreservingSerializer(source, original);
    const saveWith = (from: string, to: string) => {
      const doc = structuredClone(original.doc);
      replaceText(from, to)(doc);
      return serialize(doc, original.comments);
    };

    expect(saveWith("Two", "2")).toBe(source.replace("Two", "2"));
    expect(saveWith("Two", "Two")).toBe(source);
    expect(saveWith("Intro.", "Start.")).toBe(
      source.replace("Intro.", "Start."),
    );
  });

  it.each([
    ["a comment", "Ship it <!-- ask Sam --> on Friday."],
    ["a comment before the text", "<!-- ask Sam --> Ship it on **Friday**."],
    ["a comment before a task", "- [ ] <!-- id: 4 --> Ship it"],
    ["a comment in a heading", "# Ship it <!-- ask Sam -->"],
    ["a comment over two lines", "Ship it <!-- ask\nSam --> on Friday."],
    [
      "a comment with a pipe in a table",
      "| Do | By |\n| --- | --- |\n| Ship it <!-- a \\| b --> | Friday |",
    ],
    [
      "tags with no formatting",
      "Ship it on <kbd>Friday</kbd> in H<sub>2</sub>O.",
    ],
    ["tags inside emphasis", "Ship it **on <kbd>Friday</kbd>** now."],
    ["line breaks", "Ship it<br>on<br/>\nFriday."],
    [
      "formatting tags",
      '<b class="x">Ship it</b> <u>on</u> <i>Friday</i> <code>at_noon</code>.',
    ],
    [
      "a link",
      '<a href="https://a.b/?c=1&amp;d=2" target="_blank">Ship it</a> on Friday.',
    ],
    ["a line break with > in an attribute", 'Ship it<br title="a > b">now.'],
    [
      "a comment holding a closing tag",
      "<b>Ship <!-- </b> --> it</b> on Friday.",
    ],
    [
      "an attribute holding a closing tag",
      '<b>Ship <kbd title="</b>">it</kbd></b> on Friday.',
    ],
    [
      "a tag around the same formatting in Markdown",
      'Ship it on <b class="x">**Friday**</b>, <i class="x">_noon_</i>, <s class="x">~~now~~</s>.',
    ],
    [
      "a tag inside the same formatting",
      'Ship it **on <b class="x">Friday</b> at** noon.',
    ],
    [
      "tags nested the other way round",
      'Ship it <i class="x">on <b class="y">Friday</b> at</i> noon.',
    ],
    [
      "a tag inside the same tag",
      '<b class="x">Ship it <b class="y">on Friday</b> at</b> noon.',
    ],
    [
      "a tag around a link",
      'Ship it <b class="x">on [Friday](https://a.b) at</b> noon.',
    ],
    ["a tag around code", 'Ship it <b class="x">on `Friday` at</b> noon.'],
    [
      "identical tags side by side",
      'Ship it <b class="x">Fri</b><b class="x">day</b>.',
    ],
    [
      "an empty tag and outer spaces",
      'Ship it <b class="x"></b>on<b class="x"> Friday </b>.',
    ],
    ["spaces around line breaks", 'Ship it <br title="a"> on <br> Friday.'],
    [
      "escaped tags in code",
      "Ship it in a <code>&lt;div&gt;</code> or <code>&amp;lt;</code> & go.",
    ],
    [
      "a tag around a suggestion",
      'Ship it <b class="x">on {--Friday--}{id="s1" by="user" at="2026-12-28T10:00:00.000Z"} at</b> noon.',
    ],
    ["an empty anchor", 'Ship it <a name="when"></a>on Friday.'],
    [
      "a tag around an image",
      'Ship it <a href="ci.md"><img src="./badge.svg" width="90"></a> on Friday.',
    ],
    [
      "tags around code and escapes",
      'Ship it <b class="x">`on` \\*Friday\\*</b> at <a href="a.md"><code class="y">noon</code> &amp; go</a>.',
    ],
    ["a tag with no end", "Ship it to List<string> on Friday."],
  ])("keeps %s when a word on the line is edited", (_, line) => {
    const source = `Before.\n\n${line}\n\nAfter.\n`;

    expect(save(source, replaceText("Ship", "Send"))).toBe(
      source.replace("Ship", "Send"),
    );
  });

  it.each([
    [
      "a nested tag of the same name",
      '<b class="outer">one <b class="inner">two</b> three</b>',
      ['<b class="outer">', "one", "*two*", "three", "</b>"],
    ],
    [
      "a nested tag with no end",
      "<b>one <b>two</b> three",
      ["<b>", "one", "*two*", "three"],
    ],
    [
      "a closing tag in code",
      "<b>one `</b>` two</b>",
      ["*one*", "*</b>*", "*two*"],
    ],
    [
      "an escaped closing tag",
      "<b>one \\</b> two</b>",
      ["*one*", "*<*", "*/b> two*"],
    ],
    [
      "a closing tag in a suggestion",
      '<b>one {--</b>--}{id="s1" by="user" at="2026-12-28T10:00:00.000Z"} two',
      ["<b>", "one", "</b>", "two"],
    ],
    [
      "a closing tag in a review comment",
      '<b>one {==two==}{>>use </b> here<<}{id="c1" by="user" at="2026-12-28T10:00:00.000Z"} three</b>',
      ["*one*", "*two*", "*three*"],
    ],
  ])("ends an element at its own closing tag around %s", (_, line, shown) => {
    const { doc } = criticMarkdownToEditorState(line);
    const pieces = doc.content?.[0].content?.map((node) => {
      const text = (
        node.text ?? decodeURIComponent(node.attrs?.rawHtml)
      ).trim();
      const bold = node.marks?.some((mark) => mark.type === "bold");
      return bold ? `*${text}*` : text;
    });

    expect(pieces).toEqual(shown);
  });

  it("shows the characters an author escaped in a <code> tag", () => {
    const { doc } = criticMarkdownToEditorState("<code>a &lt; b</code>");

    expect(textOf(doc)).toBe("a < b");
  });

  it("shows an image in an <a> tag as a linked image", () => {
    const { doc } = criticMarkdownToEditorState(
      '<a href="ci.md"><img src="./badge.svg"></a>',
    );

    expect(doc.content?.[0].content).toMatchObject([
      { type: "image", marks: [{ type: "link" }] },
    ]);
  });

  it.each([
    ['<a href="file.md">a <b id="tag">small change</b> here</a>', "small"],
    ['<b id="tag">a *small* change here</b>', "small change", "*small* change"],
    ["<code>one &lt; two</code>", "two"],
    ["<code>one * two</code>", "two"],
  ])("keeps a comment inside %s", (element, text, selection = text) => {
    const source = `Ship ${element}.\n`;
    const saved = saveWithFeedback(source, text);
    expect(saved).toBe(
      source.replace(selection, `{==${selection}==}{>>Why?<<}`),
    );
    const reopened = criticMarkdownToEditorState(saved);
    expect(reopened.comments.size).toBe(1);
    expect(
      reopened.doc.content?.[0].content?.map((node) => node.type),
    ).not.toContain("rawInlineHtml");
  });

  it("keeps one comment when the selection spans a whole element and plain text", () => {
    const source = 'Ship <b id="tag">one</b> now.\n';
    expect(saveWithFeedback(source, "one now")).toBe(
      'Ship {==<b id="tag">one</b> now==}{>>Why?<<}.\n',
    );
  });

  it.each([
    "x ~&gt; y",
    'x {~~a ~&gt; b~>c ~&gt; d~~}{id="s1" by="user" at="2026-12-28T10:00:00.000Z"} y',
  ])("preserves literal arrows in HTML code containing %s", (code) => {
    const source = `Ship <code>${code}</code> now.\n`;
    const { doc, comments } = criticMarkdownToEditorState(source);
    expect(editorStateToCriticMarkdown(doc, comments)).toBe(source);
  });

  it("keeps a substitution inside indented code in an HTML paragraph", () => {
    const source =
      '<p align="center"><code id="formula">\n  x * {~~a ~&gt; b~>c ~&gt; d~~}{id="s1" by="user" at="2026-12-28T10:00:00.000Z"}\n</code></p>\n';
    const { doc, comments } = criticMarkdownToEditorState(source);
    expect(textOf(doc)).toBe("x * a ~> bc ~> d");
    expect(editorStateToCriticMarkdown(doc, comments)).toBe(source);
  });

  it.each([
    'Ship <b id="tag">one two</b> now.\n',
    '<p align="center">Ship <b id="tag">one two</b> now.</p>\n',
    'Ship <b id="tag">one two</b> {++now++}{id="s1" by="user" at="2026-12-28T10:00:00.000Z"}.\n',
    'Ship two <a href="my file.md">now please</a>.\n',
    'Ship <b id="tag">one two</b> <i id="time">now please</i>.\n',
  ])("keeps one thread across HTML boundaries in %s", (source) => {
    const saved = saveWithFeedbackAndMetadata(source, "two now");
    expect(saved.match(/<[^<>]+>/g)).toEqual(source.match(/<[^<>]+>/g));
    expect(saved.match(/\{>>Why\?<<\}/g)).toHaveLength(1);

    const reopened = criticMarkdownToEditorState(saved);
    expect(reopened.comments.size).toBe(1);
    const schema = getSchema(createEditorExtensions(""));
    const edit = new Transform(schema.nodeFromJSON(reopened.doc));
    let highlighted = "";
    edit.doc.descendants((node) => {
      if (schema.marks.commentRef.isInSet(node.marks)) highlighted += node.text;
    });
    expect(highlighted).toBe("two now");
    edit.removeMark(0, edit.doc.content.size, schema.marks.commentRef);
    expect(
      createSourcePreservingSerializer(saved, reopened)(
        edit.doc.toJSON(),
        new Map(),
      ),
    ).toBe(source);
  });

  describe.each([
    ['<b id="tag">', "</b>"],
    ['<a href="my file.md">', "</a>"],
  ])("feedback inside %s", (open, close) => {
    const html = "<!-- ask Sam -->";
    const source = `Ship ${open}one ${html} two${close}.\n`;

    it("keeps the element intact when commenting on one word", () => {
      expect(saveWithFeedback(source, "one")).toBe(
        source.replace("one", "{==one==}{>>Why?<<}"),
      );
    });

    it("keeps one element through suggesting a deletion, reopening and rejecting", () => {
      const original = criticMarkdownToEditorState(source);
      const schema = getSchema(createEditorExtensions(""));
      const edit = new Transform(schema.nodeFromJSON(original.doc));
      const change = createCriticChange("deletion", {
        changeId: "s1",
        createdAt: "2026-12-28T10:00:00.000Z",
      });
      edit.doc.descendants((node, pos) => {
        if (node.type.name === "rawInlineHtml") {
          edit.addMark(
            pos,
            pos + node.nodeSize,
            schema.mark("criticChange", change),
          );
        }
      });
      const saved = createSourcePreservingSerializer(source, original)(
        edit.doc.toJSON(),
        original.comments,
      );
      expect(saved).toBe(
        source.replace(
          html,
          `{--${html}--}{id="s1" by="user" at="${change.createdAt}"}`,
        ),
      );

      const reopened = criticMarkdownToEditorState(saved);
      const reject = new Transform(schema.nodeFromJSON(reopened.doc));
      reject.removeMark(0, reject.doc.content.size, schema.marks.criticChange);
      expect(
        createSourcePreservingSerializer(saved, reopened)(
          reject.doc.toJSON(),
          reopened.comments,
        ),
      ).toBe(source);
    });
  });

  it("keeps the text between two comments editable", () => {
    const source = "<!-- a --> One.\n\nTwo.\n\n<!-- b -->\n";

    expect(save(source, replaceText("Two", "2"))).toBe(
      source.replace("Two", "2"),
    );
  });

  const screenshotTable =
    '<table>\n  <thead><tr><th width="40%">Ship</th></tr></thead>\n  <tbody class="screenshots"><tr><td><img src="a.png" width="180"></td></tr></tbody>\n</table>';
  const nestedList = "<ul><li>Build\n  <ul><li>Ship</li></ul></li></ul>";

  it.each([
    ['<ol start="4">', "</ol>"],
    ["<ul>", "</ul>"],
  ])("keeps an HTML comment in %s without adding a list item", (open, close) => {
    const source = `${open}\n  <!-- keep -->\n  <li>Ship</li>\n${close}\n`;
    const saved = saveWithFeedback(source, "Ship");
    expect(saved).toBe(source.replace("Ship", "{==Ship==}{>>Why?<<}"));
    const { doc } = criticMarkdownToEditorState(saved);
    const list = doc.content?.[0];
    expect(list?.content).toMatchObject([{ type: "listItem" }]);
    expect(textOf(doc)).toBe("Ship");
    if (close === "</ol>") expect(list?.attrs?.start).toBe(4);
  });

  it.each([
    "<ul><li><!-- note --></li></ul>",
    "<table><tr><td><!-- note --></td></tr></table>",
  ])("still shows a comment inside a cell or item in %s", (source) => {
    const { doc } = criticMarkdownToEditorState(source);
    const schema = getSchema(createEditorExtensions(""));
    expect(schema.nodeFromJSON(doc).textContent).toBe("<!-- note -->");
  });

  it.each([
    ["table sections", screenshotTable],
    [
      "separate table bodies and a footer",
      '<table>\n  <tbody><tr><td>Build</td></tr><tr><td>Ship</td></tr></tbody>\n  <tbody><tr><td>Next</td></tr></tbody>\n  <tfoot class="total"><tr><td>3</td></tr></tfoot>\n</table>',
    ],
    ["nested list indentation", nestedList],
    [
      "comments between items and before the list closes",
      "<ul><li>Build</li>\n  <!-- one --><!-- two -->\n  <li>Ship</li><!-- end --></ul>",
    ],
    [
      "comments between table tags",
      "<table>\n  <!-- rows -->\n  <tr><!-- cells --><td>Ship</td></tr>\n</table>",
    ],
  ])("keeps %s when the editor serializes a comment", (_, element) => {
    const comment =
      '{==Ship==}{>>Why?<<}{id="c1" by="user" at="2026-12-28T10:00:00.000Z"}';
    const source = `${element.replace("Ship", comment)}\n`;
    const { doc, comments } = criticMarkdownToEditorState(source);
    expect(editorStateToCriticMarkdown(doc, comments)).toBe(source);
  });

  describe.each([
    ["text and formatting", '<p align="center">Ship <b>x</b></p>'],
    ["a heading", '<h1 align="center">Ship it</h1>'],
    ["a heading the editor has no level for", '<h4 id="a">Ship it</h4>'],
    ["text on its own lines", '<p align="center">\n  Ship it\n</p>'],
    [
      "a cell with indented text",
      "<table>\n  <tr>\n    <td>\n      Ship\n    </td>\n    <td></td>\n  </tr>\n</table>",
    ],
    [
      "a contributor grid",
      '<table width="80%">\n<tr><td align="center"><a href="a"><img width="120" src="me.png"/></a><br /><b>Ship</b></td><td> B &amp; C</td></tr>\n</table>',
    ],
    [
      "an item with another list inside it",
      '<ul>\n  <li>Build\n    <ol start="3"><li>Ship now</li></ol>\n  </li>\n</ul>',
    ],
    ["an indented nested unordered list", nestedList],
    [
      "the first item with inline whitespace",
      '<ol start="2"><li>  Ship  </li><li>Now</li></ol>',
    ],
    [
      "a list item with an entity and hard spaces",
      "<ul><li>Eat &amp; drink. Ship it&nbsp;now.</li></ul>",
    ],
    [
      "the term in a definition list",
      '<dl><dt id="action">Ship</dt><dd>Publish the release.</dd></dl>',
    ],
    [
      "a row with multiple cells",
      '<TABLE id="a">\n  <TR><TD>aaa</TD><TD title="a>b"> Ship </TD><TD>a</TD></TR>\n</TABLE>',
    ],
    ["a list with a comment", "<ul>\n  <!-- keep -->\n  <li>Ship</li>\n</ul>"],
    [
      "a table with a comment",
      "<table>\n  <!-- keep -->\n  <tr><td>Ship</td></tr>\n</table>",
    ],
    [
      "a cell with spaced text",
      "<table><tr><td>Now   Ship    it</td></tr></table>",
    ],
    [
      "a table without a header",
      '<table>\n  <tr><td align="left">Ship</td><td>b</td></tr>\n</table>',
    ],
    ["a table header above a screenshot", screenshotTable],
    [
      "an unordered list",
      '<ul>\n  <li>Build</li>\n  <li class="next">Ship it</li>\n</ul>',
    ],
    [
      "an ordered list",
      '<ol start="3"><li>Build</li><li value="5">Ship</li></ol>',
    ],
    [
      "a definition list",
      '<dl>\n  <dt id="release">Release</dt>\n  <dd>Ship it</dd>\n</dl>',
    ],
    [
      "linked badges",
      '<p align="center">\n  <a href="ci.md">\n    <img src="ci.svg">\n  </a>\n  <a href="b.md"><img src="b.svg" width="90"></a>\n  <br>\n  Ship it <sub>now</sub>\n</p>',
    ],
    [
      "a logo for each color scheme",
      '<div align="center">\n  <picture>\n    <source media="(prefers-color-scheme: dark)" srcset="d.svg">\n    <img src="a.svg" width="90">\n  </picture>\n  <h1>Ship</h1>\n  <p>Two <a href="b.md">links</a></p>\n</div>',
    ],
    [
      "links",
      '<p align="center"><a href="ci.md">Ship</a> | <a href="b">B</a></p>',
    ],
    [
      "text beside other elements",
      '<div align="center">\n  Ship it\n  <p>Two</p>\n</div>',
    ],
    [
      "characters that mean something in Markdown",
      '<div align="center">Ship **it** `now` &lt;b&gt; \\*</div>',
    ],
    ["elements on one line", "<div><h2>Two</h2><p>Ship</p></div>"],
    [
      "line breaks and other elements around it",
      '<br>\n<br>\n<p align="center">\n  <a href="a">A</a>\n  ·\n  <a href="b">B</a>\n</p>\n<p align="center">\n  Ship <a href="c">C</a>\n  ·\n  <a href="d">D</a>\n</p>',
    ],
    [
      "text in a details block",
      '<details>\n<summary>S</summary>\n\n<p align="center">\n  Ship <b>x</b>\n</p>\n\n## Two\n\n</details>',
    ],
    [
      "text right below a summary",
      '<details>\n<summary>S</summary>\n<div align="center"><h2>Ship</h2><p>Two</p></div>\n</details>',
    ],
    ["an element that is never closed", '<div align="center">Ship it'],
    ["an HTML comment", "<div>\n  Ship it\n  <!-- ask </div> Sam -->\n</div>"],
  ])("HTML on its own line holding %s", (_, element) => {
    const source = `Before.\n\n${element}\n\nAfter.\n`;

    it("is kept when a word in it is edited", () => {
      expect(save(source, replaceText("Ship", "Send"))).toBe(
        source.replace("Ship", "Send"),
      );
    });

    it("is kept around a comment, which is still there on reload", () => {
      const saved = saveWithFeedback(source, "Ship");

      expect(saved.replace(/\{==(.*?)==\}\{>>Why\?<<\}/, "$1")).toBe(source);
      expect(criticMarkdownToEditorState(saved).comments.size).toBe(1);
    });

    it("is kept around a suggestion", () => {
      const saved = saveWithFeedback(source, "Ship", "Send");

      expect(saved).toContain("~>Send~~}");
      expect(saved.replace(/\{~~(.*?)~>Send~~\}/, "$1")).toBe(source);
    });
  });

  it.each([
    ["found", "run"],
    ["lost", "gone"],
  ])("keeps a comment on %s code when reviewing HTML below it", (_, quote) => {
    const source = `\`\`\`ts\nrun();\n\`\`\`\n\n{>>Safe?<<}{id="old" by="user" at="2026-12-28T10:00:00.000Z" quote="${quote}"}\n\n${screenshotTable}\n\n${nestedList.replace("Ship", "Go")}\n`;

    expect(saveWithFeedback(source, "Ship")).toBe(
      source.replace("Ship", "{==Ship==}{>>Why?<<}"),
    );
    expect(saveWithFeedback(source, "Go")).toBe(
      source.replace("Go", "{==Go==}{>>Why?<<}"),
    );
  });

  it("keeps an HTML table when commenting on the code above it", () => {
    const code = "```ts\nrun();\n```\n";
    expect(saveWithFeedback(`${code}\n${screenshotTable}\n`, "run")).toBe(
      `${code}\n{>>Why?<<}\n\n${screenshotTable}\n`,
    );
  });

  it("keeps a single link around a contributor's avatar and reviewed name", () => {
    const source =
      '<table><tr><td><a href="a"><img width="120" src="me.png"/><br />Ship</a></td></tr></table>\n';
    expect(saveWithFeedback(source, "Ship")).toBe(
      source.replace("Ship", "{==Ship==}{>>Why?<<}"),
    );
  });

  it("adds a row to an HTML table without inventing a header", () => {
    const source = '<table>\n  <tr><td width="90">Build</td></tr>\n</table>\n';
    const saved = save(source, (doc) => {
      doc.content?.[0].content?.push({
        type: "tableRow",
        content: [{ type: "tableCell", content: [paragraph("Ship")] }],
      });
    });

    expect(saved).toMatch(
      /^<table>\n {2}<tr><td width="90">Build<\/td><\/tr>\s*<tr><td>Ship<\/td><\/tr>\n<\/table>\n$/,
    );
    expect(
      criticMarkdownToEditorState(saved).doc.content?.[0].content,
    ).toHaveLength(2);
  });

  it("keeps a table body together when inserting a row between its rows", () => {
    const source =
      '<table><tbody class="steps"><tr><td>Build</td></tr><tr><td>Ship</td></tr></tbody></table>\n';
    const saved = save(source, (doc) => {
      doc.content?.[0].content?.splice(1, 0, {
        type: "tableRow",
        content: [{ type: "tableCell", content: [paragraph("Test")] }],
      });
    });
    expect(saved).toBe(
      source.replace("<tr><td>Ship", "<tr><td>Test</td></tr><tr><td>Ship"),
    );
  });

  it("removes a row without losing the surrounding table", () => {
    const source =
      '<table>\n  <tr><td>Build</td></tr>\n  <tr><td width="90">Ship</td></tr>\n</table>\n';
    expect(
      save(source, (doc) => {
        doc.content?.[0].content?.shift();
      }),
    ).toBe(source.replace("  <tr><td>Build</td></tr>\n", ""));
  });

  it("changes a definition term without changing its matching id", () => {
    const source =
      '<dl><dt id="Ship">Ship</dt><dd>Publish the release.</dd></dl>\n';

    expect(save(source, replaceText("Ship", "Send"))).toBe(
      '<dl><dt id="Ship">Send</dt><dd>Publish the release.</dd></dl>\n',
    );
  });

  it("writes new formatting in an HTML element as HTML", () => {
    const source = '<p align="center">Ship it now</p>\n';

    expect(
      save(source, (doc) => {
        const [paragraph] = doc.content ?? [];
        paragraph.content = [
          { type: "text", marks: [{ type: "bold" }], text: "Ship" },
          { type: "text", text: " <it> " },
          {
            type: "text",
            marks: [{ type: "link", attrs: { href: "https://a.b" } }],
            text: "now",
          },
          { type: "hardBreak" },
          { type: "text", marks: [{ type: "code" }], text: "a<b" },
        ];
      }),
    ).toBe(
      '<p align="center"><strong>Ship</strong> &lt;it> <a href="https://a.b">now</a><br><code>a&lt;b</code></p>\n',
    );
  });

  it("keeps an element's attributes when its heading level changes", () => {
    const source = '<h1 align="center">Ship it</h1>\n';

    expect(
      save(source, (doc) => {
        const [heading] = doc.content ?? [];
        heading.attrs = { ...heading.attrs, level: 2 };
      }),
    ).toBe('<h2 align="center">Ship it</h2>\n');
  });

  it.each([
    [
      "the last text",
      "Two",
      '<div align="center">\n  <h1>Ship</h1>\n  <p>Two</p>\n</div>',
      '<div align="center">\n  <h1>Ship</h1>\n</div>',
    ],
    [
      "the last text on a line shared with the closing tag",
      "Two",
      '<div align="center">\n  <h1>Ship</h1>\n  <p>Two</p></div>',
      '<div align="center">\n  <h1>Ship</h1>\n</div>',
    ],
    [
      "the last text when everything is on one line",
      "Two",
      '<div align="center"><p>Ship</p><p>Two</p></div>',
      '<div align="center"><p>Ship</p></div>',
    ],
    [
      "the first text when everything is on one line",
      "Ship",
      '<div align="center"><p>Ship</p><p>Two</p></div>',
      '<div align="center"><p>Two</p></div>',
    ],
    [
      "the last text of an inner element",
      "Two",
      '<div title="a>b"><div><p>Ship</p><p>Two</p></div><p>Three</p></div>',
      '<div title="a>b"><div><p>Ship</p></div><p>Three</p></div>',
    ],
    [
      "the text beside loose text",
      "Two",
      '<div align="center">\n  <p>Two</p>\n  Ship\n</div>',
      '<div align="center">\n  Ship\n</div>',
    ],
    [
      "loose text",
      "Two",
      '<div align="center">\n  <p>Ship</p>\n  Two\n</div>',
      '<div align="center">\n  <p>Ship</p>\n</div>',
    ],
    [
      "one of three like texts",
      "Two",
      '<div><p id="a">Ship</p><p id="a">Two</p><p id="a">Three</p></div>',
      '<div><p id="a">Ship</p><p id="a">Three</p></div>',
    ],
    [
      "everything",
      /Ship|Two/,
      '<div align="center"><p>Ship</p><p>Two</p></div>',
      '<div align="center"></div>',
    ],
  ])("keeps the element around %s when it is deleted", (_, text, html, left) => {
    const rest = "\n\nAfter.\n\nLast.\n";
    const deleteText = (doc: JSONContent) => {
      doc.content = doc.content?.filter((node) => !textOf(node).match(text));
    };

    expect(save(html + rest, deleteText)).toBe(left + rest);
  });

  it("saves repeated blocks by position and preserves an undo on the next save", () => {
    const section = "## Review\nCheck this.\n\n* Alpha\n* Beta\n";
    const source = `${section}\n${section}`;
    const original = criticMarkdownToEditorState(source);
    const serialize = createSourcePreservingSerializer(source, original);
    const doc = structuredClone(original.doc);
    const nodes = doc.content ?? [];

    replaceText("Review", "Ready")(nodes[0]);
    replaceText("this", "that")(nodes[4]);
    expect(serialize(doc, original.comments)).toBe(
      section.replace("Review", "Ready") +
        "\n" +
        section.replace("this", "that"),
    );

    replaceText("Ready", "Review")(nodes[0]);
    expect(serialize(doc, original.comments)).toBe(
      `${section}\n${section.replace("this", "that")}`,
    );
  });

  describe("when a comment covers more than one block", () => {
    const details = '{id="c1" by="user" at="2026-04-28T12:00:00.000Z"}';
    const comment = `{>>Why?<<}${details}`;
    const source = `#  Title\n\nUse one {==two.==}${comment}\n\n{==Three==}{#c1} four.\n\n*  five\n`;

    it("writes it once when only the later block is edited", () => {
      expect(save(source, replaceText("four", "4"))).toBe(
        source.replace("four", "4"),
      );
    });

    it("keeps the blank line under a heading out of the highlight", () => {
      const heading = "# Head one\n\nBody two\n";
      const original = criticMarkdownToEditorState(heading);
      const doc = structuredClone(original.doc);
      const marks = [{ type: "commentRef", attrs: { commentIds: ["c1"] } }];
      for (const block of doc.content ?? []) {
        for (const text of block.content ?? []) text.marks = marks;
      }
      const comments = new Map([
        [
          "c1",
          createCriticComment({
            id: "c1",
            content: "Why?",
            createdAt: "2026-04-28T12:00:00.000Z",
          }),
        ],
      ]);

      expect(
        createSourcePreservingSerializer(heading, original)(doc, comments),
      ).toBe(`# {==Head one==}${comment}\n\n{==Body two==}{#c1}\n`);
    });

    it("leaves the rest of the file alone when a paragraph is added", () => {
      const file = `${source}\n---\n\nWrapped\nlines.\n`;
      expect(
        save(file, (doc) => doc.content?.splice(1, 0, paragraph("New."))),
      ).toBe(file.replace("Use one", "New.\n\nUse one"));
    });

    it("moves it past a block in between that it doesn't cover", () => {
      const file = source.replace("\n\n{==Three", "\n\n***\n\n{==Three");
      const saved = save(file, (doc) => {
        doc.content?.[1].content?.splice(1, 1);
      });
      expect(saved).toContain(`\n\n{==Three==}${comment} four.\n\n*  five\n`);
      expect(saved).toContain("#  Title\n\nUse one\n\n");
    });

    it("moves it to the later block when its words in the first are deleted", () => {
      const saved = save(source, (doc) => {
        const first = doc.content?.[1];
        first?.content?.splice(1, 1);
      });

      expect(saved).toBe(
        `#  Title\n\nUse one\n\n{==Three==}${comment} four.\n\n*  five\n`,
      );
    });
  });

  it("saves a changed comment without rewriting its anchor or attribute spacing", () => {
    const source =
      '# Review\n\nCheck {==this==}{>>Why?<<}{id="c1"  by="user" at="2026-12-28T10:00:00.000Z"}.\n\n* Done\n';
    const original = criticMarkdownToEditorState(source);
    const comments = new Map(original.comments);
    const comment = comments.get("c1");
    if (!comment) throw new Error("Missing comment");
    comments.set("c1", { ...comment, content: "When?" });
    const doc = structuredClone(original.doc);
    replaceText("Review", "Plan")(doc);

    const serialize = createSourcePreservingSerializer(source, original);
    const edited = source.replace("Review", "Plan");
    expect(serialize(doc, comments)).toBe(edited.replace("Why?", "When?"));

    const revised = new Map(comments);
    revised.set("c1", { ...comment, content: "Which day?" });
    expect(serialize(doc, revised)).toBe(edited.replace("Why?", "Which day?"));
    expect(serialize(doc, original.comments)).toBe(edited);
  });

  it.each([
    ["trailing", "Why?", "Ship it {++early ++}", "on Friday."],
    ["leading", "Why?", "Ship it{++ early++}", " on Friday."],
    ["trailing", "Why so early?", "Ship it {++early ++}", "on Friday."],
  ])("preserves a suggestion's %s space when replying %s", (_, content, start, end) => {
    const suggestion = `${start}{id="s1" by="AI" at="2026-12-28T10:00:00.000Z"}`;
    const source = `${suggestion}${end}\n`;
    const original = criticMarkdownToEditorState(source);
    const reply = createCriticComment({
      id: "c1",
      content,
      parentCommentId: "s1",
      createdAt: "2026-12-28T10:05:00.000Z",
    });
    const schema = getSchema(createEditorExtensions(""));
    const edit = new Transform(schema.nodeFromJSON(original.doc));
    edit.doc.descendants((node, pos) => {
      if (node.marks.some((mark) => mark.attrs.changeId === "s1")) {
        edit.addMark(
          pos,
          pos + node.nodeSize,
          schema.mark("commentRef", { commentIds: [reply.id] }),
        );
      }
    });

    const serialize = createSourcePreservingSerializer(source, original);
    expect(serialize(edit.doc.toJSON(), new Map([[reply.id, reply]]))).toBe(
      `${suggestion}{>>${content}<<}{id="c1" by="user" at="${reply.createdAt}" re="s1"}${end}\n`,
    );
  });

  it("keeps Windows line endings", () => {
    expect(
      save("# T\r\n\r\nHi.\r\n\r\nBye.\r\n", replaceText("Bye", "Later")),
    ).toBe("# T\r\n\r\nHi.\r\n\r\nLater.\r\n");
  });

  it("leaves an inline root and its YAML reply untouched on undo", () => {
    const source = `# Review

Check {==this==}{>>Why?<<}{id="c1" by="user" at="2026-12-28T10:00:00.000Z"}.

---
comments:
  c2:
    body: I'll check.
    by: AI
    at: "2026-12-28T10:05:00.000Z"
    re: c1
`;
    const original = criticMarkdownToEditorState(source);
    const serialize = createSourcePreservingSerializer(source, original);
    const edited = structuredClone(original.doc);
    replaceText("Review", "Plan")(edited);
    expect(serialize(edited, original.comments)).toContain("# Plan");
    expect(serialize(original.doc, original.comments)).toBe(source);
  });

  it("keeps other blocks' review metadata when a suggestion is edited then accepted", () => {
    const source = `---
title:   Plan
---

# {++Draft++}{#s1}

* {++Publish++}{#s2}
* Check the preview

---
suggestions:
  s1:
    by: user
    at: "2026-12-28T10:00:00.000Z"
  s2:
    by: AI
    at: "2026-12-28T10:05:00.000Z"
    status: resolved
    resolved: Shipped.
`.replaceAll("\n", "\r\n");
    const original = criticMarkdownToEditorState(source);
    const serialize = createSourcePreservingSerializer(source, original);
    const doc = structuredClone(original.doc);
    replaceText("Draft", "Ready")(doc);
    expect(serialize(doc, original.comments)).toBe(
      source.replace("Draft", "Ready"),
    );

    const heading = doc.content?.[0];
    if (!heading) throw new Error("Missing heading");
    heading.content = [{ type: "text", text: "Ready" }];
    const saved = serialize(doc, original.comments);
    expect(saved).toContain("# Ready\r\n\r\n* {++Publish++}{#s2}");
    expect(saved).not.toContain("s1:");
    expect(saved).not.toMatch(/(^|[^\r])\n/);
    expect(criticMarkdownToEditorState(saved).doc.content).toEqual(doc.content);
    expect(serialize(original.doc, original.comments)).toBe(source);
  });

  it("adds a whole-document comment without reformatting the document", () => {
    const source =
      '# T\n\nHi.\n\n---\ncomments:\n  c1:\n    body: First\n    by: user\n    at: "2026-12-28T10:00:00.000Z"\n';
    const original = criticMarkdownToEditorState(source);
    const comments = new Map(original.comments);
    comments.set(
      "c2",
      createCriticComment({ id: "c2", content: "Second", scope: "document" }),
    );

    const saved = createSourcePreservingSerializer(source, original)(
      original.doc,
      comments,
    );

    expect(saved).toMatch(/^# T\n\nHi\.\n\n---\ncomments:\n {2}c1:\n/);
    expect(saved).toContain("body: Second");
  });
});

/** Formatting that the editor would write differently, in every block. */
const wrapped = `# Release

See the [runbook](docs/runbook.md) for how
we ship, and __who__ to ask.

#### Steps

* Build
* Tag

| Step  | Owner |
|-------|-------|
| Build | Drew  |

Then tell
everyone.
`;

describe("leaving the blocks a reader didn't touch alone", () => {
  // The app shows local links as addresses it can open.
  const options: MarkdownOptions = {
    resolveFileUrl: (path) => `http://127.0.0.1/api/asset?path=${path}`,
    resolveLinkUrl: (path) => `/?path=/docs/${path}`,
  };
  const saveInApp = (edit: (content: JSONContent[]) => void) =>
    save(
      wrapped,
      (doc) => {
        doc.content ??= [];
        edit(doc.content);
      },
      options,
    );

  it("keeps a wrapped line with a local link when a word on it changes", () => {
    expect(
      saveInApp((content) => content.forEach(replaceText("ship", "go"))),
    ).toBe(wrapped.replace("ship", "go"));
  });

  it.each([
    ["first", 0, `New.\n\n${wrapped}`],
    ["in the middle", 4, wrapped.replace("| Step  ", "New.\n\n| Step  ")],
    ["last", 6, `${wrapped}\nNew.\n`],
  ])("adds a paragraph that comes %s", (_, index, expected) => {
    expect(
      saveInApp((content) => content.splice(index, 0, paragraph("New."))),
    ).toBe(expected);
  });

  it.each([
    ["first", 0, wrapped.replace("# Release\n\n", "")],
    ["middle", 3, wrapped.replace("* Build\n* Tag\n\n", "")],
    ["last", 5, wrapped.replace("\nThen tell\neveryone.\n", "")],
  ])("deletes the %s block and one gap", (_, index, expected) => {
    expect(saveInApp((content) => content.splice(index, 1))).toBe(expected);
  });

  it("moves a block without rewriting the ones it passes", () => {
    expect(saveInApp((content) => content.push(...content.splice(1, 1)))).toBe(
      wrapped.replace(/See the[\s\S]*ask\.\n\n/, "") +
        "\nSee the [runbook](./docs/runbook.md) for how we ship, and **who** to ask.\n",
    );
  });

  it("splits one paragraph and saves edits in two places at once", () => {
    expect(
      saveInApp((content) => {
        replaceText("Release", "Launch")(content[0]);
        content.splice(5, 1, paragraph("Then tell"), paragraph("everyone."));
      }),
    ).toBe(wrapped.replace("Release", "Launch").replace("tell\n", "tell\n\n"));
  });

  it("keeps the blank line before a suggestion when the heading above changed", () => {
    const source = "# Lunch\n\nOrder by ten.\n";
    const change = createCriticChange("substitution-old", { changeId: "s1" });
    const suggested = (text: string, kind: CriticChangeKind): JSONContent => ({
      type: "text",
      text,
      marks: [{ type: "criticChange", attrs: { ...change, kind } }],
    });
    const saved = save(source, (doc) => {
      replaceText("Lunch", "Team lunch")(doc);
      if (doc.content?.[1])
        doc.content[1].content = [
          suggested("Order by", "substitution-old"),
          suggested("Eat at", "substitution-new"),
          { type: "text", text: " ten." },
        ];
    });
    expect(saved.replace(/\{id="s1"[^}]*\}/, "")).toBe(
      "# Team lunch\n\n{~~Order by~>Eat at~~} ten.\n",
    );
  });

  it("ignores empty paragraphs, which a file can't hold", () => {
    expect(
      saveInApp((content) => content.splice(2, 0, { type: "paragraph" })),
    ).toBe(wrapped);
  });

  it("writes new Markdown as typed without touching other blocks", () => {
    expect(
      saveInApp((content) => content.splice(1, 0, paragraph("**Now** ask "))),
    ).toBe(wrapped.replace("See the", "**Now** ask\n\nSee the"));
  });

  it("rewrites indented code only when it would join the code above it", () => {
    const source = "Run:\n\n    one\n\nThen:\n\n    two\n\nLast\nwords.\n";
    expect(save(source, (doc) => doc.content?.splice(2, 1))).toBe(
      "Run:\n\n```\none\n```\n\n```\ntwo\n```\n\nLast\nwords.\n",
    );
  });

  it("keeps links by reference in a file that defines them at the end", () => {
    const source =
      "Read the\n[guide][g].\n\n* One\n\nTwo\nlines.\n\n[g]: https://a.com/g\n";
    expect(save(source, replaceText("lines", "rows"))).toBe(
      source.replace("lines", "rows"),
    );
  });

  it.each([
    ["at the end", "", 2],
    ["above more text", "\n\nLast.", 2],
  ])("keeps a link definition right below a new paragraph, %s", (_name, after, index) => {
    const source = `See [the guide][guide].\n\n## Links\n[guide]: /guide${after}\n`;

    expect(
      save(source, (doc) => doc.content?.splice(index, 0, paragraph("New."))),
    ).toBe(source.replace("Links\n", "Links\n\nNew.\n\n"));
  });

  describe("with text that looks like a link definition", () => {
    const source = "See [guide].\n\nOne\n\nTwo\n\n- Three\n  - Four\n";
    const definition = paragraph("[guide]: /new");

    it.each<[string, (content: JSONContent[]) => void, string]>([
      [
        "a new last paragraph",
        (content) => content.push(definition),
        `${source}\n\\[guide]: /new\n`,
      ],
      [
        "a rewritten paragraph",
        (content) => content.splice(2, 1, definition),
        source.replace("Two", "\\[guide]: /new"),
      ],
      [
        "the label of a nested list",
        (content) => content[3].content?.[0].content?.splice(0, 1, definition),
        source.replace("Three", "\\[guide]: /new"),
      ],
    ])("keeps it as text in %s", (_name, edit, expected) => {
      const saved = save(source, (doc) => edit(doc.content ?? []));
      expect(saved).toBe(expected);
      const { doc } = criticMarkdownToEditorState(saved);
      expect(textOf(doc)).toContain("[guide]: /new");
      expect(JSON.stringify(doc)).not.toContain('"link"');
    });
  });

  it.each([
    ["between paragraphs", "Two\n\n[guide]: /old\n\nThree", 2],
    ["in a list", "- Two\n\n  [guide]: /old", 1],
  ])("keeps a link definition when the text around it is deleted, %s", (_name, text, count) => {
    const source = `See [guide].\n\nOne\n\n${text}\n\nFour\n`;
    expect(save(source, (doc) => doc.content?.splice(2, count))).toBe(
      "See [guide].\n\nOne\n\n[guide]: /old\n\nFour\n",
    );
  });

  it("doesn't take a line of a deleted comment for a link definition", () => {
    const source =
      "See [guide].\n\nOne\n\n{==Two==}{>>Add\n\n[guide]: /new<<}{#c1}\n\nThree\n";
    expect(save(source, (doc) => doc.content?.splice(2, 1))).toBe(
      "See [guide].\n\nOne\n\nThree\n",
    );
  });

  it.each([4, 5, 6])("shows and keeps a level %i heading", (level) => {
    const marks = "#".repeat(level);
    const source = `${marks} Title\n\nWrapped\ntext.\n`;
    const { doc } = criticMarkdownToEditorState(source);
    expect(doc.content?.[0]).toMatchObject({
      type: "heading",
      attrs: { level },
    });
    expect(save(source, replaceText("Title", "Name"))).toBe(
      source.replace("Title", "Name"),
    );
  });
});

describe("comments with several lines", () => {
  const details = '{id="c1" by="user" at="2026-12-28T10:00:00.000Z"}';
  const text = "one\n\n- two\n- three";

  it.each([
    ["a paragraph", "Ship it\n"],
    ["a heading", "# Ship it\n\nToday.\n"],
    ["a list item", "- Ship it\n- Today\n"],
    ["a task", "- [ ] Ship it\n- [x] Today\n"],
    ["a quote", "> Ship it\n"],
    ["a table cell", "| Plan | Day |\n| --- | --- |\n| Ship it | Friday |\n"],
    ["an HTML element", '<p align="center">Ship it</p>\n\nToday.\n'],
    [
      "a details block",
      "<details>\n<summary>Plan</summary>\n\nShip it\n</details>\n",
    ],
  ])("survive a save in %s, and the CLI lists them whole", (_name, source) => {
    const saved = saveWithFeedback(source, "Ship", undefined, text);
    const reopened = criticMarkdownToEditorState(saved);

    expect(saved).toBe(
      source.replace(
        "Ship",
        "{==Ship==}{>>one&NewLine;&NewLine;- two&NewLine;- three<<}",
      ),
    );
    expect([...reopened.comments.values()].map((c) => c.content)).toEqual([
      text,
    ]);
    expect(textOf(reopened.doc)).toBe(
      textOf(criticMarkdownToEditorState(source).doc),
    );
    expect(extractRoughdraftReviewIndex(saved).items).toMatchObject([
      { text, anchorText: "Ship" },
    ]);
  });

  it("survive a save when the selection crosses an HTML tag", () => {
    const source = 'Ship <b id="tag">one two</b> now.\n';
    const saved = saveWithFeedbackAndMetadata(
      source,
      "two now",
      undefined,
      text,
    );
    const older = saved.replaceAll("&NewLine;", "\n");

    expect(older).not.toBe(saved);
    for (const file of [saved, older]) {
      const { doc, comments } = criticMarkdownToEditorState(file);
      expect([...comments.values()].map((c) => c.content)).toEqual([text]);
      expect(textOf(doc)).toBe("Ship one two now.");
      expect(extractRoughdraftReviewIndex(file).items).toMatchObject([
        { id: "c1", text, anchorText: "two now" },
      ]);
    }
  });

  it("survive a save in a code block", () => {
    const saved = saveWithFeedback(
      "```\nship()\n```\n",
      "ship",
      undefined,
      text,
    );

    expect(
      criticMarkdownToEditorState(saved).comments.values().next().value,
    ).toMatchObject({ content: text });
  });

  // Older versions saved line breaks as they were typed.
  describe.each([
    ["a paragraph", `{==Ship==}{>>one\n\ntwo<<}${details} it`],
    ["a list item", `- {==Ship==}{>>one\n\n  two<<}${details} it`],
    ["a quote", `> {==Ship==}{>>one\n> \n> two<<}${details} it`],
    ["an HTML element", `<p>{==Ship==}{>>one\n\ntwo<<}${details} it</p>`],
  ])("saved with a real blank line in %s", (_name, block) => {
    const source = `Intro.\n\n${block}\n\n* Kept as  written\n`;

    it.each(["\n", "\r\n"])("open whole with %j line endings", (newline) => {
      const file = source.replaceAll("\n", newline);
      const { doc, comments } = criticMarkdownToEditorState(file);

      expect(comments.get("c1")?.content).toBe("one\n\ntwo");
      expect(textOf(doc)).toContain("Ship it");
      expect(textOf(doc)).not.toContain("two");
      expect(extractRoughdraftReviewIndex(file).items).toMatchObject([
        { id: "c1", text: "one\n\ntwo" },
      ]);
    });

    it("stay as written until their own block is edited", () => {
      expect(save(source)).toBe(source);
      expect(save(source, replaceText("Intro", "Start"))).toBe(
        source.replace("Intro", "Start"),
      );
      expect(save(source, replaceText("written", "typed"))).toBe(
        source.replace("written", "typed"),
      );

      const edited = save(source, replaceText(" it", " them"));
      const reopened = criticMarkdownToEditorState(edited);
      expect(reopened.comments.get("c1")?.content).toBe("one\n\ntwo");
      expect(textOf(reopened.doc)).toContain("Ship them");
    });
  });

  it.each([
    ["on one line", "Is a<br>b or `<br>` right?"],
    ["over several lines", "Is a<br>b\n\nor `<br>` right?"],
  ])("written before, %s, keep the HTML tags they talk about", (_name, body) => {
    const source = `{==Ship==}{>>${body}<<}${details} it\n`;
    const { comments } = criticMarkdownToEditorState(source);
    expect(comments.get("c1")?.content).toBe(body);

    const edited = save(source, replaceText(" it", " them"));
    expect(
      criticMarkdownToEditorState(edited).comments.get("c1")?.content,
    ).toBe(body);
    expect(extractRoughdraftReviewIndex(edited).items).toMatchObject([
      { id: "c1", text: body },
    ]);
  });

  it("are left alone in code", () => {
    const source = [
      "```\n{==a==}{>>one\n\ntwo<<}\n```",
      "Then:",
      "    {>>one\n\n    two<<}",
      "",
    ].join("\n\n");

    expect(textOf(criticMarkdownToEditorState(source).doc)).toContain(
      "{>>one\n\ntwo<<}",
    );
    expect(save(source, replaceText("Then", "Next"))).toBe(
      source.replace("Then", "Next"),
    );
  });
});

describe("resolving a comment whose details other YAML depends on", () => {
  const at = '    at: "2026-12-28T10:00:00.000Z"\n';
  const entry = (id: string, by: string) =>
    `  ${id}:\n    body: Note ${id}\n    by: ${by}\n${at}`;
  const withBody = (yaml: string) =>
    `# Review\n\nThese  notes.\n\n---\n${yaml}`;
  const resolve = (source: string) => {
    const original = criticMarkdownToEditorState(source);
    const comments = new Map(original.comments);
    const comment = comments.get("c1");
    if (comment)
      comments.set("c1", {
        ...comment,
        extraMetadata: { ...comment.extraMetadata, status: "resolved" },
      });
    const saved = createSourcePreservingSerializer(source, original)(
      original.doc,
      comments,
    );
    const [body] = source.split("---\n");
    expect(saved.startsWith(`${body}---\n`)).toBe(true);
    return { saved, comments: criticMarkdownToEditorState(saved).comments };
  };

  it.each([
    [
      "an anchor in it",
      `comments:\n${entry("c1", "&author sam")}${entry("c2", "*author")}`,
    ],
    [
      "one of two anchors with the same name",
      `comments:\n${entry("c0", "&author kim")}${entry("c1", "&author sam")}${entry("c2", "*author")}`,
    ],
    [
      "the whole entry",
      `comments:\n  c1: &first\n    body: Note c1\n    by: sam\n${at}  c2:\n    <<: *first\n    by: sam\n${at}    body: Note c2\n`,
    ],
  ])("keeps every author when it is %s", (_name, yaml) => {
    const { comments } = resolve(withBody(yaml));
    expect(comments.get("c1")?.extraMetadata?.status).toBe("resolved");
    expect(comments.get("c2")).toMatchObject({
      content: "Note c2",
      authorId: "sam",
    });
    expect(comments.get("c2")?.extraMetadata?.status).toBeUndefined();
  });

  it("keeps other keys that use it", () => {
    const { saved } = resolve(
      withBody(`comments:\n${entry("c1", "&author sam")}owner: *author\n`),
    );
    expect(saved).toContain("owner: sam\n");
  });

  it.each([
    ["a comment", "    by: 'sam' # on call\n"],
    ["a comment on code", "    quote: 'ship'\n    by: 'sam' # on call\n"],
  ])("still leaves %s that nothing refers to as it was written", (_name, by) => {
    const other = `  c2:\n${by}${at}`;
    const source = `# Review\n\n\`\`\`\nship()\n\`\`\`\n\n{>>Now?<<}{#c2}\n\n---\ncomments:\n${entry("c1", "sam")}${other}`;
    expect(resolve(source).saved).toContain(other);
  });
});
