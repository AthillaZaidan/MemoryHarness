import path from "node:path";

export type OutlineLanguage =
  | "ts"
  | "js"
  | "python"
  | "go"
  | "rust"
  | "c_family"
  | "markdown";

export type SymbolKind =
  | "class"
  | "interface"
  | "type"
  | "enum"
  | "function"
  | "method"
  | "const"
  | "struct"
  | "trait"
  | "impl"
  | "heading";

export interface FileSymbol {
  kind: SymbolKind;
  name: string;
  exported: boolean;
  startLine: number;
  endLine: number;
  signature: string;
  parent?: string;
}

export interface FileOutline {
  lang: OutlineLanguage;
  totalLines: number;
  imports: string[];
  reExports: string[];
  symbols: FileSymbol[];
}

export interface FormatFileOutlineOptions {
  relPath: string;
  content: string;
  outline: FileOutline;
  mode: "auto" | "explicit";
  headLines?: number;
}

export const AUTO_OUTLINE_MIN_LINES = 350;
export const AUTO_OUTLINE_MIN_SYMBOLS = 3;

const MAX_SIGNATURE_CHARS = 140;
const MAX_DISPLAYED_IMPORTS = 15;
const DEFAULT_HEAD_LINES = 30;

const EXT_TO_LANG: Readonly<Record<string, OutlineLanguage>> = {
  ".ts": "ts",
  ".tsx": "ts",
  ".mts": "ts",
  ".cts": "ts",
  ".js": "js",
  ".jsx": "js",
  ".mjs": "js",
  ".cjs": "js",
  ".py": "python",
  ".go": "go",
  ".rs": "rust",
  ".java": "c_family",
  ".kt": "c_family",
  ".cs": "c_family",
  ".c": "c_family",
  ".cc": "c_family",
  ".cpp": "c_family",
  ".h": "c_family",
  ".hpp": "c_family",
  ".md": "markdown",
};

const JS_NON_METHOD_KEYWORDS = new Set([
  "if",
  "for",
  "while",
  "switch",
  "catch",
  "finally",
  "try",
  "else",
  "do",
  "return",
  "throw",
  "new",
  "typeof",
  "delete",
  "await",
  "yield",
  "super",
  "this",
  "function",
  "class",
  "with",
  "case",
  "default",
  "export",
  "import",
]);

const JS_REGEX_PRECEDING_KEYWORDS = new Set([
  "return",
  "case",
  "throw",
  "typeof",
  "void",
  "delete",
  "in",
  "instanceof",
  "of",
  "new",
  "yield",
  "await",
  "else",
  "do",
  "export",
  "default",
]);

const JS_REGEX_PRECEDING_CHARS = new Set([
  "(",
  "[",
  "{",
  "}",
  ";",
  ",",
  ":",
  "?",
  "=",
  "!",
  "&",
  "|",
  "^",
  "~",
  "+",
  "-",
  "*",
  "%",
  "<",
  ">",
  "/",
]);

const C_FAMILY_CONTROL_KEYWORDS = new Set([
  "if",
  "for",
  "foreach",
  "while",
  "switch",
  "catch",
  "finally",
  "try",
  "else",
  "do",
  "return",
  "throw",
  "new",
  "sizeof",
  "decltype",
  "alignof",
  "synchronized",
  "lock",
  "using",
  "namespace",
  "when",
  "typeof",
  "nameof",
  "is",
  "as",
  "class",
  "struct",
  "enum",
  "interface",
  "record",
  "union",
  "template",
  "typedef",
]);

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

function clipUtf16Safe(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  if (maxChars <= 0) return "";
  let end = maxChars;
  if (
    end > 0 &&
    end < text.length &&
    isHighSurrogate(text.charCodeAt(end - 1)) &&
    isLowSurrogate(text.charCodeAt(end))
  ) {
    end -= 1;
  }
  if (end === 0 && text.length > 0) {
    return isHighSurrogate(text.charCodeAt(0)) &&
      text.length > 1 &&
      isLowSurrogate(text.charCodeAt(1))
      ? text.slice(0, 2)
      : text.slice(0, 1);
  }
  return text.slice(0, end);
}

function normalizeSignature(raw: string): string {
  const collapsed = raw.replace(/\s+/g, " ").replace(/\{\s*$/, "").trim();
  if (collapsed.length <= MAX_SIGNATURE_CHARS) {
    return collapsed;
  }
  const budget = Math.max(1, MAX_SIGNATURE_CHARS - 3);
  return `${clipUtf16Safe(collapsed, budget).trimEnd()}...`;
}

function splitLines(content: string): string[] {
  if (content.length === 0) return [];
  const raw = content.split("\n");
  if (raw.at(-1) === "") raw.pop();
  return raw.map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line));
}

function countLinesFast(content: string): number {
  if (content.length === 0) return 0;
  let count = 1;
  for (let i = 0; i < content.length; i += 1) {
    if (content.charCodeAt(i) === 10) count += 1;
  }
  if (content.charCodeAt(content.length - 1) === 10) count -= 1;
  return count;
}

function isIdentStart(ch: string): boolean {
  const c = ch.charCodeAt(0);
  return (
    (c >= 65 && c <= 90) ||
    (c >= 97 && c <= 122) ||
    c === 95 ||
    c === 36
  );
}

function isIdentPart(ch: string): boolean {
  const c = ch.charCodeAt(0);
  return isIdentStart(ch) || (c >= 48 && c <= 57);
}

function pushUnique(target: string[], value: string): void {
  const trimmed = value.trim();
  if (trimmed.length > 0 && !target.includes(trimmed)) {
    target.push(trimmed);
  }
}

export function detectOutlineLanguage(relPath: string): OutlineLanguage | undefined {
  const ext = path.extname(relPath).toLowerCase();
  return EXT_TO_LANG[ext];
}

export function shouldAutoOutline(
  relPath: string,
  content: string,
  outline?: FileOutline,
): boolean {
  if (!detectOutlineLanguage(relPath)) return false;
  if (outline !== undefined) {
    return (
      outline.totalLines > AUTO_OUTLINE_MIN_LINES &&
      outline.symbols.length >= AUTO_OUTLINE_MIN_SYMBOLS
    );
  }
  if (countLinesFast(content) <= AUTO_OUTLINE_MIN_LINES) return false;
  const extracted = extractFileOutline(relPath, content);
  if (!extracted) return false;
  return (
    extracted.totalLines > AUTO_OUTLINE_MIN_LINES &&
    extracted.symbols.length >= AUTO_OUTLINE_MIN_SYMBOLS
  );
}

interface SanitizedLine {
  raw: string;
  clean: string;
  /** True when the line starts inside a multi-line string/comment (Python docstrings). */
  startsInString: boolean;
}

type LexMode =
  | "normal"
  | "line_comment"
  | "block_comment"
  | "single_quote"
  | "double_quote"
  | "template"
  | "go_raw"
  | "py_triple_single"
  | "py_triple_double"
  | "rust_raw"
  | "cs_verbatim"
  | "cpp_raw"
  | "regex";

function isRustCharLiteral(line: string, idx: number): boolean {
  if (idx + 2 >= line.length) return false;
  const next = line[idx + 1]!;
  if (next === "\\") {
    // e.g. '\n', '\\', '\'', '\x7f', '\u{1234}'
    let j = idx + 2;
    while (j < line.length && j <= idx + 12) {
      if (line[j] === "'") return true;
      if (line[j] === "\n") return false;
      j += 1;
    }
    return false;
  }
  return line[idx + 2] === "'";
}

function sanitizeCodeLines(lines: readonly string[], lang: OutlineLanguage): SanitizedLine[] {
  const result: SanitizedLine[] = [];
  let mode: LexMode = "normal";
  let blockCommentDepth = 0;
  let rustRawHashes = 0;
  let cppRawDelim = "";
  let inRegexCharClass = false;
  let templateExprDepths: number[] = [];
  let lastSigChar = "";
  let lastWord = "";

  const isJsLike = lang === "ts" || lang === "js";

  for (let lineIdx = 0; lineIdx < lines.length; lineIdx += 1) {
    const raw = lines[lineIdx]!;
    const startsInString =
      mode === "py_triple_single" ||
      mode === "py_triple_double" ||
      mode === "template" ||
      mode === "go_raw" ||
      mode === "rust_raw" ||
      mode === "cs_verbatim" ||
      mode === "cpp_raw";
    const out: string[] = [];
    let currentWord = "";

    let i = 0;
    while (i < raw.length) {
      const ch = raw[i]!;
      const next = i + 1 < raw.length ? raw[i + 1]! : "";
      const next2 = i + 2 < raw.length ? raw[i + 2]! : "";
      const inTemplateExpr = templateExprDepths.length > 0;

      const emit = (c: string): void => {
        out.push(inTemplateExpr ? " " : c);
      };

      if (mode === "line_comment") {
        out.push(" ");
        i += 1;
        continue;
      }

      if (mode === "block_comment") {
        if (lang === "rust" && ch === "/" && next === "*") {
          blockCommentDepth += 1;
          out.push(" ", " ");
          i += 2;
          continue;
        }
        if (ch === "*" && next === "/") {
          blockCommentDepth -= 1;
          out.push(" ", " ");
          i += 2;
          if (blockCommentDepth <= 0) {
            blockCommentDepth = 0;
            mode = "normal";
          }
          continue;
        }
        out.push(" ");
        i += 1;
        continue;
      }

      if (mode === "single_quote") {
        out.push(" ");
        if (ch === "\\" && i + 1 < raw.length) {
          out.push(" ");
          i += 2;
          continue;
        }
        if (ch === "'") {
          mode = "normal";
          lastSigChar = "'";
          lastWord = "";
        }
        i += 1;
        continue;
      }

      if (mode === "double_quote") {
        out.push(" ");
        if (ch === "\\" && i + 1 < raw.length) {
          out.push(" ");
          i += 2;
          continue;
        }
        if (ch === '"') {
          mode = "normal";
          lastSigChar = '"';
          lastWord = "";
        }
        i += 1;
        continue;
      }

      if (mode === "py_triple_single") {
        if (ch === "\\" && i + 1 < raw.length) {
          out.push(" ", " ");
          i += 2;
          continue;
        }
        if (ch === "'" && next === "'" && next2 === "'") {
          out.push(" ", " ", " ");
          mode = "normal";
          lastSigChar = "'";
          lastWord = "";
          i += 3;
          continue;
        }
        out.push(" ");
        i += 1;
        continue;
      }

      if (mode === "py_triple_double") {
        if (ch === "\\" && i + 1 < raw.length) {
          out.push(" ", " ");
          i += 2;
          continue;
        }
        if (ch === '"' && next === '"' && next2 === '"') {
          out.push(" ", " ", " ");
          mode = "normal";
          lastSigChar = '"';
          lastWord = "";
          i += 3;
          continue;
        }
        out.push(" ");
        i += 1;
        continue;
      }

      if (mode === "go_raw") {
        out.push(" ");
        if (ch === "`") {
          mode = "normal";
          lastSigChar = "`";
          lastWord = "";
        }
        i += 1;
        continue;
      }

      if (mode === "rust_raw") {
        if (ch === '"') {
          let matched = true;
          for (let h = 1; h <= rustRawHashes; h += 1) {
            if (raw[i + h] !== "#") {
              matched = false;
              break;
            }
          }
          if (matched) {
            for (let h = 0; h <= rustRawHashes; h += 1) out.push(" ");
            i += rustRawHashes + 1;
            mode = "normal";
            lastSigChar = '"';
            lastWord = "";
            continue;
          }
        }
        out.push(" ");
        i += 1;
        continue;
      }

      if (mode === "cs_verbatim") {
        if (ch === '"' && next === '"') {
          out.push(" ", " ");
          i += 2;
          continue;
        }
        out.push(" ");
        if (ch === '"') {
          mode = "normal";
          lastSigChar = '"';
          lastWord = "";
        }
        i += 1;
        continue;
      }

      if (mode === "cpp_raw") {
        const needle = `)${cppRawDelim}"`;
        if (ch === ")" && raw.startsWith(needle, i)) {
          for (let k = 0; k < needle.length; k += 1) out.push(" ");
          i += needle.length;
          mode = "normal";
          lastSigChar = '"';
          lastWord = "";
          continue;
        }
        out.push(" ");
        i += 1;
        continue;
      }

      if (mode === "template") {
        if (ch === "\\" && i + 1 < raw.length) {
          out.push(" ", " ");
          i += 2;
          continue;
        }
        if (ch === "$" && next === "{") {
          out.push(" ", " ");
          templateExprDepths.push(0);
          mode = "normal";
          lastSigChar = "{";
          lastWord = "";
          i += 2;
          continue;
        }
        out.push(" ");
        if (ch === "`") {
          mode = "normal";
          lastSigChar = "`";
          lastWord = "";
        }
        i += 1;
        continue;
      }

      if (mode === "regex") {
        out.push(" ");
        if (ch === "\\" && i + 1 < raw.length) {
          out.push(" ");
          i += 2;
          continue;
        }
        if (ch === "[") {
          inRegexCharClass = true;
        } else if (ch === "]") {
          inRegexCharClass = false;
        } else if (ch === "/" && !inRegexCharClass) {
          mode = "normal";
          lastSigChar = "R"; // expression end
          lastWord = "";
        }
        i += 1;
        continue;
      }

      // mode === "normal"
      if (lang === "python") {
        if (ch === "#") {
          out.push(" ");
          mode = "line_comment";
          i += 1;
          continue;
        }
        if (ch === "'" && next === "'" && next2 === "'") {
          out.push(" ", " ", " ");
          mode = "py_triple_single";
          currentWord = "";
          i += 3;
          continue;
        }
        if (ch === '"' && next === '"' && next2 === '"') {
          out.push(" ", " ", " ");
          mode = "py_triple_double";
          currentWord = "";
          i += 3;
          continue;
        }
        if (ch === "'") {
          out.push(" ");
          mode = "single_quote";
          currentWord = "";
          i += 1;
          continue;
        }
        if (ch === '"') {
          out.push(" ");
          mode = "double_quote";
          currentWord = "";
          i += 1;
          continue;
        }
        out.push(ch);
        i += 1;
        continue;
      }

      // Brace languages comments
      if (ch === "/" && next === "/") {
        out.push(" ", " ");
        mode = "line_comment";
        i += 2;
        continue;
      }
      if (ch === "/" && next === "*") {
        out.push(" ", " ");
        mode = "block_comment";
        blockCommentDepth = 1;
        i += 2;
        continue;
      }

      // JS/TS regex literal heuristic
      if (isJsLike && ch === "/") {
        const startsRegex =
          lastSigChar === "" ||
          JS_REGEX_PRECEDING_CHARS.has(lastSigChar) ||
          (lastWord.length > 0 && JS_REGEX_PRECEDING_KEYWORDS.has(lastWord));
        if (startsRegex) {
          out.push(" ");
          mode = "regex";
          inRegexCharClass = false;
          currentWord = "";
          i += 1;
          continue;
        }
      }

      // Language-specific raw / triple-quoted strings
      if (isJsLike && ch === "`") {
        out.push(" ");
        mode = "template";
        currentWord = "";
        lastWord = "";
        i += 1;
        continue;
      }
      if (lang === "go" && ch === "`") {
        out.push(" ");
        mode = "go_raw";
        currentWord = "";
        i += 1;
        continue;
      }
      if (lang === "rust" && (ch === "r" || ch === "b" || ch === "c")) {
        const prev = i > 0 ? raw[i - 1]! : "";
        if (!isIdentPart(prev)) {
          let rIdx = i;
          if ((ch === "b" || ch === "c") && raw[i + 1] === "r") {
            rIdx = i + 1;
          }
          if (raw[rIdx] === "r") {
            let h = rIdx + 1;
            while (h < raw.length && raw[h] === "#") h += 1;
            if (raw[h] === '"') {
              rustRawHashes = h - (rIdx + 1);
              for (let k = i; k <= h; k += 1) out.push(" ");
              mode = "rust_raw";
              currentWord = "";
              i = h + 1;
              continue;
            }
          }
        }
      }
      if (lang === "c_family") {
        if (ch === '"' && next === '"' && next2 === '"') {
          out.push(" ", " ", " ");
          mode = "py_triple_double";
          currentWord = "";
          i += 3;
          continue;
        }
        if (ch === "@" && next === '"') {
          out.push(" ", " ");
          mode = "cs_verbatim";
          currentWord = "";
          i += 2;
          continue;
        }
        if (ch === "R" && next === '"') {
          const prev = i > 0 ? raw[i - 1]! : "";
          if (!isIdentPart(prev)) {
            const parenIdx = raw.indexOf("(", i + 2);
            if (parenIdx !== -1 && parenIdx - (i + 2) <= 16) {
              cppRawDelim = raw.slice(i + 2, parenIdx);
              for (let k = i; k <= parenIdx; k += 1) out.push(" ");
              mode = "cpp_raw";
              currentWord = "";
              i = parenIdx + 1;
              continue;
            }
          }
        }
      }

      // Standard quotes
      if (ch === '"') {
        out.push(" ");
        mode = "double_quote";
        currentWord = "";
        lastWord = "";
        i += 1;
        continue;
      }
      if (ch === "'") {
        if (lang === "rust" && !isRustCharLiteral(raw, i)) {
          // Lifetime annotation like 'a or 'static
          emit(ch);
          lastSigChar = ch;
          currentWord = "";
          lastWord = "";
          i += 1;
          continue;
        }
        out.push(" ");
        mode = "single_quote";
        currentWord = "";
        lastWord = "";
        i += 1;
        continue;
      }

      // Template literal ${ ... } tracking
      if (inTemplateExpr) {
        if (ch === "{") {
          templateExprDepths[templateExprDepths.length - 1]! += 1;
          out.push(" ");
          lastSigChar = "{";
          lastWord = "";
          currentWord = "";
          i += 1;
          continue;
        }
        if (ch === "}") {
          const top = templateExprDepths[templateExprDepths.length - 1]!;
          if (top === 0) {
            templateExprDepths.pop();
            mode = "template";
            out.push(" ");
            lastSigChar = "}";
            lastWord = "";
            currentWord = "";
            i += 1;
            continue;
          }
          templateExprDepths[templateExprDepths.length - 1] = top - 1;
          out.push(" ");
          lastSigChar = "}";
          lastWord = "";
          currentWord = "";
          i += 1;
          continue;
        }
      }

      emit(ch);
      if (isIdentPart(ch)) {
        currentWord += ch;
        lastSigChar = "W";
        lastWord = currentWord;
      } else {
        if (ch !== " " && ch !== "\t") {
          lastSigChar = ch;
          lastWord = "";
        }
        currentWord = "";
      }
      i += 1;
    }

    // Line-scoped modes reset on newline
    if (
      mode === "line_comment" ||
      mode === "regex" ||
      (lang === "python" && (mode === "single_quote" || mode === "double_quote")) ||
      (isJsLike && (mode === "single_quote" || mode === "double_quote"))
    ) {
      mode = "normal";
    }

    result.push({
      raw,
      clean: out.join(""),
      startsInString,
    });
  }

  return result;
}

interface PendingBlockSymbol {
  sym: FileSymbol;
  /** Whether we already saw the opening `{` for this symbol. */
  opened: boolean;
  /** Exact (lineIdx, colIdx) of the opening `{` when known ahead of time. */
  openLineIdx?: number;
  openColIdx?: number;
  /** Brace depth to return to when this block closes. */
  closeDepth: number;
  /** Body depth directly inside this container (for class/impl method detection). */
  bodyDepth: number;
  /** True for non-block decls like `export type X = ...;` or `export const Y = ...;` */
  terminateOnSemicolon: boolean;
  /** True when the decl tracks a `{...}` block that closes at `closeDepth`. */
  isContainer: boolean;
}

interface BraceLocation {
  lineIdx: number;
  colIdx: number;
}

interface HeaderScanResult {
  text: string;
  endIdx: number;
  hasBrace: boolean;
  hasSemicolon: boolean;
  braceLoc?: BraceLocation;
}

function nextNonSpaceChar(
  sanitized: readonly SanitizedLine[],
  startLineIdx: number,
  startColIdx: number,
): string {
  for (let i = startLineIdx; i < sanitized.length; i += 1) {
    const clean = sanitized[i]!.clean;
    const from = i === startLineIdx ? startColIdx : 0;
    for (let j = from; j < clean.length; j += 1) {
      const ch = clean[j]!;
      if (ch !== " " && ch !== "\t") return ch;
    }
  }
  return "";
}

function findMatchingBrace(
  sanitized: readonly SanitizedLine[],
  startLineIdx: number,
  startColIdx: number,
  maxLines = 25,
): BraceLocation | undefined {
  let depth = 0;
  const limit = Math.min(sanitized.length, startLineIdx + maxLines);
  for (let i = startLineIdx; i < limit; i += 1) {
    const clean = sanitized[i]!.clean;
    const from = i === startLineIdx ? startColIdx : 0;
    for (let j = from; j < clean.length; j += 1) {
      const ch = clean[j]!;
      if (ch === "{") depth += 1;
      else if (ch === "}") {
        depth -= 1;
        if (depth === 0) return { lineIdx: i, colIdx: j };
      }
    }
  }
  return undefined;
}

function makePendingSymbol(
  sym: FileSymbol,
  braceDepth: number,
  header: HeaderScanResult,
  opts: { terminateOnSemicolon?: boolean; isContainer?: boolean } = {},
): PendingBlockSymbol {
  return {
    sym,
    opened: false,
    openLineIdx: header.braceLoc?.lineIdx,
    openColIdx: header.braceLoc?.colIdx,
    closeDepth: braceDepth,
    bodyDepth: braceDepth + 1,
    terminateOnSemicolon: opts.terminateOnSemicolon ?? false,
    isContainer: opts.isContainer ?? false,
  };
}

function advanceBraces(
  clean: string,
  lineIdx: number,
  lineNum: number,
  braceDepth: number,
  openStack: PendingBlockSymbol[],
  pending: PendingBlockSymbol | undefined,
): { braceDepth: number; pending: PendingBlockSymbol | undefined } {
  let depth = braceDepth;
  let curPending = pending;
  for (let j = 0; j < clean.length; j += 1) {
    const ch = clean[j]!;
    if (ch === "{") {
      if (curPending && !curPending.opened) {
        const matchesTarget =
          curPending.openLineIdx === undefined ||
          (lineIdx === curPending.openLineIdx && j === curPending.openColIdx);
        if (matchesTarget) {
          curPending.opened = true;
          curPending.closeDepth = depth;
          curPending.bodyDepth = depth + 1;
          openStack.push(curPending);
          curPending = undefined;
        }
      }
      depth += 1;
    } else if (ch === "}") {
      depth = Math.max(0, depth - 1);
      while (openStack.length > 0 && openStack[openStack.length - 1]!.closeDepth >= depth) {
        openStack.pop()!.sym.endLine = lineNum;
      }
    } else if (ch === ";" && curPending && !curPending.opened && curPending.terminateOnSemicolon) {
      curPending.sym.endLine = lineNum;
      curPending = undefined;
    }
  }
  return { braceDepth: depth, pending: curPending };
}

function collectHeaderText(
  sanitized: readonly SanitizedLine[],
  startIdx: number,
  maxLines = 25,
  options: { skipReturnTypeBraces?: boolean; waitForParams?: boolean } = {},
): HeaderScanResult {
  const { skipReturnTypeBraces = false, waitForParams = false } = options;
  const limit = Math.min(sanitized.length, startIdx + maxLines);
  return scanHeaderFrom(sanitized, startIdx, 0, {
    startIdx,
    limit,
    parts: [],
    parenDepth: 0,
    bracketDepth: 0,
    angleDepth: 0,
    sawParams: !waitForParams,
    sawReturnColon: false,
    skipReturnTypeBraces,
    waitForParams,
  });
}

function scanHeaderFrom(
  sanitized: readonly SanitizedLine[],
  startLine: number,
  startCol: number,
  state: {
    startIdx: number;
    limit: number;
    parts: string[];
    parenDepth: number;
    bracketDepth: number;
    angleDepth: number;
    sawParams: boolean;
    sawReturnColon: boolean;
    skipReturnTypeBraces: boolean;
    waitForParams: boolean;
  },
): HeaderScanResult {
  let { parenDepth, bracketDepth, angleDepth, sawParams, sawReturnColon } = state;
  const { startIdx, limit, parts, skipReturnTypeBraces, waitForParams } = state;
  let endIdx = startLine;

  let i = startLine;
  let col = startCol;
  while (i < limit) {
    const clean = sanitized[i]!.clean;
    if (col === 0) parts.push(clean);
    endIdx = i;

    let jumped = false;
    while (col < clean.length) {
      const ch = clean[col]!;
      if (ch === "(") parenDepth += 1;
      else if (ch === ")") {
        if (parenDepth > 0) {
          parenDepth -= 1;
          if (parenDepth === 0 && waitForParams) sawParams = true;
        }
      } else if (ch === "[") bracketDepth += 1;
      else if (ch === "]") bracketDepth = Math.max(0, bracketDepth - 1);
      else if (ch === "<") {
        if (parenDepth === 0) angleDepth += 1;
      } else if (ch === ">") {
        if (parenDepth === 0 && (col === 0 || clean[col - 1] !== "=")) {
          angleDepth = Math.max(0, angleDepth - 1);
        }
      } else if (ch === ":" && parenDepth === 0 && bracketDepth === 0 && sawParams) {
        sawReturnColon = true;
      } else if (ch === "{" && parenDepth === 0 && bracketDepth === 0 && sawParams) {
        if (skipReturnTypeBraces && sawReturnColon) {
          const closeLoc = findMatchingBrace(sanitized, i, col, 20);
          if (closeLoc) {
            const after = nextNonSpaceChar(sanitized, closeLoc.lineIdx, closeLoc.colIdx + 1);
            if (
              after === "{" ||
              after === "|" ||
              after === "&" ||
              after === "[" ||
              after === ">" ||
              after === "," ||
              after === ")" ||
              after === ";"
            ) {
              i = closeLoc.lineIdx;
              col = closeLoc.colIdx + 1;
              endIdx = i;
              jumped = true;
              break;
            }
          }
        }
        return {
          text: parts.join(" "),
          endIdx,
          hasBrace: true,
          hasSemicolon: false,
          braceLoc: { lineIdx: i, colIdx: col },
        };
      } else if (ch === ";" && parenDepth === 0 && bracketDepth === 0 && angleDepth === 0) {
        return { text: parts.join(" "), endIdx, hasBrace: false, hasSemicolon: true };
      }
      col += 1;
    }

    if (jumped) continue;

    if (parenDepth === 0 && bracketDepth === 0 && i > startIdx) {
      const trimmed = clean.trim();
      if (
        !trimmed.endsWith(",") &&
        !trimmed.endsWith("|") &&
        !trimmed.endsWith("&") &&
        !trimmed.endsWith("=") &&
        !trimmed.endsWith("=>") &&
        !trimmed.endsWith("extends") &&
        !trimmed.endsWith("implements") &&
        !trimmed.endsWith("where") &&
        !trimmed.endsWith(":") &&
        !trimmed.endsWith(")")
      ) {
        const nextLine = i + 1 < sanitized.length ? sanitized[i + 1]!.clean.trim() : "";
        if (
          !nextLine.startsWith("{") &&
          !nextLine.startsWith("extends") &&
          !nextLine.startsWith("implements") &&
          !nextLine.startsWith("where") &&
          !nextLine.startsWith(":") &&
          !nextLine.startsWith("->") &&
          !nextLine.startsWith("=>")
        ) {
          break;
        }
      }
    }

    i += 1;
    col = 0;
  }

  return { text: parts.join(" "), endIdx, hasBrace: false, hasSemicolon: false };
}

function collectRawHeaderText(
  sanitized: readonly SanitizedLine[],
  startIdx: number,
  endIdx: number,
  braceLoc?: BraceLocation,
): string {
  const parts: string[] = [];
  const lastIdx = braceLoc ? braceLoc.lineIdx : endIdx;
  for (let i = startIdx; i <= lastIdx && i < sanitized.length; i += 1) {
    let line = sanitized[i]!.raw;
    if (braceLoc && i === braceLoc.lineIdx) {
      line = line.slice(0, braceLoc.colIdx);
    }
    const stripped = line.replace(/\/\/.*$/, "");
    parts.push(stripped);
  }
  const joined = parts.join(" ");
  if (braceLoc) {
    return normalizeSignature(joined);
  }
  const braceIdx = findTopLevelBrace(joined);
  const sliced = braceIdx !== -1 ? joined.slice(0, braceIdx) : joined;
  return normalizeSignature(sliced);
}

function findConstEndLine(sanitized: readonly SanitizedLine[], startIdx: number): number {
  let paren = 0;
  let bracket = 0;
  let brace = 0;
  for (let i = startIdx; i < sanitized.length; i += 1) {
    const clean = sanitized[i]!.clean;
    for (let j = 0; j < clean.length; j += 1) {
      const ch = clean[j]!;
      if (ch === "(") paren += 1;
      else if (ch === ")") paren = Math.max(0, paren - 1);
      else if (ch === "[") bracket += 1;
      else if (ch === "]") bracket = Math.max(0, bracket - 1);
      else if (ch === "{") brace += 1;
      else if (ch === "}") brace = Math.max(0, brace - 1);
      else if (ch === ";" && paren === 0 && bracket === 0 && brace === 0) {
        return i + 1;
      }
    }
    // Single-line ASI termination
    if (i === startIdx && paren === 0 && bracket === 0 && brace === 0) {
      const trimmed = clean.trim();
      if (!trimmed.endsWith("=") && !trimmed.endsWith(",") && !trimmed.endsWith("+") && !trimmed.endsWith("||") && !trimmed.endsWith("&&") && !trimmed.endsWith("?")) {
        return i + 1;
      }
    }
    if (i > startIdx && paren === 0 && bracket === 0 && brace === 0) {
      return i + 1;
    }
  }
  return startIdx + 1;
}

function findTopLevelBrace(text: string): number {
  let paren = 0;
  let inSingle = false;
  let inDouble = false;
  let inBacktick = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if ((inSingle || inDouble || inBacktick) && ch === "\\") {
      i += 1;
      continue;
    }
    if (inSingle) {
      if (ch === "'") inSingle = false;
      continue;
    }
    if (inDouble) {
      if (ch === '"') inDouble = false;
      continue;
    }
    if (inBacktick) {
      if (ch === "`") inBacktick = false;
      continue;
    }
    if (ch === "'") inSingle = true;
    else if (ch === '"') inDouble = true;
    else if (ch === "`") inBacktick = true;
    else if (ch === "(") paren += 1;
    else if (ch === ")") paren = Math.max(0, paren - 1);
    else if (ch === "{" && paren === 0) return i;
  }
  return -1;
}

function findBalancedParenClose(text: string, openIdx: number): number {
  let depth = 0;
  for (let i = openIdx; i < text.length; i += 1) {
    const ch = text[i]!;
    if (ch === "(") depth += 1;
    else if (ch === ")") {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function extractQuotedModuleFromLine(raw: string): string | undefined {
  const m = /\bfrom\s+["']([^"']+)["']/.exec(raw);
  if (m) return m[1];
  const sideEffect = /^\s*import\s+["']([^"']+)["']/.exec(raw);
  if (sideEffect) return sideEffect[1];
  return undefined;
}

function extractTsJsOutline(
  lines: readonly string[],
  lang: OutlineLanguage,
): FileOutline {
  const sanitized = sanitizeCodeLines(lines, lang);
  const imports: string[] = [];
  const reExports: string[] = [];
  const symbols: FileSymbol[] = [];

  const openStack: PendingBlockSymbol[] = [];
  let braceDepth = 0;
  let pending: PendingBlockSymbol | undefined;
  let inMultiLineImport = false;
  let inMultiLineReExport = false;
  let skipUntilLine = -1;

  const currentContainer = (): PendingBlockSymbol | undefined => {
    for (let i = openStack.length - 1; i >= 0; i -= 1) {
      if (openStack[i]!.isContainer) return openStack[i];
    }
    return undefined;
  };

  for (let idx = 0; idx < sanitized.length; idx += 1) {
    const lineNum = idx + 1;
    const { raw, clean } = sanitized[idx]!;
    const trimmedClean = clean.trim();

    // Multi-line import / re-export collection
    if (inMultiLineImport) {
      const fromMatch = /\bfrom\s+["']([^"']+)["']/.exec(raw);
      if (fromMatch) {
        pushUnique(imports, fromMatch[1]!);
        inMultiLineImport = false;
      } else if (trimmedClean.includes(";") || trimmedClean.includes("}")) {
        // Wait if next token on same line has from, already checked above
        if (trimmedClean.includes(";")) inMultiLineImport = false;
      }
    } else if (inMultiLineReExport) {
      const fromMatch = /\bfrom\s+["']([^"']+)["']/.exec(raw);
      if (fromMatch) {
        pushUnique(reExports, fromMatch[1]!);
        inMultiLineReExport = false;
      } else if (trimmedClean.includes(";")) {
        inMultiLineReExport = false;
      }
    }

    // Extract declarations only when not inside a previously consumed multi-line header
    if (idx > skipUntilLine && trimmedClean.length > 0 && pending === undefined) {
      if (braceDepth === 0) {
        // Imports
        if (/^\s*import\b/.test(raw) && !/^\s*import\s*\(/.test(raw)) {
          const mod = extractQuotedModuleFromLine(raw);
          if (mod) {
            pushUnique(imports, mod);
          } else if (trimmedClean.includes("{") && !trimmedClean.includes("}")) {
            inMultiLineImport = true;
          } else if (!trimmedClean.includes(";")) {
            // Check next line for `from "..."`
            inMultiLineImport = true;
          }
        }
        // Re-exports: `export * from "..."` or `export { ... } from "..."` or `export type { ... } from "..."`
        else if (/^\s*export\s+(?:type\s+)?(?:\*(?:\s+as\s+[A-Za-z_$][\w$]*)?|\{)/.test(raw)) {
          const mod = /\bfrom\s+["']([^"']+)["']/.exec(raw)?.[1];
          if (mod) {
            pushUnique(reExports, mod);
          } else if (/^\s*export\s+(?:type\s+)?\{/.test(raw) && !trimmedClean.includes("}")) {
            inMultiLineReExport = true;
          }
        }
        // Class
        else if (
          /^(?:export\s+)?(?:default\s+)?(?:abstract\s+)?(?:declare\s+)?class\s+([A-Za-z_$][\w$]*)/.test(
            trimmedClean,
          )
        ) {
          const m = /^(export\s+)?(?:default\s+)?(?:abstract\s+)?(?:declare\s+)?class\s+([A-Za-z_$][\w$]*)/.exec(
            trimmedClean,
          )!;
          const header = collectHeaderText(sanitized, idx, 6);
          const sym: FileSymbol = {
            kind: "class",
            name: m[2]!,
            exported: Boolean(m[1]),
            startLine: lineNum,
            endLine: lineNum,
            signature: collectRawHeaderText(sanitized, idx, header.endIdx),
          };
          symbols.push(sym);
          pending = {
            sym,
            opened: false,
            closeDepth: braceDepth,
            bodyDepth: braceDepth + 1,
            terminateOnSemicolon: !header.hasBrace && header.hasSemicolon,
            isContainer: true,
          };
          if (!header.hasBrace && header.hasSemicolon) {
            sym.endLine = header.endIdx + 1;
            pending = undefined;
          }
        }
        // Interface
        else if (
          /^(?:export\s+)?(?:declare\s+)?interface\s+([A-Za-z_$][\w$]*)/.test(trimmedClean)
        ) {
          const m = /^(export\s+)?(?:declare\s+)?interface\s+([A-Za-z_$][\w$]*)/.exec(
            trimmedClean,
          )!;
          const header = collectHeaderText(sanitized, idx, 6);
          const sym: FileSymbol = {
            kind: "interface",
            name: m[2]!,
            exported: Boolean(m[1]),
            startLine: lineNum,
            endLine: lineNum,
            signature: collectRawHeaderText(sanitized, idx, header.endIdx),
          };
          symbols.push(sym);
          pending = {
            sym,
            opened: false,
            closeDepth: braceDepth,
            bodyDepth: braceDepth + 1,
            terminateOnSemicolon: false,
            isContainer: false,
          };
        }
        // Enum
        else if (
          /^(?:export\s+)?(?:declare\s+)?(?:const\s+)?enum\s+([A-Za-z_$][\w$]*)/.test(
            trimmedClean,
          )
        ) {
          const m = /^(export\s+)?(?:declare\s+)?(?:const\s+)?enum\s+([A-Za-z_$][\w$]*)/.exec(
            trimmedClean,
          )!;
          const header = collectHeaderText(sanitized, idx, 4);
          const sym: FileSymbol = {
            kind: "enum",
            name: m[2]!,
            exported: Boolean(m[1]),
            startLine: lineNum,
            endLine: lineNum,
            signature: collectRawHeaderText(sanitized, idx, header.endIdx),
          };
          symbols.push(sym);
          pending = {
            sym,
            opened: false,
            closeDepth: braceDepth,
            bodyDepth: braceDepth + 1,
            terminateOnSemicolon: false,
            isContainer: false,
          };
        }
        // Type alias
        else if (
          /^(?:export\s+)?(?:declare\s+)?type\s+([A-Za-z_$][\w$]*)\s*(?:<|=)/.test(trimmedClean)
        ) {
          const m = /^(export\s+)?(?:declare\s+)?type\s+([A-Za-z_$][\w$]*)/.exec(trimmedClean)!;
          const header = collectHeaderText(sanitized, idx, 8);
          const sym: FileSymbol = {
            kind: "type",
            name: m[2]!,
            exported: Boolean(m[1]),
            startLine: lineNum,
            endLine: header.endIdx + 1,
            signature: normalizeSignature(raw.replace(/\/\/.*$/, "").replace(/;\s*$/, "")),
          };
          symbols.push(sym);
          if (header.hasBrace) {
            pending = {
              sym,
              opened: false,
              closeDepth: braceDepth,
              bodyDepth: braceDepth + 1,
              terminateOnSemicolon: true,
              isContainer: false,
            };
          } else if (!trimmedClean.includes(";")) {
            // Find end of multi-line union/intersection type
            let endLine = lineNum;
            for (let k = idx + 1; k < Math.min(sanitized.length, idx + 40); k += 1) {
              const t = sanitized[k]!.clean.trim();
              if (t.length === 0) break;
              endLine = k + 1;
              if (t.includes(";")) break;
              if (!t.startsWith("|") && !t.startsWith("&") && !sanitized[k - 1]!.clean.trim().endsWith("|") && !sanitized[k - 1]!.clean.trim().endsWith("&") && !sanitized[k - 1]!.clean.trim().endsWith("=")) {
                endLine = k;
                break;
              }
            }
            sym.endLine = endLine;
          }
        }
        // Function declaration
        else if (
          /^(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)/.test(
            trimmedClean,
          )
        ) {
          const m = /^(export\s+)?(?:default\s+)?(?:declare\s+)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)/.exec(
            trimmedClean,
          )!;
          const header = collectHeaderText(sanitized, idx, 25, {
            skipReturnTypeBraces: true,
            waitForParams: true,
          });
          const sym: FileSymbol = {
            kind: "function",
            name: m[2]!,
            exported: Boolean(m[1]),
            startLine: lineNum,
            endLine: lineNum,
            signature: collectRawHeaderText(sanitized, idx, header.endIdx, header.braceLoc),
          };
          symbols.push(sym);
          if (header.hasBrace) {
            pending = {
              sym,
              opened: false,
              openLineIdx: header.braceLoc?.lineIdx,
              openColIdx: header.braceLoc?.colIdx,
              closeDepth: braceDepth,
              bodyDepth: braceDepth + 1,
              terminateOnSemicolon: false,
              isContainer: false,
            };
            if (header.braceLoc && header.braceLoc.lineIdx > idx) {
              skipUntilLine = header.braceLoc.lineIdx - 1;
            }
          } else {
            sym.endLine = header.endIdx + 1;
          }
        }
        // Exported or top-level UPPER_SNAKE / function-expression const
        else if (/^(?:export\s+)?const\s+([A-Za-z_$][\w$]*)\b/.test(trimmedClean)) {
          const m = /^(export\s+)?const\s+([A-Za-z_$][\w$]*)\b/.exec(trimmedClean)!;
          const isExported = Boolean(m[1]);
          const name = m[2]!;
          const header = collectHeaderText(sanitized, idx, 20, {
            skipReturnTypeBraces: true,
          });
          const joined = header.text;
          const isFn =
            /=\s*(?:async\s*)?(?:<[^>]*>\s*)?\([^)]*\)\s*(?::[^=]+)?=>/.test(joined) ||
            /=\s*(?:async\s*)?[A-Za-z_$][\w$]*\s*=>/.test(joined) ||
            /=\s*(?:async\s*)?function\b/.test(joined);
          const isUpperTable = /^[A-Z][A-Z0-9_]{2,}$/.test(name);
          if (isExported || isFn || isUpperTable) {
            const sigText = normalizeSignature(
              raw.replace(/\/\/.*$/, "").replace(/;\s*$/, "").replace(/\{\s*$/, ""),
            );
            const sym: FileSymbol = {
              kind: isFn ? "function" : "const",
              name,
              exported: isExported,
              startLine: lineNum,
              endLine: lineNum,
              signature: sigText,
            };
            symbols.push(sym);
            if (isFn && header.hasBrace && header.braceLoc) {
              pending = {
                sym,
                opened: false,
                openLineIdx: header.braceLoc.lineIdx,
                openColIdx: header.braceLoc.colIdx,
                closeDepth: braceDepth,
                bodyDepth: braceDepth + 1,
                terminateOnSemicolon: false,
                isContainer: false,
              };
            } else {
              sym.endLine = findConstEndLine(sanitized, idx);
            }
          }
        }
      } else {
        // Inside a class body? Check for method declarations directly inside the class.
        const container = currentContainer();
        if (
          container &&
          container.sym.kind === "class" &&
          braceDepth === container.bodyDepth
        ) {
          const methodMatch =
            /^(?:(?:public|private|protected|static|override|readonly|abstract|async|get|set)\s+)*(\*?\s*[A-Za-z_$#][\w$]*)\s*(?:<[^>]*>)?\s*\(/.exec(
              trimmedClean,
            );
          if (methodMatch) {
            const rawName = methodMatch[1]!.replace(/^\*\s*/, "").trim();
            const beforeParen = trimmedClean.slice(0, trimmedClean.indexOf("("));
            if (
              rawName.length > 0 &&
              !JS_NON_METHOD_KEYWORDS.has(rawName) &&
              !beforeParen.includes("=")
            ) {
              const header = collectHeaderText(sanitized, idx, 25, {
                skipReturnTypeBraces: true,
                waitForParams: true,
              });
              const joined = header.text;
              const openParenIdx = joined.indexOf("(");
              const closeParenIdx =
                openParenIdx !== -1 ? findBalancedParenClose(joined, openParenIdx) : -1;
              const afterParen =
                closeParenIdx !== -1 ? joined.slice(closeParenIdx + 1).trim() : "";
              const isPrivate =
                rawName.startsWith("#") ||
                /^(?:.*\s)?(?:private|protected)\s+/.test(beforeParen);
              const looksLikeMethod =
                header.hasBrace &&
                !afterParen.startsWith("=>") &&
                (afterParen.startsWith("{") || afterParen.startsWith(":"));
              if (looksLikeMethod) {
                const sym: FileSymbol = {
                  kind: "method",
                  name: rawName,
                  exported: container.sym.exported && !isPrivate,
                  startLine: lineNum,
                  endLine: lineNum,
                  signature: collectRawHeaderText(sanitized, idx, header.endIdx, header.braceLoc),
                  parent: container.sym.name,
                };
                symbols.push(sym);
                pending = {
                  sym,
                  opened: false,
                  openLineIdx: header.braceLoc?.lineIdx,
                  openColIdx: header.braceLoc?.colIdx,
                  closeDepth: braceDepth,
                  bodyDepth: braceDepth + 1,
                  terminateOnSemicolon: false,
                  isContainer: false,
                };
                if (header.braceLoc && header.braceLoc.lineIdx > idx) {
                  skipUntilLine = header.braceLoc.lineIdx - 1;
                }
              }
            }
          }
        }
      }
    }

    // Update brace depth and open/close symbols character-by-character
    for (let j = 0; j < clean.length; j += 1) {
      const ch = clean[j]!;
      if (ch === "{") {
        if (pending && !pending.opened) {
          const matchesTarget =
            pending.openLineIdx === undefined ||
            (idx === pending.openLineIdx && j === pending.openColIdx);
          if (matchesTarget) {
            pending.opened = true;
            pending.closeDepth = braceDepth;
            pending.bodyDepth = braceDepth + 1;
            openStack.push(pending);
            pending = undefined;
          }
        }
        braceDepth += 1;
      } else if (ch === "}") {
        braceDepth = Math.max(0, braceDepth - 1);
        while (openStack.length > 0 && openStack[openStack.length - 1]!.closeDepth >= braceDepth) {
          const closed = openStack.pop()!;
          closed.sym.endLine = lineNum;
        }
      } else if (ch === ";" && pending && !pending.opened && pending.terminateOnSemicolon) {
        pending.sym.endLine = lineNum;
        pending = undefined;
      }
    }
  }

  const totalLines = lines.length;
  for (const open of openStack) {
    open.sym.endLine = totalLines;
  }
  if (pending) {
    pending.sym.endLine = totalLines;
  }

  return { lang, totalLines, imports, reExports, symbols };
}

function measureIndent(line: string): number {
  let width = 0;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    if (ch === " ") width += 1;
    else if (ch === "\t") width += 4;
    else break;
  }
  return width;
}

function extractPythonOutline(lines: readonly string[]): FileOutline {
  const sanitized = sanitizeCodeLines(lines, "python");
  const imports: string[] = [];
  const reExports: string[] = [];
  const symbols: FileSymbol[] = [];
  const openStack: Array<{ sym: FileSymbol; indent: number }> = [];
  let lastCodeLine = 0;

  for (let idx = 0; idx < sanitized.length; idx += 1) {
    const lineNum = idx + 1;
    const { raw, clean, startsInString } = sanitized[idx]!;
    if (startsInString) {
      lastCodeLine = lineNum;
      continue;
    }
    const trimmed = clean.trim();
    if (trimmed.length === 0) {
      continue;
    }

    const indent = measureIndent(raw);

    // Close blocks whose indent >= current line's indent
    while (openStack.length > 0 && openStack[openStack.length - 1]!.indent >= indent) {
      const closed = openStack.pop()!;
      closed.sym.endLine = Math.max(closed.sym.startLine, lastCodeLine);
    }

    if (indent === 0) {
      const fromMatch = /^from\s+([.\w]+)\s+import\b/.exec(trimmed);
      if (fromMatch) {
        pushUnique(imports, fromMatch[1]!);
      } else {
        const importMatch = /^import\s+(.+)$/.exec(trimmed);
        if (importMatch) {
          for (const part of importMatch[1]!.split(",")) {
            const mod = part.trim().split(/\s+as\s+/)[0]?.trim();
            if (mod) pushUnique(imports, mod);
          }
        }
      }
    }

    const classMatch = /^class\s+([A-Za-z_]\w*)/.exec(trimmed);
    const defMatch = /^(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/.exec(trimmed);

    if (classMatch) {
      const name = classMatch[1]!;
      const parentEntry = openStack[openStack.length - 1];
      const sym: FileSymbol = {
        kind: "class",
        name,
        exported: !name.startsWith("_"),
        startLine: lineNum,
        endLine: lineNum,
        signature: normalizeSignature(raw.replace(/#.*$/, "").replace(/:\s*$/, "")),
        ...(parentEntry && parentEntry.sym.kind === "class"
          ? { parent: parentEntry.sym.name }
          : {}),
      };
      symbols.push(sym);
      openStack.push({ sym, indent });
    } else if (defMatch) {
      const name = defMatch[1]!;
      // Join multi-line def signature up to closing `:`
      const sigParts: string[] = [raw.replace(/#.*$/, "")];
      let parenDepth = 0;
      let sawColon = false;
      for (let k = idx; k < Math.min(sanitized.length, idx + 8); k += 1) {
        const cLine = sanitized[k]!.clean;
        if (k > idx) sigParts.push(sanitized[k]!.raw.replace(/#.*$/, ""));
        for (let j = 0; j < cLine.length; j += 1) {
          const ch = cLine[j]!;
          if (ch === "(") parenDepth += 1;
          else if (ch === ")") parenDepth = Math.max(0, parenDepth - 1);
          else if (ch === ":" && parenDepth === 0) {
            sawColon = true;
            break;
          }
        }
        if (sawColon) break;
      }

      const parentEntry = openStack[openStack.length - 1];
      const isMethod = parentEntry !== undefined && parentEntry.sym.kind === "class";
      const sym: FileSymbol = {
        kind: isMethod ? "method" : "function",
        name,
        exported: !name.startsWith("_"),
        startLine: lineNum,
        endLine: lineNum,
        signature: normalizeSignature(sigParts.join(" ").replace(/:\s*$/, "")),
        ...(isMethod ? { parent: parentEntry.sym.name } : {}),
      };
      symbols.push(sym);
      openStack.push({ sym, indent });
    }

    lastCodeLine = lineNum;
  }

  for (const open of openStack) {
    open.sym.endLine = Math.max(open.sym.startLine, lastCodeLine);
  }

  return { lang: "python", totalLines: lines.length, imports, reExports, symbols };
}

function extractGoOutline(lines: readonly string[]): FileOutline {
  const sanitized = sanitizeCodeLines(lines, "go");
  const imports: string[] = [];
  const reExports: string[] = [];
  const symbols: FileSymbol[] = [];
  const openStack: PendingBlockSymbol[] = [];
  let braceDepth = 0;
  let pending: PendingBlockSymbol | undefined;
  let inImportBlock = false;

  for (let idx = 0; idx < sanitized.length; idx += 1) {
    const lineNum = idx + 1;
    const { raw, clean } = sanitized[idx]!;
    const trimmed = clean.trim();

    if (inImportBlock) {
      if (trimmed.startsWith(")")) {
        inImportBlock = false;
      } else {
        const pkg = /"([^"]+)"/.exec(raw)?.[1];
        if (pkg) pushUnique(imports, pkg);
      }
      continue;
    }

    if (trimmed.length > 0 && braceDepth === 0 && pending === undefined) {
      if (/^import\s*\(\s*$/.test(trimmed)) {
        inImportBlock = true;
      } else if (/^import\s+/.test(trimmed)) {
        const pkg = /"([^"]+)"/.exec(raw)?.[1];
        if (pkg) pushUnique(imports, pkg);
      } else {
        const typeBlockMatch = /^type\s+([A-Za-z_]\w*)\s+(struct|interface)\b/.exec(trimmed);
        const typeAliasMatch = /^type\s+([A-Za-z_]\w*)\s+/.exec(trimmed);
        const methodMatch =
          /^func\s*\(\s*(?:[A-Za-z_]\w*\s+)?\*?([A-Za-z_]\w*)\s*\)\s*([A-Za-z_]\w*)\s*\(/.exec(
            trimmed,
          );
        const funcMatch = /^func\s+([A-Za-z_]\w*)\s*(?:\[|\()/.exec(trimmed);

        if (typeBlockMatch) {
          const name = typeBlockMatch[1]!;
          const kind: SymbolKind = typeBlockMatch[2] === "struct" ? "struct" : "interface";
          const header = collectHeaderText(sanitized, idx, 4);
          const sym: FileSymbol = {
            kind,
            name,
            exported: /^[A-Z]/.test(name),
            startLine: lineNum,
            endLine: lineNum,
            signature: collectRawHeaderText(sanitized, idx, header.endIdx),
          };
          symbols.push(sym);
          if (header.hasBrace) {
            pending = makePendingSymbol(sym, braceDepth, header);
          }
        } else if (typeAliasMatch && !trimmed.startsWith("type (")) {
          const name = typeAliasMatch[1]!;
          symbols.push({
            kind: "type",
            name,
            exported: /^[A-Z]/.test(name),
            startLine: lineNum,
            endLine: lineNum,
            signature: normalizeSignature(raw.replace(/\/\/.*$/, "")),
          });
        } else if (methodMatch) {
          const receiver = methodMatch[1]!;
          const name = methodMatch[2]!;
          const header = collectHeaderText(sanitized, idx, 8, { waitForParams: true });
          const sym: FileSymbol = {
            kind: "method",
            name,
            exported: /^[A-Z]/.test(name),
            startLine: lineNum,
            endLine: lineNum,
            signature: collectRawHeaderText(sanitized, idx, header.endIdx, header.braceLoc),
            parent: receiver,
          };
          symbols.push(sym);
          if (header.hasBrace) {
            pending = makePendingSymbol(sym, braceDepth, header);
          }
        } else if (funcMatch) {
          const name = funcMatch[1]!;
          const header = collectHeaderText(sanitized, idx, 8, { waitForParams: true });
          const sym: FileSymbol = {
            kind: "function",
            name,
            exported: /^[A-Z]/.test(name),
            startLine: lineNum,
            endLine: lineNum,
            signature: collectRawHeaderText(sanitized, idx, header.endIdx, header.braceLoc),
          };
          symbols.push(sym);
          if (header.hasBrace) {
            pending = makePendingSymbol(sym, braceDepth, header);
          }
        }
      }
    }

    ({ braceDepth, pending } = advanceBraces(clean, idx, lineNum, braceDepth, openStack, pending));
  }

  for (const open of openStack) open.sym.endLine = lines.length;
  if (pending) pending.sym.endLine = lines.length;

  return { lang: "go", totalLines: lines.length, imports, reExports, symbols };
}

function extractRustOutline(lines: readonly string[]): FileOutline {
  const sanitized = sanitizeCodeLines(lines, "rust");
  const imports: string[] = [];
  const reExports: string[] = [];
  const symbols: FileSymbol[] = [];
  const openStack: PendingBlockSymbol[] = [];
  let braceDepth = 0;
  let pending: PendingBlockSymbol | undefined;

  const currentContainer = (): PendingBlockSymbol | undefined => {
    for (let i = openStack.length - 1; i >= 0; i -= 1) {
      if (openStack[i]!.isContainer) return openStack[i];
    }
    return undefined;
  };

  for (let idx = 0; idx < sanitized.length; idx += 1) {
    const lineNum = idx + 1;
    const { raw, clean } = sanitized[idx]!;
    const trimmed = clean.trim();

    if (trimmed.length > 0 && pending === undefined) {
      const useMatch = /^(pub(?:\([^)]*\))?\s+)?use\s+([^;]+);?/.exec(trimmed);
      const structEnumTraitMatch =
        /^(pub(?:\([^)]*\))?\s+)?(?:unsafe\s+)?(struct|enum|trait)\s+([A-Za-z_]\w*)/.exec(trimmed);
      const implMatch =
        /^(?:unsafe\s+)?impl(?:\s*<[^>]*>)?\s+(.+?)(?:\s+where\b|\s*\{|$)/.exec(trimmed);
      const fnMatch =
        /^(pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:unsafe\s+)?(?:const\s+)?(?:extern\s+)?fn\s+([A-Za-z_]\w*)\s*(?:<|\()/.exec(
          trimmed,
        );

      if (braceDepth === 0 && useMatch) {
        const modPath = useMatch[2]!.trim().replace(/;$/, "");
        if (useMatch[1]) pushUnique(reExports, modPath);
        else pushUnique(imports, modPath);
      } else if (braceDepth === 0 && structEnumTraitMatch) {
        const isPub = Boolean(structEnumTraitMatch[1]);
        const kind = structEnumTraitMatch[2] as SymbolKind;
        const name = structEnumTraitMatch[3]!;
        const header = collectHeaderText(sanitized, idx, 5);
        const sym: FileSymbol = {
          kind,
          name,
          exported: isPub,
          startLine: lineNum,
          endLine: lineNum,
          signature: collectRawHeaderText(sanitized, idx, header.endIdx),
        };
        symbols.push(sym);
        if (header.hasBrace) {
          pending = makePendingSymbol(sym, braceDepth, header, {
            terminateOnSemicolon: !header.hasBrace && header.hasSemicolon,
            isContainer: kind === "trait",
          });
        } else {
          sym.endLine = header.endIdx + 1;
        }
      } else if (braceDepth === 0 && implMatch) {
        const implTarget = implMatch[1]!.replace(/\s*\{.*$/, "").trim();
        const header = collectHeaderText(sanitized, idx, 6);
        const sym: FileSymbol = {
          kind: "impl",
          name: implTarget,
          exported: false,
          startLine: lineNum,
          endLine: lineNum,
          signature: collectRawHeaderText(sanitized, idx, header.endIdx, header.braceLoc),
        };
        symbols.push(sym);
        if (header.hasBrace) {
          pending = makePendingSymbol(sym, braceDepth, header, { isContainer: true });
        }
      } else if (fnMatch) {
        const container = currentContainer();
        const isMethod = container !== undefined && braceDepth === container.bodyDepth;
        if (braceDepth === 0 || isMethod) {
          const isPub = Boolean(fnMatch[1]);
          const name = fnMatch[2]!;
          const header = collectHeaderText(sanitized, idx, 8, { waitForParams: true });
          const sym: FileSymbol = {
            kind: isMethod ? "method" : "function",
            name,
            exported: isPub,
            startLine: lineNum,
            endLine: lineNum,
            signature: collectRawHeaderText(sanitized, idx, header.endIdx, header.braceLoc),
            ...(isMethod ? { parent: container.sym.name } : {}),
          };
          symbols.push(sym);
          if (header.hasBrace) {
            pending = makePendingSymbol(sym, braceDepth, header);
          } else {
            sym.endLine = header.endIdx + 1;
          }
        }
      }
    }

    ({ braceDepth, pending } = advanceBraces(clean, idx, lineNum, braceDepth, openStack, pending));
  }

  for (const open of openStack) open.sym.endLine = lines.length;
  if (pending) pending.sym.endLine = lines.length;

  return { lang: "rust", totalLines: lines.length, imports, reExports, symbols };
}

function extractCFamilyOutline(lines: readonly string[]): FileOutline {
  const sanitized = sanitizeCodeLines(lines, "c_family");
  const imports: string[] = [];
  const reExports: string[] = [];
  const symbols: FileSymbol[] = [];
  const openStack: PendingBlockSymbol[] = [];
  let braceDepth = 0;
  let pending: PendingBlockSymbol | undefined;

  const currentContainer = (): PendingBlockSymbol | undefined => {
    for (let i = openStack.length - 1; i >= 0; i -= 1) {
      if (openStack[i]!.isContainer) return openStack[i];
    }
    return undefined;
  };

  for (let idx = 0; idx < sanitized.length; idx += 1) {
    const lineNum = idx + 1;
    const { raw, clean } = sanitized[idx]!;
    const trimmed = clean.trim();

    // Preprocessor #include (read from raw to be certain)
    const includeMatch = /^\s*#\s*include\s+[<"]([^>"]+)[>"]/.exec(raw);
    if (includeMatch) {
      pushUnique(imports, includeMatch[1]!);
    } else if (braceDepth === 0) {
      const importMatch = /^(?:import(?:\s+static)?|using)\s+([^;]+);?/.exec(trimmed);
      if (importMatch && !trimmed.startsWith("using (")) {
        pushUnique(imports, importMatch[1]!.trim());
      }
    }

    if (trimmed.length > 0 && pending === undefined && !trimmed.startsWith("#")) {
      const container = currentContainer();
      const inContainerBody = container !== undefined && braceDepth === container.bodyDepth;
      const atDeclDepth = braceDepth === 0 || inContainerBody;

      if (atDeclDepth) {
        const typeMatch =
          /^(?:(?:public|private|protected|internal|static|final|abstract|sealed|open|data|partial|export|virtual)\s+)*(class|interface|enum|struct|record)\s+([A-Za-z_]\w*)/.exec(
            trimmed,
          );
        const ktFunMatch =
          /^(?:(?:public|private|protected|internal|open|override|suspend|inline|abstract|final|operator)\s+)*fun\s+(?:<[^>]*>\s*)?(?:[A-Za-z_]\w*\.)?([A-Za-z_]\w*)\s*\(/.exec(
            trimmed,
          );

        if (typeMatch) {
          const rawKind = typeMatch[1]!;
          const name = typeMatch[2]!;
          const kind: SymbolKind =
            rawKind === "record"
              ? "class"
              : (rawKind as "class" | "interface" | "enum" | "struct");
          const header = collectHeaderText(sanitized, idx, 6);
          // Skip C/C++ forward declarations like `class Foo;`
          if (header.hasBrace || !header.hasSemicolon) {
            const isExported =
              !/\b(?:private|protected|internal)\b/.test(trimmed) &&
              (/\bpublic\b/.test(trimmed) || !/\bprivate\b/.test(trimmed));
            const sym: FileSymbol = {
              kind,
              name,
              exported: isExported,
              startLine: lineNum,
              endLine: lineNum,
              signature: collectRawHeaderText(sanitized, idx, header.endIdx),
              ...(inContainerBody ? { parent: container.sym.name } : {}),
            };
            symbols.push(sym);
            if (header.hasBrace) {
              pending = makePendingSymbol(sym, braceDepth, header, { isContainer: true });
            }
          }
        } else if (ktFunMatch) {
          const name = ktFunMatch[1]!;
          const header = collectHeaderText(sanitized, idx, 8, { waitForParams: true });
          const isExported = !/\b(?:private|protected|internal)\b/.test(trimmed);
          const sym: FileSymbol = {
            kind: inContainerBody ? "method" : "function",
            name,
            exported: isExported,
            startLine: lineNum,
            endLine: lineNum,
            signature: collectRawHeaderText(sanitized, idx, header.endIdx, header.braceLoc),
            ...(inContainerBody ? { parent: container.sym.name } : {}),
          };
          symbols.push(sym);
          if (header.hasBrace) {
            pending = makePendingSymbol(sym, braceDepth, header);
          } else {
            sym.endLine = header.endIdx + 1;
          }
        } else if (!trimmed.includes("=")) {
          // General C / C++ / Java / C# method or function definition
          const cppMethodMatch =
            /^(?:(?:inline|static|virtual|explicit|constexpr|const|extern|public|private|protected|internal|final|abstract|override|async|synchronized|sealed|unsafe|new|template\s*<[^>]*>)\s+)*(?:[A-Za-z_][\w:<>,\s*&[\]?]*\s+)?([A-Za-z_]\w*)::([A-Za-z_~]\w*)\s*\(/.exec(
              trimmed,
            );
          const generalFnMatch =
            !cppMethodMatch &&
            /^(?:(?:inline|static|virtual|explicit|constexpr|const|extern|public|private|protected|internal|final|abstract|override|async|synchronized|sealed|unsafe)\s+)*(?:[A-Za-z_][\w:<>,\s*&[\]?]*\s+)?([A-Za-z_~]\w*)\s*\(/.exec(
              trimmed,
            );

          if (cppMethodMatch) {
            const parentName = cppMethodMatch[1]!;
            const name = cppMethodMatch[2]!;
            const header = collectHeaderText(sanitized, idx, 8, { waitForParams: true });
            if (header.hasBrace) {
              const sym: FileSymbol = {
                kind: "method",
                name,
                exported: true,
                startLine: lineNum,
                endLine: lineNum,
                signature: collectRawHeaderText(sanitized, idx, header.endIdx, header.braceLoc),
                parent: parentName,
              };
              symbols.push(sym);
              pending = makePendingSymbol(sym, braceDepth, header);
            }
          } else if (generalFnMatch) {
            const name = generalFnMatch[1]!;
            if (!C_FAMILY_CONTROL_KEYWORDS.has(name)) {
              const header = collectHeaderText(sanitized, idx, 8, { waitForParams: true });
              const isConstructor = inContainerBody && name === container.sym.name;
              const hasReturnTypeOrCtor =
                isConstructor ||
                /^(?:[\w:<>,*&[\]?]+\s+)+[A-Za-z_~]\w*\s*\(/.test(trimmed);
              if (header.hasBrace && hasReturnTypeOrCtor && !trimmed.startsWith("return ")) {
                const isExported =
                  /\bpublic\b/.test(trimmed) ||
                  (braceDepth === 0 && !/\b(?:static|private|protected)\b/.test(trimmed));
                const sym: FileSymbol = {
                  kind: inContainerBody ? "method" : "function",
                  name,
                  exported: isExported,
                  startLine: lineNum,
                  endLine: lineNum,
                  signature: collectRawHeaderText(sanitized, idx, header.endIdx, header.braceLoc),
                  ...(inContainerBody ? { parent: container.sym.name } : {}),
                };
                symbols.push(sym);
                pending = makePendingSymbol(sym, braceDepth, header);
              }
            }
          }
        }
      }
    }

    ({ braceDepth, pending } = advanceBraces(clean, idx, lineNum, braceDepth, openStack, pending));
  }

  for (const open of openStack) open.sym.endLine = lines.length;
  if (pending) pending.sym.endLine = lines.length;

  return { lang: "c_family", totalLines: lines.length, imports, reExports, symbols };
}

function extractMarkdownOutline(lines: readonly string[]): FileOutline {
  const symbols: FileSymbol[] = [];
  const stack: Array<{ sym: FileSymbol; level: number }> = [];
  let fenceChar = "";
  let fenceLen = 0;

  for (let idx = 0; idx < lines.length; idx += 1) {
    const lineNum = idx + 1;
    const line = lines[idx]!;
    const fenceMatch = /^(\s*)(`{3,}|~{3,})/.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[2]!;
      if (!fenceChar) {
        fenceChar = marker[0]!;
        fenceLen = marker.length;
      } else if (marker[0] === fenceChar && marker.length >= fenceLen) {
        fenceChar = "";
        fenceLen = 0;
      }
      continue;
    }
    if (fenceChar) continue;

    const headingMatch = /^(#{1,4})\s+(.+?)\s*#*\s*$/.exec(line);
    if (!headingMatch) continue;

    const level = headingMatch[1]!.length;
    const title = headingMatch[2]!.trim();

    while (stack.length > 0 && stack[stack.length - 1]!.level >= level) {
      const closed = stack.pop()!;
      closed.sym.endLine = Math.max(closed.sym.startLine, lineNum - 1);
    }

    const parent = stack[stack.length - 1]?.sym.name;
    const sym: FileSymbol = {
      kind: "heading",
      name: title,
      exported: true,
      startLine: lineNum,
      endLine: lines.length,
      signature: normalizeSignature(`${headingMatch[1]} ${title}`),
      ...(parent ? { parent } : {}),
    };
    symbols.push(sym);
    stack.push({ sym, level });
  }

  for (const open of stack) {
    open.sym.endLine = Math.max(open.sym.startLine, lines.length);
  }

  return {
    lang: "markdown",
    totalLines: lines.length,
    imports: [],
    reExports: [],
    symbols,
  };
}

export function extractFileOutline(
  relPath: string,
  content: string,
): FileOutline | undefined {
  const lang = detectOutlineLanguage(relPath);
  if (!lang) return undefined;
  const lines = splitLines(content);

  switch (lang) {
    case "ts":
    case "js":
      return extractTsJsOutline(lines, lang);
    case "python":
      return extractPythonOutline(lines);
    case "go":
      return extractGoOutline(lines);
    case "rust":
      return extractRustOutline(lines);
    case "c_family":
      return extractCFamilyOutline(lines);
    case "markdown":
      return extractMarkdownOutline(lines);
  }
}

function formatCappedList(label: string, items: readonly string[]): string {
  const shown = items.slice(0, MAX_DISPLAYED_IMPORTS);
  const overflow = items.length - shown.length;
  const suffix = overflow > 0 ? ` (+${overflow} more)` : "";
  return `${label} (${items.length}): ${shown.join(", ")}${suffix}`;
}

export function formatFileOutline(options: FormatFileOutlineOptions): string {
  const { relPath, content, outline, mode } = options;
  const out: string[] = [];

  if (mode === "auto") {
    out.push(
      `[OUTLINE ONLY — implementation bodies omitted | ${relPath} (${outline.totalLines} lines)]`,
    );
    out.push(
      `Read exact lines with read_file({ path: "${relPath}", startLine: N, endLine: M }) before editing or claiming behavior, or pass full: true.`,
    );
  } else {
    out.push(
      `[outline | ${relPath} (${outline.totalLines} lines, ${outline.lang})]`,
    );
  }

  if (outline.imports.length > 0) {
    out.push(formatCappedList("Imports", outline.imports));
  }
  if (outline.reExports.length > 0) {
    out.push(formatCappedList("Re-exports", outline.reExports));
  }

  if (outline.symbols.length === 0) {
    out.push("Symbols (0): none");
  } else {
    out.push(`Symbols (${outline.symbols.length}):`);
    for (const sym of outline.symbols) {
      const indent = sym.parent ? "    " : "  ";
      const range = `L${sym.startLine}-L${sym.endLine}`;
      const exportTag = sym.exported && sym.kind !== "heading" ? " [export]" : "";
      out.push(`${indent}${range}  ${sym.kind} ${sym.signature}${exportTag}`);
    }
  }

  const headCount =
    options.headLines !== undefined
      ? Math.max(0, Math.floor(options.headLines))
      : mode === "auto"
        ? DEFAULT_HEAD_LINES
        : 0;

  if (headCount > 0) {
    const lines = splitLines(content);
    const shown = Math.min(headCount, lines.length);
    if (shown > 0) {
      out.push("");
      out.push(`Head (lines 1-${shown}):`);
      for (let i = 0; i < shown; i += 1) {
        out.push(`${i + 1}: ${lines[i]!}`);
      }
    }
  }

  return out.join("\n");
}
