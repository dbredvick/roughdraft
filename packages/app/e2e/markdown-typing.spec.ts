import { expect, test } from "@playwright/test";
import {
  createMarkdownProject,
  logE2eEvent,
  openMarkdownFile,
  readProjectFile,
  removeMarkdownProject,
  richTextEditor,
  writeProjectFile,
} from "./helpers";

// Run alone to avoid measuring contention from parallel browser tests.
// ROUGHDRAFT_BENCHMARK=1 pnpm test:e2e markdown-typing --workers=1 --trace off
test.skip(!process.env.ROUGHDRAFT_BENCHMARK, "Opt-in typing benchmark");

test("rich text stays responsive while typing in a 4,400-line plan", async ({
  page,
}) => {
  const project = createMarkdownProject("typing");
  try {
    const plan = Array.from({ length: 400 }, (_, i) =>
      [
        `## Phase ${i + 1}`,
        "",
        "Review the milestones before proceeding.",
        "",
        "* Prepare the release",
        "* Check the preview",
        "",
        "| Task | Status |",
        "| --- | --- |",
        "| Review | Pending |",
        "",
      ].join("\n"),
    ).join("\n");
    const file = writeProjectFile(project, "plan.md", plan);
    await openMarkdownFile(page, file, "rich-text");
    await richTextEditor(page)
      .getByRole("heading", { name: "Phase 1", exact: true })
      .click();
    const events = await page.evaluateHandle(() => {
      if (!PerformanceObserver.supportedEntryTypes.includes("event")) {
        throw new Error("This benchmark requires the Event Timing API");
      }
      const durations: number[] = [];
      const observer = new PerformanceObserver((list) => {
        for (const entry of list.getEntriesByName("keydown")) {
          durations.push(entry.duration);
        }
      });
      // Chromium omits keydowns faster than its minimum reporting threshold.
      observer.observe({ type: "event", durationThreshold: 16 });
      return durations;
    });
    await page.keyboard.type("draft", { delay: 75 });
    await expect
      .poll(() => readProjectFile(project, "plan.md"))
      .toContain("draft");
    const durations = await events.jsonValue();
    logE2eEvent("markdown-typing.keydown", { durations });
    expect(
      durations.filter((ms) => ms >= 50),
      "slow keydowns (ms)",
    ).toEqual([]);
  } finally {
    removeMarkdownProject(project);
  }
});
