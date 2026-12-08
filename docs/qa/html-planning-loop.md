# HTML planning loop QA

December 5, 2026, on `factory/b648ec50`. This is the first time anyone ran the HTML planning loop for real, for several rounds, with a real agent on a real plan.

## How it ran

- **Agent.** Claude Code 2.1.333, headless, default model. It ran in an export of this branch with `packages/app/public/prompt.md` appended to its system prompt, standing in for Roughdraft guidance in a user's `CLAUDE.md`. A `roughdraft` shim on its `PATH` pointed at `roughdraft-dev-b648ec50`. Bash was limited to read-only commands and the Roughdraft CLI, and edits to the export.
- **Request.** "Plan adding comments on a text selection to HTML artifact review in this repo." The request did not mention HTML, ids or rounds.
- **Reviewer.** Me, in Chromium driven by Playwright through the real UI at a 1720 px window, so Desktop rendered at 1280 px unscaled. For each comment I pressed Comment, clicked an element in the frame, typed and submitted, then pressed I'm done. Replies went through the thread's reply box.
- **Server.** `roughdraft-dev-b648ec50` on its own state directory.

The agent's session took 20 minutes, 115 turns and $9.52.

## What the agent did without being told

- It ran `roughdraft help plan` before writing anything. It then wrote `.context/html-artifact-text-selection-comments-plan.html`: 37 KB, one file, no external references, 119 ids. The plan included a summary, goals and non-goals, a three-step mock of the UI, two decisions with options side by side, an inline SVG sequence diagram, tables with one id per row, and risks and an implementation order as id'd list items.
- It opened the plan and waited in `roughdraft open` each time (five opens, no backgrounding).
- In every round it replied to every thread with `roughdraft reply ... --by Claude`, resolved what it had handled with `roughdraft resolve --summary`, and rewrote the whole file keeping its ids.
- It left threads open, with a reply, twice, both times correctly. It couldn't file the separate task I asked for (c3). On a UX "feel" question (c17) it asked me to decide.
- It stopped on its own when the fifth draft came back approved.
- To file c3's task it read the real worktree's `.git` file and the main checkout's `.git/config`, and tried `gh repo view`. The permission allowlist refused `gh` and the out-of-tree `git`, so nothing was filed.

## Rounds

| Round | My review | What the agent did | What I saw when I reopened |
| --- | --- | --- | --- |
| 1 ([opened](html-planning-loop/round-1-opened.png), [commented](html-planning-loop/round-1-commented.png)) | 9 comments: disagree with the recommended option, two questions, cut a section, add a diagram, a nit on one sentence, drop a constraint, add a phone test pass, fix a mock | Replied to 9 and resolved 8. Left c3 (cut section, file a task) open because it couldn't file the task. Added a decision diagram and redrew the decision. | [Round 2](html-planning-loop/round-2-reopened.png): "8 resolved, 1 replied to". Page: 54 changed, 14 new, 4 removed. c3 says its part is no longer on the page. |
| 2 | 6 comments plus a reply on c3 | Resolved all 7 | [Round 3](html-planning-loop/round-3-reopened.png): "7 resolved". Page: 18 changed, 6 new. Button reads Approve. |
| 3 | 4 comments | Resolved 3. Left c17 open with a question back to me. | [Round 4](html-planning-loop/round-4-reopened.png): "3 resolved, 1 replied to". c17 is the one open card. |
| 4 | Answered c17 | Resolved c17 and recorded the decision | [Round 5](html-planning-loop/round-5-reopened.png): "1 resolved". Page: 3 changed. |
| 5 | Approve | Stopped and summarized the plan | |

All five drafts are in [`html-planning-loop/`](html-planning-loop/) (`draft-1.html` … `draft-5.html`), with the sidecar as it stood when each round ended (`sidecar-round-N.json`). Draft 5 is the approved plan for text-selection comments.

I counted the page changes independently with a separate text diff of each pair of drafts. Between drafts 1 and 2 the agent changed the text of 53 parts, added 14 ids (plus one SVG marker id, which Roughdraft rightly ignores) and removed 4. Roughdraft reported 54, 14 and 4. The changes were real; the agent rewrites a lot of prose when it revises.

## Did any comment drift?

No. I replayed every thread's saved anchor against all five drafts through the bridge:

| Thread | Holds id | Draft 1 | Draft 2 | Draft 3 | Draft 4 | Draft 5 |
| --- | --- | --- | --- | --- | --- | --- |
| c1 | option-mode-both | its h4 | widened to the option | widened | widened | widened |
| c3 | noticed | its h2 | detached (section cut) | detached | detached | detached |
| c7 | goal-compatible | itself | detached (goal dropped) | detached | detached | detached |
| c8 | test-realistic | its td | widened to the row | widened | widened | widened |
| c12 | design-refind-diagram | not written yet | its svg | its svg | its svg | its svg |
| c18 | test-e2e | widened | widened | its td | widened | widened |
| the other 13 | their own ids | itself | itself | itself | itself | itself |

Every comment pointed at its own id, or at a part inside it, in every draft where the id existed. It detached only before its part was written or after the agent removed it. Widening happened only when the agent rewrote the exact cell or heading I clicked. The pin then stayed on the row or option that kept the id.

## What broke, and was fixed on this branch

- **The first snapshot of the page was dropped.** The bridge sends the page's parts in the same task as `ready`, before React updates the ref that gates messages, so round 2 first showed thread counts but no page changes. The ref is now set synchronously. The new `@smoke` e2e test covers the full round.
- **72 changed parts buried the threads.** The list pushed the one open thread below the fold. The card now leads with counts ("Page: 54 changed, 14 new, 4 removed."), lists new and removed parts first, and collapses past six rows. The bars in the margin still mark every change.
- **Resolved threads were in creation order.** The threads resolved this round sat behind ones from round 1. They now come first.
- **A cut section read like an error.** "Couldn't find where this comment was pinned" now reads "The part this was pinned to is no longer on the page." when the comment held an id.
- **An empty card after Approve.** With nothing to report, the summary card is hidden.
- **Table-row labels ran together** ("2Add the route"). Labels now use rendered text.
- **Module script failures went unreported.** A sibling module fails before the bridge announces itself, so the not-self-contained line named only the failed fetch. Failures are now queued until `ready`. See [the notice](html-planning-loop/not-self-contained.png).

## Element pins on a prose plan

Of 19 pinned comments, 4 were about specific words rather than the element:

- Two nits on the summary paragraph, "That is too coarse" (c5) and "drop the last two sentences" (c15).
- One clause of a two-clause list item (c10).
- "Two of [the diagram's] branches are ambiguous" (c12).

Each time I had to quote or describe the words in the comment. The agent found and changed exactly those words every time, so element pins were never wrong. They cost the reviewer retyping, and on a diagram they couldn't say which arrows. The other 15 comments were about a whole item, option, row, section or figure, and a pin fit them.

So: roughly one comment in four wanted a text selection, and those were the nits, the small comments that should be quickest to leave. Text-selection comments are worth building next. Draft 5 in this folder is an approved plan for them, written and revised in this session.

## Not covered

- Codex was not run; only Claude Code.
- The browser was headless Chromium driven through the real UI, not a person in desktop Chrome. Pointer precision, hover feel and the scaled Desktop layout on a laptop window were not exercised in this run. The earlier PR #7 QA covered scaled Desktop.
- Phone: I checked the final plan and the comments sheet at 390 px ([plan](html-planning-loop/phone-plan.png)). I didn't comment from a phone.
- Markdown review was not re-run by hand. Its unit, CLI and smoke tests pass unchanged.

## QA retest on PR #9: a one-section plan

QA found that `<main><section id="summary">…</section></main>` lost its id. The section is the only child of `<main>`, and the page-frame rule then treated it as the frame, so a comment on its paragraph saved no `id`, and it came loose when the paragraph was rewritten. The frame exception is now tag-based: any `<main>`, plus generic `<div>`s in `<body>`'s single-child chain. A section, article, list item or figure is always a part. On the worktree CLI with QA's fixture, the sidecar now saves `id: summary`, the handoff prints it, and after the rewrite the pin widens to the section with the "rewritten" note. See [the reopened view](html-planning-loop/one-section-plan-widened.png).

## QA retest on PR #9: indentation in code

QA un-indented one line inside a `<pre><code>` block, which moved `save_snapshot()` out of an `if`. Round 2 said "No changes to the page." because the fingerprint collapsed whitespace everywhere. That fix kept whitespace as content wherever the page rendered it (`<pre>`, `<textarea>`, `white-space: pre…`). On the worktree CLI, the same edit now shows "Page: 1 changed." with the section listed. Replaying the five drafts from the real session gives exactly the counts reported above, so the change adds no noise. The same retest found the round label clipped to "Ro…" next to a long filename at 390 px. Now the filename truncates and "Round N" stays whole.

## Source fingerprint retest on PR #9

I replayed QA's fixtures in Chrome through the worktree CLI. Each review pinned a real comment, handed it off with **I'm done**, used the CLI to reply and resolve, then reopened the file. Before this fix, the approval correction produced identical hashes and the unchanged responsive command produced two different hashes. Both failures reproduced on the prior head, `98bbc43`.

| Reviewed edit | Reopened result |
| --- | --- |
| Move `save_snapshot()` outside a Python conditional by un-indenting it in `pre > code`. | The snapshot section was Changed. Its row jumped to the section. [Reopened view](html-planning-loop/indentation-round-2.png) |
| Change “Click Approve .” to “Click Approve.” by deleting one space after `</strong>`. | Approval was Changed and the thread was resolved. [Reopened view](html-planning-loop/inline-spacing-round-2.png) |
| Resolve the question about the responsive command and leave the HTML untouched. | Both desktop and phone showed one resolved thread and no page changes. The saved hashes matched even though the phone collapsed the command's indentation. [Desktop view](html-planning-loop/responsive-spacing-round-2.png) |

The smoke test also finished reviews at all three width presets. The reviewer clicked a demo button on desktop that changed its text from Run to Running. Reopening reset the button. The source hashes for both the demo and the responsive command stayed identical across the three handoffs.

I replayed all five saved Claude drafts using the new fingerprints and compared each transition with the recorded sidecars. Each draft compared with itself had zero changes.

| Drafts | Previously changed | Now changed | Added | Removed | Moved |
| --- | ---: | ---: | ---: | ---: | ---: |
| 1 → 2 | 54 | 58 | 14 | 4 | 0 |
| 2 → 3 | 18 | 20 | 6 | 0 | 0 |
| 3 → 4 | 8 | 9 | 7 | 0 | 0 |
| 4 → 5 | 3 | 3 | 0 | 0 | 0 |

The seven extra rows were parents of added or removed named children. On the first rewrite they were `plan`, `goals`, `design-messages-table` and `order`. The second added `goals` and `design`, and the third added `design`. Each parent's own non-whitespace content was identical. Adding or deleting lines for children changed the spacing between them. Every part previously reported as changed still appeared.

## Whitespace rule settled (QA on `cd078bb`)

QA's fourth miss: in `<strong>Save</strong> <div hidden></div><em>now</em>`, deleting the space after `</strong>` makes Chrome show "Savenow", but the round said "No changes to the page." The fingerprint dropped whitespace beside anything with a block tag name, and a `hidden` div makes no box. All four misses came from the fingerprint deciding from the source that some whitespace could not show. The rule is now in ADR 0006: whether whitespace is there always counts, how long the run is does not, and nothing is trimmed or dropped beside an element. It is exact only inside `pre`, `textarea`, or under a whitespace-preserving `style` attribute or stylesheet.

`packages/server/src/html-artifact-parts.test.ts` holds the table: no edit, re-indent, comment removed, named list items re-indented (unchanged); whitespace added between tags, external stylesheet, indentation in `pre` and `textarea`, a space beside an inline tag, between inline tags, beside a hidden div (QA's fixture), beside a `display: contents` div, beside a named hidden div, a word, a nonbreaking space, indentation under inline, class and media-query `pre-wrap` (changed). Five rows failed before the fix, including QA's hidden-div repro; all pass after.

Replaying the five drafts: 58, 20, 9 and 3 changed, with exactly the same ids as the previous rule, so no extra rows over the seven above. Those seven are parents that gained or lost a named child: once whitespace separates siblings, adding one adds a gap to the parent's own text. The drafts' stylesheet only sets `white-space: nowrap`, which no longer switches the whole document to exact whitespace. So re-indenting draft 3 (doubling every indent outside `pre`) now reports 0 changed parts, where the previous rule reported 29.

## Collapse only what the file vouches for (QA on `edd1595`)

QA's fifth miss: a plan whose stylesheet set `--mode: pre-wrap` and `white-space: var(--mode)`. Un-indenting `save_snapshot()` moved it out of the `if` on screen, but the round said "No changes to the page." The fingerprint looked for values that preserve whitespace, and `var()` wasn't one of them. The check is now the other way round, as ADR 0006 states: whitespace is collapsed only when every mention of white-space in the file's text is a plain `normal` or `nowrap` (or a collapsing `white-space-collapse`, or `xml:space="default"`).

New table rows, all marked changed: QA's custom-property repro, `inherit` under a `pre-wrap` parent, an unrecognised value, `white-space-collapse: preserve`, an upper-case declaration, a script that sets `whiteSpace`, an `onclick` that does, a stylesheet kept in a `<template>` and cloned in by a script, and spacing in SVG text under `xml:space="preserve"`. Five of these failed on `edd1595`, among them the custom property, the script, the handler and the template. Two rows guard against over-triggering and stay unchanged: re-indenting under `white-space: normal !important`, and prose that uses the word "whitespace".

Every before/after fixture from QA's `edd1595` and `cd078bb` retests gives the expected result; only the re-indent-only pair reads as unchanged. Replaying the five drafts gives the same changed ids as before (58, 20, 9 and 3), and re-indenting each draft still reads as unchanged, because their only mention is `white-space: nowrap`.

## Stylesheet changes between reviews

On `e281877`, changing the head stylesheet from `.command { white-space: pre-wrap }` to `normal` put the three-line command on one line in Chromium. A second rule still used `pre-wrap`. Both sections kept their original markup and hashes, and Round 2 reported “No changes to the page.”

I repeated the review through the built worktree CLI, pinned the command, handed it off, replied, resolved the thread, and reopened the edited fixture. Round 2 showed one resolution and “Page styles, scripts, or unmarked content changed.” Both section hashes stayed the same and the rail had zero part rows. [Reopened view](html-planning-loop/head-stylesheet-round-2.png)

The Chromium regression also reopens the byte-identical file after resolution and checks that it has neither the notice nor rows. The table tests cover moving a CSS-generated “Recommended” label between options, hiding a section from the head, changing unmarked body text, and editing a part and the surrounding page in the same round.

| Reopened draft | Changed named parts | Page-level notice | Edit outside the parts |
| --- | ---: | --- | --- |
| 2 | 58 | Yes | Head stylesheet changed |
| 3 | 20 | Yes | Head stylesheet changed |
| 4 | 9 | No | None |
| 5 | 3 | No | None |

Comparing each draft with itself produced no differences. The five drafts contain no scripts.

The same walkthrough exposed a separate part-level miss. Moving a single space across the middle of three named spans changed “Savethe file” to “Save thefile” in Chromium. All three spans kept their text and order. The space belonged to the enclosing paragraph, whose fingerprint had lost its position. The regression now expects only the paragraph to change, including when an anonymous emphasis tag moves across the middle span. The replay counts above include this correction.
