# 0002: CriticMarkup As Review Format

## Context

Review feedback must remain portable in the Markdown file and readable outside the app.

## Decision

Roughdraft uses CriticMarkup for comments, highlights, insertions, deletions, substitutions, and threaded metadata. The app may render richer controls, but the saved representation is Markdown plus CriticMarkup.

A CriticMarkup marker is read within one paragraph, list item or table cell, but a reader can select across several and press one key. Each part is saved as an ordinary suggestion with its own id, and later parts name the first in `with`. The app shows them as one card. Unlinked suggestions were considered and rejected, because one deletion would then have to be accepted once for each paragraph. A tool that doesn't know `with` still reads valid suggestions.

## Consequences

Agents can leave review feedback without depending on Roughdraft-specific sidecar files. Parser and editor changes must preserve CriticMarkup predictably, including escaped metadata and literal examples in code spans or fenced code blocks.

Because markup in a fence is literal, a comment on code can't be a highlight. It is a CriticMarkup comment below the code block, with a `quote` attribute that places it. It stays beside the code, so it survives the block being moved, and an agent reading the file by eye still finds it. A line number was considered and rejected, because it goes wrong as soon as a line is added above.

Highlights are never nested. Where one comment is inside another's text, or runs past the edge of it, the text is split into highlights at each comment's edges. The comment is written once, and its later highlights refer back to it with `{#c1}`. A comment on several paragraphs, list items or table cells is written the same way. This was already how a comment crossed an HTML tag. Nested highlights were considered and rejected: a CriticMarkup highlight ends at the first `==}`, so other tools would misread the file, and nesting can't express a partial overlap. Quoting the inner comment's words in its details was rejected too. It would be a second way to anchor a comment in ordinary text, and it goes wrong as soon as those words are edited.

Suggestions are not offered in code. Keeping them below the block like comments was considered and rejected: CriticMarkup there sits in a Markdown paragraph, so line breaks, indentation, `#` lines and text that looks like markup would all need encoding, and an insertion would need a position as well as a quote. That is a second suggestion format for every reader to support, to say what a comment on the code already can. The editor's code block does not accept suggestion marks, so none can be saved in a fence.

## What This Explicitly Does Not Mean

CriticMarkup is not a hidden product database, chat transcript format, or replacement for normal Markdown content.
