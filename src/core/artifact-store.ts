import { createHash } from "node:crypto";
import {
  chmodSync,
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { ARTIFACT_INDEX_FILENAME, ArtifactIndex } from "./artifact-index.js";
import type {
  ArtifactEntry,
  ArtifactKind,
  ArtifactStore,
  ArtifactView,
  RegisterArtifactOptions,
  SessionStore,
  WriteArtifactOptions,
} from "./types.js";

export const MAX_JSON_DEPTH = 200;
export const MAX_JSON_EXPANSION = 4;
export const MAX_JSON_PRETTY_CHARS = 32 * 1024 * 1024;

const ANSI_OSC_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const ANSI_CSI_RE = /\x1b\[[0-?]*[ -/]*[@-~]/g;
const ANSI_SINGLE_RE = /\x1b[@-Z\\-_]/g;

/**
 * Strips ANSI OSC/CSI/ESC sequences and normalizes carriage-return (\r)
 * progress overwrites while splitting strictly on \n.
 */
export function stripAnsiAndCr(raw: string): string {
  const noAnsi = raw
    .replace(ANSI_OSC_RE, "")
    .replace(ANSI_CSI_RE, "")
    .replace(ANSI_SINGLE_RE, "");

  if (!noAnsi.includes("\r")) {
    return noAnsi;
  }

  const lines = noAnsi.split("\n");
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (!line.includes("\r")) {
      continue;
    }
    const parts = line.split("\r");
    while (parts.length > 1 && parts[parts.length - 1] === "") {
      parts.pop();
    }
    lines[i] = parts[parts.length - 1] ?? "";
  }
  return lines.join("\n");
}

function isJsonWhitespace(code: number): boolean {
  return code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d;
}

function isHexDigit(code: number): boolean {
  return (
    (code >= 0x30 && code <= 0x39) ||
    (code >= 0x41 && code <= 0x46) ||
    (code >= 0x61 && code <= 0x66)
  );
}

function isDigit(code: number): boolean {
  return code >= 0x30 && code <= 0x39;
}

/**
 * Token-level JSON pretty-printer (RFC 8259) that never calls JSON.parse().
 * Preserves arbitrary-precision integers (e.g. 12345678901234567890), raw string
 * escapes, and duplicate object keys verbatim. Returns null on invalid JSON or
 * when nesting depth or formatted size exceeds the MAX_JSON_* limits.
 */
export function formatJsonTokenPretty(raw: string): string | null {
  const len = raw.length;
  let pos = 0;

  // Strip optional UTF-8 BOM only? No, RFC 8259 forbids BOM; keep strict.
  const skipWs = (): void => {
    while (pos < len && isJsonWhitespace(raw.charCodeAt(pos))) {
      pos += 1;
    }
  };

  const scanString = (): string | null => {
    if (pos >= len || raw.charCodeAt(pos) !== 0x22) {
      return null;
    }
    const start = pos;
    pos += 1;
    while (pos < len) {
      const ch = raw.charCodeAt(pos);
      if (ch === 0x22) {
        pos += 1;
        return raw.slice(start, pos);
      }
      if (ch < 0x20) {
        return null;
      }
      if (ch === 0x5c) {
        pos += 1;
        if (pos >= len) {
          return null;
        }
        const esc = raw.charCodeAt(pos);
        if (
          esc === 0x22 ||
          esc === 0x5c ||
          esc === 0x2f ||
          esc === 0x62 ||
          esc === 0x66 ||
          esc === 0x6e ||
          esc === 0x72 ||
          esc === 0x74
        ) {
          pos += 1;
        } else if (esc === 0x75) {
          pos += 1;
          for (let h = 0; h < 4; h += 1) {
            if (pos >= len || !isHexDigit(raw.charCodeAt(pos))) {
              return null;
            }
            pos += 1;
          }
        } else {
          return null;
        }
      } else {
        pos += 1;
      }
    }
    return null;
  };

  const scanNumber = (): string | null => {
    const start = pos;
    if (pos < len && raw.charCodeAt(pos) === 0x2d) {
      pos += 1;
    }
    if (pos >= len) {
      return null;
    }
    const first = raw.charCodeAt(pos);
    if (first === 0x30) {
      pos += 1;
      // Reject leading zeros like 01
      if (pos < len && isDigit(raw.charCodeAt(pos))) {
        return null;
      }
    } else if (first >= 0x31 && first <= 0x39) {
      pos += 1;
      while (pos < len && isDigit(raw.charCodeAt(pos))) {
        pos += 1;
      }
    } else {
      return null;
    }

    if (pos < len && raw.charCodeAt(pos) === 0x2e) {
      pos += 1;
      if (pos >= len || !isDigit(raw.charCodeAt(pos))) {
        return null;
      }
      while (pos < len && isDigit(raw.charCodeAt(pos))) {
        pos += 1;
      }
    }

    if (pos < len && (raw.charCodeAt(pos) === 0x65 || raw.charCodeAt(pos) === 0x45)) {
      pos += 1;
      if (pos < len && (raw.charCodeAt(pos) === 0x2b || raw.charCodeAt(pos) === 0x2d)) {
        pos += 1;
      }
      if (pos >= len || !isDigit(raw.charCodeAt(pos))) {
        return null;
      }
      while (pos < len && isDigit(raw.charCodeAt(pos))) {
        pos += 1;
      }
    }

    return raw.slice(start, pos);
  };

  type ContainerKind = "obj" | "arr";
  type Frame = {
    kind: ContainerKind;
    state: "start" | "after_value" | "after_key" | "after_colon" | "after_comma";
    hasItems: boolean;
  };

  const out: string[] = [];
  const stack: Frame[] = [];
  const maxChars = Math.min(len * MAX_JSON_EXPANSION, MAX_JSON_PRETTY_CHARS);
  let emittedChars = 0;

  const emit = (...parts: string[]): void => {
    for (const part of parts) {
      out.push(part);
      emittedChars += part.length;
    }
  };

  const indent = (depth: number): string => "  ".repeat(depth);

  // Iterative state machine to handle arbitrarily deep JSON without stack overflow.
  let expectRoot = true;

  while (true) {
    if (emittedChars > maxChars || stack.length > MAX_JSON_DEPTH) {
      return null;
    }
    skipWs();

    if (stack.length === 0) {
      if (!expectRoot) {
        return pos === len ? out.join("") : null;
      }
      expectRoot = false;
    } else {
      const top = stack[stack.length - 1]!;
      if (pos >= len) {
        return null;
      }
      const ch = raw.charCodeAt(pos);

      if (top.kind === "obj") {
        if (top.state === "start") {
          if (ch === 0x7d) {
            pos += 1;
            emit("}");
            stack.pop();
            if (stack.length > 0) {
              stack[stack.length - 1]!.state = "after_value";
            }
            continue;
          }
          const key = scanString();
          if (key === null) {
            return null;
          }
          emit("\n", indent(stack.length), key);
          top.hasItems = true;
          top.state = "after_key";
          continue;
        }
        if (top.state === "after_key") {
          if (ch !== 0x3a) {
            return null;
          }
          pos += 1;
          emit(": ");
          top.state = "after_colon";
          continue;
        }
        if (top.state === "after_value") {
          if (ch === 0x2c) {
            pos += 1;
            top.state = "after_comma";
            continue;
          }
          if (ch === 0x7d) {
            pos += 1;
            stack.pop();
            emit("\n", indent(stack.length), "}");
            if (stack.length > 0) {
              stack[stack.length - 1]!.state = "after_value";
            }
            continue;
          }
          return null;
        }
        if (top.state === "after_comma") {
          const key = scanString();
          if (key === null) {
            return null;
          }
          emit(",\n", indent(stack.length), key);
          top.state = "after_key";
          continue;
        }
        // top.state === "after_colon": fall through to parse value
      } else {
        // Array container
        if (top.state === "start") {
          if (ch === 0x5d) {
            pos += 1;
            emit("]");
            stack.pop();
            if (stack.length > 0) {
              stack[stack.length - 1]!.state = "after_value";
            }
            continue;
          }
          emit("\n", indent(stack.length));
          top.hasItems = true;
          // fall through to parse value
        } else if (top.state === "after_value") {
          if (ch === 0x2c) {
            pos += 1;
            top.state = "after_comma";
            continue;
          }
          if (ch === 0x5d) {
            pos += 1;
            stack.pop();
            emit("\n", indent(stack.length), "]");
            if (stack.length > 0) {
              stack[stack.length - 1]!.state = "after_value";
            }
            continue;
          }
          return null;
        } else if (top.state === "after_comma") {
          emit(",\n", indent(stack.length));
          // fall through to parse value
        }
      }
    }

    // Parse a JSON value at pos
    if (pos >= len) {
      return null;
    }
    const ch = raw.charCodeAt(pos);
    if (ch === 0x7b) {
      pos += 1;
      emit("{");
      stack.push({ kind: "obj", state: "start", hasItems: false });
      continue;
    }
    if (ch === 0x5b) {
      pos += 1;
      emit("[");
      stack.push({ kind: "arr", state: "start", hasItems: false });
      continue;
    }

    let token: string | null = null;
    if (ch === 0x22) {
      token = scanString();
    } else if (ch === 0x2d || isDigit(ch)) {
      token = scanNumber();
    } else if (raw.startsWith("true", pos)) {
      token = "true";
      pos += 4;
    } else if (raw.startsWith("false", pos)) {
      token = "false";
      pos += 5;
    } else if (raw.startsWith("null", pos)) {
      token = "null";
      pos += 4;
    } else {
      return null;
    }

    if (token === null) {
      return null;
    }
    emit(token);
    if (stack.length > 0) {
      stack[stack.length - 1]!.state = "after_value";
    }
  }
}

export function renderArtifactView(raw: string, view: ArtifactView): string {
  const cleaned = stripAnsiAndCr(raw);
  if (view === "json_pretty") {
    const pretty = formatJsonTokenPretty(cleaned);
    if (pretty !== null) {
      return pretty;
    }
  }
  return cleaned;
}

export function countLines(text: string): number {
  if (text.length === 0) {
    return 0;
  }
  let count = 1;
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 0x0a) {
      count += 1;
    }
  }
  return count;
}

export interface IndexedView {
  readonly text: string;
  readonly lineStarts: Uint32Array;
}

export function indexView(text: string): IndexedView {
  const lineStarts = new Uint32Array(countLines(text));
  let newline = -1;
  for (let line = 1; line < lineStarts.length; line += 1) {
    newline = text.indexOf("\n", newline + 1);
    lineStarts[line] = newline + 1;
  }
  return { text, lineStarts };
}

export interface ViewFingerprint {
  size: number;
  mtimeMs: number;
  sha256: string;
}

export const VIEW_CACHE_MAX_BYTES = 64 * 1024 * 1024;

export class ArtifactViewCache {
  private readonly maxBytes: number;
  private readonly slots = new Map<
    string,
    { fingerprint: ViewFingerprint; view: IndexedView; cost: number }
  >();
  private usedBytes = 0;

  constructor(maxBytes: number = VIEW_CACHE_MAX_BYTES) {
    this.maxBytes = maxBytes;
  }

  get bytes(): number {
    return this.usedBytes;
  }

  get(ref: string, fingerprint: ViewFingerprint): IndexedView | undefined {
    const slot = this.slots.get(ref);
    if (slot === undefined) {
      return undefined;
    }
    const cached = slot.fingerprint;
    if (
      cached.size !== fingerprint.size ||
      cached.mtimeMs !== fingerprint.mtimeMs ||
      cached.sha256 !== fingerprint.sha256
    ) {
      this.delete(ref);
      return undefined;
    }
    this.slots.delete(ref);
    this.slots.set(ref, slot);
    return slot.view;
  }

  set(ref: string, fingerprint: ViewFingerprint, view: IndexedView): void {
    this.delete(ref);
    const cost = view.text.length * 2 + view.lineStarts.byteLength;
    if (cost > this.maxBytes) {
      return;
    }
    this.slots.set(ref, { fingerprint, view, cost });
    this.usedBytes += cost;
    for (const oldest of this.slots.keys()) {
      if (this.usedBytes <= this.maxBytes) {
        break;
      }
      this.delete(oldest);
    }
  }

  delete(ref: string): void {
    const slot = this.slots.get(ref);
    if (slot !== undefined) {
      this.slots.delete(ref);
      this.usedBytes -= slot.cost;
    }
  }
}

export function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function defaultPrefixForKind(kind: ArtifactKind): "out" | "br" | "cap" | "ep" {
  switch (kind) {
    case "output":
    case "patch":
      return "out";
    case "capsule":
      return "cap";
    case "branch":
      return "br";
    case "epoch":
      return "ep";
  }
}

function subdirForPrefix(prefix: "out" | "br" | "cap" | "ep"): "outputs" | "branches" {
  return prefix === "br" || prefix === "ep" ? "branches" : "outputs";
}

function isInvalidRefSyntax(ref: string): boolean {
  return (
    ref.length === 0 ||
    ref.includes("..") ||
    ref.includes("/") ||
    ref.includes("\\") ||
    ref.includes("\0") ||
    !/^[a-z]+_[0-9]+$/.test(ref)
  );
}

function atomicWritePrivateFile(targetPath: string, bytes: Uint8Array): void {
  const parent = dirname(targetPath);
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  const partialPath = `${targetPath}.partial`;
  let fd: number | undefined;
  try {
    fd = openSync(partialPath, "w", 0o600);
    let offset = 0;
    while (offset < bytes.byteLength) {
      offset += writeSync(fd, bytes, offset, bytes.byteLength - offset);
    }
    closeSync(fd);
    fd = undefined;
    chmodSync(partialPath, 0o600);
    renameSync(partialPath, targetPath);
  } catch (err) {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // ignore close errors during cleanup
      }
    }
    try {
      unlinkSync(partialPath);
    } catch {
      // ignore cleanup errors if partial file was not created
    }
    throw err;
  }
}

export class FileArtifactStore implements ArtifactStore {
  private readonly store: SessionStore;
  private readonly viewCache: ArtifactViewCache;
  private readonly entries = new Map<string, ArtifactEntry>();
  private index: ArtifactIndex | undefined;
  private readonly counters = new Map<"out" | "br" | "cap" | "ep", number>([
    ["out", 0],
    ["br", 0],
    ["cap", 0],
    ["ep", 0],
  ]);

  constructor(store: SessionStore, viewCache: ArtifactViewCache = new ArtifactViewCache()) {
    this.store = store;
    this.viewCache = viewCache;
    this.ensureDirectories();
    this.loadFromLedger();
  }

  get sessionDir(): string {
    return this.store.sessionDir;
  }

  getIndex(): ArtifactIndex {
    if (this.index === undefined) {
      this.index = new ArtifactIndex({
        dbPath: resolve(this.store.sessionDir, ARTIFACT_INDEX_FILENAME),
      });
    }
    return this.index;
  }

  closeIndex(): void {
    if (this.index !== undefined) {
      this.index.close();
      this.index = undefined;
    }
  }

  private ensureDirectories(): void {
    mkdirSync(this.store.sessionDir, { recursive: true, mode: 0o700 });
    mkdirSync(resolve(this.store.sessionDir, "outputs"), { recursive: true, mode: 0o700 });
    mkdirSync(resolve(this.store.sessionDir, "branches"), { recursive: true, mode: 0o700 });
  }

  private loadFromLedger(): void {
    for (const rec of this.store.getRecords()) {
      if (rec.kind !== "artifact_register") {
        continue;
      }
      const entry: ArtifactEntry = {
        ref: rec.ref,
        kind: rec.artifactKind,
        view: rec.view,
        relPath: rec.relPath,
        sha256: rec.sha256,
        bytes: rec.bytes,
        lines: rec.lines,
        tool: rec.tool,
        command: rec.command,
        exitCode: rec.exitCode,
        previewSent: rec.previewSent,
      };
      this.entries.set(entry.ref, entry);
      this.advanceCounterForRef(entry.ref);
    }
  }

  private advanceCounterForRef(ref: string): void {
    const match = /^(out|br|cap|ep)_([0-9]+)$/.exec(ref);
    if (match === null) {
      return;
    }
    const prefix = match[1] as "out" | "br" | "cap" | "ep";
    const num = Number.parseInt(match[2]!, 10);
    const prev = this.counters.get(prefix) ?? 0;
    if (num > prev) {
      this.counters.set(prefix, num);
    }
  }

  private nextRef(prefix: "out" | "br" | "cap" | "ep"): string {
    const next = (this.counters.get(prefix) ?? 0) + 1;
    this.counters.set(prefix, next);
    return `${prefix}_${next}`;
  }

  async writeArtifact(options: WriteArtifactOptions): Promise<ArtifactEntry> {
    const prefix = options.refPrefix ?? defaultPrefixForKind(options.kind);
    const subdir = subdirForPrefix(prefix);
    const ref = this.nextRef(prefix);
    const relPath = `${subdir}/${ref}.txt`;
    const absPath = resolve(this.store.sessionDir, relPath);

    const bytes =
      typeof options.content === "string"
        ? Buffer.from(options.content, "utf8")
        : Buffer.from(options.content);

    const sha256 = sha256Hex(bytes);
    const lines =
      options.lines ??
      countLines(options.viewText ?? renderArtifactView(bytes.toString("utf8"), options.view));

    // Atomic write-before-reference: partial -> rename BEFORE ledger append.
    atomicWritePrivateFile(absPath, bytes);

    return this.registerExisting({
      ref,
      kind: options.kind,
      view: options.view,
      relPath,
      sha256,
      bytes: bytes.byteLength,
      lines,
      tool: options.tool,
      command: options.command,
      exitCode: options.exitCode,
      previewSent: options.previewSent,
    });
  }

  async registerExisting(options: RegisterArtifactOptions): Promise<ArtifactEntry> {
    if (isInvalidRefSyntax(options.ref)) {
      throw new Error(`Invalid artifact ref: "${options.ref}"`);
    }
    this.assertSafeRelPath(options.relPath);
    this.advanceCounterForRef(options.ref);

    const rec = this.store.append({
      kind: "artifact_register",
      ref: options.ref,
      artifactKind: options.kind,
      view: options.view,
      relPath: options.relPath,
      sha256: options.sha256,
      bytes: options.bytes,
      lines: options.lines,
      tool: options.tool,
      command: options.command,
      exitCode: options.exitCode,
      previewSent: options.previewSent,
    });

    const entry: ArtifactEntry = {
      ref: rec.ref,
      kind: rec.artifactKind,
      view: rec.view,
      relPath: rec.relPath,
      sha256: rec.sha256,
      bytes: rec.bytes,
      lines: rec.lines,
      tool: rec.tool,
      command: rec.command,
      exitCode: rec.exitCode,
      previewSent: rec.previewSent,
    };
    this.entries.set(entry.ref, entry);
    return entry;
  }

  get(ref: string): ArtifactEntry | undefined {
    if (isInvalidRefSyntax(ref)) {
      return undefined;
    }
    return this.entries.get(ref);
  }

  list(kind?: ArtifactKind): ArtifactEntry[] {
    const all = Array.from(this.entries.values());
    if (kind === undefined) {
      return all;
    }
    return all.filter((entry) => entry.kind === kind);
  }

  private assertSafeRelPath(relPath: string): string {
    if (
      relPath.length === 0 ||
      isAbsolute(relPath) ||
      relPath.includes("\0") ||
      relPath.includes("..")
    ) {
      throw new Error(`Unsafe artifact path rejected: "${relPath}"`);
    }
    const base = resolve(this.store.sessionDir);
    const full = resolve(base, relPath);
    const rel = relative(base, full);
    if (rel.startsWith("..") || isAbsolute(rel)) {
      throw new Error(`Artifact path escapes sessionDir: "${relPath}"`);
    }
    const firstSegment = rel.split(sep)[0];
    if (firstSegment !== "outputs" && firstSegment !== "branches") {
      throw new Error(`Artifact path must reside in outputs/ or branches/: "${relPath}"`);
    }
    return full;
  }

  resolveSafePath(ref: string): string {
    if (isInvalidRefSyntax(ref)) {
      throw new Error(`Invalid or unsafe artifact ref: "${ref}"`);
    }
    const entry = this.entries.get(ref);
    if (entry === undefined) {
      throw new Error(`Unknown artifact ref: "${ref}"`);
    }
    return this.assertSafeRelPath(entry.relPath);
  }

  async readViewText(ref: string): Promise<string> {
    return (await this.readIndexedView(ref)).text;
  }

  async readIndexedView(ref: string): Promise<IndexedView> {
    const entry = this.get(ref);
    if (entry === undefined) {
      throw new Error(`Unknown artifact ref: "${ref}"`);
    }
    const absPath = this.resolveSafePath(ref);
    const { mtimeMs } = statSync(absPath);
    const bytes = readFileSync(absPath);
    const actualSha = sha256Hex(bytes);
    if (actualSha !== entry.sha256) {
      this.viewCache.delete(ref);
      throw new Error(
        `Artifact integrity mismatch (possible tampering) for "${ref}": expected sha256 ${entry.sha256}, got ${actualSha}`,
      );
    }
    const fingerprint = { size: bytes.byteLength, mtimeMs, sha256: actualSha };
    const cached = this.viewCache.get(ref, fingerprint);
    if (cached !== undefined) {
      return cached;
    }
    const view = indexView(renderArtifactView(bytes.toString("utf8"), entry.view));
    this.viewCache.set(ref, fingerprint, view);
    return view;
  }
}
