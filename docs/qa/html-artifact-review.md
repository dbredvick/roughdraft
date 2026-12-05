# HTML artifact review QA

December 5, 2026. I opened scratch copies through the per-worktree CLI on macOS and used Chrome to review the artifacts. The follow-up includes individual pointer and keyboard checks for the card, form and disclosure flows, plus repeatable browser interactions for the file rewrite and resource comparisons. Direct Chrome baselines used a plain local HTTP server with the same scratch assets.

## What Drew can review today

| Artifact | Direct Chrome versus Roughdraft | Pin behavior after edits | What the agent received |
| --- | --- | --- | --- |
| **GradeGlide application brief** | All eight sibling Canvas screenshots decoded in both. The comparison preserved the original `screenshots/` folder. | The Course Selection image and Executive Summary pins survived reload. Changing the image markup detached that pin. Regenerating the page with the original image moved its pin to the new location and detached the removed heading. Deleting the image detached both. | One completion event with both note bodies and their original image and heading selectors. |
| **Austin Christmas Light Co editorial preview** | All six embedded photos decoded in both browsers on the 1.35 MB draft. The draft's own policy blocks added inline scripts, so I edited the scratch HTML directly. | The roofline photo and warm-white heading survived reload. Changing the heading text detached its pin. The same photo kept its pin in a new layout, then detached when deleted. | One completion event with the photo and heading notes, including the long image's fingerprint. |
| **Lighthouse mobile report** | The script-generated report and scores rendered in both. | The Tools SVG and score header survived reload. Editing the SVG markup detached its pin while the score header stayed attached. Regenerating without the Tools parent ID or score header detached both, even with the SVG carried into the new page. | The rewrite delivered both open notes and their selectors. The original full loop also delivered a Tools note and its reply after reopening. The stdio MCP read returned that saved thread. |
| **Friction Logged Northstar dashboard** | The direct copy ran the module with its sibling CSS and JS. Roughdraft loaded the styled shell, and Chrome blocked the module because the sandboxed frame has an opaque origin. The interactive dashboard could only be checked directly. | Shell pins stayed on the Team Overview SVG and the team name after reload. Changing the SVG markup detached its pin. In a regenerated shell carrying the original SVG, its pin returned and the removed team-name pin detached. Deleting the SVG detached both. | One completion event with both shell notes and their original selectors. |
| **Saved drew.tech “Why Next.js?” page** | The historical Next.js bundles were unavailable on both sides. I restored six original article images for the direct baseline. Seven of eight images decoded directly, and one of eight decoded in Roughdraft, where the root-relative image URLs went to the app origin. | The title and first section heading survived reload. Editing the title detached its pin and the first section pin stayed. The regenerated page dropped both ancestor IDs, so both detached even with the original title text copied into the new layout. Both stayed detached after deletion. | One completion event with both notes and their original selectors. |
| **Dark stress dashboard** | JavaScript, canvas, SVG, sticky controls, the table, modal and child frame rendered. Chrome rejected an empty required field. Typing a value and pressing Enter ran the artifact's handler and displayed “Validated locally.” The child frame rendered, with comment picking limited to the outer artifact. | The field and the open disclosure paragraph accepted pins. Collapsing hid the paragraph pin and kept its thread attached. Reopening restored it. Changing the field label and paragraph text kept both pins by their existing names or IDs. Regenerating with the same named input kept its pin and detached the removed disclosure paragraph. | One completion event with the two notes and selectors `input[name="label"]` and `#nested`. The earlier dashboard rewrite also delivered all six open chart, table, sticky-control, modal and list threads. |
| **Paired card reproduction** | Two identical **Details** buttons under separately identified cards both accepted pins. | Reorder kept each pin in its card. Deleting North detached its note and left South's pin in place. Before the fix, the original North pin landed on South after deletion. | One completion event with both original card selectors and note bodies. |

I also loaded a Google Fonts Space Mono face and a public drew.tech image in the same scratch page, directly and in Roughdraft. Both browsers reported the face as loaded and decoded the image at its 700 px natural width. The relative-image results above show why the path style still matters.

The handoffs included detached feedback as open threads with the saved anchor and its original selector. The browser rail showed the detached state. The CLI payload preserved the note for the agent even after its target was gone.

## Earlier full-loop checks

- The Lighthouse thread and reply survived refresh, closing and reopening the review, and the 375 px comments sheet. Resolve and reopen worked. Reopening with feedback while the CLI waited showed **I'm done**, and submitting displayed **Sent**. See the [thread and reply](html-artifact-review/lighthouse-thread.png) and [sent handoff](html-artifact-review/lighthouse-sent.png).
- Removing the blue SVG segment in the dark dashboard originally moved its pin to green. The rebuild detached it. Hiding the table tab kept the thread in the rail and restored the pin when the tab reopened. Reordering the list kept its pin on Gamma. A whole-file rewrite kept the sticky button and Gamma and detached four removed targets. See the [wrong SVG pin](html-artifact-review/wrong-svg-pin.png) and [detached state](html-artifact-review/detached-svg-pin.png).
- The editorial draft supported creating and deleting a pin at narrow width. With three tabs on the same local origin, the last frame request stalled until I closed a tab.
- The repository README opened in Markdown mode. Its overall note appeared in both the CLI handoff and the scratch README's YAML endmatter.

Self-contained reports and pages with sibling images are usable for review. The Northstar dashboard needs its scripts to run before its working UI can be reviewed. Saved pages with root-relative resources need those dependencies packaged with the artifact. A hint for temporarily hidden targets and a more visible explanation of blocked module loads would make these states easier to diagnose. See [ADR 0005](../adr/0005-html-artifact-review.md).

Follow-up screenshots, browser observations and CLI receipts are in `~/.factory/runs/f1510fbb/design/review-followup/evidence/` on the QA machine. The first run's screenshots are in `~/.factory/runs/f1510fbb/screenshots/`.

## PR #7 upgrade check

I reopened the same Austin Christmas Light Co draft and v1 sidecar used in the PR #7 failure. The photo rendered on both builds. Commit `c31b0e9` showed the thread as detached because its saved markup stopped at 1,000 characters and the sidecar predated fingerprints. The rebuilt work branch put Comment 1 back on the first warm-white roofline photo after reload. The width note restored the original 466 px frame, and clicking the pin in a 375 px browser viewport opened the same thread in the comments sheet.

With the review open, I swapped the first two figures on disk. The first photo changed, the legacy pin detached, and the rail kept the thread. **I'm done** showed **Sent** and the waiting worktree CLI received the comment, its original image selector and the 466 px capture width. Restoring the original bytes brought the pin back. SHA-256 matched the original for both the HTML and its sidecar after the run. The stdio MCP read returned the same saved feedback.

Legacy pins with truncated markup can recover when their saved position and prefix match. The old sidecar has too little information to distinguish a replacement at that position with the same saved prefix. New pins on long elements compare full-markup fingerprints. In `~/.factory/runs/f1510fbb/qa-evidence/`, compare `editorial-pr7-detached.jpg`, `editorial-fixed-pin.jpg`, and `editorial-fixed-detached-after-reorder.jpg`. The CLI receipt is `editorial-fixed-cli.log`. This follow-up used the editorial artifact and the browser suite. The other real-artifact results above are from the earlier QA pass.

## Repeated controls without IDs

On `03abac0`, I opened the North and South card fixture with the worktree CLI, pressed `C`, clicked North’s **Details** button, and saved a note. The pin detached immediately. Removing North from the file put [Comment 1 on South](html-artifact-review/repeated-controls-wrong-target.png). The buttons and their footers were identical. Only the card headings differed.

On the rebuilt branch with fork main at `5fd03f5`, I pinned both buttons at Tablet width and reloaded. Both pins stayed on their cards when I switched to scaled Desktop and reversed the cards on disk. Removing North at the Mobile preset detached Comment 1 and left Comment 2 on South. At a 375 px viewport, the sheet showed both threads. **I'm done** showed **Sent** and `open --json` returned both notes, their original selectors, separate card context and the 820 px capture width. The stdio MCP read returned the same context. See [the reordered cards](html-artifact-review/repeated-controls-reordered.png) and [North detached after deletion](html-artifact-review/repeated-controls-detached.png).

I rechecked the legacy roofline photo at all three presets and after reload. Its note reached the waiting CLI with the original 466 px capture width, and the HTML and sidecar checksums matched before and after. On the Lighthouse report, I picked the Tools SVG path with the pointer, replied, resolved, reopened and reloaded. **I'm done** showed **Sent**, and the CLI received the note, reply and SVG selector. The scratch README also delivered its overall comment and saved it in YAML endmatter. The broader artifact and resource matrix above comes from the earlier QA passes. The before-fix screenshot, Lighthouse screenshots and CLI receipts are in `~/.factory/runs/f1510fbb/qa-evidence/`.

## Legacy sidecar and identical-card replay

- **Legacy North and South cards.** I copied `legacy-labeled.html` and its v1 sidecar from `~/.factory/runs/f1510fbb/qa-evidence/` and opened them through `roughdraft-dev-f1510fbb`. The note stayed on North’s **Details** button at Desktop (61% scale), Tablet and Mobile, and after a Chrome reload. Both files matched their originals after the upgrade replay. I then deleted North from the scratch HTML. The rail reported a detached note, South had no pin, and the sidecar still matched the original. See [the v1 pin at scaled Desktop](html-artifact-review/legacy-card-attached.png) and [the detached note after deletion](html-artifact-review/legacy-card-detached.png).
- **Two identical Service cards.** In Chrome I pressed `C`, switched to Mobile, clicked the first **Details** button and submitted a note with the keyboard and pointer. After reload the pin sat on the first card at scaled Desktop and showed its original 390 px capture width. Deleting the first card detached the note and left the surviving card without a pin. **I'm done** showed **Sent**. The waiting `open --json` command and the stdio MCP read returned the note, its original selector and viewport, and the two matches recorded at capture. See [the new pin after reload](html-artifact-review/identical-card-reloaded.png).

A v1 sidecar lacks the neighboring evidence needed to follow an unkeyed control to a new position. The legacy North note detaches when the matching branch collapses to one card. A same-position replacement with the same saved evidence can still look unchanged to that older sidecar. New captures detect changes in the number of matching controls, including deletion from three identical cards to two. A byte-identical swap with the same membership count has no observable identity for a positional pin to follow.

## Pins on interactive controls

- **Disclosure toggle.** On `e34920e`, I pinned **Show details** at Mobile width. Pressing Enter after leaving comment mode opened the panel, changed the button to **Hide details**, and detached the pin. On the rebuild the pin stayed on the same button. I replied, resolved and reopened the thread while the panel stayed open, then switched to 61% Desktop and Tablet. The pin followed the button. **I'm done** showed **Sent** and the waiting `open --json` returned the note, reply, original **Show details** selector and 390 px capture width. See [the detached pin before the fix](html-artifact-review/live-toggle-before.png), [the attached pin after the fix](html-artifact-review/live-toggle-after.png) and [the completed handoff](html-artifact-review/live-toggle-sent.png).
- **North removed, South enabled.** I pinned North's **Details** button on a scratch copy, then rewrote the file to remove North and enable South. On `e34920e`, the pin landed on South. On the rebuild South had no pin, and North's detached thread stayed in the rail. **I'm done** delivered the note and North's original card context to the CLI. The stdio MCP read returned the same anchor and note. See [the misplaced pin](html-artifact-review/enabled-lookalike-before.png) and [the detached thread](html-artifact-review/enabled-lookalike-after.png).
- **Legacy compatibility.** I reopened the v1 North card and the 1.35 MB Austin Christmas Light Co editorial with their existing sidecars. The North button and the roofline photo kept their pins after reload. The photo also kept its pin through Desktop, Tablet and Mobile. At a 375 px browser viewport the comments sheet showed the same note, and the CLI handoff kept its original 466 px capture width. The HTML and sidecars matched their original checksums.

A widget that replaces its pinned DOM node in the current frame leaves a detached thread. A frame reload uses the sidecar evidence again. Across reloads, a replacement that copies all recorded evidence can be indistinguishable from the original control. The broader resource and interaction matrix above comes from the earlier QA passes.

## Checks

- `pnpm check` passed lint, selector checks, 432 unit and integration tests, and the build after merging fork main at `5fd03f5`.
- `pnpm test:e2e packages/app/e2e/html-artifact-review.spec.ts --workers=1` passed 11 Chromium cases, including the repeated footer buttons, upgrade from a v1 sidecar, disclosure collapse and reopen, and scaled Desktop and phone layouts.
- `pnpm test:smoke --workers=1` passed 14 cases, including Markdown save and handoff.
- `pnpm test:coverage` passed on a standalone rerun. The run alongside two browser suites hit a five-second timeout in the homepage clipboard test.

The final anchor replay added a table of saved evidence and rewrites to `test/html-artifact-bridge.test.ts`. Its 68 tests passed. `pnpm check` passed lint, selector checks, 482 tests, typechecking and build. The HTML Chromium suite passed all 12 cases, including a real sidecar reload and deletion of the middle of three identical cards. The smoke suite passed all 14 cases, including Markdown review handoff, and `pnpm test:coverage` passed. The broader artifact matrix above comes from the earlier hands-on passes.

The interactive-control replay expanded the bridge matrix to 73 cases. It covers a surviving control that becomes enabled or changes its label to match the deleted target. The 13-case HTML Chromium suite exercises both the live label change and replacement of that node with identical markup. `pnpm check` passed 487 tests, lint, selector checks, typechecking and build. `pnpm test:smoke --workers=1` passed all 14 cases, and `pnpm test:coverage` passed.

## Try it locally

Run this in a checkout containing the change. Copy the artifact and its sibling assets into a scratch directory first.

```bash
pnpm run setup
worktree_name="$(basename "$(git rev-parse --show-toplevel)")"
"$HOME/.local/bin/roughdraft-dev-$worktree_name" open /absolute/path/to/copied-artifact.html
```

Choose **Comment** or press `C`, click an element, and save a comment. Edit the scratch file while the review is open, then click **I'm done** and read the note and selector in the terminal.
