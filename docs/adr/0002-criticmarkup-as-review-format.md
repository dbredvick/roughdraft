# 0002: CriticMarkup As Review Format

## Context

Review feedback must remain portable in the Markdown file and readable outside the app.

## Decision

Roughdraft uses CriticMarkup for comments, highlights, insertions, deletions, substitutions, and threaded metadata. The app may render richer controls, but the saved representation is Markdown plus CriticMarkup.

## Consequences

Agents can leave review feedback without depending on Roughdraft-specific sidecar files. Parser and editor changes must preserve CriticMarkup predictably, including escaped metadata and literal examples in code spans or fenced code blocks.

Because markup in a fence is literal, a comment on code can't be a highlight. It is a CriticMarkup comment below the code block, with a `quote` attribute that places it. It stays beside the code, so it survives the block being moved, and an agent reading the file by eye still finds it. A line number was considered and rejected, because it goes wrong as soon as a line is added above.

Suggestions are not offered in code. Keeping them below the block like comments was considered and rejected: CriticMarkup there sits in a Markdown paragraph, so line breaks, indentation, `#` lines and text that looks like markup would all need encoding, and an insertion would need a position as well as a quote. That is a second suggestion format for every reader to support, to say what a comment on the code already can. The editor's code block does not accept suggestion marks, so none can be saved in a fence.

## What This Explicitly Does Not Mean

CriticMarkup is not a hidden product database, chat transcript format, or replacement for normal Markdown content.
