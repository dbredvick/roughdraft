import type { JSONContent } from "@tiptap/core";
import { describe, expect, it } from "vitest";
import {
  createCriticComment,
  criticMarkdownToEditorState,
} from "./critic-markup";
import { createSourcePreservingSerializer } from "./source-preserving-markdown";

/** Opens `source`, lets `edit` change the editor's document, and saves it. */
function save(source: string, edit: (doc: JSONContent) => void = () => {}) {
  const original = criticMarkdownToEditorState(source);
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
      "HTML shown as written",
      "Hi.\n<!-- note -->\n<details>\n<summary>S</summary>\n\n**x**\n</details>\n\n- One\n  <!-- in a list -->\n\nBye.\n",
    ],
  ])("keeps %s while the reader edits elsewhere", (_name, source) => {
    expect(save(source)).toBe(source);
    expect(save(source, replaceText("Bye.", "Done."))).toBe(
      source.replace("Bye.", "Done."),
    );
  });

  it("ignores the empty paragraph the editor keeps after a final table", () => {
    const source = "# T\n\nHi.\n\n|a|b|\n|---|---|\n|1|2|\n";

    expect(
      save(source, (doc) => doc.content?.push({ type: "paragraph" })),
    ).toBe(source);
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
    "Ship now&#32;",
    "Ship now&#x20;",
    "Ship &#32; now",
  ])("keeps encoded spaces and adjacent plain spaces when editing %s", (line) => {
    const source = `${line}\n`;
    expect(save(source, replaceText("Ship", "Send"))).toBe(
      source.replace("Ship", "Send"),
    );
  });

  it("does not restore a literal the reader replaced", () => {
    const source = "Ship &lt; or \\* today\n";
    expect(save(source, replaceText("<", "less than"))).toBe(
      "Ship less than or \\* today\n",
    );
  });

  it("does not substitute arbitrary source from an inline HTML attribute", () => {
    const source = 'Ship <span data-markdown-escape="other">visible</span>\n';
    expect(save(source, replaceText("Ship", "Send"))).toBe("Send visible\n");
  });

  it("leaves newly typed Markdown and ordinary punctuation unescaped", () => {
    const source = "Ship A & B, 2 * 3, foo_bar and 1 < 2.\n";
    expect(save(source, replaceText("Ship", "Send **x**"))).toBe(
      source.replace("Ship", "Send **x**"),
    );
  });

  it("keeps the rest of the file when a table cell is edited", () => {
    const saved = save(authored, replaceText("Blue", "Green"));
    const [before, after] = authored.split(/\| Room[\s\S]*4 \|\n/);

    expect(saved.startsWith(before ?? "")).toBe(true);
    expect(saved.endsWith(after ?? "")).toBe(true);
    expect(saved).toMatch(/^\| Green \| +4 +\|$/m);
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

  it("does not split a list to keep its other bullets", () => {
    const source = "# T\n\nIntro.\n\n* One\n\n* Two\n\n* Three\n";
    const saved = save(source, replaceText("Two", "2"));

    expect(criticMarkdownToEditorState(saved).doc.content).toHaveLength(3);
    expect(saved).toContain("- 2");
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

    expect(saveWith("Two", "2")).toContain("- 2");
    expect(saveWith("Two", "Two")).toBe(source);
    expect(saveWith("Intro.", "Start.")).toBe(
      source.replace("Intro.", "Start."),
    );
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

  it("saves a changed comment even when its anchor is untouched", () => {
    const source =
      '# Review\n\nCheck {==this==}{>>Why?<<}{id="c1" by="user" at="2026-12-28T10:00:00.000Z"}.\n\n* Done\n';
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
