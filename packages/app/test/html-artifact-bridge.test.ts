import fs from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it } from "vitest";

// The bridge ships from the server package and runs inside artifact frames.
// Its selector and re-anchoring rules decide whether a comment survives an
// agent's rewrite, so they are exercised here against a real DOM.
const bridgeSource = fs.readFileSync(
  path.resolve(
    import.meta.dirname,
    "../../server/bridge/html-artifact-bridge.js",
  ),
  "utf8",
);

interface Anchor {
  id?: string;
  selector: string;
  tag: string;
  text: string;
  html?: string;
  parentText?: string;
  ancestorContext?: { depth: number; tag: string; text: string } | null;
}

interface Part {
  id: string;
  tag: string;
  label: string;
  hash: string;
  parent: string;
}

interface Quote {
  exact: string;
  prefix: string;
  suffix: string;
  start: number;
  truncated?: boolean;
}

interface QuoteAnchor extends Anchor {
  quote?: Quote;
}

interface Bridge {
  buildSelector(element: Element): string;
  describeElement(element: Element): Anchor;
  describeParts(): Part[];
  describeSelection(range: Range): QuoteAnchor | null;
  locateAnchor(anchor: Anchor): { element: Element; widened: boolean } | null;
  locateQuoteAnchor(anchor: QuoteAnchor): {
    element: Element;
    widened: boolean;
    range?: Range;
    quoteLost?: boolean;
  } | null;
  resolveAnchor(anchor: Anchor): Element | null;
}

function loadPage(html: string): Bridge {
  document.body.innerHTML = html;
  const existing = (
    window as unknown as { __roughdraftArtifactBridge?: Bridge }
  ).__roughdraftArtifactBridge;
  if (existing) return existing;
  new Function(bridgeSource)();
  return (window as unknown as { __roughdraftArtifactBridge: Bridge })
    .__roughdraftArtifactBridge;
}

function query(selector: string): Element {
  const element = document.querySelector(selector);
  if (!element) throw new Error(`missing ${selector}`);
  return element;
}

function details(label = "Details") {
  return `<button type="button">${label}</button>`;
}

function photo(color: string) {
  return `<img src="data:image/svg+xml,${color}${"x".repeat(1_100)}">`;
}

const anchorCases = [
  {
    name: "v1 truncated photo markup",
    version: "v1",
    target: photo("gold"),
    peer: photo("blue"),
    edited: photo("red"),
    reorder: "detached",
  },
  {
    name: "v1 truncated photo markup with card IDs",
    version: "v1",
    target: photo("gold"),
    peer: photo("blue"),
    edited: photo("red"),
    ids: true,
    reorder: "last",
  },
  {
    name: "v1 unique button label",
    version: "v1",
    peer: details("Export"),
    reorder: "detached",
  },
  {
    name: "v1 shared button evidence without parent context",
    version: "v1",
    // The saved anchor has no evidence that distinguishes a swap of these cards.
  },
  {
    name: "v1 shared button evidence with card IDs",
    version: "v1",
    ids: true,
    reorder: "last",
  },
  {
    name: "previous capture with explicitly null ancestor context",
    version: "null context",
    identical: true,
  },
  {
    name: "current unique button label",
    version: "current",
    peer: details("Export"),
    peerAfterDeletion: details(),
    reorder: "last",
  },
  {
    name: "current shared button evidence with card IDs",
    version: "current",
    identical: true,
    ids: true,
    reorder: "last",
  },
  {
    name: "current shared button evidence with distinct card labels",
    version: "current",
    reorder: "last",
  },
  {
    name: "current enabled button beside a disabled look-alike",
    version: "current",
    peer: '<button type="button" disabled>Details</button>',
    peerAfterDeletion: details(),
    reorder: "last",
  },
  {
    name: "current indistinguishable cards",
    version: "current",
    identical: true,
  },
  {
    name: "current three indistinguishable cards",
    version: "current",
    identical: true,
    extraPeer: true,
  },
] as const;

const anchorRewrites = anchorCases.flatMap((scenario) => {
  const cases = [
    { scenario, rewrite: "unchanged", expected: "first" },
    {
      scenario,
      rewrite: "edited",
      // A current capture inside an identified card holds the card's id, so
      // an edited button widens the pin to its card instead of detaching.
      expected:
        scenario.version === "current" && "ids" in scenario
          ? "north card"
          : "detached",
    },
    { scenario, rewrite: "deleted", expected: "detached" },
    { scenario, rewrite: "regenerated", expected: "detached" },
  ];
  if ("reorder" in scenario) {
    cases.push({ scenario, rewrite: "reordered", expected: scenario.reorder });
  }
  return cases;
});

describe("artifact bridge", () => {
  let bridge: Bridge;

  beforeEach(() => {
    bridge = loadPage("");
  });

  it("prefers ids and stable attributes over structure", () => {
    bridge = loadPage(`
      <main>
        <button id="export">Export</button>
        <button data-testid="share">Share</button>
        <input name="email">
      </main>`);
    expect(bridge.buildSelector(query("#export"))).toBe("#export");
    expect(bridge.buildSelector(query("[data-testid=share]"))).toBe(
      'button[data-testid="share"]',
    );
    expect(bridge.buildSelector(query("input"))).toBe('input[name="email"]');
  });

  it("builds a structural path anchored at the nearest unique id", () => {
    bridge = loadPage(`
      <section id="plans">
        <article><h2>Hobby</h2></article>
        <article><h2>Pro</h2><p>For teams</p></article>
      </section>
      <section><p>Footer</p></section>`);
    const pro = query("#plans > article:nth-of-type(2) > h2");
    expect(bridge.buildSelector(pro)).toBe(
      "#plans > article:nth-of-type(2) > h2",
    );
    expect(bridge.buildSelector(query("section:nth-of-type(2) > p"))).toBe(
      "body > section:nth-of-type(2) > p",
    );
  });

  it("follows an element that moved when its text is unique", () => {
    bridge = loadPage(`
      <ul><li>Alpha</li><li>Beta</li><li>Gamma</li></ul>`);
    const anchor = {
      selector: "body > ul > li:nth-of-type(2)",
      tag: "li",
      text: "Beta",
    };
    // The agent inserted a new first item, so the old path now hits Alpha.
    document.body.innerHTML =
      "<ul><li>New</li><li>Alpha</li><li>Beta</li><li>Gamma</li></ul>";
    expect(bridge.resolveAnchor(anchor)?.textContent).toBe("Beta");
  });

  it("keeps the anchor when the element's text was edited in place", () => {
    bridge = loadPage(`<header><h1 id="title">Q1 pricing</h1></header>`);
    loadPage(
      '<header><h1 id="title">Q1 pricing proposal</h1><h1>Q1 pricing</h1></header>',
    );
    expect(
      bridge.resolveAnchor({
        selector: "#title",
        tag: "h1",
        text: "Q1 pricing",
      })?.textContent,
    ).toBe("Q1 pricing proposal");
  });

  it("detaches rather than slide a comment onto the element that took its position", () => {
    bridge = loadPage(
      `<div class="row"><button>Export</button><button>Delete</button></div>`,
    );
    const exportAnchor = {
      selector: "body > div > button:nth-of-type(1)",
      tag: "button",
      text: "Export",
    };
    expect(bridge.resolveAnchor(exportAnchor)?.textContent).toBe("Export");

    // The agent removes Export; Delete now sits at its old position.
    document.body.innerHTML = `<div class="row"><button>Delete</button></div>`;
    expect(bridge.resolveAnchor(exportAnchor)).toBeNull();
  });

  it("only reuses a structural position for a textless element whose markup still matches", () => {
    const close =
      '<button aria-label="Close"><svg viewBox="0 0 8 8"></svg></button>';
    const menu =
      '<button aria-label="Menu"><svg viewBox="0 0 8 8"></svg></button>';
    const anchor = {
      selector: "body > header > button",
      tag: "button",
      text: "",
      html: close,
    };
    bridge = loadPage(`<header>${close}</header>`);
    expect(bridge.resolveAnchor(anchor)?.getAttribute("aria-label")).toBe(
      "Close",
    );

    // The responsive layout swapped in a different icon button at that spot.
    document.body.innerHTML = `<header>${menu}</header>`;
    expect(bridge.resolveAnchor(anchor)).toBeNull();
    expect(bridge.resolveAnchor({ ...anchor, html: "" })).toBeNull();
  });

  it("does not trust an id the rewrite made ambiguous", () => {
    bridge = loadPage(`<h1 id="title">Q1 pricing</h1>`);
    document.body.innerHTML = `<h1 id="title">Q2</h1><h1 id="title">Q3</h1>`;
    expect(
      bridge.resolveAnchor({
        selector: "#title",
        tag: "h1",
        text: "Q1 pricing",
      }),
    ).toBeNull();
  });

  it("keeps a pin on the same textless SVG mark when the marks reorder", () => {
    const revenue = '<path d="M 0 0 L 10 10"></path>';
    const expenses = '<path d="M 0 10 L 10 0"></path>';
    bridge = loadPage(`<svg>${revenue}${expenses}</svg>`);
    const anchor = bridge.describeElement(query("path"));
    expect(bridge.resolveAnchor(anchor)).toBe(query("path"));

    loadPage(`<svg>${expenses}${revenue}</svg>`);
    expect(bridge.resolveAnchor(anchor)).toBe(query("path:last-child"));
  });

  it("detaches a deleted SVG mark when another one takes its position", () => {
    bridge = loadPage(`<svg><path d="M 0 0 L 10 10"></path></svg>`);
    const anchor = bridge.describeElement(query("path"));

    loadPage(`<svg><path d="M 0 10 L 10 0"></path></svg>`);
    expect(bridge.resolveAnchor(anchor)).toBeNull();
  });

  it("recognizes a long SVG mark across reload without accepting a shared prefix", () => {
    const prefix = `M 0 0 ${"L 10 10 ".repeat(150)}`;
    const original = `<svg><path d="${prefix}L 20 10"></path></svg>`;
    const replacement = `<svg><path d="${prefix}L 10 20"></path></svg>`;
    bridge = loadPage(original);
    const anchor = bridge.describeElement(query("path"));

    loadPage(original);
    expect(bridge.resolveAnchor(anchor)).toBe(query("path"));

    loadPage(replacement);
    expect(bridge.resolveAnchor(anchor)).toBeNull();
  });

  it("keeps a legacy pin at its saved position while marks share its prefix", () => {
    const prefix = `M 0 0 ${"L 10 10 ".repeat(150)}`;
    const original = `<path d="${prefix}L 20 10"></path>`;
    const peer = `<path d="${prefix}L 10 20"></path>`;
    bridge = loadPage(`<svg>${original}${peer}</svg>`);
    const anchor = {
      selector: "body > svg > path:nth-of-type(1)",
      tag: "path",
      text: "",
      html: query("path").outerHTML.slice(0, 1_000),
    };

    expect.soft(bridge.resolveAnchor(anchor)).toBe(query("path:first-child"));

    loadPage(`<svg>${peer}</svg>`);
    expect(bridge.resolveAnchor(anchor)).toBeNull();
  });

  it("follows an identical footer button only while its original card is present", () => {
    const north =
      "<article><h2>North</h2><footer><button>Details</button></footer></article>";
    const south =
      "<article><h2>South</h2><footer><button>Details</button></footer></article>";
    bridge = loadPage(`<main>${north}${south}</main>`);
    const northAnchor = bridge.describeElement(
      query("article:first-child button"),
    );
    const southAnchor = bridge.describeElement(
      query("article:last-child button"),
    );

    loadPage(`<main>${north}${south}</main>`);
    expect
      .soft(bridge.resolveAnchor(northAnchor))
      .toBe(query("article:first-child button"));

    loadPage(`<main>${south}${north}</main>`);
    expect
      .soft(bridge.resolveAnchor(northAnchor))
      .toBe(query("article:last-child button"));

    loadPage(`<main>${south}</main>`);
    expect.soft(bridge.resolveAnchor(northAnchor)).toBeNull();
    expect(bridge.resolveAnchor(southAnchor)).toBe(query("button"));
  });

  it("detaches a repeated button when its identified card is deleted", () => {
    const north =
      '<article id="north"><footer><button class="north">Details</button></footer></article>';
    const south =
      '<article id="south"><footer><button class="south">Details</button></footer></article>';
    bridge = loadPage(`<main>${north}${south}</main>`);
    const anchor = bridge.describeElement(query("#north button"));
    expect(bridge.resolveAnchor(anchor)).toBe(query("#north button"));

    loadPage(`<main>${south}</main>`);
    expect(bridge.resolveAnchor(anchor)).toBeNull();
  });

  it("keeps identical buttons pinned to their respective identified cards", () => {
    const north =
      '<article id="north"><footer><button>Details</button></footer></article>';
    const south =
      '<article id="south"><footer><button>Details</button></footer></article>';
    bridge = loadPage(`<main>${north}${south}</main>`);
    const northAnchor = bridge.describeElement(query("#north button"));
    const southAnchor = bridge.describeElement(query("#south button"));

    expect(bridge.resolveAnchor(northAnchor)).toBe(query("#north button"));
    expect(bridge.resolveAnchor(southAnchor)).toBe(query("#south button"));

    loadPage(`<main>${south}${north}</main>`);
    expect(bridge.resolveAnchor(northAnchor)).toBe(query("#north button"));
    expect(bridge.resolveAnchor(southAnchor)).toBe(query("#south button"));
  });

  it.each(
    anchorRewrites,
  )("resolves $scenario.name on $rewrite HTML as $expected", ({
    scenario,
    rewrite,
    expected,
  }) => {
    const targetMarkup = "target" in scenario ? scenario.target : details();
    const peerMarkup = "peer" in scenario ? scenario.peer : details();
    const editedMarkup =
      "edited" in scenario ? scenario.edited : details("More");
    const card = (region: "North" | "South", control: string) => {
      const id = "ids" in scenario ? ` id="${region.toLowerCase()}"` : "";
      const label = "identical" in scenario ? "Service" : region;
      return `<article${id}><h2>${label}</h2><footer>${control}</footer></article>`;
    };
    const north = card("North", targetMarkup);
    const south = card("South", peerMarkup);
    const peers = "extraPeer" in scenario ? south + south : south;
    bridge = loadPage(north + peers);
    const target = query("article:first-child footer > *");
    const tag = target.tagName.toLowerCase();
    const legacySelector =
      "ids" in scenario
        ? `#north > footer > ${tag}`
        : `body > article:nth-of-type(1) > footer > ${tag}`;
    const legacy = {
      selector: legacySelector,
      tag,
      text: target.textContent ?? "",
      html: target.outerHTML.slice(0, 1_000),
    };
    const captured = {
      v1: () => legacy,
      "null context": () => ({
        ...legacy,
        parentText: "Details",
        ancestorContext: null,
      }),
      current: () => bridge.describeElement(target),
    }[scenario.version]();
    const anchor = JSON.parse(JSON.stringify(captured)) as Anchor;

    loadPage(
      {
        unchanged: north + peers,
        reordered: peers + north,
        edited: card("North", editedMarkup) + peers,
        deleted:
          "peerAfterDeletion" in scenario
            ? card("South", scenario.peerAfterDeletion)
            : peers,
        regenerated:
          '<main><section><button type="button" class="regenerated">Details</button></section></main>',
      }[rewrite] ?? "",
    );
    const element =
      expected === "detached"
        ? null
        : expected === "north card"
          ? query("#north")
          : query(`article:${expected}-child footer > ${tag}`);
    expect(bridge.resolveAnchor(anchor)).toBe(element);
  });

  it("still requires distinguishing button markup after only one label remains", () => {
    const north = '<footer><button class="north">Details</button></footer>';
    const south = '<footer><button class="south">Details</button></footer>';
    bridge = loadPage(`<div id="plans">${north}${south}</div>`);
    const anchor = bridge.describeElement(query(".north"));
    expect(bridge.resolveAnchor(anchor)).toBe(query(".north"));

    loadPage(`<div id="plans">${south}</div>`);
    expect(bridge.resolveAnchor(anchor)).toBeNull();
  });

  it("detaches when a rewrite duplicates both a stable id and its text", () => {
    const heading = '<h1 id="title">Q1 pricing</h1>';
    bridge = loadPage(heading);
    const anchor = bridge.describeElement(query("h1"));

    loadPage(`${heading}${heading}`);
    expect(bridge.resolveAnchor(anchor)).toBeNull();
  });

  it("reports a lost anchor instead of guessing", () => {
    bridge = loadPage(`<p>One</p><p>Two</p>`);
    expect(
      bridge.resolveAnchor({ selector: "#gone", tag: "button", text: "Buy" }),
    ).toBeNull();
    expect(
      bridge.resolveAnchor({ selector: "body > p", tag: "h2", text: "One" }),
    ).toBeNull();
    expect(
      bridge.resolveAnchor({ selector: ":::", tag: "p", text: "Three" }),
    ).toBeNull();
  });
});

// A plan the agent wrote with ids on the parts it may revise. The agent is
// on both ends, so a comment holds on to the id and follows it through any
// rewrite that keeps it; the evidence matcher above is only the fallback.
describe("artifact bridge, agent-written ids", () => {
  let bridge: Bridge;

  beforeEach(() => {
    bridge = loadPage("");
  });

  // Serialize and parse, as the sidecar does between capture and reload.
  function saved(element: Element): Anchor {
    return JSON.parse(JSON.stringify(bridge.describeElement(element)));
  }

  const plan = (risk: string, options = "") => `
    <header><h1>Plan</h1><p>Intro without an id.</p></header>
    <section id="risks"><h2>Risks</h2><p>${risk}</p><p>Second risk.</p></section>
    <ul id="options">${options || '<li id="opt-a">Polling</li><li id="opt-b">SSE</li>'}</ul>`;

  it("holds a comment on an element's own id through any rewrite that keeps the id", () => {
    bridge = loadPage(plan("Network flakiness."));
    const anchor = saved(query("#opt-b"));
    expect(anchor.id).toBe("opt-b");

    // Reworded, reordered and turned from a list item into a card.
    loadPage(
      plan(
        "Network flakiness.",
        '<div id="opt-b">Server-sent events, with a polling fallback</div><li id="opt-a">Polling</li>',
      ),
    );
    expect(bridge.locateAnchor(anchor)).toEqual({
      element: query("#opt-b"),
      widened: false,
    });
  });

  it("pins the clicked part while it is recognizable and widens to its id once it is rewritten", () => {
    bridge = loadPage(plan("Network flakiness."));
    const anchor = saved(query("#risks p"));
    expect(anchor.id).toBe("risks");

    loadPage(plan("Network flakiness."));
    expect(bridge.locateAnchor(anchor)).toEqual({
      element: query("#risks p"),
      widened: false,
    });

    loadPage(
      plan("Flaky networks drop the stream; we reconnect with backoff."),
    );
    expect(bridge.locateAnchor(anchor)).toEqual({
      element: query("#risks"),
      widened: true,
    });
  });

  it("detaches when the id is gone, even if a look-alike took its place", () => {
    bridge = loadPage(plan("Network flakiness."));
    const anchor = saved(query("#risks p"));

    loadPage(plan("Network flakiness.").replace('id="risks"', 'id="concerns"'));
    expect(bridge.locateAnchor(anchor)).toBeNull();
  });

  it("detaches when a rewrite duplicated the id", () => {
    bridge = loadPage(plan("Network flakiness."));
    const anchor = saved(query("#opt-a"));

    loadPage(
      plan(
        "Network flakiness.",
        '<li id="opt-a">Polling</li><li id="opt-a">Long polling</li>',
      ),
    );
    expect(bridge.locateAnchor(anchor)).toBeNull();
  });

  it("does not let a comment fall back onto an id that wraps the whole page", () => {
    bridge = loadPage(
      '<main id="plan"><h1>Plan</h1><p>Ship it Friday.</p><p>Then rest.</p></main>',
    );
    const anchor = saved(query("main p"));
    expect(anchor.id).toBeUndefined();

    loadPage('<main id="plan"><h1>Plan</h1><p>Then rest.</p></main>');
    expect(bridge.locateAnchor(anchor)).toBeNull();
  });

  it("holds a paragraph on its section even when that section is most of the page", () => {
    // One big section that holds nearly all the prose and every other id is
    // still a part of the plan, not the page's frame.
    const long = "Streaming keeps memory flat. ".repeat(40);
    bridge = loadPage(
      `<header><h1>Plan</h1></header><section id="design"><p>${long}</p><ul><li id="d-1">One</li></ul></section><footer>Draft</footer>`,
    );
    const anchor = saved(query("#design p"));
    expect(anchor.id).toBe("design");

    loadPage(
      `<header><h1>Plan</h1></header><section id="design"><p>Rewritten.</p><ul><li id="d-1">One</li></ul></section><footer>Draft</footer>`,
    );
    expect(bridge.locateAnchor(anchor)).toEqual({
      element: query("#design"),
      widened: true,
    });
  });

  it("does not hold an intro paragraph on a wrapper div around every section", () => {
    bridge = loadPage(
      `<div id="plan"><p>Intro.</p><section id="a"><p>A</p></section><section id="b"><p>B</p></section></div>`,
    );
    expect(saved(query("#plan > p")).id).toBeUndefined();
    expect(saved(query("#a p")).id).toBe("a");
    expect(saved(query("#plan")).id).toBe("plan");
  });

  // QA on PR #9: a one-section plan inside <main>. The section is the only
  // child of <main>, but it is a part the agent named, not the page's frame.
  it("holds a paragraph on the only section of a short plan", () => {
    const plan = (text: string) =>
      `<main><section id="summary"><h1>Quick plan</h1><p>${text}</p></section></main>`;
    bridge = loadPage(plan("Start with scheduled polling."));
    const anchor = saved(query("#summary p"));
    expect(anchor.id).toBe("summary");

    loadPage(plan("On reconnect, use the cursor to replay missed events."));
    expect(bridge.locateAnchor(anchor)).toEqual({
      element: query("#summary"),
      widened: true,
    });
  });

  it("treats an article the agent wrapped around everything as a part it named", () => {
    bridge = loadPage(
      `<article id="plan"><p>Intro.</p><section id="a"><p>A</p></section></article>`,
    );
    expect(saved(query("article > p")).id).toBe("plan");
  });

  // QA fixture e34920e-qa-cards: the rewrite removed North and enabled
  // South's disabled button, which then looked exactly like North's did.
  it.each([
    ["with card ids", ' id="north"', ' id="south"'],
    ["without ids", "", ""],
  ])("detaches North's comment when North is removed and South's button enabled (%s)", (_name, northId, southId) => {
    const card = (id: string, name: string, disabled: boolean) =>
      `<article${id}><h2>${name}</h2><footer><button type="button"${disabled ? " disabled" : ""}>Details</button></footer></article>`;
    bridge = loadPage(
      card(northId, "North", false) + card(southId, "South", true),
    );
    const anchor = saved(query("article:first-child button"));
    expect(bridge.resolveAnchor(anchor)).toBe(
      query("article:first-child button"),
    );

    loadPage(card(southId, "South", false));
    expect(bridge.locateAnchor(anchor)).toBeNull();
  });
});

describe("artifact bridge, parts between review rounds", () => {
  let bridge: Bridge;

  beforeEach(() => {
    bridge = loadPage("");
  });

  const byId = (parts: Part[]) =>
    Object.fromEntries(parts.map((part) => [part.id, part]));

  const page = (item: string, extra = "") => `
    <section id="rollout">
      <h2>Rollout</h2>
      <p>Three steps.</p>
      <ol><li id="step-1">Ship behind a flag</li><li id="step-2">${item}</li>${extra}</ol>
    </section>
    <svg><defs><marker id="arrow"></marker></defs></svg>`;

  it("names each part by its heading or text, and its enclosing part", () => {
    bridge = loadPage(page("Turn it on"));
    const parts = byId(bridge.describeParts());
    expect(parts.rollout?.parent).toBe("");
    expect(parts["step-2"]?.parent).toBe("rollout");
    expect(Object.keys(parts)).toEqual(["rollout", "step-1", "step-2"]);
    expect(parts.rollout).toMatchObject({ tag: "section", label: "Rollout" });
    expect(parts["step-2"]?.label).toBe("Turn it on");
  });

  it("attributes a change to the innermost part that changed", () => {
    bridge = loadPage(page("Turn it on"));
    const before = byId(bridge.describeParts());
    loadPage(page("Turn it on for 10% first"));
    const after = byId(bridge.describeParts());

    expect(after["step-2"]?.hash).not.toBe(before["step-2"]?.hash);
    expect(after["step-1"]?.hash).toBe(before["step-1"]?.hash);
    expect(after.rollout?.hash).toBe(before.rollout?.hash);
  });

  it("counts an added or removed child as the child's change, not the section's", () => {
    bridge = loadPage(page("Turn it on"));
    const before = byId(bridge.describeParts());
    loadPage(page("Turn it on", '<li id="step-3">Remove the flag</li>'));
    const after = byId(bridge.describeParts());
    expect(after["step-3"]).toBeDefined();
    expect(after.rollout?.hash).toBe(before.rollout?.hash);
  });

  it("ignores whitespace and attribute order from a regenerated file", () => {
    bridge = loadPage(
      '<p id="note" class="lede" data-kind="x">Keep   it\n short.</p>',
    );
    const before = byId(bridge.describeParts());
    loadPage('<p data-kind="x" class="lede" id="note">Keep it short.</p>');
    expect(byId(bridge.describeParts()).note?.hash).toBe(before.note?.hash);
  });

  // QA on PR #9: un-indenting one line of code changes what it means, so it
  // must read as a change even though the words are the same.
  it.each([
    ["a <pre> block", "<pre><code>", "</code></pre>"],
    [
      "an element styled white-space: pre",
      '<div style="white-space: pre">',
      "</div>",
    ],
  ])("counts whitespace inside %s as content", (_name, open, close) => {
    const code = (body: string) =>
      `<section id="snapshot"><h2>Snapshot</h2>${open}${body}${close}</section>`;
    bridge = loadPage(code("if retry:\n    reload()\n    save_snapshot()"));
    const before = byId(bridge.describeParts());
    loadPage(code("if retry:\n    reload()\nsave_snapshot()"));
    expect(byId(bridge.describeParts()).snapshot?.hash).not.toBe(
      before.snapshot?.hash,
    );
  });

  it("leaves out ids that are duplicated", () => {
    bridge = loadPage('<p id="a">One</p><p id="a">Two</p><p id="b">Three</p>');
    expect(bridge.describeParts().map((part) => part.id)).toEqual(["b"]);
  });
});

describe("artifact bridge, quotes", () => {
  let bridge: Bridge;

  // A Range over the first occurrence of `words` in the page's text nodes,
  // which may span inline tags.
  function select(words: string, within: Element = document.body): Range {
    const walker = document.createTreeWalker(within, NodeFilter.SHOW_TEXT);
    const nodes: Text[] = [];
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      nodes.push(node as Text);
    }
    const joined = nodes.map((node) => node.data).join("");
    const at = joined.indexOf(words);
    if (at < 0) throw new Error(`"${words}" is not on the page`);
    const position = (index: number, isEnd: boolean) => {
      let seen = 0;
      for (const node of nodes) {
        const end = seen + node.data.length;
        if (index < end || (isEnd && index === end)) {
          return { node, offset: index - seen };
        }
        seen = end;
      }
      throw new Error("out of range");
    };
    const start = position(at, false);
    const end = position(at + words.length, true);
    const range = document.createRange();
    range.setStart(start.node, start.offset);
    range.setEnd(end.node, end.offset);
    return range;
  }

  function quoted(anchor: QuoteAnchor) {
    const located = bridge.locateQuoteAnchor(anchor);
    if (!located) return "detached";
    if (located.quoteLost)
      return { lost: located.element.id || located.element.tagName };
    return located.range?.toString().replace(/\s+/g, " ");
  }

  const plan = (paragraph: string) =>
    `<main><section id="options"><h2>Options</h2><p id="option-server">${paragraph}</p></section></main>`;
  const original =
    "Build the file on the server and stream it as rows come back, so large reports never stall.";

  beforeEach(() => {
    bridge = loadPage(plan(original));
  });

  it("saves the selected words with the paragraph that holds them", () => {
    const anchor = bridge.describeSelection(
      select("stream it as rows come back"),
    );
    expect(anchor).toMatchObject({
      id: "option-server",
      tag: "p",
      quote: {
        exact: "stream it as rows come back",
        suffix: ", so large reports never stall.",
        start: 33,
      },
    });
    expect(anchor?.quote?.prefix).toMatch(/the file on the server and $/);
    expect(quoted(anchor as QuoteAnchor)).toBe("stream it as rows come back");
  });

  it("quotes across inline tags and across two blocks", () => {
    bridge = loadPage(
      '<section id="s"><p>Ship it <em>behind a flag</em> first.</p><p>Then remove the flag.</p></section>',
    );
    const inline = bridge.describeSelection(select("it behind a flag first"));
    expect(inline?.tag).toBe("p");
    expect(inline?.quote?.exact).toBe("it behind a flag first");

    const across = bridge.describeSelection(select("first.Then remove"));
    expect(across?.tag).toBe("section");
    expect(across?.quote?.exact).toBe("first. Then remove");
    expect(quoted(across as QuoteAnchor)).toBe("first.Then remove");
  });

  it("finds the words after the file was reformatted and its punctuation curled", () => {
    const anchor = bridge.describeSelection(
      select("stream it as rows come back, so large"),
    ) as QuoteAnchor;
    loadPage(
      plan(
        "Build the file on the\n      server and stream it   as rows come back,\n so large reports never stall.",
      ),
    );
    expect(quoted(anchor)).toBe("stream it as rows come back, so large");

    bridge = loadPage(plan('Don\'t block - just stream "rows" ... then stop.'));
    const typographic = bridge.describeSelection(
      select('Don\'t block - just stream "rows" ...'),
    ) as QuoteAnchor;
    loadPage(plan("Don’t block — just stream “rows” … then stop."));
    expect(quoted(typographic)).toBe("Don’t block — just stream “rows” …");
  });

  it("finds the words at their new place when the paragraph around them was rewritten", () => {
    const anchor = bridge.describeSelection(
      select("stream it as rows come back"),
    ) as QuoteAnchor;
    loadPage(
      plan(
        "Large reports must never stall. We considered batching. Instead, stream it as rows come back from the database.",
      ),
    );
    expect(quoted(anchor)).toBe("stream it as rows come back");
  });

  it("keeps the quote on the id after the markup under it was restructured", () => {
    bridge = loadPage(
      '<h1>Plan</h1><section id="risks"><p>One risk: the stream is cut off halfway.</p></section>',
    );
    const anchor = bridge.describeSelection(
      select("the stream is cut off"),
    ) as QuoteAnchor;
    loadPage(
      '<h1>Plan</h1><section id="risks"><ul><li>Another risk.</li><li>One risk: <strong>the stream is cut off</strong> halfway.</li></ul></section>',
    );
    expect(quoted(anchor)).toBe("the stream is cut off");
  });

  it("says the words were rewritten, and keeps the paragraph, when they are gone", () => {
    const anchor = bridge.describeSelection(
      select("stream it as rows come back"),
    ) as QuoteAnchor;
    loadPage(plan("Build the file on the server and send it in pages."));
    expect(quoted(anchor)).toEqual({ lost: "option-server" });

    // A changed word is a rewrite too.
    loadPage(
      plan("Build the file on the server and stream it as rows arrive."),
    );
    expect(quoted(anchor)).toEqual({ lost: "option-server" });
  });

  it("does not follow words that moved to another paragraph", () => {
    const anchor = bridge.describeSelection(
      select("stream it as rows come back"),
    ) as QuoteAnchor;
    loadPage(
      `<main><section id="options"><p id="option-server">Build it on the server.</p><p id="option-client">Or stream it as rows come back.</p></section></main>`,
    );
    expect(quoted(anchor)).toEqual({ lost: "option-server" });
  });

  it("detaches with the paragraph, as any comment does", () => {
    const anchor = bridge.describeSelection(
      select("stream it as rows come back"),
    ) as QuoteAnchor;
    loadPage(
      '<main><section id="options"><p id="option-client">Other.</p></section></main>',
    );
    expect(quoted(anchor)).toBe("detached");
  });

  it("picks the right one of a repeated phrase by the text around it", () => {
    bridge = loadPage(
      '<p id="p">Rows come back fast on reads. Rows come back slow on writes.</p>',
    );
    const second = bridge.describeSelection(
      select("Rows come back slow").cloneRange(),
    ) as QuoteAnchor;
    // Select only "Rows come back" from the second sentence.
    const range = select("Rows come back slow");
    range.setEnd(
      range.startContainer,
      range.startOffset + "Rows come back".length,
    );
    const anchor = bridge.describeSelection(range) as QuoteAnchor;
    expect(anchor.quote?.exact).toBe("Rows come back");
    expect(second.quote?.exact).toBe("Rows come back slow");

    loadPage(
      '<p id="p">New first line. Rows come back fast on reads. Rows come back slow on writes.</p>',
    );
    const located = bridge.locateQuoteAnchor(anchor);
    expect(located?.range?.toString()).toBe("Rows come back");
    const after = document.createRange();
    after.setStart(
      located?.range?.endContainer as Node,
      located?.range?.endOffset as number,
    );
    after.setEnd(
      document.getElementById("p")?.firstChild as Node,
      (document.getElementById("p")?.firstChild as Text).data.length,
    );
    expect(after.toString().startsWith(" slow")).toBe(true);
  });

  it("reports the words lost rather than guess between look-alikes", () => {
    bridge = loadPage('<p id="p">Pro plan. Then the rest.</p>');
    const range = select("Pro");
    const anchor = bridge.describeSelection(range) as QuoteAnchor;
    loadPage('<p id="p">Choose Pro or Pro.</p>');
    expect(quoted(anchor)).toEqual({ lost: "p" });
  });

  it("doesn't move a repeated word to the occurrence that survived a rewrite", () => {
    bridge = loadPage(
      '<h1>Plan</h1><p id="p">Use Pro for exports. Use Pro for imports.</p>',
    );
    const first = select("Pro");
    const anchor = bridge.describeSelection(first) as QuoteAnchor;
    expect(anchor.quote?.repeated).toBe(true);
    expect(bridge.locateQuoteAnchor(anchor)?.range?.toString()).toBe("Pro");
    expect(bridge.locateQuoteAnchor(anchor)?.range?.startOffset).toBe(
      "Use ".length,
    );

    // The quoted "Pro" became "Basic"; the other "Pro" is not the one meant.
    loadPage(
      '<h1>Plan</h1><p id="p">Use Basic for exports. Use Pro for imports.</p>',
    );
    expect(quoted(anchor)).toEqual({ lost: "p" });
  });

  it("keeps a whole-word quote whole: Pro is not the start of Proxy", () => {
    bridge = loadPage('<h1>Plan</h1><p id="p">Use Pro for exports.</p>');
    const anchor = bridge.describeSelection(select("Pro")) as QuoteAnchor;
    loadPage('<h1>Plan</h1><p id="p">Use Proxy for exports.</p>');
    expect(quoted(anchor)).toEqual({ lost: "p" });

    // Part of a word stays part of a word.
    bridge = loadPage('<h1>Plan</h1><p id="p">Use Proxy for exports.</p>');
    const partial = bridge.describeSelection(select("Prox")) as QuoteAnchor;
    loadPage('<h1>Plan</h1><p id="p">Then use Proxy.</p>');
    expect(quoted(partial)).toBe("Prox");
  });

  it("quotes only the words the reviewer could see", () => {
    bridge = loadPage(
      '<h1>Plan</h1><p id="p">Stream <span hidden>obsolete </span>the rows. <span style="display:none">gone</span>Then stop.</p>',
    );
    const anchor = bridge.describeSelection(
      select("Stream obsolete the rows. goneThen"),
    ) as QuoteAnchor;
    expect(anchor.quote?.exact).toBe("Stream the rows. Then");
    expect(quoted(anchor)).toBe("Stream obsolete the rows. goneThen");
  });

  it("omits boxless text inside a closed disclosure or skipped content", () => {
    bridge = loadPage(
      `<main><p>Before</p>
        <details><summary>Summary</summary><span style="display: contents">closed</span></details>
        <div style="content-visibility: hidden"><span style="display: contents">skipped</span></div>
        <p>After</p></main>`,
    );
    const range = select("Before", query("main"));
    const after = select("After", query("main"));
    range.setEnd(after.endContainer, after.endOffset);
    expect(bridge.describeSelection(range)?.quote?.exact).toBe(
      "Before Summary After",
    );
  });

  it("still finds words inside a closed disclosure, so they can read as hidden", () => {
    bridge = loadPage(
      '<h1>Plan</h1><details id="d" open><summary>More</summary><p>Retry on a cut stream.</p></details>',
    );
    const anchor = bridge.describeSelection(
      select("Retry on a cut stream"),
    ) as QuoteAnchor;
    // jsdom has no layout; hide the paragraph the way a closed disclosure
    // does in a browser.
    loadPage(
      '<h1>Plan</h1><details id="d"><summary>More</summary><p hidden>Retry on a cut stream.</p></details>',
    );
    expect(quoted(anchor)).toBe("Retry on a cut stream");
  });

  it("keeps the opening of a very long selection, unchanged", () => {
    const long = Array.from({ length: 200 }, (_, index) => `word${index}`).join(
      " ",
    );
    bridge = loadPage(`<p id="long">${long}</p>`);
    const anchor = bridge.describeSelection(select(long)) as QuoteAnchor;
    expect(anchor.quote?.truncated).toBe(true);
    expect(anchor.quote?.exact.length).toBeLessThanOrEqual(1000);
    expect(long.startsWith(anchor.quote?.exact ?? "x")).toBe(true);
    expect(quoted(anchor)).toBe(anchor.quote?.exact);
  });

  it("ignores selections inside inputs and editable regions", () => {
    bridge = loadPage(
      '<p id="p">Read me.</p><div contenteditable="true" id="e">Type here.</div>',
    );
    expect(
      bridge.describeSelection(select("Type here", query("#e"))),
    ).toBeNull();
    const empty = document.createRange();
    empty.setStart(query("#p").firstChild as Node, 2);
    expect(bridge.describeSelection(empty)).toBeNull();
  });

  it("leaves element comments alone", () => {
    const anchor = bridge.describeElement(query("#option-server"));
    expect(anchor).not.toHaveProperty("quote");
    expect(bridge.locateQuoteAnchor(anchor)).toEqual({
      element: query("#option-server"),
      widened: false,
    });
  });
});
