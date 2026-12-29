# 0003: Markdown Round-Trip Contract

## Context

Roughdraft renders Markdown through rich text and code editing surfaces. Accidental rewrites make reviews noisy and can damage documents.

## Decision

Roughdraft should preserve user-authored Markdown unless an edit requires a minimal, understandable serialization change. Frontmatter, local links, image paths, tables, task lists, code fences, inline code, raw supported HTML blocks, and CriticMarkup need explicit tests.

The rich text editor does not keep the author's formatting, so a save does not simply write its output over the file. `source-preserving-markdown.ts` works out which lines the reader's edit changed and applies those to the original. On an edited line it does the same word by word. Formatting next to an edit is normalized only when keeping it would change what the document means. If nothing changed, nothing is saved.

A reader must not approve a file without knowing what is in it. HTML comments on their own lines, which rich text can't edit, are shown as written.

A `<details>` block is shown as a disclosure that starts open, with its body read as Markdown. Comments and suggestions inside it are real feedback, as they already were to the CLI. An example of review markup belongs in code. The block's tags are kept as the author wrote them, and closing the disclosure doesn't change the file. An image in the summary, or a tag that rich text has no formatting for, is shown as written in the heading and kept on save.

Text that would start an HTML tag, such as `<Button>`, is saved with an escape. Otherwise it would vanish the next time the file is opened.

Authors often leave out the backslash before a pipe in a code span or comment in a table. GFM would split the cell there. Roughdraft shows the cell whole, and writes the backslash only when that row is edited.

## Consequences

Round-trip tests are part of the product contract. New Markdown support should add fixture coverage before broad parser refactors.

## What This Explicitly Does Not Mean

Roughdraft does not promise to preserve every byte of unsupported Markdown syntax, and it should not normalize documents just to make implementation easier.
