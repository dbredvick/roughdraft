# HTML artifact review QA

December 5, 2026. Tested fork main at `78bf65f` and a rebuilt worktree on macOS. The worktree CLI ran the built app on localhost. Browser evidence came from individual pointer and keyboard actions in an isolated Chrome DevTools session. Source artifacts stayed in place and review state went beside scratch copies.

## Findings and evidence

- **Wrong SVG pin after deletion.** On a dark, script-driven dashboard, choose Comment and click the blue SVG segment. Save a note, then remove the blue `<path>` from disk. On main, pin 1 moved onto the green segment, whose position now matched the previous selector. On the rebuild, pin 1 disappeared and the note remained in the rail marked detached. The tests also cover moved SVG paths, same-label buttons in reordered cards, removal of a repeated button's original card, and a duplicated stable ID.
- **Misleading handoff after reopening.** Open a saved Lighthouse report through the CLI, pin feedback to its tools button, reply, then reload while the CLI is still watching. Main showed **Approve** with open feedback. The rebuild showed **I'm done** on reopen. Clicking it showed **Sent** and returned one `review.completed` event with the open thread, its SVG selector and its reply. `roughdraft_get_pending_feedback` over stdio returned the same saved thread.
- The Lighthouse report rendered its own script-generated layout. Resolve and reopen worked, and the thread and reply survived refresh, close and reopen, and the 375 px comments sheet.
- A 1.35 MB saved editorial page rendered its embedded photos. I pinned a heading at narrow width, opened the sheet, and deleted that thread. The first stricter matcher exposed a second case: a photo of about 251 KB in DOM markup detached immediately because the saved HTML preview stopped at 1,000 characters. With a fingerprint of the full markup, a new pin stayed on the image through reload and went to the CLI. Screenshots `10` and `11` capture the two states. Three tabs on the same local origin left the last frame request pending until I closed a tab. The request then completed. That points to local HTTP connection contention across event streams. I would prioritize tab loading if multiple open reviews are a common workflow.
- The existing Friction Logged Northstar dashboard rendered its projects and navigation when served directly over localhost. In Roughdraft, the shell loaded and the entry module was blocked by the opaque-origin CORS policy. This confirms the multi-file limitation described in ADR 0005. Screenshots `08` and `09` show both versions.
- The dark dashboard rendered its JS-generated status, canvas, SVG, table, disclosure, form and nested frame. I pinned its sticky button, canvas, SVG mark, table cell, list item and native modal content. Closing the table tab left a focusable pin clipped at `(0, 0)` on main. The fixed app kept the thread in the rail, removed the pin from the accessibility tree, and restored the pin when the tab reopened. A text edit to the sticky button kept the pin by ID. Reordering the list kept the pin on Gamma. After a full rewrite, the button and Gamma stayed anchored and the four removed elements detached. The CLI still received all six open threads. Screenshots `12` through `14` show these states. Clicking inside the nested frame in Comment mode produced no composer. Form and disclosure controls were present, with their full review flows unverified.
- The GradeGlide application brief opened and delivered its Executive Summary pin to the CLI. The relative Canvas screenshots were left out of the scratch copy, so image fidelity in that brief was outside this check.
- The repository README opened in Markdown mode with its existing review rail. I entered an overall note and used the primary handoff button. The CLI returned the note and it appeared in the scratch README’s YAML endmatter.

The [wrong SVG pin](html-artifact-review/wrong-svg-pin.png) and the [detached state after the fix](html-artifact-review/detached-svg-pin.png) show the same comment. The Lighthouse loop shows its [thread and reply](html-artifact-review/lighthouse-thread.png) and the [sent handoff](html-artifact-review/lighthouse-sent.png).

All screenshots from the run are in `~/.factory/runs/f1510fbb/screenshots/`. `01`, `04`, `06` and `07` show the Lighthouse loop. `02`, `03` and `05` show the wrong SVG pin before the fix and the detached state after it.

## Product judgment

The one-artifact workflow is useful on self-contained pages. The desktop Comment control, highlight, and numbered pins make the next step clear. The narrow sheet kept the report readable. I would give the thread a short hint when its target is hidden by the artifact. I would also surface a helpful explanation when the artifact needs sibling modules or embedded frames, before deciding whether to support those as comment targets. Sibling module, font and fetch restrictions are recorded in ADR 0005. External resources and full rewrites across the whole sample set still need coverage.

## Checks

- `pnpm check` passed lint, selector checks, RFM tests and app tests. The existing Markdown local-assets server test returned 404 under the factory dot-directory. Its fix already has a Board task.
- `pnpm build` passed. The focused bridge, workspace and message protocol tests passed (27 tests). The HTML routes, sidecar and MCP tests passed (22 tests).
- `pnpm test:e2e packages/app/e2e/html-artifact-review.spec.ts --workers=2` passed all six cases. The navigation test now waits for the saved comment to appear before reading the sidecar, after a run caught it reading before the request finished.
- `pnpm test:smoke --workers=1` passed all 13. An earlier two-worker run passed 12, with the known Markdown rail animation flake already tracked on the Board.

## Try it locally

Run this in a checkout containing this change. Substitute the path to a disposable copy of an artifact.

```bash
cd ~/Source/personal/roughdraft
pnpm run setup
"$HOME/.local/bin/roughdraft-dev-roughdraft" open /absolute/path/to/copied-artifact.html
```

Choose **Comment** or press `C`, click an element, and save a comment. Reload the browser while the terminal waits, click **I'm done**, then read the selector and comment in the terminal.
