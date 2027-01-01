import { afterEach, describe, expect, it } from "vitest";
import {
  PREVIEW_PATH,
  ROUGHDRAFT_FLAVORED_MARKDOWN_PATH,
  buildLocationForLinkedMarkdownDocument,
  getRequestedPathState,
  syncRequestedPathInUrl,
} from "./app-navigation";

describe("app navigation", () => {
  afterEach(() => {
    window.history.replaceState(null, "", "/");
  });

  it("reads absolute markdown paths from the path query parameter", () => {
    window.history.replaceState(
      null,
      "",
      "/?path=%2FUsers%2Fme%2F.claude%2Fplans%2Fexample.md",
    );

    expect(getRequestedPathState()).toEqual({
      rawPath: "/Users/me/.claude/plans/example.md",
      projectPath: "/Users/me/.claude/plans",
      documentPath: "example.md",
    });
  });

  it("opens HTML artifacts as documents", () => {
    window.history.replaceState(
      null,
      "",
      "/?path=%2FUsers%2Fme%2F.context%2Freport.HTML",
    );

    expect(getRequestedPathState()).toEqual({
      rawPath: "/Users/me/.context/report.HTML",
      projectPath: "/Users/me/.context",
      documentPath: "report.HTML",
    });
  });

  it("keeps absolute paths in the path query parameter", () => {
    window.history.replaceState(null, "", "/");

    syncRequestedPathInUrl("/Users/me/.claude/plans/example.md");

    expect(window.location.pathname).toBe("/");
    expect(window.location.search).toBe(
      "?path=%2FUsers%2Fme%2F.claude%2Fplans%2Fexample.md",
    );
  });

  it("does not treat reserved app pages as file paths", () => {
    window.history.replaceState(null, "", ROUGHDRAFT_FLAVORED_MARKDOWN_PATH);

    expect(getRequestedPathState()).toEqual({
      rawPath: null,
      projectPath: null,
      documentPath: null,
    });

    window.history.replaceState(null, "", PREVIEW_PATH);

    expect(getRequestedPathState()).toEqual({
      rawPath: null,
      projectPath: null,
      documentPath: null,
    });
  });

  it("builds Roughdraft routes for linked markdown documents", () => {
    window.history.replaceState(
      null,
      "",
      "/?path=%2FUsers%2Fme%2Fproject%2F.context%2Flocal-link-source.md",
    );

    expect(
      buildLocationForLinkedMarkdownDocument({
        projectPath: "/Users/me/project/.context",
        currentDocumentPath: "local-link-source.md",
        href: "local-link-target.md",
      }),
    ).toBe("/?path=%2FUsers%2Fme%2Fproject%2F.context%2Flocal-link-target.md");
  });

  it("resolves nested markdown links relative to the current document", () => {
    window.history.replaceState(null, "", "/");

    expect(
      buildLocationForLinkedMarkdownDocument({
        projectPath: "/Users/me/project",
        currentDocumentPath: "notes/source.md",
        href: "../index.md#summary",
      }),
    ).toBe("/?path=%2FUsers%2Fme%2Fproject%2Findex.md#summary");
  });

  it.each([
    [
      "an escaped space",
      "notes",
      "release%20notes.md",
      "notes/release notes.md",
    ],
    ["a plain space", "notes", "release notes.md", "notes/release notes.md"],
    ["a bare percent sign", "notes", "100% done.md", "notes/100% done.md"],
    ["an escaped hash", "notes", "issue%20%231.md", "notes/issue #1.md"],
    ["a hash in the folder", "C# notes", "next.md", "C# notes/next.md"],
    ["a question mark in the folder", "why?", "../index.md", "index.md"],
    ["a percent sign in the folder", "50%25", "next.md", "50%25/next.md"],
  ])("follows a link with %s", (_what, folder, href, target) => {
    const location = buildLocationForLinkedMarkdownDocument({
      projectPath: `/Users/me/${folder}`,
      currentDocumentPath: "source.md",
      href,
    });

    expect(
      new URL(location ?? "", "http://localhost").searchParams.get("path"),
    ).toBe(`/Users/me/${target}`);
  });

  it("keeps a relative path relative when the page is refreshed", () => {
    window.history.replaceState(null, "", "/?path=notes%2Fdraft.md");

    syncRequestedPathInUrl(getRequestedPathState().rawPath);

    expect(getRequestedPathState()).toEqual({
      rawPath: "notes/draft.md",
      projectPath: "notes",
      documentPath: "draft.md",
    });
  });

  it("leaves non-markdown links for the file resolver", () => {
    expect(
      buildLocationForLinkedMarkdownDocument({
        projectPath: "/Users/me/project",
        currentDocumentPath: "source.md",
        href: "diagram.png",
      }),
    ).toBeNull();
  });
});
