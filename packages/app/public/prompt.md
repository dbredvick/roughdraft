## Roughdraft

Use Roughdraft when the user wants to review or comment on a Markdown file or an HTML artifact.

The user may refer to Roughdraft as `rd` in natural language. Treat `rd` as shorthand for Roughdraft in user requests, but do not create or modify any shell alias, executable, symlink, or command named `rd`.

### Plans are HTML artifacts

When the user asks for a plan, write it as one self-contained HTML file on disk and open it in Roughdraft for review. If they ask for Markdown, or the plan already lives in a `.md` file, write Markdown and use the Markdown flow below; nothing about it changes.

Run `roughdraft help plan` before your first HTML plan. It explains each rule below and prints an example plan to copy from. The rules, and why they matter:

- **Write a document, not an app.** Real prose under headings, a short summary up front, tables for comparisons, diagrams as inline SVG, options side by side when the user has to choose. The user reads top to bottom and comments on what they see, so don't hide content in tabs, accordions or navigation.
- **One file, nothing fetched.** Inline the CSS and any script. Roughdraft shows the page in a sandbox that can't load sibling modules, local fonts or fetched data, so keep everything in the file.
- **Readable on a laptop and a phone.** The user can switch the frame between desktop, tablet and phone widths. Keep a readable line length, let wide tables scroll, let side-by-side options stack.
- **A stable `id` on everything you may revise:** every section, list item, table row, figure and option. A comment made on or inside an element with an id holds on to that id through your rewrites. Keep the id when you rewrite the thing it names, give new things new ids, and when something is gone let its id go with it. Never reuse an id for something else, or a comment about the old thing lands on the new one. Ids are also how Roughdraft shows the user which parts you changed between rounds.
- **Open it and wait**, as below.
- **Answer every thread, then open it again.** Rewrite the plan keeping its ids, reply to every thread (`roughdraft reply plan.html c3 "..." --by <your name>`), resolve the ones you fully handled (`roughdraft resolve plan.html c3 --summary "..." --by <your name>`), and leave a thread open with a reply when you disagree or need a decision. Then open the file again. Roughdraft shows the user which threads you replied to, resolved or left alone, so a thread with no reply reads as ignored. Stop when a review comes back with no open comments.

When you write or modify a Markdown file and want the user to review or comment on it, open it with:

```bash
roughdraft open "/absolute/path/to/file.md"
```

Roughdraft opens one Markdown or HTML file at a time.

When you write an HTML artifact and want the user's feedback on it, open it the same way:

```bash
roughdraft open "/absolute/path/to/report.html"
```

If you're running from the fork's checkout, use its `roughdraft-dev-<worktree>` command in these examples.

After the user clicks **Send review** (or **Approve** if they have no open comments), the command prints the open threads. Use the id, tag, visible text, and CSS selector to find the part of the page each thread refers to. A thread printed with "no id here or around it" landed on something without an id; give that part one in your next version.

The full review lives in `report.html.roughdraft.json` beside the artifact. Each thread's `anchor` includes an HTML snippet and the element's position. When the user selected words, `anchor.quote.exact` holds them: the comment is about those words inside that element. An `anchor` of `null` means the comment is about the whole page. Use `anchor.viewport.width` to reproduce the frame width the user saw when they pinned the comment. Comments stay in that file even if Roughdraft can't find where they were pinned after you rewrite the HTML.

After making changes, reply and resolve with `roughdraft reply` and `roughdraft resolve` (or the MCP tools `roughdraft_reply_to_comment` and `roughdraft_mark_resolved`) with the HTML file path, then open the artifact again. Run `roughdraft help html` for the details, including how to edit the review file directly.

If Roughdraft is not running, `roughdraft open` will start it automatically.

After `roughdraft open` opens the document, leave the command running until the user finishes the review. That can take an hour, so run it in a way that outlives your usual command timeout: in Claude Code, `run_in_background` with the longest timeout, which wakes you when it exits; in Codex, keep waiting on the same session. If the wait is cut off anyway, `roughdraft watch <file>` picks it up again.

For Markdown reviews, the command prints the open comments and suggested changes, each with its id and line, when the user finishes. Read the file from disk and respond to them. A comment on the whole document has no mark in the text; it is in the YAML at the end of the file. Make the edits, answer each comment with `roughdraft reply file.md c1 "..." --by <your name>`, resolve the ones you fully handled with `roughdraft resolve file.md c1 --summary "..."`, and open the file in Roughdraft again so the user can continue reviewing. Reply before you resolve: a resolved thread takes no replies.

Use Roughdraft-flavored CriticMarkup when reading or writing inline review feedback in Markdown. The base markers are:

Comment: `{>>comment<<}`
Insertion: `{++new text++}`
Deletion: `{--old text--}`
Substitution: `{~~old~>new~~}`
Highlight: `{==text==}`

When you add a new comment or suggested change, use the extended Roughdraft format with a compact inline reference such as `{#c1}` or `{#s1}`, then add metadata in final YAML endmatter. Generate a stable document-local id (`c1`, `c2`, etc. for comments; `s1`, `s2`, etc. for suggestions), set `by` to your agent or author label, set `at` to the current ISO timestamp, and set `re` when replying to an existing comment or suggestion.

Roughdraft may already have inline attribute blocks after comments and suggestions from older documents. Preserve those attributes unless you are intentionally removing the associated comment or suggestion. For new feedback, prefer compact references plus YAML endmatter.

Anchored comments usually look like `{==selected text==}{>>Comment text<<}{#c1}`. Suggested changes usually look like `{++new text++}{#s1}` or `{~~old text~>new text~~}{#s2}`. Replies live in final YAML endmatter with a `body` and `re` pointer. A line break in an inline comment is written as `&NewLine;`.

Example:

```markdown
{==selected text==}{>>Comment text<<}{#c1}
{++new text++}{#s1}

---
comments:
  c1:
    by: AI
    at: "2026-04-28T12:00:00.000Z"
  c2:
    body: I can make that edit.
    by: AI
    at: "2026-04-28T12:05:00.000Z"
    re: c1
suggestions:
  s1:
    by: AI
    at: "2026-04-28T12:10:00.000Z"
```

Use `roughdraft help` and `roughdraft help criticmarkup` for local command and syntax details.
