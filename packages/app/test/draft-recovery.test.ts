import { beforeEach, describe, expect, it } from "vitest";
import { createDraftRecovery } from "../src/DraftRecovery";

const info = {
  kind: "local-files",
  label: "Files",
  detail: "",
  projectPath: "/plans",
} as const;

/** One tab with the document open, from when it loads. */
function openTab() {
  const recovery = createDraftRecovery(info, "plan.md");
  if (!recovery) throw new Error("No recovery for a file on disk");
  return recovery;
}
const offered = () =>
  openTab()
    .leftovers()
    .map(({ content }) => content);

describe("draft recovery", () => {
  beforeEach(() => localStorage.clear());

  it("keeps the unsaved edits of two tabs on the same file", () => {
    const [one, two] = [openTab(), openTab()];
    one.remember("From one", "v1");
    two.remember("From two", "v1");
    expect(offered().sort()).toEqual(["From one", "From two"]);

    one.clear("From one");
    expect(offered()).toEqual(["From two"]);
  });

  it("offers the newest edits of a tab, and nothing once they are saved", () => {
    const tab = openTab();
    tab.remember("First", "v1");
    tab.remember("First and last", "v1");
    expect(offered()).toEqual(["First and last"]);

    // An acknowledgement for the older text leaves the newer text alone.
    tab.clear("First");
    expect(offered()).toEqual(["First and last"]);
    tab.clear("First and last");
    expect(offered()).toEqual([]);
  });

  it("forgets a draft that was restored once it is saved", () => {
    openTab().remember("Unsaved", "v1");
    const tab = openTab();
    const [draft] = tab.leftovers();
    tab.adopt(draft);
    expect(offered()).toEqual(["Unsaved"]);

    tab.remember("Unsaved and more", "v2");
    expect(offered()).toEqual(["Unsaved and more"]);
    tab.clear();
    expect(offered()).toEqual([]);
  });

  it("discards only what the reader was shown", () => {
    const writer = openTab();
    writer.remember("Shown", "v1");
    const reader = openTab();
    const [shown] = reader.leftovers();
    writer.remember("Written since", "v1");

    reader.discard(shown);
    expect(offered()).toEqual(["Written since"]);
  });

  it("still offers a draft saved before tabs had their own", () => {
    localStorage.setItem(
      `roughdraft:draft:${JSON.stringify(["local-files", "/plans", "plan.md"])}`,
      JSON.stringify({ content: "Older", version: "v1" }),
    );
    expect(offered()).toEqual(["Older"]);
  });
});
