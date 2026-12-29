# Does saving a Markdown review need a different design?

December 29, 2026

**The save path now leaves untouched text alone, byte for byte, proven on 745 real files.** Each was opened, commented on in one place, changed by one word in another, and saved. With those two taken back out, every file matched its original. Before this change, the same review altered other text in 19 of them, including four project READMEs. The structural change was worth making, but it was smaller than a rewrite: most of the design was already there and gave up too easily. One queued follow-up can be dropped, and new Markdown shapes go in the list at the end of this page, not on the Board.

## 1. What the bugs had in common

A file is turned into HTML, edited as rich text, and turned back into Markdown. Rich text has no place for hand wrapping, table padding, `__bold__`, an escape or an unknown tag, so anything written back from it comes out in the editor's own style. Each fix taught the editor to remember one more thing.

There are three kinds of fix among them, and a different save only prevents the first:

| Kind | Examples | Would copying untouched blocks have prevented it? |
| --- | --- | --- |
| Text the reader didn't touch was rewritten | #21, #22 | Yes |
| Text inside the edited block was lost or respelled | #24, #26, #27, #28, #32, #37, #39, #40, #43 | No, but the damage is limited to that block |
| The editor hid something, or feedback was stored wrongly | #16, #18, #23, #25, #29, #31, #33, #35, #42 | No. These aren't about the save |

So a new design doesn't end the second kind. It keeps that damage inside the block being edited.

### What the code already did

#21 and #22 had introduced the right idea: keep the original source for each block, write only the changed block, and apply the edit to it word by word. When any check failed, though, the save fell back to comparing the whole file line by line. That fallback did the damage, and ordinary documents reached it:

- **Any block with a relative link.** To check itself, the save reads its result again. It did so without the app's link addresses, so `[guide](docs/guide.md)` never looked the same twice. 332 of the 757 files have a relative link.
- **Adding or removing a block.** Pressing Enter was enough, because blocks were matched by position.
- **One `####` heading anywhere in the file.** The editor only knew three levels, showed the rest as plain text, and gave up on blocks for the whole file. 15 files have one.
- **A new comment**, which rewrote every other block that already had one. In our own format spec, that put the text of one comment into an example of another.

### What stood in the way of doing it fully

Nothing in the stored format. A block can only be written alone if it means the same without its neighbors, and sometimes it doesn't: two indented code blocks become one when the paragraph between them is deleted. The save now finds that out by reading each changed block together with its neighbors, and takes in more of them until the result is right.

## 2. Was it worth it?

Yes. The merged fixes did not cover ordinary files.

The test files are the 757 Markdown files tracked in 13 of Drew's own repositories, read only. Opening and saving them without an edit already changed nothing. These are the files in which a save changed lines outside the edit:

| Edit | Before | Now |
| --- | --- | --- |
| Comment on one word and change another, in plain text (745 files) | 19 | 0 |
| Change one word, up to four places per file (756 files) | 19 | 2 |
| Comment on one word, up to four places per file (756 files) | 23 | 1 |
| Add a paragraph or list item (754 files) | 56 | 0 |
| Delete a paragraph or list item (754 files) | 59 | 5 |

In two of the 19 files in the first row, the other change was on the edited line itself. The remaining 12 of the 757 files have too little plain text for that test. Renumbering a numbered list after adding or deleting an item isn't counted, nor is a blank line beside the edit. What is left in the last column is explained under [Shapes left alone](#shapes-left-alone).

I also ran a review in Chromium, through the real page and server, on 40 of the files, the largest of them 288 KB. All 40 matched on disk.

Saves are faster too. In the slowest file, one save went from 25 seconds to 3 in the test environment, because every table cell searched the whole table.

## 3. What changed

- `source-preserving-markdown.ts` matches the edited document to the original blocks by content. Whatever still matches is copied. Everything else is written block by block and read back in context. The blocks that one comment covers are written together, because the comment is stored in the first of them.
- A file is always read again with the options it was opened with.
- Heading levels 4 to 6 are headings in the editor.
- A new comment leaves the YAML entries of other comments as they were written. If one entry refers to another with a YAML alias, the footer is written out in full instead, so no value is lost.
- `packages/app/test/real-files.test.ts` reviews every Markdown file in this repository. `MARKDOWN_DIR=<folder>` points it at any other folder.

Less code went away than hoped. The fallback's special cases for trailing paragraphs, unequal block counts, blank-line separators and step-by-step loss of formatting are gone. The rest of `markdown.ts` stays: it decides what a reader sees, and what survives inside a block they edit.

## Follow-ups

**Drop:** *Keep a suggestion in one piece when someone types inside struck-out text or replaces text across a line break*. The document's text is safe. What goes wrong is that one suggestion is stored in two pieces, and `roughdraft doctor` reports the repeated id. It was found by a probe and by reading the code, not by a reader.

### One decision for Drew: comments on part of a code span, link or bold text

CriticMarkup can't go inside backticks. So commenting on `auth` in `` `/api/auth` `` saves this today:

```markdown
`/api/`{==`auth`==}{>>Why?<<}{id="c1" ...}
```

Once an agent removes the comment, `` `/api/``auth` `` is left behind, which no longer reads as the same code. Bold text and links are split the same way, and a link's address is written two or three times. This is the most common mark a review still leaves: when the two places are picked without avoiding formatting, it accounts for most of the 73 files out of 747 that don't come back exactly.

I would fix the two cases differently:

- **Code spans** are literal, like fenced code, where a `quote` already names the part a comment is about. Highlight the whole span and do the same: ``{==`/api/auth`==}{>>Why?<<}{id="c1" quote="auth" ...}``. This adds to the stored format. ADR 0002 rejects a `quote` in ordinary text, where a highlight can mark the words itself. Inside backticks it can't.
- **Links and bold text** can hold a highlight, so put it inside: `[the {==guide==}{>>Which one?<<}{id="c1" ...}](guide.md)`. This needs no new markup, but it changes what agents see in the file.

Neither is part of this change.

### Shapes left alone

These still change more than the edit. Some of them reach the lines right next to the edit, and mixed line endings can reach the whole file:

- Adding an item to a list with `*` bullets writes the whole list with `-` and joins its wrapped lines. One of the 757 files uses `*`.
- Deleting an item can move a line break in the item after it (2 of 754 files).
- Commenting on or editing part of a bare web address turns it into `[address](address)` (2 of 756 files, for an edit). In a table, or after a wrapped line, the lines around it are reformatted as well.
- Adding a paragraph right beside a comment that covers several paragraphs can reformat the paragraphs it covers (2 of 685 files).
- Adding a paragraph right above a list with no blank line before it, and editing that list too, rewrites the line above in the editor's style (`*Impact:*` becomes `_Impact:_`).
- In a web page saved as `.md`, or code pasted without a fence, a single block can be hundreds of lines. An edit in it can rewrite all of them, and a web page loses its tags.
- A file that mixes Windows and Unix line endings still goes through the whole-file comparison.
- Deleting a paragraph between two indented code blocks turns them into fenced ones (3 of 754 files). That one is right: they would become a single block otherwise.
