import { Editor } from "@tiptap/core";
import { TextSelection, type Transaction } from "@tiptap/pm/state";
import { describe, expect, it } from "vitest";
import {
  createCriticChange,
  criticMarkdownToEditorState,
  editorStateToCriticMarkdown,
} from "./critic-markup";
import { createEditorExtensions } from "./editor-extensions";
import {
  getSelectedRanges,
  mapRanges,
  suggestContent,
  suggestDeletion,
} from "./suggesting-mode";

/**
 * Helper: build a tiptap Editor in JSDOM with the standard Roughdraft
 * extensions. Returns the editor after `onCreate` has fired.
 */
function createTestEditor(html?: string): Editor {
  const element = document.createElement("div");
  document.body.appendChild(element);

  return new Editor({
    element,
    extensions: createEditorExtensions(""),
    content: html,
  });
}

describe("feedback on HTML in the middle of a line", () => {
  const line = "Ship it on <kbd>Friday</kbd> <!-- ask Sam -->.";

  /** Opens the line and selects everything after "Ship it". */
  function selectHtml() {
    const editor = createTestEditor();
    editor.commands.setContent(criticMarkdownToEditorState(line).doc);
    editor.commands.setTextSelection({
      from: 1 + "Ship it".length,
      to: editor.state.doc.content.size - 2,
    });
    return editor;
  }

  const save = (editor: Editor) =>
    editorStateToCriticMarkdown(editor.getJSON(), new Map());

  it("removes the tags and comment when a suggested deletion is accepted", () => {
    const editor = selectHtml();
    const change = createCriticChange("deletion");
    editor.commands.setCriticChange(change);
    expect(save(editor)).toContain(
      "{--on <kbd>Friday</kbd> <!-- ask Sam -->--}",
    );

    editor.commands.acceptCriticChange(change.changeId);
    expect(save(editor)).toBe("Ship it.\n");
  });

  it("restores the line when a suggested deletion is rejected", () => {
    const editor = selectHtml();
    const change = createCriticChange("deletion");
    editor.commands.setCriticChange(change);
    editor.commands.rejectCriticChange(change.changeId);

    expect(save(editor)).toBe(`${line}\n`);
  });

  it("marks only the tag that was deleted when tags are nested", () => {
    const nested = '<b class="outer">one <b class="inner">two</b> three</b>';
    const editor = createTestEditor();
    editor.commands.setContent(criticMarkdownToEditorState(nested).doc);
    const end = editor.state.doc.content.size - 1;
    editor.commands.setTextSelection({ from: end - 1, to: end });
    editor.commands.setCriticChange(createCriticChange("deletion"));

    const saved = save(editor);
    expect(saved).toMatch(
      /^<b class="outer">one <b class="inner">two<\/b> three\{--<\/b>--\}\{[^}]*\}\n$/,
    );
    const reopened = criticMarkdownToEditorState(saved);
    expect(reopened.doc.content).toEqual(editor.getJSON().content);
  });

  it("removes the whole highlight when a comment is deleted", () => {
    const editor = selectHtml();
    editor.commands.addCommentId("c1");
    editor.commands.removeCommentId("c1");

    expect(editor.getHTML()).not.toContain("data-comment-ids");
  });
});

/** Types over the selection, or at the caret, in suggesting mode. */
function suggestingType(editor: Editor, text: string) {
  const { from, to } = editor.state.selection;
  const content = [editor.schema.text(text)];
  const { tr } = editor.state;
  suggestContent(tr, [{ from, to }], content);
  editor.view.dispatch(tr);
}

/**
 * Helper: simulate a Backspace press in suggesting mode.
 *
 * Mirrors the *fixed* handleKeyDown logic from PageCard.tsx: if the
 * character being deleted carries an addition/substitution-new mark it
 * is truly removed; otherwise it is marked as a deletion.
 */
function suggestingBackspace(editor: Editor) {
  const { state } = editor.view;
  const { selection } = state;
  let from = selection.from;
  const to = selection.to;

  if (selection.empty) {
    from = Math.max(1, selection.from - 1);
  }

  if (from === to) return;

  const { tr } = state;
  suggestDeletion(tr, [{ from, to }]);
  const mappedPos = tr.mapping.map(from, -1);
  tr.setSelection(TextSelection.create(tr.doc, mappedPos));
  tr.scrollIntoView();
  editor.view.dispatch(tr);
}

/**
 * Helper: simulate Ctrl+Backspace (word-delete backward) in suggesting mode.
 *
 * Mirrors the handleKeyDown logic from PageCard.tsx for
 * event.key === "Backspace" && (event.ctrlKey || event.altKey).
 */
function suggestingCtrlBackspace(editor: Editor) {
  const { state } = editor.view;
  const { selection } = state;

  const $pos = state.doc.resolve(selection.from);
  const blockStart = $pos.start($pos.depth);

  const textBefore = state.doc.textBetween(blockStart, selection.from);
  const match = textBefore.match(/\S+\s*$/);
  const from = match
    ? selection.from - match[0].length
    : Math.max(blockStart, selection.from - 1);
  const to = selection.to;

  if (from === to) return;

  const { tr } = state;
  suggestDeletion(tr, [{ from, to }]);
  const mappedPos = tr.mapping.map(from, -1);
  tr.setSelection(TextSelection.create(tr.doc, mappedPos));
  tr.scrollIntoView();
  editor.view.dispatch(tr);
}

/**
 * Helper: simulate Ctrl+Delete (word-delete forward) in suggesting mode.
 */
function suggestingCtrlDelete(editor: Editor) {
  const { state } = editor.view;
  const { selection } = state;

  const from = selection.from;
  const $pos = state.doc.resolve(selection.to);
  const blockEnd = $pos.end($pos.depth);

  const textAfter = state.doc.textBetween(selection.to, blockEnd);
  const match = textAfter.match(/^\s*\S+/);
  const to = match
    ? selection.to + match[0].length
    : Math.min(blockEnd, selection.to + 1);

  if (from === to) return;

  const { tr } = state;
  suggestDeletion(tr, [{ from, to }]);
  const mappedPos = tr.mapping.map(to, -1);
  tr.setSelection(TextSelection.create(tr.doc, mappedPos));
  tr.scrollIntoView();
  editor.view.dispatch(tr);
}

/**
 * Helper: simulate Cut (Ctrl+X) in suggesting mode.
 *
 * Mirrors the handleKeyDown logic from PageCard.tsx for cut.
 * Addition/substitution-new text is truly deleted; original text gets
 * a deletion mark.
 */
function suggestingCut(editor: Editor) {
  const { state } = editor.view;
  const { selection } = state;
  if (selection.empty) return;

  const from = selection.from;
  const to = selection.to;

  const { tr } = state;
  suggestDeletion(tr, [{ from, to }]);
  editor.view.dispatch(tr.scrollIntoView());
}

function getMarks(editor: Editor): Array<{ text: string; kind: string }> {
  const marks: Array<{ text: string; kind: string }> = [];
  editor.state.doc.descendants((node) => {
    if (!node.isText) return;
    for (const mark of node.marks) {
      if (mark.type.name === "criticChange") {
        marks.push({ text: node.text ?? "", kind: mark.attrs.kind as string });
      }
    }
  });
  return marks;
}

describe("suggesting mode type-over inside an insertion", () => {
  it("should replace addition text in-place when typing over a selection that is entirely within an addition", () => {
    const editor = createTestEditor("<p>Hello world</p>");

    editor.view.dispatch(
      editor.state.tr.setSelection(TextSelection.create(editor.state.doc, 6)),
    );

    for (const char of " threr") {
      suggestingType(editor, char);
    }
    expect(editor.state.doc.textContent).toBe("Hello threr world");

    editor.view.dispatch(
      editor.state.tr.setSelection(
        TextSelection.create(editor.state.doc, 9, 12),
      ),
    );

    suggestingType(editor, "ere");

    expect(editor.state.doc.textContent).toBe("Hello there world");

    const marks = getMarks(editor);
    expect(
      marks.some(
        (mark) =>
          mark.kind === "substitution-old" || mark.kind === "substitution-new",
      ),
    ).toBe(false);
    expect(marks.some((mark) => mark.kind === "addition")).toBe(true);

    editor.destroy();
  });

  it("should still create a substitution when typing over original text", () => {
    const editor = createTestEditor("<p>Hello world</p>");

    editor.view.dispatch(
      editor.state.tr.setSelection(
        TextSelection.create(editor.state.doc, 7, 12),
      ),
    );

    suggestingType(editor, "planet");

    expect(editor.state.doc.textContent).toBe("Hello worldplanet");

    const marks = getMarks(editor);
    expect(marks.some((mark) => mark.kind === "substitution-old")).toBe(true);
    expect(marks.some((mark) => mark.kind === "substitution-new")).toBe(true);

    editor.destroy();
  });
});

describe("suggesting mode backspace inside an insertion", () => {
  it("should delete the last character of a suggested insertion rather than marking it as a deletion", () => {
    const editor = createTestEditor("<p>Hello world</p>");

    // Place cursor at end of "Hello" (position 6 in ProseMirror)
    editor.view.dispatch(
      editor.state.tr.setSelection(TextSelection.create(editor.state.doc, 6)),
    );

    // Type " there" in suggesting mode → creates an addition mark
    for (const char of " there") {
      suggestingType(editor, char);
    }

    // Verify the addition mark exists
    let hasAdditionMark = false;
    editor.state.doc.descendants((node) => {
      if (!node.isText) return;
      for (const mark of node.marks) {
        if (
          mark.type.name === "criticChange" &&
          mark.attrs.kind === "addition"
        ) {
          hasAdditionMark = true;
        }
      }
    });
    expect(hasAdditionMark).toBe(true);

    // The full text should now be "Hello there world"
    expect(editor.state.doc.textContent).toBe("Hello there world");

    // Now press Backspace — this should delete "e" from the addition,
    // leaving "Hello ther world" with "addition" mark on " ther"
    suggestingBackspace(editor);

    // Correct behaviour: "e" is simply removed because it was part of the
    // user's own suggested insertion — it was never committed content.
    expect(editor.state.doc.textContent).toBe("Hello ther world");

    // No deletion mark should exist
    let hasDeletionMark = false;
    editor.state.doc.descendants((node) => {
      if (!node.isText) return;
      for (const mark of node.marks) {
        if (
          mark.type.name === "criticChange" &&
          mark.attrs.kind === "deletion"
        ) {
          hasDeletionMark = true;
        }
      }
    });
    expect(hasDeletionMark).toBe(false);

    editor.destroy();
  });

  it("should still mark original text as a deletion when backspacing", () => {
    const editor = createTestEditor("<p>Hello world</p>");

    // Place cursor after "Hello " (position 7)
    editor.view.dispatch(
      editor.state.tr.setSelection(TextSelection.create(editor.state.doc, 7)),
    );

    // Backspace on original text → should create a deletion mark
    suggestingBackspace(editor);

    // The text content stays the same (deletion marks don't remove text)
    expect(editor.state.doc.textContent).toBe("Hello world");

    // There should be a deletion mark on the space character
    let hasDeletionMark = false;
    editor.state.doc.descendants((node) => {
      if (!node.isText) return;
      for (const mark of node.marks) {
        if (
          mark.type.name === "criticChange" &&
          mark.attrs.kind === "deletion"
        ) {
          hasDeletionMark = true;
        }
      }
    });
    expect(hasDeletionMark).toBe(true);

    editor.destroy();
  });

  it("should fully remove a suggested insertion when all characters are backspaced", () => {
    const editor = createTestEditor("<p>Hello world</p>");

    editor.view.dispatch(
      editor.state.tr.setSelection(TextSelection.create(editor.state.doc, 6)),
    );

    // Type "X" in suggesting mode
    suggestingType(editor, "X");
    expect(editor.state.doc.textContent).toBe("HelloX world");

    // Backspace "X" — should completely remove it
    suggestingBackspace(editor);
    expect(editor.state.doc.textContent).toBe("Hello world");

    // No critic marks should remain
    let hasCriticMark = false;
    editor.state.doc.descendants((node) => {
      if (!node.isText) return;
      for (const mark of node.marks) {
        if (mark.type.name === "criticChange") {
          hasCriticMark = true;
        }
      }
    });
    expect(hasCriticMark).toBe(false);

    editor.destroy();
  });
});

describe("Ctrl+Backspace should not cross paragraph boundaries", () => {
  it("should not mark text from the previous paragraph when Ctrl+Backspace is pressed at the start of a paragraph", () => {
    const editor = createTestEditor(
      "<p>First paragraph</p><p>Second paragraph</p>",
    );

    // Place cursor at the start of "Second paragraph"
    // Doc structure: <doc><p>First paragraph</p><p>Second paragraph</p></doc>
    // Position 1: start of first paragraph
    // Position 16: end of "First paragraph" (15 chars)
    // Position 17: after first paragraph close
    // Position 18: start of second paragraph content
    editor.view.dispatch(
      editor.state.tr.setSelection(TextSelection.create(editor.state.doc, 18)),
    );

    // Ctrl+Backspace should not reach into the first paragraph
    suggestingCtrlBackspace(editor);

    // The first paragraph should be untouched — no deletion marks
    const marks = getMarks(editor);
    const firstParagraphDeletions = marks.filter(
      (m) => m.kind === "deletion" && "First paragraph".includes(m.text),
    );
    expect(firstParagraphDeletions).toHaveLength(0);

    editor.destroy();
  });
});

describe("Ctrl+Delete should not cross paragraph boundaries", () => {
  it("should not mark text from the next paragraph when Ctrl+Delete is pressed at the end of a paragraph", () => {
    const editor = createTestEditor(
      "<p>First paragraph</p><p>Second paragraph</p>",
    );

    // Place cursor at the end of "First paragraph" (position 16)
    editor.view.dispatch(
      editor.state.tr.setSelection(TextSelection.create(editor.state.doc, 16)),
    );

    // Ctrl+Delete should not reach into the second paragraph
    suggestingCtrlDelete(editor);

    // The second paragraph should be untouched — no deletion marks
    const marks = getMarks(editor);
    const secondParagraphDeletions = marks.filter(
      (m) => m.kind === "deletion" && "Second paragraph".includes(m.text),
    );
    expect(secondParagraphDeletions).toHaveLength(0);

    editor.destroy();
  });
});

describe("Cut in suggesting mode should delete addition text, not mark it", () => {
  it("should truly delete addition text when cutting a selection that includes it", () => {
    const editor = createTestEditor("<p>Hello world</p>");

    // Place cursor at end of "Hello" and type " new" as suggestion
    editor.view.dispatch(
      editor.state.tr.setSelection(TextSelection.create(editor.state.doc, 6)),
    );
    for (const char of " new") {
      suggestingType(editor, char);
    }
    expect(editor.state.doc.textContent).toBe("Hello new world");

    // Select " new" (positions 6..10 — the addition text)
    editor.view.dispatch(
      editor.state.tr.setSelection(
        TextSelection.create(editor.state.doc, 6, 10),
      ),
    );

    // Cut — addition text should be deleted, not marked as deletion
    suggestingCut(editor);

    // The addition text should be gone
    expect(editor.state.doc.textContent).toBe("Hello world");

    // No deletion marks should exist (the addition text was never committed)
    const marks = getMarks(editor);
    const deletionMarks = marks.filter((m) => m.kind === "deletion");
    expect(deletionMarks).toHaveLength(0);

    editor.destroy();
  });

  it("should mark original text as deletion and delete addition text in a mixed selection", () => {
    const editor = createTestEditor("<p>Hello world</p>");

    // Type " new" after "Hello"
    editor.view.dispatch(
      editor.state.tr.setSelection(TextSelection.create(editor.state.doc, 6)),
    );
    for (const char of " new") {
      suggestingType(editor, char);
    }
    expect(editor.state.doc.textContent).toBe("Hello new world");

    // Select "o new w" — includes original "o", addition " new", and original " w"
    // In the doc: "Hello new world"
    //              ^    ^^^^
    // Position 5 = "o", positions 6-9 = " new" (addition), position 10 = " ", position 11 = "w"
    editor.view.dispatch(
      editor.state.tr.setSelection(
        TextSelection.create(editor.state.doc, 5, 12),
      ),
    );

    suggestingCut(editor);

    // Addition text " new" should be deleted; "o" and " w" should have deletion marks
    const marks = getMarks(editor);
    const additionMarks = marks.filter((m) => m.kind === "addition");
    expect(additionMarks).toHaveLength(0);

    const deletionMarks = marks.filter((m) => m.kind === "deletion");
    expect(deletionMarks.length).toBeGreaterThan(0);

    editor.destroy();
  });
});

describe("Type-with-selection should delete addition text, not mark as substitution-old", () => {
  it("should delete addition text and insert new addition when typing over a suggestion", () => {
    const editor = createTestEditor("<p>Hello world</p>");

    // Type " new" after "Hello"
    editor.view.dispatch(
      editor.state.tr.setSelection(TextSelection.create(editor.state.doc, 6)),
    );
    for (const char of " new") {
      suggestingType(editor, char);
    }
    expect(editor.state.doc.textContent).toBe("Hello new world");

    // Select " new" (the addition text at positions 6-10)
    editor.view.dispatch(
      editor.state.tr.setSelection(
        TextSelection.create(editor.state.doc, 6, 10),
      ),
    );

    // Type " replaced" over the selection
    suggestingType(editor, " replaced");

    // The addition text should be replaced, not marked as substitution-old
    const marks = getMarks(editor);
    const subOldMarks = marks.filter((m) => m.kind === "substitution-old");
    expect(subOldMarks).toHaveLength(0);

    // The new text should be an addition (or substitution-new if mixed)
    expect(editor.state.doc.textContent).toContain("replaced");

    editor.destroy();
  });
});

const by = 'by="user" at="2026-04-23T18:00:00.000Z"';
// Items are written {s1}, {s2 with="s1"} or {c2 re="s1"} here, and in full in the
// file.
const expand = (markdown: string) =>
  markdown.replace(/\{([sc]\d)( (?:re|with)="\w+")?\}/g, `{id="$1" ${by}$2}`);
const shorten = (markdown: string) =>
  markdown.replace(
    /\{id="(\w+)" by="user" at="[^"]+"( (?:re|with)="\w+")?\}/g,
    "{$1$2}",
  );

/**
 * Saves an edit to the text between the brackets, or at a caret in `[]`. A line
 * break is written ⏎.
 */
function edit(
  markdown: string,
  place: string,
  run: (tr: Transaction, from: number, to: number) => void,
) {
  const { doc, comments } = criticMarkdownToEditorState(expand(markdown));
  const editor = new Editor({
    element: document.createElement("div"),
    extensions: createEditorExtensions(""),
    content: doc,
  });
  const from = place.indexOf("[") + 1;
  const to = place.indexOf("]");
  expect(editor.state.doc.textContent).toBe(place.replace(/[[\]⏎]/g, ""));

  const { tr } = editor.state;
  run(tr, from, to);
  editor.view.dispatch(tr);
  const saved = editorStateToCriticMarkdown(editor.getJSON(), comments);
  editor.destroy();

  const reread = criticMarkdownToEditorState(saved);
  expect(editorStateToCriticMarkdown(reread.doc, reread.comments)).toBe(saved);
  return shorten(saved);
}

const typeX = (markdown: string, place: string) =>
  edit(markdown, place, (tr, from, to) =>
    suggestContent(tr, [{ from, to }], [tr.doc.type.schema.text("X")]),
  );
const remove = (markdown: string, place: string) =>
  edit(markdown, place, (tr, from, to) => suggestDeletion(tr, [{ from, to }]));

/** Opens a saved file and accepts or rejects suggestions in it: all, or `ids`. */
function resolve(
  markdown: string,
  answer: "accept" | "reject",
  ids = [...markdown.matchAll(/\{(s\d)[ }]/g)].map(([, id]) => id),
) {
  const { doc, comments } = criticMarkdownToEditorState(expand(markdown));
  const editor = new Editor({
    element: document.createElement("div"),
    extensions: createEditorExtensions(""),
    content: doc,
  });
  for (const id of ids) {
    if (answer === "accept") editor.commands.acceptCriticChange(id);
    else editor.commands.rejectCriticChange(id);
  }
  const saved = editorStateToCriticMarkdown(editor.getJSON(), comments);
  editor.destroy();
  return shorten(saved);
}

describe("suggesting mode in commented text", () => {
  it.each([
    [
      "a new insertion",
      "{==Use one two.==}{>>Why?<<}{c1}\n",
      "Use one[] two.",
      "{==Use one{++X++}{s1} two.==}{>>Why?<<}{c1}\n",
    ],
    [
      "a replacement of its last word",
      "Use {==one two==}{>>Why?<<}{c1} three.\n",
      "Use one [two] three.",
      "Use {==one {~~two~>X~~}{s1}==}{>>Why?<<}{c1} three.\n",
    ],
    [
      "a replacement that starts before it",
      "Use {==one two==}{>>Why?<<}{c1} three.\n",
      "[Use one] two three.",
      "{=={~~Use one~>X~~}{s1} two==}{>>Why?<<}{c1} three.\n",
    ],
    [
      "a replacement beside escaped characters",
      "{==Use \\*one\\* &amp; two.==}{>>Why?<<}{c1}\n",
      "Use *[one]* & two.",
      "{==Use \\*{~~one~>X~~}{s1}\\* &amp; two.==}{>>Why?<<}{c1}\n",
    ],
    [
      "a replacement of escaped characters",
      "{==Use \\*one\\* &amp; two.==}{>>Why?<<}{c1}\n",
      "Use [*one*] & two.",
      "{==Use {~~\\*one\\*~>X~~}{s1} &amp; two.==}{>>Why?<<}{c1}\n",
    ],
    [
      "a replacement beside HTML in the line",
      "{==Use <kbd>one</kbd> two.==}{>>Why?<<}{c1}\n",
      "[Use] <kbd>one</kbd> two.",
      "{=={~~Use~>X~~}{s1} <kbd>one</kbd> two.==}{>>Why?<<}{c1}\n",
    ],
    [
      "a replacement of part of an HTML element",
      '{==Use <b id="tag">one two</b> three.==}{>>Why?<<}{c1}\n',
      "Use one [two] three.",
      '{==Use <b id="tag">one {~~two~>X~~}{s1}</b> three.==}{>>Why?<<}{c1}\n',
    ],
    [
      "text next to a suggestion with a reply in an HTML element",
      '{==Use <b id="tag">one {++two++}{s1}{>>Sure<<}{c2 re="s1"}</b> three.==}{>>Why?<<}{c1}\n',
      "Use[] one two three.",
      '{==Use{++X++}{s2} <b id="tag">one {++two++}{s1}{>>Sure<<}{c2 re="s1"}</b> three.==}{>>Why?<<}{c1}\n',
    ],
    [
      "a replacement in the second part of a highlight split by a tag",
      '<b id="tag">one {==two==}{>>Why?<<}{c1}</b>{== now==}{#c1}.\n',
      "one two [now].",
      '<b id="tag">one {==two==}{>>Why?<<}{c1}</b>{== {~~now~>X~~}{s1}==}{#c1}.\n',
    ],
    [
      "a suggestion with a reply before a tag that splits the highlight",
      '<b id="tag">one {==two {++or++}{s1}{>>Sure<<}{c2 re="s1"}==}{>>Why?<<}{c1}</b>{== now==}{#c1}.\n',
      "one two or n[]ow.",
      '<b id="tag">one {==two {++or++}{s1}{>>Sure<<}{c2 re="s1"}==}{>>Why?<<}{c1}</b>{== n{++X++}{s2}ow==}{#c1}.\n',
    ],
    [
      "more text in a suggestion that has a reply",
      '{==Use {++one++}{s1}{>>Sure<<}{c2 re="s1"} two.==}{>>Why?<<}{c1}\n',
      "Use one[] two.",
      '{==Use {++oneX++}{s1}{>>Sure<<}{c2 re="s1"} two.==}{>>Why?<<}{c1}\n',
    ],
    [
      "a suggestion typed over from start to end",
      '{==Use {++one++}{s1}{>>Sure<<}{c2 re="s1"} two.==}{>>Why?<<}{c1}\n',
      "Use [one] two.",
      '{==Use {++X++}{s1}{>>Sure<<}{c2 re="s1"} two.==}{>>Why?<<}{c1}\n',
    ],
  ])("writes the comment once around %s", (_, markdown, place, expected) => {
    expect(typeX(markdown, place)).toBe(expected);
  });

  it("leaves text typed at the edge of a comment out of it", () => {
    expect(typeX("Use {==one==}{>>Why?<<}{c1} two.\n", "Use one[] two.")).toBe(
      "Use {==one==}{>>Why?<<}{c1}{++X++}{s1} two.\n",
    );
  });

  // Places are found in the text alone, so count two for each new block.
  it.each([
    [
      "deletes from one paragraph into the next",
      "One two.\n\nThree four.\n",
      { from: 5, to: 16 },
      "",
      'One {--two.--}{s1}\n\n{--Three--}{s2 with="s1"} four.\n',
    ],
    [
      "replaces from one paragraph into the next",
      "One two.\n\nThree four.\n",
      { from: 5, to: 16 },
      "X",
      'One {--two.--}{s1}\n\n{~~Three~>X~~}{s2 with="s1"} four.\n',
    ],
    [
      "puts new text beside the old when the selection ends at the next paragraph",
      "One two.\n\nThree four.\n",
      { from: 5, to: 11 },
      "X",
      "One {~~two.~>X~~}{s1}\n\nThree four.\n",
    ],
    [
      "joins a deletion that is already there",
      "One {--two--}{s1}.\n\nThree four.\n",
      { from: 8, to: 16 },
      "",
      'One {--two.--}{s1}\n\n{--Three--}{s2 with="s1"} four.\n',
    ],
    [
      "types inside a deletion",
      "One {--two three--}{s1} four.\n",
      { from: 8, to: 8 },
      "X",
      "One {--two three--}{s1}{++X++}{s2} four.\n",
    ],
    [
      "does not reuse the id of a first part that is gone",
      'One two {--three--}{s2 with="s3"}.\n',
      { from: 1, to: 4 },
      "",
      '{--One--}{s4} two {--three--}{s2 with="s3"}.\n',
    ],
    [
      "gives repeated ids from an older version their own",
      "One {--two.--}{s1}\n\n{--Three--}{s1} four.\n",
      { from: 22, to: 22 },
      "X",
      'One {--two.--}{s1}\n\n{--Three--}{s2 with="s1"} four.{++X++}{s3}\n',
    ],
  ])("%s, with one id for each part", (_, markdown, range, text, expected) => {
    const { doc, comments } = criticMarkdownToEditorState(expand(markdown));
    const editor = createTestEditor();
    editor.commands.setContent(doc);
    const { tr } = editor.state;
    if (text) suggestContent(tr, [range], [editor.schema.text(text)]);
    else suggestDeletion(tr, [range]);
    editor.view.dispatch(tr);

    expect(
      shorten(editorStateToCriticMarkdown(editor.getJSON(), comments)),
    ).toBe(expected);
    editor.destroy();
  });

  it("gives the ends of a deletion that text was put into an id each", () => {
    const editor = createTestEditor();
    editor.commands.setContent(
      criticMarkdownToEditorState(expand("One {--two three--}{s1} four.\n"))
        .doc,
    );
    editor.view.dispatch(editor.state.tr.insert(8, editor.schema.text("X")));

    expect(
      shorten(editorStateToCriticMarkdown(editor.getJSON(), new Map())),
    ).toBe('One {--two--}{s1}X {--three--}{s2 with="s1"} four.\n');
    editor.destroy();
  });

  describe("over table cells", () => {
    const table = (one: string, two: string) =>
      `| A   | B   |\n| --- | --- |\n| ${one} | ${two} |\n`;

    /** Opens the table with both cells of its last row selected. */
    function selectCells(one: string, two: string) {
      const { doc, comments } = criticMarkdownToEditorState(
        expand(table(one, two)),
      );
      const editor = createTestEditor();
      editor.commands.setContent(doc);
      const cells: number[] = [];
      editor.state.doc.descendants((node, pos) => {
        if (node.type.name === "tableCell") cells.push(pos);
      });
      editor.commands.setCellSelection({
        anchorCell: cells[0],
        headCell: cells[1],
      });
      const save = () =>
        shorten(editorStateToCriticMarkdown(editor.getJSON(), comments));
      return {
        editor,
        save,
        ranges: getSelectedRanges(editor.state.selection),
      };
    }

    it("keeps a deletion in one piece beside two others", () => {
      const { editor, save } = selectCells(
        "{--One--}{s1} two",
        "{--Three--}{s2} four",
      );
      // Everything after the words that are already going.
      const ranges = getSelectedRanges(editor.state.selection).map(
        ({ from, to }, index) => ({ from: from + [3, 5][index], to }),
      );
      const { tr } = editor.state;
      suggestDeletion(tr, ranges);
      editor.view.dispatch(tr);

      editor.commands.rejectCriticChange("s3");
      expect(save()).toBe(table("{--One--}{s1} two", "{--Three--}{s2} four"));
      editor.destroy();
    });

    it("follows the cells through later edits", () => {
      const { editor, save, ranges } = selectCells("One", "Two");
      const clear = editor.state.tr.delete(ranges[0].from, ranges[0].to);
      const left = mapRanges(ranges, clear);
      expect(
        left.map(({ from, to }) => clear.doc.textBetween(from, to)),
      ).toEqual(["Two"]);

      const clearRest = editor.state.tr
        .delete(ranges[1].from, ranges[1].to)
        .delete(ranges[0].from, ranges[0].to);
      const caret = mapRanges(ranges, clearRest);
      suggestContent(clearRest, caret, [editor.schema.text("X")]);
      editor.view.dispatch(clearRest);
      expect(save()).toBe(table("{++X++}{s1}", "   "));
      editor.destroy();
    });
  });

  it("links the parts in the YAML of a file that keeps its details there", () => {
    const markdown =
      'One two.\n\nThree four.{>>Why?<<}{#c1}\n\n---\ncomments:\n  c1:\n    by: user\n    at: "2026-04-23T18:00:00.000Z"\n';
    const { doc, comments, endmatter } = criticMarkdownToEditorState(markdown);
    const editor = createTestEditor();
    editor.commands.setContent(doc);
    const { tr } = editor.state;
    suggestDeletion(tr, [{ from: 5, to: 16 }]);
    editor.view.dispatch(tr);

    const saved = editorStateToCriticMarkdown(editor.getJSON(), comments, {
      endmatter,
    });
    expect(saved).toContain("One {--two.--}{#s1}\n\n{--Three--}{#s2} four.");
    expect(saved).toMatch(/ {2}s2:\n( {4}.*\n)* {4}with: s1\n/);
    editor.destroy();
  });

  it("deletes a line break between the words, and rejecting puts it back", () => {
    const markdown = "One two.  \nThree four.\n";
    const editor = createTestEditor();
    editor.commands.setContent(criticMarkdownToEditorState(markdown).doc);
    const save = () =>
      shorten(editorStateToCriticMarkdown(editor.getJSON(), new Map()));
    const { tr } = editor.state;
    suggestDeletion(tr, [{ from: 5, to: 15 }]);
    editor.view.dispatch(tr);
    expect(save()).toBe("One {--two.  \nThree--}{s1} four.\n");

    editor.commands.rejectCriticChange("s1");
    expect(save()).toBe(markdown);
    editor.commands.undo();
    editor.commands.acceptCriticChange("s1");
    expect(save()).toBe("One four.\n");
    editor.destroy();
  });

  describe("from one comment into the next", () => {
    const twoComments =
      "{==one two==}{>>Why?<<}{c1} {==three four==}{>>How?<<}{c2}\n";
    const deleted =
      '{==one {--two--}{s1}==}{>>Why?<<}{c1} {=={--three--}{s2 with="s1"} four==}{>>How?<<}{c2}\n';

    it.each([
      [
        "part of both",
        "one [two three] four",
        '{==one {--two--}{s1}==}{>>Why?<<}{c1} {=={~~three~>X~~}{s2 with="s1"} four==}{>>How?<<}{c2}\n',
      ],
      [
        "part of the first and all of the second",
        "one [two three four]",
        '{==one {--two--}{s1}==}{>>Why?<<}{c1} {~~three four~>X~~}{s2 with="s1"}{>>How?<<}{c2}\n',
      ],
      [
        "all of the first and part of the second",
        "[one two three] four",
        '{--one two--}{s1}{>>Why?<<}{c1} {=={~~three~>X~~}{s2 with="s1"} four==}{>>How?<<}{c2}\n',
      ],
      [
        "all of both",
        "[one two three four]",
        '{--one two--}{s1}{>>Why?<<}{c1} {~~three four~>X~~}{s2 with="s1"}{>>How?<<}{c2}\n',
      ],
    ])("splits a replacement of %s, and rejecting it puts both comments back on their own words", (_, place, expected) => {
      expect(typeX(twoComments, place)).toBe(expected);
      expect(resolve(expected, "reject")).toBe(twoComments);
    });

    it("splits a deletion so both comments keep their words", () => {
      expect(remove(twoComments, "one [two three] four")).toBe(deleted);
      expect(resolve(deleted, "reject")).toBe(twoComments);
    });

    it("starts a second deletion when deleting a character at a time", () => {
      expect(
        edit(twoComments, "one [two three] four", (tr, from, to) => {
          for (let position = from; position < to; position += 1) {
            suggestDeletion(tr, [{ from: position, to: position + 1 }]);
          }
        }),
      ).toBe(deleted.replace(' with="s1"', ""));
    });

    it("splits once for each further comment", () => {
      expect(
        typeX(
          "{==one==}{>>A<<}{c1} and {==two==}{>>B<<}{c2} {==three==}{>>C<<}{c3} four\n",
          "[one and two three four]",
        ),
      ).toBe(
        '{--one and--}{s1}{>>A<<}{c1} {--two--}{s2 with="s1"}{>>B<<}{c2} {~~three four~>X~~}{s3 with="s1"}{>>C<<}{c3}\n',
      );
    });
  });
});

describe("a suggestion in one piece", () => {
  it.each([
    [
      "in the middle of struck-out text",
      "Use {--one--}{s1} two.\n",
      "Use o[]ne two.",
      "Use {--one--}{s1}{++X++}{s2} two.\n",
    ],
    [
      "in the middle of struck-out text in two formats",
      "Use {--one **two**--}{s1} three.\n",
      "Use o[]ne two three.",
      "Use {--one **two**--}{s1}{++X++}{s2} three.\n",
    ],
    [
      "over part of struck-out text",
      "Use {--one--}{s1} two.\n",
      "Use o[n]e two.",
      "Use {--one--}{s1}{++X++}{s2} two.\n",
    ],
    [
      "in the middle of replaced text",
      "Use {~~one~>1~~}{s1} two.\n",
      "Use o[]ne1 two.",
      "Use {~~one~>X1~~}{s1} two.\n",
    ],
    [
      "over parts of replaced text and its replacement",
      "Use {~~one~>12~~}{s1} two.\n",
      "Use o[ne1]2 two.",
      "Use {~~one~>X2~~}{s1} two.\n",
    ],
    [
      "over an insertion and part of the struck-out text after it",
      "Use {++12++}{s1}{--one--}{s2} two.\n",
      "Use 1[2o]ne two.",
      "Use {++1++}{s1}{--one--}{s2}{++X++}{s3} two.\n",
    ],
  ])("types %s", (_, markdown, place, expected) => {
    expect(typeX(markdown, place)).toBe(expected);
  });

  it.each([
    [
      "part of replaced text",
      "Use {~~one~>1~~}{s1} two.\n",
      "Use o[n]e1 two.",
      "Use {~~one~>1~~}{s1} two.\n",
    ],
    [
      "part of struck-out text",
      "Use {--one--}{s1} two.\n",
      "Use o[n]e two.",
      "Use {--one--}{s1} two.\n",
    ],
  ])("leaves %s struck out when it's deleted again", (_, markdown, place, expected) => {
    expect(remove(markdown, place)).toBe(expected);
  });

  describe("beside or around text that's already struck out", () => {
    const struck = "Use {--one--}{s1} two.\n";

    it("replaces only the rest of the selection, and each can be answered alone", () => {
      const replaced = "Use {--one--}{s1} {~~two~>X~~}{s2}.\n";
      expect(typeX(struck, "Use o[ne two].")).toBe(replaced);

      expect(resolve(replaced, "reject", ["s2"])).toBe(struck);
      expect(resolve(replaced, "accept", ["s2"])).toBe(
        "Use {--one--}{s1} X.\n",
      );
      expect(resolve(replaced, "reject", ["s1"])).toBe(
        "Use one {~~two~>X~~}{s2}.\n",
      );
      expect(resolve(replaced, "accept", ["s1"])).toBe(
        "Use {~~two~>X~~}{s2}.\n",
      );
    });

    it.each([
      [
        "that ends in it",
        struck,
        "[Use o]ne two.",
        "{~~Use~>X~~}{s2} {--one--}{s1} two.\n",
      ],
      [
        "all around it",
        struck,
        "[Use one two].",
        '{--Use--}{s2} {--one--}{s1} {~~two~>X~~}{s3 with="s2"}.\n',
      ],
      [
        "that starts in a replacement",
        "Use {~~one~>1~~}{s1} two.\n",
        "Use o[ne1 two].",
        "Use {--one--}{s1} {~~two~>X~~}{s2}.\n",
      ],
      [
        "that starts in a deletion someone replied to",
        '{--one--}{s1}{>>Sure<<}{c1 re="s1"} two.\n',
        "o[ne two].",
        '{--one--}{s1}{>>Sure<<}{c1 re="s1"} {~~two~>X~~}{s2}.\n',
      ],
    ])("keeps it whole in a replacement %s", (_, markdown, place, expected) => {
      expect(typeX(markdown, place)).toBe(expected);
    });

    it("answers a replacement on both sides of it at once, and leaves it alone", () => {
      const replaced = typeX(struck, "[Use one two].");
      expect(resolve(replaced, "reject", ["s2"])).toBe(struck);
      expect(resolve(replaced, "accept", ["s2"])).toBe("{--one--}{s1} X.\n");
    });

    it("adds the rest of a deleted selection to the same deletion", () => {
      expect(remove(struck, "[Use one two].")).toBe("{--Use one two--}{s1}.\n");
    });
  });

  describe("over a line break", () => {
    const original = "Use one  \ntwo now.\n";

    it.each([
      [
        "the words around it",
        "Use [one⏎two] now.",
        "Use {~~one  \ntwo~>X~~}{s1} now.\n",
        "Use X now.\n",
      ],
      [
        "the word before it",
        "Use [one⏎]two now.",
        "Use {~~one  \n~>X~~}{s1}two now.\n",
        "Use Xtwo now.\n",
      ],
      [
        "the word after it",
        "Use one[⏎two] now.",
        "Use one{~~  \ntwo~>X~~}{s1} now.\n",
        "Use oneX now.\n",
      ],
      [
        "only the break",
        "Use one[⏎]two now.",
        "Use one{~~  \n~>X~~}{s1}two now.\n",
        "Use oneXtwo now.\n",
      ],
    ])("replaces %s", (_, place, expected, accepted) => {
      expect(typeX(original, place)).toBe(expected);
      expect(resolve(expected, "accept")).toBe(accepted);
      expect(resolve(expected, "reject")).toBe(original);
    });

    it.each([
      [
        "the words around it",
        "Use one[⏎two] now.",
        "Use one{--  \ntwo--}{s1} now.\n",
        "Use one now.\n",
      ],
      [
        "only the break",
        "Use one[⏎]two now.",
        "Use one{--  \n--}{s1}two now.\n",
        "Use onetwo now.\n",
      ],
    ])("deletes %s", (_, place, expected, accepted) => {
      expect(remove(original, place)).toBe(expected);
      expect(resolve(expected, "accept")).toBe(accepted);
      expect(resolve(expected, "reject")).toBe(original);
    });

    it("joins the break to the letters deleted before it", () => {
      expect(
        edit(original, "Use on[e⏎t]wo now.", (tr, from, to) => {
          for (let position = to; position > from; position -= 1) {
            suggestDeletion(tr, [{ from: position - 1, to: position }]);
          }
        }),
      ).toBe("Use on{--e  \nt--}{s1}wo now.\n");
    });

    it("keeps comments on either side on their own words", () => {
      const commented =
        "{==one==}{>>Why?<<}{c1}  \n{==two==}{>>How?<<}{c2} now\n";
      const replaced =
        '{--one  \n--}{s1}{>>Why?<<}{c1}{~~two~>X~~}{s2 with="s1"}{>>How?<<}{c2} now\n';
      expect(typeX(commented, "[one⏎two] now")).toBe(replaced);
      expect(resolve(replaced, "accept")).toContain("X");
    });
  });
});
