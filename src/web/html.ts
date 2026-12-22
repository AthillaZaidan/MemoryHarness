export interface HtmlElement {
  tag: string;
  attributes: Readonly<Record<string, string>>;
  children: HtmlNode[];
}

export type HtmlNode = HtmlElement | string;

const NAMED_ENTITIES: ReadonlyMap<string, string> = new Map(
  Object.entries({
    amp: "&",
    lt: "<",
    gt: ">",
    quot: '"',
    apos: "'",
    nbsp: " ",
    copy: "©",
    reg: "®",
    trade: "™",
    hellip: "…",
    mdash: "—",
    ndash: "–",
    lsquo: "‘",
    rsquo: "’",
    ldquo: "“",
    rdquo: "”",
    laquo: "«",
    raquo: "»",
    bull: "•",
    middot: "·",
    times: "×",
    divide: "÷",
    deg: "°",
    plusmn: "±",
    para: "¶",
    sect: "§",
    larr: "←",
    uarr: "↑",
    rarr: "→",
    darr: "↓",
    harr: "↔",
    rArr: "⇒",
    check: "✓",
    euro: "€",
    pound: "£",
    yen: "¥",
    cent: "¢",
    le: "≤",
    ge: "≥",
    ne: "≠",
    infin: "∞",
    shy: "",
    zwnj: "",
    zwj: "",
    ensp: " ",
    emsp: " ",
    thinsp: " ",
  }),
);

const VOID_TAGS: ReadonlySet<string> = new Set([
  "area",
  "base",
  "br",
  "col",
  "embed",
  "hr",
  "img",
  "input",
  "link",
  "meta",
  "param",
  "source",
  "track",
  "wbr",
]);

const RAW_TEXT_TAGS: ReadonlySet<string> = new Set(["script", "style", "textarea", "title"]);

const CLOSED_BY: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ["li", new Set(["li"])],
  ["dt", new Set(["dt", "dd"])],
  ["dd", new Set(["dt", "dd"])],
  ["tr", new Set(["tr", "td", "th"])],
  ["td", new Set(["td", "th"])],
  ["th", new Set(["td", "th"])],
  ["tbody", new Set(["thead", "tbody", "tr", "td", "th"])],
  ["tfoot", new Set(["thead", "tbody", "tr", "td", "th"])],
  ["option", new Set(["option"])],
]);

const SCOPE_TAGS: ReadonlySet<string> = new Set(["ul", "ol", "dl", "table", "select", "#root"]);

const CLOSES_PARAGRAPH: ReadonlySet<string> = new Set([
  "address",
  "article",
  "aside",
  "blockquote",
  "div",
  "dl",
  "fieldset",
  "figure",
  "footer",
  "form",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "header",
  "hr",
  "main",
  "nav",
  "ol",
  "p",
  "pre",
  "section",
  "table",
  "ul",
]);

const MAX_DEPTH = 256;
const TAG_NAME = /[a-zA-Z][^\s/>]*/y;
const ATTRIBUTE = /[\s/]*([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]*)))?/y;

export function decodeEntities(text: string): string {
  return text.replace(/&(?:#(\d{1,7})|#[xX]([\da-fA-F]{1,6})|([a-zA-Z]\w{1,31}));/g, (...match) => {
    const [whole, decimal, hex, name] = match as [string, string?, string?, string?];
    if (name !== undefined) return NAMED_ENTITIES.get(name) ?? whole;
    const code = decimal === undefined ? Number.parseInt(hex!, 16) : Number(decimal);
    const isValid = code > 0 && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff);
    return isValid ? String.fromCodePoint(code) : "\ufffd";
  });
}

interface OpenTag {
  tag: string;
  attributes: Record<string, string>;
  end: number;
}

function readOpenTag(html: string, start: number): OpenTag | undefined {
  TAG_NAME.lastIndex = start + 1;
  const name = TAG_NAME.exec(html)?.[0];
  if (!name) return undefined;
  const attributes: Record<string, string> = Object.create(null) as Record<string, string>;
  let position = start + 1 + name.length;
  while (position < html.length && html[position] !== ">") {
    ATTRIBUTE.lastIndex = position;
    const match = ATTRIBUTE.exec(html);
    if (!match) {
      position += 1;
      continue;
    }
    const [token, key, double, single, bare] = match;
    const value = double ?? single ?? bare ?? "";
    attributes[key!.toLowerCase()] ??= decodeEntities(value);
    position += token.length;
  }
  return { tag: name.toLowerCase(), attributes, end: Math.min(position + 1, html.length) };
}

class TreeBuilder {
  readonly root: HtmlElement = { tag: "#root", attributes: {}, children: [] };
  private readonly stack: HtmlElement[] = [this.root];

  text(value: string): void {
    if (value) this.current.children.push(decodeEntities(value));
  }

  raw(tag: string, attributes: Record<string, string>, content: string): void {
    this.current.children.push({ tag, attributes, children: content ? [content] : [] });
  }

  open({ tag, attributes }: OpenTag): void {
    if (CLOSES_PARAGRAPH.has(tag)) this.closeImplied(new Set(["p"]));
    const implied = CLOSED_BY.get(tag);
    if (implied) this.closeImplied(implied);
    const element: HtmlElement = { tag, attributes, children: [] };
    this.current.children.push(element);
    if (!VOID_TAGS.has(tag) && this.stack.length < MAX_DEPTH) this.stack.push(element);
  }

  close(tag: string): void {
    const index = this.stack.findLastIndex((element) => element.tag === tag);
    if (index > 0) this.stack.length = index;
  }

  private get current(): HtmlElement {
    return this.stack.at(-1)!;
  }

  private closeImplied(tags: ReadonlySet<string>): void {
    for (let index = this.stack.length - 1; index > 0; index -= 1) {
      const { tag } = this.stack[index]!;
      if (SCOPE_TAGS.has(tag)) return;
      if (tags.has(tag)) {
        this.stack.length = index;
        index = this.stack.length;
      }
    }
  }
}

export function parseHtml(html: string): HtmlElement {
  const builder = new TreeBuilder();
  const lower = html.toLowerCase();
  let position = 0;
  while (position < html.length) {
    const start = html.indexOf("<", position);
    if (start === -1) {
      builder.text(html.slice(position));
      break;
    }
    const next = html[start + 1] ?? "";
    if (!/[a-zA-Z/!?]/.test(next)) {
      builder.text(html.slice(position, start + 1));
      position = start + 1;
      continue;
    }
    builder.text(html.slice(position, start));
    if (html.startsWith("<!--", start)) {
      const end = html.indexOf("-->", start + 4);
      position = end === -1 ? html.length : end + 3;
      continue;
    }
    if (next === "!" || next === "?" || next === "/") {
      const end = html.indexOf(">", start);
      if (next === "/") {
        const name = lower.slice(start + 2, end === -1 ? undefined : end).trim();
        builder.close(name.split(/[\s/]/, 1)[0]!);
      }
      position = end === -1 ? html.length : end + 1;
      continue;
    }
    const opened = readOpenTag(html, start)!;
    position = opened.end;
    if (!RAW_TEXT_TAGS.has(opened.tag)) {
      builder.open(opened);
      continue;
    }
    const end = lower.indexOf(`</${opened.tag}`, position);
    const stop = end === -1 ? html.length : end;
    const content = html.slice(position, stop);
    const isPlain = opened.tag === "title" || opened.tag === "textarea";
    builder.raw(opened.tag, opened.attributes, isPlain ? decodeEntities(content) : content);
    const close = html.indexOf(">", stop);
    position = close === -1 ? html.length : close + 1;
  }
  return builder.root;
}

export function findElement(
  root: HtmlElement,
  matches: (element: HtmlElement) => boolean,
): HtmlElement | undefined {
  for (const child of root.children) {
    if (typeof child === "string") continue;
    const found = matches(child) ? child : findElement(child, matches);
    if (found) return found;
  }
  return undefined;
}

export function rawText(node: HtmlNode): string {
  if (typeof node === "string") return node;
  if (node.tag === "br") return "\n";
  if (node.tag === "script" || node.tag === "style") return "";
  return node.children.map(rawText).join("");
}
