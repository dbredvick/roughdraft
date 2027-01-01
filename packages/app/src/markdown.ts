import { tables, taskListItems } from "@joplin/turndown-plugin-gfm";
import {
  Lexer,
  Marked,
  type MarkedExtension,
  marked,
  type Token,
  type TokenizerAndRendererExtension,
  type TokenizerThis,
  type Tokens,
} from "marked";
import TurndownService from "turndown";
import { parse as parseYaml } from "yaml";

export const rawMarkdownBlockAttribute = "data-markdown-raw-block";
export const detailsAttribute = "data-markdown-details";
export const detailsSourceAttribute = "data-markdown-details-source";
export const rawInlineHtmlAttribute = "data-markdown-raw-inline";
export const sourceTagAttribute = "data-markdown-tag";
export const sourceSectionAttribute = "data-markdown-section";
export const sourceElementAttribute = "data-markdown-element";

export interface MarkdownOptions {
  resolveFileUrl?: (path: string) => string | null;
  resolveLinkUrl?: (path: string) => string | null;
}

export interface YamlFrontmatterSplit {
  frontmatter: string | null;
  body: string;
}

export interface YamlDocumentMetadataSplit {
  frontmatter: string | null;
  body: string;
  endmatter: string | null;
}

function isExternalUrl(path: string): boolean {
  return /^[a-z][a-z0-9+.-]*:/i.test(path) || path.startsWith("//");
}

function isInPageAnchor(path: string): boolean {
  return path.startsWith("#");
}

export function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

export function encodeRawMarkdownBlock(markdown: string): string {
  return encodeURIComponent(markdown);
}

export function decodeRawMarkdownBlock(encoded: string): string {
  try {
    return decodeURIComponent(encoded);
  } catch {
    return encoded;
  }
}

function createRawMarkdownBlock(markdown: string): string {
  return `<div ${rawMarkdownBlockAttribute}="${escapeHtml(
    encodeRawMarkdownBlock(markdown),
  )}"></div>\n`;
}

const htmlCommentPattern =
  /^ {0,3}(?:<!--(?:(?!-->)[\s\S])*-->[ \t]*)+(?:\n|$)/;
const leadingCommentPattern = /^ {0,3}<!--[\s\S]*?-->/;

/** Where the next line that `linePattern` matches starts, for marked. */
function nextLineStart(src: string, linePattern: RegExp): number | undefined {
  const index = src.search(new RegExp(`\\n(?=${linePattern.source})`, "i"));
  return index < 0 ? undefined : index + 1;
}

/** HTML the editor can't edit. It is shown as written and saved as written. */
const rawMarkdownBlockExtension: TokenizerAndRendererExtension = {
  name: "rawMarkdownBlock",
  level: "block",
  start: (src) => nextLineStart(src, / {0,3}<!--/),
  tokenizer(src) {
    const raw = htmlCommentPattern.exec(src)?.[0];
    if (raw) return { type: "rawMarkdownBlock", raw };

    // GFM takes the text after a leading comment for HTML too, which would hide
    // the comment. Read the line as text, so both can be seen and reviewed.
    const comment = leadingCommentPattern.exec(src)?.[0];
    if (!comment) return undefined;
    const paragraph =
      this.lexer.options.tokenizer?.rules.block.paragraph.exec(src)?.[0] ?? "";
    // A blank line inside the comment ends the paragraph too early.
    if (!paragraph.startsWith(comment)) {
      const lineEnd = src.indexOf("\n", comment.length);
      return {
        type: "rawMarkdownBlock",
        raw: lineEnd < 0 ? src : src.slice(0, lineEnd + 1),
      };
    }
    const text = paragraph.trim();
    return {
      type: "paragraph",
      raw: paragraph,
      text,
      tokens: this.lexer.inline(text),
    };
  },
  renderer: (token) => createRawMarkdownBlock(token.raw),
};

/** How the author wrote the tags of a details block, so a save can repeat it. */
interface DetailsSource {
  /** From `<details` up to the heading's text. */
  opening: string;
  /** From the end of the heading's text through `</summary>`. */
  closing: string;
}

function encodeDetailsSource(source: DetailsSource): string {
  return encodeURIComponent(JSON.stringify(source));
}

function decodeDetailsSource(encoded: string | null): DetailsSource {
  // Pasted HTML can carry anything here.
  try {
    const { opening, closing } = JSON.parse(decodeURIComponent(encoded ?? ""));
    if (typeof opening === "string" && typeof closing === "string") {
      return { opening, closing };
    }
  } catch {}
  return { opening: "<details>", closing: "" };
}

const detailsStartPattern = /^ {0,3}(?=<details[\s>])/i;
/**
 * Text where a tag is only an example: fences, comments and the code they
 * quote, code, `\\<details>`.
 */
export const literalTextPattern =
  /\n[ \t>]*(?:(?:[-*+]|\d{1,9}[.)])[ \t>]+)*(?<fence>`{3,}|~{3,})[^\n]*(?:\n[^\n]*)*?\n[ \t>]*\k<fence>[`~]*[ \t]*(?=\n|$)|\{>>[\s\S]*?<<\}(?:\{(?:[^"}\n]|"(?:\\.|[^"\\\n])*")*\})?|<!--[\s\S]*?-->|(?<!`)(?<ticks>`+)(?!`)(?:(?!\n[ \t]*(?:\n|<))[\s\S])*?(?<!`)\k<ticks>(?!`)|(?<!\\)(?:\\\\)*\\<(?=\/?details)/;
const detailsTagPattern = new RegExp(
  `${literalTextPattern.source}|<(?<slash>/?)(?<tag>details|summary)(?=[\\s>])(?:"[^"]*"|'[^']*'|[^'">])*>`,
  "gi",
);

/**
 * Whether `markdown` ends inside indented code. Four spaces also indent text
 * under a list item, so this asks the Markdown lexer instead of counting.
 */
export function endsInIndentedCode(markdown: string): boolean {
  if (!/\n(?: {4}| {0,3}\t)[^\n]*$/.test(markdown)) return false;

  let block = new Lexer({ gfm: true }).blockTokens(markdown).at(-1);
  while (block?.type === "list" || block?.type === "blockquote") {
    block = (block.type === "list" ? block.items.at(-1) : block).tokens.at(-1);
  }
  return block?.type === "code";
}

/** Finds the parts of the details block that `src` starts with. */
function splitDetails(src: string) {
  let depth = 0;
  let opening = "";
  let headingStart: number | null = null;
  let headingEnd: number | null = null;
  let bodyStart = 0;

  for (const match of src.matchAll(detailsTagPattern)) {
    const { slash, tag } = match.groups ?? {};
    if (!tag) continue;

    const end = match.index + match[0].length;
    if (endsInIndentedCode(src.slice(0, end))) continue;
    if (tag.toLowerCase() === "summary") {
      if (depth !== 1) continue;
      if (slash && headingStart !== null && headingEnd === null) {
        headingEnd = match.index;
        bodyStart = end;
      } else if (
        !slash &&
        headingStart === null &&
        !src.slice(bodyStart, match.index).trim()
      ) {
        headingStart = end;
        opening = src.slice(0, end);
      }
      continue;
    }

    depth += slash ? -1 : 1;
    if (depth === 1 && !slash && !opening) {
      opening = src.slice(0, end);
      bodyStart = end;
    }
    if (depth > 0) continue;

    const lineEnd = /^[ \t]*(?:\n|$)/.exec(src.slice(end));
    if (!lineEnd || (headingStart !== null && headingEnd === null)) return null;
    return {
      raw: src.slice(0, end + lineEnd[0].length),
      opening,
      heading: src.slice(headingStart ?? 0, headingEnd ?? 0),
      closing: src.slice(headingEnd ?? bodyStart, bodyStart),
      body: src.slice(bodyStart, match.index),
    };
  }
  return null;
}

/**
 * Splits tags and `#` marks around the whole heading from its text. The heading
 * already looks like one, so `<b>` or `<h3>` around it has nothing to add.
 */
function unwrapDetailsHeading(heading: string) {
  let start = 0;
  let end = heading.length;

  while (true) {
    const text = heading.slice(start, end);
    const wrapper =
      /^(\s*<(b|strong|em|i|span|div|p|h[1-6])(?:\s(?:"[^"]*"|'[^']*'|[^'">])*)?>)([\s\S]*)<\/\2>\s*$/i.exec(
        text,
      );
    if (!wrapper) break;
    const [, opening, tag, inner] = wrapper;
    // `<b>One</b> and <b>two</b>` isn't wrapped as a whole.
    if (new RegExp(`</?${tag}[\\s>]`, "i").test(inner)) break;
    start += opening.length;
    end = start + inner.length;
  }

  const [before] = /^\s*(?:#{1,6}[ \t]+)?/.exec(heading.slice(start, end)) ?? [
    "",
  ];
  start += before.length;
  end = start + heading.slice(start, end).trimEnd().length;
  return {
    before: heading.slice(0, start),
    text: heading.slice(start, end),
    after: heading.slice(end),
  };
}

/** A `<details>` block, with its heading and its body read as Markdown. */
const detailsExtension: TokenizerAndRendererExtension = {
  name: "details",
  level: "block",
  start: (src) => nextLineStart(src, / {0,3}<details[\s>]/),
  tokenizer(src) {
    const indent = detailsStartPattern.exec(src)?.[0];
    if (indent === undefined) return undefined;
    const parts = splitDetails(src.slice(indent.length));
    if (!parts) return undefined;

    const { before, text, after } = unwrapDetailsHeading(parts.heading);
    const { top } = this.lexer.state;
    this.lexer.state.top = true;
    // A line can't hold a blank line, so such a heading is shown as written.
    const headingSource = /\n[ \t]*\n/.test(text) ? text : null;
    const heading = headingSource ? [] : this.lexer.inline(text);
    const tokens = this.lexer.blockTokens(parts.body);
    this.lexer.state.top = top;

    return {
      type: "details",
      raw: indent + parts.raw,
      opening: parts.opening + before,
      closing: after + parts.closing,
      heading,
      headingSource,
      tokens,
    };
  },
  renderer(token) {
    const source = encodeDetailsSource({
      opening: token.opening,
      closing: token.closing,
    });
    const heading = token.headingSource
      ? createRawInlineHtml(token.headingSource)
      : this.parser.parseInline(token.heading);

    return `<details open ${detailsAttribute}><summary ${detailsSourceAttribute}="${source}">${heading}</summary>\n${this.parser.parse(
      token.tokens ?? [],
    )}</details>\n`;
  },
  childTokens: ["heading", "tokens"],
};

/**
 * The checkbox a task starts with. Marked looks for it after reading the rest
 * of the item, which misses a code block or heading right behind the checkbox.
 */
const taskCheckboxExtension: TokenizerAndRendererExtension = {
  name: "checkbox",
  level: "block",
  tokenizer(src, tokens) {
    // `top` is only off for the text of a list item.
    if (this.lexer.state.top || tokens.length > 0) return undefined;
    const raw = /^\[[ x]\](?:[ \t]+|$)/i.exec(src)?.[0];
    if (!raw) return undefined;
    return { type: "checkbox", raw, checked: !raw.startsWith("[ ]") };
  },
  // `createMarkedRenderer` draws it along with its list item.
  renderer: () => "",
};

const tagNamePattern = /^<[a-z][\w:-]*/i;

/** Elements that hold text, or group elements that do. */
const textElementNames =
  "address|article|aside|center|d[dlt]|div|footer|h[1-6]|header|main|nav|p|section";
const textElementPattern = new RegExp(
  `^<(/?)(${textElementNames})(?=[\\s/>])`,
  "i",
);
/** These retain their structure in the editor. Definition lists use paragraphs. */
const structureNames = "li|ol|table|tbody|td|tfoot|th|thead|tr|ul";
const structureNode = new RegExp(`^(?:${structureNames})$`, "i");
const structurePattern = new RegExp(
  `^<(/?)(${structureNames})(?=[\\s/>])`,
  "i",
);
/** A whole opening or closing tag of such an element. */
export const textElementTag = `</?(?:${textElementNames}|${structureNames})(?=[\\s/>])(?:"[^"]*"|'[^']*'|[^"'>])*>`;
/** Leave other structures to their existing block parsers. */
const unsupportedElementPattern =
  /^<\/?(?:blockquote|details|dialog|fieldset|figcaption|figure|form|hr|iframe|legend|menu|optgroup|option|pre|script|select|style|summary|svg|textarea|video)(?=[\s/>])/i;

/** The tags around a paragraph's or heading's text, as the author wrote them. */
interface SourceElement {
  opening: string;
  closing: string;
}

function readSourceElement(element: Element): SourceElement {
  // Pasted HTML can carry anything here.
  try {
    const { opening, closing } = JSON.parse(
      decodeRawMarkdownBlock(
        element.getAttribute(sourceElementAttribute) ?? "",
      ),
    );
    if (typeof opening === "string" && typeof closing === "string") {
      return { opening, closing };
    }
  } catch {}
  return { opening: "", closing: "" };
}

/**
 * Splits HTML into the texts that become paragraphs and headings. A text gets
 * the tags right around it. Tags further out, such as a `<div>` around two
 * headings, are left to the source-preserving save, like other formatting.
 * Emit table and list tags between the texts so the editor sees the native
 * structure. Each outer table or list accounts for one document node.
 */
function splitHtmlTexts(lexer: TokenizerThis["lexer"], html: string) {
  const parts: Array<(SourceElement & { content: string }) | { tag: string }> =
    [];
  const stack: Array<{ name: string; tag: string; opening: string }> = [];
  let nodeCount = 0;
  let opening = "";
  let textStart = 0;

  const addText = (end: number, closing: string) => {
    const text = html.slice(textStart, end);
    const content = text.trim();
    // Tags alone show nothing, except an image, a line break or a comment.
    if (
      !/<(?:br|img|!--)/i.test(content) &&
      !content.replace(/<[^>]*>/g, "").trim()
    ) {
      return;
    }
    const contentStart = text.indexOf(content);
    const before = text.slice(0, contentStart);
    // An element that ends further down stays when its first line is deleted.
    const isOwnTag = closing || !before.includes("\n");
    if (!stack.length) nodeCount += 1;
    parts.push({
      opening: (opening && isOwnTag) || stack.length ? opening + before : "",
      content,
      closing:
        closing || stack.length
          ? text.slice(contentStart + content.length) + closing
          : "",
    });
  };

  let position = 0;
  while (position < html.length) {
    const offset = html.slice(position).search(/<|\{>>/);
    if (offset < 0) break;
    position += offset;

    const rest = html.slice(position);
    // A tag in a review comment is only text.
    const skipped =
      /^\{>>[\s\S]*?<<\}/.exec(rest)?.[0] ?? matchTag(lexer, rest);
    if (!skipped) {
      position += 1;
      continue;
    }
    if (unsupportedElementPattern.test(skipped)) return null;

    const structure = structurePattern.exec(skipped);
    if (structure) {
      // A paragraph between items turns into an extra item. Between rows it
      // moves outside the table. Keep comments there with the next tag, like
      // indentation. Inside an item or cell they remain reviewable content.
      const parent = stack.at(-1);
      const gap = html.slice(textStart, position);
      const keepGap =
        parent &&
        (!gap.trim() ||
          (/^(?:ol|ul|table|thead|tbody|tfoot|tr)$/.test(parent.name) &&
            !gap.replace(/<!--[\s\S]*?-->/g, "").trim()));
      if (!keepGap) addText(position, "");
      const source = keepGap ? gap + skipped : skipped;
      const name = structure[2].toLowerCase();
      if (structure[1]) {
        const start = stack.pop();
        if (start?.name !== name) return null;
        start.tag = withSourceTag(
          start.tag,
          start.opening + sourceTagSeparator + source,
        );
        parts.push({ tag: skipped });
      } else {
        if (!stack.length) nodeCount += 1;
        const start = { name, tag: skipped, opening: source };
        stack.push(start);
        parts.push(start);
      }
      opening = "";
      textStart = position + skipped.length;
    }
    const [, slash, name] = textElementPattern.exec(skipped) ?? [];
    if (name) {
      const closes =
        slash &&
        tagNamePattern.exec(opening)?.[0].slice(1).toLowerCase() ===
          name.toLowerCase();
      addText(position, closes ? skipped : "");
      opening = slash ? "" : skipped;
      textStart = position + skipped.length;
    }
    position += skipped.length;
  }
  addText(html.length, "");
  return stack.length ? null : { parts, nodeCount };
}

/** Stands before text from an HTML block, so that it is read as HTML. */
const htmlTextStart = "\0";

/**
 * HTML on lines of its own, such as `<p align="center">`. Its text becomes
 * paragraphs and headings that can be reviewed and remember their tags.
 */
const htmlTextBlockExtension: TokenizerAndRendererExtension = {
  name: "htmlTextBlock",
  level: "block",
  tokenizer(src) {
    if (!/^ {0,3}<\/?[a-z]/i.test(src)) return undefined;
    const raw =
      this.lexer.options.tokenizer?.rules.block.html.exec(src)?.[0] ?? "";
    const block = raw && splitHtmlTexts(this.lexer, raw);
    if (!block) return undefined;

    return {
      type: "htmlTextBlock",
      raw,
      nodeCount: block.nodeCount,
      parts: block.parts.map((part) => {
        if ("tag" in part) return { type: "structure", raw: part.tag };
        const { content, ...element } = part;
        return {
          type: "htmlText",
          raw: content,
          element,
          // Marked reads inline text after all blocks, which keeps comments
          // without an id from taking one that is used further down.
          tokens: this.lexer.inline(htmlTextStart + content),
        };
      }),
    };
  },
  renderer(token) {
    return (token.parts as Tokens.Generic[])
      .map(({ type, raw, element, tokens }) => {
        if (type === "structure") return raw;
        const tag = /^<(h[1-6])\b/i.exec(element.opening)?.[1] ?? "p";
        const source = encodeRawMarkdownBlock(JSON.stringify(element));
        return `<${tag} ${sourceElementAttribute}="${escapeHtml(source)}">${this.parser.parseInline(tokens ?? [])}</${tag}>\n`;
      })
      .join("");
  },
  childTokens: ["parts"],
};

/**
 * Reads text the way HTML does, where `**` and backslashes mean nothing. Tags
 * and review markup are read as they are in the middle of a Markdown line.
 */
function readHtmlText(lexer: TokenizerThis["lexer"], src: string): Token[] {
  const htmlLexer: typeof lexer = Object.create(lexer, {
    inlineTokens: { value: (text: string) => readHtmlText(lexer, text) },
  });
  const readMarkup = (rest: string): Token | undefined => {
    for (const tokenizer of lexer.options.extensions?.inline ?? []) {
      const token = tokenizer.call({ lexer: htmlLexer }, rest, tokens);
      if (token) return token;
    }
    const tag = matchTag(lexer, rest);
    return tag
      ? { type: "html", raw: tag, text: tag, block: false, pre: false }
      : undefined;
  };

  const tokens: Token[] = [];
  let text = "";
  const addText = () => {
    if (text) tokens.push({ type: "text", raw: text, text, escaped: false });
    text = "";
  };
  let rest = src;
  while (rest) {
    const token = /^[<{]/.test(rest) ? readMarkup(rest) : undefined;
    if (token) {
      addText();
      tokens.push(token);
      rest = rest.slice(token.raw.length);
      continue;
    }
    const next = rest.slice(1).search(/[<{]/);
    const length = next < 0 ? rest.length : next + 1;
    text += rest.slice(0, length);
    rest = rest.slice(length);
  }
  addText();
  return tokens;
}

const htmlTextExtension: TokenizerAndRendererExtension = {
  name: "htmlTextContent",
  level: "inline",
  tokenizer(src) {
    if (!src.startsWith(htmlTextStart)) return undefined;
    return {
      type: "htmlTextContent",
      raw: src,
      tokens: readHtmlText(this.lexer, src.slice(htmlTextStart.length)),
    };
  },
  renderer(token) {
    return this.parser.parseInline(token.tokens ?? []);
  },
};
const formattedTagPattern =
  /^<(a|b|strong|i|em|s|del|strike|u|code)(?=[\s>])[\s\S]*(?<!\/)>$/i;

/** The editor holds each kind of formatting once, nested in this order. */
const formattingOrder = ["link", "strong", "em", "del", "u", "codespan"];
const formattingByTag: Record<string, string> = {
  a: "link",
  b: "strong",
  i: "em",
  s: "del",
  strike: "del",
  code: "codespan",
};

function formattingOf(token: Tokens.Generic): string {
  if (token.type !== "inlineHtml") return token.type;
  return formattingByTag[token.name] ?? token.name ?? "";
}

function fitsInside(inner: Tokens.Generic, outer: Tokens.Generic): boolean {
  const kind = formattingOf(inner);
  if (formattingOf(outer) === "codespan") {
    return inner.type === "text" || inner.type.startsWith("critic");
  }
  const position = formattingOrder.indexOf(kind);
  return (
    position < 0 || position > formattingOrder.indexOf(formattingOf(outer))
  );
}

function forEachNested(
  token: Tokens.Generic,
  visit: (nested: Tokens.Generic) => void,
) {
  // A suggested replacement keeps its text in two lists of its own.
  for (const list of [token.tokens, token.oldTokens, token.newTokens]) {
    for (const nested of list ?? []) {
      visit(nested);
      forEachNested(nested, visit);
    }
  }
}

/**
 * Shows a tag as written where its formatting would be lost or split up, such
 * as `<b class="x">**bold**</b>`, which the editor could only hold as one bold.
 */
function keepConflictingTags(token: Tokens.Generic) {
  const kind = formattingOf(token);
  if (token.asWritten) return;
  if (!formattingOrder.includes(kind)) return;

  forEachNested(token, (nested) => {
    if (token.asWritten || nested.asWritten || fitsInside(nested, token)) {
      return;
    }
    // Show the outer tag since the pieces of a `<b>` around another `<b>`
    // can't be told apart.
    if (token.name) token.asWritten = true;
    else if (nested.name) nested.asWritten = true;
  });
}

/** The whole tag or comment at the start of `src`, as Marked reads it. */
function matchTag(lexer: TokenizerThis["lexer"], src: string) {
  return lexer.options.tokenizer?.rules.inline.tag.exec(src)?.[0];
}

function readTagAttribute(tag: string, name: string): string | null {
  const { body } = new DOMParser().parseFromString(tag, "text/html");
  return body.firstElementChild?.getAttribute(name) ?? null;
}

const codeOrFeedbackPattern =
  /^(?:(`+)(?!`)[\s\S]*?(?<!`)\1(?!`)|`+|\{>>[\s\S]*?<<\}|\{==[\s\S]*?==\}|\{\+\+[\s\S]*?\+\+\}|\{--[\s\S]*?--\}|\{~~[\s\S]*?~~\})/;

/**
 * Finds the closing tag that belongs to an element whose content starts at
 * `from`. Passes over nested elements of the same name, tags that are only
 * text (escaped, in code, in a comment) and tags in a highlight or suggestion,
 * which can't pair with one outside it.
 */
function findClosingTag(
  lexer: TokenizerThis["lexer"],
  src: string,
  name: string,
  from: number,
) {
  let depth = 1;
  let position = from;
  while (position < src.length) {
    const offset = src.slice(position).search(/[<`\\]|\{(?:>>|==|\+\+|--|~~)/);
    if (offset < 0) return null;
    position += offset;

    const rest = src.slice(position);
    if (rest.startsWith("\\")) {
      position += 2;
      continue;
    }
    const tag = matchTag(lexer, rest);
    if (tag?.toLowerCase().replace(/\s/g, "") === `</${name}>`) {
      depth -= 1;
      if (depth === 0) return { end: position, closingTag: tag };
    } else if (
      tag &&
      formattedTagPattern.exec(tag)?.[1].toLowerCase() === name
    ) {
      depth += 1;
    }
    const skipped = tag ?? codeOrFeedbackPattern.exec(rest)?.[0];
    position += skipped?.length ?? 1;
  }
  return null;
}

/** An element the editor has its own formatting for, such as `<b>bold</b>`. */
function matchFormattedHtml(lexer: TokenizerThis["lexer"], src: string) {
  const tag = matchTag(lexer, src);
  const name = tag && formattedTagPattern.exec(tag)?.[1].toLowerCase();
  if (!name) return null;

  const closing = findClosingTag(lexer, src, name, tag.length);
  if (!closing) return null;
  const { end, closingTag } = closing;

  const raw = src.slice(0, end + closingTag.length);
  const content = src.slice(tag.length, end);
  const element = { raw, tag, name, content, closingTag };
  // Line breaks and indentation just inside the tags belong to the tags.
  const [, before, text, after] = /^(\s*)([\s\S]*?)(\s*)$/.exec(content) ?? [];
  if (
    text &&
    before + after &&
    [before, after].every((space) => !space || space.includes("\n")) &&
    /^(?:\s|<|$)/.test(src.slice(raw.length))
  ) {
    element.tag = tag + before;
    element.content = text;
    element.closingTag = after + closingTag;
  }
  if (name !== "a") return element;

  const href = readTagAttribute(tag, "href")?.trim();
  const opensInEditor =
    href && (!isExternalUrl(href) || /^(?:https?:|mailto:|\/\/)/i.test(href));
  return opensInEditor ? { ...element, href } : null;
}

function createRawInlineHtml(html: string): string {
  return `<span ${rawInlineHtmlAttribute}="${encodeRawMarkdownBlock(
    html,
  )}">${escapeHtml(html)}</span>`;
}

/** Comes between an opening tag and its closing tag in a source tag. */
const sourceTagSeparator = "\0";

function withSourceTag(tag: string, source: string): string {
  return tag.replace(
    tagNamePattern,
    `$& ${sourceTagAttribute}="${encodeRawMarkdownBlock(source)}"`,
  );
}

const plainRenderer = new marked.Renderer();

/** An image with other versions of it, for example one for dark mode. */
const picturePattern =
  /^<picture(?:\s[^>]*)?>(?:\s|<source\b[^>]*>)*(<img\b[^>]*>)\s*<\/picture>/i;

/**
 * HTML in the middle of a line. The editor keeps each tag as written: on its
 * own formatting where it has some, and otherwise as a small piece of text.
 */
const inlineHtmlExtension: TokenizerAndRendererExtension = {
  name: "inlineHtml",
  level: "inline",
  start(src) {
    const index = src.search(/<[a-z/!?]/i);
    return index < 0 ? undefined : index;
  },
  tokenizer(src) {
    const formatted = matchFormattedHtml(this.lexer, src);
    if (formatted) {
      const { content, ...element } = formatted;
      const { raw, tag, name, closingTag } = element;
      const { state } = this.lexer;
      const { inLink } = state;
      state.inLink ||= name === "a";
      const tokens = this.lexer.inlineTokens(content);
      state.inLink = inLink;
      return {
        type: "inlineHtml",
        ...element,
        tokens,
        // A save moves outer spaces out of the element, writes a plain closing
        // tag, and joins elements that touch and have the same tag.
        asWritten:
          !content ||
          content !== content.trim() ||
          closingTag.trimStart() !== `</${tag.slice(1, name.length + 1)}>` ||
          src.startsWith(tag, raw.length),
      };
    }

    const picture = picturePattern.exec(src);
    if (picture) {
      return { type: "inlineHtml", raw: picture[0], image: picture[1] };
    }

    const tag = matchTag(this.lexer, src);
    if (!tag) return undefined;
    // Keep the space or line ending after a <br>, which a save would drop.
    const space = /^<br\b/i.test(tag)
      ? /^[ \t]*\n?/.exec(src.slice(tag.length))?.[0]
      : undefined;
    return { type: "inlineHtml", raw: tag + (space ?? "") };
  },
  renderer(token) {
    if (token.asWritten) {
      const content = this.parser.parseInline(token.tokens ?? []);
      return `${createRawInlineHtml(token.tag)}${content}${createRawInlineHtml(token.closingTag)}`;
    }
    if (token.image) return withSourceTag(token.image, token.raw);
    // The closing tag is only worth remembering for the space before it.
    const closing = /^\s/.test(token.closingTag ?? "") ? token.closingTag : "";
    const source = token.tag + (closing && sourceTagSeparator + closing);
    if (token.href) {
      const { href, tokens = [] } = token;
      const link = { type: "link", raw: "", href, text: "", tokens } as const;
      return withSourceTag(this.parser.renderer.link(link), source);
    }
    if (token.tag) {
      // Code holds plain text, including inside feedback. Decode entities
      // normally instead of applying the editor's Markdown escape marks.
      if (token.name === "code") {
        forEachNested(token, (nested) => {
          if (nested.type !== "text") return;
          nested.text = plainRenderer.text(nested as Tokens.Text);
          nested.escaped = true;
        });
      }
      const content = this.parser.parseInline(token.tokens ?? []);
      return `${withSourceTag(token.tag.trimEnd(), source)}${content}</${token.name}>`;
    }
    if (
      /^<br\b/i.test(token.raw) ||
      (/^<img\b/i.test(token.raw) && readTagAttribute(token.raw, "src"))
    ) {
      return withSourceTag(token.raw, token.raw);
    }
    return createRawInlineHtml(token.raw);
  },
};

// As on GitHub, a backslash right before a pipe always escapes it, even when
// another backslash comes first: `a\\|b` in a cell is the text `a\|b`.
const cellPipePattern = /\\\||\|/g;
/** The same, but skipping pipes in code spans, comments and CriticMarkup. */
const cellPipeOutsideSpansPattern =
  /\\\\(?!\|)|\\[|`]|(?<!`)(`+)(?!`).*?(?<!`)\1(?!`)|<!--.*?-->|\{>>.*?<<\}|\{==.*?==\}|\{\+\+.*?\+\+\}|\{--.*?--\}|\{~~.*?~~\}|\{(?:\s*[A-Za-z][\w-]*="(?:\\.|[^"\\])*")+\s*\}|\|/g;

function splitAtPipes(row: string, pattern: RegExp): string[] {
  const cells: string[] = [];
  let cellStart = 0;

  for (const match of row.matchAll(pattern)) {
    if (match[0] !== "|") continue;
    cells.push(row.slice(cellStart, match.index));
    cellStart = match.index + 1;
  }
  cells.push(row.slice(cellStart));

  if (!cells[0]?.trim()) cells.shift();
  if (cells.length > 0 && !cells.at(-1)?.trim()) cells.pop();
  return cells;
}

/**
 * GFM ends a cell at every pipe without a backslash, even one in a code span.
 * Authors forget the backslash, so take a pipe inside a span as part of the text.
 */
function splitTableRow(row: string): string[] {
  return splitAtPipes(row, cellPipeOutsideSpansPattern);
}

/** Fits a row to its table. Text past the last column stays in the last cell. */
function fitToColumns(cells: string[], columnCount: number): string[] {
  const fitted = Array.from(
    { length: columnCount },
    (_, index) => cells[index] ?? "",
  );
  if (cells.slice(columnCount).some((cell) => cell.trim())) {
    fitted[columnCount - 1] = cells.slice(columnCount - 1).join("|");
  }
  return fitted;
}

function tableColumnAlignment(divider: string): Tokens.TableCell["align"] {
  const cell = divider.trim();
  if (cell.endsWith(":")) return cell.startsWith(":") ? "center" : "right";
  return cell.startsWith(":") ? "left" : null;
}

function tokenizeTable(
  this: TokenizerThis["lexer"]["tokenizer"],
  src: string,
): Tokens.Table | false {
  const match = this.rules.block.table.exec(src);
  if (!match || !/[:|]/.test(match[2])) return false;

  const align = splitAtPipes(match[2], cellPipePattern).map(
    tableColumnAlignment,
  );
  // A header has to fit the divider, or GFM doesn't see a table at all.
  const headerCells =
    [splitTableRow(match[1]), splitAtPipes(match[1], cellPipePattern)].find(
      (cells) => cells.length === align.length,
    ) ?? [];
  if (headerCells.length !== align.length) return false;

  const toCells = (cells: string[], header: boolean): Tokens.TableCell[] =>
    cells.map((cell, index) => {
      const text = cell.trim().replaceAll("\\|", "|");
      return {
        text,
        tokens: this.lexer.inline(text),
        header,
        align: align[index] ?? null,
      };
    });
  const rows = match[3]?.trim() ? match[3].trimEnd().split("\n") : [];

  return {
    type: "table",
    raw: match[0],
    align,
    header: toCells(headerCells, true),
    rows: rows.map((row: string) =>
      toCells(fitToColumns(splitTableRow(row), align.length), false),
    ),
  };
}

/** Block parsing that keeps everything in the file visible in rich text. */
export const richTextBlockExtension: MarkedExtension = {
  extensions: [
    rawMarkdownBlockExtension,
    detailsExtension,
    taskCheckboxExtension,
    htmlTextBlockExtension,
    htmlTextExtension,
  ],
  tokenizer: { table: tokenizeTable },
};

/** Inline parsing for the editor, which would drop any HTML it doesn't know. */
export const editorInlineExtension: MarkedExtension = {
  extensions: [inlineHtmlExtension],
  walkTokens: keepConflictingTags,
};

function normalizeMarkdownPath(path: string): string {
  if (path.startsWith("./") || path.startsWith("../")) return path;
  return `./${path.replace(/^\/+/, "")}`;
}

function tableHasUnsupportedMarkdownContent(table: HTMLTableElement): boolean {
  return Boolean(
    table.querySelector(
      "blockquote, h1, h2, h3, h4, h5, h6, hr, ol, pre, table, ul",
    ),
  );
}

function isInListItem(node: HTMLElement): boolean {
  const parent = node.parentElement;
  if (parent?.nodeName === "LI") return true;
  return parent?.parentElement?.dataset.type === "taskItem";
}

function getFirstTableRow(table: HTMLTableElement): HTMLTableRowElement | null {
  return table.rows.length > 0 ? table.rows[0] : null;
}

function isHeaderTableRow(row: HTMLTableRowElement | null): boolean {
  if (!row || row.cells.length === 0) return false;

  return Array.from(row.cells).every((cell) => cell.tagName === "TH");
}

function isMarkdownTableDivider(line: string | undefined): boolean {
  return Boolean(line && /^\|?(?:\s*:?-{3,}:?\s*\|)+\s*$/.test(line));
}

function markdownTableDividerForCell(cell: HTMLTableCellElement): string {
  const alignment = (
    cell.getAttribute("align") ||
    cell.style.textAlign ||
    ""
  ).toLowerCase();

  if (alignment === "left") return ":---";
  if (alignment === "right") return "---:";
  if (alignment === "center") return ":---:";

  return "---";
}

function markdownTableDividerForRow(row: HTMLTableRowElement): string {
  const dividers = Array.from(row.cells).map(markdownTableDividerForCell);
  return `| ${dividers.join(" | ")} |`;
}

function resolveRenderedUrl(
  path: string,
  resolveFileUrl?: MarkdownOptions["resolveFileUrl"],
) {
  if (isExternalUrl(path) || isInPageAnchor(path)) return path;
  return resolveFileUrl?.(path) ?? path;
}

function isYamlFrontmatterDelimiter(line: string): boolean {
  return /^(?:---|\.\.\.)[ \t]*$/.test(line.replace(/\r$/, ""));
}

function isReviewEndmatterMap(value: unknown): boolean {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function hasDocumentLevelComment(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;

  return Object.values(value as Record<string, unknown>).some(
    (entry) =>
      Boolean(entry) &&
      typeof entry === "object" &&
      !Array.isArray(entry) &&
      typeof (entry as Record<string, unknown>).body === "string" &&
      typeof (entry as Record<string, unknown>).by === "string" &&
      typeof (entry as Record<string, unknown>).at === "string" &&
      typeof (entry as Record<string, unknown>).re !== "string",
  );
}

/** Documents from the editor keep `id="c1"` inline, and agents reply in YAML. */
function repliesToInlineComment(value: unknown, body: string): boolean {
  if (!isReviewEndmatterMap(value)) return false;

  return Object.values(value as Record<string, unknown>).some((entry) => {
    const parentId = (entry as Record<string, unknown> | null)?.re;
    return typeof parentId === "string" && body.includes(`id="${parentId}"`);
  });
}

function isRoughdraftReviewEndmatter(endmatter: string): boolean {
  const yamlText = endmatter.replace(/^---[ \t]*(?:\r\n|\n)/, "");
  let parsed: unknown;

  try {
    parsed = parseYaml(yamlText);
  } catch {
    return false;
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return false;
  }

  const record = parsed as Record<string, unknown>;
  return (
    isReviewEndmatterMap(record.comments) ||
    isReviewEndmatterMap(record.suggestions)
  );
}

export function splitYamlFrontmatter(markdown: string): YamlFrontmatterSplit {
  const openingDelimiter = markdown.match(/^---[ \t]*(?:\r\n|\n)/);
  if (!openingDelimiter) return { frontmatter: null, body: markdown };

  let lineStart = openingDelimiter[0].length;

  while (lineStart < markdown.length) {
    const nextLineBreak = markdown.indexOf("\n", lineStart);
    const lineEnd = nextLineBreak === -1 ? markdown.length : nextLineBreak + 1;
    const line = markdown.slice(
      lineStart,
      nextLineBreak === -1 ? lineEnd : lineEnd - 1,
    );

    if (isYamlFrontmatterDelimiter(line)) {
      let bodyStart = lineEnd;

      while (bodyStart < markdown.length) {
        const blankLineBreak = markdown.indexOf("\n", bodyStart);
        const blankLineEnd =
          blankLineBreak === -1 ? markdown.length : blankLineBreak + 1;
        const blankLine = markdown.slice(
          bodyStart,
          blankLineBreak === -1 ? blankLineEnd : blankLineEnd - 1,
        );

        if (blankLine.replace(/\r$/, "").trim() !== "") break;
        bodyStart = blankLineEnd;
      }

      return {
        frontmatter: markdown.slice(0, bodyStart),
        body: markdown.slice(bodyStart),
      };
    }

    lineStart = lineEnd;
  }

  return { frontmatter: null, body: markdown };
}

export function prependYamlFrontmatter(
  markdown: string,
  frontmatter?: string | null,
): string {
  if (!frontmatter) return markdown;
  // At the end of a file, the closing `---` can be without a line break.
  const needsBreak = !frontmatter.endsWith("\n") && markdown.trim();
  const lineBreak = frontmatter.includes("\r\n") ? "\r\n" : "\n";
  return `${frontmatter}${needsBreak ? lineBreak : ""}${markdown}`;
}

export function splitYamlDocumentMetadata(
  markdown: string,
): YamlDocumentMetadataSplit {
  const { frontmatter, body } = splitYamlFrontmatter(markdown);
  const matches = [...body.matchAll(/\n---[ \t]*\r?\n/g)];
  const match = matches.at(-1);

  if (!match || match.index === undefined) {
    return { frontmatter, body, endmatter: null };
  }

  const endmatter = body.slice(match.index);
  const candidate = endmatter.replace(/^\n/, "");

  const precedingBody = body.slice(0, match.index);
  if (!isRoughdraftReviewEndmatter(candidate)) {
    return { frontmatter, body, endmatter: null };
  }
  if (!precedingBody.includes("{#")) {
    const yamlText = candidate.replace(/^---[ \t]*(?:\r\n|\n)/, "");
    const parsed = parseYaml(yamlText) as Record<string, unknown> | null;
    if (
      !hasDocumentLevelComment(parsed?.comments) &&
      !repliesToInlineComment(parsed?.comments, precedingBody)
    ) {
      return { frontmatter, body, endmatter: null };
    }
  }

  return {
    frontmatter,
    body: body.slice(0, match.index).replace(/\s*$/, "\n"),
    endmatter: candidate,
  };
}

export function appendYamlEndmatter(
  markdown: string,
  endmatter?: string | null,
): string {
  return endmatter
    ? `${markdown.replace(/\s*$/, "\n")}\n${endmatter}`
    : markdown;
}

/** A code block's text. Marked can leave the last line ending on it. */
export function codeBlockText(token: Tokens.Code): string {
  return token.text.replace(/\n$/, "");
}

export function createMarkedRenderer(options?: MarkdownOptions) {
  const renderer = new marked.Renderer();
  const baseRenderer = new marked.Renderer();
  const resolveFileUrl = options?.resolveFileUrl;
  const resolveLinkUrl = options?.resolveLinkUrl;

  renderer.code = (token) => {
    const language = (token.lang || "").match(/\S+/)?.[0];
    const text = codeBlockText(token);
    const content = token.escaped ? text : escapeHtml(text);
    const classAttr = language
      ? ` class="language-${escapeHtml(language)}"`
      : "";

    return `<pre><code${classAttr}>${content}</code></pre>\n`;
  };

  renderer.link = function ({ href, title, tokens, raw }) {
    const rawHref = href || "";
    const renderedHref = resolveRenderedUrl(
      rawHref,
      (path) => resolveLinkUrl?.(path) ?? resolveFileUrl?.(path) ?? null,
    );
    const text = this.parser.parseInline(tokens);
    const titleAttr = title ? ` title="${escapeHtml(title)}"` : "";
    const markdownSrcAttr = ` data-markdown-src="${escapeHtml(rawHref)}"`;
    const autolinkAttr =
      !title && raw?.startsWith("<") && raw.endsWith(">")
        ? ' data-markdown-autolink="true"'
        : "";
    const externalAttr =
      isExternalUrl(rawHref) && !rawHref.startsWith("mailto:")
        ? ' target="_blank" rel="noreferrer noopener"'
        : "";

    return `<a href="${escapeHtml(renderedHref)}"${titleAttr}${markdownSrcAttr}${autolinkAttr}${externalAttr}>${text}</a>`;
  };

  renderer.image = ({ href, title, text }) => {
    const rawHref = href || "";
    const renderedHref = resolveRenderedUrl(rawHref, resolveFileUrl);
    const alt = text || "";
    const titleAttr = title ? ` title="${escapeHtml(title)}"` : "";
    const markdownSrcAttr = ` data-markdown-src="${escapeHtml(rawHref)}"`;

    return `<img src="${escapeHtml(renderedHref)}" alt="${escapeHtml(alt)}"${titleAttr}${markdownSrcAttr}>`;
  };

  // Tiptap drops text that is only a line break, which would join the words,
  // links or badges on either side of it.
  renderer.text = function (token) {
    return /^\s*\n\s*$/.test(token.raw)
      ? " "
      : baseRenderer.text.call(this, token);
  };

  renderer.list = function (token) {
    const checkboxOf = ({ tokens: [first] }: Tokens.ListItem) =>
      first?.type === "checkbox" ? first : null;
    const hasTaskItems = token.items.some(checkboxOf);
    if (!hasTaskItems) {
      return baseRenderer.list.call(this, token);
    }

    const items = token.items
      .map((item) => {
        const checked = Boolean(checkboxOf(item)?.checked);
        const inner = this.parser.parse(item.tokens);
        return `<li data-type="taskItem" data-checked="${checked}"><label><input type="checkbox"${
          checked ? ' checked="checked"' : ""
        }><span></span></label><div>${inner}</div></li>`;
      })
      .join("");

    return `<ul data-type="taskList">${items}</ul>`;
  };

  return renderer;
}

/** Markdown for a details block or its heading, or null for anything else. */
function detailsToMarkdown(content: string, element: Element): string | null {
  if (element.hasAttribute(detailsAttribute)) {
    return `\n\n${content.trim()}\n\n</details>\n\n`;
  }
  if (!element.hasAttribute(detailsSourceAttribute)) return null;

  const { opening, closing } = decodeDetailsSource(
    element.getAttribute(detailsSourceAttribute),
  );
  const heading = content.trim();
  const written =
    heading && !closing
      ? `${opening}\n<summary>${heading}</summary>`
      : `${opening}${heading}${closing}`;
  return `\n\n${written}\n\n`;
}

// Where a tag, comment or autolink could begin. Formatting can end the text
// before the rest of a tag, so a "<" with nothing after it counts too.
const tagStartPattern = /(\\*)<(?=[!?]|\/?(?:[a-z]|$))/gi;

/**
 * Text such as `<Button>` would be read back as HTML and vanish from the page.
 * Backslashes before it are doubled so that they don't undo the escape.
 */
function escapeTagStarts(text: string): string {
  return text.replace(tagStartPattern, "$1$1\\<");
}

/** Link definitions such as `[guide]: ./guide.md`, which the editor doesn't show. */
export function findLinkDefinitions(markdown: string): string[] {
  const definitions: string[] = [];
  if (markdown.includes("]:")) {
    marked.walkTokens(Lexer.lex(markdown), (token) => {
      if (token.type === "def") definitions.push(token.raw.trim());
    });
  }
  return definitions;
}

/**
 * Text that looks like a link definition would vanish from the page, and turn
 * `[guide]` into a link wherever else it is in the file.
 */
function escapeLinkDefinitions(text: string): string {
  if (!text.includes("]:")) return text;
  return Lexer.lex(text)
    .map(({ type, raw }) => (type === "def" ? raw.replace("[", "\\[") : raw))
    .join("");
}

/** Attributes in the order given, leaving out those with no value. */
function writeAttributes(attributes: Record<string, string | null>): string {
  return Object.entries(attributes)
    .filter(([, value]) => value)
    .map(([name, value]) => ` ${name}="${escapeHtml(value ?? "")}"`)
    .join("");
}

/** Formatting in an HTML element, where Markdown would only be text. */
function formattingToHtml(content: string, element: HTMLElement): string {
  const read = (name: string) => element.getAttribute(name);
  const title = read("title");
  switch (element.nodeName) {
    case "BR":
      return "<br>";
    case "IMG": {
      const src = read("data-markdown-src") || read("src");
      const [alt, width, height] = ["alt", "width", "height"].map(read);
      return `<img${writeAttributes({ src, alt, title, width, height })}>`;
    }
    case "A": {
      const href = read("data-markdown-src") || read("href");
      return `<a${writeAttributes({ href, title })}>${content}</a>`;
    }
    default: {
      const name = element.nodeName.toLowerCase();
      return `<${name}>${content}</${name}>`;
    }
  }
}

/** Gives an element the tag name for what it is in the editor now. */
function fitSourceElement(
  { opening, closing }: SourceElement,
  nodeName: string,
): SourceElement {
  const name = tagNamePattern.exec(opening)?.[0].slice(1).toUpperCase() ?? "";
  // The editor shows `<div>` as a paragraph too.
  const fits =
    nodeName === "P" ? !/^H[1-6]$/.test(name) : !name || name === nodeName;
  if (fits) return { opening, closing };
  const next = nodeName.toLowerCase();
  return {
    opening: opening.replace(tagNamePattern, `<${next}`),
    closing: closing.replace(/<\/[a-z][\w:-]*/i, `</${next}`),
  };
}

/** The same for `<summary>`, where a backslash is only text to GitHub. */
function escapeHeadingTagStarts(text: string): string {
  return text.replace(tagStartPattern, "$1$1&lt;");
}

const htmlStructureSelector = ["table", "ol", "ul"]
  .map((name) => `${name}[${sourceTagAttribute}]`)
  .join(",");

/** Tiptap flattens table sections into rows. Keep identical adjacent bodies distinct. */
export function readSourceSection(row: HTMLElement) {
  const section = row.parentElement;
  if (!section?.matches("thead, tbody, tfoot")) return null;
  const source = section.getAttribute(sourceTagAttribute);
  if (!source) return row.getAttribute(sourceSectionAttribute);
  const index = Array.from(section.parentElement?.children ?? []).indexOf(
    section,
  );
  return source + encodeRawMarkdownBlock(sourceTagSeparator + index);
}

/** New rows between two authored rows don't split their section. */
function adjacentSection(
  row: Element,
  direction: "previousElementSibling" | "nextElementSibling",
) {
  let sibling = row[direction];
  while (sibling && !sibling.hasAttribute(sourceTagAttribute)) {
    sibling = sibling[direction];
  }
  return sibling?.getAttribute(sourceSectionAttribute);
}

/** Keep new rows, cells and items in the same format as their parent. */
function htmlStructureToMarkdown(content: string, element: Element) {
  const name = element.nodeName.toLowerCase();
  const source = element.getAttribute(sourceTagAttribute);
  // Tiptap supplies a tbody even when the author didn't.
  if (name === "tbody" && !source) return content;
  const [opening, closing] = source
    ? decodeRawMarkdownBlock(source).split(sourceTagSeparator)
    : [`<${name}>`, `</${name}>`];
  let html = `${opening}${content}${closing ?? ""}`;
  const section = element.getAttribute(sourceSectionAttribute);
  if (name === "tr" && section) {
    const [start, end] =
      decodeRawMarkdownBlock(section).split(sourceTagSeparator);
    if (adjacentSection(element, "previousElementSibling") !== section)
      html = start + html;
    if (adjacentSection(element, "nextElementSibling") !== section)
      html += end ?? "";
  }
  return element.parentElement?.closest(htmlStructureSelector)
    ? html
    : `\n\n${html}\n\n`;
}

function isHtmlStructure(element: Element) {
  return (
    structureNode.test(element.nodeName) &&
    Boolean(element.closest(htmlStructureSelector))
  );
}

/**
 * Two numbered lists in a row are one list in Markdown unless their numbers are
 * punctuated differently, so every other one is written `1)`.
 */
function orderedListDelimiter(list: Element): "." | ")" {
  const previous = list.previousElementSibling;
  return previous?.nodeName === "OL" &&
    !previous.hasAttribute(sourceTagAttribute) &&
    orderedListDelimiter(previous) === "."
    ? ")"
    : ".";
}

export function createTurndownService(): TurndownService {
  const service = new TurndownService({
    headingStyle: "atx",
    codeBlockStyle: "fenced",
    bulletListMarker: "-",
    blankReplacement(content, node) {
      const element = node as unknown as Element;
      if (isHtmlStructure(element))
        return htmlStructureToMarkdown(content, element);
      if (element.nodeName === "P" && element.closest(htmlStructureSelector))
        return "";
      const details = detailsToMarkdown(content, element);
      if (details !== null) return details;

      if (node.hasAttribute(rawMarkdownBlockAttribute)) {
        return `\n\n${decodeRawMarkdownBlock(
          node.getAttribute(rawMarkdownBlockAttribute) ?? "",
        ).trimEnd()}\n\n`;
      }

      return (node as HTMLElement & { isBlock?: boolean }).isBlock
        ? "\n\n"
        : "";
    },
  });

  service.use(tables as Parameters<TurndownService["use"]>[0]);
  service.use(taskListItems as Parameters<TurndownService["use"]>[0]);

  service.addRule("compactListItem", {
    filter: "li",
    replacement(content, node, options) {
      let prefix = `${options.bulletListMarker} `;
      const parent = node.parentNode;
      if (parent && parent.nodeName === "OL") {
        const start = (parent as HTMLOListElement).getAttribute("start");
        const index = Array.prototype.indexOf.call(parent.children, node);
        const number = start ? Number(start) + index : index + 1;
        prefix = `${number}${orderedListDelimiter(parent as Element)} `;
      }

      // Lines belong to the item only when indented as far as its text.
      const item = content
        .replace(/^\n+|\n+$/g, "")
        .replace(/\n(?=[^\n])/g, `\n${" ".repeat(prefix.length)}`);

      // The editor keeps a task's checkbox and its text in separate elements.
      const isTask = (node as HTMLElement).dataset.type === "taskItem";
      const text = isTask ? item.replace(/^(\[[ x]\])\s+/, "$1 ") : item;

      return prefix + text + (node.nextSibling ? "\n" : "");
    },
  });

  // The editor wraps item text in a paragraph, which would otherwise put a
  // blank line between the text and the list nested under it.
  service.addRule("compactNestedList", {
    filter: (node) =>
      (node.nodeName === "UL" || node.nodeName === "OL") && isInListItem(node),
    replacement: (content) => `\n${content}\n`,
  });
  service.addRule("paragraph", {
    filter: "p",
    replacement(content, node) {
      const isNestedListLabel =
        isInListItem(node) &&
        /^[OU]L$/.test(node.nextElementSibling?.nodeName ?? "");
      const text = escapeLinkDefinitions(content);
      return `\n\n${text}${isNestedListLabel ? "\n" : "\n\n"}`;
    },
  });

  // Asked for every cell, which is slow to look up each time in a large table.
  const nestedTables = new WeakMap<HTMLTableElement, boolean>();
  const holdsTable = (table: HTMLTableElement) => {
    const known = nestedTables.get(table);
    if (known !== undefined) return known;
    const holds = table.querySelector("table") !== null;
    nestedTables.set(table, holds);
    return holds;
  };

  // The plugin's own rule writes "a || b" as "a \\| b".
  service.addRule("losslessTableCell", {
    filter: ["th", "td"],
    replacement(content, node) {
      const cell = node as HTMLTableCellElement;
      const table = cell.closest("table");
      const isWholeTable =
        table?.rows.length === 1 && table.rows[0]?.cells.length === 1;
      if (
        !table ||
        holdsTable(table) ||
        (isWholeTable && cell.tagName === "TD")
      ) {
        return content;
      }

      const text = content
        .trim()
        .replaceAll("\n", "<br>")
        .replaceAll("|", "\\|")
        .padEnd(3);
      const spanned = " |    ".repeat(Math.max(cell.colSpan - 1, 0));
      return `${cell.previousElementSibling ? " " : "| "}${text}${spanned} |`;
    },
  });

  service.addRule("tiptapHeaderTable", {
    filter(node) {
      if (node.tagName !== "TABLE") return false;

      const table = node as HTMLTableElement;
      return (
        !tableHasUnsupportedMarkdownContent(table) &&
        isHeaderTableRow(getFirstTableRow(table))
      );
    },
    replacement(content, node) {
      const table = node as HTMLTableElement;
      const headerRow = getFirstTableRow(table);
      if (!headerRow) return content;

      const lines = content.replace(/\n+/g, "\n").trim().split("\n");
      if (lines.length === 0) return content;

      if (!isMarkdownTableDivider(lines[1])) {
        lines.splice(1, 0, markdownTableDividerForRow(headerRow));
      }

      const captionContent = table.caption?.textContent || "";
      const caption = captionContent ? `${captionContent}\n\n` : "";

      return `\n\n${caption}${lines.join("\n")}\n\n`;
    },
  });

  // Turndown escapes far more than it needs to, which makes edits noisy.
  service.escape = escapeTagStarts;

  // The editor already restored these backslashes. Treating them as typed
  // text would turn an authored \< into \\\<. Adjacent escapes can merge.
  service.addRule("escapedTagStart", {
    filter: (node) =>
      node.nodeName === "SPAN" &&
      node.getAttribute("data-markdown-escape") === "\\<" &&
      !node.childElementCount &&
      /^(?:\\<)+$/.test(node.textContent ?? ""),
    replacement: (_content, node) => node.textContent ?? "",
  });

  service.addRule("markdownAwareLinks", {
    filter: "a",
    replacement(content, node) {
      const element = node as HTMLAnchorElement;
      const href =
        element.getAttribute("data-markdown-src") ||
        element.getAttribute("href") ||
        "";
      const normalizedHref =
        isExternalUrl(href) || isInPageAnchor(href)
          ? href
          : normalizeMarkdownPath(href);
      const title = element.getAttribute("title");
      const titleMarkdown = title
        ? ` "${title.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`
        : "";

      if (
        element.getAttribute("data-markdown-autolink") === "true" &&
        !titleMarkdown
      ) {
        return href.startsWith("mailto:")
          ? `<${href.slice("mailto:".length)}>`
          : `<${normalizedHref}>`;
      }

      return `[${content}](${normalizedHref}${titleMarkdown})`;
    },
  });

  service.addRule("markdownAwareImages", {
    filter: "img",
    replacement(_content, node) {
      const element = node as HTMLImageElement;
      const src =
        element.getAttribute("data-markdown-src") ||
        element.getAttribute("src") ||
        "";
      const normalizedSrc = isExternalUrl(src)
        ? src
        : normalizeMarkdownPath(src);
      const alt = element.getAttribute("alt") || "";
      const title = element.getAttribute("title");
      const titleMarkdown = title
        ? ` "${title.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`
        : "";
      return `![${alt}](${normalizedSrc}${titleMarkdown})`;
    },
  });

  service.addRule("markdownStrikethrough", {
    filter: (node) =>
      node.nodeName === "DEL" ||
      node.nodeName === "S" ||
      node.nodeName === "STRIKE",
    replacement(content) {
      return `~~${content}~~`;
    },
  });

  service.addRule("details", {
    filter: (node) =>
      node.hasAttribute(detailsAttribute) ||
      node.hasAttribute(detailsSourceAttribute),
    replacement(content, node) {
      const element = node as HTMLElement;
      const source = element.getAttribute(detailsSourceAttribute);
      if (source === null)
        return detailsToMarkdown(content, element) ?? content;

      // Turndown wrote `content` as Markdown before it got to the heading.
      const escapeText = service.escape;
      service.escape = escapeHeadingTagStarts;
      try {
        const heading = service.turndown(element.innerHTML);
        return detailsToMarkdown(heading, element) ?? heading;
      } finally {
        service.escape = escapeText;
      }
    },
  });

  service.addRule("rawMarkdownBlock", {
    filter: (node) =>
      node.nodeType === 1 &&
      (node as HTMLElement).hasAttribute(rawMarkdownBlockAttribute),
    replacement(_content, node) {
      const encoded =
        (node as HTMLElement).getAttribute(rawMarkdownBlockAttribute) ?? "";
      return `\n\n${decodeRawMarkdownBlock(encoded).trimEnd()}\n\n`;
    },
  });

  service.addRule("rawInlineHtml", {
    filter: (node) => node.hasAttribute(rawInlineHtmlAttribute),
    replacement: (_content, node) =>
      decodeRawMarkdownBlock(
        (node as HTMLElement).getAttribute(rawInlineHtmlAttribute) ?? "",
      ),
  });

  // Set while the text of an HTML element is written.
  let inHtmlElement = false;

  service.addRule("htmlFormatting", {
    filter: (node) =>
      inHtmlElement &&
      /^(?:A|B|BR|CODE|DEL|EM|I|IMG|S|STRONG)$/.test(node.nodeName),
    replacement: (content, node) =>
      formattingToHtml(content, node as HTMLElement),
  });

  service.addRule("sourceTag", {
    // Markdown has no underline of its own, so it is always written as a tag.
    filter: (node) =>
      node.nodeName === "U" ||
      (node.hasAttribute(sourceTagAttribute) &&
        (inHtmlElement || !needsBackticks(node))),
    replacement(content, node) {
      const source = (node as HTMLElement).getAttribute(sourceTagAttribute);
      const [tag, closing] = source
        ? decodeRawMarkdownBlock(source).split(sourceTagSeparator)
        : ["<u>"];
      if (node.nodeName === "BR" || node.nodeName === "IMG") return tag;
      return `${tag}${content}${closing ?? `</${tagNamePattern.exec(tag)?.[0].slice(1)}>`}`;
    },
  });

  service.addRule("htmlStructure", {
    filter: isHtmlStructure,
    replacement: (content, node) =>
      htmlStructureToMarkdown(content, node as HTMLElement),
  });

  service.addRule("sourceElement", {
    filter: (node) =>
      node.hasAttribute(sourceElementAttribute) ||
      (node.nodeName === "P" && Boolean(node.closest(htmlStructureSelector))),
    replacement(content, node) {
      const element = node as HTMLElement;
      const source = readSourceElement(element);
      if (!source.opening && node.nodeName !== "P") {
        return `\n\n${"#".repeat(Number(node.nodeName[1]))} ${content}\n\n`;
      }

      // Turndown wrote `content` as Markdown before it got to the element.
      const escapeText = service.escape;
      service.escape = (text) => text.replace(tagStartPattern, "$1&lt;");
      inHtmlElement = true;
      try {
        const { opening, closing } = fitSourceElement(source, node.nodeName);
        const text = service.turndown(element.innerHTML);
        const html = `${opening}${text}${closing}`;
        return element.closest(htmlStructureSelector)
          ? html
          : `\n\n${html}\n\n`;
      } finally {
        service.escape = escapeText;
        inHtmlElement = false;
      }
    },
  });

  return service;
}

// Backticks can hold text that would be formatted inside a tag.
function needsBackticks(node: Element) {
  return node.nodeName === "CODE" && /[*`]/.test(node.textContent ?? "");
}

/** Protect authored HTML before Turndown adds any feedback delimiters. */
export function protectSourceTags(root: ParentNode) {
  for (const code of root.querySelectorAll("code")) {
    // Inside an HTML block even newly applied code is saved as HTML.
    if (
      !code.closest(`[${sourceElementAttribute}]`) &&
      (!code.hasAttribute(sourceTagAttribute) || needsBackticks(code))
    ) {
      continue;
    }
    // Code can contain feedback spans. Escape only their text, including
    // literal arrows that would otherwise look like substitution separators.
    const walker = document.createTreeWalker(code, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      node.nodeValue =
        node.nodeValue
          ?.replace(/&(?=#?\w+;)/g, "&amp;")
          .replaceAll("<", "&lt;")
          .replaceAll(">", "&gt;") ?? "";
    }
  }

  // Stop Turndown from trimming spaces around a <br> the author wrote.
  for (const br of root.querySelectorAll(`br[${sourceTagAttribute}]`)) {
    const span = document.createElement("span");
    span.setAttribute(
      rawInlineHtmlAttribute,
      br.getAttribute(sourceTagAttribute) ?? "",
    );
    span.textContent = "br";
    br.replaceWith(span);
  }
}

const editorMarked = new Marked(richTextBlockExtension, editorInlineExtension);
const turndown = createTurndownService();

/**
 * Collapse runs of 3+ newlines to 2 and remove the blank line that
 * Turndown inserts before/after ATX headings.  This keeps block
 * separation where it matters (between consecutive paragraphs) while
 * producing a more compact output that round-trips with fewer
 * gratuitous whitespace changes.
 */
export function normalizeBlockSpacing(md: string): string {
  let normalized = md.replace(/\n{3,}/g, "\n\n");
  // Remove blank line immediately before a heading. After a details block's
  // tags it has to stay, or GitHub reads the heading as part of the HTML.
  normalized = normalized.replace(
    /(?<!<\/?summary>|<details[^\n>]*>)\n\n(#{1,6} )/gi,
    "\n$1",
  );
  // Remove blank line immediately after a heading line.
  normalized = normalized.replace(/(^#{1,6} [^\n]+)\n\n/gm, "$1\n");
  return normalized;
}

export function toMarkdown(html: string): string {
  const template = document.createElement("template");
  template.innerHTML = html;
  protectSourceTags(template.content);
  return normalizeBlockSpacing(
    `${turndown.turndown(template.content).trimEnd()}\n`,
  );
}

export function toHtml(markdown: string, options?: MarkdownOptions): string {
  return editorMarked.parse(markdown, {
    async: false,
    gfm: true,
    renderer: createMarkedRenderer(options),
  }) as string;
}
