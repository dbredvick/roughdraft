# 0003: Markdown Round-Trip Contract

## Context

Roughdraft renders Markdown through rich text and code editing surfaces. Accidental rewrites make reviews noisy and can damage documents.

## Decision

Roughdraft should preserve user-authored Markdown unless an edit requires a minimal, understandable serialization change. Frontmatter, local links, image paths, tables, task lists, code fences, inline code, raw supported HTML blocks, and CriticMarkup need explicit tests.

The rich text editor does not keep the author's formatting, so a save does not write its output over the file. `source-preserving-markdown.ts` matches the edited document to the blocks of the original file. Blocks that are still the same are copied byte for byte, whatever they contain. Only a changed block is written anew, and there the edit is applied to the author's own text word by word. Each changed block is read back together with its neighbors, with the same options the file was opened with. If it reads differently, the neighbors are written anew too. Link definitions such as `[guide]: ./guide.md` affect the whole file and aren't shown in the editor, so a save never adds or removes one: typed text that looks like one is escaped. Formatting in a changed block is normalized only when keeping it would change what the document means. If nothing changed, nothing is saved.

A reader must not approve a file without knowing what is in it. HTML comments on their own lines, which rich text can't edit, are shown as written.

HTML in the middle of a line is kept the same way. Tags the editor has formatting for, such as `<b>`, `<br>` and `<a href>`, look formatted and are saved with the author's tag. The editor holds each kind of formatting only once and in a fixed order, so where a tag's formatting would be lost or split up, as in `<b class="x">**bold**</b>`, the tag is shown as written instead. Comments and all other tags appear as small text that can be commented on or deleted, but not edited. A line that starts with a comment is read as a paragraph, although GFM would treat the whole line as HTML, because otherwise the comment would be hidden.

HTML on lines of its own, such as `<p align="center">` in a README header, becomes ordinary paragraphs and headings, so its text can be commented on and edited. Each one remembers the tags right around its text. The text is read and saved as HTML, where `**` means nothing: new bold is written as `<strong>`. CriticMarkup inside it is live, as it is everywhere except in code.

HTML tables and ordered and unordered lists use the editor's table and list controls. Existing rows, cells and items remember their tags and indentation. HTML comments between rows, cells or list items stay in the source and are visible in code view. Comments inside a cell or item also appear in rich text. New rows, cells and items use HTML inside an HTML table or list. Definition terms and descriptions appear as separate paragraphs that keep their `<dt>` and `<dd>` tags.

A `<details>` block is shown as a disclosure that starts open, with its body read as Markdown. Comments and suggestions inside it are real feedback, as they already were to the CLI. An example of review markup belongs in code. The block's tags are kept as the author wrote them, and closing the disclosure doesn't change the file. HTML in its summary is treated like HTML in any other line.

Markdown reads two numbered lists in a row as one and renumbers the second. When the text between them is removed, the second is saved with `10)` instead of `10.`, which keeps it a separate list with its own number. If its number simply carries on from the first, the two become one list.

Text that would start an HTML tag, such as `<Button>`, is saved with an escape. Otherwise it would vanish the next time the file is opened. Inside `<summary>` and elements such as `<p align="center">` the escape is `&lt;`, because GitHub doesn't read backslashes there.

Authors often leave out the backslash before a pipe in a code span or comment in a table. GFM would split the cell there. Roughdraft shows the cell whole, and writes the backslash only when that row is edited.

## Consequences

Round-trip tests are part of the product contract. New Markdown support should add fixture coverage before broad parser refactors.

## What This Explicitly Does Not Mean

Roughdraft does not promise to preserve every byte of unsupported Markdown syntax, and it should not normalize documents just to make implementation easier.
