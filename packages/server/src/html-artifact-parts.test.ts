import { describe, expect, it } from "vitest";
import { artifactSourceParts } from "./html-artifact-parts";

describe("HTML parts between review rounds", () => {
  const page = (item: string, extra = "") => `
    <section id="rollout">
      <h2>Rollout</h2>
      <p>Three steps.</p>
      <ol><li id="step-1">Ship behind a flag</li><li id="step-2">${item}</li>${extra}</ol>
    </section>
    <svg><defs><marker id="arrow"></marker></defs></svg>`;

  it("lists parts in document order with their nearest enclosing part", () => {
    expect(
      artifactSourceParts(page("Turn it on")).map(({ id, tag, parent }) => ({
        id,
        tag,
        parent,
      })),
    ).toEqual([
      { id: "rollout", tag: "section", parent: "" },
      { id: "step-1", tag: "li", parent: "rollout" },
      { id: "step-2", tag: "li", parent: "rollout" },
    ]);
  });

  it("leaves out ids that are duplicated", () => {
    const parts = artifactSourceParts(
      '<p id="a">One</p><p id="a">Two</p><p id="b">Three</p>',
    );
    expect(parts.map(({ id }) => id)).toEqual(["b"]);
  });

  it("attributes an edit or addition to the named item that owns it", () => {
    const before = artifactSourceParts(page("Turn it on"));
    const after = artifactSourceParts(
      page("Turn it on for 10% first", '<li id="step-3">Remove the flag</li>'),
    );
    expect(after.map(({ id }) => id)).toEqual([
      "rollout",
      "step-1",
      "step-2",
      "step-3",
    ]);
    expect(after[0].hash).toBe(before[0].hash);
    expect(after[1].hash).toBe(before[1].hash);
    expect(after[2].hash).not.toBe(before[2].hash);
  });

  it("keeps the side of a named inline part that a space belongs to", () => {
    const hash = (text: string) =>
      artifactSourceParts(`<p id="instruction">${text}</p>`)[0].hash;
    const word = '<strong id="action">Approve</strong>';
    expect(hash(`Click ${word}.`)).not.toBe(hash(`Click${word} .`));
    expect(hash(`Click ${word}.`)).toBe(
      hash('Click <strong id="action">Save</strong>.'),
    );
  });

  const indented = "if retry:\n    reload()\n    save_snapshot()";
  const unindented = "if retry:\n    reload()\nsave_snapshot()";
  it.each([
    { id: "unchanged", before: "<p>A plan.</p>", changed: false },
    {
      id: "unchanged-responsive-command",
      css: "p { white-space: pre-wrap } @media (max-width: 600px) { p { white-space: normal } }",
      before: "<p>Run the following command:\n    npm test</p>",
      changed: false,
    },
    {
      id: "reformat",
      before: '<h2>Plan</h2><p class="lede" data-kind="x">Keep it short.</p>',
      after:
        '\n  <h2>Plan</h2>\n  <p data-kind="x" class="lede">Keep   it\n short.</p>\n',
      changed: false,
    },
    {
      id: "pre",
      before: `<pre><code>${indented}</code></pre>`,
      after: `<pre><code>${unindented}</code></pre>`,
      changed: true,
    },
    {
      id: "textarea",
      before: `<textarea>${indented}</textarea>`,
      after: `<textarea>${unindented}</textarea>`,
      changed: true,
    },
    {
      id: "inline-space",
      before: "<p>Click <strong>Approve</strong> .</p>",
      after: "<p>Click <strong>Approve</strong>.</p>",
      changed: true,
    },
    {
      id: "between-inline-elements",
      before: "<p><b>Save</b> <i>now</i></p>",
      after: "<p><b>Save</b><i>now</i></p>",
      changed: true,
    },
    {
      id: "between-blocks-styled-inline",
      before:
        '<div style="display:inline">Save</div> <div style="display:inline">now</div>',
      after:
        '<div style="display:inline">Save</div><div style="display:inline">now</div>',
      changed: true,
    },
    {
      id: "word",
      before: "<p>Click Cancel.</p>",
      after: "<p>Click Approve.</p>",
      changed: true,
    },
    {
      id: "inline-pre",
      before: `<div style="white-space: pre">${indented}</div>`,
      after: `<div style="white-space: pre">${unindented}</div>`,
      changed: true,
    },
    {
      id: "nonbreaking-space",
      before: "<p>Delete&nbsp;all</p>",
      after: "<p>Delete all</p>",
      changed: true,
    },
    {
      id: "class-pre-wrap",
      css: ".command { white-space: pre-wrap }",
      before: `<p class="command">${indented}</p>`,
      after: `<p class="command">${unindented}</p>`,
      changed: true,
    },
    {
      id: "media-pre-wrap",
      css: "@media (max-width: 600px) { .responsive-command { white-space: pre-wrap } }",
      before: `<p class="responsive-command">${indented}</p>`,
      after: `<p class="responsive-command">${unindented}</p>`,
      changed: true,
    },
  ])("$id edit gives changed=$changed", ({ before, after, changed, css }) => {
    const hashOf = (body: string) => {
      const parts = artifactSourceParts(
        `<!doctype html>${css ? `<style>${css}</style>` : ""}<section id="summary">${body}</section>`,
      );
      expect(parts.map(({ id }) => id)).toEqual(["summary"]);
      return parts[0].hash;
    };
    expect(hashOf(before) !== hashOf(after ?? before)).toBe(changed);
  });
});
