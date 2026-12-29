import { expect, type Page, test } from "@playwright/test";
import { runCli } from "../../server/src/cli";
import {
  createMarkdownProject,
  openMarkdownFile,
  readProjectFile,
  removeMarkdownProject,
  richTextEditor,
  richTextPoint,
  selectRichText,
  writeProjectFile,
} from "./helpers";

interface Place {
  name: string;
  markdown: string;
  select: (page: Page) => Promise<unknown>;
  /** The selected words, as a draft shows them. */
  quote: string;
  /** The file once the deletion is accepted. */
  deleted: string;
  /** The file once "Six" in place of the selection is accepted. */
  replaced: string;
}

const selectWords = (from: string, to: string) => async (page: Page) => {
  await selectRichText(page, from, to);
  // The menu follows the editor's own selection, which the browser reports a
  // moment late.
  await expect(page.getByTestId("selection-menu-action-comment")).toBeVisible();
};

const dragAcrossCells = (from: string, to: string) => async (page: Page) => {
  const start = await richTextPoint(page, from);
  const end = await richTextPoint(page, to);
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.move(end.x, end.y, { steps: 5 });
  await page.mouse.up();
  const selectedCells = richTextEditor(page).locator(".selectedCell"); // selector-check-ignore: the table extension marks cells only with a class
  await expect(selectedCells).toHaveCount(2);
};

const places: Place[] = [
  {
    name: "two paragraphs",
    markdown: "One two.\n\nThree four.\n",
    select: selectWords("two.", "Three"),
    quote: "two. Three",
    deleted: "One\n\nfour.\n",
    replaced: "One\n\nSix four.\n",
  },
  {
    name: "a paragraph and a list item",
    markdown: "One two.\n\n- Three four.\n- Five.\n",
    select: selectWords("two.", "Three"),
    quote: "two. Three",
    deleted: "One\n\n- four.\n- Five.\n",
    replaced: "One\n\n- Six four.\n- Five.\n",
  },
  {
    name: "table cells",
    markdown:
      "| A | B | C |\n| --- | --- | --- |\n| One two | Three four | Five |\n",
    select: dragAcrossCells("One two", "Three four"),
    quote: "One two Three four",
    deleted: "| A | B | C |\n| --- | --- | --- |\n|     |     | Five |\n",
    replaced: "| A | B | C |\n| --- | --- | --- |\n|     | Six | Five |\n",
  },
];

const edits = [
  {
    name: "deletion",
    result: "deleted",
    apply: (page: Page) => page.keyboard.press("Backspace"),
    saved: "{--",
  },
  {
    name: "replacement",
    result: "replaced",
    apply: (page: Page) => page.keyboard.type("Six"),
    saved: "Six",
  },
  {
    name: "menu replacement",
    result: "replaced",
    apply: async (page: Page, { quote }: Place) => {
      const { x, y } = await richTextPoint(page, "Three");
      await page.mouse.click(x, y, { button: "right" });
      await page
        .getByTestId("editor-context-menu-action-suggest-replacement")
        .click();
      const draft = page.getByTestId("draft-suggestion-thread");
      await expect(draft).toContainText(quote);
      await draft.getByTestId("draft-suggestion-editor").fill("Six");
      await draft.getByTestId("draft-suggestion-action-apply").click();
    },
    saved: "Six",
  },
] as const;

test.describe("a suggestion that covers several blocks", () => {
  let projectDir: string;
  const fileName = "blocks.md";
  const read = () => readProjectFile(projectDir, fileName);

  test.beforeEach(() => {
    projectDir = createMarkdownProject("across-blocks");
  });

  test.afterEach(() => {
    removeMarkdownProject(projectDir);
  });

  test("undo takes back the whole edit, and a reply to it is written once", async ({
    page,
  }) => {
    const [{ markdown, select }] = places;
    const filePath = writeProjectFile(projectDir, fileName, markdown);
    await openMarkdownFile(page, filePath, "rich-text");
    await page.getByTestId("document-mode-trigger").click();
    await page.getByTestId("document-mode-option-suggesting").click();
    await select(page);
    await page.keyboard.press("Backspace");
    await expect.poll(read).toContain("Three--}");
    await page.keyboard.press("ControlOrMeta+z");
    await expect.poll(read).toBe(markdown);

    await select(page);
    await page.keyboard.press("Backspace");
    await expect.poll(read).toContain("Three--}");
    const card = page.getByTestId("suggestion-thread-s1");
    await expect(card).toContainText("two. Three");
    await card.click();
    await card.getByTestId("comment-rail-s1-action-reply").click();
    await expect(card.getByTestId("comment-rail-c1-editor")).toBeFocused();
    await page.keyboard.type("Agreed.");
    await card.getByTestId("comment-rail-c1-action-save").click();

    await expect.poll(read).toContain("Agreed.");
    expect(read().split("Agreed.")).toHaveLength(2);
    expect(await runCli(["doctor", filePath])).toBe(0);

    // An agent can answer any of the parts, and its reply joins the thread.
    expect(await runCli(["reply", filePath, "s2", "Will do."])).toBe(0);
    await page.reload();
    await expect(card).toContainText("Agreed.");
    await expect(card).toContainText("Will do.");
    await card.click();
    await card.getByTestId("comment-rail-s1-action-reject").click();
    await expect.poll(read).toBe(markdown);
  });

  for (const place of places) {
    for (const edit of edits) {
      const { name, markdown, select } = place;
      const smoke =
        name === "two paragraphs" && edit.name === "deletion" ? " @smoke" : "";

      test(`${edit.name} across ${name} is one suggestion${smoke}`, async ({
        page,
      }) => {
        const filePath = writeProjectFile(projectDir, fileName, markdown);
        const card = page.getByTestId(/^suggestion-thread-/);
        const saveStatus = page.getByTestId("document-save-status");

        await openMarkdownFile(page, filePath, "rich-text");
        await page.getByTestId("document-mode-trigger").click();
        await page.getByTestId("document-mode-option-suggesting").click();
        await select(page);
        await edit.apply(page, place);
        await expect.poll(read).toContain(edit.saved);
        await expect(saveStatus).toHaveAccessibleName("Saved");
        const suggested = read();

        await test.step("is saved as valid review markup", async () => {
          const ids = [
            ...suggested.matchAll(/(?<=[{ ])id="(\w+)"|\{#(\w+)\}/g),
          ].map((match) => match[1] ?? match[2]);
          expect(ids).not.toHaveLength(0);
          expect.soft(ids, suggested).toEqual([...new Set(ids)]);
          expect.soft(await runCli(["doctor", filePath])).toBe(0);
          await expect.soft(card).toHaveCount(1);
        });

        for (const [action, expected] of [
          ["accept", place[edit.result]],
          ["reject", markdown],
        ] as const) {
          await test.step(`${action} after a reload`, async () => {
            writeProjectFile(projectDir, fileName, suggested);
            await openMarkdownFile(page, filePath, "rich-text");
            await expect.soft(card).toHaveCount(1);
            await card.first().click();
            await card
              .first()
              .getByTestId(new RegExp(`-action-${action}$`))
              .click();
            await expect.soft.poll(read).toBe(expected);
            await expect(card).toHaveCount(0);
          });
        }
      });
    }
  }
});
