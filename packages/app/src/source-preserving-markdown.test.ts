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
    ["Last words.", "Final words."],
    ["Rooms", "Our rooms"],
  ])("changes only the edited line: %s", (from, to) => {
    expect(save(authored, replaceText(from, to))).toBe(
      authored.replace(from, to),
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

  it("keeps Windows line endings", () => {
    expect(
      save("# T\r\n\r\nHi.\r\n\r\nBye.\r\n", replaceText("Bye", "Later")),
    ).toBe("# T\r\n\r\nHi.\r\n\r\nLater.\r\n");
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
