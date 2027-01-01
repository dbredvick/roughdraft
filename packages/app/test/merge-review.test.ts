import fs from "node:fs";
import path from "node:path";
import { getSchema } from "@tiptap/core";
import { EditorState } from "@tiptap/pm/state";
import { describe, expect, it } from "vitest";
import { criticMarkdownToEditorState } from "../src/critic-markup";
import { createEditorExtensions } from "../src/editor-extensions";
import {
  getMarkdownChanges,
  getMarkdownConflict,
  getOwnMarkdown,
  keepsBothSides,
  mergeReview,
  previewSavedFeedback,
  updateDocument,
} from "../src/merge-review";
import { SavedReview } from "../src/saved-review";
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
  if (!merged || "passage" in merged) return null;

  // The open editor has to end up with exactly the merged document.
  const { tr } = EditorState.create({ doc: own.doc });
  updateDocument(tr, merged.doc);
  expect(tr.doc.toJSON()).toEqual(merged.doc.toJSON());

  const markdown = createSourcePreservingSerializer(
    theirs,
    criticMarkdownToEditorState(theirs),
  )(merged.doc.toJSON(), merged.comments);
  return keepsBothSides(
    { base, ours, theirs, merged: markdown },
    merged.renamed,
  )
    ? markdown
    : null;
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

  it("shows only the matched passage, even when the file also changed above it", () => {
    const own = plan.replace("Friday", comment("Friday", "Why?", "c1"));
    const file = plan
      .replace("# Plan", "# New plan")
      .replace("Friday", "**Monday**");
    expect(mergeReview(read(plan), read(own), read(file))).toEqual({
      passage: "Ship on Monday.",
    });
  });

  const launchDraft = {
    commentDrafts: new Map([["c1", "Can we wait?"]]),
    suggestionRanges: [],
  };

  it("matches the rewritten launch date past an insertion and a deletion", () => {
    const own = read(plan.replace("Friday", comment("Friday", "", "c1")));
    const file = read(
      "# Plan\n\nPricing starts at $10.\n\nShip on Monday.\n\nThen rest.\n",
    );
    const options = { unfinished: launchDraft };
    expect(mergeReview(read(plan), own, file, options)).toEqual({
      passage: "Ship on Monday.",
      reattachId: "c1",
    });
    const moved = mergeReview(read(plan), own, file, {
      ...options,
      reattachId: "c1",
    });
    expect(moved && "doc" in moved && getAnchorText(moved.doc, "c1")).toBe(
      "Ship on Monday.",
    );
  });

  it.each([
    "Pricing starts at $10.\n\nSign up today.",
    "Ship on Monday.\n\nShip on Tuesday.",
  ])("quotes the group without moving a draft when the match is unclear: %s", (group) => {
    const own = read(plan.replace("Friday", comment("Friday", "", "c1")));
    const file = read(`# Plan\n\n${group}\n\nThen rest.\n`);
    expect(
      mergeReview(read(plan), own, file, { unfinished: launchDraft }),
    ).toEqual({
      passage: group,
    });
  });

  it("distinguishes a removed passage from a replacement containing a suggestion", () => {
    const own = read(plan.replace("Friday", comment("Friday", "Why?", "c1")));
    const removed = read(plan.replace("Ship on Friday.\n\n", ""));
    expect(mergeReview(read(plan), own, removed)).toEqual({ passage: null });
    const suggested = read(
      plan.replace("Friday", `{~~Friday~>Monday~~}${meta("s1")}`),
    );
    expect(mergeReview(read(plan), own, suggested)).toMatchObject({
      passage: expect.stringContaining("{~~Friday~>Monday~~}"),
    });
  });

  it("won’t move the draft if the reviewer edited the document after the notice appeared", () => {
    const own = read(
      plan
        .replace("Friday", comment("Friday", "", "c1"))
        .replace("rest", "wait"),
    );
    expect(own.comments.get("c1")?.content).toBe("");
    const file = read(plan.replace("Friday", "Monday"));
    expect(
      mergeReview(read(plan), own, file, {
        unfinished: {
          commentDrafts: new Map([["c1", "Can we wait?"]]),
          suggestionRanges: [],
        },
        reattachId: "c1",
      }),
    ).toEqual({ passage: "Ship on Monday." });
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
      `{==Ship==}{>>When?<<}${meta("c1", ' status="resolved" resolved="Done"')} it.\n`,
    );
    expect(merged).toContain("Not yet!");
    expect(merged).not.toContain("resolved");
  });

  it.each([
    ["text", "Why?", "Why not?"],
    ["status", '"}.', '" status="resolved"}.'],
  ])("keeps either side's change to a comment's %s", (_name, from, to) => {
    const base = plan.replace("Friday", comment("Friday", "Why?", "c1"));
    const changed = base.replace(from, to);
    const edited = base.replace("Then rest", "Then celebrate");
    const expected = changed.replace("Then rest", "Then celebrate");
    expect(merge(base, changed, edited)).toBe(expected);
    expect(merge(base, edited, changed)).toBe(expected);
  });

  it.each([
    ["author", 'by="user"', 'by="Reviewer"'],
    ["time", "2027-01-01", "2027-01-02"],
    ["id", 'id="c1"', 'id="c2"'],
  ])("asks before merging a local change to a comment's %s", (_, from, to) => {
    const base = plan.replace("Friday", comment("Friday", "Why?", "c1"));
    const edited = base.replace("Then rest", "Then celebrate");
    expect(
      mergeReview(read(base), read(base.replace(from, to)), read(edited)),
    ).toBeNull();
  });

  it("accepts a change of author from the file", () => {
    const base = plan.replace("Friday", comment("Friday", "Why?", "c1"));
    const edited = base.replace("Then rest", "Then celebrate");
    expect(
      merge(base, edited, base.replace('by="user"', 'by="Reviewer"')),
    ).toBe(edited.replace('by="user"', 'by="Reviewer"'));
  });

  it("asks when the time of a comment or suggestion was changed", () => {
    for (const item of [
      comment("Friday", "Why?", "c1"),
      `{~~Friday~>Monday~~}${meta("s1")}`,
    ]) {
      const base = plan.replace("Friday", item);
      const changed = base.replace("2027-01-01", "2027-01-02");
      const edited = base.replace("Then rest", "Then celebrate");
      expect(merge(base, changed, edited)).toBeNull();
    }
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

describe("writes from an older copy of a saved review", () => {
  const plan = "# Plan\n\nShip on Friday.\n\nTell the team.\n";
  const commented = plan.replace("Friday", comment("Friday", "Why?", "c1"));
  const suggested = commented.replace(
    "team",
    `{~~team~>company~~}${meta("s1")}`,
  );
  const edit = (copy: string) => copy.replace("# Plan", "# Launch");

  const page = (content: string) => ({
    id: "plan",
    title: "Plan",
    content,
    version: "current",
  });

  it("previews only the missing feedback whether the writer missed one save or both", () => {
    const review = new SavedReview();
    review.record(plan, commented);
    review.record(commented, suggested);
    for (const copy of [plan, commented]) {
      const incoming = edit(copy);
      const base = review.previewBase(page(suggested), page(incoming))?.base;
      expect(merge(base ?? suggested, suggested, incoming)).toBe(
        edit(suggested),
      );
    }
  });

  it.each([
    ["addition", "Friday{++ at noon++}"],
    ["deletion", "{--Friday--}"],
    ["substitution", "{~~Friday~>Monday~~}"],
  ])("restores a hand-written %s beside the new file edits", (_kind, markup) => {
    const saved = plan.replace("Friday", markup);
    const incoming = plan.replace("the team", "everyone");
    const review = new SavedReview();
    review.record(plan, saved);

    const base = review.previewBase(page(saved), page(incoming))?.base;

    expect(base).toBeDefined();
    expect(previewSavedFeedback(base ?? saved, saved, incoming)).toBe(
      saved.replace("the team", "everyone"),
    );
  });

  it("quotes the written passage when the prose around saved feedback changes", () => {
    const heading = "---\r\ntitle: Plan\r\n---\r\n\r\n# Plan\r\n\r\n";
    const original = `${heading}Ship on Friday.\r\nNotify the team.\r\n`;
    const saved = original.replace("Friday", "Friday{++ at noon++}");
    const passage =
      "Ship the **release** on Friday{++ at noon++}.\r\nNotify the team.";
    const incoming = `${heading}${passage}\r\n`;
    const review = new SavedReview();
    review.record(original, saved);

    const base = review.previewBase(page(saved), page(incoming))?.base;

    expect(base).toBeDefined();
    expect(previewSavedFeedback(base ?? saved, saved, incoming)).toEqual({
      passage,
    });
  });

  it.each([
    {
      container: "a long list",
      before: Array.from(
        { length: 9 },
        (_, i) => `${i + 1}. Step ${i + 1}\n`,
      ).join(""),
      original: "10. Ship on Friday.",
      passage: "10. Ship on **Monday**{++ after approval++}.",
      after: "\n11. Tell the team\n12. Close the project\n",
    },
    {
      container: "a nested list in a blockquote",
      before: "> * Launch\n>   * Get ready\n",
      original: ">   * Ship on Friday.\n>     Confirm first.",
      passage:
        ">   * Ship on **Monday**{++ after approval++}.\n>     Confirm first.",
      after: "\n>   * Tell the team\n> * Close the project\n",
    },
    {
      container: "a blockquote",
      before: "> Get ready.\n>\n",
      original: "> Ship on Friday.\n> Confirm first.",
      passage:
        "> Ship on **Monday**{++ after approval++}.  \n> Confirm first.  ",
      after: "\n>\n> Tell the team.\n",
      frontmatter: "---\ntitle: Shipping plan\n---\n\n",
      lineEnding: "\r\n",
    },
    {
      container: "a table",
      before: "| Step | Action |\n| --- | --- |\n| 1 | Get ready |\n",
      original: "| 2 | Ship on Friday. |",
      passage: "| 2 | Ship on **Monday**{++ after approval++}. |",
      after: "\n| 3 | Tell the team |\n",
    },
    {
      container: "a task list",
      before: "- [x] Get ready\n",
      original: "- [ ] Ship on Friday.",
      passage: "- [ ] Ship on **Monday**{++ after approval++}.",
      after: "\n- [ ] Tell the team\n",
    },
  ])("quotes only the rewritten passage in $container using the file's text", ({
    before,
    original,
    passage,
    after,
    frontmatter = "",
    lineEnding = "\n",
  }) => {
    const withLineEndings = (text: string) => text.replaceAll("\n", lineEnding);
    const source = withLineEndings(
      `${frontmatter}# Plan\n\n${before}${original}${after}`,
    );
    const saved = source.replace("Friday", "Friday{++ at noon++}");
    const incoming = source.replace(
      withLineEndings(original),
      withLineEndings(passage),
    );
    const review = new SavedReview();
    review.record(source, saved);

    const base = review.previewBase(page(saved), page(incoming))?.base;

    expect(base).toBeDefined();
    expect(previewSavedFeedback(base ?? saved, saved, incoming)).toEqual({
      passage: withLineEndings(passage),
    });
  });

  it("keeps a hand-written suggestion when only the preceding text shifts", () => {
    const saved = plan.replace("Friday", "Friday{++ at noon++}");
    const review = new SavedReview();
    review.record(plan, saved);

    for (const heading of [
      "# This week's launch plan",
      "# Plan{++ for this week++}",
    ]) {
      const incoming = saved.replace("# Plan", heading);
      expect(review.previewBase(page(saved), page(incoming))).toBeUndefined();
    }
  });

  it.each([
    ["suggestion", "Friday{++ at noon++}"],
    ["comment", '{==Friday==}{>>Why Friday?<<}{at="2027-01-01T00:00:00.000Z"}'],
  ])("restores a hand-written %s in the section it was moved to", (_kind, marked) => {
    const first = `## First\n\nShip on ${marked}.\n`;
    const second = "## Second\n\nShip on Friday.\n";
    const previous = `# Plan\n\n${first}\n${second}`;
    const saved = previous
      .replace(first, first.replace(marked, "Friday"))
      .replace(second, second.replace("Friday", marked));
    const incoming = edit(previous);
    const review = new SavedReview();
    review.record(previous, saved);

    expect(review.previewBase(page(saved), page(edit(saved)))).toBeUndefined();
    const recovery = review.previewBase(page(saved), page(incoming));

    expect(recovery?.kind).toBe("moved-feedback");
    expect(previewSavedFeedback(recovery?.base ?? saved, saved, incoming)).toBe(
      edit(saved),
    );

    const rewrittenOrigin = incoming.replace(
      `Ship on ${marked}.`,
      `Ship the release on ${marked}.`,
    );
    expect(review.previewBase(page(saved), page(rewrittenOrigin))).toBeNull();
  });

  it("reports missing feedback when a stale copy also undid a move", () => {
    const plain = "Ship on Friday.";
    const marked = "Ship on Friday{++ at noon++}.";
    const document = (first: string, second: string, team: string) =>
      `# Plan\n\n## First\n\n${first}\n\n## Second\n\n${second}\n\nTell ${team}.\n`;
    const previous = document(marked, plain, "the team");
    const saved = document(plain, marked, comment("the team", "Who?", "c1"));
    const incoming = edit(previous);
    const review = new SavedReview();
    review.record(previous, saved);

    const recovery = review.previewBase(page(saved), page(incoming));

    expect(recovery?.kind).toBe("missing-feedback");
    expect(previewSavedFeedback(recovery?.base ?? saved, saved, incoming)).toBe(
      edit(saved),
    );
  });

  it.each([
    ["without frontmatter", ""],
    ["with frontmatter", "---\r\ntitle: Shipping plan\r\n---\r\n\r\n"],
  ])("restores a moved suggestion in a CRLF file %s", (_description, frontmatter) => {
    const plain = "Check the weather.\r\nShip on Friday.\r\n";
    const marked = plain.replace("Friday", "Friday{++ at noon++}");
    const document = (first: string, second: string) =>
      `${frontmatter}# Plan\r\n\r\n## First\r\n\r\n${first}\r\n## Second\r\n\r\n${second}`;
    const previous = document(marked, plain);
    const saved = document(plain, marked);
    const editPlan = (text: string) =>
      text.replace(
        "# Plan\r\n\r\n",
        "# Launch\r\n\r\nReview the checklist.\r\n\r\n",
      );
    const incoming = editPlan(previous);
    const review = new SavedReview();
    review.record(previous, saved);

    const recovery = review.previewBase(page(saved), page(incoming));

    expect(recovery?.kind).toBe("moved-feedback");
    expect(previewSavedFeedback(recovery?.base ?? saved, saved, incoming)).toBe(
      editPlan(saved),
    );
  });

  it("keeps the draft available when a move has no distinguishing passage", () => {
    const plain = "Ship on Friday.";
    const marked = "Ship on Friday{++ at noon++}.";
    const previous = `# Plan\n\n${marked}\n\n${plain}\n`;
    const saved = `# Plan\n\n${plain}\n\n${marked}\n`;
    const review = new SavedReview();
    review.record(previous, saved);

    expect(review.previewBase(page(saved), page(edit(saved)))).toBeUndefined();
    expect(review.previewBase(page(saved), page(edit(previous)))).toBeNull();
  });

  it("detects the stale placement in reordered sections with repeated headings", () => {
    const east = "## East\n\nShip on Friday.\n\n";
    const west = east.replace("East", "West");
    const mark = (section: string) =>
      section.replace("Friday", "Friday{++ at noon++}");
    const archive =
      "# Archive\n\n## East\n\nArchived East notes.\n\n## West\n\nArchived West notes.\n\n";
    const copy = (sections: string, action = "Call") =>
      `# Launch\n\n${sections}${archive}${action} the team.\n`;
    const previous = copy(mark(east) + west);
    const saved = copy(east + mark(west));
    const incoming = copy(west + mark(east), "Email");
    const review = new SavedReview();
    review.record(previous, saved);

    expect(
      review.previewBase(page(saved), page(copy(mark(west) + east, "Email"))),
    ).toBeUndefined();
    const recovery = review.previewBase(page(saved), page(incoming));

    expect(recovery?.kind).toBe("moved-feedback");
    if (recovery) {
      const preview = previewSavedFeedback(recovery.base, saved, incoming);
      if (typeof preview === "string")
        expect(preview).toBe(copy(mark(west) + east, "Email"));
    }
  });

  it("keeps an unchanged suggestion when the neighboring duplicate is rewritten", () => {
    const original = "# Plan\n\nShip on Friday.\n\nShip on Friday.\n";
    const saved = original.replace(/Friday\.\n$/, "Friday{++ at noon++}.\n");
    const incoming = saved.replace("Ship on Friday.", "Prepare on Thursday.");
    const review = new SavedReview();
    review.record(original, saved);

    expect(review.previewBase(page(saved), page(incoming))).toBeUndefined();
  });

  it.each([
    ["a different suggestion", "Ship on {~~Friday~>Tuesday~~}."],
    ["rewritten prose", "Ship immediately."],
    ["a deleted passage", ""],
  ])("keeps the draft available when the disk has %s", (_kind, replacement) => {
    const saved = plan.replace("Friday", "{~~Friday~>Monday~~}");
    const incoming = plan.replace("Ship on Friday.", replacement);
    const review = new SavedReview();
    review.record(plan, saved);

    const base = review.previewBase(page(saved), page(incoming))?.base;

    expect(base).toBeDefined();
    const preview = previewSavedFeedback(base ?? saved, saved, incoming);
    expect(typeof preview).not.toBe("string");
  });

  it("does not treat a hand-written comment as deliberately removed", () => {
    const saved = plan.replace("Friday", "{==Friday==}{>>Why Friday?<<}");
    const incoming = edit(plan);
    const review = new SavedReview();
    review.record(plan, saved);

    const base = review.previewBase(page(saved), page(incoming))?.base;

    expect(base).toBeDefined();
    const preview = previewSavedFeedback(base ?? saved, saved, incoming);
    expect(preview).toBe(edit(saved));
  });

  it("asks when one of two indistinguishable hand-written suggestions disappears", () => {
    const markup = "Ship on Friday{++ at noon++}.";
    const saved = plan.replace("Ship on Friday.", markup);
    const duplicate = saved.replace(markup, `${markup}\n\n${markup}`);
    const review = new SavedReview();
    review.record(plan, saved);
    review.accept(duplicate);

    expect(review.previewBase(page(duplicate), page(edit(saved)))).toBeNull();
  });

  it("retires only the confirmed removal and leaves the other suggestion protected", () => {
    const review = new SavedReview();
    review.record(plan, commented);
    review.record(commented, suggested);
    const withoutComment = suggested.replace(
      comment("Friday", "Why?", "c1"),
      "Friday",
    );
    expect(
      review.previewBase(page(suggested), {
        ...page(withoutComment),
        baseVersion: "current",
      }),
    ).toBeUndefined();
    review.accept(withoutComment);
    const base = review.previewBase(
      page(withoutComment),
      page(edit(plan)),
    )?.base;
    expect(merge(base ?? withoutComment, withoutComment, edit(plan))).toBe(
      edit(withoutComment),
    );
    review.record(withoutComment, plan);
    expect(review.previewBase(page(plan), page(edit(plan)))).toBeUndefined();
  });

  it("doesn't replay ordinary prose saved with the comment", () => {
    const review = new SavedReview();
    review.record(plan, edit(commented));
    const incoming = plan.replace("Tell", "Ask");
    const base = review.previewBase(
      page(edit(commented)),
      page(incoming),
    )?.base;
    expect(merge(base ?? edit(commented), edit(commented), incoming)).toBe(
      commented.replace("Tell", "Ask"),
    );
  });

  it("asks on a direct removal even with no prose change or a mismatched revision", () => {
    const review = new SavedReview();
    review.record(plan, commented);
    for (const baseVersion of [undefined, "old"]) {
      expect(
        review.previewBase(page(commented), { ...page(plan), baseVersion }),
      ).toEqual({ base: plan, kind: "missing-feedback" });
    }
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

describe("checking a merge against both versions", () => {
  const base = "# Plan\n\nRepeat.\n\nRepeat.\n\n- One\n- Two\n\nLast words.\n";
  const texts = (merged: string) => ({
    base,
    ours: base.replace("One", "Uno"),
    theirs: base.replace("Last", "Final"),
    merged,
  });
  const both = base.replace("One", "Uno").replace("Last", "Final");

  it("accepts a merge with each change in its place", () => {
    expect(keepsBothSides(texts(both))).toBe(true);
  });

  it.each([
    ["the reviewer's change", base.replace("Last", "Final")],
    ["the agent's change", base.replace("One", "Uno")],
    ["a paragraph nobody removed", both.replace("Repeat.\n\n", "")],
    ["a blank line", both.replace("Two\n\n", "Two\n")],
    ["the final newline", both.trimEnd()],
    ["the order", both.replace("- Uno\n- Two", "- Two\n- Uno")],
  ])("turns down a merge that loses %s", (_name, merged) => {
    expect(keepsBothSides(texts(merged))).toBe(false);
  });

  it("turns down a merge that loses one of two comments with the same id", () => {
    const ours = base
      .replace("Plan", comment("Plan", "First?", "c1"))
      .replace("One", comment("One", "Second?", "c1"));
    const theirs = base.replace("Last", "Final");
    const merged = ours.replace("Last", "Final");
    expect(keepsBothSides({ base, ours, theirs, merged })).toBe(true);
    const without = merged.replace("{>>First?<<}", "");
    expect(keepsBothSides({ base, ours, theirs, merged: without })).toBe(false);
  });

  it("turns down a merge that loses what a comment or its details say", () => {
    const reply = `{>>Soon.<<}${meta("c2", ' re="c1"')}`;
    const start = `Ship ${comment("it", "Why?", "c1")}.\n\nRest.\n`;
    const ours = start.replace("}.", `}${reply}.`);
    const theirs = start.replace("Rest", "Sleep");
    const merged = ours.replace("Rest", "Sleep");
    const isKept = (text: string) =>
      keepsBothSides({ base: start, ours, theirs, merged: text });
    expect(isKept(merged)).toBe(true);
    for (const [from, to] of [
      [reply, ""],
      ["Soon.", "Later."],
      [' re="c1"', ""],
      ["2027-01-01", "2027-01-02"],
      ['by="user"', 'by="AI"'],
    ]) {
      expect(isKept(merged.replace(from, to)), from).toBe(false);
    }
  });
});

describe("previewing a conflict in the code view", () => {
  const base = "# Plan\n\nOne\nmore.\n\nTwo.\n";

  it("doesn't quote an unrelated change on disk", () => {
    expect(
      getMarkdownConflict(
        base,
        base.replace("One", "First"),
        base.replace("Two", "Second"),
      ),
    ).toBeNull();
  });

  it("quotes the matching rewrite in a group of edits", () => {
    const launch = "Ship on Friday.\n\nTell the team.";
    expect(
      getMarkdownConflict(
        launch,
        launch.replace("Friday", "Saturday"),
        "Pricing starts at $10.\n\nShip on Monday.",
      ),
    ).toEqual({ passage: "Ship on Monday." });
  });

  it("still flags a rewrite when the file deleted the original", () => {
    expect(
      getMarkdownConflict(
        base,
        base.replace("One\nmore.", "Fresh start."),
        base.replace("One\nmore.\n\n", ""),
      ),
    ).toEqual({ passage: null });
  });

  it("shows the whole file passage when different lines of it changed", () => {
    expect(
      getMarkdownConflict(
        base,
        base.replace("One", "First"),
        base.replace("more", "less"),
      ),
    ).toEqual({ passage: "One\nless." });
  });
});
