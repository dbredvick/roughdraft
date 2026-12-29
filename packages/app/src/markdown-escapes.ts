import { type JSONContent, Mark } from "@tiptap/core";
import { type MarkedExtension, Tokenizer, type Tokens } from "marked";
import { escapeHtml } from "./markdown";

const entity = /&(?:#\d{1,7}|#[xX][\da-fA-F]{1,6}|[a-zA-Z]\w*);/;
const entityOrHtmlCharacter = new RegExp(`${entity.source}|[&<>"]`, "g");

// Only the editor needs to remember the spelling behind a visible character.
// Marked tokenizes backslash escapes, but leaves entities inside text tokens.
function renderEscapedText(token: Tokens.Text | Tokens.Escape) {
  // Carry the spelling through DOM parsing. ProseMirror would trim a decoded
  // &#32; at the end of a block or collapse the plain space after it.
  const span = (source: string) => {
    const html = escapeHtml(source);
    return `<span data-markdown-escape="${html}">${html}</span>`;
  };

  if (token.type === "escape") return span(token.raw);
  if (token.tokens || token.escaped || !token.text.includes("&")) return false;

  return token.text.replace(entityOrHtmlCharacter, (part) =>
    part.length > 1 ? span(part) : escapeHtml(part),
  );
}

// Marked normally removes the backslashes around literal brackets before
// tokenizing a link label. Leave them for the inline escape tokenizer instead.
// Use local rules so image alt text and other parsers keep their defaults.
function linkTokenizer(parent: Tokenizer) {
  const tokenizer = new Tokenizer(parent.options);
  tokenizer.lexer = parent.lexer;
  tokenizer.rules = {
    ...parent.rules,
    other: { ...parent.rules.other, outputLinkReplace: /(?!)/ },
  };
  return tokenizer;
}

export const markdownEscapes: MarkedExtension = {
  renderer: { text: renderEscapedText },
  tokenizer: {
    link(src) {
      return src.startsWith("[") ? linkTokenizer(this).link(src) : false;
    },
    reflink(src, links) {
      return src.startsWith("[")
        ? linkTokenizer(this).reflink(src, links)
        : false;
    },
  },
};

// Pasted HTML can carry the same attribute. Derive the literal from a single
// escape so an arbitrary attribute can never replace the visible text.
function readMarkdownEscape(element: HTMLElement) {
  const source = element.getAttribute("data-markdown-escape") ?? "";
  if (/^\\[!"#$%&'()*+,\-./:;<=>?@[\]\\^_`{|}~]$/.test(source)) {
    return source.slice(1);
  }
  if (entity.exec(source)?.[0] !== source) {
    return null;
  }
  const decoder = document.createElement("textarea");
  decoder.innerHTML = source;
  return decoder.value;
}

export const MarkdownEscape = Mark.create({
  name: "markdownEscape",
  inclusive: false,
  addAttributes() {
    return {
      source: {
        parseHTML: (element) => element.getAttribute("data-markdown-escape"),
        renderHTML: ({ source }) => ({ "data-markdown-escape": source }),
      },
      literal: {
        parseHTML: readMarkdownEscape,
        rendered: false,
      },
    };
  },
  parseHTML() {
    return [{ tag: "span[data-markdown-escape]" }];
  },
  renderHTML({ HTMLAttributes }) {
    return ["span", HTMLAttributes, 0];
  },
});

// Decode after ProseMirror parses the HTML, then restore the source before
// Turndown trims whitespace. Adjacent identical marks can merge, and a
// replacement can inherit the old mark, so only convert matching text.
export function convertMarkdownEscapes(
  node: JSONContent,
  to: "literal" | "source",
): JSONContent {
  if (node.content) {
    return {
      ...node,
      content: node.content.map((child) => convertMarkdownEscapes(child, to)),
    };
  }
  if (!node.text || node.marks?.some((mark) => mark.type === "code")) {
    return node;
  }
  const attrs = node.marks?.find(
    (mark) => mark.type === "markdownEscape",
  )?.attrs;
  if (!attrs?.literal || !attrs.source) return node;
  const from = to === "literal" ? "source" : "literal";
  return { ...node, text: node.text.replaceAll(attrs[from], attrs[to]) };
}
