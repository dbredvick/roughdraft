import { afterEach, expect, it, vi } from "vitest";
import { ApiBackend } from "./api-backend";

afterEach(() => vi.unstubAllGlobals());

it("asks for a folder by its exact name, even with a space at the end", async () => {
  const fetchFile = vi.fn().mockResolvedValue(Response.json({}));
  vi.stubGlobal("fetch", fetchFile);
  const backend = new ApiBackend({
    kind: "local-files",
    label: "Files",
    detail: "",
  });
  await backend.openProject("/plans/draft ");
  await backend.getMarkdownFile("plan.md");

  const url = new URL(fetchFile.mock.calls[0][0], "http://localhost");
  expect(url.searchParams.get("projectPath")).toBe("/plans/draft ");
});
