# 0005: HTML Artifact Review

## Context

Agents increasingly hand people single-file HTML artifacts: reports, dashboards, mockups, one-page tools. Reviewing one today means screenshotting it and describing what to change in chat. Roughdraft already owns the review loop for Markdown (open, comment, Done Reviewing, agent picks it up); this extends that loop to HTML artifacts.

What "review" means is different here. The artifact has to be seen as it really renders, with its own CSS and scripts running, and the reviewer points at parts of the page, the way Vercel preview comments work. Nobody is editing the HTML text in Roughdraft. Two earlier upstream attempts (Lex-Inc/roughdraft#88 and #101, both closed by their authors) treated HTML as a document to edit in the rich-text editor, sanitized away scripts, and stored comments as markup inside the file. That fits HTML-as-document, not HTML-as-artifact.

Three questions shape the design: where comments live, what happens to a comment when the agent rewrites the page, and how agent-written scripts are kept away from the local file API.

## Decision

### 1. Comments live in a sidecar file next to the artifact

`report.html` gets `report.html.roughdraft.json` in the same directory. Roughdraft never writes the `.html` file.

```json
{
  "format": "roughdraft-html-review",
  "version": 1,
  "artifact": "report.html",
  "lastIds": { "thread": 1, "reply": 1 },
  "threads": [
    {
      "id": "c1",
      "body": "Make this the primary action",
      "by": "user",
      "at": "2026-12-05T12:00:00.000Z",
      "status": "open",
      "anchor": {
        "selector": "body > main > section:nth-of-type(1) > article:nth-of-type(2) > button",
        "tag": "button",
        "text": "Choose Pro",
        "html": "<button type=\"button\">Choose Pro</button>",
        "rect": { "x": 432, "y": 386, "width": 256, "height": 42 },
        "viewport": { "width": 1070, "height": 822 },
        "point": { "x": 0.6, "y": 0.4 }
      },
      "replies": [
        { "id": "r1", "body": "Done, it uses the accent fill now.", "by": "AI", "at": "2026-12-05T12:09:00.000Z" }
      ]
    }
  ]
}
```

- A thread is a root comment plus its replies. Replies are nested, so a reply cannot outlive or lose its thread. Resolution is a property of the thread (`status`, plus `resolvedAt`, `resolvedBy`, optional `resolution`).
- `anchor` is what the browser saw when the comment was made: a CSS selector (an id or stable attribute when there is one, otherwise a structural path rooted at the nearest unique id or `<body>`), the element's tag, its visible text (first 500 characters), its opening HTML (first 1,000 characters), its box in page coordinates, the viewport size, and where inside the box the reviewer clicked. Selector, tag and text are for finding the element; html is for grepping the source; rect and viewport say where on the page it was.
- `anchor: null` is a comment on the whole page. The overall comment from Done Reviewing is stored this way.
- Ids are `c1, c2…` for threads and `r1, r2…` for replies. `lastIds` records the highest of each ever issued, so deleting a thread (even the newest) retires its ids: an agent acting on an id it was handed earlier can never reach an unrelated, newer thread. New ids also go above any id an agent wrote into the file by hand.
- Every change is one read-modify-rename done under a lock file (`report.html.roughdraft.json.lock`, created exclusively, removed when done; one older than 10 seconds is treated as left by a crashed writer). The Roughdraft server and an agent's MCP process are separate writers, and without the lock one could silently drop the other's comment, reply or resolution. The atomic rename means readers always see a complete file. A sidecar Roughdraft cannot parse is reported, never overwritten.

Why a sidecar and not markup inside the HTML, given ADR 0002 prefers no sidecar files:

- **The agent rewrites artifacts wholesale.** A Markdown review is a conversation inside a document both sides edit in place. An HTML artifact is usually regenerated from scratch, so any comment stored in it would be silently deleted by the very edit that responds to it. That is exactly the failure this feature must not have.
- **One owner per file.** The agent owns the artifact, Roughdraft owns the sidecar. Nobody races anyone for the same bytes, and Roughdraft never has to round-trip HTML it did not write (byte stability for arbitrary HTML is a far harder promise than ADR 0003 makes for Markdown).
- **Rendering stays faithful.** Hidden elements, comment nodes or a JSON `<script>` all show up in the artifact's own DOM, where its scripts and selectors can trip over them.
- It is still the file on disk that is the source of truth: plain JSON beside the artifact, readable and editable by an agent with no Roughdraft running, diffable, and committed or ignored like any other file. It is not a database (ADR 0001, 0004).

ADR 0002 is unchanged for Markdown. This decision applies only to `.html`/`.htm` files.

### 2. Pins track live elements and use saved anchors when the frame reloads

Once a thread is attached to an element in the current document, the bridge follows that DOM node through changes to its text, attributes, position and visibility. Replies and resolve or reopen actions keep the association. Removing the node leaves a detached thread even if a different node has identical markup.

Loading the frame again creates a new document. The bridge uses the saved anchor to find the element:

1. A stable selector, such as an ID or a stable attribute, must still uniquely identify an element of the original tag. It survives edits to the element's text.
2. A structural anchor searches within its saved ancestor ID, or throughout the artifact if there is no ancestor ID. It checks the element's tag, saved text and markup. New anchors store a full-markup fingerprint when the markup exceeds the saved preview. Older anchors can check the prefix they captured.
3. New structural anchors compare nearby context against other elements of the same tag, including controls whose markup or labels currently differ. They save a distinguishing ancestor when the text outside the control separates its placement from its peers. This keeps a pin in its original card when another card's button acquires the same markup. Shared text and markup also prompt the bridge to save parent text. A unique match can move. When multiple controls still match, the structural selector breaks the tie if the saved count and position agree.
4. Older sidecars with markup and no capture context use the original structural selector. The candidate must still satisfy the saved evidence and generate the same selector. For example, CSS `:nth-of-type(1)` still queries a surviving card after its sibling is removed, but Roughdraft no longer generates that indexed segment for a singleton. The older pin detaches in that case. Rewrites that preserve every saved signal, including the position, remain indistinguishable from the original render.

An element that is still on the page but not laid out (`display: none`) is reported as hidden rather than lost. That is the normal state of a comment made at another frame width: the reviewer can switch the frame between desktop (1280px), tablet (820px) and phone (390px) widths, and a phone-only menu does not exist on the desktop layout. The card says which width the comment was made at whenever it differs from the width the frame is rendered at now (in pixels, since any difference can cross one of the artifact's own breakpoints). Clicking it restores that exact width. When the stage is narrower than the chosen width, the frame is still laid out at that width (`window.innerWidth` matches the preset) and scaled down with a CSS transform, because a 1280px "Desktop" capped at a ~1000px laptop stage would fall into the artifact's own tablet breakpoint. The bridge keeps reporting rects in artifact pixels; the app multiplies them by the scale before drawing hovers, pins and the composer. Only windows too narrow for the width picker (under 768px) fit the frame to the screen at actual size, and there the note says how much fits instead. A comment being written keeps its text and its composer if a width change hides its element. The handoff already carries `viewport`; the terminal output prints its width.

ADR 0006 puts agent-written ids ahead of this evidence matching: a comment made on or inside an element with an id holds on to that id, and the steps above remain the fallback for comments without one.

A comment that lost its anchor stays in the rail with a warning that the element is no longer on the page, has no pin, and is still handed to the agent with everything that was captured. Only the reviewer resolving or deleting it removes it from the agent's feedback.

The server cannot re-find anchors itself: artifacts often build their DOM with scripts, so only a browser rendering the page knows what is there. The handoff therefore carries the captured anchor, not a live status.

### 3. Artifacts run sandboxed with an opaque origin

The local server reads and writes files by absolute path for whoever calls it, so agent-written scripts must not run with Roughdraft's origin.

- The artifact is served from `/api/html-artifact/frame/<base64url(dir)>/<path>` so relative URLs (images, stylesheets, scripts beside it) resolve inside the artifact's own directory. Only files inside that directory tree are served, and never a dotfile.
- Every response from that route carries `Content-Security-Policy: sandbox allow-scripts allow-forms allow-modals allow-popups allow-downloads`, and the iframe has the same `sandbox` attribute. Neither includes `allow-same-origin`, so the artifact runs with an opaque origin even if it is opened directly in a tab: it cannot read Roughdraft's DOM, cookies or storage, and the browser will not let it read any API response.
- Every request from an opaque-origin document carries `Origin: null`. The API rejects those with 403 before any route runs. That closes the remaining gap, requests the browser sends without letting the page read the reply (a no-cors `fetch` or a form POST), and also covers anything an artifact opens or navigates to, since popups and navigations inherit the sandbox.
- `Referrer-Policy: no-referrer` keeps local paths out of requests the artifact makes to CDNs.

Element picking, the hover highlight and pin positions cross that boundary by `postMessage`. The server injects a small bridge script (`packages/server/bridge/html-artifact-bridge.js`) at the top of `<head>`. It reports the element under the pointer, the element clicked in comment mode (swallowing the click so the artifact does not react), and the current boxes of the elements comments are pinned to, on scroll, resize, DOM mutation and every half second for animations. The highlight, pins and composer are drawn by Roughdraft above the frame, so they look like Roughdraft and use a yellow-plus-dark-hairline treatment that reads on light and dark pages.

Artifact scripts share the bridge's realm and can forge its messages. Roughdraft only accepts messages whose `source` is its own frame window, validates every field, and never sends comment text into the frame. A forged message can at most misplace a highlight or open a composer the reviewer did not ask for; nothing is saved unless the reviewer types and submits.

Review is bound to the document that was opened. The bridge opens links to other documents in a new tab instead of in the frame, and reports which page it loaded and when it is about to leave. If the frame ends up on any other page anyway (a script navigation, a form post, a page without the bridge), Roughdraft pauses review: comment mode turns off, pins and highlights clear, picks are ignored, Done Reviewing is disabled, and a banner offers to go back. A half-written comment stays in its composer with the element it was started on, since the page decides when it leaves and can't be allowed to take the reviewer's words with it. For the same reason Escape from inside the frame closes only an empty composer. A comment can therefore never be saved against the wrong page.

Done Reviewing sends the version the frame reported when it loaded, never the one the API last returned. After a rewrite the two differ until the new page is on screen, and sending the newer one would approve a draft nobody had seen. The control stays disabled until the frame has announced itself, a line says so when that takes more than two seconds, and a review stops if the page reloads before it is sent.

Because opaque-origin documents throw on `localStorage`, the bridge gives artifacts an in-memory stand-in so pages that remember a theme or tab still load.

How this is tested:

- `packages/server/src/html-artifact.test.ts` asserts the sandbox CSP (and the absence of `allow-same-origin`) on the artifact and its assets, that dotfiles and paths outside the artifact directory 404, and that `Origin: null` requests to read a Markdown file, write one, create a comment, read `/api/files` or fire Done Reviewing are all refused, leaving disk unchanged.
- `packages/app/e2e/html-artifact-review.spec.ts` opens a hostile artifact in real Chromium whose script tries to fetch a secret Markdown file through the API, forge a comment with a no-cors POST, read `window.parent.document`, and read cookies. It asserts each attempt failed inside the frame, the secret never reached the page, and no sidecar was written.

### 4. Same handoff as Markdown

Done Reviewing on an artifact emits the same `review.completed` event through `roughdraft open`/`watch` and the MCP watch tool. HTML events add `format: "html-artifact"`, `reviewPath`, and `feedback`: the open threads, each with its `element` (the anchor above, or `null` for the whole page) and replies. Human-readable `roughdraft open` output prints each open comment with its tag, text and selector (a comment on selected words leads with the words; see section 5). Since 2026-12-29 Markdown events carry `feedback` too, as the open items of the review index, and the command prints them the same way. The MCP tools accept `.html` paths: pending feedback and the review index read the sidecar; reply and resolve write it.

### 5. Comments on selected words (clarification, 2026-12-05)

A comment can be about a span of words rather than a whole element. This extends sections 1 to 3 and reverses nothing in them.

- **Anchor.** A selection is saved as an ordinary element anchor (the smallest element holding the whole selection, with everything section 1 records) plus an optional `quote`: `{ exact, prefix, suffix, start, truncated? }`, shaped like the W3C text quote selector. `exact` is the visible selected text with whitespace collapsed (text inside a hidden element in the selection is left out, since the reviewer never saw it); `prefix` and `suffix` are a little of the element's text on either side, kept exactly as it reads; `start` is a last tie-breaker; `repeated` records that the words occurred more than once in the element when quoted. Long selections keep their opening and set `truncated`; every layer clamps with a plain slice, never an ellipsis, so the saved words can match again. A malformed quote is dropped and the comment kept. The format stays version 1.
- **Following a rewrite.** The element is found by the rules in section 2 and ADR 0006, unchanged. The words are then looked for only inside that element, or inside the element with the comment's `id` when the part itself was rewritten, never elsewhere on the page. Comparison folds whitespace, typographic quotes and apostrophes, dashes and the ellipsis character; letters, case and wording must match. A selection of whole words only matches whole words ("Pro" never matches the start of "Proxy"). Words that were unique when quoted and still are need no more proof, so they are found after moving to a new place with new text around them. Otherwise (they were `repeated`, or now occur more than once) the saved text on one side must still border them in full, reaching the element's edge if it did before; a single look-alike surviving a rewrite is never taken for the reviewer's words. When that cannot decide, the words count as lost. Visible text is searched first, then all of it, so words inside a closed disclosure are found and reported hidden. Found: the words are highlighted, even if the text around them or the markup under the id changed. Not found: the pin falls back to the element and the card says the words were rewritten. Element gone: the comment detaches as any comment does, and keeps its quote.
- **The bridge.** Section 3's bridge gains two jobs. It reports the text the reviewer selects outside comment mode (once the selection settles; not for touch, inputs or editable regions; not again after a copy) and forwards a plain C while a selection exists. In comment mode it still swallows every press, and builds the selection itself from the caret under the pointer: a drag across words quotes them, and the second press of a double-click quotes the word under it. Preventing `pointerdown` also stops the browser from sending `mousedown` and `mouseup`, so this runs on pointer events. Pressing C reads the live selection, so the quote and its highlight always describe the same words, and it takes precedence over any other use of C. Highlights and margin pins are drawn by Roughdraft above the frame, like pins; the artifact is never edited. Pins that would overlap (two quotes on one line) share one control with a number per comment.
- **Handoff.** `element.quote` reaches the agent through `--json`, the watch event and the MCP tools without new plumbing. Terminal output leads a quoted comment with the words and moves the element to an `in:` line.

Quoting by touch is not offered: on a phone, comment mode stays tap-to-pick, and a touch selection shows no Comment button. Quotes made elsewhere still render on a phone.

## Consequences

- Agents get a second, simpler feedback format: plain JSON instead of CriticMarkup. Setup docs and `roughdraft help html` describe it.
- Moving or renaming an artifact leaves its sidecar behind unless both move together.
- The lock serializes writers on one machine through the filesystem. It is not designed for sidecars on network filesystems with weak exclusive-create semantics.
- Artifacts cannot read sibling files with `fetch`, load sibling ES modules or fonts (all CORS requests from an opaque origin), or use real `localStorage`. Inline code, classic scripts, stylesheets, images and anything from a CDN work. Single-file artifacts, the common case, are unaffected.
- HTML artifacts need the local server. Remote document mode (`ROUGHDRAFT_HOST`) refuses them with a clear message.

## What This Explicitly Does Not Mean

- Roughdraft does not edit HTML, sanitize it, or offer text suggestions inside an artifact.
- The sidecar is not a general metadata store for other file types, and Markdown files keep their review state in the Markdown (ADR 0002).
- The bridge is not an API for artifacts; nothing an artifact does through it is trusted.
