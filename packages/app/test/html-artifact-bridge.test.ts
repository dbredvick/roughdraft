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
  selector: string;
  tag: string;
  text: string;
  html?: string;
  parentText?: string;
}

interface Bridge {
  buildSelector(element: Element): string;
  describeElement(element: Element): Anchor;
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
      selector: "body > header > button:nth-of-type(1)",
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

  it("detaches a legacy pin when multiple marks share its saved prefix", () => {
    const prefix = `M 0 0 ${"L 10 10 ".repeat(150)}`;
    bridge = loadPage(
      `<svg><path d="${prefix}L 20 10"></path><path d="${prefix}L 10 20"></path></svg>`,
    );
    const anchor = {
      selector: "body > svg > path:nth-of-type(1)",
      tag: "path",
      text: "",
      html: query("path").outerHTML.slice(0, 1_000),
    };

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

  it("keeps an indistinguishable pin detached when one of its copies is removed", () => {
    const card = "<article><footer><button>Details</button></footer></article>";
    bridge = loadPage(`${card}${card}`);
    const anchor = bridge.describeElement(query("article:first-child button"));
    expect(bridge.resolveAnchor(anchor)).toBeNull();

    loadPage(card);
    expect(bridge.resolveAnchor(anchor)).toBeNull();
  });

  it("still requires distinguishing button markup after only one label remains", () => {
    const north = '<footer><button class="north">Details</button></footer>';
    const south = '<footer><button class="south">Details</button></footer>';
    bridge = loadPage(`<article id="plans">${north}${south}</article>`);
    const anchor = bridge.describeElement(query(".north"));
    expect(bridge.resolveAnchor(anchor)).toBe(query(".north"));

    loadPage(`<article id="plans">${south}</article>`);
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
