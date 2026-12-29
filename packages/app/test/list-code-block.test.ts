import { Editor } from "@tiptap/core";
import { expect, it, onTestFinished } from "vitest";
import {
  createCriticComment,
  criticMarkdownToEditorState,
} from "../src/critic-markup";
import { createEditorExtensions } from "../src/editor-extensions";
import { createSourcePreservingSerializer } from "../src/source-preserving-markdown";

const numbered = "1. ```ts\n   open(a);\n   ```\n2. Done.\n";

function openList(source: string) {
  const state = criticMarkdownToEditorState(source);
  const editor = new Editor({
    extensions: createEditorExtensions(""),
    content: state.doc,
  });
  onTestFinished(() => editor.destroy());
  const serialize = createSourcePreservingSerializer(source, state);
  const comments = new Map(state.comments);
  return {
    editor,
    comments,
    save: () => serialize(editor.getJSON(), comments),
  };
}

it.each([
  ["numbered", numbered],
  ["bullet", "- ```ts\n  open(a);\n  ```\n- Done.\n"],
  ["task", "- [x] ```ts\n  open(a);\n  ```\n- [ ] Done.\n"],
])("keeps the markers when editing code that starts a %s list", (_, source) => {
  const { editor, save } = openList(source);
  expect(editor.isActive("codeBlock")).toBe(true);
  editor.commands.insertContent("await ");
  expect(save()).toBe(source.replace("open(a);", "await open(a);"));
});

it("keeps a comment on the code in the first numbered item after reopening", () => {
  const { editor, comments, save } = openList(numbered);
  const from = editor.state.selection.from;
  editor.commands.setTextSelection({ from, to: from + "open".length });
  comments.set("c1", createCriticComment({ id: "c1", content: "Why?" }));
  editor.commands.setCommentRef({ commentIds: ["c1"] });

  const saved = save();
  expect(saved).toMatch(/^1\. ```ts\n/);
  expect(saved).toMatch(/\n2\. Done\.\n$/);
  const reopened = openList(saved);
  expect(reopened.editor.isActive("orderedList")).toBe(true);
  expect(reopened.editor.isActive("codeBlock")).toBe(true);
  expect(reopened.comments.get("c1")?.content).toBe("Why?");
  expect(
    reopened.editor.view.dom.querySelector(".comment-anchor[data-comment-ids]")
      ?.textContent,
  ).toBe("open");
});

it("inserts a line of code without starting another list item on Enter", () => {
  const { editor, save } = openList(numbered);
  editor.commands.setTextSelection(editor.state.selection.$from.end());
  editor.commands.keyboardShortcut("Enter");
  editor.commands.insertContent("next();");
  expect(save()).toBe(numbered.replace("open(a);", "open(a);\n   next();"));
});
