import {
  countLines,
  formatJsonTokenPretty,
  sha256Hex,
  stripAnsiAndCr,
} from "../core/artifact-store.js";
import type { ArtifactStore, ArtifactView, ToolResult } from "../core/types.js";
import { LONG_LINE_THRESHOLD, sliceUtf16Safe } from "../core/unfold.js";

export interface RawToolOutput extends ToolResult {
  toolName: string;
  command?: string;
}

export interface InterceptorConfig {
  inlineThresholdBytes: number;
  previewMaxBytes: number;
  turnCapBytes: number;
  minPointerBytes: number;
  streamHardCapBytes: number;
  longLineThreshold: number;
}

export const DEFAULT_INTERCEPTOR_CONFIG: InterceptorConfig = {
  inlineThresholdBytes: 16 * 1024,
  previewMaxBytes: 8 * 1024,
  turnCapBytes: 32 * 1024,
  minPointerBytes: 256,
  streamHardCapBytes: 10 * 1024 * 1024,
  longLineThreshold: LONG_LINE_THRESHOLD,
};

const SIGNAL_RE = /error|fatal|panic|exception|traceback|assert|fail/i;
const EMPTY_JSON_VALUE_RE = /: (?:null|false|0|""|\[\]|\{\}),?$/;
const BINARY_PROBE_BYTES = 8 * 1024;
const HEAD_LINES = 30;
const TAIL_LINES = 60;
const JSON_HEAD_LINES = 12;
const JSON_TAIL_LINES = 12;
const READ_FILE_HEAD_LINES = 80;
const GREP_HEAD_LINES = 40;
const SIGNAL_CONTEXT_LINES = 3;
const MAX_SIGNAL_CLUSTERS = 4;
const MAX_COMMAND_CHARS = 200;
const CLIPPED_LINE_CHARS = 240;
const FALLBACK_CLIP_CHARS = [CLIPPED_LINE_CHARS, 120, 40];
const POINTER_ONLY_BUDGET_BYTES = 320;
const SUMMARY_LINE_CHARS = 300;
const SUMMARY_BUDGET_SHARE = 0.35;
const RESERVED_TAIL_SHARE = 0.3;
const RESERVED_HEAD_SHARE = 0.15;

function utf8Bytes(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

function hasBinaryNul(bytes: Uint8Array): boolean {
  const limit = Math.min(bytes.byteLength, BINARY_PROBE_BYTES);
  for (let i = 0; i < limit; i += 1) {
    if (bytes[i] === 0) {
      return true;
    }
  }
  return false;
}

/**
 * Truncates `text` to at most `maxBytes` UTF-8 bytes without splitting UTF-16
 * surrogate pairs or multibyte characters.
 */
export function truncateUtf8Safe(text: string, maxBytes: number): string {
  if (maxBytes <= 0) {
    return "";
  }
  if (utf8Bytes(text) <= maxBytes) {
    return text;
  }
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    const sliced = sliceUtf16Safe(text, 0, mid).slice;
    if (utf8Bytes(sliced) <= maxBytes) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  return sliceUtf16Safe(text, 0, lo).slice;
}

function predictNextOutRef(store: ArtifactStore): string {
  let maxNum = 0;
  for (const entry of store.list()) {
    const match = /^out_([0-9]+)$/.exec(entry.ref);
    if (match !== null) {
      const num = Number.parseInt(match[1]!, 10);
      if (num > maxNum) {
        maxNum = num;
      }
    }
  }
  return `out_${maxNum + 1}`;
}

function normalizeSignalSignature(line: string): string {
  return line.toLowerCase().replace(/\d+/g, "#").replace(/\s+/g, " ").trim();
}

interface LineRange {
  start: number;
  end: number;
}

function groupConsecutive(sortedLines: readonly number[]): LineRange[] {
  const ranges: LineRange[] = [];
  for (const line of sortedLines) {
    const last = ranges[ranges.length - 1];
    if (last !== undefined && line === last.end + 1) {
      last.end = line;
    } else {
      ranges.push({ start: line, end: line });
    }
  }
  return ranges;
}

function describeRange({ start, end }: LineRange): string {
  return start === end ? `L${start}` : `L${start}-${end}`;
}

function describeRanges(ranges: readonly LineRange[]): string {
  return ranges.length === 0 ? "none" : ranges.map(describeRange).join(", ");
}

function omittedRanges(totalLines: number, kept: readonly LineRange[]): LineRange[] {
  const omitted: LineRange[] = [];
  let next = 1;
  for (const range of kept) {
    if (range.start > next) {
      omitted.push({ start: next, end: range.start - 1 });
    }
    next = range.end + 1;
  }
  if (next <= totalLines) {
    omitted.push({ start: next, end: totalLines });
  }
  return omitted;
}

interface PreviewLine {
  text: string;
  clipped: boolean;
}

function wholeLine(lineNum: number, lineText: string): PreviewLine {
  return { text: `L${lineNum}: ${lineText}`, clipped: false };
}

function clipLine(
  lineNum: number,
  lineText: string,
  offset: number,
  maxChars = CLIPPED_LINE_CHARS,
): PreviewLine {
  const { slice, start, end } = sliceUtf16Safe(lineText, offset, maxChars);
  const ellipsis = end < lineText.length ? "..." : "";
  return {
    text: `L${lineNum}@${start}: ${slice}${ellipsis} [${lineText.length} UTF-16 chars]`,
    clipped: true,
  };
}

function clipLineAtSignal(lineNum: number, lineText: string, maxChars?: number): PreviewLine {
  const matchAt = Math.max(0, lineText.search(SIGNAL_RE));
  const lead = Math.floor((maxChars ?? CLIPPED_LINE_CHARS) / 4);
  return clipLine(lineNum, lineText, Math.max(0, matchAt - lead), maxChars);
}

function isTextSignal(line: string): boolean {
  return SIGNAL_RE.test(line);
}

function isJsonSignal(line: string): boolean {
  return SIGNAL_RE.test(line) && !EMPTY_JSON_VALUE_RE.test(line);
}

interface SignalCluster {
  startLine: number;
  endLine: number;
  matchLine: number;
  signature: string;
}

function findSignalClusters(
  lines: readonly string[],
  headEnd: number,
  tailStart: number,
  isSignal: (line: string) => boolean,
): { totalMatches: number; selected: SignalCluster[] } {
  const bySignature = new Map<string, SignalCluster[]>();
  const orderedFirst: SignalCluster[] = [];
  let totalMatches = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const lineNum = i + 1;
    const text = lines[i]!;
    if (!isSignal(text)) {
      continue;
    }
    totalMatches += 1;
    // Skip lines already covered by head or tail for cluster selection, unless all matches are there.
    if (lineNum <= headEnd || lineNum >= tailStart) {
      continue;
    }
    const sig = normalizeSignalSignature(text);
    const cluster: SignalCluster = {
      startLine: Math.max(headEnd + 1, lineNum - SIGNAL_CONTEXT_LINES),
      endLine: Math.min(tailStart - 1, lineNum + SIGNAL_CONTEXT_LINES),
      matchLine: lineNum,
      signature: sig,
    };
    const existing = bySignature.get(sig);
    if (existing === undefined) {
      bySignature.set(sig, [cluster]);
      orderedFirst.push(cluster);
    } else {
      existing.push(cluster);
    }
  }

  let selected: SignalCluster[];
  if (orderedFirst.length <= MAX_SIGNAL_CLUSTERS) {
    selected = orderedFirst;
  } else {
    // First 2 distinct clusters + last 2 distinct clusters.
    selected = [
      orderedFirst[0]!,
      orderedFirst[1]!,
      orderedFirst[orderedFirst.length - 2]!,
      orderedFirst[orderedFirst.length - 1]!,
    ];
  }
  selected.sort((a, b) => a.matchLine - b.matchLine);
  return { totalMatches, selected };
}

/**
 * Builds a concise structural outline from token-pretty-printed JSON text
 * without calling JSON.parse() (preserves big ints and duplicate keys).
 */
function buildJsonOutline(prettyText: string, maxItems = 12): string {
  const lines = prettyText.split("\n");
  if (lines.length === 0) {
    return "empty JSON";
  }
  const first = lines[0]?.trim() ?? "";
  if (first.startsWith("{")) {
    const entries: string[] = [];
    let totalKeys = 0;
    let i = 1;
    while (i < lines.length) {
      const line = lines[i]!;
      if (line === "}") {
        break;
      }
      if (line.startsWith("  ") && !line.startsWith("   ")) {
        const colonIdx = line.indexOf(": ");
        if (colonIdx !== -1) {
          totalKeys += 1;
          const key = line.slice(2, colonIdx);
          const valueStart = line.slice(colonIdx + 2).replace(/,$/, "");
          let valueDesc: string;
          if (valueStart === "[") {
            let count = 0;
            let depth = 1;
            let j = i + 1;
            while (j < lines.length && depth > 0) {
              const inner = lines[j]!;
              if (depth === 1 && inner.startsWith("    ") && !inner.startsWith("     ")) {
                count += 1;
              }
              if (inner.endsWith("{") || inner.endsWith("[")) {
                depth += 1;
              } else if (inner.trimStart().startsWith("}") || inner.trimStart().startsWith("]")) {
                depth -= 1;
              }
              j += 1;
            }
            valueDesc = `array(${count} items)`;
            i = j;
          } else if (valueStart === "{") {
            let depth = 1;
            let j = i + 1;
            while (j < lines.length && depth > 0) {
              const inner = lines[j]!;
              if (inner.endsWith("{") || inner.endsWith("[")) {
                depth += 1;
              } else if (inner.trimStart().startsWith("}") || inner.trimStart().startsWith("]")) {
                depth -= 1;
              }
              j += 1;
            }
            valueDesc = "object";
            i = j;
          } else if (valueStart === "[]") {
            valueDesc = "array(0 items)";
            i += 1;
          } else if (valueStart === "{}") {
            valueDesc = "object(empty)";
            i += 1;
          } else if (valueStart.startsWith('"')) {
            const clipped =
              valueStart.length > 48
                ? `${sliceUtf16Safe(valueStart, 0, 45).slice}..."`
                : valueStart;
            valueDesc = `string ${clipped}`;
            i += 1;
          } else if (valueStart === "true" || valueStart === "false") {
            valueDesc = `boolean ${valueStart}`;
            i += 1;
          } else if (valueStart === "null") {
            valueDesc = "null";
            i += 1;
          } else {
            valueDesc = `number ${valueStart}`;
            i += 1;
          }
          if (entries.length < maxItems) {
            entries.push(`  ${key}: ${valueDesc}`);
          }
          continue;
        }
      }
      i += 1;
    }
    const header = `JSON object (${totalKeys} top-level keys, ${lines.length} pretty lines):`;
    const suffix = totalKeys > maxItems ? `\n  ... (+${totalKeys - maxItems} more keys)` : "";
    return `${header}\n${entries.join("\n")}${suffix}`;
  }

  if (first.startsWith("[")) {
    let itemCount = 0;
    const samples: string[] = [];
    let depth = 1;
    for (let i = 1; i < lines.length && depth > 0; i += 1) {
      const line = lines[i]!;
      if (depth === 1 && line.startsWith("  ") && !line.startsWith("   ") && !line.startsWith("  ]") && !line.startsWith("  }")) {
        itemCount += 1;
        if (samples.length < 3) {
          const trimmed = line.trim().replace(/,$/, "");
          samples.push(
            trimmed.length > 80 ? `${sliceUtf16Safe(trimmed, 0, 77).slice}...` : trimmed,
          );
        }
      }
      if (line.endsWith("{") || line.endsWith("[")) {
        depth += 1;
      } else if (line.trimStart().startsWith("}") || line.trimStart().startsWith("]")) {
        depth -= 1;
      }
    }
    return `JSON array (${itemCount} items, ${lines.length} pretty lines)\nsamples: ${samples.join(" | ")}`;
  }

  return `JSON value (${lines.length} pretty lines): ${sliceUtf16Safe(prettyText, 0, 120).slice}`;
}

function buildPointerFooter(ref: string): string {
  return `recall: unfold({ ref: "${ref}", pattern: "..." | startLine: N, endLine: M | charOffset: K })`;
}

function clampPreviewToBudget(
  header: string,
  body: string,
  footer: string,
  budgetBytes: number,
): string {
  const full = body.length > 0 ? `${header}\n${body}\n${footer}` : `${header}\n${footer}`;
  if (utf8Bytes(full) <= budgetBytes) {
    return full;
  }
  const minimal = `${header}\n${footer}`;
  if (utf8Bytes(minimal) <= budgetBytes) {
    return minimal;
  }
  const availableForHeader = Math.max(0, budgetBytes - utf8Bytes(footer) - 1);
  const clippedHeader = truncateUtf8Safe(header, availableForHeader);
  return clippedHeader.length > 0
    ? `${clippedHeader}\n${footer}`
    : truncateUtf8Safe(footer, budgetBytes);
}

function clipText(text: string, maxChars: number): string {
  return text.length <= maxChars ? text : `${sliceUtf16Safe(text, 0, maxChars - 3).slice}...`;
}

function fitSummary(summary: string, budgetBytes: number): string {
  const limit = Math.floor(budgetBytes * SUMMARY_BUDGET_SHARE);
  const kept: string[] = [];
  let used = 0;
  for (const line of summary.split("\n")) {
    const clipped = clipText(line, SUMMARY_LINE_CHARS);
    used += utf8Bytes(clipped) + 1;
    if (used > limit) {
      break;
    }
    kept.push(clipped);
  }
  return kept.join("\n");
}

interface PreviewLayout {
  headLines: number;
  tailLines: number;
  isSignal?: (line: string) => boolean;
  intro?: string;
  describeHead: (lastLine: number) => string;
  describeAfter?: (lastHeadLine: number) => string;
}

function describeGrepFiles(lines: readonly string[]): string {
  const fileCounts = new Map<string, number>();
  for (const line of lines) {
    const colon = line.indexOf(":");
    if (colon > 0) {
      const file = line.slice(0, colon);
      fileCounts.set(file, (fileCounts.get(file) ?? 0) + 1);
    }
  }
  if (fileCounts.size === 0) {
    return "";
  }
  const summary = Array.from(fileCounts.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, 15)
    .map(([file, count]) => `  ${file}: ${count}`);
  return [`--- matches by file (${fileCounts.size} files) ---`, ...summary].join("\n");
}

function readFileLayout(
  ref: string,
  totalLines: number,
  fileStartLine: number | undefined,
): PreviewLayout {
  const offset = Math.max(1, fileStartLine ?? 1) - 1;
  return {
    headLines: READ_FILE_HEAD_LINES,
    tailLines: 0,
    describeHead: (lastLine) => {
      const fileLines = offset > 0 ? ` file lines ${offset + 1}-${offset + lastLine}` : "";
      return `--- head (L1-${lastLine})${fileLines} ---`;
    },
    describeAfter: (lastHeadLine) => {
      if (lastHeadLine >= totalLines) {
        return "";
      }
      const next = lastHeadLine + 1;
      const position =
        offset > 0 ? `${ref} L${next} of ${totalLines}` : `of ${totalLines}`;
      return `--- continue ---\nNext unread line: startLine=${offset + next} (${position})`;
    },
  };
}

function selectLayout(params: {
  ref: string;
  raw: RawToolOutput;
  view: ArtifactView;
  viewText: string;
  lines: readonly string[];
  budgetBytes: number;
}): PreviewLayout {
  const { ref, raw, view, viewText, lines, budgetBytes } = params;
  const describeHead = (lastLine: number): string => `--- head (L1-${lastLine}) ---`;

  if (view === "json_pretty") {
    return {
      headLines: JSON_HEAD_LINES,
      tailLines: JSON_TAIL_LINES,
      isSignal: isJsonSignal,
      intro: `--- json outline ---\n${fitSummary(buildJsonOutline(viewText), budgetBytes)}`,
      describeHead,
    };
  }
  if (raw.toolName === "read_file") {
    return readFileLayout(ref, lines.length, raw.startLine);
  }
  if (raw.toolName === "grep") {
    const fileSummary = fitSummary(describeGrepFiles(lines), budgetBytes);
    return {
      headLines: GREP_HEAD_LINES,
      tailLines: 0,
      describeHead: (lastLine) => `--- first matches (L1-${lastLine}) ---`,
      describeAfter: () => fileSummary,
    };
  }
  return { headLines: HEAD_LINES, tailLines: TAIL_LINES, isSignal: isTextSignal, describeHead };
}

function renderPreviewBody(
  layout: PreviewLayout,
  totalLines: number,
  kept: ReadonlyMap<number, PreviewLine>,
  signalMatches: number,
): string {
  const lineNums = Array.from(kept.keys()).sort((a, b) => a - b);
  const ranges = groupConsecutive(lineNums);
  const clipped = groupConsecutive(lineNums.filter((lineNum) => kept.get(lineNum)!.clipped));
  const middle = [...ranges];
  const head = middle[0]?.start === 1 ? middle.shift() : undefined;
  const tail = middle[middle.length - 1]?.end === totalLines ? middle.pop() : undefined;

  const sections: string[] = [];
  const pushLines = (range: LineRange): void => {
    for (let lineNum = range.start; lineNum <= range.end; lineNum += 1) {
      sections.push(kept.get(lineNum)!.text);
    }
  };

  if (layout.intro !== undefined) {
    sections.push(layout.intro);
  }
  if (head !== undefined) {
    sections.push(layout.describeHead(head.end));
    pushLines(head);
  }
  if (middle.length > 0) {
    sections.push(
      `--- signals: ${signalMatches} matches, showing ${middle.length} clusters ---`,
    );
    for (const range of middle) {
      sections.push(`${describeRange(range)}:`);
      pushLines(range);
    }
  }
  if (tail !== undefined) {
    sections.push(`--- tail (L${tail.start}-${tail.end}) ---`);
    pushLines(tail);
  }
  const clippedNote = clipped.length > 0 ? `; clipped: ${describeRanges(clipped)}` : "";
  sections.push(`omitted: ${describeRanges(omittedRanges(totalLines, ranges))}${clippedNote}`);
  const after = layout.describeAfter?.(head?.end ?? 0) ?? "";
  if (after.length > 0) {
    sections.push(after);
  }
  return sections.join("\n");
}

function composePreview(params: {
  header: string;
  footer: string;
  layout: PreviewLayout;
  lines: readonly string[];
  budgetBytes: number;
  longLineThreshold: number;
}): string {
  const { header, footer, layout, lines, budgetBytes, longLineThreshold } = params;
  const kept = new Map<number, PreviewLine>();
  let signalMatches = 0;

  const render = (): string =>
    `${header}\n${renderPreviewBody(layout, lines.length, kept, signalMatches)}\n${footer}`;
  let usedBytes = utf8Bytes(render());
  if (usedBytes > budgetBytes) {
    return clampPreviewToBudget(header, "", footer, budgetBytes);
  }
  const available = budgetBytes - usedBytes;

  const tryKeep = (lineNum: number, line: PreviewLine, limit: number): boolean => {
    kept.set(lineNum, line);
    const nextBytes = utf8Bytes(render());
    if (nextBytes > Math.min(limit, budgetBytes)) {
      kept.delete(lineNum);
      return false;
    }
    usedBytes = nextBytes;
    return true;
  };
  const formatLine = (lineNum: number): PreviewLine => {
    const text = lines[lineNum - 1]!;
    return text.length > longLineThreshold
      ? clipLine(lineNum, text, 0)
      : wholeLine(lineNum, text);
  };
  const extendHead = (limit: number): number => {
    const last = Math.min(layout.headLines, lines.length);
    for (let lineNum = 1; lineNum <= last; lineNum += 1) {
      if (!kept.has(lineNum) && !tryKeep(lineNum, formatLine(lineNum), limit)) {
        return lineNum - 1;
      }
    }
    return last;
  };
  const extendTail = (limit: number): number => {
    const first = Math.max(1, lines.length - layout.tailLines + 1);
    let awaitingContent = true;
    for (let lineNum = lines.length; lineNum >= first; lineNum -= 1) {
      const text = lines[lineNum - 1]!;
      if (!kept.has(lineNum) && !tryKeep(lineNum, formatLine(lineNum), limit)) {
        const keptSuffix =
          awaitingContent &&
          FALLBACK_CLIP_CHARS.some((maxChars) =>
            tryKeep(lineNum, clipLine(lineNum, text, text.length - maxChars, maxChars), budgetBytes),
          );
        if (!keptSuffix) {
          return lineNum + 1;
        }
      }
      awaitingContent &&= text.trim().length === 0;
    }
    return first;
  };

  const tailStart = extendTail(usedBytes + Math.floor(available * RESERVED_TAIL_SHARE));
  const headShare = layout.tailLines > 0 ? RESERVED_HEAD_SHARE : 1;
  const headEnd = extendHead(usedBytes + Math.floor(available * headShare));

  if (layout.isSignal !== undefined) {
    const { totalMatches, selected } = findSignalClusters(
      lines,
      headEnd,
      tailStart,
      layout.isSignal,
    );
    signalMatches = totalMatches;
    const matchShare = Math.floor((budgetBytes - usedBytes) / Math.max(1, selected.length));
    const shown = selected.filter(({ matchLine }) => {
      const text = lines[matchLine - 1]!;
      const preferred =
        text.length > longLineThreshold
          ? clipLineAtSignal(matchLine, text)
          : wholeLine(matchLine, text);
      return (
        tryKeep(matchLine, preferred, usedBytes + matchShare) ||
        FALLBACK_CLIP_CHARS.some((maxChars) =>
          tryKeep(matchLine, clipLineAtSignal(matchLine, text, maxChars), budgetBytes),
        )
      );
    });
    for (const direction of [-1, 1]) {
      for (const cluster of shown) {
        for (let distance = 1; distance <= SIGNAL_CONTEXT_LINES; distance += 1) {
          const lineNum = cluster.matchLine + direction * distance;
          if (lineNum < cluster.startLine || lineNum > cluster.endLine) {
            break;
          }
          if (!kept.has(lineNum) && !tryKeep(lineNum, formatLine(lineNum), budgetBytes)) {
            break;
          }
        }
      }
    }
  }

  extendHead(budgetBytes);
  extendTail(budgetBytes);
  return render();
}

function buildPreview(params: {
  ref: string;
  raw: RawToolOutput;
  rawBytes: Uint8Array;
  capped: boolean;
  view: ArtifactView;
  viewText: string;
  lineCount: number;
  isBinary: boolean;
  budgetBytes: number;
  longLineThreshold: number;
}): string {
  const {
    ref,
    raw,
    rawBytes,
    capped,
    view,
    viewText,
    lineCount,
    isBinary,
    budgetBytes,
    longLineThreshold,
  } = params;
  const capNote = capped ? " | [capture capped at 10 MB]" : "";
  const footer = buildPointerFooter(ref);

  if (isBinary) {
    const digest = sha256Hex(rawBytes);
    const header = `[${ref}] ${raw.toolName} binary output | ${rawBytes.byteLength} bytes | sha256=${digest} | view=text${capNote}`;
    return clampPreviewToBudget(header, "Binary content omitted (NUL byte detected in first 8 KB).", footer, budgetBytes);
  }

  const cmdPart =
    raw.command !== undefined ? ` \`${clipText(raw.command, MAX_COMMAND_CHARS)}\`` : "";
  const exitPart = raw.exitCode !== undefined ? ` exit=${raw.exitCode}` : "";
  const header = `[${ref}] ${raw.toolName}${cmdPart}${exitPart} | ${lineCount} lines, ${rawBytes.byteLength} bytes | view=${view} | partial view (heuristic)${capNote}`;

  if (budgetBytes <= POINTER_ONLY_BUDGET_BYTES) {
    return clampPreviewToBudget(header, "", footer, budgetBytes);
  }

  const lines = viewText.length === 0 ? [] : viewText.split("\n");
  if (raw.toolName === "read_file" && lines[lines.length - 1] === "") {
    lines.pop();
  }
  const layout = selectLayout({ ref, raw, view, viewText, lines, budgetBytes });
  return composePreview({ header, footer, layout, lines, budgetBytes, longLineThreshold });
}

export async function interceptToolOutputs(
  store: ArtifactStore,
  rawResults: readonly RawToolOutput[],
  partialConfig?: Partial<InterceptorConfig>,
): Promise<ToolResult[]> {
  const config: InterceptorConfig = {
    ...DEFAULT_INTERCEPTOR_CONFIG,
    ...partialConfig,
  };

  interface AnalyzedItem {
    raw: RawToolOutput;
    originalBytes: Uint8Array;
    cappedBytes: Uint8Array;
    capped: boolean;
    isBinary: boolean;
    shouldSpill: boolean;
    allocatedPreviewBytes: number;
  }

  const items: AnalyzedItem[] = rawResults.map((raw) => {
    const originalBytes = Buffer.from(raw.content, "utf8");
    const capped = originalBytes.byteLength > config.streamHardCapBytes;
    const cappedBytes = capped
      ? originalBytes.subarray(0, config.streamHardCapBytes)
      : originalBytes;
    const isBinary = hasBinaryNul(cappedBytes);
    const shouldSpill =
      isBinary || capped || originalBytes.byteLength > config.inlineThresholdBytes;
    return {
      raw,
      originalBytes,
      cappedBytes,
      capped,
      isBinary,
      shouldSpill,
      allocatedPreviewBytes: 0,
    };
  });

  // Enforce per-turn combined cap: if inline + min pointers exceed turnCapBytes, spill largest inline calls.
  const computeRequiredBytes = (): number => {
    let total = 0;
    for (const item of items) {
      total += item.shouldSpill ? config.minPointerBytes : item.originalBytes.byteLength;
    }
    return total;
  };

  while (computeRequiredBytes() > config.turnCapBytes) {
    let largestIdx = -1;
    let largestSize = -1;
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i]!;
      if (!item.shouldSpill && item.originalBytes.byteLength > largestSize) {
        largestSize = item.originalBytes.byteLength;
        largestIdx = i;
      }
    }
    if (largestIdx === -1) {
      break;
    }
    items[largestIdx]!.shouldSpill = true;
  }

  // Reserve minPointerBytes per spilled call, then distribute remaining turn budget in tool-call order.
  let inlineBytes = 0;
  let spilledCount = 0;
  for (const item of items) {
    if (item.shouldSpill) {
      spilledCount += 1;
    } else {
      inlineBytes += item.originalBytes.byteLength;
    }
  }

  let remainingExtra = Math.max(
    0,
    config.turnCapBytes - inlineBytes - spilledCount * config.minPointerBytes,
  );
  const maxExtraPerCall = Math.max(0, config.previewMaxBytes - config.minPointerBytes);

  for (const item of items) {
    if (!item.shouldSpill) {
      continue;
    }
    const grant = Math.min(maxExtraPerCall, remainingExtra);
    item.allocatedPreviewBytes = config.minPointerBytes + grant;
    remainingExtra -= grant;
  }

  const results: ToolResult[] = [];
  for (const item of items) {
    if (!item.shouldSpill) {
      results.push({
        toolUseId: item.raw.toolUseId,
        content: item.raw.content,
        isError: item.raw.isError,
        ...(item.raw.artifactRefs !== undefined ? { artifactRefs: item.raw.artifactRefs } : {}),
        ...(item.raw.exitCode !== undefined ? { exitCode: item.raw.exitCode } : {}),
        bytes: item.originalBytes.byteLength,
        lines: countLines(item.raw.content),
      });
      continue;
    }

    const rawText = Buffer.from(item.cappedBytes).toString("utf8");
    const cleaned = item.isBinary ? "" : stripAnsiAndCr(rawText);
    const jsonPretty = item.isBinary ? null : formatJsonTokenPretty(cleaned);
    const view: ArtifactView = jsonPretty !== null ? "json_pretty" : "text";
    const viewText = jsonPretty ?? cleaned;
    const lineCount = countLines(viewText);

    const predictedRef = predictNextOutRef(store);
    const previewSent = buildPreview({
      ref: predictedRef,
      raw: item.raw,
      rawBytes: item.cappedBytes,
      capped: item.capped,
      view,
      viewText,
      lineCount,
      isBinary: item.isBinary,
      budgetBytes: item.allocatedPreviewBytes,
      longLineThreshold: config.longLineThreshold,
    });

    const entry = await store.writeArtifact({
      kind: "output",
      view,
      content: item.cappedBytes,
      ...(item.isBinary ? {} : { viewText, lines: lineCount }),
      refPrefix: "out",
      tool: item.raw.toolName,
      command: item.raw.command,
      exitCode: item.raw.exitCode,
      previewSent,
    });

    const finalContent =
      entry.ref === predictedRef
        ? previewSent
        : previewSent.replaceAll(predictedRef, entry.ref);

    results.push({
      toolUseId: item.raw.toolUseId,
      content: finalContent,
      isError: item.raw.isError,
      artifactRefs: [...(item.raw.artifactRefs ?? []), entry.ref],
      ...(item.raw.exitCode !== undefined ? { exitCode: item.raw.exitCode } : {}),
      bytes: entry.bytes,
      lines: entry.lines,
    });
  }

  return results;
}
