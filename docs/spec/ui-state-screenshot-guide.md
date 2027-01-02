# Roughdraft UI State Screenshot Guide
This file is a reusable checklist for capturing Roughdraft's major UI states. It is meant to support periodic visual review, not to replace automated tests.
## Screenshot Folder Convention
Put each run in a timestamped directory:

```bash
mkdir -p .context/ui-state-screenshots/$(date +%Y%m%d-%H%M%S)
```

Use filenames that sort by product area, viewport, and state:

```text
01-home-desktop.png
01-home-mobile.png
02-home-install-dialog.png
03-home-workflow-stage-1.png
04-preview-rich-review-rail.png
```
## Starting The App
For route-only states, the Vite app is enough:

```bash
pnpm --filter @roughdraft/app dev -- --host 127.0.0.1 --port 5173
```

Useful URLs:

```text
http://127.0.0.1:5173/
http://127.0.0.1:5173/roughdraft-flavored-markdown
http://127.0.0.1:5173/preview
http://127.0.0.1:5173/preview?editor=code
http://127.0.0.1:5173/preview?editor=rich-text
```

For local file backend states, use the worktree-specific CLI wrapper:

```bash
worktree_root="$(git rev-parse --show-toplevel)"
worktree_name="$(basename "$worktree_root")"
roughdraft_cmd="roughdraft-dev-$worktree_name"

command -v "$roughdraft_cmd" >/dev/null || pnpm dev:install-cli
"$roughdraft_cmd" start
"$roughdraft_cmd" open "$worktree_root/.context/ui-state-fixtures/review.md" --print-url --no-open --no-watch
```
## Fixture Documents
Create these under `.context/ui-state-fixtures/` when a capture run needs stable local-file states.
### Plain Document
```markdown
# Plain document
Paragraph with **bold**, [link](https://example.com), `inline code`, [`linked code`](https://example.com/code), and a [![badge](./badge.svg)](https://example.com/badge) in the line.

- [ ] Task
- [x] Done

| Area | Status |
| --- | --- |
| Intro | Draft |
```
### Review Document
```markdown
# Review document {==Select this sentence==}{>>Root comment<<}{#root} This sentence includes {++clearer wording++}{#s1}. Replace {~~old phrase~>new phrase~~}{#s2} and remove {--dead text--}{#s3}.

---
comments:
  root:
    by: Nora
    at: "2026-04-28T12:00:00.000Z"
  child:
    body: Nested reply
    by: AI
    at: "2026-04-28T12:01:00.000Z"
    re: root
  c1:
    body: Looks good.
    by: Nora
    at: "2026-04-28T12:03:00.000Z"
    re: s1
suggestions:
  s1:
    by: AI
    at: "2026-04-28T12:02:00.000Z"
  s2:
    by: AI
    at: "2026-04-28T12:04:00.000Z"
  s3:
    by: AI
    at: "2026-04-28T12:05:00.000Z"
```
### Resolved Document
```markdown
# Meeting room limits

Cap bookings at {==five people==}{>>Why five? The big room fits eight.<<}{#done} per room.

Rooms close at {==six in the evening==}{>>Can we stretch this to seven on Thursdays?<<}{#open} on weekdays.

Send a {++calendar++}{#s1} reminder the day before.

---
comments:
  done:
    by: user
    at: "2026-12-28T10:00:00.000Z"
    status: resolved
    resolved: Raised the cap to eight for the big room.
  open:
    by: user
    at: "2026-12-28T10:01:00.000Z"
suggestions:
  s1:
    by: AI
    at: "2026-12-28T10:03:00.000Z"
    status: resolved
    resolved: Kept, matches the invite copy.
```
### Whole-Document Comments
```markdown
# Meeting room limits

Cap bookings at {==five people==}{>>Why five? The big room fits eight.<<}{#a1} per room.

---
comments:
  a1:
    by: user
    at: "2026-12-28T10:00:00.000Z"
  c1:
    body: Good shape overall. Can you make the first paragraph shorter?
    by: user
    at: "2026-12-28T10:01:00.000Z"
  c2:
    body: Cut it from four sentences to one.
    by: AI
    at: "2026-12-28T10:05:00.000Z"
    re: c1
  c3:
    body: Say who to ask about exceptions.
    by: user
    at: "2026-12-28T10:02:00.000Z"
    status: resolved
    resolved: Added the front desk as the contact.
```
### Fenced CriticMarkup Document
```markdown
# Fenced examples This page should not show a review rail just because examples appear inside code fences. ```text {==example==}{>>comment<<}{#c1} {++inserted++} {--deleted--} {~~old~>new~~} ```
```
## Capture Matrix
| Area | State | How to reach it | Useful selectors | Notes |
| --- | --- | --- | --- | --- |
| App shell | Initial loading | Load any route and capture before backend initialization completes, usually with a route/mock delay | none | Transient; easiest in a mocked route or component harness. |
| Homepage | Desktop | `/` at desktop viewport | `homepage-workflow-storyboard` | Capture first viewport and a lower scroll position where the storyboard is active. |
| Homepage | Mobile | `/` at mobile viewport | `homepage-workflow-storyboard`, `homepage-workflow-scene-list` | Sticky visual is hidden until the workflow heading has scrolled past. |
| Homepage | Install dialog | Click the install CTA | Base UI dialog content | Include the terminal command and close affordance. |
| Homepage | Workflow stage 1 | Scroll storyboard to first scene | `homepage-workflow-terminal`, `homepage-workflow-scene` | User request visible; agent work and popup are hidden. |
| Homepage | Workflow stage 2 | Scroll to second scene | `homepage-workflow-agent-work` | Agent work becomes visible. |
| Homepage | Workflow stage 3 | Scroll to third scene | `homepage-workflow-terminal-command`, `homepage-workflow-popup` | Roughdraft command and document popup are visible. |
| Homepage | Workflow stage 4 | Scroll to fourth scene | `homepage-workflow-review-rail`, `homepage-workflow-comment-highlight` | User feedback appears in the document/review rail. |
| Homepage | Workflow stage 5 | Scroll to fifth scene | `homepage-workflow-handoff-button` | Done handoff button is visible. |
| Homepage | Workflow stage 6 | Scroll to final scene on desktop and at a 390 px phone width | `homepage-workflow-agent-resume`, `homepage-workflow-popup` | The incorporated plan is visible and the done button is hidden. Capture the agent resume line on desktop and the instructions above the open preview on mobile. |
| Homepage | Update notice | Start app with backend status returning `updateStatus` | update notice component | Best captured with API mocking unless an update is actually available. |
| RFM guide | Default page | `/roughdraft-flavored-markdown` | `rfm-source-editor` | Capture the source editor plus rendered output. |
| RFM guide | Plan review example | Click `rfm-format-example-plan-review` | `rfm-format-example-plan-review` | Default example if already selected. |
| RFM guide | Spec review example | Click `rfm-format-example-spec-review` | `rfm-format-example-spec-review` | Confirms comments/suggestions render in the embedded demo. |
| RFM guide | Writing edit example | Click `rfm-format-example-writing-edit` | `rfm-format-example-writing-edit` | Useful for prose-focused review states. |
| Preview | Rich text default | `/preview?editor=rich-text` | `page-card-rich-text`, `rich-text-editor` | Uses in-memory preview backend and includes a sample anchored comment. |
| Preview | Code editor default | `/preview?editor=code` | `page-card-code`, `markdown-code-editor` | Capture line wrapping, code editor chrome, and rail behavior. |
| Document | Rich/code toggle | Use `document-editor-view-toggle` | `document-editor-view-toggle` | URL changes to `?editor=code` or `?editor=rich-text`. |
| Document | Source held back | Type in a comment, reply or suggestion box without saving it, then use the toggle | `view-switch-blocked`, `view-switch-blocked-back` | The page stays in rich text. A popover says what to finish first, and its button puts the cursor back in the box. |
| Document | Editing mode | Open mode menu and choose Editing | `document-mode-trigger` | Normal edit behavior. |
| Document | Suggesting mode | Open mode menu and choose Suggesting | `document-mode-trigger` | Selection actions should create suggestions instead of direct edits. |
| Document | Suggesting in code | In Suggesting mode, select a word in a fenced code block and type. Capture at 390 px too. | `code-suggestion-hint`, `selection-menu` | The code doesn't change. A hint below the word says to comment or switch to Editing, and doesn't cover the Comment button above it. Right-clicking the selected word shows the three suggestion actions disabled. |
| Document | Viewing mode | Open mode menu and choose Viewing | `document-mode-trigger` | Editing controls should look non-editable. |
| Document | HTML shown as written | Open a file with a `<!-- comment -->` on its own line, then click it | `rich-text-editor` | It appears as a dashed monospace block with its line breaks kept. Once clicked it gets a solid blue border and no selection menu. |
| Document | Details block | Open a file with a `<details>` block that has a list, a comment and a nested `<details>` in its body. Capture it open, then click the outer `details-toggle` | `details-toggle`, `document-review-rail` | Open: a bordered box with the summary as its heading, formatted text below and no tags. Closed: one line, with the comment beside it in the rail. A block without a summary is headed `Details`. An `<img>` in a summary shows as an image in the heading, and a `<kbd>` as small muted source. |
| Document | Deep headings | Open a file with `### Three`, `#### Four`, `##### Five` and `###### Six`, each followed by a paragraph | `rich-text-editor` | Levels 4 to 6 are bold at body size, below level 3, and stand apart from the paragraph under them. |
| Document | HTML in the middle of a line | Open a file with `# Plan <!-- owner: Sam -->` and `Ship it <!-- ask Sam --> on <kbd>Friday</kbd>.`, then click the second comment | `rich-text-editor`, `selection-menu-action-comment` | Comments and tags are small muted monospace text in the line, and no larger in the heading. The clicked one gets a blue outline and the selection menu. Capture in light and dark. |
| Document | Suggestion inside an HTML link | Open `Ship <a href="my file.md">one <!-- ask Sam --> two</a>.` in Suggesting, click the HTML comment, press Backspace, then reload after saving. | `rich-text-editor`, `document-review-rail` | Both words still look like links. Only the HTML comment is marked for deletion. The opening and closing link tags stay hidden. |
| Document | Centered README header | Open a file with `<p align="center">` around a linked badge, `<h1 align="center">Rocket</h1>` and `<p align="center">Built by <sub>Sam</sub></p>`, then comment on "Rocket" and reload | `rich-text-editor`, `document-review-rail` | The badge, heading and text look like the same content in Markdown, aligned left. Only `<sub>` shows as small muted text. The comment is highlighted on the heading and listed in the rail after the reload. |
| Document | Review inside HTML tables and lists | Open a Markdown file with a headerless HTML table and `<ol start="4"><!-- keep --><li>Ship</li></ol>`. Comment on a cell, suggest a change to “Ship” and reload. | `rich-text-editor`, `document-review-rail` | The comment stays highlighted in the original row. There is no empty header above it. The list has one item numbered 4 and the rail shows both changes. |
| Document | Table with pipes | Open a file with `a \| b` in one table cell, a code span containing a pipe in another, and a comment in a third | `rich-text-editor`, `document-review-rail` | Each pipe shows inside its own cell, no backslashes are visible, and the comment is in the rail. |
| Document | Code at the start of a numbered item | Open a list with a fenced code block directly after `1.` and `2. Done.` below the fence. Comment on a word in the code and reopen the file. | `rich-text-editor`, `document-review-rail` | The number 1 sits beside the code block, the word stays highlighted, and Done is still item 2. |
| Document | Comment with several paragraphs | Comment on a word in a paragraph with `one`, a blank line and `two`, save, then reload. | `document-review-rail`, `comment-thread-c1` | The card shows both paragraphs with the blank line between them. The word stays highlighted and no markup shows in the document. |
| Document | Save status: saved | Any clean document after autosave | `document-save-status` | Checkmark should sit fixed in the top-left corner and fade out over 2 seconds; accessible label remains `Saved`. |
| Document | Save status: unsaved | Type in a local document before save completes | `document-save-status` | Spinner-only pending state; accessible label is `Unsaved changes`. Transient; often easier with save throttling or network mocking. |
| Document | Save status: saving | Type and capture during autosave | `document-save-status` | Spinner-only pending state; accessible label is `Saving`. Transient; easiest with mocked delayed save. |
| Document | Save status: failed | Force save error | `document-save-status` | Icon-only error state; accessible label is `Save failed`. Use backend/API mocking or a component harness. |
| Document | Interrupted save | Hold a Markdown PUT, close the tab and reopen the file in the same browser. Repeat after changing the file on disk, and with unsaved edits left by two tabs. | `draft-recovery-restore`, `draft-recovery-discard` | The dialog offers to restore or discard the draft. If the file changed, restoring opens the draft with autosave paused. With two drafts it says `This is the newest of 2 drafts.`, and discarding that one offers the other. |
| Document | File changed elsewhere | Half write a comment on the first paragraph, then have a script rewrite the third one. At 1280 and 390 px, also insert a paragraph above and add a comment with the same ID as the draft. Repeat while only reading. | `rich-text-editor`, `document-review-rail`, `document-comment-fallback` | No banner. The third paragraph shows the new text, and the comment box stays open and focused with its text. The page doesn't move, even if the script adds text above. |
| Document | Saved review after an outside edit | Copy the file, save a comment on the first paragraph, then write the copy back with the third paragraph changed. Capture at 1280 and 390 px. | `rich-text-editor`, `document-review-rail`, `document-comment-fallback` | The first paragraph keeps its highlight and comment, and the third shows the new text. Removing only the comment from the updated file clears the highlight and card. |
| Document | File moved or deleted | Delete the open file. Repeat with a half-written comment and with an unsaved edit. | `file-conflict-notice`, `file-conflict-action-back`, `file-conflict-action-copy` | Banner title: `File moved or deleted`. It offers only the way back to an open box and copying what's unsaved, and no buttons if nothing is. Putting the file back closes it and saves the edits. |
| Document | Disk changed while writing | Start a comment, reply or suggestion, then rewrite the same paragraph on disk. Repeat with a long paragraph and with the paragraph moved or deleted. Capture at 1280, 768 and 390 px. | `file-conflict-notice`, `file-conflict-passage`, `file-conflict-action-back`, `file-conflict-action-copy`, `file-conflict-action-reload` | The notice labels the quote `New version on disk` or says the passage may have moved or been deleted. Long quotes scroll. The first heading stays clear and the draft stays open. Back returns to the draft. `Discard and reload` stays visible. |
| Document | Move a draft to the rewritten paragraph | With one new unfinished comment and no other edits, rewrite its paragraph on disk. Capture the notice and More options at 390 and 1280 px, then choose `Keep comment on new text`. | `file-conflict-action-reattach`, `file-conflict-action-options`, `document-review-rail`, `document-comment-fallback` | Keep leads. At 390 px, Back, Discard and More options share the second row. The menu offers copy and overwrite. After Keep, the notice closes. The full new paragraph is highlighted and the same draft has focus. The file gets the comment only after Save. Replies and suggestions have no move action. |
| Document | Ambiguous rewrite | Start a comment on a launch date, then replace that paragraph and the next with two possible new dates. | `file-conflict-passage`, `file-conflict-action-copy`, `file-conflict-action-reload` | Both paragraphs appear together. Copy and reload remain available. There is no Keep action. |
| Document | File changes again before Keep | With watcher messages delayed after the first quote, change the date again or delete the file and press Keep. | `file-conflict-notice`, `file-conflict-passage`, `file-conflict-action-reattach` | The draft stays on the original text. A rewrite refreshes the quote for review. Deletion offers to copy the draft. |
| Document | Missing saved feedback | Save a comment or suggestion, then write an older copy with another paragraph changed. Capture at 1280 and 390 px, with and without a separate comment or reply in progress. | `file-conflict-notice`, `file-conflict-action-restore`, `file-conflict-action-reload` | The banner says the updated file is missing feedback. The paused draft shows the outside edit and feedback together. Restore keeps both. Using the disk version discards the saved feedback, and the reload copy names any comment or reply being written. |
| Document | Moved saved feedback | In Code view, move `{++ at noon++}` between two sections that both say “Ship on Friday.” and save. Write the older copy to disk with an edit in a different paragraph. Capture at 1280 and 390 px, with and without a separate comment or reply in progress. | `file-conflict-notice`, `file-conflict-action-restore`, `file-conflict-action-reload` | The banner says the feedback is in a different place. Restore puts it back in the saved section and keeps the outside edit. Using the disk version leaves the feedback where the file has it. |
| Document | Saved feedback on a rewritten passage | Save a suggestion in the tenth item of a long list and rewrite that item on disk, keeping its markup. Repeat with a nested list or a blockquote. Refresh the browser. | `file-conflict-notice`, `file-conflict-action-copy`, `file-conflict-passage`, `draft-recovery-restore` | The notice offers Copy draft and quotes the rewritten passage using the file’s own wording, indentation and markup. Refreshing offers to open the saved draft with autosave paused. |
| Document | Save conflict | Edit a paragraph in the browser, and change the same paragraph in the file before autosave runs. Capture both editor views at desktop and phone widths. | `file-conflict-notice`, `file-conflict-passage`, `file-conflict-action-copy`, `file-conflict-action-keep-editing`, `document-save-status` | The banner reads `Save conflict` and shows the matching text from disk. Autosave pauses. `Copy your changes` comes first and is the only filled button, the reload button reads `Discard and reload`, and the banner doesn't cover the first heading. The save status icon sits in the lower-left corner at phone widths. |
| Document | Unsaved Code edit | Change a comment’s author in Code, switch to rich text, then edit another paragraph on disk before autosave. Capture at 1280 and 390 px. | `file-conflict-notice`, `file-conflict-action-copy`, `document-editor-view-toggle` | The conflict notice keeps the reviewer’s version open. Copying includes the new author. Typing again immediately changes `Copied` back to `Copy your changes`. |
| Document | Overwrite confirmation | Click `Overwrite disk file…` in any of the banners above. Capture at 1280 and 390 px. | `overwrite-confirm`, `overwrite-confirm-cancel`, `overwrite-confirm-overwrite` | Dialog title: `Overwrite the newer file?`. Cancel has the focus, and returns to the banner with everything still there. With a half-written comment, reply or suggestion, the dialog also says that it isn't included. |
| Document | Autosave paused | Keep editing after conflict | `file-conflict-notice`, `file-conflict-action-overwrite` | Banner title: `Autosave paused`; no keep-editing action. |
| Document | Review handoff idle | Open a local file while a watcher is connected | `review-handoff-button` | Header text: `Agent watching`. |
| Document | Review handoff comment popover | Open a local file while a watcher is connected, then click the handoff dropdown trigger | `review-handoff-comment-trigger`, `review-handoff-comment-popover`, `review-handoff-overall-comment` | Capture the split handoff control and textarea with `Overall comment` placeholder before submission. |
| Document | Review handoff sending | Click handoff button while watcher is connected. Capture again after submitting from the comment popover with the save held back. | `review-handoff-button`, `review-handoff-status` | Button label: `Sending`. The popover says `Sending your review` and has no Close window button yet. |
| Document | Review handoff sent | Successful handoff | `review-handoff-status`, `review-handoff-robots-toy`, `review-handoff-close-window`, `review-handoff-copy-message` | Capture the random completion title, robot toy, primary close button, and fallback copy hint below it. |
| Document | Review handoff undelivered | Watcher disconnects before handoff, with and without an overall comment | `review-handoff-status` | Popover title: `No agent is watching now`. With a comment it adds that the comment is saved in the file. |
| Document | Review handoff error | Force handoff API error | `review-handoff-status` | Popover title: `Could not notify agent`. |
| Document | Review not ready | Type in a comment, reply or suggestion box without saving it, then click the handoff button. Repeat in an HTML artifact, and with a save conflict open. | `review-handoff-status`, `review-handoff-back` | Popover title: `Your review wasn’t sent`, with what to finish first. The button reads `Back to your comment` (or reply, or suggestion) and scrolls to the box with the cursor in it; at 390 px it opens the dock or sheet. With a save conflict it reads `Back to review`. |
| Remote | Connected banner | Open with `?session=<id>&token=<token>` and remote capability enabled | `role=status`, `aria-label="Remote session connected"` | Requires remote backend support in `/api/status`. |
| Remote | Disconnected banner | Drop remote session connection | `role=alert`, `aria-label="Remote session disconnected"` | Best captured with backend mocking. |
| Editor | Selection menu | Select text in rich editor | `selection-menu` | Capture formatting buttons and Comment on a wide desktop. |
| Editor | Phone selection menu | At 390 px, select a short heading such as “Section 20” at the left edge | `selection-menu`, `selection-menu-action-suggest-replacement` | Capture all seven formatting buttons, Comment and Suggest. On iPhone, include the native selection menu and keyboard. Tap Suggest and capture the replacement draft. |
| Editor | Selection menu on suggestion | Select existing suggestion text | `selection-menu-action-accept-suggestion`, `selection-menu-action-reject-suggestion` | Requires review fixture. |
| Editor | Link popover | Click a link or choose Link from selection menu. Repeat in Viewing, and change an address in Suggesting. | `link-popover`, `link-url-input`, `link-action-open`, `link-action-delete` | Use the plain fixture link, then the linked code and the linked badge. Linked code takes the link color, and the badge stays inside its line. At 390 px, tap a left-edge link in a scrolled document. Keep the URL field and both full-size buttons in view as the link moves. In Viewing the URL is read-only and there is no delete button. In Suggesting a new address or a removed link becomes a suggestion, and its card reads `Link: "the docs" to <address>` or `Remove link: "the docs"`. |
| Editor | Context menu | Right-click a selected word in a link | `editor-context-menu` | The word stays selected and the link popover stays closed. Paste is available in Suggesting and Editing. Paste Markdown is available only in Editing. Both are disabled in Viewing. |
| Editor | Clipboard access denied | Block clipboard access and choose Paste | `editor-context-menu-paste-error` | The menu suggests using the keyboard and the selected word stays ready to replace. |
| Editor | Pasting into code | In Suggesting, right-click a selected word inside a fence and choose Paste | `code-suggestion-hint` | The hint appears below the selection. The code stays unchanged. |
| Editor | Adding an attachment | In Suggesting, paste a screenshot over selected prose or drop a file elsewhere in the editor | `attachment-suggestion-hint` | The hint points to the selection or drop site and explains how to add files in Editing. The selected words stay intact. |
| Editor | Failed attachment | In Editing, paste two files with `POST /api/assets` failing for one of them | `upload-suggestion-hint` | The file that uploaded is in the document. The hint beside it reads `Couldn’t add <name>. Try adding it again.` |
| Review rail | Comments | Open review fixture in rich mode | `document-review-rail`, `comment-thread-root` | Thread containers use `data-comment-thread-container="true"`. |
| Review rail | Suggestions | Open review fixture in rich mode | `suggestion-thread-s1`, `suggestion-thread-s2`, `suggestion-thread-s3` | Thread containers use `data-suggestion-thread-container="true"`. |
| Review rail | Suggestion inside commented text | Comment on a sentence, then type over a word in it | `suggestion-thread-s1`, `comment-thread-root` | The comment and the replacement each have a card. Replying to the replacement adds to its card only. |
| Review rail | Suggestion across a line break | Open `Ship on Friday  ` with `after lunch.` on the next line, in Suggesting. Type over “Friday” through “after”. Reopen the original file and press Backspace at the start of the second line. | `suggestion-thread-s1`, `rich-text-editor` | Typing over the words gives one Replace card with both of them. Backspace gives one Delete card that says “Line break”. |
| Review rail | Suggestion across paragraphs | In Suggesting, select from the end of one paragraph into the next and press Backspace, then again by typing over it. Drag across two table cells and do the same. | `suggestion-thread-s1` | One card quotes the words from every part. Selecting it highlights all of them. Capture at 390 px too. |
| Review rail | Resolved threads | Open the resolved fixture in rich mode, then again with the same details written inline | `comment-rail-done-resolved`, `comment-rail-s1-resolved`, `comment-thread-open` | Each resolved thread stays beside its text as a muted check, the first line of the comment and `Resolved: <summary>`. Its highlight becomes a dotted underline, while the open comment keeps its yellow one. Capture in light and dark. |
| Review rail | Resolved thread opened | Click a resolved thread, then choose Reopen | `comment-resolution-done`, `comment-rail-done-action-reopen` | The full thread ends with the summary and Reopen, with no Reply or Edit. A resolved suggestion also keeps Accept and Reject. Reopening brings back the yellow highlight and the usual actions. Capture at 390 px too, where the thread opens at the bottom of the window after tapping its text. |
| Review rail | Whole-document comments | Open the whole-document fixture in rich mode, then click the open thread and choose Reply | `comment-thread-c1`, `comment-rail-c3-resolved`, `comment-rail-c1-action-reply` | These threads sit at the top of the rail under a `Whole document` label, above the comments on the text. The agent's reply is under the comment it answers, and the resolved thread is folded. Selecting one highlights nothing in the document. |
| Review rail | Whole-document comments, narrow window | Open the same fixture at 390 px, then tap a thread | `document-threads`, `document-thread-c1-toggle`, `document-thread-c3-toggle`, `comment-banner-c1` | A compact list sits above the document, one line per thread with its first line, reply count and whether it is resolved. Tapping one opens it in place with the usual actions and closes any other. Capture the closed list, an open thread, and an open thread in dark mode. |
| Review rail | Draft suggestion | Select text and choose a suggestion action | `draft-suggestion-thread`, `draft-suggestion-editor` | Capture dismiss/cancel/apply actions. In a document with no comments or suggestions yet, the document moves over to make room for the box, and back to the middle on Cancel. |
| Review rail | Draft suggestion, narrow window | At 390 px, scroll a long document so a heading is at the bottom edge, select it, right-click and choose Suggest replacement. Type a few lines, then choose Suggest. | `editor-context-menu`, `document-comment-fallback`, `draft-suggestion-editor`, `draft-suggestion-action-apply` | The whole menu fits inside the window. The box sits at the bottom of the window with the heading in view above it, and a long draft scrolls in its own field. After Suggest, the saved suggestion's card takes its place. Capture the menu, the draft, and the card. |
| Review rail | Suggestion, narrow window | At 390 px, tap a suggestion that has a reply | `document-comment-fallback`, `comment-banner-s1-action-accept`, `comment-banner-s1-action-reject`, `comment-banner-s1-action-reply` | The card opens at the bottom of the window, with its replies below it and Accept, Reject and Reply named in words. Typing in Suggesting mode doesn't open it. Capture in light and dark. |
| Comment editor | New root comment draft | Select text and choose Add comment | `comment-rail-c1-editor`, `comment-rail-c1-action-save` | Save uses the popover-style button; footer Cancel is absent because the thread trash action dismisses the draft. |
| Comment editor | Comment box, narrow window | At 390 px, scroll a long document so a heading is at the bottom edge, select it and choose Comment. Type a few lines, then save. | `document-comment-fallback`, `comment-banner-c1-editor`, `document-comment-close` | The box sits at the bottom of the window and the heading stays in view above it, as the box grows and after saving. The saved thread has a Close row, which a new comment doesn't. Capture the draft, the saved thread, and the saved thread in dark mode. Also select the last few words of a long existing highlight with the keyboard open. The draft has the box to itself, with those words above it and Save in view. Both threads appear after saving. |
| Comment editor | Root comment editing | Use a comment card edit action, then clear the text. Capture at 390 px too, without leaving the edit. | `comment-rail-root-editor` | Comment test IDs follow `comment-${variant}-${id}-...`. Save is disabled while a saved comment has no text. Resizing the window keeps what is being written. |
| Comment editor | Reply editing | Use a reply action | `comment-rail-child-editor` | Useful for nested thread spacing. |
| Comment rail | Agent reply | Open a comment whose reply is only in the final YAML (`re: c1`) | `document-review-rail` | The reply shows under the comment it answers, and no YAML shows in the document. |
| Document | Comments inside code | Open a file whose fenced code holds `{==const==}{>>Why?<<}{id="c1" by="user" at="2026-12-28T10:00:00.000Z"}`, then start a new comment without saving it. Capture at 390 px too. | `comments-in-code`, `comment-in-code-c1-move`, `comments-in-code-dismiss` | A card above the document lists each one with its code and a Make it a comment button. The markup shows as written in the code block. While a comment, reply or suggestion is being written, the buttons are disabled and a line under the explanation says to save or discard the draft first. Choosing one highlights the code and puts the comment in the rail. |
| Review rail | Comments on code | Comment on a word in a fenced code block, reload, then rename that word in the file | `document-review-rail`, `comment-thread-c1` | The word is highlighted inside the code block and no markup shows. After the rename the comment is still in the rail, beside a small marker just below the code block, and nothing in the code is highlighted. |
| Code mode | Review rail present | Open review fixture with `?editor=code` | `page-card-code`, `markdown-code-editor` | Confirms code editor and rail can coexist. |
| Code mode | Review rail absent | Open fenced fixture with `?editor=code` | `page-card-code`, `markdown-code-editor` | Confirms fenced CriticMarkup alone does not create review rail. |
| HTML artifact | Rendered | Open a local `.html` file (e.g. `packages/app/e2e/fixtures/pricing-dashboard.html`) | `html-artifact-workspace`, `html-artifact-frame`, `html-artifact-rail-empty` | The artifact runs with its own styling and scripts. The empty rail teaches selecting words to comment and using Pin a comment or C to pin an element. |
| HTML artifact | Comment mode hover | Press `C` or click `html-artifact-comment-toggle`, hover an element | `html-artifact-comment-toggle`, `html-artifact-hover-highlight` | Capture on a dark and a light artifact: the yellow + dark hairline highlight must read on both. |
| HTML artifact | Composer | In comment mode, click an element | `html-artifact-composer`, `html-artifact-composer-input` | Shows the element chip (`<tag>` + text) above the textarea. |
| HTML artifact | Phone pin mode | At 390 px with touch enabled, tap a scripted paragraph while reading, then choose Pin a comment. | `html-artifact-comment-toggle`, `html-artifact-pin-hint` | Reading taps run the page action without a composer. Capture the visible Pin a comment label, then the tap instructions and Exit pin mode button. Check that Send review fits alongside the controls after saving. |
| HTML artifact | Tap a block | In pin mode, tap a standalone paragraph, then paragraphs inside a list item, table cell and figure. Open the keyboard. | `html-artifact-draft-highlight`, `html-artifact-composer`, `html-artifact-thread-highlight` | The outline covers the whole item, row or figure while composing and after saving. Capture the input and Comment button above the keyboard. Swiping scrolls without opening a comment. |
| HTML artifact | Edit a pin | Tap a saved pin and choose Edit in the sheet. | `html-artifact-thread-c1-edit`, `html-artifact-composer-submit` | The composer shows the saved text and Save changes. Reopening the same pin after saving shows the revision. |
| HTML artifact | Pins and selected thread | Submit a comment, then click its rail card | `html-artifact-pin-c1`, `html-artifact-thread-c1`, `html-artifact-thread-highlight` | Pin is numbered and sits where the element was clicked; selected card shows reply/resolve/delete. |
| HTML artifact | Frame widths | Click `html-artifact-width-tablet`, then `html-artifact-width-mobile` | `html-artifact-width-toggle`, `html-artifact-frame-box` | Frame narrows to 820px and 390px, centered on the stage; pins move with their elements. At a 1280px viewport, Desktop (and Tablet when it doesn't fit) keeps its full layout scaled down, `html-artifact-frame-scale` shows the zoom, and pins, hover boxes and the composer still sit on their elements. |
| HTML artifact | Made at another width | Comment on a phone-only element at the mobile width, then switch to desktop | `html-artifact-thread-c1-made-at`, `html-artifact-thread-c1-hidden` | Card says "Made at 390px wide" and "The pinned element is hidden." Clicking the note restores 390px. In a narrow window without the width picker, if the saved width won't fit, the card says "This window fits up to Npx." A draft whose element is hidden keeps its composer at the top of the frame with `html-artifact-composer-hidden` and says you can still post the comment. |
| HTML artifact | Lost anchor | Comment on the first of two identical card buttons, capture the pin after reload, then remove the first card from the file | `html-artifact-pin-c1`, `html-artifact-thread-c1-detached` | The numbered pin starts on the selected card. After deletion the comment stays in the rail with “Couldn't find where this comment was pinned.” The surviving button has no pin. |
| HTML artifact | Hidden anchor | Comment on a table cell inside a tab or on content inside an open disclosure, then hide the tab or close the disclosure | `html-artifact-thread-c1-hidden` | The pin disappears, and the open thread says the pinned element is hidden. Showing the target again restores the pin. |
| HTML artifact | Live disclosure control | Pin a Show details button, exit comment mode, and use Enter to open the disclosure | `html-artifact-pin-c1`, `html-artifact-thread-c1` | The button now says Hide details and the panel is visible. The pin stays on that button, and the thread shows its original capture. |
| HTML artifact | Sent review | Open a plan with the worktree CLI, leave a comment and choose Send review. Capture again after partially rewriting the file and reloading the browser. | `html-artifact-waiting`, `html-artifact-frame`, `html-artifact-thread-c1` | The waiting state keeps the submitted plan and comments readable. Capture at desktop and at 390 px, and capture the Approved state after a handoff without comments. |
| HTML artifact | Saved review, no agent | Leave a comment, stop the waiting CLI command, then choose Send review | `html-artifact-waiting`, `html-artifact-copy-handoff` | The button stays after the command stops. The banner says "Review saved" and offers Copy message, and the send button goes away. Running `roughdraft watch` on the file changes it to "Waiting for an update". |
| HTML artifact | Round summary | Complete the rewrite, reply to some threads from the CLI (`roughdraft reply` / `resolve`), and use the worktree CLI to open the plan again. | `html-artifact-round`, `html-artifact-round-summary`, `html-artifact-rail-open` | Capture Round 2 and its thread outcomes at desktop and from the visible Round 2 button at 390 px. Leave a thread unanswered to show the difference from the waiting state. Capture a head-only stylesheet change and a reopen with only thread changes. |
| HTML artifact | Thread revision | Rewrite a quoted sentence late in a long section while preserving its neighboring words. Move another quote and remove an unanswered option, then reopen. | `html-artifact-thread-c1-round`, `html-artifact-thread-c1-revision`, `html-artifact-thread-c1-jump`, `html-artifact-revision-mark`, `html-artifact-thread-c2-detached` | Capture the before and after excerpts, the moved quote and the detached option. Use the jump to show the highlighted replacement. Rewrite the surrounding words too for a second capture with “Jump to section.” |
| HTML artifact | Complete change list | From the reopened round summary, open the change list for a long plan with new, removed, moved and revised sections. | `html-artifact-round-changes-open`, `html-artifact-round-parts`, `html-artifact-round-part-<id>`, `html-artifact-change-<id>` | Capture the list separately from the threads and scroll to the last change. Hide the margin marks and use a row to jump to its part. Include a changed section that CSS hides at this width: its row says it is hidden and has no jump button. Capture the list at desktop and at 390 px. |
| HTML artifact | Widened pin | Comment on a paragraph inside `<section id="risks">`, send the review, rewrite that paragraph's text while keeping the section id, then reopen with the CLI | `html-artifact-pin-c1`, `html-artifact-thread-c1-widened` | The pin sits on the section. The card says "What you pinned was rewritten. The pin marks the part around it." |
| HTML artifact | Quote by drag | In comment mode, drag across a few words of a paragraph in `packages/app/e2e/fixtures/prose-plan.html` | `html-artifact-composer`, `html-artifact-quote-chip`, `html-artifact-quote-draft` | No element box while dragging; on release the composer opens with the quoted words in its chip, and a strong yellow wash marks the words (the native selection is gone). |
| HTML artifact | Double-click narrows | In comment mode, click a word in a paragraph, then double-click the same word | `html-artifact-composer`, `html-artifact-quote-chip` | The composer stays where the first click opened it; its chip changes from `<p>` to the word, the hover box gives way to a highlight on the word, and the draft pin moves to the margin. |
| HTML artifact | Selection Comment button | Outside comment mode, double-click or drag across words and wait half a second | `html-artifact-selection-comment` | A small dark Comment button with a `C` hint fades in just below the end of the selection. Capture once right after selecting (no button yet) and once after a copy (no button). |
| HTML artifact | Touch selection | At 390 px, select prose by touch both in and out of pin mode, release the selection handle, then tap Comment. | `html-artifact-selection-comment`, `html-artifact-quote-chip`, `html-artifact-composer` | Capture the touch action beside the words and the composer quoting them. |
| HTML artifact | Selectable SVG label | Outside pin mode, select words in a diagram's SVG text label and choose the selection action. Repeat with touch at 390 px. | `html-artifact-selection-comment`, `html-artifact-quote-chip`, `html-artifact-composer` | Capture the selected label and the composer carrying its words. If the selection needs a figure pin, capture the fallback and its location. |
| HTML artifact | Saved quote | Submit a comment on selected words | `html-artifact-quote-c1`, `html-artifact-pin-c1`, `html-artifact-thread-c1` | A faint yellow wash stays on the words, the numbered pin sits in the margin level with their first line (not over the words), and the card leads with the quote. Hovering the card strengthens the wash. Capture at Desktop (scaled) and Mobile widths, and on a dark artifact for contrast. |
| HTML artifact | Quoted words hidden by CSS | Submit a comment on a phrase, then hide it with `visibility: hidden` using an inline style toggle or a CSS `:checked` rule | `html-artifact-thread-c1-hidden` | The card keeps the saved quote and says "The words you quoted are hidden." The highlight and pin disappear. Showing the phrase again restores both. |
| HTML artifact | Quoted words rewritten | Rewrite the quoted words without changing the paragraph's id, or reveal a hidden word inside the quoted phrase | `html-artifact-thread-c1-quote-lost`, `html-artifact-pin-c1` | The wash is gone, the pin sits on the paragraph, and the card says "The words you quoted were rewritten. The pin marks the part around them." The quote stays on the card. |
| HTML artifact | Quotes sharing a line | Comment on two separate phrases in the same line of a paragraph | `html-artifact-pin-group`, `html-artifact-pin-c1`, `html-artifact-pin-c2`, `html-artifact-quote-c1` | One yellow pill in the margin shows both numbers. Hovering a number strengthens its quote, and clicking it selects its comment. Capture again with a 24px left gutter, where the numbers stack and both remain clickable. |
| HTML artifact | Not self-contained | Open an artifact that loads a missing sibling script or fetches a sibling JSON file | `html-artifact-not-self-contained` | One neutral line naming the files that didn't load and saying the page may be incomplete. |
| HTML artifact | Resolved section | Resolve a thread | `html-artifact-resolved-toggle` | Collapsed `Resolved (n)` toggle under open threads. |
| HTML artifact | Unsent feedback after refresh | Save an open comment while the CLI is watching, then refresh before sending | `review-handoff-button`, `html-artifact-thread-c1` | The thread is still present and the handoff button says Send review. |
| HTML artifact | Narrow window | Open an artifact at a 375 px viewport, comment, then tap the pin | `html-artifact-rail-open`, `html-artifact-composer`, `html-artifact-rail-sheet` | Artifact gets the full width; composer fits the frame; the rail opens as a bottom sheet. |
| HTML artifact | Half-written reply | Type a reply, then select another thread, close the sheet at 390 px, or have the agent resolve the thread | `html-artifact-thread-c1-reply-input`, `html-artifact-thread-c1-reply-discard` | The reply stays in its thread with a Discard button next to it, also when the thread is resolved. |
| HTML artifact | Left the artifact | Run a script navigation inside the artifact (e.g. `location.href = 'other.html'`) | `html-artifact-away`, `html-artifact-away-return` | The review is paused, the handoff button is disabled and pins are cleared until the reviewer goes back. A half-written comment stays open. |
| HTML artifact | Draft still loading | Comment on an artifact, then rewrite it while holding back its frame request for two seconds | `html-artifact-loading`, `review-handoff-button` | One neutral line says the file is still loading, and Send review is disabled until it appears. |
| HTML artifact | Sidecar error | Put invalid JSON in `<file>.html.roughdraft.json`, then add a comment | `html-artifact-error` | Amber notice; Roughdraft does not overwrite the file. |
| Error/home fallback | Unsupported path | Open URL with `?path=/tmp/file.txt` | homepage error message | Copy: `Roughdraft opens one .md or .html file at a time.` |
| Error/home fallback | Missing/unloadable path | Open URL with invalid markdown path through local backend | homepage error message | Captures load-error homepage variant. |
## Playwright Capture Skeleton
```ts
import { chromium, devices } from "playwright";

const baseUrl = process.env.ROUGHDRAFT_BASE_URL ?? "http://127.0.0.1:5173";
const outDir = process.env.ROUGHDRAFT_SCREENSHOT_DIR ?? ".context/ui-state-screenshots/manual";

const browser = await chromium.launch();
const desktop = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
await desktop.goto(`${baseUrl}/`);
await desktop.screenshot({ path: `${outDir}/01-home-desktop.png`, fullPage: true });

const mobile = await browser.newPage({ ...devices["iPhone 13"] });
await mobile.goto(`${baseUrl}/`);
await mobile.screenshot({ path: `${outDir}/01-home-mobile.png`, fullPage: true });

await browser.close();
```

For interaction-heavy states, prefer selectors over coordinates. The current code has stable `data-testid` hooks for the homepage storyboard, editor view toggle, mode trigger, conflict banner/actions, review rail, rich editor, code editor, selection menu, link popover, and context menu.
## States That Need A Harness Or Mocking
These are real product states, but they are awkward to capture deterministically through only public routes:

- Initial loading
  
- Save status: saving, failed, and sometimes unsaved
  
- Disk conflict and autosave paused
  
- Review handoff undelivered/error
  
- Remote connected/disconnected banners
  
- Update notice
  

The most reliable long-term solution is a dedicated screenshot harness route or Playwright component harness that renders `DocumentWorkspace` with controlled backend, disk, remote, watcher, and save states. Keep the production-route screenshots for broad layout coverage and use the harness for rare operational states.
## Maintenance Checklist
- Add a row when a new route, dialog, popover, banner, editor mode, or empty/error state ships.
  
- Add or update a fixture when a new Markdown/Roughdraft Format feature changes rendering.
  
- Prefer `data-testid` selectors for screenshot automation; add a selector when a state matters visually.
  
- Capture desktop and mobile for page-level states.
  
- Capture both rich-text and code editor for document states that affect the editor surface or review rail.
  
- Keep screenshots in `.context/` unless the run is intentionally being committed as visual documentation.
