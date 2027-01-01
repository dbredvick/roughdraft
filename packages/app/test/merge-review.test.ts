import fs from "node:fs";
import path from "node:path";
import { getSchema } from "@tiptap/core";
import { EditorState } from "@tiptap/pm/state";
import { describe, expect, it } from "vitest";
import { criticMarkdownToEditorState } from "../src/critic-markup";
import { createEditorExtensions } from "../src/editor-extensions";
import {
  getMarkdownChanges,
  getOwnMarkdown,
  mergeMarkdown,
  mergeReview,
  updateDocument,
} from "../src/merge-review";
import { createSourcePreservingSerializer } from "../src/source-preserving-markdown";

const schema = getSchema(createEditorExtensions(""));

function read(markdown: string) {
  const state = criticMarkdownToEditorState(markdown);
  return { doc: schema.nodeFromJSON(state.doc), comments: state.comments };
}

/** The saved file, after the reviewer and the agent both changed `base`. */
function merge(
  base: string,
  ours: string,
  theirs: string,
  options?: Parameters<typeof mergeReview>[3],
) {
  const own = read(ours);
  const merged = mergeReview(read(base), own, read(theirs), options);
  if (!merged) return null;

  // The open editor has to end up with exactly the merged document.
  const { tr } = EditorState.create({ doc: own.doc });
  updateDocument(tr, merged.doc);
  expect(tr.doc.toJSON()).toEqual(merged.doc.toJSON());

  return createSourcePreservingSerializer(
    theirs,
    criticMarkdownToEditorState(theirs),
  )(merged.doc.toJSON(), merged.comments);
}

/** The text a comment or suggestion is on, after the file was read again. */
function getAnchorText(doc: ReturnType<typeof read>["doc"], id: string) {
  let text = "";
  doc.descendants((node) => {
    const isOnText = node.marks.some(
      ({ attrs }) => attrs.changeId === id || attrs.commentIds?.includes(id),
    );
    if (isOnText) text += node.textContent;
  });
  return text;
}

const meta = (id: string, more = "") =>
  `{id="${id}" by="user" at="2027-01-01T00:00:00.000Z"${more}}`;
const comment = (text: string, note: string, id: string) =>
  `{==${text}==}{>>${note}<<}${meta(id)}`;

describe("merging a changed file into a review", () => {
  const plan = "# Plan\n\nShip on Friday.\n\nTell the team.\n\nThen rest.\n";

  it("keeps a comment and an agent's edit to another paragraph", () => {
    const commented = plan.replace("Friday", comment("Friday", "Why?", "c1"));
    expect(merge(plan, commented, plan.replace("the team", "everyone"))).toBe(
      commented.replace("the team", "everyone"),
    );
  });

  it("keeps both where the agent moves the commented paragraph down", () => {
    const commented = plan.replace("Friday", comment("Friday", "Why?", "c1"));
    expect(
      merge(
        plan,
        commented,
        plan.replace("# Plan\n", "# Plan\n\nA summary.\n"),
      ),
    ).toBe(commented.replace("# Plan\n", "# Plan\n\nA summary.\n"));
  });

  it("asks when the agent rewrote or removed the commented paragraph", () => {
    const commented = plan.replace("Friday", comment("Friday", "Why?", "c1"));
    for (const replacement of [
      "Ship on Monday.",
      "Friday it is.",
      "Something else entirely.",
      "",
    ]) {
      expect(
        merge(plan, commented, plan.replace("Ship on Friday.", replacement)),
      ).toBeNull();
    }
  });

  it("keeps a suggestion and an edit to another item of the same list", () => {
    const list = "- One\n- Two\n  - Deep\n- Three\n";
    const suggested = list.replace("One", `{~~One~>First~~}${meta("s1")}`);
    expect(merge(list, suggested, list.replace("Deep", "Deeper"))).toBe(
      suggested.replace("Deep", "Deeper"),
    );
    expect(merge(list, suggested, list.replace("One", "Uno"))).toBeNull();
  });

  it("keeps a comment in a table that gets another row", () => {
    const table = "| A | B |\n| --- | --- |\n| one | two |\n";
    const merged = merge(
      table,
      table.replace("one", comment("one", "Why?", "c1")),
      `${table}| three | four |\n`,
    );
    expect(merged).toContain(comment("one", "Why?", "c1"));
    expect(merged).toContain("| three | four |");
  });

  it("keeps the agent's reply and a comment on the same paragraph", () => {
    const base = `${comment("Ship", "When?", "c1")} on Friday.\n`;
    const own = base.replace("Friday", comment("Friday", "Why?", "c2"));
    const reply = `{>>Soon.<<}${meta("c3", ' re="c1"')}`;
    const merged = merge(base, own, base.replace(" on", `${reply} on`));
    expect(merged).toContain(comment("Friday", "Why?", "c2"));
    expect(merged).toContain(reply);
  });

  it("asks when one side replaced the words the other commented on", () => {
    const commented = plan.replace("Friday", comment("Friday", "Why?", "c1"));
    for (const words of ["NOW", "Fri or Saturday", "Friyay"]) {
      const edited = plan.replace("Friday", words);
      expect(merge(plan, edited, commented)).toBeNull();
      expect(merge(plan, commented, edited)).toBeNull();
    }
  });

  it("asks when the agent replied on words that were replaced", () => {
    const base = plan.replace("Friday", comment("Friday", "Why?", "c1"));
    const reply = `{>>The date is set.<<}${meta("c2", ' re="c1"')}`;
    expect(
      merge(
        base,
        plan.replace("Friday", "NOW"),
        base.replace("}.\n", `}${reply}.\n`),
      ),
    ).toBeNull();
  });

  it("keeps the agent's comment on words that got a suggestion", () => {
    const suggested = plan.replace(
      "Friday",
      `{~~Friday~>Monday~~}${meta("s1")}`,
    );
    const commented = plan.replace("Friday", comment("Friday", "Why?", "c1"));
    const merged = read(merge(plan, suggested, commented) ?? "");
    expect(merged.comments.get("c1")?.content).toBe("Why?");
    expect(getAnchorText(merged.doc, "c1")).toContain("Friday");
    expect(getAnchorText(merged.doc, "s1")).toBe("FridayMonday");
  });

  it("keeps the agent's comment on other words of an edited paragraph", () => {
    const merged = merge(
      plan,
      plan.replace("Ship", "Launch"),
      plan.replace("Friday", comment("Friday", "Why?", "c1")),
    );
    expect(merged).toBe(
      plan
        .replace("Ship", "Launch")
        .replace("Friday", comment("Friday", "Why?", "c1")),
    );
  });

  it("gives a comment a new id when the agent's has the same one", () => {
    const own = plan.replace("Friday", comment("Friday", "Mine", "c1"));
    const file = plan.replace("rest", comment("rest", "The agent's", "c1"));
    expect(merge(plan, own, file)).toBe(
      file.replace("Friday", comment("Friday", "Mine", "c2")),
    );
  });

  it("doesn't repeat a comment that reached the file before its answer", () => {
    const own = plan.replace("Friday", comment("Friday", "Why?", "c1"));
    const file = own.replace("the team", "everyone");
    expect(merge(plan, own, file)).toBe(file);
  });

  it("asks when the agent deletes a thread that got a reply", () => {
    const base = `# Plan\n\n${comment("Ship", "When?", "c1")} it.\n`;
    const own = base.replace(" it", `{>>Today?<<}${meta("c2", ' re="c1"')} it`);
    expect(merge(base, own, "# Plan\n\nShip it.\n")).toBeNull();
  });

  it("reopens a thread that the agent resolved as a reply was added", () => {
    const base = `${comment("Ship", "When?", "c1")} it.\n`;
    const own = base.replace(
      " it",
      `{>>Not yet!<<}${meta("c2", ' re="c1"')} it`,
    );
    const merged = merge(
      base,
      own,
      `{==Ship==}{>>When?<<}${meta("c1", ' resolved="Done"')} it.\n`,
    );
    expect(merged).toContain("Not yet!");
    expect(merged).not.toContain("resolved");
  });

  it("keeps paragraphs that both added in the same place", () => {
    expect(merge(plan, `${plan}\nMine.\n`, `${plan}\nThe agent's.\n`)).toBe(
      `${plan}\nMine.\n\nThe agent's.\n`,
    );
  });

  it("asks when both rewrote the same paragraph", () => {
    expect(
      merge(
        plan,
        plan.replace("Ship on Friday.", "Wait for approval."),
        plan.replace("Ship on Friday.", "Nobody knows yet.\n\nReally."),
      ),
    ).toBeNull();
  });

  it("counts what's still being written as a change to its passage", () => {
    const base = `${comment("Ship", "When?", "c1")} on Friday.\n\nRest.\n`;
    const unfinished = {
      commentDrafts: new Map([["c1", "When exactly?"]]),
      suggestionRanges: [],
    };
    const onRest = {
      commentDrafts: new Map(),
      suggestionRanges: [{ from: 19, to: 22 }],
    };
    const friday = base.replace("Friday", "Monday");
    const rest = base.replace("Rest", "Sleep");
    expect(merge(base, base, friday, { unfinished })).toBeNull();
    expect(merge(base, base, rest, { unfinished })).toBe(rest);
    expect(merge(base, base, friday, { unfinished: onRest })).toBe(friday);
    expect(merge(base, base, rest, { unfinished: onRest })).toBeNull();
  });

  it("keeps details that the document doesn't show from the new file", () => {
    const base = `---\ntitle: Plan\n---\n\n${plan}`;
    const own = base.replace("Friday", comment("Friday", "Why?", "c1"));
    expect(merge(base, own, base.replace("title: Plan", "title: New"))).toBe(
      own.replace("title: Plan", "title: New"),
    );
  });
});

describe("copying what the file doesn't have", () => {
  const plan =
    "# Plan\n\nRead [the notes](https://old.test).\n\n![Chart](old.png)\n\n## Rollout\n\n```js\nship();\n\nrest();\n```\n\nShip on Friday.\n\nTell the team.\n";
  const copy = (own: string, base = plan) => getOwnMarkdown(base, own);

  it("rebuilds the exact draft from the changes to each repository Markdown file", () => {
    const root = path.resolve(import.meta.dirname, "../../..");
    const files = fs.globSync(
      ["*.md", "docs/**/*.md", "packages/**/*.md", ".codex/skills/**/*.md"],
      {
        cwd: root,
        exclude: (name) =>
          /^(node_modules|dist|test-results)$/.test(path.basename(name)),
      },
    );
    expect(files).toContain("README.md");
    const edits = {
      delete: (text: string) => text.replace(/^[\s\S]*?\n\n/, ""),
      move: (text: string) =>
        text.replace(/^([\s\S]*?)\n\n([\s\S]*)$/, "$2\n\n$1"),
      join: (text: string) => text.replace("\n\n", " "),
      split: (text: string) => text.replace(/(\S) (\S)/, "$1\n\n$2"),
      replace: (text: string) => text.replace(/\S+(\s*)$/, "Monday.$1"),
    };
    const together = (text: string) =>
      Object.values(edits).reduce((draft, edit) => edit(draft), text);
    for (const file of files) {
      const base = fs.readFileSync(path.join(root, file), "utf8");
      for (const [name, edit] of Object.entries({ ...edits, together })) {
        const draft = edit(base);
        const changes = getMarkdownChanges(base, draft);
        let rebuilt = base;
        for (const { offset, before, after } of changes.reverse()) {
          const end = offset + before.length;
          expect(rebuilt.slice(offset, end), `${file} (${name})`).toBe(before);
          rebuilt = rebuilt.slice(0, offset) + after + rebuilt.slice(end);
        }
        expect(rebuilt, `${file} (${name})`).toBe(draft);
      }
    }
  });

  it("locates an addition by the original words even if the lines have shifted on disk", () => {
    const base = "# Plan\n\nShip Friday.\n\nTell the team.\n";
    const own = base.replace("Tell", "Order lunch.\n\nTell");
    expect(copy(own, base)).toBe(
      "Added before “Tell the team.” (original line 5)\nOrder lunch.\n\n",
    );
  });

  it("locates an addition with no original words to quote", () => {
    expect(copy("Start here.", "")).toBe(
      "Added at the start of the file\nStart here.",
    );
  });

  it.each([
    ["Intro words.\n\nShip Friday.", "Ship Monday."],
    ["Ship Friday.", "Order.\n\nShip Monday."],
  ])("shows adjacent edits to %j together when the paragraph count changes", (before, after) => {
    const wrap = (text: string) => `# Plan\n\n${text}\n\nTell the team.\n`;
    expect(copy(wrap(after), wrap(before))).toBe(
      `Before (original line 3)\n${before}\n\nAfter\n${after}`,
    );
  });

  it.each([
    "One.",
    "One.\n",
    "One.\n\n",
  ])("locates an appended paragraph after the last words of %j", (base) => {
    expect(copy("One.\n\nTwo.\n", base)).toContain(
      "Added after “One.” (original line 1)",
    );
  });

  it("locates an extra blank line before the following paragraph", () => {
    const base = "One.\n\nTwo.\n\nThree.\n";
    expect(copy(base.replace("Three.", "\nThree."), base)).toBe(
      'Added before “Three.” (original line 5)\n"\\n"',
    );
  });

  it("distinguishes additions, deletions and changes to repeated passages", () => {
    expect(copy("New.\n\nSame.\n", "Same.\n")).toBe(
      "Added before “Same.” (original line 1)\nNew.\n\n",
    );
    expect(copy("", "Gone.\n")).toBe("Deleted (original line 1)\nGone.\n");
    expect(copy("One.\n", "One.\n\nGone.\n")).toContain(
      "Deleted (original line 3)",
    );
    expect(copy("Same.\n\nNow.\n", "Same.\n\nSame.\n")).toBe(
      "Before (original line 3)\nSame.\n\nAfter\nNow.",
    );
    expect(copy("Same.\r\n", "Same.\n")).toContain('"\\r\\n"');
  });

  it.each([
    [
      "a link's address",
      "https://old.test",
      "https://new.test",
      "Read [the notes](https://new.test).",
    ],
    ["an image's address", "old.png", "new.png", "![Chart](new.png)"],
    ["a heading's level", "## Rollout", "### Rollout", "### Rollout"],
    [
      "a code block's language",
      "```js",
      "```ts",
      "```ts\nship();\n\nrest();\n```",
    ],
    ["bold", "Friday", "**Friday**", "Ship on **Friday**."],
  ])("copies %s, alone and beside other edits", (_name, from, to, expected) => {
    const own = plan.replace(from, to);
    const before = expected.replace(to, from);
    const alone = copy(own);
    expect(alone).toContain(before);
    expect(alone).toContain(expected);
    const edited = copy(own.replace("the team", "everyone"));
    expect(edited).toContain(alone);
    expect(edited).toContain("Tell everyone.");
    const commented = copy(
      own.replace("team", comment("team", "All of it?", "c1")),
    );
    expect(commented).toContain(alone);
    expect(commented).toContain("All of it?");
  });

  it("copies a new comment or reply as its text", () => {
    const own = plan.replace("team", comment("team", "All of it?", "c1"));
    expect(copy(own)).toBe("All of it?");
    const reply = `{>>Yes.<<}${meta("c2", ' re="c1"')}`;
    expect(copy(own.replace(".\n\nTell", `.\n\n${reply}Tell`), own)).toContain(
      "Yes.",
    );
    expect(copy(own.replace("All of it?", "Who?"), own)).toBe("Who?");
  });

  it("keeps a source-only edit alongside a submitted comment", () => {
    const base = "- One\n\nShip Friday.\n";
    const draft = `* One\n\nShip ${comment("Friday", "Why?", "c1")}.\n`;
    const copied = copy(draft, base);
    expect(copied).toContain("- One");
    expect(copied).toContain("* One");
    expect(copied).toContain("Why?");
  });

  it("keeps the original words and the full suggested edits", () => {
    const own = plan
      .replace("team", `{~~team~>**whole** company~~}${meta("s1")}`)
      .replace(
        "Friday.",
        `Friday.{++ Or [later](https://new.test).++}${meta("s2")}`,
      );
    const copied = copy(own);
    expect(copied).toContain("Ship on Friday.");
    expect(copied).toContain("Tell the team.");
    expect(copied).toContain("{++ Or [later](https://new.test).++}");
    expect(copied).toContain("{~~team~>**whole** company~~}");
  });

  it("shows what's struck out, and what was decided about it", () => {
    const own = plan
      .replace(" on Friday", `{-- on Friday--}${meta("s1")}`)
      .replace("team", comment("team", "All of it?", "c1"));
    expect(copy(own)).toContain("{-- on Friday--}");
    expect(copy(own)).toContain("All of it?");
    const decided = copy(plan.replace("the team", "everyone"), own);
    expect(decided).toContain("Ship on Friday.");
    expect(decided).toContain("Tell everyone.");
  });
});

describe("merging Markdown in the code view", () => {
  const base = "# Plan\n\nOne\nmore.\n\nTwo.\n";

  it("keeps changes to different paragraphs", () => {
    expect(
      mergeMarkdown(
        base,
        base.replace("more", "less"),
        base.replace("Two.", "Two!\n\nThree."),
      ),
    ).toBe("# Plan\n\nOne\nless.\n\nTwo!\n\nThree.\n");
    expect(mergeMarkdown(base, `${base}\nMine.\n`, `${base}\nFile.\n`)).toBe(
      `${base}\nMine.\n\nFile.\n`,
    );
  });

  it.each([
    ["a leading blank line", "\n\nOpen.", "\nOpen."],
    ["a blank line inside a fence", "\n\n\nvalue", "\n\nvalue"],
    ["trailing spaces inside a fence", "field  \n", "field\n"],
    ["a blank line between paragraphs", "Open.\n\n\n", "Open.\n\n"],
    ["the final newline", "End.\n", "End."],
  ])("keeps either side's deletion of %s alongside another edit", (_, from, to) => {
    const start =
      "\n\nOpen.\n\n\n```text\nheading field  \n\n\nvalue field\n```\n\nClose the meeting.\n\nEnd.\n";
    const deletion = start.replace(from, to);
    const edit = start.replace(
      "Close the meeting.",
      "Agent added a checklist.",
    );
    const expected = edit.replace(from, to);
    expect(mergeMarkdown(start, deletion, edit)).toBe(expected);
    expect(mergeMarkdown(start, edit, deletion)).toBe(expected);
  });

  it("asks if the other side changes or removes the same separator", () => {
    const start = "One.\n\n\nTwo.";
    const own = "One.\n\nTwo.";
    expect(mergeMarkdown(start, own, "One.\n\n\n\nTwo.")).toBeNull();
    expect(mergeMarkdown(start, own, "Two.")).toBeNull();
    expect(mergeMarkdown(start, "Two.", own)).toBeNull();
    expect(mergeMarkdown("One.\n\n", "One.\n", own)).toBeNull();
  });

  it("preserves spaces when separating simultaneous additions", () => {
    expect(mergeMarkdown(base, `${base}\nMine.  `, `${base}\nFile.`)).toBe(
      `${base}\nMine.  \n\nFile.`,
    );
    expect(
      mergeMarkdown(base, `${base}\nMine.  `, `${base}\nMine.`),
    ).toBeNull();
  });

  it("asks when both gave a new comment the same id", () => {
    const own = base.replace("more", comment("more", "Mine", "c1"));
    const file = base.replace("Two", comment("Two", "The agent's", "c1"));
    expect(mergeMarkdown(base, own, file)).toBeNull();
    expect(mergeMarkdown(base, own, own.replace("Two", "Three"))).toBe(
      own.replace("Two", "Three"),
    );
  });

  it("asks about the same paragraph, even for different lines of it", () => {
    expect(
      mergeMarkdown(
        base,
        base.replace("One", "First"),
        base.replace("more", "less"),
      ),
    ).toBeNull();
  });
});
