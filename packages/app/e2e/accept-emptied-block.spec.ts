import { expect, test } from "@playwright/test";
import {
  createMarkdownProject,
  documentSaveStatus,
  openMarkdownFile,
  readProjectFile,
  removeMarkdownProject,
  richTextEditor,
  selectRichText,
  writeProjectFile,
} from "./helpers";

const cases = [
  {
    name: "list item",
    tag: " @smoke",
    block: "li",
    markdown: "- One\n- Two\n- Three\n",
    text: "Two",
    before: ["One", "Two", "Three"],
    accepted: "- One\n- Three\n",
    after: ["One", "Three"],
  },
  {
    name: "paragraph",
    tag: "",
    block: "p",
    markdown: "One.\n\nTwo.\n\nThree.\n",
    text: "Two.",
    before: ["One.", "Two.", "Three."],
    accepted: "One.\n\nThree.\n",
    after: ["One.", "Three."],
  },
];

test.describe("accepting a deletion that empties a block", () => {
  let projectDir: string;
  const fileName = "blocks.md";
  const read = () => readProjectFile(projectDir, fileName);

  test.beforeEach(() => {
    projectDir = createMarkdownProject("emptied-block");
  });

  test.afterEach(() => {
    removeMarkdownProject(projectDir);
  });

  for (const { name, tag, block, markdown, text, ...expected } of cases) {
    test(`removes the whole ${name}, and undo brings it back${tag}`, async ({
      page,
    }) => {
      const filePath = writeProjectFile(projectDir, fileName, markdown);
      const editor = richTextEditor(page);
      const blocks = editor.locator(block); // selector-check-ignore: the document's own blocks carry no test ids
      const card = page.getByTestId(/^suggestion-thread-/);
      const accept = async () => {
        await card.click();
        await card.getByTestId(/-action-accept$/).click();
        await expect(card).toHaveCount(0);
      };

      await openMarkdownFile(page, filePath, "rich-text");
      await page.getByTestId("document-mode-trigger").click();
      await page.getByTestId("document-mode-option-suggesting").click();
      await selectRichText(page, text);
      // The menu follows the editor's own selection, which the browser reports
      // a moment late.
      await expect(
        page.getByTestId("selection-menu-action-comment"),
      ).toBeVisible();
      await page.keyboard.press("Backspace");
      await expect.poll(read).toContain(`{--${text}--}`);
      await expect(documentSaveStatus(page)).toHaveAccessibleName("Saved");
      const suggested = read();

      // Soft, so one run shows what is wrong in the file and in the editor.
      await test.step("accept removes the block", async () => {
        await accept();
        await expect.soft.poll(read).toBe(expected.accepted);
        await expect.soft(blocks).toHaveText(expected.after);
      });

      await test.step("one undo brings the block back", async () => {
        await editor.focus();
        await page.keyboard.press("ControlOrMeta+z");
        await expect.soft.poll(read).toBe(suggested);
        await expect.soft(blocks).toHaveText(expected.before);
        await expect(card).toHaveCount(1);
      });

      await test.step("the reopened file shows the same blocks", async () => {
        await accept();
        await expect.soft.poll(read).toBe(expected.accepted);
        await expect(documentSaveStatus(page)).toHaveAccessibleName("Saved");
        await page.reload();
        await expect.soft(blocks).toHaveText(expected.after);
        expect.soft(read()).toBe(expected.accepted);
      });
    });
  }
});
