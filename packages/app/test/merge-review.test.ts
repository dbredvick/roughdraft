import { getSchema } from "@tiptap/core";
import { EditorState } from "@tiptap/pm/state";
import { describe, expect, it } from "vitest";
import { criticMarkdownToEditorState } from "../src/critic-markup";
import { createEditorExtensions } from "../src/editor-extensions";
import {
  getOwnText,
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
  if (!merged || "passage" in merged) return null;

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

  it("collects what the reviewer wrote", () => {
    const own = plan
      .replace("Friday", comment("Friday", "Why then?", "c1"))
      .replace("team", `{~~team~>whole company~~}${meta("s1")}`)
      .replace("Then rest.", "Then celebrate.");
    expect(getOwnText(read(plan), read(own))).toBe(
      "whole company\n\nThen celebrate.\n\nWhy then?",
    );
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

  it("asks when both gave a new comment the same id", () => {
    const own = base.replace("more", comment("more", "Mine", "c1"));
    const file = base.replace("Two", comment("Two", "The agent's", "c1"));
    expect(mergeMarkdown(base, own, file)).toBeNull();
    expect(mergeMarkdown(base, own, own.replace("Two", "Three"))).toBe(
      own.replace("Two", "Three"),
    );
  });

  it("quotes the matching rewrite in a group of edits", () => {
    const launch = "Ship on Friday.\n\nTell the team.";
    expect(
      mergeMarkdown(
        launch,
        launch.replace("Friday", "Saturday"),
        "Pricing starts at $10.\n\nShip on Monday.",
      ),
    ).toEqual({ passage: "Ship on Monday." });
  });

  it("still flags a rewrite when the file deleted the original", () => {
    expect(
      mergeMarkdown(
        base,
        base.replace("One\nmore.", "Fresh start."),
        base.replace("One\nmore.\n\n", ""),
      ),
    ).toEqual({ passage: null });
  });

  it("shows the whole file passage when different lines of it changed", () => {
    expect(
      mergeMarkdown(
        base,
        base.replace("One", "First"),
        base.replace("more", "less"),
      ),
    ).toEqual({ passage: "One\nless." });
  });
});
