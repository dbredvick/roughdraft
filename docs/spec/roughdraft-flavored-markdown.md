# Roughdraft Flavored Markdown 0.2

Status: Draft

Roughdraft Flavored Markdown is regular Markdown plus a portable review layer based on CriticMarkup. Its purpose is to let people and coding agents exchange comments, threaded replies, and pending changes inside the Markdown file itself.

The key words "MUST", "MUST NOT", "SHOULD", "SHOULD NOT", and "MAY" in this document are to be interpreted as described in RFC 2119.

## Scope

This specification defines the review markup that Roughdraft reads and writes. It does not define a replacement for Markdown, a hosted document format, a sync protocol, or a project database.

A conforming document is a Markdown document that may contain Roughdraft review spans. Markdown parsing SHOULD follow CommonMark with GitHub Flavored Markdown extensions. Implementations MAY preserve YAML frontmatter as document metadata. Roughdraft review state lives in the same Markdown file, either as inline review anchors or as final YAML endmatter.

## Canonical Markers

Roughdraft uses these CriticMarkup-compatible markers:

```markdown
{>>comment<<}
{++inserted text++}
{--deleted text--}
{~~old text~>new text~~}
{==highlighted text==}
```

An implementation MUST treat the opening and closing marker pairs as review delimiters outside inline code and fenced code blocks.

Implementations MUST treat review markers inside inline code spans and fenced code blocks as literal example text. They MUST NOT create comments, suggestions, or highlights from those code contexts. [Comments on code](#comments-on-code) says where feedback on the code itself goes. An HTML `<details>` block is not a code context, so review markers in its summary and body are live.

## Comments

A comment is written as:

```ebnf
comment = "{>>" comment-text "<<}" [ metadata ]
```

Comment text is plain inline Markdown content. Inline comment text MUST NOT contain the literal closing delimiter `<<}`, which would end the comment. Writers MUST write it as `&lt;<}`, and SHOULD write `==}` as `&equals;=}`, because a comment can sit inside a highlight and `==}` would end that.

A line break in comment text is written as `&NewLine;`, so that the comment stays on one line. A real line break can end the paragraph, list item, table cell or HTML element the comment is in, and the comment would be lost. Two paragraphs are written like this:

```markdown
Ship it on {==Friday==}{>>Is QA done by then?&NewLine;&NewLine;If not, Monday is fine.<<}{#c1}.
```

Readers MUST turn every `&NewLine;` in an inline comment into a line break, every `&lt;<}` into `<<}` and every `&equals;=}` into `==}`. When the text itself contains one of these, writers MUST write its `&` as `&amp;`, such as `&amp;NewLine;`, and add another `amp;` to text that already looks like that. Readers take one `amp;` off again. Nothing else in a comment is decoded: `<br>` and other entities are plain text.

Readers SHOULD also accept comments written over several lines, including ones with blank lines, and leave out the indent or `>` that a list item or quote puts before each line. Comment bodies in YAML endmatter use YAML's own line breaks and need no delimiters escaped, so none of these mean anything there.

A comment MAY appear by itself when the feedback applies to the surrounding paragraph or document:

```markdown
Add one concrete launch example here.{>>This should come from the customer story.<<}{#c1}

---
comments:
  c1:
    by: user
    at: "2026-04-28T12:00:00.000Z"
```

## Anchored Comments

An anchored comment is a highlight immediately followed by one or more comment blocks:

```ebnf
anchored-comment = highlight *reference 1*comment
continuation     = highlight 1*reference
highlight        = "{==" anchor-text "==}"
```

A `reference` here is `{#id}`, and continues a comment written earlier. See [Comments In Several Highlights](#comments-in-several-highlights).

Example:

```markdown
Please revisit {==this sentence==}{>>Needs a source.<<}{#c1}.

---
comments:
  c1:
    by: user
    at: "2026-04-28T12:00:00.000Z"
```

The highlighted text is the visible anchor. Implementations SHOULD attach all immediately following comment blocks to the same anchor until another token interrupts the sequence.

### Comments In Several Highlights

When a selection crosses an HTML tag boundary, keep the tag intact. Write the comment once and follow each subsequent highlight with a reference to the same thread. The spaces inside the highlights belong to the selection. Here the anchor for `c1` is `two now`.

```markdown
Ship <b id="tag">one {==two==}{>>Why?<<}{#c1}</b>{== now==}{#c1}.

---
comments:
  c1:
    by: user
    at: "2026-04-28T12:00:00.000Z"
```

A comment on more than one paragraph, list item or table cell gets a highlight in each, in the same way. Here `c1` is about the end of one paragraph and the start of the next:

```markdown
Use one {==two.==}{>>Do these belong together?<<}{#c1}

{==Three==}{#c1} four.
```

A highlight ends at the first `==}`, so highlights MUST NOT be nested. When one comment is inside another's text, or runs past the edge of it, split the text into highlights wherever a comment starts or ends. Write each comment once, after the first highlight it covers, and follow its later highlights with a reference. References come before any new comments.

Here `c1` is about `Use one two three.` and `c2` is about `two`:

```markdown
{==Use one ==}{>>Is this the right order?<<}{#c1}{==two==}{#c1}{>>Is two needed?<<}{#c2}{== three.==}{#c1}

---
comments:
  c1:
    by: user
    at: "2026-04-28T12:00:00.000Z"
  c2:
    by: user
    at: "2026-04-28T12:05:00.000Z"
```

Comments that partly overlap are written the same way. Here `c1` is about `one two` and `c2` is about `two three`:

```markdown
Use {==one ==}{>>Why?<<}{#c1}{==two==}{#c1}{>>How?<<}{#c2}{== three==}{#c2}.
```

Readers MUST read a comment's anchor as the text of all its highlights, in order, and SHOULD keep the words of separate paragraphs, list items and table cells apart. The reference is the same when the comment keeps its details in an inline attribute block. A reference to a comment that isn't written before it has no meaning. Readers SHOULD skip it and keep the other comments on that highlight.

### Suggestions In Commented Text

Highlighted text MAY contain suggestions, each with its own metadata:

```markdown
{==Use one {++two++}{#s1} three.==}{>>Is this the right order?<<}{#c1}
```

Implementations MUST keep all of the highlighted text and read the suggestions inside it as they would anywhere else. A comment on a suggestion alone follows the suggestion directly, without a highlight. That includes a suggestion inside highlighted text:

```markdown
{==Use one {++two++}{#s1}{>>Is two needed?<<}{#c2} three.==}{>>Is this the right order?<<}{#c1}
```

Writers MUST write a comment once, even when suggestions, replies or other comments are added inside it. One highlight goes around all of its text, unless an HTML tag boundary, a new paragraph or another comment splits it as shown above.

A standalone highlight is valid CriticMarkup. Roughdraft 0.1 reserves it as review syntax, but standalone highlights are not required to produce a review-thread item unless an implementation explicitly supports highlight-only annotations.

## Comments On Code

Markup inside a fence is literal, so a comment on code goes below the code block, not in it. The code stays exactly as its author wrote it, and still runs when copied.

````markdown
```ts
const limit = 5;
const total = limit * 2;
```

{>>Can this change later?<<}{id="c1" by="user" at="2026-04-28T12:00:00.000Z" quote="const" occurrence="2"}
````

The comment is an ordinary comment block with two more attributes:

| Attribute | Required when writing | Meaning |
| --- | --- | --- |
| `quote` | Yes | The code being commented on, with each run of whitespace, including line breaks, written as one space. |
| `occurrence` | Only when it isn't the first | Which match of `quote` in the code block is meant, counting from 1 and including overlapping matches. |

With a compact reference, both go in the YAML entry with the other metadata.

A comment with a `quote` applies to the nearest code block above it, with nothing in between but blank lines and other comments on that code. Readers MUST match `quote` with any whitespace in the code standing for a space in the quote. When the quoted code is gone, for example because it was rewritten in answer to the comment, readers MUST still show the comment, and writers MUST keep its `quote`.

Comment blocks that directly follow on the same line belong to the same quote unless they have their own. Inline replies are written that way, without a `quote`. Replies kept in the YAML need none either, because `re` names the comment they answer. A comment without a `quote` is a comment on the paragraph or document, even just below a code block.

### Comments Saved Inside A Fence

Earlier versions of the Roughdraft editor saved a comment on code inside the fence, as `{==const==}{>>Why?<<}{id="c1" by="user" at="..."}`. An example of review markup can look exactly the same, so implementations MUST NOT treat it as feedback or move it on their own. They MAY point it out and move the ones a person picks to below the code block.

## Suggestions

Suggestions represent pending edits. Implementations MUST NOT silently collapse suggestions into normal prose while reading or writing Roughdraft Flavored Markdown.

There are no suggestions inside a fenced code block, where the markers would be literal text and the code would no longer run. Editors MUST NOT write one there. To propose a change to code, write a [comment on it](#comments-on-code).

### Insertion

```ebnf
addition = "{++" new-text "++}" [ metadata ] *comment
```

```markdown
Add {++one concrete example++}{#s1}.

---
suggestions:
  s1:
    by: AI
    at: "2026-04-28T12:05:00.000Z"
```

### Deletion

```ebnf
deletion = "{--" old-text "--}" [ metadata ] *comment
```

```markdown
Remove {--vague phrasing--}{#s2}.

---
suggestions:
  s2:
    by: user
    at: "2026-04-28T12:06:00.000Z"
```

### Substitution

```ebnf
substitution = "{~~" old-text "~>" new-text "~~}" [ metadata ] *comment
```

```markdown
Use {~~rough~>specific~~}{#s3} wording.

---
suggestions:
  s3:
    by: AI
    at: "2026-04-28T12:07:00.000Z"
```

### One Edit In Several Parts

A marker is read within one paragraph, heading, list item or table cell. An edit that covers more than one is written as a suggestion in each, with its own `id`. Every part after the first names the first in `with`:

```markdown
One {--two.--}{#s1}

{~~Three~>3~~}{#s2} four.

---
suggestions:
  s1:
    by: user
    at: "2026-04-28T12:07:00.000Z"
  s2:
    by: user
    at: "2026-04-28T12:07:00.000Z"
    with: s1
```

Parts can differ in kind. New text goes in one of them. Writers also split an edit this way where it runs from one highlight into the next.

Implementations SHOULD show the parts as one suggestion, and accept, reject or resolve all of them together. Parts with the same `with` still belong together when the suggestion it names is gone, and writers MUST NOT give that id to anything else. A reader that doesn't know `with` can treat each part as a suggestion of its own.

Trailing comment blocks after a suggestion attach discussion to that suggestion:

```markdown
Add {++one concrete example++}{#s1}.

---
comments:
  c2:
    body: Use the launch story.
    by: user
    at: "2026-04-28T12:08:00.000Z"
    re: s1
suggestions:
  s1:
    by: AI
    at: "2026-04-28T12:05:00.000Z"
```

## Metadata

Roughdraft's preferred metadata format is a compact inline reference backed by final YAML endmatter:

```ebnf
reference = "{#" id "}"
id        = ALPHA *( ALPHA / DIGIT / "_" / "-" )
```

```markdown
Please revisit {==this sentence==}{>>Needs a source.<<}{#c1}.

---
comments:
  c1:
    by: user
    at: "2026-04-28T12:00:00.000Z"
```

Root comment bodies and suggestion text stay inline so their anchors remain portable. Replies live entirely in endmatter because their `re` field already points at a parent id:

```markdown
Please revisit {==this sentence==}{>>Needs a source.<<}{#c1}.

---
comments:
  c1:
    by: user
    at: "2026-04-28T12:00:00.000Z"
  c2:
    body: I can add one from the intro.
    by: AI
    at: "2026-04-28T12:05:00.000Z"
    re: c1
```

Suggested-change metadata lives under `suggestions:`:

```markdown
Add {++one concrete example++}{#s1}.

---
suggestions:
  s1:
    by: AI
    at: "2026-04-28T12:05:00.000Z"
```

For compatibility, readers also accept the older inline attribute block written immediately after a comment or suggestion:

```ebnf
metadata  = "{" 1*attribute "}"
attribute = name "=" quoted-value
name      = ALPHA *( ALPHA / DIGIT / "_" / "-" )
```

Attribute values are double-quoted strings. Inside a quoted value, `\"` represents a literal quote and `\\` represents a literal backslash.

Known metadata attributes:

| Attribute | Applies to | Required when writing | Meaning |
| --- | --- | --- | --- |
| `id` | Comments and suggestions | Yes | Stable document-local identifier. |
| `by` | Comments and suggestions | Yes | Author or agent label. `AI` identifies an agent author. |
| `at` | Comments and suggestions | Yes | ISO 8601 timestamp. |
| `re` | Comments | No | Parent comment or suggestion id for threaded replies. |
| `with` | Suggestions | When it continues an edit | The first part of the same edit. See [One Edit In Several Parts](#one-edit-in-several-parts). |
| `quote` | Comments on code | Yes | The code the comment is about. See [Comments On Code](#comments-on-code). |
| `occurrence` | Comments on code | No | Which match of `quote` is meant, when it isn't the first. |
| `status` | Comments and suggestions | No | Review state. Roughdraft currently writes `resolved` when an item has been addressed. An item without a `status` is open, and reopening one removes both `status` and `resolved`. |
| `resolved` | Comments and suggestions | No | Optional short resolution summary for an item whose `status` is `resolved`. |

Example:

```markdown
{>>Needs a source.<<}{#c1}

---
comments:
  c1:
    by: user
    at: "2026-04-28T12:00:00.000Z"
```

Implementations SHOULD generate simple document-local ids. Roughdraft uses `c1`, `c2`, and so on for comments and `s1`, `s2`, and so on for suggestions. Implementations MUST preserve unknown valid attributes or YAML keys when possible, but they MUST NOT require unknown metadata for correct review rendering.

For compatibility, readers MAY accept legacy comment metadata of the form `{@id:c1; by:AI; at:2026-04-28T12:00:00.000Z@}`. Writers SHOULD emit compact references plus YAML endmatter for new review data.

## Threads

Threading is represented by `re`.

```markdown
Review {==this sentence==}{>>Needs a source.<<}{#c1}.

---
comments:
  c1:
    by: user
    at: "2026-04-28T12:00:00.000Z"
  c2:
    body: I can add one from the intro.
    by: AI
    at: "2026-04-28T12:05:00.000Z"
    re: c1
```

A reply whose `re` points to a missing id SHOULD be treated as a top-level comment. A comment MUST NOT be its own parent.

A thread is resolved when the comment or suggestion it starts from is resolved. Its replies SHOULD then be treated as resolved too, whatever their own `status` says. A new reply in a resolved thread would go unseen, so reopen the thread before adding one.

## Parsing And Round Trips

Implementations SHOULD parse Roughdraft review markers as inline review annotations without rewriting unrelated Markdown.

Round trips SHOULD preserve:

- YAML frontmatter delimiters and content.
- Local links and image paths.
- Tables and task lists.
- Inline code and fenced code blocks.
- Raw review marker text inside code contexts.
- Metadata values, including escaped quotes and backslashes.

When importing a valid comment or suggestion without metadata, an implementation MAY synthesize missing `id`, `by`, and `at` values on write.

## Review Interchange JSON

The Markdown file is the normative storage format. For APIs, tests, and integrations, implementations MAY expose a review index JSON document that follows [`roughdraft-flavored-markdown.schema.json`](./roughdraft-flavored-markdown.schema.json).

The review index intentionally does not replace a Markdown AST. It indexes Roughdraft review annotations while leaving block parsing to the Markdown implementation.

Example:

```json
{
  "format": "roughdraft-flavored-markdown",
  "version": "0.1",
  "source": {
    "markdown": "Please revisit {==this sentence==}{>>Needs a source.<<}{#c1}.\\n\\n---\\ncomments:\\n  c1:\\n    by: user\\n    at: \"2026-04-28T12:00:00.000Z\"\\n"
  },
  "comments": [
    {
      "id": "c1",
      "body": "Needs a source.",
      "by": "user",
      "at": "2026-04-28T12:00:00.000Z",
      "anchor": {
        "text": "this sentence"
      }
    }
  ],
  "suggestions": []
}
```

Conformance fixtures live in [`fixtures/`](./fixtures/). A parser that claims Roughdraft Flavored Markdown 0.1 support SHOULD pass those examples or document any intentional differences.
