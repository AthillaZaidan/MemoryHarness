export type FrontmatterValue = string | boolean | readonly string[];

export interface MarkdownDocument {
  attributes: Readonly<Record<string, FrontmatterValue>>;
  body: string;
}

const HEADER = /^---[ \t]*\n([\s\S]*?)(?:^|\n)---[ \t]*(?:\n|$)/;
const ENTRY = /^([A-Za-z][\w-]*)[ \t]*:(?:[ \t]+(.*))?$/;
const BLOCK_SCALAR = /^([|>])[+-]?\d?$/;

function unquote(text: string): string {
  if (/^".*"$/s.test(text)) {
    try {
      return JSON.parse(text) as string;
    } catch {
      return text.slice(1, -1);
    }
  }
  return /^'.*'$/s.test(text) ? text.slice(1, -1).replaceAll("''", "'") : text;
}

function stripComment(text: string): string {
  if (/^["']/.test(text)) return text.replace(/^("(?:[^"\\]|\\.)*"|'(?:[^']|'')*')\s+#.*$/s, "$1");
  return text.replace(/(?:^|\s+)#.*$/, "");
}

function splitInlineList(text: string): string[] {
  return [...text.matchAll(/\s*("(?:[^"\\]|\\.)*"|'(?:[^']|'')*'|[^,]+)/g)]
    .map(([, item]) => unquote(item!.trim()))
    .filter(Boolean);
}

function readScalar(raw: string): FrontmatterValue {
  const text = stripComment(raw).trim();
  if (text.startsWith("[") && text.endsWith("]")) return splitInlineList(text.slice(1, -1));
  if (/^true$/i.test(text)) return true;
  if (/^false$/i.test(text)) return false;
  return unquote(text);
}

function readBlockScalar(style: string, lines: readonly string[]): string {
  const indents = lines.filter((line) => line.trim()).map((line) => /^\s*/.exec(line)![0].length);
  const indent = indents.length > 0 ? Math.min(...indents) : 0;
  const text = lines.map((line) => line.slice(indent)).join("\n").trim();
  return style === "|" ? text : text.replace(/([^\n])\n(?!\n)/g, "$1 ").replace(/\n+/g, "\n");
}

function readContinuation(first: string, lines: readonly string[]): FrontmatterValue {
  const style = BLOCK_SCALAR.exec(first)?.[1];
  if (style) return readBlockScalar(style, lines);
  const items = lines.map((line) => line.trim()).filter((line) => line && !line.startsWith("#"));
  if (first === "" && items.length > 0 && items.every((item) => /^-(?:\s|$)/.test(item))) {
    return items.map((item) => unquote(stripComment(item.slice(1).trim()).trim()));
  }
  return readScalar([first, ...items].filter(Boolean).join(" "));
}

export function parseMarkdownDocument(source: string): MarkdownDocument {
  const text = source.replace(/^\ufeff/, "").replace(/\r\n?/g, "\n");
  const header = HEADER.exec(text);
  if (!header) return { attributes: {}, body: text.trim() };
  const attributes: Record<string, FrontmatterValue> = {};
  const lines = header[1]!.split("\n");
  for (let index = 0; index < lines.length; index += 1) {
    const entry = ENTRY.exec(lines[index]!);
    if (!entry) continue;
    const [, key, value = ""] = entry;
    let end = index + 1;
    while (end < lines.length && (/^\s/.test(lines[end]!) || /^-\s|^$/.test(lines[end]!))) end += 1;
    attributes[key!] = readContinuation(value.trim(), lines.slice(index + 1, end));
    index = end - 1;
  }
  return { attributes, body: text.slice(header[0].length).trim() };
}

export function readText(
  { attributes }: Pick<MarkdownDocument, "attributes">,
  key: string,
): string | undefined {
  const value = attributes[key];
  const text = Array.isArray(value) ? value.join(", ") : value;
  return typeof text === "string" && text.trim() ? text.trim() : undefined;
}

export function readNames(
  { attributes }: Pick<MarkdownDocument, "attributes">,
  key: string,
): string[] | undefined {
  const value = attributes[key];
  if (Array.isArray(value)) return [...value];
  if (typeof value !== "string") return undefined;
  return value.split(/[\s,]+/).filter(Boolean);
}
