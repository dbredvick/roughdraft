import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { Editor, type JSONContent } from "@tiptap/core";
import {
  buildCommentThreads,
  type CriticComment,
  createCriticChange,
  createCriticComment,
  createNextCommentId,
  criticMarkdownHasReviewRail,
  criticMarkdownToEditorState,
  criticMarkdownToRenderedHtml,
  editorStateToCriticMarkdown,
  flattenCommentThreads,
  getCommentDescendantIds,
  getResolution,
  isResolved,
  withResolved,
} from "../src/critic-markup";
import { createEditorExtensions } from "../src/editor-extensions";
import { createSourcePreservingSerializer } from "../src/source-preserving-markdown";
import { createNextChangeId } from "../src/suggestion-parts";
import {
  extractRoughdraftReviewIndex,
  validateRoughdraftMarkdown,
} from "../../rfm/src/index";

function readMarkdownFixture(name: string): string {
  return `${fs
    .readFileSync(
      path.join(process.cwd(), "test", "fixtures", "markdown", name),
      "utf8",
    )
    .trimEnd()}\n`;
}

describe("CriticMarkup comments", () => {
  it("preserves YAML frontmatter delimiters and raw table-like YAML text", () => {
    const input = [
      "---",
      "title: Frontmatter round trip",
      "summary: |",
      "  | column | value |",
      "  | --- | --- |",
      "  | path | docs/table.md |",
      "tags:",
      "  - roughdraft",
      "---",
      "",
      "# Body",
      "Opening this file in rich text should not rewrite frontmatter.",
      "",
    ].join("\n");

    const { doc, comments } = criticMarkdownToEditorState(input);

    expect(editorStateToCriticMarkdown(doc, comments)).toBe(input);
  });

  it("detects review rail content without counting fenced examples", () => {
    expect(
      criticMarkdownHasReviewRail(
        [
          "```md",
          "This is {--deleted--} text.",
          "This is {++inserted++} text.",
          "This is {~~old~>new~~} substituted text.",
          "This is {>>a comment<<} in the margin.",
          "```",
        ].join("\n"),
      ),
    ).toBe(false);
    expect(
      criticMarkdownHasReviewRail(
        'This is {==anchored text==}{>>a threaded comment<<}{id="c1" by="user" at="2026-04-23T18:00:00.000Z"}.\n',
      ),
    ).toBe(true);
    expect(criticMarkdownHasReviewRail("This is {++inserted++} text.\n")).toBe(
      true,
    );
  });

  it("finds the same feedback in a details block as the CLI does", () => {
    const input = [
      "<details>",
      '<summary>{==Costs==}{>>Whose?<<}{id="c1" by="user" at="2026-04-23T18:00:00.000Z"}</summary>',
      "",
      'Lunch is {==forty==}{>>Put this in a <details> block?<<}{id="c2" by="user" at="2026-04-23T18:00:00.000Z"} dollars.',
      "",
      "Write `{==this==}{>>example<<}` or:",
      "",
      "```md",
      "</details>",
      "{>>example<<}",
      "```",
      "",
      "</details>",
      "",
    ].join("\n");
    const { doc, comments } = criticMarkdownToEditorState(input);

    // Code still holds examples, but a details block is part of the document.
    expect(
      extractRoughdraftReviewIndex(input).items.map(({ id }) => id),
    ).toEqual(["c1", "c2"]);
    expect([...comments.keys()].sort()).toEqual(["c1", "c2"]);
    expect(doc.content?.map((node) => node.type)).toEqual(["details"]);
    expect(editorStateToCriticMarkdown(doc, comments)).toBe(input);
  });

  it("keeps the rest of a commented phrase when part of it is a suggestion", () => {
    const details = (id: string) =>
      `{id="${id}" by="user" at="2026-04-23T18:00:00.000Z"}`;
    const input = `Say {==one {--two--}${details("s1")} and {~~three~>four~~}${details("s2")} now==}{>>Why?<<}${details("c1")} here.\n`;
    const { doc, comments } = criticMarkdownToEditorState(input);

    expect(editorStateToCriticMarkdown(doc, comments)).toBe(input);
  });

  it("round-trips a highlighted comment anchor", () => {
    const input =
      'This is {==highlighted==}{>>comment text<<}{id="cmt1" by="AI" at="2024-01-15T10:30:00.000Z"} text.\n';

    const { doc, comments } = criticMarkdownToEditorState(input);

    expect(comments.get("cmt1")).toMatchObject({
      id: "cmt1",
      content: "comment text",
      authorType: "ai",
    });
    expect(editorStateToCriticMarkdown(doc, comments)).toBe(input);
  });

  it("renders YAML endmatter-backed root comments and replies", () => {
    const input = [
      "This is {==highlighted==}{>>comment text<<}{#c1} text.",
      "",
      "---",
      "comments:",
      "  c1:",
      "    by: AI",
      '    at: "2024-01-15T10:30:00.000Z"',
      "  c2:",
      "    body: Reply text",
      "    by: user",
      '    at: "2024-01-15T10:31:00.000Z"',
      "    re: c1",
      "",
    ].join("\n");

    const { doc, comments, endmatter } = criticMarkdownToEditorState(input);

    expect(endmatter).toContain("comments:");
    expect(comments.get("c1")).toMatchObject({
      id: "c1",
      content: "comment text",
      authorType: "ai",
    });
    expect(comments.get("c2")).toMatchObject({
      id: "c2",
      content: "Reply text",
      parentCommentId: "c1",
    });
    const output = editorStateToCriticMarkdown(doc, comments);
    expect(output).toContain("{==highlighted==}{>>comment text<<}{#c1}");
    expect(output).toContain("body: Reply text");
    expect(output).toContain("re: c1");
  });

  describe("when an agent replies in YAML endmatter to a root comment saved with inline attributes", () => {
    const input = [
      'Cap at {==five cards==}{>>Why five?<<}{id="c1" by="user" at="2026-12-28T10:00:00.000Z"} per room.',
      "",
      "---",
      "comments:",
      "  c2:",
      "    body: Agreed, now three.",
      "    by: AI",
      '    at: "2026-12-28T10:05:00.000Z"',
      "    re: c1",
      "",
    ].join("\n");
    const reply = {
      content: "Agreed, now three.",
      authorType: "ai",
      createdAt: "2026-12-28T10:05:00.000Z",
      parentCommentId: "c1",
    };

    it("threads the reply under the root instead of showing YAML in the document", () => {
      const { html, comments } = criticMarkdownToRenderedHtml(input);

      expect(html).not.toContain("comments:");
      expect(comments.get("c2")).toMatchObject(reply);
    });

    it("keeps the thread when the rich text editor saves and reopens the document", () => {
      const { doc, comments } = criticMarkdownToEditorState(input);
      const saved = editorStateToCriticMarkdown(doc, comments);
      const reopened = criticMarkdownToEditorState(saved).comments;

      expect(reopened.get("c1")).toMatchObject({
        content: "Why five?",
        authorType: "user",
        createdAt: "2026-12-28T10:00:00.000Z",
        parentCommentId: null,
      });
      expect(reopened.get("c2"), `saved as:\n${saved}`).toMatchObject(reply);
    });
  });

  describe("when a document with resolved feedback is edited and saved", () => {
    const at = 'by="user" at="2026-12-28T10:00:00.000Z"';
    const yamlRoot = [
      "    by: user",
      '    at: "2026-12-28T10:00:00.000Z"',
      "    status: resolved",
      "    resolved: Now three.",
    ];
    const yamlReply = [
      "  c2:",
      "    body: Agreed.",
      "    by: AI",
      '    at: "2026-12-28T10:05:00.000Z"',
      "    re: c1",
      "",
    ];

    function typeAndSave(markdown: string): string {
      const { doc, comments, frontmatter, endmatter } =
        criticMarkdownToEditorState(markdown);
      const editor = new Editor({
        extensions: createEditorExtensions(""),
        content: doc,
      });

      try {
        editor.commands.insertContentAt(1, "Edited. ");
        return editorStateToCriticMarkdown(editor.getJSON(), comments, {
          frontmatter,
          endmatter,
        });
      } finally {
        editor.destroy();
      }
    }

    // The status an agent reads when it picks the file back up.
    function agentStatus(markdown: string, id: string) {
      return extractRoughdraftReviewIndex(markdown).items.find(
        (item) => item.id === id,
      )?.status;
    }

    it.each([
      {
        name: "a comment with inline details",
        id: "c1",
        input: `Cap at {==five==}{>>Why?<<}{id="c1" ${at} status="resolved" resolved="Now three."} per room.\n`,
      },
      {
        name: "a comment with YAML details",
        id: "c1",
        input: [
          "Cap at {==five==}{>>Why?<<}{#c1} per room.",
          "",
          "---",
          "comments:",
          "  c1:",
          ...yamlRoot,
          "",
        ].join("\n"),
      },
      {
        name: "a comment with inline details and a YAML reply",
        id: "c1",
        input: [
          `Cap at {==five==}{>>Why?<<}{id="c1" ${at} status="resolved" resolved="Now three."} per room.`,
          "",
          "---",
          "comments:",
          ...yamlReply,
        ].join("\n"),
      },
      {
        name: "a suggestion with inline details",
        id: "s1",
        input: `Cap at {++five++}{id="s1" ${at} status="resolved" resolved="Now three."} per room.\n`,
      },
    ])("keeps $name resolved, with its summary", ({ id, input }) => {
      expect(agentStatus(input, id)).toBe("resolved");

      const saved = typeAndSave(input);

      expect(saved).toContain("Edited. ");
      expect(agentStatus(saved, id), `saved as:\n${saved}`).toBe("resolved");
      expect(saved).toContain("Now three.");
      expect(agentStatus(typeAndSave(saved), id)).toBe("resolved");
    });

    it("keeps a comment on a code block resolved", () => {
      const saved = typeAndSave(
        `Run this.\n\n\`\`\`ts\nopen()\n\`\`\`\n\n{>>Why?<<}{id="c1" ${at} quote="open()" status="resolved"}\n`,
      );

      expect(saved).toContain("```ts\nopen()\n```");
      expect(agentStatus(saved, "c1")).toBe("resolved");
    });

    it("leaves an open comment open and its details untouched", () => {
      const comment = `{==five==}{>>Why?<<}{id="c1" ${at}}`;

      expect(typeAndSave(`Cap at ${comment} per room.\n`)).toBe(
        `Edited. Cap at ${comment} per room.\n`,
      );
    });
  });

  describe("when the reviewer changes whether a comment is resolved", () => {
    const formats = {
      inline: (extra: Record<string, string>) =>
        `Cap at {==five==}{>>Why?<<}{id="c1" by="user" at="2026-12-28T10:00:00.000Z"${Object.entries(
          extra,
        )
          .map(([key, value]) => ` ${key}="${value}"`)
          .join("")}} per room.\n`,
      YAML: (extra: Record<string, string>) =>
        [
          "Cap at {==five==}{>>Why?<<}{#c1} per room.",
          "",
          "---",
          "comments:",
          "  c1:",
          "    by: user",
          "    at: 2026-12-28T10:00:00.000Z",
          ...Object.entries(extra).map(
            ([key, value]) => `    ${key}: ${value}`,
          ),
          "",
        ].join("\n"),
    };

    function saveWithResolved(markdown: string, resolved: boolean) {
      const state = criticMarkdownToEditorState(markdown);
      const comment = state.comments.get("c1");
      if (!comment) throw new Error("c1 was not read from the document");
      const comments = new Map(state.comments).set("c1", {
        ...comment,
        extraMetadata: withResolved(comment.extraMetadata, resolved),
      });
      return editorStateToCriticMarkdown(state.doc, comments, state);
    }

    describe.each(Object.entries(formats))("with %s details", (_, write) => {
      it("reads the status and the summary", () => {
        const { comments } = criticMarkdownToEditorState(
          write({ status: "resolved", resolved: "Now three." }),
        );
        const metadata = comments.get("c1")?.extraMetadata;

        expect(isResolved(metadata)).toBe(true);
        expect(getResolution(metadata)).toBe("Now three.");
      });

      it("reopening leaves the comment as if it had never been resolved", () => {
        expect(
          saveWithResolved(
            write({
              priority: "high",
              status: "resolved",
              resolved: "Now three.",
            }),
            false,
          ),
        ).toBe(write({ priority: "high" }));
      });

      it("resolving an open comment marks it resolved", () => {
        expect(saveWithResolved(write({}), true)).toBe(
          write({ status: "resolved" }),
        );
      });
    });
  });

  it("opens a document whose comments answer each other in a loop", () => {
    const { comments } = criticMarkdownToEditorState(
      [
        'Cap at {==five==}{>>Why?<<}{id="c1" by="user" at="2026-12-28T10:00:00.000Z" re="c2"}.',
        "",
        "---",
        "comments:",
        "  c2:",
        "    body: Because.",
        "    by: AI",
        '    at: "2026-12-28T10:05:00.000Z"',
        "    re: c1",
        "",
      ].join("\n"),
    );

    expect([...comments.keys()]).toEqual(["c1", "c2"]);
  });

  it("does not treat horizontal rules and fenced YAML examples as review endmatter", () => {
    const input = [
      "# Markdown examples",
      "",
      "A normal horizontal rule follows.",
      "",
      "---",
      "",
      "```yaml",
      "comments:",
      "  c1:",
      "    body: This is documentation, not review metadata.",
      "suggestions:",
      "  s1:",
      "    by: AI",
      "```",
      "",
    ].join("\n");

    const { doc, comments, endmatter } = criticMarkdownToEditorState(input);
    const output = editorStateToCriticMarkdown(doc, comments);

    expect(endmatter).toBeNull();
    expect(comments.size).toBe(0);
    expect(output).toContain("* * *");
    expect(output).toContain("```yaml");
    expect(output).toContain("comments:");
    expect(output).toContain("suggestions:");
    expect(output).toContain("This is documentation, not review metadata.");
  });

  it("does not treat ordinary final comments sections as review endmatter", () => {
    const input = [
      "# Release notes",
      "",
      "---",
      "comments:",
      "  c1:",
      "    by: docs",
      '    at: "not review metadata"',
      "",
    ].join("\n");

    const { doc, comments, endmatter } = criticMarkdownToEditorState(input);
    const output = editorStateToCriticMarkdown(doc, comments);

    expect(endmatter).toBeNull();
    expect(comments.size).toBe(0);
    expect(output).toContain("comments:");
    expect(output).toContain("not review metadata");
  });

  it("writes YAML metadata for new suggestions in endmatter-backed documents", () => {
    const input = [
      "Replace {++draft++}{#s1}.",
      "",
      "---",
      "suggestions:",
      "  s1:",
      "    by: AI",
      '    at: "2026-05-24T10:00:00.000Z"',
      "",
    ].join("\n");
    const parsed = criticMarkdownToEditorState(input);
    const nextDoc = structuredClone(parsed.doc);
    const paragraph = nextDoc.content?.[0];

    paragraph?.content?.push(
      { type: "text", text: " Add " },
      {
        type: "text",
        text: "specifics",
        marks: [
          {
            type: "criticChange",
            attrs: createCriticChange("addition", {
              changeId: "s2",
              createdAt: "2026-05-24T11:00:00.000Z",
              authorType: "user",
              authorId: "user",
            }),
          },
        ],
      },
      { type: "text", text: "." },
    );

    const output = editorStateToCriticMarkdown(nextDoc, parsed.comments);

    expect(output).toContain("{++specifics++}{#s2}");
    expect(output).toContain("suggestions:");
    expect(output).toContain("s1:");
    expect(output).toContain("s2:");
    expect(output).toContain("at: 2026-05-24T11:00:00.000Z");
  });

  it("removes deleted comments and replies from YAML endmatter", () => {
    const input = [
      "Please revisit {==this claim==}{>>Needs a source.<<}{#c1}.",
      "",
      "---",
      "comments:",
      "  c1:",
      "    by: Nora",
      '    at: "2026-05-24T10:45:00.000Z"',
      "  c2:",
      "    body: I can soften this.",
      "    by: AI",
      '    at: "2026-05-24T10:46:00.000Z"',
      "    re: c1",
      "  c3:",
      "    body: Stale reply.",
      "    by: AI",
      '    at: "2026-05-24T10:47:00.000Z"',
      "    re: c1",
      "",
    ].join("\n");
    const { doc, comments } = criticMarkdownToEditorState(input);
    const nextComments = new Map(comments);

    nextComments.delete("c2");
    nextComments.delete("c3");

    const output = editorStateToCriticMarkdown(doc, nextComments);

    expect(output).toContain("comments:");
    expect(output).toContain("c1:");
    expect(output).not.toContain("c2:");
    expect(output).not.toContain("c3:");
    expect(output).not.toContain("I can soften this.");
    expect(output).not.toContain("Stale reply.");
  });

  it("preserves unknown top-level YAML endmatter keys on save", () => {
    const input = [
      "Please revisit {==this claim==}{>>Needs a source.<<}{#c1}.",
      "",
      "---",
      "comments:",
      "  c1:",
      "    by: Nora",
      '    at: "2026-05-24T10:45:00.000Z"',
      "workflow:",
      "  owner: editorial",
      "",
    ].join("\n");

    const { doc, comments } = criticMarkdownToEditorState(input);
    const output = editorStateToCriticMarkdown(doc, comments);

    expect(output).toContain("workflow:");
    expect(output).toContain("owner: editorial");
  });

  it("renders YAML endmatter-backed unanchored comments", () => {
    const input = [
      "This paragraph has an unanchored note.{>>Consider whether this belongs in the executive summary instead.<<}{#c3}",
      "",
      "---",
      "comments:",
      "  c3:",
      "    by: user",
      '    at: "2026-05-24T17:00:00.000Z"',
      "",
    ].join("\n");

    expect(criticMarkdownHasReviewRail(input)).toBe(true);

    const { html, comments } = criticMarkdownToRenderedHtml(input);
    const parsed = criticMarkdownToEditorState(input);
    const output = editorStateToCriticMarkdown(parsed.doc, parsed.comments);

    expect(comments.get("c3")).toMatchObject({
      id: "c3",
      content:
        "Consider whether this belongs in the executive summary instead.",
      authorType: "user",
      createdAt: "2026-05-24T17:00:00.000Z",
    });
    expect(html).toContain('data-comment-ids="[&quot;c3&quot;]"');
    expect(html).toContain('data-comment-anchorless="true"');
    expect(html).not.toContain("{&gt;&gt;Consider whether");
    expect(output).toContain(
      "This paragraph has an unanchored note.{>>Consider whether this belongs in the executive summary instead.<<}{#c3}",
    );
    expect(output).not.toContain("{==\u2060==}");
  });

  it("renders and preserves YAML endmatter-backed document-level comments", () => {
    const input = [
      "# Draft",
      "",
      "---",
      "comments:",
      "  c1:",
      "    body: Please address the risk section.",
      "    by: user",
      '    at: "2026-05-24T12:00:00.000Z"',
      "",
    ].join("\n");

    expect(criticMarkdownHasReviewRail(input)).toBe(true);

    const parsed = criticMarkdownToEditorState(input);
    const output = editorStateToCriticMarkdown(parsed.doc, parsed.comments);

    expect(parsed.comments.get("c1")).toMatchObject({
      id: "c1",
      content: "Please address the risk section.",
      authorType: "user",
      createdAt: "2026-05-24T12:00:00.000Z",
      parentCommentId: null,
      scope: "document",
    });
    expect(output).toContain("comments:");
    expect(output).toContain("  c1:");
    expect(output).toContain("    body: Please address the risk section.");
    expect(output).not.toContain("{#c1}");
  });

  it("moves an inline reply to a document-level comment into the YAML without leaving a marker behind", () => {
    const input = [
      "# Draft",
      "",
      'The last paragraph.{>>Added a section on it.<<}{id="c2" by="AI" at="2026-05-24T12:01:00.000Z" re="c1"}',
      "",
      "---",
      "comments:",
      "  c1:",
      "    body: Please address the risk section.",
      "    by: user",
      '    at: "2026-05-24T12:00:00.000Z"',
      "",
    ].join("\n");

    const parsed = criticMarkdownToEditorState(input);
    const output = editorStateToCriticMarkdown(parsed.doc, parsed.comments);

    expect(output).toContain("The last paragraph.\n\n---\n");
    expect(
      criticMarkdownToEditorState(output).comments.get("c2"),
    ).toMatchObject({
      content: "Added a section on it.",
      parentCommentId: "c1",
    });
  });

  it("reserves YAML endmatter-backed unanchored comment ids for new replies", () => {
    const input = [
      "Please revisit {==this claim==}{>>This needs a source.<<}{#c1}.",
      "",
      "This paragraph has an unanchored note.{>>Consider whether this belongs in the executive summary instead.<<}{#c3}",
      "",
      "---",
      "comments:",
      "  c1:",
      "    by: Nora",
      '    at: "2026-05-24T10:45:00.000Z"',
      "  c2:",
      "    body: I can soften the claim if we do not have a citation.",
      "    by: AI",
      '    at: "2026-05-24T10:46:00.000Z"',
      "    re: c1",
      "  c3:",
      "    by: user",
      '    at: "2026-05-24T17:00:00.000Z"',
      "suggestions:",
      "  s1:",
      "    by: AI",
      '    at: "2026-05-24T10:48:00.000Z"',
      "",
    ].join("\n");

    const { comments } = criticMarkdownToEditorState(input);

    expect(comments.get("c3")).toMatchObject({
      id: "c3",
      content:
        "Consider whether this belongs in the executive summary instead.",
      parentCommentId: null,
    });
    expect(createNextCommentId(comments.values())).toBe("c4");
  });

  it("repairs stale YAML reply metadata when an inline root comment id was reused", () => {
    const input = [
      "Add {++one concrete customer example++}{#s1}.",
      "",
      "This paragraph has an unanchored note.{>>Consider whether this belongs in the executive summary instead.<<}{#c3}",
      "",
      "---",
      "comments:",
      "  c3:",
      "    by: user",
      '    at: "2026-05-24T17:38:55.763Z"',
      "    body: reply to suggestion",
      "    re: s1",
      "suggestions:",
      "  s1:",
      "    by: AI",
      '    at: "2026-05-24T10:48:00.000Z"',
      "",
    ].join("\n");

    const { doc, comments } = criticMarkdownToEditorState(input);
    const output = editorStateToCriticMarkdown(doc, comments);

    expect(comments.get("c3")).toMatchObject({
      id: "c3",
      content:
        "Consider whether this belongs in the executive summary instead.",
      parentCommentId: null,
    });
    expect(output).toContain(
      "This paragraph has an unanchored note.{>>Consider whether this belongs in the executive summary instead.<<}{#c3}",
    );
    expect(output).not.toContain("body: reply to suggestion");
    expect(output).not.toContain("re: s1");
    expect(createNextCommentId(comments.values())).toBe("c4");
  });

  it("renders YAML endmatter-backed suggestions", () => {
    const input = [
      "Add {++one concrete example++}{#s1}.",
      "",
      "---",
      "suggestions:",
      "  s1:",
      "    by: AI",
      '    at: "2024-01-15T10:30:00.000Z"',
      "",
    ].join("\n");

    const { changes } = criticMarkdownToRenderedHtml(input);

    expect(changes.get("s1")).toMatchObject({
      changeId: "s1",
      authorType: "ai",
      createdAt: "2024-01-15T10:30:00.000Z",
    });
  });

  it("preserves formatting nested inside a comment anchor", () => {
    const input =
      'The {==**important**==}{>>Review this phrasing<<}{id="cmt2" by="user@example.com" at="2024-01-15T10:31:00.000Z"} section stays bold.\n';

    const { doc, comments } = criticMarkdownToEditorState(input);

    expect(editorStateToCriticMarkdown(doc, comments)).toBe(input);
  });

  it("preserves inline code nested inside a comment anchor", () => {
    const input =
      'Check {==`roughdraft open`==}{>>Make sure this command is visible<<}{id="cmt-code" by="user" at="2024-01-15T10:31:00.000Z"} before sharing.\n';

    const { doc, comments } = criticMarkdownToEditorState(input);
    const paragraph = doc.content?.[0];
    const codeNode = paragraph?.content?.[1];

    expect(codeNode).toMatchObject({
      type: "text",
      text: "roughdraft open",
      marks: expect.arrayContaining([
        expect.objectContaining({
          type: "commentRef",
          attrs: expect.objectContaining({ commentIds: ["cmt-code"] }),
        }),
        expect.objectContaining({ type: "code" }),
      ]),
    });
    expect(editorStateToCriticMarkdown(doc, comments)).toBe(input);
  });

  it("creates one comment anchor when a selection spans inline code", () => {
    const input =
      "Each dev wrapper keeps its own server state under `~/.roughdraft/dev/<wrapper-name>` by default, so opening works.\n";
    const { doc } = criticMarkdownToEditorState(input);
    const editor = new Editor({
      extensions: createEditorExtensions(""),
      content: doc,
    });

    try {
      const text = editor.state.doc.textBetween(
        0,
        editor.state.doc.content.size,
        "\n",
      );
      const start = text.indexOf("its own server state under");
      const end = text.indexOf(" by default") + " by default".length;

      editor.commands.setTextSelection({ from: start + 1, to: end + 1 });
      editor.commands.addCommentId("c1");

      expect(
        editorStateToCriticMarkdown(
          editor.getJSON(),
          new Map([
            [
              "c1",
              {
                id: "c1",
                content: "test",
                createdAt: "2026-04-25T21:54:47.475Z",
              },
            ],
          ]),
        ),
      ).toBe(
        'Each dev wrapper keeps {==its own server state under `~/.roughdraft/dev/<wrapper-name>` by default==}{>>test<<}{id="c1" by="user" at="2026-04-25T21:54:47.475Z"}, so opening works.\n',
      );
    } finally {
      editor.destroy();
    }
  });

  it("keeps the anchor attached when nearby text changes", () => {
    const input =
      'Before {==target==}{>>Check this<<}{id="cmt3" by="AI" at="2024-01-15T10:32:00.000Z"} after.\n';
    const { doc, comments } = criticMarkdownToEditorState(input);
    const nextDoc = structuredClone(doc);
    const firstParagraph = nextDoc.content?.[0];
    const firstTextNode = firstParagraph?.content?.[0];

    if (firstTextNode?.type !== "text") {
      throw new Error("Expected leading text node in parsed paragraph");
    }

    firstTextNode.text = "Before nearby ";

    expect(editorStateToCriticMarkdown(nextDoc, comments)).toBe(
      'Before nearby {==target==}{>>Check this<<}{id="cmt3" by="AI" at="2024-01-15T10:32:00.000Z"} after.\n',
    );
  });

  it("round-trips comments inside list items and headings", () => {
    const input = `## Sprint Notes

* First item
* {==Second item==}{>>Needs review<<}{id="cmt4" by="AI" at="2024-01-15T10:33:00.000Z"}
`;

    const { doc, comments } = criticMarkdownToEditorState(input);
    const output = editorStateToCriticMarkdown(doc, comments);

    expect(output).toContain("## Sprint Notes");
    expect(output).toContain(
      '{==Second item==}{>>Needs review<<}{id="cmt4" by="AI" at="2024-01-15T10:33:00.000Z"}',
    );
    expect(output).toContain("- First item");
  });

  it("does not import a trailing blank line into fenced code blocks", () => {
    const input = `\`\`\`text
Use Roughdraft when I want to open, review, comment on, or compare markdown files.

Start it with \`roughdraft start\` if needed.
Open files or folders with \`roughdraft open "/absolute/path/to/file.md"\`.
After I finish reviewing in Roughdraft, continue by reading the markdown files from disk and making the requested changes there.
Use CriticMarkup for inline review feedback in markdown.
\`\`\`
`;

    const { doc } = criticMarkdownToEditorState(input);
    const codeBlock = doc.content?.[0];
    const textNode = codeBlock?.content?.[0];

    expect(codeBlock?.type).toBe("codeBlock");
    expect(textNode).toMatchObject({
      type: "text",
      text: `Use Roughdraft when I want to open, review, comment on, or compare markdown files.

Start it with \`roughdraft start\` if needed.
Open files or folders with \`roughdraft open "/absolute/path/to/file.md"\`.
After I finish reviewing in Roughdraft, continue by reading the markdown files from disk and making the requested changes there.
Use CriticMarkup for inline review feedback in markdown.`,
    });
    expect(editorStateToCriticMarkdown(doc, new Map())).toBe(input);
  });

  it("creates a comment anchor when a selection is inside a fenced code block", () => {
    const input = `\`\`\`ts
const command = "roughdraft open";
\`\`\`
`;
    const { doc } = criticMarkdownToEditorState(input);
    const editor = new Editor({
      extensions: createEditorExtensions(""),
      content: doc,
    });

    try {
      const text = editor.state.doc.textBetween(
        0,
        editor.state.doc.content.size,
        "\n",
      );
      const start = text.indexOf("roughdraft open");
      const end = start + "roughdraft open".length;

      editor.commands.setTextSelection({ from: start + 1, to: end + 1 });
      const added = editor.commands.addCommentId("c1");

      expect(added).toBe(true);
      expect(editor.getJSON().content?.[0]).toMatchObject({
        type: "codeBlock",
        attrs: { language: "ts" },
        content: [
          {
            type: "text",
            text: 'const command = "',
          },
          {
            type: "text",
            text: "roughdraft open",
            marks: [
              {
                type: "commentRef",
                attrs: { commentIds: ["c1"] },
              },
            ],
          },
          {
            type: "text",
            text: '";',
          },
        ],
      });
      expect(
        editorStateToCriticMarkdown(
          editor.getJSON(),
          new Map([
            [
              "c1",
              {
                id: "c1",
                content: "test",
                createdAt: "2026-04-25T22:14:08.827Z",
              },
            ],
          ]),
        ),
      ).toBe(`\`\`\`ts
const command = "roughdraft open";
\`\`\`

{>>test<<}{id="c1" by="user" at="2026-04-25T22:14:08.827Z" quote="roughdraft open"}
`);
    } finally {
      editor.destroy();
    }
  });

  it("round-trips comments on fenced code blocks", () => {
    const input = `\`\`\`ts
const command = "roughdraft open";
\`\`\`

{>>test<<}{id="c1" by="user" at="2026-04-25T22:14:08.827Z" quote="roughdraft open"}
`;

    const { doc, comments } = criticMarkdownToEditorState(input);

    expect(doc.content?.[0]).toMatchObject({
      type: "codeBlock",
      attrs: { language: "ts" },
      content: [
        {
          type: "text",
          text: 'const command = "',
        },
        {
          type: "text",
          text: "roughdraft open",
          marks: [
            {
              type: "commentRef",
              attrs: { commentIds: ["c1"] },
            },
          ],
        },
        {
          type: "text",
          text: '";',
        },
      ],
    });
    expect(comments.get("c1")).toMatchObject({
      id: "c1",
      content: "test",
    });
    expect(editorStateToCriticMarkdown(doc, comments)).toBe(input);
  });

  it("round-trips an anchored reply thread", () => {
    const input =
      'Please revisit {==this sentence==}{>>Needs a source<<}{id="c1" by="user" at="2024-01-15T10:30:00.000Z"}{>>I can add one from the intro.<<}{id="c2" by="AI" at="2024-01-15T10:31:00.000Z" re="c1"}.\n';

    const { doc, comments } = criticMarkdownToEditorState(input);

    expect(comments.get("c2")).toMatchObject({
      id: "c2",
      parentCommentId: "c1",
      authorType: "ai",
    });
    expect(editorStateToCriticMarkdown(doc, comments)).toBe(input);
  });

  it("round-trips nested replies in preorder", () => {
    const input =
      'Please revisit {==this sentence==}{>>Needs a source<<}{id="c1" by="user" at="2024-01-15T10:30:00.000Z"}{>>I can add one from the intro.<<}{id="c2" by="AI" at="2024-01-15T10:31:00.000Z" re="c1"}{>>Use the market report too.<<}{id="c3" by="user" at="2024-01-15T10:32:00.000Z" re="c2"}.\n';

    const { doc, comments } = criticMarkdownToEditorState(input);

    expect(comments.get("c3")).toMatchObject({
      id: "c3",
      parentCommentId: "c2",
    });
    expect(editorStateToCriticMarkdown(doc, comments)).toBe(input);
  });

  it("migrates legacy metadata to attribute metadata on save", () => {
    const input =
      "Please revisit {==this sentence==}{>>Needs a source<<}{@id:c1;by:user;at:2024-01-15T10:30:00.000Z@}.\n";

    const { doc, comments } = criticMarkdownToEditorState(input);

    expect(comments.get("c1")).toMatchObject({
      id: "c1",
      content: "Needs a source",
      authorType: "user",
      authorId: "user",
    });
    expect(editorStateToCriticMarkdown(doc, comments)).toBe(
      'Please revisit {==this sentence==}{>>Needs a source<<}{id="c1" by="user" at="2024-01-15T10:30:00.000Z"}.\n',
    );
  });

  it("round-trips escaped attribute metadata values", () => {
    const input =
      'Please revisit {==this sentence==}{>>Needs a source<<}{id="c1" by="user\\\\\\"name" at="2024-01-15T10:30:00.000Z"}.\n';

    const { doc, comments } = criticMarkdownToEditorState(input);

    expect(comments.get("c1")).toMatchObject({
      authorId: 'user\\"name',
    });
    expect(editorStateToCriticMarkdown(doc, comments)).toBe(input);
  });

  it.each([
    "criticmarkup-basic.md",
    "criticmarkup-code-fences.md",
    "frontmatter-table-yaml.md",
    "mixed-roundtrip.md",
  ])("round-trips markdown fixture %s", (fixtureName) => {
    const input = readMarkdownFixture(fixtureName);
    const { doc, comments, frontmatter } = criticMarkdownToEditorState(input);

    expect(editorStateToCriticMarkdown(doc, comments, { frontmatter })).toBe(
      input,
    );
  });

  it("keeps unanchored CriticMarkup examples literal in code spans and fenced code", () => {
    const input = readMarkdownFixture("criticmarkup-code-fences.md");
    const { doc, comments, frontmatter } = criticMarkdownToEditorState(input);

    expect(comments.size).toBe(0);
    expect(editorStateToCriticMarkdown(doc, comments, { frontmatter })).toBe(
      input,
    );
  });

  it("allocates simple document-local ids", () => {
    expect(
      createNextCommentId([{ id: "c2" }, { id: "note-1" }, { id: "c7" }]),
    ).toBe("c8");
  });

  it("allocates simple document-local suggestion ids", () => {
    expect(createNextChangeId(["s2", "suggestion-1", "s7"])).toBe("s8");
  });

  it("allocates a new id after one too large for a number", () => {
    expect(createNextCommentId([{ id: "c9007199254740992" }])).toBe(
      "c9007199254740993",
    );
    expect(createNextChangeId(["s9007199254740992"])).toBe("s9007199254740993");
  });

  describe("when only some feedback has an id", () => {
    const details = 'by="user" at="2024-01-15T10:30:00.000Z"';

    it("gives a suggestion without one an id that isn't used further on", () => {
      const { changes } = criticMarkdownToRenderedHtml(
        `{++a++} {++b++}{id="s1" ${details}}\n\n{--c--}{id="s3" with="s2" ${details}}\n`,
      );

      expect([...changes.keys()]).toEqual(["s4", "s1", "s3"]);
    });

    it("gives a comment without one an id that isn't used further on", () => {
      const { comments } = criticMarkdownToEditorState(
        `{==a==}{>>First<<} {==b==}{>>Second<<}{id="c1" ${details}}\n\n{==c==}{>>Third<<}{#c2}\n\n---\ncomments:\n  c2: { by: user, at: "2024-01-15T10:30:00.000Z" }\n  c3: { body: Fourth, by: user, at: "2024-01-15T10:30:00.000Z", re: c2 }\n`,
      );

      expect(
        [...comments.values()].map(({ id, content }) => [id, content]),
      ).toEqual([
        ["c4", "First"],
        ["c1", "Second"],
        ["c2", "Third"],
        ["c3", "Fourth"],
      ]);
    });
  });

  it("decides on suggestions with an empty `with` one at a time", () => {
    const details = 'by="user" at="2024-01-15T10:30:00.000Z" with=""';
    const { doc } = criticMarkdownToEditorState(
      `Add {++one++}{id="s1" ${details}} or {++two++}{id="s2" ${details}}.\n`,
    );
    const editor = new Editor({
      extensions: createEditorExtensions(""),
      content: doc,
    });

    editor.commands.rejectCriticChange("s1");

    expect(editor.getText()).toBe("Add  or two.");
    editor.destroy();
  });

  it("keeps a comment whole when it quotes review markup", () => {
    const input =
      'Say {==hi==}{>>Why?<<}{id="c1" by="user" at="2024-01-15T10:30:00.000Z"} now.\n';
    const content = "Write {==a==}{>>b<<} or {++c++}, not &lt;<}.";
    const { doc, comments } = criticMarkdownToEditorState(input);
    comments.set("c1", { ...createCriticComment(comments.get("c1")), content });

    const saved = editorStateToCriticMarkdown(doc, comments);
    const reopened = criticMarkdownToEditorState(saved);

    expect(reopened.comments.get("c1")).toMatchObject({ id: "c1", content });
    expect(reopened.doc).toEqual(doc);
    expect(extractRoughdraftReviewIndex(saved).items).toMatchObject([
      { id: "c1", text: content },
    ]);
  });

  describe("comment threads that can't be a tree", () => {
    const thread = (id: string, parentCommentId: string | null) =>
      createCriticComment({ id, parentCommentId, content: id });
    const shown = (comments: CriticComment[]) =>
      flattenCommentThreads(buildCommentThreads(comments));

    it("shows each comment once when a reply has the id of its thread", () => {
      const comments = [thread("x", null), thread("y", "x"), thread("x", "y")];
      expect(shown(comments)).toEqual(comments);
    });

    it("shows comments that reply to each other", () => {
      const comments = [thread("a", "b"), thread("b", "a"), thread("c", null)];
      expect(new Set(shown(comments))).toEqual(new Set(comments));
      expect(shown(comments)).toHaveLength(3);
    });
  });

  it("round-trips an insertion suggestion with metadata", () => {
    const input =
      'Add {++new text++}{id="s1" by="user" at="2024-01-15T10:30:00.000Z"} here.\n';

    const { doc, comments } = criticMarkdownToEditorState(input);

    expect(editorStateToCriticMarkdown(doc, comments)).toBe(input);
  });

  it("round-trips a deletion suggestion with metadata", () => {
    const input =
      'Remove {--old text--}{id="s2" by="AI" at="2024-01-15T10:31:00.000Z"} here.\n';

    const { doc, comments } = criticMarkdownToEditorState(input);

    expect(editorStateToCriticMarkdown(doc, comments)).toBe(input);
  });

  it("round-trips a substitution suggestion with metadata", () => {
    const input =
      'Use {~~old text~>new text~~}{id="s3" by="user@example.com" at="2024-01-15T10:32:00.000Z"} here.\n';

    const { doc, comments } = criticMarkdownToEditorState(input);

    expect(editorStateToCriticMarkdown(doc, comments)).toBe(input);
  });

  it("round-trips a substitution suggestion with an attached comment", () => {
    const input =
      'Use {~~old text~>new text~~}{id="s3" by="AI" at="2024-01-15T10:32:00.000Z"}{>>Confirm this with legal.<<}{id="c1" by="user" at="2024-01-15T10:33:00.000Z" re="s3"} here.\n';

    const { doc, comments } = criticMarkdownToEditorState(input);

    expect(comments.get("c1")).toMatchObject({
      id: "c1",
      content: "Confirm this with legal.",
      parentCommentId: "s3",
    });
    expect(editorStateToCriticMarkdown(doc, comments)).toBe(input);
  });

  it("renders review markup to HTML with comments and changes", () => {
    const input =
      'Keep {==the launch date==}{>>Verify this.<<}{id="c1" by="user" at="2024-01-15T10:33:00.000Z"} and add {++the customer quote++}{id="s1" by="AI" at="2024-01-15T10:34:00.000Z"}.\n';

    const { html, comments, changes, frontmatter } =
      criticMarkdownToRenderedHtml(input);

    expect(frontmatter).toBeNull();
    expect(comments.get("c1")?.content).toBe("Verify this.");
    expect(changes.get("s1")).toMatchObject({
      changeId: "s1",
      kind: "addition",
      authorType: "ai",
    });
    expect(html).toContain('data-comment-ids="[&quot;c1&quot;]"');
    expect(html).toContain('data-critic-change-kind="addition"');
  });

  it("imports suggestions without metadata and serializes generated metadata", () => {
    const { doc, comments } = criticMarkdownToEditorState(
      "Add {++new text++} here.\n",
    );

    expect(editorStateToCriticMarkdown(doc, comments)).toMatch(
      /^Add \{\+\+new text\+\+\}\{id="s1" by="user" at="[^"]+"\} here\.\n$/,
    );
  });

  it("preserves Markdown formatting inside suggested changes", () => {
    const input =
      'Use {++**bold** and `code`++}{id="s1" by="user" at="2024-01-15T10:30:00.000Z"} here.\n';

    const { doc, comments } = criticMarkdownToEditorState(input);

    expect(editorStateToCriticMarkdown(doc, comments)).toBe(input);
  });

  it("preserves suggested changes next to comments", () => {
    const input =
      'Add {++new text++}{id="s1" by="user" at="2024-01-15T10:30:00.000Z"} near {==this==}{>>Check it<<}{id="c1" by="AI" at="2024-01-15T10:31:00.000Z"}.\n';

    const { doc, comments } = criticMarkdownToEditorState(input);

    expect(editorStateToCriticMarkdown(doc, comments)).toBe(input);
  });

  it("round-trips a comment whose parent points to a suggestion id", () => {
    const input =
      '{==New wording==}{>>Why this wording?<<}{id="c1" by="user" at="2024-01-15T10:31:00.000Z" re="s1"} follows {++new text++}{id="s1" by="AI" at="2024-01-15T10:30:00.000Z"}.\n';

    const { doc, comments } = criticMarkdownToEditorState(input);

    expect(comments.get("c1")).toMatchObject({
      parentCommentId: "s1",
    });
    expect(editorStateToCriticMarkdown(doc, comments)).toBe(input);
  });

  it("round-trips a comment attached directly to a suggestion", () => {
    const input =
      '{++new text++}{id="s1" by="AI" at="2024-01-15T10:30:00.000Z"}{>>Why this wording?<<}{id="c1" by="user" at="2024-01-15T10:31:00.000Z" re="s1"}\n';

    const { doc, comments } = criticMarkdownToEditorState(input);

    expect(comments.get("c1")).toMatchObject({
      parentCommentId: "s1",
    });
    expect(editorStateToCriticMarkdown(doc, comments)).toBe(input);
  });

  const by = 'by="user" at="2024-01-15T10:30:00.000Z"';
  it.each([
    [
      "a suggestion among other words",
      `{==Use one {++two++}{id="s1" ${by}} three.==}{>>Why?<<}{id="c1" ${by}}\n`,
    ],
    [
      "a whole replacement among other words",
      `{==Use {~~one~>two~~}{id="s1" ${by}} three.==}{>>Why?<<}{id="c1" ${by}}\n`,
    ],
    [
      "two suggestions side by side",
      `Use {=={--one--}{id="s1" ${by}}{++two++}{id="s2" ${by}}==}{>>Why?<<}{id="c1" ${by}} three.\n`,
    ],
    [
      "a suggestion with a reply among other words",
      `{==Use one {++two++}{id="s1" ${by}}{>>Sure<<}{id="c2" ${by} re="s1"} three.==}{>>Why?<<}{id="c1" ${by}}\n`,
    ],
    [
      "a comment without a highlight",
      `{==Use one {>>Sure<<}{id="c2" ${by}}two three.==}{>>Why?<<}{id="c1" ${by}}\n`,
    ],
    [
      "a suggestion among other words, with details in YAML",
      `{==Use one {++two++}{#s1} three.==}{>>Why?<<}{#c1}

---
comments:
  c1:
    by: user
    at: "2024-01-15T10:30:00.000Z"
suggestions:
  s1:
    by: user
    at: "2024-01-15T10:30:00.000Z"
`,
    ],
  ])("keeps all the text under a comment that covers %s", (_, input) => {
    const { doc, comments } = criticMarkdownToEditorState(input);

    expect(editorStateToCriticMarkdown(doc, comments)).toBe(input);
  });

  it("writes a wider comment once when a reply inside it is kept in YAML", () => {
    const input = `{==Use one {++two++}{#s1} three.==}{>>Why?<<}{#c1}

---
comments:
  c1:
    by: user
    at: "2024-01-15T10:30:00.000Z"
suggestions:
  s1:
    by: user
    at: "2024-01-15T10:30:00.000Z"
`;
    const { doc, comments } = criticMarkdownToEditorState(input);
    const reply = createCriticComment({
      id: "c2",
      content: "Sure",
      parentCommentId: "s1",
    });
    comments.set(reply.id, reply);
    // Replying in the editor puts the reply on the suggestion's text.
    for (const node of doc.content?.[0]?.content ?? []) {
      if (node.text !== "two") continue;
      for (const mark of node.marks ?? []) {
        if (mark.type === "commentRef") {
          mark.attrs = { commentIds: ["c1", "c2"] };
        }
      }
    }

    const saved = editorStateToCriticMarkdown(doc, comments);

    expect(saved.split("\n")[0]).toBe(input.split("\n")[0]);
    expect(saved).toContain("body: Sure");
  });

  it("keeps a comment beside its suggestion when it also covers the space after it", () => {
    const { doc, comments } = criticMarkdownToEditorState(
      `{=={++two++}{id="s1" ${by}} ==}{>>Why?<<}{id="c1" ${by}}three.\n`,
    );

    expect(editorStateToCriticMarkdown(doc, comments)).toBe(
      `{++two++}{id="s1" ${by}}{>>Why?<<}{id="c1" ${by}} three.\n`,
    );
  });

  describe("when comments overlap", () => {
    // Comments are written {c1} or {c2 re="c1"} here, and in full in the file.
    const expand = (markdown: string) =>
      markdown.replace(/\{([sc]\d)( re="\w+")?\}/g, `{id="$1" ${by}$2}`);
    const shorten = (markdown: string) =>
      markdown.replace(
        /\{id="(\w+)" by="user" at="[^"]+"( re="\w+")?\}/g,
        "{$1$2}",
      );

    /** The words each comment is on, with a line break as a new line. */
    function wordsByComment(node: JSONContent, words = new Map()) {
      for (const mark of node.marks ?? []) {
        if (mark.type !== "commentRef") continue;
        for (const id of mark.attrs?.commentIds ?? []) {
          words.set(id, (words.get(id) ?? "") + (node.text ?? "\n"));
        }
      }
      for (const child of node.content ?? []) wordsByComment(child, words);
      return words;
    }

    /** Comments on `words` as c9, and checks that the saved file reads back. */
    function comment(markdown: string, words: string) {
      const { doc, comments } = criticMarkdownToEditorState(expand(markdown));
      const editor = new Editor({
        element: document.createElement("div"),
        extensions: createEditorExtensions(""),
        content: doc,
      });
      const text = editor.state.doc.textBetween(
        0,
        editor.state.doc.content.size,
        "",
        "\n",
      );
      const from = text.indexOf(words) + 1;
      editor.commands.setTextSelection({ from, to: from + words.length });
      editor.commands.addCommentId("c9");
      comments.set(
        "c9",
        createCriticComment({
          id: "c9",
          content: "New",
          createdAt: "2024-01-15T10:30:00.000Z",
        }),
      );
      const edited = editor.getJSON();
      editor.destroy();

      const saved = editorStateToCriticMarkdown(edited, comments);
      const reread = criticMarkdownToEditorState(saved);
      expect(wordsByComment(edited).get("c9")).toBe(words);
      expect(wordsByComment(reread.doc)).toEqual(wordsByComment(edited));
      expect(editorStateToCriticMarkdown(reread.doc, reread.comments)).toBe(
        saved,
      );
      expect(validateRoughdraftMarkdown(saved).diagnostics).toEqual([]);
      return shorten(saved);
    }

    it.each([
      [
        "inside another",
        "{==Use one two three.==}{>>Why?<<}{c1}\n",
        "two",
        "{==Use one ==}{>>Why?<<}{c1}{==two==}{#c1}{>>New<<}{c9}{== three.==}{#c1}\n",
      ],
      [
        "around another",
        "Use one {==two==}{>>Why?<<}{c1} three.\n",
        "one two three",
        "Use {==one ==}{>>New<<}{c9}{==two==}{#c9}{>>Why?<<}{c1}{== three==}{#c9}.\n",
      ],
      [
        "across the start of another",
        "Use one {==two three==}{>>Why?<<}{c1}.\n",
        "one two",
        "Use {==one ==}{>>New<<}{c9}{==two==}{#c9}{>>Why?<<}{c1}{== three==}{#c1}.\n",
      ],
      [
        "across the end of another",
        "Use {==one two==}{>>Why?<<}{c1} three.\n",
        "two three",
        "Use {==one ==}{>>Why?<<}{c1}{==two==}{#c1}{>>New<<}{c9}{== three==}{#c9}.\n",
      ],
      [
        "where two others already overlap",
        "{==one ==}{>>A<<}{c1}{==two three==}{#c1}{>>B<<}{c2}{== four==}{#c2} five\n",
        "three four five",
        "{==one ==}{>>A<<}{c1}{==two ==}{#c1}{>>B<<}{c2}{==three==}{#c1}{#c2}{>>New<<}{c9}{== four==}{#c2}{#c9}{== five==}{#c9}\n",
      ],
      [
        "inside one that has a reply",
        '{==Use one two.==}{>>Why?<<}{c1}{>>Because<<}{c2 re="c1"}\n',
        "one",
        '{==Use ==}{>>Why?<<}{c1}{>>Because<<}{c2 re="c1"}{==one==}{#c1}{>>New<<}{c9}{== two.==}{#c1}\n',
      ],
      [
        "inside another and an HTML element in it",
        '{==Use <b id="tag">one two</b> three.==}{>>Why?<<}{c1}\n',
        "two",
        '{==Use ==}{>>Why?<<}{c1}<b id="tag">{==one ==}{#c1}{==two==}{#c1}{>>New<<}{c9}</b>{== three.==}{#c1}\n',
      ],
      [
        "on a suggestion at the edge of another, and the words after it",
        "{==Use {++one++}{s1}==}{>>Why?<<}{c1} two.\n",
        "one two",
        "{==Use ==}{>>Why?<<}{c1}{=={++one++}{s1}==}{#c1}{>>New<<}{c9}{== two==}{#c9}.\n",
      ],
      [
        "just after a line break in another",
        "{==Use one  \ntwo three.==}{>>Why?<<}{c1}\n",
        "two",
        "{==Use one  \n==}{>>Why?<<}{c1}{==two==}{#c1}{>>New<<}{c9}{== three.==}{#c1}\n",
      ],
    ])("writes each once when one is made %s", (_, markdown, words, expected) => {
      expect(comment(markdown, words)).toBe(expected);
    });

    it("keeps their details in YAML", () => {
      const at = '"2024-01-15T10:30:00.000Z"';
      const input = `{==one ==}{>>A<<}{#c1}{==two==}{#c1}{>>B<<}{#c2}{== three==}{#c2}

---
comments:
  c1:
    by: user
    at: ${at}
  c2:
    by: user
    at: ${at}
`;
      const { doc, comments } = criticMarkdownToEditorState(input);

      expect(Object.fromEntries(wordsByComment(doc))).toEqual({
        c1: "one two",
        c2: "two three",
      });
      expect(editorStateToCriticMarkdown(doc, comments)).toBe(input);
    });

    it("keeps a comment on its words when the one it continues is gone", () => {
      const { doc } = criticMarkdownToEditorState(
        expand("Use {==two==}{#c1}{>>New<<}{c2} three.\n"),
      );

      expect(Object.fromEntries(wordsByComment(doc))).toEqual({ c2: "two" });
    });
  });

  it("preserves suggested changes in headings and list items", () => {
    const input = `## Use {++new title++}{id="s1" by="user" at="2024-01-15T10:30:00.000Z"}

* Keep {--old item--}{id="s2" by="user" at="2024-01-15T10:31:00.000Z"}
`;

    const { doc, comments } = criticMarkdownToEditorState(input);
    const output = editorStateToCriticMarkdown(doc, comments);

    expect(output).toContain(
      '## Use {++new title++}{id="s1" by="user" at="2024-01-15T10:30:00.000Z"}',
    );
    expect(output).toContain(
      '- Keep {--old item--}{id="s2" by="user" at="2024-01-15T10:31:00.000Z"}',
    );
  });

  it("accepts and rejects insertion suggestions", () => {
    const input =
      'Add {++new text++}{id="s1" by="user" at="2024-01-15T10:30:00.000Z"} here.\n';
    const accepted = criticMarkdownToEditorState(input);
    const rejected = criticMarkdownToEditorState(input);
    const acceptEditor = new Editor({
      extensions: createEditorExtensions(""),
      content: accepted.doc,
    });
    const rejectEditor = new Editor({
      extensions: createEditorExtensions(""),
      content: rejected.doc,
    });

    try {
      acceptEditor.commands.acceptCriticChange("s1");
      rejectEditor.commands.rejectCriticChange("s1");

      expect(
        editorStateToCriticMarkdown(acceptEditor.getJSON(), accepted.comments),
      ).toBe("Add new text here.\n");
      expect(
        editorStateToCriticMarkdown(rejectEditor.getJSON(), rejected.comments),
      ).toBe("Add here.\n");
    } finally {
      acceptEditor.destroy();
      rejectEditor.destroy();
    }
  });

  it("accepts and rejects deletion suggestions", () => {
    const input =
      'Remove {--old text--}{id="s1" by="user" at="2024-01-15T10:30:00.000Z"} here.\n';
    const accepted = criticMarkdownToEditorState(input);
    const rejected = criticMarkdownToEditorState(input);
    const acceptEditor = new Editor({
      extensions: createEditorExtensions(""),
      content: accepted.doc,
    });
    const rejectEditor = new Editor({
      extensions: createEditorExtensions(""),
      content: rejected.doc,
    });

    try {
      acceptEditor.commands.acceptCriticChange("s1");
      rejectEditor.commands.rejectCriticChange("s1");

      expect(
        editorStateToCriticMarkdown(acceptEditor.getJSON(), accepted.comments),
      ).toBe("Remove here.\n");
      expect(
        editorStateToCriticMarkdown(rejectEditor.getJSON(), rejected.comments),
      ).toBe("Remove old text here.\n");
    } finally {
      acceptEditor.destroy();
      rejectEditor.destroy();
    }
  });

  it.each([
    ["accepts", "acceptCriticChange", "Remove here.\n"],
    ["rejects", "rejectCriticChange", "Remove ![Logo](./l.png) here.\n"],
  ] as const)("%s a suggested image deletion", (_name, command, expected) => {
    const { doc, comments } = criticMarkdownToEditorState(
      'Remove {--![Logo](./l.png)--}{id="s1" by="user" at="2024-01-15T10:30:00.000Z"} here.\n',
    );
    const editor = new Editor({
      extensions: createEditorExtensions(""),
      content: doc,
    });

    try {
      editor.commands[command]("s1");

      expect(editorStateToCriticMarkdown(editor.getJSON(), comments)).toBe(
        expected,
      );
    } finally {
      editor.destroy();
    }
  });

  it.each([
    ["accepts", "acceptCriticChange", "Costs now"],
    ["rejects", "rejectCriticChange", 'Costs <img src="a.png"> now'],
  ] as const)("%s a suggested deletion of a badge in a details heading", (_name, command, expected) => {
    const block = (heading: string) =>
      `<details>\n<summary>${heading}</summary>\n\nBody\n\n</details>\n`;
    const { doc, comments } = criticMarkdownToEditorState(
      block(
        'Costs {--<img src="a.png">--}{id="s1" by="user" at="2024-01-15T10:30:00.000Z"} now',
      ),
    );
    const editor = new Editor({
      extensions: createEditorExtensions(""),
      content: doc,
    });

    try {
      editor.commands[command]("s1");

      expect(editorStateToCriticMarkdown(editor.getJSON(), comments)).toBe(
        block(expected),
      );
    } finally {
      editor.destroy();
    }
  });

  describe("a decision that empties a block", () => {
    const details = '{id="s1" by="user" at="2024-01-15T10:30:00.000Z"}';
    const gone = `{--Two--}${details}`;
    const added = `{++Two++}${details}`;

    /** Decides on s1 and saves, as the editor does, then reopens the file. */
    function decide(
      command: "acceptCriticChange" | "rejectCriticChange",
      source: string,
    ) {
      const original = criticMarkdownToEditorState(source);
      const editor = new Editor({
        extensions: createEditorExtensions(""),
        content: original.doc,
      });
      const save = () =>
        createSourcePreservingSerializer(source, original)(
          editor.getJSON(),
          original.comments,
        );

      try {
        editor.commands[command]("s1");
        const saved = save();
        // The editor keeps an empty paragraph to type in after a final list.
        const shown = editor.getJSON().content ?? [];
        if (shown.length > 1 && !shown.at(-1)?.content) shown.pop();
        const reopened = new Editor({
          extensions: createEditorExtensions(""),
          content: criticMarkdownToEditorState(saved).doc,
        });
        const reopenedBlocks = reopened.getJSON().content;
        reopened.destroy();
        editor.commands.undo();
        return { saved, shown, reopenedBlocks, undone: save() };
      } finally {
        editor.destroy();
      }
    }

    it.each([
      ["a list item", `- One\n- ${gone}\n- Three\n`, "- One\n- Three\n"],
      [
        "a task",
        `- [ ] One\n- [x] ${gone}\n- [ ] Three\n`,
        "- [ ] One\n- [ ] Three\n",
      ],
      ["a nested list", `- One\n  - ${gone}\n- Three\n`, "- One\n- Three\n"],
      [
        "an HTML list item",
        `<ul>\n<li>One</li>\n<li>${gone}</li>\n</ul>\n`,
        "<ul>\n<li>One</li>\n</ul>\n",
      ],
      ["a paragraph", `One\n\n${gone}\n\nThree\n`, "One\n\nThree\n"],
      ["a heading", `One\n\n## ${gone}\n\nThree\n`, "One\n\nThree\n"],
      ["a quote", `One\n\n> ${gone}\n\nThree\n`, "One\n\nThree\n"],
      [
        "a paragraph between two lists, which become one",
        `1. One\n\n${gone}\n\n2. Three\n`,
        "1. One\n2. Three\n",
      ],
      [
        "a paragraph before a list that skips ahead, which keeps its number",
        `1. One\n\n${gone}\n\n10. Ten\n11. Eleven\n`,
        "1. One\n\n10) Ten\n11) Eleven\n",
      ],
      [
        "a paragraph before a list that starts over, which still does",
        `1. One\n2. Two\n\n${gone}\n\n1. Again\n`,
        "1. One\n2. Two\n\n1) Again\n",
      ],
      [
        "a paragraph between lists already written with parentheses",
        `1) One\n\n${gone}\n\n10) Ten\n`,
        "1. One\n\n10) Ten\n",
      ],
      [
        "a paragraph before the last of three separate lists",
        `1. One\n\n5) Five\n\n${gone}\n\n10. Ten\n`,
        "1. One\n\n5) Five\n\n10. Ten\n",
      ],
      [
        "a paragraph between numbered lists inside an item",
        `- Top\n\n  1. One\n\n  ${gone}\n\n  10. Ten\n`,
        "- Top\n\n  1. One\n\n  10) Ten\n",
      ],
      [
        "an item's first paragraph but not the rest of it",
        `- One\n- ${gone}\n\n  More\n`,
        "- One\n- More\n",
      ],
      [
        "the words of a table cell but not the cell",
        `| A | B |\n| --- | --- |\n| ${gone} | Three |\n`,
        "| A | B |\n| --- | --- |\n|     | Three |\n",
      ],
      [
        "the text of a details block but not the block",
        `<details>\n<summary>One</summary>\n\n${gone}\n\n</details>\n\nThree\n`,
        "<details>\n<summary>One</summary>\n\n</details>\n\nThree\n",
      ],
      [
        "the words beside an authored space but not the space",
        `One\n\n&nbsp;${gone}\n\nThree\n`,
        "One\n\n&nbsp;\n\nThree\n",
      ],
      [
        "the words beside a suggested space but not that suggestion",
        `One\n\n${gone}{++&nbsp;++}${details.replace("s1", "s2")}\n\nThree\n`,
        `One\n\n{++&nbsp;++}${details.replace("s1", "s2")}\n\nThree\n`,
      ],
      ["the only item in the document", `- ${gone}\n`, "\n"],
      ["the only paragraph in the document", `${gone}\n`, "\n"],
    ])("removes %s when a deletion is accepted", (_name, source, expected) => {
      const result = decide("acceptCriticChange", source);

      expect(result.saved).toBe(expected);
      expect(result.shown).toEqual(result.reopenedBlocks);
      expect(result.undone).toBe(source);
    });

    it.each([
      ["a list item", `- One\n- ${added}\n- Three\n`, "- One\n- Three\n"],
      ["a paragraph", `One\n\n${added}\n\nThree\n`, "One\n\nThree\n"],
    ])("removes %s when its insertion is rejected", (_name, source, expected) => {
      const result = decide("rejectCriticChange", source);

      expect(result.saved).toBe(expected);
      expect(result.shown).toEqual(result.reopenedBlocks);
      expect(result.undone).toBe(source);
    });
  });

  it("keeps a word joiner the author typed when its suggestion is accepted", () => {
    const { doc } = criticMarkdownToEditorState(
      'One\n\n{++\u2060Keep 10\u2060km whole++}{id="s1" by="user" at="2024-01-15T10:30:00.000Z"}\n',
    );
    const editor = new Editor({
      extensions: createEditorExtensions(""),
      content: doc,
    });

    editor.commands.acceptCriticChange("s1");

    // The one that starts the paragraph is how the editor marked a new one.
    expect(editor.getText()).toBe("One\n\nKeep 10\u2060km whole");
    editor.destroy();
  });

  it("accepts and rejects substitution suggestions", () => {
    const input =
      'Use {~~old~>new~~}{id="s1" by="user" at="2024-01-15T10:30:00.000Z"} here.\n';
    const accepted = criticMarkdownToEditorState(input);
    const rejected = criticMarkdownToEditorState(input);
    const acceptEditor = new Editor({
      extensions: createEditorExtensions(""),
      content: accepted.doc,
    });
    const rejectEditor = new Editor({
      extensions: createEditorExtensions(""),
      content: rejected.doc,
    });

    try {
      acceptEditor.commands.acceptCriticChange("s1");
      rejectEditor.commands.rejectCriticChange("s1");

      expect(
        editorStateToCriticMarkdown(acceptEditor.getJSON(), accepted.comments),
      ).toBe("Use new here.\n");
      expect(
        editorStateToCriticMarkdown(rejectEditor.getJSON(), rejected.comments),
      ).toBe("Use old here.\n");
    } finally {
      acceptEditor.destroy();
      rejectEditor.destroy();
    }
  });

  it("creates critic change attrs with document-local metadata", () => {
    expect(
      createCriticChange("addition", undefined, {
        usedIds: ["s1"],
      }),
    ).toMatchObject({
      kind: "addition",
      changeId: "s2",
      authorType: "user",
      authorId: "user",
    });
  });

  it("collects descendants in nested reply order", () => {
    const comments = new Map([
      [
        "c1",
        {
          id: "c1",
          content: "Root",
          createdAt: "2024-01-15T10:30:00.000Z",
        },
      ],
      [
        "c2",
        {
          id: "c2",
          content: "Reply",
          createdAt: "2024-01-15T10:31:00.000Z",
          parentCommentId: "c1",
        },
      ],
      [
        "c3",
        {
          id: "c3",
          content: "Nested reply",
          createdAt: "2024-01-15T10:32:00.000Z",
          parentCommentId: "c2",
        },
      ],
      [
        "c4",
        {
          id: "c4",
          content: "Sibling reply",
          createdAt: "2024-01-15T10:33:00.000Z",
          parentCommentId: "c1",
        },
      ],
    ]);

    expect(getCommentDescendantIds("c1", comments)).toEqual(["c2", "c3", "c4"]);
  });
});

function richTextRoundTrip(markdown: string): string {
  const { doc, comments, frontmatter } = criticMarkdownToEditorState(markdown);
  return editorStateToCriticMarkdown(doc, comments, { frontmatter });
}

describe("Markdown rich-text round-trip regressions", () => {
  it("preserves GFM strikethrough markup", () => {
    const input = "Keep ~~removed~~ and **bold** text.\n";

    expect(richTextRoundTrip(input)).toBe(input);
  });

  it("preserves inline link titles", () => {
    const input = '[Roughdraft](./README.md "Local title")\n';

    expect(richTextRoundTrip(input)).toBe(input);
  });

  it.each([
    ["a comment", "{==![Logo](./l.png)==}{>>Which one?<<}"],
    ["a suggested deletion", "{--![Logo](./l.png)--}"],
  ])("preserves %s on an image", (_name, markup) => {
    const input = `See ${markup}{id="x1" by="user" at="2026-01-01T10:00:00.000Z"} here.\n`;

    expect(richTextRoundTrip(input)).toBe(input);
  });

  it.each([
    ["badges", "[![a](./a.svg)](https://a.b)", "[![b](./b.svg)](https://c.d)"],
    ["linked code", "[`a`](https://a.b)", "[`b`](https://c.d)"],
    ["bold words", "**a**", "**b**"],
  ])("keeps %s on neighboring lines apart", (_name, first, second) => {
    expect(richTextRoundTrip(`${first}\n${second}\n`)).toBe(
      `${first} ${second}\n`,
    );
  });

  it("preserves image titles", () => {
    const input = '![Alt text](./image.png "Image title")\n';

    expect(richTextRoundTrip(input)).toBe(input);
  });

  it("preserves mailto autolinks as mailto URLs", () => {
    const input = "Visit <https://example.com/a?b=c> or <me@example.com>.\n";

    expect(richTextRoundTrip(input)).toBe(input);
  });

  it("preserves source-only HTML comments", () => {
    const input = [
      "Before",
      "",
      "<!-- keep this source note -->",
      "",
      "After",
      "",
    ].join("\n");

    expect(richTextRoundTrip(input)).toBe(input);
  });

  const textOf = (node: JSONContent): string =>
    (node.text ?? "") + (node.content ?? []).map(textOf).join("");

  it.each([
    [
      "a heading",
      "<details>\n<summary>More</summary>\n\n**x**\n\n</details>\n",
    ],
    [
      "attributes",
      '<details open class="a">\n<summary id="b">More</summary>\n\n**x**\n\n</details>\n',
    ],
    [
      "its tags on one line",
      "<details><summary>More</summary>\n\n**x**\n\n</details>\n",
    ],
    [
      "tags around the heading",
      "<details>\n<summary><h3>More</h3></summary>\n\n**x**\n\n</details>\n",
    ],
    [
      "a Markdown heading",
      "<details>\n<summary>### More</summary>\n\n**x**\n\n</details>\n",
    ],
    [
      "tags in the heading",
      '<details>\n<summary><b>M</b><code>o</code><a href="x"><i>r</i></a>e</summary>\n\n**x**\n\n</details>\n',
    ],
    [
      "Markdown in the heading",
      "<details>\n<summary>**M**`or`e</summary>\n\n**x**\n\n</details>\n",
    ],
    [
      "a section heading first",
      "<details>\n<summary>More</summary>\n\n## x\n</details>\n",
    ],
  ])("reads and preserves a details block with %s", (_name, input) => {
    const { doc } = criticMarkdownToEditorState(input);
    const [details] = doc.content ?? [];

    expect(details?.type).toBe("details");
    expect(details?.content?.map(textOf)).toEqual(["More", "x"]);
    expect(richTextRoundTrip(input)).toBe(input);
  });

  it("reads a details block inside a list item and another details block", () => {
    const input = [
      "- Item",
      "",
      "  <details>",
      "  <summary>Outer</summary>",
      "",
      "  <details>",
      "  <summary>Inner</summary>",
      "",
      "  Deep.",
      "",
      "  </details>",
      "",
      "  Last.",
      "",
      "  </details>",
      "",
    ].join("\n");
    const { doc } = criticMarkdownToEditorState(input);
    const details = doc.content?.[0]?.content?.[0]?.content?.[1];

    expect(details?.content?.map((node) => node.type)).toEqual([
      "detailsSummary",
      "details",
      "paragraph",
    ]);
    expect(richTextRoundTrip(input)).toBe(input);
  });

  it.each([
    ["without a heading", "<details>\n\nx\n\n</details>\n"],
    ["without a body", "<details>\n<summary>More</summary>\n\n</details>\n"],
    ["without anything", "<details>\n\n</details>\n"],
  ])("preserves a details block %s", (_name, input) => {
    const { doc } = criticMarkdownToEditorState(input);

    expect(doc.content?.[0]?.type).toBe("details");
    expect(richTextRoundTrip(input)).toBe(input);
  });

  it.each([
    ["an image", '<img src="a.png" alt="A"> More', ["image", "text"]],
    [
      "a linked badge",
      "[![CI](https://a.test/b.svg)](https://a.test) More",
      ["image", "text"],
    ],
    [
      "tags the editor doesn't have",
      "Press <kbd>K</kbd>",
      ["text", "rawInlineHtml", "text", "rawInlineHtml"],
    ],
    ["an HTML comment", "More <!-- todo -->", ["text", "rawInlineHtml"]],
    ["several blocks", "<h3>More</h3>\n\nAnd *more*", ["rawInlineHtml"]],
  ])("keeps a details block readable when its heading has %s", (_name, heading, headingNodes) => {
    const comment = (text: string, id: string) =>
      `{==${text}==}{>>Why?<<}{id="${id}" by="user" at="2026-04-23T18:00:00.000Z"}`;
    const input = `<details>\n<summary>${heading}</summary>\n\nLunch is ${comment("forty", "c1")}.\n\n</details>\n`;
    const { doc, comments } = criticMarkdownToEditorState(input);
    const [summary, body] = doc.content?.[0]?.content ?? [];

    expect(summary?.content?.map((node) => node.type)).toEqual(headingNodes);
    expect(textOf(body ?? {})).toBe("Lunch is forty.");
    expect([...comments.keys()]).toEqual(["c1"]);
    expect(richTextRoundTrip(input)).toBe(input);
  });

  it.each([
    "1. ",
    "- ",
    "> - ",
  ])("reads past a closing tag in code that starts a %slist item", (marker) => {
    const indent = marker.replace(/[^>]/g, " ");
    const input = `<details>\n<summary>Steps</summary>\n\n${marker}\`\`\`html\n${indent}</details>\n${indent}\`\`\`\n\nLast.\n\n</details>\n`;
    const { doc } = criticMarkdownToEditorState(input);

    expect(doc.content?.map((node) => node.type)).toEqual(["details"]);
    expect(textOf(doc.content?.[0]?.content?.at(-1) ?? {})).toBe("Last.");
    expect(richTextRoundTrip(input)).toBe(input);
  });

  it("reads past closing tags in indented code to the end of a details block", () => {
    const input = [
      "<details>",
      "<summary>More</summary>",
      "",
      "- Item",
      "",
      "    <details>",
      "    <summary>In the list</summary>",
      "",
      "    Nested.",
      "",
      "    </details>",
      "",
      "Write:",
      "",
      "    <details>",
      "    </details>",
      "",
      "    </details>",
      "",
      'Then {==stop==}{>>Why?<<}{id="c1" by="user" at="2026-04-23T18:00:00.000Z"}.',
      "",
      "</details>",
      "",
      "After.",
      "",
    ].join("\n");
    const { doc, comments } = criticMarkdownToEditorState(input);
    const [details, after] = doc.content ?? [];

    expect(details?.content?.map((node) => node.type)).toEqual([
      "detailsSummary",
      "bulletList",
      "paragraph",
      "codeBlock",
      "paragraph",
    ]);
    expect(details?.content?.[1]?.content?.[0]?.content?.[1]?.type).toBe(
      "details",
    );
    expect(textOf(after ?? {})).toBe("After.");
    expect([...comments.keys()]).toEqual(["c1"]);
  });

  it("keeps the text of a details block that is never closed", () => {
    const { doc } = criticMarkdownToEditorState(
      "Before.\n\n<details>\n<summary>More</summary>\n\nBody.\n",
    );

    expect(textOf(doc)).toContain("Before.");
    expect(textOf(doc)).toContain("More");
    expect(textOf(doc)).toContain("Body.");
  });

  it.each([
    ["bullets", "- One\n- Two\n"],
    ["nested tasks", "- [x] Done\n- [ ] Open\n  - [ ] Nested\n"],
    [
      "bullets under numbered items",
      "9. Nine\n   - A\n   - B\n10. Ten\n    - C\n",
    ],
    ["a second paragraph", "- One\n\n  More on one.\n- Two\n"],
    [
      "code in an item",
      "1. Run\n\n   ```sh\n   a\n\n     b\n   ```\n2. Done\n",
    ],
  ])("preserves lists with %s", (_name, input) => {
    expect(richTextRoundTrip(input)).toBe(input);
  });

  const cellTexts = (markdown: string, row: number) =>
    criticMarkdownToEditorState(markdown).doc.content?.[0]?.content?.[
      row
    ]?.content?.map(
      (cell) =>
        cell.content?.[0]?.content?.map((node) => node.text).join("") ?? "",
    );

  // What a cell holds, and how it is written when its row is saved.
  it.each([
    ["an escaped pipe", String.raw`a \| b`, "a | b"],
    ["several pipes in a row", String.raw`a \|\| b`, "a || b"],
    ["an escaped pipe in code", "`a \\| b`", "a | b"],
    ["a backslash before a pipe", "`a\\\\|b`", "a\\|b"],
    ["an unescaped pipe in code", "`a | b`", "a | b", "`a \\| b`"],
  ])("shows a table cell with %s", (_name, cell, text, saved = cell) => {
    const row = (value: string) =>
      `| One | Two |\n| --- | --- |\n| ${value} | end |\n`;
    expect(cellTexts(row(cell), 1)).toEqual([text, "end"]);
    expect(richTextRoundTrip(row(cell))).toBe(row(saved));
  });

  it.each([
    ["code", "`x | y`", "x | y"],
    ["code after a backslash", "C:\\\\`x` or `y`", "C:\\x or y"],
    [
      "a comment",
      '{==Day==}{>>Fri | Mon?<<}{id="c1" by="user" at="2026-04-23T18:00:00.000Z"}',
      "Day",
    ],
  ])("keeps %s in its own column when the row is short", (_name, cell, text) => {
    const table = `| One | Two | Three |\n| --- | --- | --- |\n| Launch | ${cell} |\n`;

    expect(cellTexts(table, 1)).toEqual(["Launch", text, ""]);
  });

  it("keeps a header whose cells only fit when split inside backticks", () => {
    const table = "| `a | b` |\n| --- | --- |\n| c | d |\n";

    expect(cellTexts(table, 0)).toEqual(["`a", "b`"]);
  });

  it("keeps the cell after a path that ends in a backslash", () => {
    const table = String.raw`| Path | Day |
| --- | --- |
| C:\ | Friday |
`;

    expect(cellTexts(table, 1)).toEqual(["C:\\", "Friday"]);
    expect(richTextRoundTrip(table)).toBe(table);
  });

  it("keeps text past a table's last column", () => {
    const input = "| One | Two |\n| --- | --- |\n| a | b | c |\n";

    expect(richTextRoundTrip(input)).toBe(
      input.replace("a | b | c", "a   | b \\| c"),
    );
  });

  it.each([
    ["an escaped pipe", String.raw`Friday \| Monday?`],
    ["an unescaped pipe", "Friday | Monday?"],
  ])("reads a comment with %s in a table cell", (_name, written) => {
    const { comments } = criticMarkdownToEditorState(
      `| One | Two |\n| --- | --- |\n| {==Day==}{>>${written}<<}{id="c1" by="user" at="2026-04-23T18:00:00.000Z"} | end |\n`,
    );

    expect(comments.get("c1")?.content).toBe("Friday | Monday?");
  });

  it("leaves HTML and tables inside a code fence alone", () => {
    const input =
      "```md\n<!-- note -->\n| a | b |\n| --- | --- |\n| c \\| d | e |\n```\n";

    expect(richTextRoundTrip(input)).toBe(input);
  });
});
