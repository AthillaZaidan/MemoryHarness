import { ArtifactIndex } from "./artifact-index.js";
import { indexView, type IndexedView } from "./artifact-store.js";
import type {
  ArtifactEntry,
  ArtifactStore,
  ArtifactView,
  UnfoldArgs,
  UnfoldMode,
  UnfoldResult,
} from "./types.js";

export const DEFAULT_UNFOLD_MAX_CHARS = 8192;
export const LONG_LINE_THRESHOLD = 2000;
export const MAX_REGEX_LINE_CHARS = 20_000;
export const MAX_REGEX_PATTERN_CHARS = 500;
export const NESTED_QUANTIFIER = /\((?:[^()\\]|\\.)*[+*}](?:[^()\\]|\\.)*\)(?:[+*]|\{\d*,)/;

const ALLOWED_REF_RE = /^(out|br|cap|ep)_[0-9]+$/;
const LONG_WINDOW_RADIUS = 160;

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

/**
 * Advances a UTF-16 start offset past a split surrogate pair so slicing never
 * starts on a lone low surrogate.
 */
export function alignUtf16Start(text: string, offset: number): number {
  let pos = Math.max(0, Math.min(text.length, Math.floor(offset)));
  if (pos > 0 && pos < text.length) {
    if (isLowSurrogate(text.charCodeAt(pos)) && isHighSurrogate(text.charCodeAt(pos - 1))) {
      pos += 1;
    }
  }
  return pos;
}

/**
 * Pulls back a UTF-16 end offset so slicing never ends on a lone high surrogate.
 * Guarantees forward progress past `minStart` when `minStart < text.length`.
 */
export function alignUtf16End(text: string, endOffset: number, minStart: number): number {
  let end = Math.max(minStart, Math.min(text.length, Math.floor(endOffset)));
  if (end > minStart && end < text.length) {
    if (isHighSurrogate(text.charCodeAt(end - 1)) && isLowSurrogate(text.charCodeAt(end))) {
      end -= 1;
    }
  }
  if (end === minStart && minStart < text.length) {
    if (
      minStart + 1 < text.length &&
      isHighSurrogate(text.charCodeAt(minStart)) &&
      isLowSurrogate(text.charCodeAt(minStart + 1))
    ) {
      return minStart + 2;
    }
    return minStart + 1;
  }
  return end;
}

export function sliceUtf16Safe(
  text: string,
  startOffset: number,
  maxChars: number,
): { slice: string; start: number; end: number } {
  const start = alignUtf16Start(text, startOffset);
  if (start >= text.length || maxChars <= 0) {
    return { slice: "", start, end: start };
  }
  const rawEnd = Math.min(text.length, start + maxChars);
  const end = alignUtf16End(text, rawEnd, start);
  return { slice: text.slice(start, end), start, end };
}

class ViewLines {
  private readonly indexed: IndexedView;

  constructor(indexed: IndexedView) {
    this.indexed = indexed;
  }

  get length(): number {
    return this.indexed.lineStarts.length;
  }

  at(index: number): string {
    const { text, lineStarts } = this.indexed;
    const end = index + 1 < lineStarts.length ? lineStarts[index + 1]! - 1 : text.length;
    return text.slice(lineStarts[index]!, end);
  }
}

interface IndexedArtifactStore extends ArtifactStore {
  readIndexedView(ref: string): Promise<IndexedView>;
}

function supportsIndexedViews(store: ArtifactStore): store is IndexedArtifactStore {
  return typeof (store as Partial<IndexedArtifactStore>).readIndexedView === "function";
}

interface IndexableArtifactStore extends ArtifactStore {
  getIndex(): ArtifactIndex;
}

function supportsArtifactIndex(store: ArtifactStore): store is IndexableArtifactStore {
  return typeof (store as Partial<IndexableArtifactStore>).getIndex === "function";
}

function isMissingFileError(err: unknown): boolean {
  return (
    err !== null &&
    typeof err === "object" &&
    "code" in err &&
    (err as { code?: unknown }).code === "ENOENT"
  );
}

/**
 * Compiles a bounded, ReDoS-guarded case-insensitive regular expression.
 * Rejects patterns longer than MAX_REGEX_PATTERN_CHARS or containing nested quantifiers.
 */
export function compileSafeRegex(pattern: string): RegExp {
  if (pattern.length > MAX_REGEX_PATTERN_CHARS) {
    throw new Error(
      `Regex pattern too long (${pattern.length} chars; max ${MAX_REGEX_PATTERN_CHARS})`,
    );
  }
  if (NESTED_QUANTIFIER.test(pattern)) {
    throw new Error(
      "Unsafe regex pattern rejected: nested quantifiers such as (a+)+ are not allowed; simplify it",
    );
  }
  try {
    return new RegExp(pattern, "i");
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(`Invalid regular expression: ${message}`);
  }
}

async function withArtifactIndex<T>(
  store: ArtifactStore,
  fn: (index: ArtifactIndex) => Promise<T>,
): Promise<T> {
  if (supportsArtifactIndex(store)) {
    return fn(store.getIndex());
  }
  const transient = new ArtifactIndex({ dbPath: ":memory:" });
  try {
    return await fn(transient);
  } finally {
    transient.close();
  }
}

function formatBoundedEntry(prefix: string, body: string, maxChars: number): string {
  const entry = `${prefix}${body}`;
  if (entry.length <= maxChars) {
    return entry;
  }
  if (maxChars <= prefix.length) {
    return sliceUtf16Safe(entry, 0, Math.max(1, maxChars)).slice;
  }
  const bodyBudget = Math.max(1, maxChars - prefix.length);
  return `${prefix}${sliceUtf16Safe(body, 0, bodyBudget).slice}`;
}

function buildOutline(lines: ViewLines, totalChars: number, view: ArtifactView): string {
  let firstNonEmptyIdx = -1;
  for (let i = 0; i < lines.length; i += 1) {
    if (lines.at(i).trim().length > 0) {
      firstNonEmptyIdx = i;
      break;
    }
  }
  let lastNonEmptyIdx = -1;
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (lines.at(i).trim().length > 0) {
      lastNonEmptyIdx = i;
      break;
    }
  }

  const clip = (s: string, limit = 120): string => {
    if (s.length <= limit) {
      return s;
    }
    return `${sliceUtf16Safe(s, 0, limit).slice}...`;
  };

  const parts: string[] = [
    `lines: ${lines.length}, chars: ${totalChars}, view: ${view}`,
  ];
  if (firstNonEmptyIdx !== -1) {
    parts.push(`first: L${firstNonEmptyIdx + 1}: ${clip(lines.at(firstNonEmptyIdx))}`);
  }
  if (lastNonEmptyIdx !== -1 && lastNonEmptyIdx !== firstNonEmptyIdx) {
    parts.push(`last: L${lastNonEmptyIdx + 1}: ${clip(lines.at(lastNonEmptyIdx))}`);
  }
  return parts.join("\n");
}

function formatRangeRead(
  ref: string,
  view: ArtifactView,
  lines: ViewLines,
  totalChars: number,
  startLine: number,
  endLine: number,
  charOffset: number,
  maxChars: number,
): UnfoldResult {
  const totalLines = lines.length;
  if (totalLines === 0 || startLine > totalLines || startLine > endLine) {
    return {
      ref,
      view,
      totalLines,
      totalChars,
      matched: true,
      content: "",
    };
  }

  const chunks: string[] = [];
  let used = 0;
  let nextStartLine: number | undefined;
  let nextCharOffset: number | undefined;

  for (let lineNum = startLine; lineNum <= endLine; lineNum += 1) {
    const lineText = lines.at(lineNum - 1);
    const offset = lineNum === startLine ? alignUtf16Start(lineText, charOffset) : 0;
    const isLongLine = lineText.length > LONG_LINE_THRESHOLD || offset > 0;
    const prefix = isLongLine && offset > 0 ? `L${lineNum}@${offset}: ` : `L${lineNum}: `;
    const separatorLen = chunks.length > 0 ? 1 : 0;
    const remaining = maxChars - used - separatorLen;

    if (remaining <= prefix.length) {
      if (chunks.length === 0) {
        // Ensure forward progress even with a very tiny maxChars cap.
        const bodyBudget = Math.max(1, maxChars - prefix.length);
        const sliced = sliceUtf16Safe(lineText, offset, bodyBudget);
        const entry = `${prefix}${sliced.slice}`;
        chunks.push(entry);
        if (sliced.end < lineText.length) {
          nextStartLine = lineNum;
          nextCharOffset = sliced.end;
        } else if (lineNum < endLine) {
          nextStartLine = lineNum + 1;
        }
        break;
      }
      nextStartLine = lineNum;
      nextCharOffset = offset > 0 ? offset : undefined;
      break;
    }

    const availableForBody = remaining - prefix.length;
    const remainingLineLen = lineText.length - offset;

    if (remainingLineLen <= availableForBody) {
      const piece = lineText.slice(offset);
      const entry = `${prefix}${piece}`;
      chunks.push(entry);
      used += separatorLen + entry.length;
      if (lineNum === endLine && endLine < totalLines && chunks.length === 0) {
        nextStartLine = lineNum + 1;
      }
    } else {
      const sliced = sliceUtf16Safe(lineText, offset, availableForBody);
      const entry = `${prefix}${sliced.slice}`;
      chunks.push(entry);
      used += separatorLen + entry.length;
      if (sliced.end < lineText.length) {
        nextStartLine = lineNum;
        nextCharOffset = sliced.end;
      } else if (lineNum < endLine) {
        nextStartLine = lineNum + 1;
      }
      break;
    }
  }

  return {
    ref,
    view,
    totalLines,
    totalChars,
    matched: true,
    content: chunks.join("\n"),
    ...(nextStartLine !== undefined ? { nextStartLine } : {}),
    ...(nextCharOffset !== undefined ? { nextCharOffset } : {}),
  };
}

function formatPatternSearch(
  ref: string,
  view: ArtifactView,
  lines: ViewLines,
  totalChars: number,
  pattern: string,
  startLine: number,
  endLine: number,
  charOffset: number,
  maxChars: number,
): UnfoldResult {
  const totalLines = lines.length;
  const lowerPattern = pattern.toLowerCase();
  const chunks: string[] = [];
  let used = 0;
  let matchedAny = false;
  let nextStartLine: number | undefined;
  let nextCharOffset: number | undefined;

  for (let lineNum = startLine; lineNum <= endLine; lineNum += 1) {
    const lineText = lines.at(lineNum - 1);
    const lowerLine = lineText.toLowerCase();
    let searchFrom = lineNum === startLine ? alignUtf16Start(lineText, charOffset) : 0;

    if (lineText.length > LONG_LINE_THRESHOLD) {
      let matchIdx = lowerLine.indexOf(lowerPattern, searchFrom);
      while (matchIdx !== -1) {
        matchedAny = true;
        const winStart = alignUtf16Start(lineText, Math.max(0, matchIdx - LONG_WINDOW_RADIUS));
        const rawWinEnd = Math.min(
          lineText.length,
          matchIdx + pattern.length + LONG_WINDOW_RADIUS,
        );
        const winEnd = alignUtf16End(lineText, rawWinEnd, winStart);
        const prefix = `L${lineNum}@${winStart}: `;
        const snippet = lineText.slice(winStart, winEnd);
        const entry = `${prefix}${snippet}`;
        const separatorLen = chunks.length > 0 ? 1 : 0;

        if (used + separatorLen + entry.length > maxChars) {
          if (chunks.length === 0) {
            const bodyBudget = Math.max(1, maxChars - prefix.length);
            const sliced = sliceUtf16Safe(lineText, winStart, bodyBudget);
            chunks.push(`${prefix}${sliced.slice}`);
            const resumeAt = Math.max(sliced.end, matchIdx + Math.max(1, pattern.length));
            if (resumeAt < lineText.length && lowerLine.indexOf(lowerPattern, resumeAt) !== -1) {
              nextStartLine = lineNum;
              nextCharOffset = resumeAt;
            } else if (lineNum < endLine) {
              nextStartLine = lineNum + 1;
            }
          } else {
            nextStartLine = lineNum;
            nextCharOffset = matchIdx;
          }
          return {
            ref,
            view,
            totalLines,
            totalChars,
            matched: true,
            mode: "literal",
            content: chunks.join("\n"),
            ...(nextStartLine !== undefined ? { nextStartLine } : {}),
            ...(nextCharOffset !== undefined ? { nextCharOffset } : {}),
          };
        }

        chunks.push(entry);
        used += separatorLen + entry.length;
        searchFrom = Math.max(winEnd, matchIdx + Math.max(1, pattern.length));
        matchIdx = lowerLine.indexOf(lowerPattern, searchFrom);
      }
      continue;
    }

    // Standard line literal case-insensitive substring check.
    if (lowerLine.indexOf(lowerPattern, searchFrom) === -1) {
      continue;
    }
    matchedAny = true;
    const entry = `L${lineNum}: ${lineText}`;
    const separatorLen = chunks.length > 0 ? 1 : 0;
    if (used + separatorLen + entry.length > maxChars) {
      if (chunks.length === 0) {
        const prefix = `L${lineNum}: `;
        const bodyBudget = Math.max(1, maxChars - prefix.length);
        const sliced = sliceUtf16Safe(lineText, 0, bodyBudget);
        chunks.push(`${prefix}${sliced.slice}`);
        if (lineNum < endLine) {
          nextStartLine = lineNum + 1;
        }
      } else {
        nextStartLine = lineNum;
      }
      break;
    }
    chunks.push(entry);
    used += separatorLen + entry.length;
  }

  if (!matchedAny) {
    const outline = buildOutline(lines, totalChars, view);
    return {
      ref,
      view,
      totalLines,
      totalChars,
      matched: false,
      mode: "literal",
      outline,
      content: `no match for '${pattern}'\n${outline}`,
    };
  }

  return {
    ref,
    view,
    totalLines,
    totalChars,
    matched: true,
    mode: "literal",
    content: chunks.join("\n"),
    ...(nextStartLine !== undefined ? { nextStartLine } : {}),
    ...(nextCharOffset !== undefined ? { nextCharOffset } : {}),
  };
}

function findNextRegexMatch(
  lineText: string,
  regex: RegExp,
  searchFrom: number,
  scanLimit: number,
): { index: number; length: number } | null {
  if (searchFrom >= scanLimit) {
    return null;
  }
  const safeSlice =
    scanLimit < lineText.length
      ? sliceUtf16Safe(lineText, searchFrom, scanLimit - searchFrom).slice
      : lineText.slice(searchFrom);
  const match = regex.exec(safeSlice);
  if (match === null) {
    return null;
  }
  return { index: searchFrom + match.index, length: match[0].length };
}

function formatRegexSearch(
  ref: string,
  view: ArtifactView,
  lines: ViewLines,
  totalChars: number,
  pattern: string,
  regex: RegExp,
  startLine: number,
  endLine: number,
  charOffset: number,
  maxChars: number,
): UnfoldResult {
  const totalLines = lines.length;
  const chunks: string[] = [];
  let used = 0;
  let matchedAny = false;
  let nextStartLine: number | undefined;
  let nextCharOffset: number | undefined;

  for (let lineNum = startLine; lineNum <= endLine; lineNum += 1) {
    const lineText = lines.at(lineNum - 1);
    const scanLimit = Math.min(lineText.length, MAX_REGEX_LINE_CHARS);
    let searchFrom = lineNum === startLine ? alignUtf16Start(lineText, charOffset) : 0;

    if (lineText.length > LONG_LINE_THRESHOLD) {
      let match = findNextRegexMatch(lineText, regex, searchFrom, scanLimit);
      while (match !== null) {
        matchedAny = true;
        const winStart = alignUtf16Start(lineText, Math.max(0, match.index - LONG_WINDOW_RADIUS));
        const rawWinEnd = Math.min(
          lineText.length,
          match.index + Math.max(1, match.length) + LONG_WINDOW_RADIUS,
        );
        const winEnd = alignUtf16End(lineText, rawWinEnd, winStart);
        const prefix = `L${lineNum}@${winStart}: `;
        const snippet = lineText.slice(winStart, winEnd);
        const entry = `${prefix}${snippet}`;
        const separatorLen = chunks.length > 0 ? 1 : 0;

        if (used + separatorLen + entry.length > maxChars) {
          if (chunks.length === 0) {
            const bounded = formatBoundedEntry(prefix, lineText.slice(winStart), maxChars);
            chunks.push(bounded);
            const resumeAt = Math.max(
              winStart + Math.max(0, bounded.length - prefix.length),
              match.index + Math.max(1, match.length),
            );
            if (findNextRegexMatch(lineText, regex, resumeAt, scanLimit) !== null) {
              nextStartLine = lineNum;
              nextCharOffset = resumeAt;
            } else if (lineNum < endLine) {
              nextStartLine = lineNum + 1;
            }
          } else {
            nextStartLine = lineNum;
            nextCharOffset = match.index;
          }
          return {
            ref,
            view,
            totalLines,
            totalChars,
            matched: true,
            mode: "regex",
            content: chunks.join("\n"),
            ...(nextStartLine !== undefined ? { nextStartLine } : {}),
            ...(nextCharOffset !== undefined ? { nextCharOffset } : {}),
          };
        }

        chunks.push(entry);
        used += separatorLen + entry.length;
        searchFrom = Math.max(winEnd, match.index + Math.max(1, match.length));
        match = findNextRegexMatch(lineText, regex, searchFrom, scanLimit);
      }
      continue;
    }

    if (findNextRegexMatch(lineText, regex, searchFrom, scanLimit) === null) {
      continue;
    }
    matchedAny = true;
    const prefix = `L${lineNum}: `;
    const entry = `${prefix}${lineText}`;
    const separatorLen = chunks.length > 0 ? 1 : 0;
    if (used + separatorLen + entry.length > maxChars) {
      if (chunks.length === 0) {
        chunks.push(formatBoundedEntry(prefix, lineText, maxChars));
        if (lineNum < endLine) {
          nextStartLine = lineNum + 1;
        }
      } else {
        nextStartLine = lineNum;
      }
      break;
    }
    chunks.push(entry);
    used += separatorLen + entry.length;
  }

  if (!matchedAny) {
    const outline = buildOutline(lines, totalChars, view);
    return {
      ref,
      view,
      totalLines,
      totalChars,
      matched: false,
      mode: "regex",
      outline,
      content: `no match for '${pattern}'\n${outline}`,
    };
  }

  return {
    ref,
    view,
    totalLines,
    totalChars,
    matched: true,
    mode: "regex",
    content: chunks.join("\n"),
    ...(nextStartLine !== undefined ? { nextStartLine } : {}),
    ...(nextCharOffset !== undefined ? { nextCharOffset } : {}),
  };
}

async function formatFtsSearch(
  store: ArtifactStore,
  ref: string,
  view: ArtifactView,
  lines: ViewLines,
  totalChars: number,
  pattern: string,
  startLine: number,
  endLine: number,
  maxChars: number,
): Promise<UnfoldResult> {
  const totalLines = lines.length;
  const outcome = await withArtifactIndex(store, (index) =>
    index.search(store, pattern, {
      refs: [ref],
      startLine,
      endLine,
      limit: 100,
    }),
  );

  if (outcome.hits.length === 0) {
    const outline = buildOutline(lines, totalChars, view);
    return {
      ref,
      view,
      totalLines,
      totalChars,
      matched: false,
      mode: "fts",
      outline,
      content: `no match for '${pattern}'\n${outline}`,
    };
  }

  const chunks: string[] = [];
  let used = 0;
  for (const hit of outcome.hits) {
    const prefix =
      hit.charOffset > 0 ? `L${hit.startLine}@${hit.charOffset}: ` : `L${hit.startLine}: `;
    const entry = `${prefix}${hit.text}`;
    const separatorLen = chunks.length > 0 ? 1 : 0;
    if (used + separatorLen + entry.length > maxChars) {
      if (chunks.length === 0) {
        chunks.push(formatBoundedEntry(prefix, hit.text, maxChars));
      }
      break;
    }
    chunks.push(entry);
    used += separatorLen + entry.length;
  }

  return {
    ref,
    view,
    totalLines,
    totalChars,
    matched: true,
    mode: "fts",
    content: chunks.join("\n"),
  };
}

function formatArtifactInventory(entries: readonly ArtifactEntry[], maxChars: number): UnfoldResult {
  const totalLines = entries.reduce((sum, entry) => sum + entry.lines, 0);
  const totalChars = entries.reduce((sum, entry) => sum + entry.bytes, 0);
  if (entries.length === 0) {
    return {
      ref: "*",
      view: "multi",
      totalLines: 0,
      totalChars: 0,
      matched: false,
      mode: "fts",
      content: "no artifacts registered",
    };
  }
  const rows: string[] = [];
  let used = 0;
  for (const entry of entries) {
    const row = `[${entry.ref}] kind=${entry.kind} view=${entry.view} lines=${entry.lines} bytes=${entry.bytes}`;
    const separatorLen = rows.length > 0 ? 1 : 0;
    if (used + separatorLen + row.length > maxChars) {
      if (rows.length === 0) {
        rows.push(sliceUtf16Safe(row, 0, maxChars).slice);
      }
      break;
    }
    rows.push(row);
    used += separatorLen + row.length;
  }
  return {
    ref: "*",
    view: "multi",
    totalLines,
    totalChars,
    matched: true,
    mode: "fts",
    content: rows.join("\n"),
  };
}

async function formatCrossArtifactSearch(
  store: ArtifactStore,
  mode: UnfoldMode,
  pattern: string | undefined,
  startLine: number | undefined,
  endLine: number | undefined,
  maxChars: number,
): Promise<UnfoldResult> {
  const entries = store.list();
  if (pattern === undefined || pattern.trim().length === 0) {
    return formatArtifactInventory(entries, maxChars);
  }

  const totalLines = entries.reduce((sum, entry) => sum + entry.lines, 0);
  const totalChars = entries.reduce((sum, entry) => sum + entry.bytes, 0);
  const missLabel = `${entries.length} artifact${entries.length === 1 ? "" : "s"}`;

  if (mode === "fts") {
    const outcome = await withArtifactIndex(store, (index) =>
      index.search(store, pattern, {
        startLine,
        endLine,
        limit: 100,
      }),
    );
    if (outcome.hits.length === 0) {
      return {
        ref: "*",
        view: "multi",
        totalLines,
        totalChars,
        matched: false,
        mode: "fts",
        content: `no match for '${pattern}' across ${missLabel}`,
      };
    }

    const chunks: string[] = [];
    let used = 0;
    for (const hit of outcome.hits) {
      const prefix =
        hit.charOffset > 0
          ? `[${hit.ref}:L${hit.startLine}@${hit.charOffset}] `
          : `[${hit.ref}:L${hit.startLine}] `;
      const entry = `${prefix}${hit.text}`;
      const separatorLen = chunks.length > 0 ? 1 : 0;
      if (used + separatorLen + entry.length > maxChars) {
        if (chunks.length === 0) {
          chunks.push(formatBoundedEntry(prefix, hit.text, maxChars));
        }
        break;
      }
      chunks.push(entry);
      used += separatorLen + entry.length;
    }

    return {
      ref: "*",
      view: "multi",
      totalLines,
      totalChars,
      matched: true,
      mode: "fts",
      content: chunks.join("\n"),
    };
  }

  // Cross-artifact literal or regex scan.
  const regex = mode === "regex" ? compileSafeRegex(pattern) : undefined;
  const lowerPattern = pattern.toLowerCase();
  const chunks: string[] = [];
  let used = 0;
  let full = false;

  for (const entry of entries) {
    if (full) {
      break;
    }
    let indexed: IndexedView;
    try {
      indexed = supportsIndexedViews(store)
        ? await store.readIndexedView(entry.ref)
        : indexView(await store.readViewText(entry.ref));
    } catch (err) {
      if (isMissingFileError(err)) {
        continue;
      }
      throw err;
    }
    const lines = new ViewLines(indexed);
    const firstLine = Math.max(1, Math.floor(startLine ?? 1));
    const lastLine =
      endLine !== undefined ? Math.min(lines.length, Math.floor(endLine)) : lines.length;

    for (let lineNum = firstLine; lineNum <= lastLine; lineNum += 1) {
      const lineText = lines.at(lineNum - 1);
      let matchIdx = -1;
      let matchLen = pattern.length;

      if (regex !== undefined) {
        const scanLimit = Math.min(lineText.length, MAX_REGEX_LINE_CHARS);
        const match = findNextRegexMatch(lineText, regex, 0, scanLimit);
        if (match !== null) {
          matchIdx = match.index;
          matchLen = Math.max(1, match.length);
        }
      } else {
        matchIdx = lineText.toLowerCase().indexOf(lowerPattern);
      }

      if (matchIdx === -1) {
        continue;
      }

      let prefix: string;
      let body: string;
      if (lineText.length > LONG_LINE_THRESHOLD) {
        const winStart = alignUtf16Start(lineText, Math.max(0, matchIdx - LONG_WINDOW_RADIUS));
        const rawWinEnd = Math.min(lineText.length, matchIdx + matchLen + LONG_WINDOW_RADIUS);
        const winEnd = alignUtf16End(lineText, rawWinEnd, winStart);
        prefix = `[${entry.ref}:L${lineNum}@${winStart}] `;
        body = lineText.slice(winStart, winEnd);
      } else {
        prefix = `[${entry.ref}:L${lineNum}] `;
        body = lineText;
      }

      const line = `${prefix}${body}`;
      const separatorLen = chunks.length > 0 ? 1 : 0;
      if (used + separatorLen + line.length > maxChars) {
        if (chunks.length === 0) {
          chunks.push(formatBoundedEntry(prefix, body, maxChars));
        }
        full = true;
        break;
      }
      chunks.push(line);
      used += separatorLen + line.length;
    }
  }

  if (chunks.length === 0) {
    return {
      ref: "*",
      view: "multi",
      totalLines,
      totalChars,
      matched: false,
      mode,
      content: `no match for '${pattern}' across ${missLabel}`,
    };
  }

  return {
    ref: "*",
    view: "multi",
    totalLines,
    totalChars,
    matched: true,
    mode,
    content: chunks.join("\n"),
  };
}

export async function executeUnfold(
  store: ArtifactStore,
  args: UnfoldArgs,
  maxChars: number = DEFAULT_UNFOLD_MAX_CHARS,
): Promise<UnfoldResult> {
  if (args.ref !== "*" && !ALLOWED_REF_RE.test(args.ref)) {
    throw new Error(
      `Invalid artifact ref "${args.ref}": expected ledger ID matching out_N, br_N, cap_N, ep_N, or "*"`,
    );
  }

  const mode: UnfoldMode = args.mode ?? (args.ref === "*" ? "fts" : "literal");
  if (mode !== "literal" && mode !== "fts" && mode !== "regex") {
    throw new Error(`Invalid unfold mode "${String(mode)}": expected "literal", "fts", or "regex"`);
  }

  const cap = Math.max(1, Math.floor(maxChars));

  if (args.ref === "*") {
    return formatCrossArtifactSearch(
      store,
      mode,
      args.pattern,
      args.startLine,
      args.endLine,
      cap,
    );
  }

  const entry = store.get(args.ref);
  if (entry === undefined) {
    throw new Error(`Unknown artifact ref: "${args.ref}"`);
  }

  const indexed = supportsIndexedViews(store)
    ? await store.readIndexedView(args.ref)
    : indexView(await store.readViewText(args.ref));
  const lines = new ViewLines(indexed);
  const totalLines = lines.length;
  const totalChars = indexed.text.length;

  const startLine = Math.max(1, Math.floor(args.startLine ?? 1));
  const endLine =
    args.endLine !== undefined
      ? Math.min(totalLines, Math.floor(args.endLine))
      : totalLines;
  const charOffset = Math.max(0, Math.floor(args.charOffset ?? 0));

  if (args.pattern !== undefined && args.pattern.length > 0) {
    if (mode === "fts") {
      return formatFtsSearch(
        store,
        args.ref,
        entry.view,
        lines,
        totalChars,
        args.pattern,
        startLine,
        endLine,
        cap,
      );
    }
    if (mode === "regex") {
      const regex = compileSafeRegex(args.pattern);
      return formatRegexSearch(
        args.ref,
        entry.view,
        lines,
        totalChars,
        args.pattern,
        regex,
        startLine,
        endLine,
        charOffset,
        cap,
      );
    }
    return formatPatternSearch(
      args.ref,
      entry.view,
      lines,
      totalChars,
      args.pattern,
      startLine,
      endLine,
      charOffset,
      cap,
    );
  }

  return formatRangeRead(
    args.ref,
    entry.view,
    lines,
    totalChars,
    startLine,
    endLine,
    charOffset,
    cap,
  );
}
