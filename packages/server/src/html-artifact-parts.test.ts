import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { artifactSourceSnapshot } from "./html-artifact-parts";

const artifactSourceParts = (html: string) =>
  artifactSourceSnapshot(html).parts;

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

  it("counts whitespace at a named part's own edges", () => {
    const hashOf = (text: string) =>
      artifactSourceParts(
        `<p id="step">Click<strong id="action">${text}</strong></p>`,
      )[1].hash;
    // "ClickApprove" and "Click Approve" read differently.
    expect(hashOf(" Approve")).not.toBe(hashOf("Approve"));
  });

  const save = '<span id="save">Save</span>';
  const the = '<span id="the">the</span>';
  const file = '<span id="file">file</span>';
  it.each([
    {
      edit: "moving a space across a named word",
      before: `${save}${the} ${file}`,
      after: `${save} ${the}${file}`,
    },
    {
      edit: "moving a named word from bold to italic",
      before: `<strong>${save}${the}</strong><em>${file}</em>`,
      after: `<strong>${save}</strong><em>${the}${file}</em>`,
    },
  ])("attributes $edit to the parent line alone", ({ before, after }) => {
    const line = (contents: string) =>
      artifactSourceSnapshot(`<p id="line">${contents}</p>`);
    const original = line(before);
    const revised = line(after);
    expect(revised.outsidePartsHash).toBe(original.outsidePartsHash);
    expect(revised.parts.map((part) => part.id)).toEqual([
      "line",
      "save",
      "the",
      "file",
    ]);
    expect(revised.parts.slice(1)).toEqual(original.parts.slice(1));
    expect(revised.parts[0].hash).not.toBe(original.parts[0].hash);
  });

  // What the round summary promises the reviewer: any edit that changes what
  // a reader can see is a change, whatever the page's layout or the viewer's
  // screen. A file that was only re-indented should read as unchanged, but
  // where the source cannot prove whitespace is invisible, it counts.
  const indented = "if retry:\n    reload()\n    save_snapshot()";
  const unindented = "if retry:\n    reload()\nsave_snapshot()";
  const style = (css: string) => `<style>${css}</style>`;
  it.each([
    { id: "none", before: "<p>A plan.</p>", changed: false },
    {
      // QA on 98bbc43: byte-identical file read as changed on another screen.
      id: "none, pre-wrap only above a breakpoint",
      head: style(
        "p { white-space: pre-wrap } @media (max-width: 600px) { p { white-space: normal } }",
      ),
      before: "<p>Run the following command:\n    npm test</p>",
      changed: false,
    },
    {
      id: "reformat only",
      before:
        ' <h2>Plan</h2> <p class="lede" data-kind="x">Keep it short.</p> ',
      after:
        '\n  <h2>Plan</h2>\n  <p data-kind="x" class="lede">Keep   it\n short.</p>\n',
      changed: false,
    },
    {
      // Real agent plans carry a stylesheet; one that never preserves
      // whitespace should not make re-indenting look like an edit.
      id: "reformat only, stylesheet that never preserves whitespace",
      head: style("th { white-space: nowrap } p { color: #333 }"),
      before: " <h2>Plan</h2> <p>Keep it short.</p> ",
      after: "\n    <h2>Plan</h2>\n    <p>Keep it\n      short.</p>\n",
      changed: false,
    },
    {
      id: "reformat only, a source comment removed",
      before: "<p>Keep <!-- tighten --> it short.</p>",
      after: "<p>Keep it short.</p>",
      changed: false,
    },
    {
      id: "reformat only, named list items re-indented",
      before: '<ol>\n  <li id="a">One</li>\n  <li id="b">Two</li>\n</ol>',
      after: '<ol>\n<li id="a">One</li>\n<li id="b">Two</li>\n</ol>',
      changed: false,
    },
    {
      // Accepted cost: whitespace appearing where there was none might be
      // visible, so a minified or un-minified file reads as changed.
      id: "whitespace added between tags",
      before: "<h2>Plan</h2><p>Keep it short.</p>",
      after: "<h2>Plan</h2>\n<p>Keep it short.</p>",
      changed: true,
    },
    {
      // The script may bring the CSS that makes the line break show.
      id: "line break, CSS from an external script",
      head: '<script src="https://cdn.example.com/tailwind.js"></script>',
      before: '<p class="whitespace-pre-wrap">if (a) b()</p>',
      after: '<p class="whitespace-pre-wrap">if (a)\n  b()</p>',
      changed: true,
    },
    {
      id: "reformat only, external stylesheet",
      head: '<link rel="stylesheet" href="plan.css">',
      before: "<p>Keep it short.</p>",
      after: "<p>Keep it\n  short.</p>",
      changed: true,
    },
    {
      // QA on 65fb21e.
      id: "indentation in pre",
      before: `<pre><code>${indented}</code></pre>`,
      after: `<pre><code>${unindented}</code></pre>`,
      changed: true,
    },
    {
      id: "indentation in textarea",
      before: `<textarea>${indented}</textarea>`,
      after: `<textarea>${unindented}</textarea>`,
      changed: true,
    },
    {
      // QA on 98bbc43.
      id: "space beside an inline tag",
      before: "<p>Click <strong>Approve</strong> .</p>",
      after: "<p>Click <strong>Approve</strong>.</p>",
      changed: true,
    },
    {
      id: "space between inline tags",
      before: "<p><b>Save</b> <i>now</i></p>",
      after: "<p><b>Save</b><i>now</i></p>",
      changed: true,
    },
    {
      // QA on cd078bb: a hidden div makes no box, so Chrome joins the words.
      id: "space beside a hidden div",
      before:
        '<div class="probe"><strong>Save</strong> <div hidden></div><em>now</em></div>',
      after:
        '<div class="probe"><strong>Save</strong><div hidden></div><em>now</em></div>',
      changed: true,
    },
    {
      id: "space beside a display: contents div",
      head: style(".inline { display: contents }"),
      before:
        '<div><div class="inline">Save</div> <div class="inline">now</div></div>',
      after:
        '<div><div class="inline">Save</div><div class="inline">now</div></div>',
      changed: true,
    },
    {
      id: "space beside a named hidden div",
      before:
        '<div><strong>Save</strong> <div id="gap" hidden></div><em>now</em></div>',
      after:
        '<div><strong>Save</strong><div id="gap" hidden></div><em>now</em></div>',
      changed: true,
    },
    {
      id: "space between divs styled inline",
      before:
        '<div style="display:inline">Save</div> <div style="display:inline">now</div>',
      after:
        '<div style="display:inline">Save</div><div style="display:inline">now</div>',
      changed: true,
    },
    {
      id: "word change",
      before: "<p>Click Cancel.</p>",
      after: "<p>Click Approve.</p>",
      changed: true,
    },
    {
      id: "nonbreaking space",
      before: "<p>Delete&nbsp;all</p>",
      after: "<p>Delete all</p>",
      changed: true,
    },
    {
      id: "indentation under an inline white-space: pre",
      before: `<div style="white-space: pre">${indented}</div>`,
      after: `<div style="white-space: pre">${unindented}</div>`,
      changed: true,
    },
    {
      id: "indentation under pre-wrap by class",
      head: style(".command { white-space: pre-wrap }"),
      before: `<p class="command">${indented}</p>`,
      after: `<p class="command">${unindented}</p>`,
      changed: true,
    },
    {
      id: "indentation under pre-wrap in a media query",
      head: style(
        "@media (max-width: 600px) { .responsive-command { white-space: pre-wrap } }",
      ),
      before: `<p class="responsive-command">${indented}</p>`,
      after: `<p class="responsive-command">${unindented}</p>`,
      changed: true,
    },
    {
      // QA on edd1595: the value arrives through a custom property.
      id: "indentation under white-space: var()",
      head: style(
        ":root { --mode: pre-wrap } .command { white-space: var(--mode); font-family: monospace }",
      ),
      before: `<div class="probe"><p class="command">${indented}</p></div>`,
      after: `<div class="probe"><p class="command">${unindented}</p></div>`,
      changed: true,
    },
    {
      id: "indentation under white-space: inherit",
      head: style(".command { white-space: inherit }"),
      before: `<div style="white-space: pre-wrap"><p class="command">${indented}</p></div>`,
      after: `<div style="white-space: pre-wrap"><p class="command">${unindented}</p></div>`,
      changed: true,
    },
    {
      id: "indentation under a value Roughdraft doesn't know",
      head: style(".command { white-space: keep-all-of-it }"),
      before: `<p class="command">${indented}</p>`,
      after: `<p class="command">${unindented}</p>`,
      changed: true,
    },
    {
      id: "indentation under white-space-collapse: preserve",
      head: style(".command { white-space-collapse: preserve }"),
      before: `<p class="command">${indented}</p>`,
      after: `<p class="command">${unindented}</p>`,
      changed: true,
    },
    {
      id: "indentation a script preserves",
      before: `<p class="command">${indented}</p><script>document.body.style.whiteSpace = "pre-wrap";</script>`,
      after: `<p class="command">${unindented}</p><script>document.body.style.whiteSpace = "pre-wrap";</script>`,
      changed: true,
    },
    {
      id: "indentation an event handler preserves",
      before: `<p class="command" onclick="this.style.whiteSpace='pre'">${indented}</p>`,
      after: `<p class="command" onclick="this.style.whiteSpace='pre'">${unindented}</p>`,
      changed: true,
    },
    {
      id: "indentation under a stylesheet kept in a template",
      head: '<template id="theme"><style>.command { white-space: pre }</style></template><script>document.head.append(theme.content.cloneNode(true))</script>',
      before: `<p class="command">${indented}</p>`,
      after: `<p class="command">${unindented}</p>`,
      changed: true,
    },
    {
      id: "indentation under an upper-case declaration",
      head: style(".command { WHITE-SPACE: PRE }"),
      before: `<p class="command">${indented}</p>`,
      after: `<p class="command">${unindented}</p>`,
      changed: true,
    },
    {
      id: "spacing in SVG text under xml:space",
      before: '<svg><text xml:space="preserve">a  b</text></svg>',
      after: '<svg><text xml:space="preserve">a b</text></svg>',
      changed: true,
    },
    {
      id: "reformat only, white-space: normal !important inline",
      before: '<p style="white-space: normal !important">Keep it short.</p>',
      after: '<p style="white-space: normal !important">Keep  it\n  short.</p>',
      changed: false,
    },
    {
      id: "reformat only, prose about whitespace",
      before: "<p>Collapse whitespace between tags.</p>",
      after: "<p>Collapse whitespace\n  between tags.</p>",
      changed: false,
    },
  ])("$id: changed=$changed", ({ before, after, changed, head }) => {
    const hashOf = (body: string) => {
      const parts = artifactSourceParts(
        `<!doctype html>${head ?? ""}<section id="summary">${body}</section>`,
      );
      expect(parts[0].id).toBe("summary");
      return parts[0].hash;
    };
    expect(hashOf(before) !== hashOf(after ?? before)).toBe(changed);
  });
});

describe("page changes outside named parts", () => {
  const plan = readFileSync(
    new URL(
      "../../app/e2e/fixtures/head-stylesheet-edit.html",
      import.meta.url,
    ),
    "utf8",
  );
  const options =
    '<section id="a" class="option-a">A</section><section id="b" class="option-b">B</section>';
  const badge = '<style>.option-b::before { content: "Recommended" }</style>';
  const visibility = "<style>#a { display: block }</style>";
  it.each([
    [
      "QA command stylesheet",
      plan,
      plan.replace(
        ".command { white-space: pre-wrap",
        ".command { white-space: normal",
      ),
      true,
      [],
    ],
    [
      "recommended option",
      badge + options,
      badge.replace(".option-b", ".option-a") + options,
      true,
      [],
    ],
    [
      "section visibility",
      visibility + options,
      visibility.replace("block", "none") + options,
      true,
      [],
    ],
    ["identical reopen", plan, plan, false, []],
    [
      "only a part's own text",
      plan,
      plan.replace("Expected output", "Result"),
      false,
      ["expected"],
    ],
    [
      "part and page together",
      plan,
      plan
        .replace("<main>", "<main hidden>")
        .replace("Expected output", "Result"),
      true,
      ["expected"],
    ],
    [
      "body attributes",
      `<body dir="ltr">${options}`,
      `<body dir="rtl">${options}`,
      true,
      [],
    ],
    [
      "document script",
      `<script>show(1)</script>${options}`,
      `<script>show(2)</script>${options}`,
      true,
      [],
    ],
    ["outside whitespace", `${options}  `, `${options} `, true, []],
    ["unnamed file", "<p>One</p>", "<p>Two</p>", true, []],
    [
      "text moved across a part",
      `First${options}`,
      `${options}First`,
      true,
      [],
    ],
    [
      "prose parsed outside its table",
      '<table id="data">Yes<tr><td>1</td></tr></table>',
      '<table id="data">No<tr><td>1</td></tr></table>',
      true,
      [],
    ],
  ] as const)("%s", (_name, before, after, pageChanged, changedParts) => {
    const previous = artifactSourceSnapshot(before);
    const current = artifactSourceSnapshot(after);
    expect(current.outsidePartsHash !== previous.outsidePartsHash).toBe(
      pageChanged,
    );
    expect(
      current.parts
        .filter((part, i) => part.hash !== previous.parts[i].hash)
        .map((part) => part.id),
    ).toEqual(changedParts);
  });
});
