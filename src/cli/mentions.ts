import { readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { PDF_MEDIA_TYPE, sniffMediaType, type RawMedia } from "../core/media-store.js";
import { isPathInside } from "../core/permissions.js";
import { readMedia, type SupportsMedia } from "../core/read-media.js";

const MENTION = /(?<=^|[\s([{,;"'`])@(?:"([^"\n]+)"|([^\s"'`<>|]+))/g;
const LINE_RANGE = /(?::(\d+)(?:-(\d+))?|#L(\d+)(?:-L?(\d+))?)$/;
const TRAILING_PUNCTUATION = /[.,;:!?)\]}]+$/;
const MAX_SOURCE_BYTES = 50 * 1024 * 1024;
const MAX_FILE_CHARS = 48 * 1024;
const MAX_TOTAL_CHARS = 192 * 1024;
const MAX_ENTRIES = 200;

export interface MentionOptions {
  projectRoot: string;
  supportsMedia: SupportsMedia;
  homeDir?: string;
  isConfined?: (label: string) => boolean;
}

export interface ExpandedMentions {
  context: string;
  media: RawMedia[];
  attached: string[];
}

interface Mention {
  label: string;
  filePath: string;
  first?: number;
  last?: number;
}

function resolveMention(target: string, { projectRoot, homeDir }: MentionOptions): string {
  const expanded = /^~(?=\/|$)/.test(target)
    ? path.join(homeDir ?? homedir(), target.slice(1))
    : target;
  return path.resolve(projectRoot, expanded);
}

function findMention(raw: string, options: MentionOptions): Mention | undefined {
  const exists = (target: string): boolean =>
    statSync(resolveMention(target, options), { throwIfNoEntry: false }) !== undefined;
  for (const text of [raw, raw.replace(TRAILING_PUNCTUATION, "")]) {
    if (!text) continue;
    if (exists(text)) return { label: text, filePath: resolveMention(text, options) };
    const range = LINE_RANGE.exec(text);
    const target = range ? text.slice(0, range.index) : "";
    if (!range || !target || !exists(target)) continue;
    const first = Number(range[1] ?? range[3]);
    const last = Number(range[2] ?? range[4] ?? first);
    if (first < 1 || last < first) throw new Error(`@${text}: the line range is not valid`);
    return { label: target, filePath: resolveMention(target, options), first, last };
  }
  return undefined;
}

function listDirectory(filePath: string): string {
  const entries = readdirSync(filePath, { withFileTypes: true })
    .map((entry) => `${entry.name}${entry.isDirectory() ? "/" : ""}`)
    .sort();
  const hidden = entries.length - MAX_ENTRIES;
  return [
    ...entries.slice(0, MAX_ENTRIES),
    ...(hidden > 0 ? [`[${hidden} more entries]`] : []),
  ].join("\n");
}

function readLines(content: string, { first, last }: Mention): { body: string; lines?: string } {
  if (first === undefined) return { body: content };
  const all = content.replace(/\n$/, "").split("\n");
  if (first > all.length) throw new Error(`the file has only ${all.length} lines`);
  const end = Math.min(last!, all.length);
  return { body: all.slice(first - 1, end).join("\n"), lines: `${first}-${end}` };
}

function clip(body: string, budget: number): string {
  if (body.length <= budget) return body;
  const kept = body.slice(0, budget).replace(/[^\n]*$/, "") || body.slice(0, budget);
  const shown = kept.split("\n").length - 1;
  return `${kept}[cut after ${shown} lines; use read_file for the rest]`;
}

const quoteAttribute = (text: string): string => text.replaceAll('"', "&quot;");

export async function expandMentions(
  text: string,
  options: MentionOptions,
): Promise<ExpandedMentions> {
  const { projectRoot, supportsMedia, isConfined = () => false } = options;
  const blocks: string[] = [];
  const media: RawMedia[] = [];
  const attached = new Set<string>();
  let remaining = MAX_TOTAL_CHARS;
  for (const [, quoted, bare] of text.matchAll(MENTION)) {
    const mention = findMention(quoted ?? bare!, options);
    if (!mention) continue;
    const { label, filePath } = mention;
    try {
      if (isConfined(label) && !isPathInside(realpathSync(projectRoot), realpathSync(filePath))) {
        throw new Error("it is outside the workspace");
      }
      const info = statSync(filePath);
      const { first, last } = mention;
      const range = first === last ? `${first}` : `${first}-${last}`;
      const key = first === undefined ? label : `${label}:${range}`;
      if (attached.has(key)) continue;
      attached.add(key);
      const name = quoteAttribute(label);
      if (info.isDirectory()) {
        blocks.push(`<directory path="${name}">\n${listDirectory(filePath)}\n</directory>`);
        continue;
      }
      if (!info.isFile()) throw new Error("it is not a regular file");
      if (info.size > MAX_SOURCE_BYTES) throw new Error("it is larger than 50 MB");
      const bytes = readFileSync(filePath);
      const mediaType = sniffMediaType(bytes);
      if (mediaType) {
        const reading = await readMedia({
          bytes,
          name: label,
          mediaType,
          supports: supportsMedia,
          ...(mediaType === PDF_MEDIA_TYPE && first !== undefined ? { pages: range } : {}),
        });
        media.push(...reading.media);
        const body = clip(reading.text, Math.min(MAX_FILE_CHARS, remaining));
        remaining -= body.length;
        blocks.push(`<file path="${name}">\n${body}\n</file>`);
        continue;
      }
      if (bytes.subarray(0, 8_192).includes(0)) throw new Error("it is a binary file");
      const { body, lines } = readLines(bytes.toString("utf8"), mention);
      const shown = clip(body, Math.min(MAX_FILE_CHARS, remaining));
      remaining -= shown.length;
      const attribute = lines === undefined ? "" : ` lines="${lines}"`;
      blocks.push(`<file path="${name}"${attribute}>\n${shown}\n</file>`);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(`Cannot attach @${label}: ${reason}`);
    }
  }
  const context =
    blocks.length > 0
      ? `Files that the user attached with @ in the message below:\n${blocks.join("\n")}`
      : "";
  return { context, media, attached: [...attached] };
}
