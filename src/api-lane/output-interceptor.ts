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
const BINARY_PROBE_BYTES = 8 * 1024;
const HEAD_LINES = 30;
const TAIL_LINES = 60;
const SIGNAL_CONTEXT_LINES = 3;
const MAX_SIGNAL_CLUSTERS = 4;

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

function computeOmittedRanges(
  totalLines: number,
  included: ReadonlySet<number>,
): string {
  if (totalLines === 0) {
    return "none";
  }
  const ranges: string[] = [];
  let start = -1;
  for (let lineNum = 1; lineNum <= totalLines; lineNum += 1) {
    if (!included.has(lineNum)) {
      if (start === -1) {
        start = lineNum;
      }
    } else if (start !== -1) {
      const end = lineNum - 1;
      ranges.push(start === end ? `L${start}` : `L${start}-${end}`);
      start = -1;
    }
  }
  if (start !== -1) {
    ranges.push(start === totalLines ? `L${start}` : `L${start}-${totalLines}`);
  }
  return ranges.length === 0 ? "none" : ranges.join(", ");
}

function formatLineForPreview(
  lineNum: number,
  lineText: string,
  longLineThreshold: number,
  maxLineChars = 400,
): string {
  if (lineText.length > longLineThreshold) {
    const head = sliceUtf16Safe(lineText, 0, Math.min(maxLineChars, 240)).slice;
    return `L${lineNum}@0: ${head}... [${lineText.length} UTF-16 chars]`;
  }
  return `L${lineNum}: ${lineText}`;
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
): { totalMatches: number; selected: SignalCluster[] } {
  const bySignature = new Map<string, SignalCluster[]>();
  const orderedFirst: SignalCluster[] = [];
  let totalMatches = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const lineNum = i + 1;
    const text = lines[i]!;
    if (!SIGNAL_RE.test(text)) {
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
  if (utf8Bytes(minimal) > budgetBytes) {
    // Tight budget (e.g. minPointerBytes = 256): keep header prefix + exact footer pointer.
    const footerBytes = utf8Bytes(footer);
    const availableForHeader = Math.max(0, budgetBytes - footerBytes - 1);
    const clippedHeader = truncateUtf8Safe(header, availableForHeader);
    return clippedHeader.length > 0 ? `${clippedHeader}\n${footer}` : truncateUtf8Safe(footer, budgetBytes);
  }

  const fixedBytes = utf8Bytes(header) + utf8Bytes(footer) + 2; // two newlines
  const bodyBudget = Math.max(0, budgetBytes - fixedBytes);
  const clippedBody = truncateUtf8Safe(body, bodyBudget);
  return clippedBody.length > 0 ? `${header}\n${clippedBody}\n${footer}` : `${header}\n${footer}`;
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
  const lines = viewText.length === 0 ? [] : viewText.split("\n");
  const capNote = capped ? " | [capture capped at 10 MB]" : "";
  const footer = buildPointerFooter(ref);

  if (isBinary) {
    const digest = sha256Hex(rawBytes);
    const header = `[${ref}] ${raw.toolName} binary output | ${rawBytes.byteLength} bytes | sha256=${digest} | view=text${capNote}`;
    return clampPreviewToBudget(header, "Binary content omitted (NUL byte detected in first 8 KB).", footer, budgetBytes);
  }

  const cmdPart = raw.command !== undefined ? ` \`${raw.command}\`` : "";
  const exitPart = raw.exitCode !== undefined ? ` exit=${raw.exitCode}` : "";
  const header = `[${ref}] ${raw.toolName}${cmdPart}${exitPart} | ${lineCount} lines, ${rawBytes.byteLength} bytes | view=${view} | partial view (heuristic)${capNote}`;

  if (budgetBytes <= 320) {
    return clampPreviewToBudget(header, "", footer, budgetBytes);
  }

  if (view === "json_pretty") {
    const outline = buildJsonOutline(viewText);
    const sampleHead = lines
      .slice(0, 12)
      .map((l, i) => formatLineForPreview(i + 1, l, longLineThreshold, 200))
      .join("\n");
    const body = `--- json outline ---\n${outline}\n--- head (L1-${Math.min(12, lines.length)}) ---\n${sampleHead}`;
    return clampPreviewToBudget(header, body, footer, budgetBytes);
  }

  if (raw.toolName === "read_file") {
    const headCount = Math.min(lines.length, 80);
    const headLines = lines
      .slice(0, headCount)
      .map((l, i) => formatLineForPreview(i + 1, l, longLineThreshold))
      .join("\n");
    const continueHint =
      headCount < lines.length
        ? `\n--- continue ---\nNext unread line: startLine=${headCount + 1} (of ${lines.length})`
        : "";
    return clampPreviewToBudget(
      header,
      `--- head (L1-${headCount}) ---\n${headLines}${continueHint}`,
      footer,
      budgetBytes,
    );
  }

  if (raw.toolName === "grep") {
    const fileCounts = new Map<string, number>();
    for (const line of lines) {
      const colon = line.indexOf(":");
      if (colon > 0) {
        const file = line.slice(0, colon);
        fileCounts.set(file, (fileCounts.get(file) ?? 0) + 1);
      }
    }
    const summaryLines = Array.from(fileCounts.entries())
      .sort((a, b) => b[1] - a[1])
      .slice(0, 15)
      .map(([file, count]) => `  ${file}: ${count}`);
    const firstMatches = lines
      .slice(0, 40)
      .map((l, i) => formatLineForPreview(i + 1, l, longLineThreshold))
      .join("\n");
    const bodyParts = [`--- first matches (L1-${Math.min(40, lines.length)}) ---`, firstMatches];
    if (summaryLines.length > 0) {
      bodyParts.push(`--- matches by file (${fileCounts.size} files) ---`, ...summaryLines);
    }
    return clampPreviewToBudget(header, bodyParts.join("\n"), footer, budgetBytes);
  }

  // Default & run_shell: head (L1-30) + clustered signals (±3 context) + tail (last 60) + omitted ranges.
  const headEnd = Math.min(HEAD_LINES, lines.length);
  const tailStart = Math.max(headEnd + 1, lines.length - TAIL_LINES + 1);
  const included = new Set<number>();

  const sections: string[] = [];
  const headFormatted: string[] = [];
  for (let lineNum = 1; lineNum <= headEnd; lineNum += 1) {
    included.add(lineNum);
    headFormatted.push(formatLineForPreview(lineNum, lines[lineNum - 1]!, longLineThreshold));
  }
  sections.push(`--- head (L1-${headEnd}) ---\n${headFormatted.join("\n")}`);

  const { totalMatches, selected } = findSignalClusters(lines, headEnd, tailStart);
  const signalSectionLines: string[] = [];
  if (selected.length > 0) {
    signalSectionLines.push(
      `--- signals: ${totalMatches} matches, showing ${selected.length} clusters ---`,
    );
    for (const cluster of selected) {
      signalSectionLines.push(`L${cluster.startLine}-${cluster.endLine}:`);
      for (let lineNum = cluster.startLine; lineNum <= cluster.endLine; lineNum += 1) {
        if (included.has(lineNum)) {
          continue;
        }
        included.add(lineNum);
        signalSectionLines.push(
          formatLineForPreview(lineNum, lines[lineNum - 1]!, longLineThreshold),
        );
      }
    }
  }

  const tailCandidates: Array<{ lineNum: number; text: string }> = [];
  if (tailStart <= lines.length) {
    for (let lineNum = tailStart; lineNum <= lines.length; lineNum += 1) {
      tailCandidates.push({
        lineNum,
        text: formatLineForPreview(lineNum, lines[lineNum - 1]!, longLineThreshold),
      });
    }
  }

  // Reserve space for header, footer, omitted ranges, signals, and tail (trimmed from start).
  const initialOmittedLine = `omitted: ${computeOmittedRanges(lines.length, included)}`;
  const reservedTailBytes =
    tailCandidates.length > 0
      ? Math.min(
          Math.floor(budgetBytes * 0.3),
          utf8Bytes(`--- tail (L${tailStart}-${lines.length}) ---\n`) +
            utf8Bytes(tailCandidates.map((t) => t.text).join("\n")),
        )
      : 0;
  const reservedSignalBytes = utf8Bytes(signalSectionLines.join("\n"));
  const fixedBytes =
    utf8Bytes(header) +
    utf8Bytes(initialOmittedLine) +
    utf8Bytes(footer) +
    4 +
    (signalSectionLines.length > 0 ? 1 : 0);

  let remaining = Math.max(0, budgetBytes - fixedBytes);
  let signalText = "";
  if (signalSectionLines.length > 0) {
    const sigLimit = Math.min(reservedSignalBytes, Math.floor(remaining * 0.55) || remaining);
    signalText = truncateUtf8Safe(signalSectionLines.join("\n"), sigLimit);
    remaining = Math.max(0, remaining - utf8Bytes(signalText));
  }

  const tailBudget = Math.min(reservedTailBytes, remaining);
  const headBudget = Math.max(0, remaining - tailBudget);

  // Build tail from the end backwards so the final lines are always preserved.
  let tailText = "";
  if (tailCandidates.length > 0 && tailBudget > 0) {
    const keptTail: Array<{ lineNum: number; text: string }> = [];
    let usedBytes = 0;
    for (let i = tailCandidates.length - 1; i >= 0; i -= 1) {
      const candidate = tailCandidates[i]!;
      const labelStart = candidate.lineNum;
      const tailHeader = `--- tail (L${labelStart}-${lines.length}) ---\n`;
      const addedLineBytes = utf8Bytes(candidate.text) + (keptTail.length > 0 ? 1 : 0);
      if (utf8Bytes(tailHeader) + usedBytes + addedLineBytes <= tailBudget) {
        keptTail.push(candidate);
        usedBytes += addedLineBytes;
      } else {
        break;
      }
    }
    keptTail.reverse();
    if (keptTail.length > 0) {
      const actualTailStart = keptTail[0]!.lineNum;
      for (const item of keptTail) {
        included.add(item.lineNum);
      }
      tailText =
        `--- tail (L${actualTailStart}-${lines.length}) ---\n` +
        keptTail.map((item) => item.text).join("\n");
    } else {
      const lastCandidate = tailCandidates[tailCandidates.length - 1]!;
      const tailHeader = `--- tail (L${lastCandidate.lineNum}-${lines.length}) ---\n`;
      const avail = Math.max(0, tailBudget - utf8Bytes(tailHeader));
      if (avail > 0) {
        let suffix = lastCandidate.text;
        while (suffix.length > 0 && utf8Bytes(suffix) > avail) {
          suffix = suffix.slice(1);
          const code = suffix.charCodeAt(0);
          if (code >= 0xdc00 && code <= 0xdfff) {
            suffix = suffix.slice(1);
          }
        }
        included.add(lastCandidate.lineNum);
        tailText = `${tailHeader}${suffix}`;
      }
    }
  }

  const omitted = computeOmittedRanges(lines.length, included);
  const omittedLine = `omitted: ${omitted}`;

  const headText = truncateUtf8Safe(sections[0]!, headBudget);

  const assembledBody = [headText, signalText, tailText, omittedLine]
    .filter((s) => s.length > 0)
    .join("\n");

  return clampPreviewToBudget(header, assembledBody, footer, budgetBytes);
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
