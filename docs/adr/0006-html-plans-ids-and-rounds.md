# 0006: HTML Plans: Agent-Written Ids and Review Rounds

## Context

ADR 0005 made HTML artifacts reviewable: the page renders in a sandbox, comments pin to elements, and Done Reviewing hands the threads to the agent. It was built and checked for one round on pages the agent did not write for review.

The loop people actually run with an agent is a plan, revised over several rounds. The agent writes a plan, the reviewer comments, the agent answers and rewrites, the reviewer looks again. In Markdown that loop already works: comments live in the text, and suggested edits show what changed. Moving it to HTML (so a plan can carry tables, diagrams, mockups and options side by side) exposed two gaps.

1. **Anchors that survive the agent's rewrite.** ADR 0005 finds an element again from what the browser saw: an id or stable attribute, otherwise its tag, text, markup and position. A plan comment usually asks for the very text it is pinned to to change, and the agent usually regenerates the whole file. Evidence matching then has nothing left to match, and every fix to it was a harder guess (three QA rounds on PR #7 each found a new shape of the same problem). Website review never has a better option. Here the agent writes the page, so it can say which element is which.
2. **Seeing what happened between rounds.** Coming back to a rewritten page, the reviewer could not tell which threads the agent answered, which it resolved, which it ignored, or what in the plan changed.

## Decision

### 1. Plans are HTML artifacts with stable ids, and agents are told so

The agent guidance (`prompt.md`, the copy in `setup.md`, `roughdraft help plan`, `roughdraft help html`, the MCP tool descriptions) tells an agent asked for a plan to write one self-contained HTML document, put an `id` on every section, list item, table row, figure and option it may revise, keep each id across rewrites, retire an id with the thing it named, open the file and wait, and answer every thread before opening it again. `roughdraft help plan` prints the reasons and an example plan (`packages/app/public/example-plan.html`). Markdown plans are unchanged and still used whenever the user asks for Markdown or the plan is a `.md` file.

`roughdraft reply` and `roughdraft resolve` give an agent without the MCP server a way to answer threads without hand-editing the review JSON. They first accepted HTML artifacts only. They now take Markdown files too, where they write the reply or status into the file itself (ADR 0002), so an agent uses the same two commands for both formats.

### 2. A comment holds on to the nearest agent-written id

When a comment is made, the bridge records `anchor.id`: the clicked element's own id, or the id of its nearest ancestor that has one. Resolution then goes:

1. If the anchor has an `id`, find the one element with that id. None, or more than one, means the comment is **detached**. A different element that looks the same is never used.
2. If the comment was on that element itself, the pin goes there, whatever its text, tag or markup now are. The agent kept the id, so it is the same thing.
3. If the comment was on something inside it, the ADR 0005 evidence matcher looks for that part within the element. Found: the pin goes on it. Not found (the agent rewrote it): the pin **widens** to the element with the id, and the rail says so.
4. Without an `id`, ADR 0005's evidence matching is the whole story, and the terminal handoff tells the agent the comment had no id near it so the next version can add one.

The closest id always wins, with one explicit exception: an id on the page's own frame. That is any `<main>`, and a generic `<div>` that is the only content child of `<body>` (or of such a `<div>` or `<main>`, and so on down), such as a script's `<div id="root">`. Holding a comment on the frame would let a deleted paragraph fall back onto the whole page. Only those two tags qualify. A `<section>`, `<article>`, list item or figure is a part the agent named, even when it is the only one on the page, as in a one-section plan inside `<main>` (found by QA on PR #9). The rule depends on nothing else, so adding an unrelated id or changing how much prose a section holds never changes where a comment belongs.

The rules from ADR 0005 still stand: on an unchanged page a comment resolves to the element that was clicked; a removed element detaches the comment; a comment never moves to a look-alike. Ids make those rules cheap to keep, because the agent states identity instead of Roughdraft inferring it. The known failure this closes is two cards where the rewrite removed North and enabled South's identical button; with card ids North's comment detaches because `north` is gone, and without ids the evidence matcher still detaches it.

Sidecars written before this change have anchors without `id` and fall back to evidence matching as before. Keeping them attached across rewrites was explicitly not a goal.

### 3. Finishing a round records what the reviewer saw

Done Reviewing (I'm done or Approve) on an HTML artifact writes `lastReview` into the sidecar:

```json
"lastReview": {
  "round": 2,
  "at": "2026-12-05T22:49:55.529Z",
  "parts": [{ "id": "risks", "tag": "section", "label": "Risks", "hash": "412:…", "parent": "" }],
  "outsidePartsHash": "6e0ebac7ec1b6aeb1d53c5d6af2d37432a759c7a97a3a8ef77e2fdc9d114c4ba",
  "threads": [{ "id": "c4", "status": "open", "replies": 1 }]
}
```

- `parts` lists the document's uniquely named parts in source order. Each entry records its id, tag, enclosing part, content hash and display label. The server parses the exact HTML it serves into the frame and gives the bridge that snapshot. The bridge adds a label from the rendered heading or text, so table cells still read naturally. A frame that has navigated away supplies no snapshot.
- `outsidePartsHash` fingerprints the source between the named parts. A change to a head stylesheet can put a three-line command on one line while every section keeps the same markup. The summary reports these edits once at page level. It leaves attribution to the reviewer.
- `threads` is each thread's status and reply count at that moment. What the agent did is read from the difference: a thread that was open and is now resolved by someone other than the reviewer was **resolved**; one that gained a reply from someone other than the reviewer was **replied to**; one that is still open with no new agent reply got **no reply**. A snapshot is used instead of timestamps because agents may edit the sidecar by hand and write whatever `at` they like.

The comparison answers which parts of the **authored plan** changed. A file opened on a phone must have the same fingerprints it had on a laptop, including after someone used an interactive mockup. Computing fingerprints on the server keeps frame width, computed style, script execution and form state out of that decision.

A fingerprint is a function of the file's bytes and nothing else. It never reads computed style, the viewport or the frame width, so the same file hashes the same on Desktop, Tablet and Mobile. The rule it holds to: any edit that changes what a reader can see is a change, and a file that was only re-indented should read as unchanged. Where those two conflict, or where the source can't tell whether whitespace shows, the part is reported as changed. An extra row costs the reviewer a glance; a missed change costs them their trust in the summary.

Each part hash covers the part's own parsed markup: attributes sorted by qualified name, source comments dropped, and a boundary wherever a named descendant stood (that descendant gets its own row). Text is taken in document order and **whether whitespace is there always counts; how long the run is does not**: each run of HTML whitespace becomes one space, nothing is trimmed at element boundaries, and nothing is dropped beside an element, block-like or not. Earlier versions dropped whitespace next to a `div` or `p` on the grounds that a block already separates lines, and trimmed text nodes; each of those missed a visible edit (a space before a period, a space beside a `hidden` div, which makes no box). A tag name doesn't prove what the browser renders: `hidden`, `display: contents` or any stylesheet rule can make a block inline. A part's own edges are not trimmed either, because a named `strong` that starts with a space reads differently from one that doesn't. A nonbreaking space remains a distinct character. Each uninterrupted group of named children leaves a marker where it stood, even inside an otherwise empty formatting element. A part with a single group only needs the group’s position. When there are multiple groups, their sizes locate the part’s own words, spaces and formatting among the children. Moving a space from after the second child to after the first changes the parent fingerprint even if all the child hashes and their order stay the same.

Collapsing runs of whitespace is something the file has to earn. Inside `pre`, `textarea` and similar elements whitespace always counts exactly. Everywhere else, runs are collapsed only when the file proves that is safe: every place its text mentions the property (`white-space` or `white-space-collapse` in any case, `whiteSpace` in a script, `xml:space`) is a plain declaration of a value known to collapse, `white-space: normal` or `nowrap`, `white-space-collapse: collapse`, or `xml:space="default"`. Anything else makes the whole document exact: `var()`, `inherit`, `unset`, a value Roughdraft doesn't recognise, a script or event handler that touches the property, a linked stylesheet, an `@import`, or a script from another file, since a CDN script such as Tailwind’s brings its own CSS. No mention at all is safe. The check reads the raw file text rather than the parsed tree, so a stylesheet tucked into a `<template>`, an `onclick` handler or a comment counts too. Earlier versions did this the other way round, keeping a list of values that preserve whitespace and collapsing when none appeared. Each new spelling (a custom property was the fifth QA miss) slipped past, and a list of dangerous spellings can never be finished, whereas the short list of safe ones can. The decision is document-wide because a declaration may sit behind a class or a media query, and matching selectors would mean writing a second CSS cascade. Out of scope: a script that deliberately hides the property name, for example by building it from pieces or fetching it. Plans are documents, and this tool doesn't defend against a page working to fool it.

The accepted cost: a file that is minified or un-minified between rounds (whitespace appearing between tags where there was none) reads as changed, and so does any re-indent of a file that mentions white-space in a way that isn't plainly `normal` or `nowrap`. Re-indenting a plain or `nowrap`-styled plan does not. The agent plans from the real session only set `nowrap`: replaying the five drafts gives the same rows as before (58, 20, 9 and 3 changed), seven of them parents that gained or lost a named child, and re-indenting any of the five leaves its part hashes unchanged.

For the page-level fingerprint, the server uses the parser’s source offsets to take out the markup covered by the parts. It hashes the remaining stretches of the original file, including head styles and scripts, document and body attributes, and unmarked prose. Keeping the stretches separate preserves which side of a part the prose was on. Token offsets matter here because HTML can move text written inside a table outside the table in the parsed document. With no named parts, the whole source participates. Whitespace, line endings and attribute spelling in these stretches count exactly. Even an invisible formatting edit can produce the notice.

Both fingerprints travel with the frame the reviewer actually finished reading. A sidecar from before the page-level fingerprint existed can still compare named parts. Its next handoff establishes the baseline for both fingerprints under the current rules. The first comparison after an upgrade may flag an older part whose boundary representation changed.

The bridge sends its parts again whenever the page loads. The app compares them with `lastReview.parts`, and the rail opens with a "Since your last review" summary: the round number, how many threads were resolved, replied to or left without a reply, and the page's counts (changed, new, removed, moved) followed by the parts themselves, new, removed and moved first, collapsed when the list is long so the threads stay in view (clicking one scrolls to it). The card is left out when nothing happened since the last round. Changed, new and moved parts get a thin bar in the left margin of the frame (sky for changed, emerald for new, matching the agent's color and Markdown's insertion color, a quiet stone for moved); removed parts appear only in the list, struck through. Each thread card carries a Replied, Resolved or No reply tag. Threads the agent resolved this round open the Resolved section automatically. The reviewer can hide the bars; the rows in the summary still scroll to their parts.

The header shows the round number. Pressing I'm done again resets the comparison: the next round compares against what the reviewer saw this time.

### 4. Pages that are not self-contained say so

The bridge reports resources that failed to load (an `error` event on an element with `src` or `href`, or a rejected `fetch`). The workspace shows one line naming them and saying the page may be incomplete. Roughdraft does not try to make multi-file sites, sibling modules or nested frames work.

## Consequences

- The agent carries part of the anchoring contract. An agent that ignores the guidance gets ADR 0005 behavior plus a nudge in the handoff, not something worse.
- A parent's fingerprint ignores its id-carrying children, so reordering a list doesn't mark the list changed. Each part's snapshot records its closest enclosing part instead, and the comparison reports a part as **moved** when it changed parents, or fell outside the longest run of its siblings that kept their old order. Swapping two steps marks one of them; moving a section marks the section, not every item inside it. A part whose own content also changed is reported as changed.
- An agent that reuses an id for something new will carry old comments onto it. The guidance says why not to; Roughdraft cannot detect it.
- The review file gains one top-level field. The format version stays 1; readers that ignore unknown fields are unaffected, and Roughdraft drops a malformed `lastReview` rather than refusing the file.
- Comments still pin to elements. A plan is mostly prose, and pinning a whole paragraph is coarser than the Markdown flow's text selection; `docs/qa/html-planning-loop.md` records how often that mattered in a real session (about one comment in four).

## What This Explicitly Does Not Mean

- Roughdraft does not require ids. Artifacts without them are reviewed exactly as in ADR 0005.
- Roughdraft does not diff the text of a part or show a before and after. It says which parts changed; the page shows what they say now.
- Markdown review, CriticMarkup and ADR 0002 are unchanged.
