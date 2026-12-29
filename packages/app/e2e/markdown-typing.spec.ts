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

// Resume at the pauses that stalled the next key during a 500 ms autosave.
for (const pauseMs of [520, 550, 600]) {
  benchmarkTyping(pauseMs, false);
  benchmarkTyping(pauseMs, true);
}

function benchmarkTyping(pauseMs: number, withReview: boolean) {
  const label = withReview ? " with YAML endmatter" : "";
  test(`typing in a 4,400-line plan${label} stays responsive after a ${pauseMs} ms pause`, async ({
    page,
  }) => {
    const project = createMarkdownProject("typing");
    try {
      const body = Array.from({ length: 400 }, (_, i) =>
        [
          `## Phase ${i + 1}`,
          // Leave room for the review footer without dropping tables or bullets.
          ...(withReview && i >= 1 && i <= 7 ? [] : [""]),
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
      const footer = withReview
        ? `
---
comments:
  c1:
    body: Please prioritize the CLI contract.
    by: user
    at: "2026-12-28T10:00:00.000Z"
`
        : "";
      const file = writeProjectFile(project, "plan.md", body + footer);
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
      await page.waitForTimeout(pauseMs);
      await page.keyboard.press("s");
      await expect
        .poll(() => readProjectFile(project, "plan.md"))
        .toContain("drafts");
      // The suggestion only touched the first heading and its review metadata.
      const saved = readProjectFile(project, "plan.md");
      const [savedBody, metadata] = withReview
        ? saved.split("\n---\n")
        : [saved];
      expect(savedBody.slice(savedBody.indexOf("\n"))).toBe(
        body.slice(body.indexOf("\n")),
      );
      if (withReview) {
        expect(savedBody).toContain("{++drafts++}{#s1}");
        expect(metadata).toContain("Please prioritize the CLI contract.");
        expect(metadata).toContain("suggestions:\n  s1:");
      }
      const durations = await events.jsonValue();
      logE2eEvent("markdown-typing.keydown", {
        pauseMs,
        withReview,
        durations,
      });
      expect(
        durations.filter((ms) => ms >= 50),
        "slow keydowns (ms)",
      ).toEqual([]);
    } finally {
      removeMarkdownProject(project);
    }
  });
}
