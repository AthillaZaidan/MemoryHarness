import { findElement, parseHtml, rawText, type HtmlElement, type HtmlNode } from "./html.js";

export interface MarkdownPage {
  title: string | undefined;
  markdown: string;
}

const SKIPPED_TAGS: ReadonlySet<string> = new Set([
  "button",
  "canvas",
  "dialog",
  "embed",
  "head",
  "iframe",
  "input",
  "link",
  "meta",
  "noscript",
  "object",
  "script",
  "select",
  "style",
  "svg",
  "template",
  "textarea",
  "title",
]);

const BLOCK_TAGS: ReadonlySet<string> = new Set([
  "address",
  "article",
  "aside",
  "body",
  "center",
  "details",
  "div",
  "fieldset",
  "figcaption",
  "figure",
  "footer",
  "form",
  "header",
  "html",
  "main",
  "nav",
  "p",
  "section",
  "summary",
  "tbody",
  "thead",
  "tfoot",
]);

const MIN_MAIN_CHARS = 200;
const MAX_TABLE_CELLS = 20_000;

interface RenderContext {
  baseUrl: string | undefined;
  skipsNavigation: boolean;
}

type InlineMark = "**" | "*" | "~~";

const INLINE_MARKS: ReadonlyMap<string, InlineMark> = new Map([
  ["b", "**"],
  ["strong", "**"],
  ["em", "*"],
  ["i", "*"],
  ["del", "~~"],
  ["s", "~~"],
]);

function isSkipped({ tag, attributes }: HtmlElement, { skipsNavigation }: RenderContext): boolean {
  if (SKIPPED_TAGS.has(tag)) return true;
  if (skipsNavigation && (tag === "nav" || attributes["role"] === "navigation")) return true;
  return (
    attributes["hidden"] !== undefined ||
    attributes["aria-hidden"] === "true" ||
    /display\s*:\s*none/i.test(attributes["style"] ?? "")
  );
}

function resolveUrl(target: string | undefined, { baseUrl }: RenderContext): string | undefined {
  const trimmed = target?.trim();
  if (!trimmed || /^(?:javascript|data|vbscript):/i.test(trimmed)) return undefined;
  try {
    return new URL(trimmed, baseUrl).href;
  } catch {
    return trimmed;
  }
}

function fenceFor(content: string): string {
  const longest = Math.max(0, ...(content.match(/`+/g) ?? []).map((run) => run.length));
  return "`".repeat(Math.max(3, longest + 1));
}

function renderCodeSpan(element: HtmlElement): string {
  const content = rawText(element).replace(/\s+/g, " ").trim();
  if (!content) return "";
  const longest = Math.max(0, ...(content.match(/`+/g) ?? []).map((run) => run.length));
  const ticks = "`".repeat(longest + 1);
  const pad = content.startsWith("`") || content.endsWith("`") ? " " : "";
  return `${ticks}${pad}${content}${pad}${ticks}`;
}

function wrapMark(content: string, mark: InlineMark): string {
  const [, before = "", core = "", after = ""] = /^(\s*)([\s\S]*?)(\s*)$/.exec(content)!;
  return core ? `${before}${mark}${core}${mark}${after}` : content;
}

function renderInline(node: HtmlNode, context: RenderContext): string {
  if (typeof node === "string") return node.replace(/\s+/g, " ");
  if (isSkipped(node, context)) return "";
  const inner = (): string => node.children.map((child) => renderInline(child, context)).join("");
  const { tag, attributes } = node;
  const mark = INLINE_MARKS.get(tag);
  if (mark) return wrapMark(inner(), mark);
  switch (tag) {
    case "br":
      return "\n";
    case "code":
    case "kbd":
    case "samp":
    case "tt":
      return renderCodeSpan(node);
    case "img": {
      const alt = attributes["alt"]?.replace(/\s+/g, " ").trim();
      const source = resolveUrl(attributes["src"], context);
      return alt && source ? `![${alt}](${source})` : "";
    }
    case "a": {
      const label = inner();
      const target = resolveUrl(attributes["href"], context);
      const isInPage = attributes["href"]?.startsWith("#");
      if (!target || isInPage || !label.trim()) return isInPage && label.trim() === "#" ? "" : label;
      return `[${label.trim().replace(/\s*\n\s*/g, " ")}](${target})`;
    }
    default:
      return inner();
  }
}

function tidyInline(text: string): string {
  return text
    .split("\n")
    .map((line) => line.replace(/ {2,}/g, " ").trim())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function indent(text: string, prefix: string): string {
  return text
    .split("\n")
    .map((line, index) => (index === 0 || line === "" ? line : `${prefix}${line}`))
    .join("\n");
}

function renderList(element: HtmlElement, context: RenderContext): string {
  const isOrdered = element.tag === "ol";
  let number = Number.parseInt(element.attributes["start"] ?? "1", 10) || 1;
  const items: string[] = [];
  for (const child of element.children) {
    if (typeof child === "string" || isSkipped(child, context)) continue;
    const isItem = child.tag === "li";
    const content = renderBlocks(isItem ? child.children : [child], context).join("\n");
    if (!content) continue;
    const marker = isOrdered ? `${number}. ` : "- ";
    items.push(isItem ? `${marker}${indent(content, " ".repeat(marker.length))}` : content);
    if (isItem) number += 1;
  }
  return items.join("\n");
}

function collectRows(element: HtmlElement): HtmlElement[] {
  return element.children.flatMap((child) => {
    if (typeof child === "string") return [];
    if (child.tag === "tr") return [child];
    return ["thead", "tbody", "tfoot"].includes(child.tag) ? collectRows(child) : [];
  });
}

function hasNestedBlocks(cell: HtmlElement): boolean {
  return (
    findElement(cell, ({ tag }) => ["table", "pre", "ul", "ol", "h1", "h2", "h3"].includes(tag)) !==
    undefined
  );
}

function renderTable(element: HtmlElement, context: RenderContext): string[] {
  const rows = collectRows(element).map((row) =>
    row.children.filter(
      (cell): cell is HtmlElement =>
        typeof cell !== "string" && (cell.tag === "td" || cell.tag === "th"),
    ),
  );
  const cells = rows.flat();
  const width = Math.max(0, ...rows.map((row) => row.length));
  if (width === 0) return [];
  if (width === 1 || cells.some(hasNestedBlocks) || cells.length > MAX_TABLE_CELLS) {
    return cells.flatMap((cell) => renderBlocks(cell.children, context));
  }
  const lines = rows
    .filter((row) => row.length > 0)
    .map((row) => {
      const texts = row.map((cell) =>
        tidyInline(renderInline({ ...cell, tag: "span" }, context))
          .replace(/\s*\n\s*/g, " ")
          .replaceAll("|", "\\|"),
      );
      while (texts.length < width) texts.push("");
      return `| ${texts.join(" | ")} |`;
    });
  const separator = `|${" --- |".repeat(width)}`;
  return [[lines[0]!, separator, ...lines.slice(1)].join("\n")];
}

function withoutControls(element: HtmlElement): HtmlElement {
  const children = element.children.flatMap((child): HtmlNode[] => {
    if (typeof child === "string") return [child];
    return SKIPPED_TAGS.has(child.tag) ? [] : [withoutControls(child)];
  });
  return { ...element, children };
}

function renderPre(element: HtmlElement): string {
  const code = findElement(element, ({ tag }) => tag === "code") ?? element;
  const classes = `${element.attributes["class"] ?? ""} ${code.attributes["class"] ?? ""}`;
  const language = /(?:^|\s)(?:language|lang|highlight-source|brush:)-?\s*([\w+#.-]+)/.exec(classes);
  const content = rawText(withoutControls(element)).replace(/^\n/, "").trimEnd();
  if (!content.trim()) return "";
  const fence = fenceFor(content);
  return `${fence}${language?.[1] ?? ""}\n${content}\n${fence}`;
}

function renderBlock(element: HtmlElement, context: RenderContext): string[] | undefined {
  const { tag, children } = element;
  const heading = /^h([1-6])$/.exec(tag);
  if (heading) {
    const text = tidyInline(children.map((child) => renderInline(child, context)).join(""));
    return text ? [`${"#".repeat(Number(heading[1]))} ${text.replace(/\s*\n\s*/g, " ")}`] : [];
  }
  switch (tag) {
    case "ul":
    case "ol":
    case "menu": {
      const list = renderList(element, context);
      return list ? [list] : [];
    }
    case "pre": {
      const code = renderPre(element);
      return code ? [code] : [];
    }
    case "blockquote": {
      const quote = renderBlocks(children, context).join("\n\n");
      return quote ? [quote.split("\n").map((line) => `> ${line}`.trimEnd()).join("\n")] : [];
    }
    case "table":
      return renderTable(element, context);
    case "hr":
      return ["---"];
    case "dl":
      return renderBlocks(children, context);
    case "dt": {
      const term = tidyInline(children.map((child) => renderInline(child, context)).join(""));
      return term ? [`**${term}**`] : [];
    }
    case "dd":
      return renderBlocks(children, context);
    default:
      return BLOCK_TAGS.has(tag) ? renderBlocks(children, context) : undefined;
  }
}

function containsBlock(element: HtmlElement): boolean {
  return element.children.some(
    (child) =>
      typeof child !== "string" &&
      !SKIPPED_TAGS.has(child.tag) &&
      (BLOCK_TAGS.has(child.tag) ||
        /^(?:h[1-6]|ul|ol|pre|blockquote|table|dl|hr)$/.test(child.tag) ||
        containsBlock(child)),
  );
}

function renderBlocks(nodes: readonly HtmlNode[], context: RenderContext): string[] {
  const blocks: string[] = [];
  let run = "";
  const flush = (): void => {
    const paragraph = tidyInline(run);
    run = "";
    if (paragraph) blocks.push(paragraph);
  };
  for (const node of nodes) {
    if (typeof node === "string") {
      run += renderInline(node, context);
      continue;
    }
    if (isSkipped(node, context)) continue;
    const rendered =
      renderBlock(node, context) ??
      (containsBlock(node) ? renderBlocks(node.children, context) : undefined);
    if (rendered === undefined) {
      run += renderInline(node, context);
      continue;
    }
    flush();
    blocks.push(...rendered);
  }
  flush();
  return blocks;
}

function chooseContent(root: HtmlElement): HtmlElement {
  const main =
    findElement(root, ({ tag, attributes }) => tag === "main" || attributes["role"] === "main") ??
    findElement(root, ({ tag }) => tag === "article");
  if (!main) return root;
  return rawText(main).replace(/\s+/g, " ").length >= MIN_MAIN_CHARS ? main : root;
}

export function htmlToMarkdown(html: string, options: { baseUrl?: string } = {}): MarkdownPage {
  const root = parseHtml(html);
  const titleElement = findElement(root, ({ tag }) => tag === "title");
  const title = titleElement && rawText(titleElement).replace(/\s+/g, " ").trim();
  const base = findElement(root, ({ tag }) => tag === "base")?.attributes["href"];
  const content = chooseContent(root);
  const context: RenderContext = { baseUrl: options.baseUrl, skipsNavigation: content !== root };
  context.baseUrl = resolveUrl(base, context) ?? options.baseUrl;
  return {
    title: title || undefined,
    markdown: renderBlocks([content], context).join("\n\n"),
  };
}
