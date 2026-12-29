import fs from "node:fs";
import path from "node:path";
import { getSchema } from "@tiptap/core";
import { Fragment, type Node, Slice } from "@tiptap/pm/model";
import { Transform } from "@tiptap/pm/transform";
import { describe, expect, it } from "vitest";
import { buildLocationForLinkedMarkdownDocument } from "../src/app-navigation";
import {
  createCriticComment,
  criticMarkdownToEditorState,
} from "../src/critic-markup";
import { createEditorExtensions } from "../src/editor-extensions";
import { createSourcePreservingSerializer } from "../src/source-preserving-markdown";

/**
 * Reviews real plans and docs and checks that nothing but the review changed.
 * It reads this repository's own. To try others:
 * MARKDOWN_DIR=~/notes pnpm --filter @roughdraft/app exec vitest run test/real-files.test.ts
 */
const repository = path.resolve(import.meta.dirname, "../../..");
const root = process.env.MARKDOWN_DIR ?? repository;
const files = fs
  .globSync("**/*.md", {
    cwd: root,
    exclude: (name) =>
      /^(?:node_modules|dist|fixtures|test-results|\..+)$/.test(
        path.basename(name),
      ),
  })
  .sort();

const schema = getSchema(createEditorExtensions(""));
const added = "Zqx";

/** Words without formatting of their own, in the order they appear. */
function findPlainWords(doc: Node) {
  const words: { from: number; to: number }[] = [];
  doc.descendants((node, position, parent) => {
    if (!node.isText || node.marks.length || parent?.type.name === "codeBlock")
      return;
    const word = /[A-Za-z]{3,}/.exec(node.text ?? "");
    if (!word) return;
    const from = position + word.index;
    words.push({ from, to: from + word[0].length });
  });
  return words;
}

/** Takes the comment and the edited word back out of a saved file. */
function withoutReview(saved: string) {
  return saved
    .replace(/\{==(\w+)==\}\{>>Why\?<<\}(?:\{id="zqx"[^}]*\}|\{#zqx\})/, "$1")
    .replace(/\n {2}zqx:\n(?: {4}.*\n)+/, "\n")
    .replace(added, "");
}

// Some of these files are long.
describe("reviewing real Markdown files", { timeout: 30_000 }, () => {
  it.each(files)("changes only the reviewed text in %s", (file) => {
    const source = fs.readFileSync(path.join(root, file), "utf8");
    const original = criticMarkdownToEditorState(source, {
      resolveFileUrl: (href) => `http://127.0.0.1/api/asset?path=${href}`,
      resolveLinkUrl: (href) =>
        buildLocationForLinkedMarkdownDocument({
          projectPath: root,
          currentDocumentPath: file,
          href,
        }),
    });
    const save = createSourcePreservingSerializer(source, original);
    const doc = schema.nodeFromJSON(original.doc);
    expect(save(doc.toJSON(), original.comments)).toBe(source);

    const words = findPlainWords(doc);
    if (words.length < 3) return;
    const [commented, , edited] = [1, 2, 3].map(
      (part) => words[Math.floor((words.length * part) / 4)],
    );
    // From the end, so that earlier positions stay the same.
    const review = new Transform(doc);
    review.insert(edited.from, schema.text(added));
    review.addMark(
      commented.from,
      commented.to,
      schema.mark("commentRef", { commentIds: ["zqx"] }),
    );
    const top = review.doc.resolve(edited.from).before(1);
    review.replace(
      top,
      top,
      new Slice(
        Fragment.from(
          schema.node("paragraph", null, schema.text(`${added} paragraph.`)),
        ),
        0,
        0,
      ),
    );

    const comment = createCriticComment({ id: "zqx", content: "Why?" });
    const saved = save(
      review.doc.toJSON(),
      new Map([...original.comments, ["zqx", comment]]),
    );
    expect(saved).toContain("{>>Why?<<}");
    // Beside the new paragraph only blank lines can differ.
    const [head, tail] = saved.split(`${added} paragraph.`);
    const above = withoutReview(head.trimEnd());
    const below = withoutReview(tail.trimStart());
    const expected = source.replace(/\n?$/, "\n");
    expect(expected.slice(0, above.length)).toBe(above);
    expect(expected.slice(above.length).trimStart()).toBe(below);
  });
});
