import { Editor } from "@tiptap/core";
import { describe, expect, it } from "vitest";
import {
  appendRoughdraftReply,
  extractRoughdraftReviewIndex,
  markRoughdraftResolved,
  moveCommentOutOfCode,
} from "../../rfm/src/index";
import {
  type CriticComment,
  createCriticComment,
  criticMarkdownToEditorState,
} from "../src/critic-markup";
import { createEditorExtensions } from "../src/editor-extensions";
import { createSourcePreservingSerializer } from "../src/source-preserving-markdown";

const at = "2026-12-28T10:00:00.000Z";
const details = (id: string) => `id="${id}" by="user" at="${at}"`;

/** Opens a file, lets the reader change it, and returns what is saved. */
function edit(
  source: string,
  change: (editor: Editor, comments: Map<string, CriticComment>) => void,
): string {
  const state = criticMarkdownToEditorState(source);
  const editor = new Editor({
    extensions: createEditorExtensions(""),
    content: state.doc,
  });
  try {
    const comments = new Map(state.comments);
    change(editor, comments);
    return createSourcePreservingSerializer(source, state)(
      editor.getJSON(),
      comments,
    );
  } finally {
    editor.destroy();
  }
}

/** Comments on the nth place `code` appears in the document's code blocks. */
function commentOnCode(
  source: string,
  code: string,
  { nth = 1, content = "Why?", id = "c1" } = {},
): string {
  return edit(source, (editor, comments) => {
    const starts: number[] = [];
    editor.state.doc.descendants((node, position) => {
      if (node.type.name !== "codeBlock") return;
      let index = node.textContent.indexOf(code);
      while (index >= 0) {
        starts.push(position + 1 + index);
        index = node.textContent.indexOf(code, index + 1);
      }
    });
    const from = starts[nth - 1];
    if (from === undefined) throw new Error(`No code "${code}" (${nth})`);

    comments.set(id, createCriticComment({ id, content, createdAt: at }));
    editor.commands.setTextSelection({ from, to: from + code.length });
    editor.commands.setCommentRef({ commentIds: [id] });
  });
}

/** What the reader sees highlighted, with the code before it to tell where. */
function highlights(markdown: string) {
  const found: Array<{ ids: string[]; text: string; before: string }> = [];
  const visit = (node: ReturnType<Editor["getJSON"]>) => {
    let before = "";
    for (const child of node.content ?? []) {
      const ids = child.marks?.find((mark) => mark.type === "commentRef")?.attrs
        ?.commentIds;
      if (ids) found.push({ ids, text: child.text ?? "", before });
      before += child.text ?? "";
      visit(child);
    }
  };
  visit(criticMarkdownToEditorState(markdown).doc);
  return found;
}

const withoutCommentLines = (markdown: string) =>
  markdown.replace(/(?:^[ >]*\r?\n)?^[ >]*\{>>.*\r?\n/gm, "");

describe("comments on code", () => {
  it.each([
    ["a plain fence", "Run:\n\n```ts\nconst a = 1;\nopen(a);\n```\n\nDone.\n"],
    ["a tilde fence with a title", '~~~js title="x"\nopen(a)\n~~~\n\nDone.\n'],
    [
      "a longer fence holding a fence",
      "````text\n```ts\nopen(a);\n```\n````\n\nDone.\n",
    ],
    ["blank lines and # lines", "```sh\n\n\n# one\n\nopen(a)\n```\n\nDone.\n"],
    ["no blank line after it", "Run:\n```ts\nopen(a);\n```\nDone.\n"],
    ["a bullet", "- Run:\n\n  ```ts\n  open(a);\n  ```\n\n- Done.\n"],
    [
      "a nested bullet",
      "- One\n  - Two\n\n    ```ts\n    open(a);\n    ```\n\nDone.\n",
    ],
    ["a task", "- [ ] ```ts\n  open(a);\n  ```\n- [x] Done.\n"],
    ["a quote", "> Run:\n>\n> ```ts\n> open(a);\n> ```\n\nDone.\n"],
    [
      "a details block",
      "<details>\n<summary>Setup</summary>\n\n```ts\nopen(a);\n```\n\n</details>\n\nDone.\n",
    ],
    [
      "an HTML element",
      '<div align="center">\n\n```ts\nopen(a);\n```\n\n</div>\n\n<p align="center">\n  Done.\n</p>\n',
    ],
    [
      "Windows line breaks",
      "Run:\r\n\r\n```ts\r\nopen(a);\r\n```\r\n\r\nDone.\r\n",
    ],
  ])("tells agents about a comment in %s and leaves the code alone", (_, source) => {
    const saved = commentOnCode(source, "open");

    const lines = source.split("\n");
    expect(
      extractRoughdraftReviewIndex(saved).items,
      `saved as:\n${saved}`,
    ).toMatchObject([
      {
        id: "c1",
        kind: "comment",
        text: "Why?",
        anchorText: "open",
        anchorLine: lines.findIndex((line) => line.includes("open")) + 1,
      },
    ]);
    expect(withoutCommentLines(saved).replace(/\s*\n/g, "\n")).toBe(
      source.replace(/\s*\n/g, "\n"),
    );
    expect(highlights(saved)).toMatchObject([{ ids: ["c1"], text: "open" }]);
    // Opening it again and saving without a change writes the same file.
    expect(edit(saved, () => {})).toBe(saved);
  });

  it("writes the comment below the fence, quoting the code", () => {
    expect(
      commentOnCode("```ts\nconst a = 1;\nconst b = 2;\n```\n", "const", {
        nth: 2,
      }),
    ).toBe(
      `\`\`\`ts\nconst a = 1;\nconst b = 2;\n\`\`\`\n\n{>>Why?<<}{${details("c1")} quote="const" occurrence="2"}\n`,
    );
  });

  it("tells agents where code that spans lines in a quote starts", () => {
    const source =
      "# Example\n\n> ```ts\n> const a = 1;\n> const b = 2;\n> ```\n\nDone.\n";

    const saved = commentOnCode(source, "1;\nconst b");

    expect(extractRoughdraftReviewIndex(saved).items).toMatchObject([
      { id: "c1", anchorText: "1; const b", anchorLine: 4 },
    ]);
    expect(highlights(saved)).toMatchObject([
      { ids: ["c1"], text: "1;\nconst b" },
    ]);
    expect(withoutCommentLines(saved)).toBe(source);
  });

  it.each([
    "<details>",
    "</details>",
  ])("keeps a details block whole when the code commented on is %s", (tag) => {
    const source = `<details>\n<summary>Setup</summary>\n\n\`\`\`html\n${tag}\n\`\`\`\n\nDone.\n\n</details>\n`;

    const saved = commentOnCode(source, tag);

    expect(withoutCommentLines(saved)).toBe(source);
    expect(highlights(saved)).toMatchObject([{ ids: ["c1"], text: tag }]);
    expect(
      criticMarkdownToEditorState(saved).doc.content?.map(({ type }) => type),
    ).toEqual(["details"]);
  });

  it("puts a comment back on the same one of several matches", () => {
    const saved = commentOnCode("```ts\na = aa + aa;\n```\n", "a", { nth: 4 });

    expect(highlights(saved)).toEqual([
      { ids: ["c1"], text: "a", before: "a = aa + " },
    ]);
  });

  it.each([
    ["several lines", "a = {\n    b: 1,\n  }"],
    ["quotes, backslashes and braces", 'say("\\n{==x==}")'],
  ])("comments on %s", (_, code) => {
    const source = `\`\`\`ts\nconst ${code};\n\`\`\`\n`;
    const saved = commentOnCode(source, code);

    expect(highlights(saved)).toMatchObject([{ ids: ["c1"], text: code }]);
    expect(extractRoughdraftReviewIndex(saved).items).toMatchObject([
      { anchorText: code.replace(/\s+/g, " "), anchorLine: 2 },
    ]);
  });

  it("keeps a comment with paragraphs and a code sample of its own whole", () => {
    const content =
      "Two things.\n\n- Rename it\n\n```ts\nopenAll();\n```\n\nThen test.";
    const saved = commentOnCode("```ts\nopen();\n```\n\nDone.\n", "open", {
      content,
    });

    expect(extractRoughdraftReviewIndex(saved).items).toMatchObject([
      { id: "c1", text: content, anchorLine: 2 },
    ]);
    expect(criticMarkdownToEditorState(saved).comments.get("c1")?.content).toBe(
      content,
    );
    expect(highlights(saved)).toMatchObject([{ text: "open" }]);
  });

  it.each([
    ["at the top level", "", ""],
    ["in a list item", "- Run:\n\n", "  "],
    ["in a quote", "", "> "],
  ])("reads and saves a comment on code %s that was written over several lines", (_, intro, prefix) => {
    const comment = `{>>One.\n\nTwo.<<}{${details("c1")} quote="open"}`;
    const source = `${intro}${`\`\`\`ts\nopen();\n\`\`\`\n\n${comment}`.replace(/^/gm, prefix)}\n\nDone.\n\nLast.\n`;

    // Text after the comment is edited, so a wrong offset would cut into it.
    const saved = edit(source, (editor) => {
      editor.commands.insertContentAt(
        editor.state.doc.content.size - 1,
        " Now.",
      );
    });

    expect(saved).toBe(source.replace("Last.", "Last. Now."));
    expect(highlights(source)).toMatchObject([{ ids: ["c1"], text: "open" }]);
    expect(
      criticMarkdownToEditorState(source).comments.get("c1")?.content,
    ).toBe("One.\n\nTwo.");
    expect(extractRoughdraftReviewIndex(source).items).toMatchObject([
      { id: "c1", text: "One.\n\nTwo.", anchorText: "open" },
    ]);
  });

  it("keeps overlapping comments and the ones in the text apart", () => {
    let saved = `Say {==hi==}{>>Hm.<<}{${details("c1")}}.\n\n\`\`\`ts\nopen(file, mode);\nclose();\n\`\`\`\n`;
    saved = commentOnCode(saved, "close", { id: "c2" });
    saved = edit(saved, (editor, comments) => {
      comments.set("c3", createCriticComment({ id: "c3", content: "All?" }));
      comments.set("c4", createCriticComment({ id: "c4", content: "Which?" }));
      const code = editor.state.doc.child(1);
      const start = editor.state.doc.child(0).nodeSize + 1;
      const end = start + code.textContent.indexOf(";");
      editor.commands.setTextSelection({ from: start, to: end });
      editor.commands.setCommentRef({ commentIds: ["c3"] });
      editor.commands.setTextSelection({ from: start + 5, to: start + 9 });
      editor.commands.setCommentRef({ commentIds: ["c3", "c4"] });
    });

    expect(
      extractRoughdraftReviewIndex(saved).items.map((item) => [
        item.id,
        item.anchorText,
      ]),
    ).toEqual([
      ["c1", "hi"],
      ["c3", "open(file, mode)"],
      ["c4", "file"],
      ["c2", "close"],
    ]);
    expect(highlights(saved).map(({ ids, text }) => [ids, text])).toEqual([
      [["c1"], "hi"],
      [["c3"], "open("],
      [["c3", "c4"], "file"],
      [["c3"], ", mode)"],
      [["c2"], "close"],
    ]);
  });

  describe.each([
    ["inline", ""],
    [
      "YAML",
      `\n---\ncomments:\n  c9:\n    body: Nice.\n    by: user\n    at: "${at}"\n`,
    ],
  ])("with %s details", (_, endmatter) => {
    const source = `\`\`\`ts\nopen(a);\nopen(b);\n\`\`\`\n${endmatter}`;

    it("keeps an agent's reply and resolution on the code", () => {
      let saved = commentOnCode(source, "open", { nth: 2 });
      saved = appendRoughdraftReply(saved, {
        parentId: "c1",
        message: "Needed.",
        id: "c2",
      });
      saved = markRoughdraftResolved(saved, { targetId: "c1", summary: "OK" });

      const items = extractRoughdraftReviewIndex(saved).items;
      expect(items.filter(({ id }) => id !== "c9")).toMatchObject([
        { id: "c1", status: "resolved", anchorText: "open", anchorLine: 3 },
        { id: "c2", parentId: "c1", text: "Needed." },
      ]);
      expect(highlights(saved)).toEqual([
        { ids: ["c1", "c2"], text: "open", before: "open(a);\n" },
      ]);
      expect(edit(saved, () => {})).toBe(saved);
    });

    it("still shows and saves a comment whose code was rewritten", () => {
      const rewritten = commentOnCode(source, "open", { nth: 2 })
        .replace(/open/g, "load")
        .replace(/quote(=|: )("?)load/, "quote$1$2open");
      const saved = edit(rewritten, (editor) => {
        editor.commands.insertContentAt(0, "Edited. ");
      });

      expect(saved).toContain("Edited.");
      for (const markdown of [rewritten, saved]) {
        expect(
          criticMarkdownToEditorState(markdown).comments.get("c1"),
        ).toMatchObject({
          content: "Why?",
          extraMetadata: { quote: "open", occurrence: "2" },
        });
        const item = extractRoughdraftReviewIndex(markdown).items[0];
        expect(item).toMatchObject({ id: "c1", anchorText: "open" });
        expect(item?.anchorLine).toBeNull();
      }
    });
  });

  it("leaves the code alone when a suggestion covers the text around it", () => {
    const code = "```ts\nopen(a);\n\n  close(b);\n```";
    const saved = edit(`Before.\n\n${code}\n\nAfter.\n`, (editor) => {
      editor.commands.selectAll();
      editor.commands.setCriticChange({
        kind: "deletion",
        changeId: "s1",
        createdAt: at,
      });
    });

    const markup = (text: string) => `{--${text}--}{${details("s1")}}`;
    expect(saved).toBe(
      `${markup("Before.")}\n\n${code}\n\n${markup("After.")}\n`,
    );
  });

  describe("in a longer document, which is saved block by block", () => {
    const source =
      "Plan\n====\n\nRun *this*:\n\n```ts\nopen(a);\nclose(a);\n```\n\n* One\n* Two\n\n```sh\nopen a\n```\n\nLast __words__ of \\*this\\* &lt;Plan&gt;,<br>on <kbd>K</kbd> <!-- soon -->.\n";
    const footer = `\n---\ncomments:\n  d1:\n    body: Nice plan.\n    by: user\n    at: "${at}"\n`;

    /** Changes the first place `from` appears in the document's text. */
    const replace = (from: string, to: string) => (editor: Editor) => {
      editor.state.doc.descendants((node, position) => {
        const index = node.isText ? node.text?.indexOf(from) : -1;
        if (index === undefined || index < 0) return true;
        const start = position + index;
        editor.view.dispatch(
          editor.state.tr.insertText(to, start, start + from.length),
        );
        return false;
      });
    };

    it.each([
      ["inline", source],
      ["YAML", source + footer],
    ])("keeps %s comments on two code blocks through later edits", (_, file) => {
      let saved = commentOnCode(file, "open", { nth: 2, id: "c1" });
      saved = commentOnCode(saved, "close", { content: "When?", id: "c2" });
      const commented = saved;

      expect(withoutCommentLines(saved).split("\n---\n")[0]?.trimEnd()).toBe(
        source.trimEnd(),
      );
      const onCode = [
        { ids: ["c2"], text: "close", before: "open(a);\n" },
        { ids: ["c1"], text: "open", before: "" },
      ];
      expect(highlights(saved)).toEqual(onCode);

      saved = edit(saved, replace("words", "lines"));
      expect(saved).toBe(commented.replace("words", "lines"));

      saved = edit(saved, replace("los", "hut"));
      expect(highlights(saved)).toEqual([
        { ...onCode[0], text: "chute" },
        onCode[1],
      ]);
      expect(
        extractRoughdraftReviewIndex(saved)
          .items.filter(({ id }) => id !== "d1")
          .map(({ id, anchorText }) => [id, anchorText]),
      ).toEqual([
        ["c2", "chute"],
        ["c1", "open"],
      ]);
    });

    it.each([
      ["inline", source],
      ["YAML", source + footer],
    ])("writes a comment that starts in the text and ends in code once, with %s details", (_, file) => {
      const saved = edit(file, (editor, comments) => {
        comments.set(
          "c1",
          createCriticComment({ id: "c1", content: "Why?", createdAt: at }),
        );
        let start = 0;
        let end = 0;
        editor.state.doc.descendants((node, position) => {
          if (node.text?.includes("Run")) start = position;
          if (!end && node.type.name === "codeBlock") end = position + 5;
        });
        editor.commands.setTextSelection({ from: start, to: end });
        editor.commands.setCommentRef({ commentIds: ["c1"] });
      });

      expect(saved).toContain("```ts\nopen(a);\nclose(a);\n```\n\n* One");
      expect(
        extractRoughdraftReviewIndex(saved).items.filter(
          ({ id }) => id === "c1",
        ),
      ).toHaveLength(1);
    });

    it.each([
      ["inline", source],
      ["YAML", source + footer],
    ])("keeps %s comments whose code is gone", (_, file) => {
      const rewritten = commentOnCode(file, "close").replace(
        "close(a);",
        "shut(a);",
      );

      expect(edit(rewritten, replace("words", "lines"))).toBe(
        rewritten.replace("words", "lines"),
      );
      const saved = edit(rewritten, replace("shut", "end"));
      expect(saved).toBe(rewritten.replace("shut", "end"));
    });

    it("finds each block's own lines, with the comments below its code", () => {
      const commented = commentOnCode(source, "open");
      const { blocks } = criticMarkdownToEditorState(commented);

      expect(
        blocks?.map(({ start, end }) => commented.slice(start, end)),
      ).toEqual([
        "Plan\n====",
        "Run *this*:",
        `\`\`\`ts\nopen(a);\nclose(a);\n\`\`\`\n\n{>>Why?<<}{${details("c1")} quote="open"}`,
        "* One\n* Two",
        "```sh\nopen a\n```",
        "Last __words__ of \\*this\\* &lt;Plan&gt;,<br>on <kbd>K</kbd> <!-- soon -->.",
      ]);
    });
  });

  it("removes the line with the comment", () => {
    const source = "Run:\n\n```ts\nopen(a);\n```\n\nDone.\n";

    expect(
      edit(commentOnCode(source, "open"), (editor, comments) => {
        comments.delete("c1");
        editor.commands.removeCommentId("c1");
      }),
    ).toBe(source);
  });

  describe("possible comments an earlier version left inside a fence", () => {
    const inline = `Run:\n\n\`\`\`ts\nconst a = 1;\n{==const==}{>>Why?<<}{${details("c1")}}{>>Because.<<}{id="c2" by="AI" at="${at}" re="c1"} b = 2;\n\`\`\`\n\nDone.\n`;
    const yaml = `Run:\n\n\`\`\`ts\nconst a = 1;\n{==const==}{>>Why?<<}{#c1} b = 2;\n\`\`\`\n\nDone.\n\n---\ncomments:\n  c1:\n    by: user\n    at: "${at}"\n  c2:\n    body: Because.\n    by: AI\n    at: "${at}"\n    re: c1\n`;

    it.each([
      ["inline", inline],
      ["YAML", yaml],
    ])("stay exactly as written with %s details, even when the text around them is edited", (_, source) => {
      expect(highlights(source)).toEqual([]);

      const saved = edit(source, (editor) => {
        editor.commands.insertContentAt(1, "Now ");
      });

      expect(saved).toBe(`Now ${source}`);
    });

    it.each([
      ["inline", inline],
      ["YAML", yaml],
    ])("become comments on that code once moved, with %s details", (_, source) => {
      const moved = moveCommentOutOfCode(source, "c1");

      expect(moved).toContain("```ts\nconst a = 1;\nconst b = 2;\n```\n");
      expect(highlights(moved)).toEqual([
        { ids: ["c1", "c2"], text: "const", before: "const a = 1;\n" },
      ]);
      expect(edit(moved, () => {})).toBe(moved);
    });
  });

  it.each([
    ["markup without details", "text", "{==example==}{>>comment<<}{#c1}"],
    ["a bare example", "", "{==example==}{>>comment<<}"],
    [
      "a complete example",
      "text",
      `{==example==}{>>comment<<}{${details("c1")}}`,
    ],
    [
      "an example of a comment on code",
      "text",
      `{>>comment<<}{${details("c1")} quote="example"}`,
    ],
  ])("leaves %s in a fence alone", (_, language, example) => {
    const source = `Intro.\n\n\`\`\`${language}\n${example}\n\`\`\`\n`;

    expect(criticMarkdownToEditorState(source).comments.size).toBe(0);
    expect(extractRoughdraftReviewIndex(source).items).toEqual([]);
    expect(
      edit(source, (editor) => {
        editor.commands.insertContentAt(1, "An ");
      }),
    ).toBe(`An ${source}`);
  });

  it("leaves a comment below code that quotes nothing to its paragraph", () => {
    const source = `\`\`\`ts\nopen();\n\`\`\`\n\n{>>Add a test.<<}{${details("c1")}}\n`;

    expect(
      extractRoughdraftReviewIndex(source).items[0]?.anchorText,
    ).toBeUndefined();
    expect(edit(source, () => {})).toBe(source);
  });
});
