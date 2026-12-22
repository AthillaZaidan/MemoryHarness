import { inflateSync, constants } from "node:zlib";

const MAX_INFLATED_BYTES = 64 * 1024 * 1024;
const MAX_FORM_DEPTH = 5;
const WORD_GAP = 0.18;
const KERN_GAP = -180;

class PdfName {
  readonly value: string;

  constructor(value: string) {
    this.value = value;
  }
}

class PdfRef {
  readonly number: number;

  constructor(number: number) {
    this.number = number;
  }
}

class PdfOperator {
  readonly name: string;

  constructor(name: string) {
    this.name = name;
  }
}

type PdfDict = Map<string, unknown>;

interface PdfStream {
  dict: PdfDict;
  raw: Buffer;
}

export class PdfError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PdfError";
  }
}

const isSpace = (code: number): boolean =>
  code === 32 || code === 10 || code === 13 || code === 9 || code === 12 || code === 0;
const isDelimiter = (code: number): boolean => "()<>[]{}/%".includes(String.fromCharCode(code));
const END = Symbol("end");

class PdfLexer {
  position: number;
  private readonly bytes: Buffer;

  constructor(bytes: Buffer, position = 0) {
    this.bytes = bytes;
    this.position = position;
  }

  read(): unknown {
    this.skipSpace();
    const { bytes } = this;
    if (this.position >= bytes.length) return END;
    const char = String.fromCharCode(bytes[this.position]!);
    if (char === "/") return this.readName();
    if (char === "(") return this.readLiteral();
    if (char === "[") {
      this.position += 1;
      return this.readUntil("]");
    }
    if (char === "<") {
      if (bytes[this.position + 1] !== 0x3c) return this.readHex();
      this.position += 2;
      return this.toDict(this.readUntil(">>"));
    }
    if (char === "]" || char === "}" || char === "{" || char === ")") {
      this.position += 1;
      return new PdfOperator(char);
    }
    if (char === ">") {
      this.position += bytes[this.position + 1] === 0x3e ? 2 : 1;
      return new PdfOperator(">>");
    }
    return this.readWord();
  }

  private skipSpace(): void {
    const { bytes } = this;
    while (this.position < bytes.length) {
      const code = bytes[this.position]!;
      if (code === 0x25) {
        while (this.position < bytes.length && !/[\r\n]/.test(String.fromCharCode(bytes[this.position]!))) {
          this.position += 1;
        }
      } else if (isSpace(code)) this.position += 1;
      else return;
    }
  }

  private readUntil(terminator: string): unknown[] {
    const items: unknown[] = [];
    for (;;) {
      const item = this.read();
      if (item === END) return items;
      if (item instanceof PdfOperator) {
        if (item.name === terminator) return items;
        if (item.name === "R" && items.length >= 2) {
          items.pop();
          items.push(new PdfRef(Number(items.pop())));
          continue;
        }
        if (item.name === "endobj" || item.name === "endstream") return items;
      }
      items.push(item);
    }
  }

  private toDict(items: readonly unknown[]): PdfDict {
    const dict: PdfDict = new Map();
    for (let index = 0; index + 1 < items.length; index += 2) {
      const key = items[index];
      if (key instanceof PdfName) dict.set(key.value, items[index + 1]);
    }
    return dict;
  }

  private readName(): PdfName {
    const start = (this.position += 1);
    this.skipRegular();
    const text = this.bytes.toString("latin1", start, this.position);
    return new PdfName(
      text.replace(/#([0-9a-fA-F]{2})/g, (_match, hex: string) =>
        String.fromCharCode(Number.parseInt(hex, 16)),
      ),
    );
  }

  private readWord(): unknown {
    const start = this.position;
    this.skipRegular();
    if (this.position === start) this.position += 1;
    const word = this.bytes.toString("latin1", start, this.position);
    if (/^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(word)) return Number(word);
    if (word === "true" || word === "false") return word === "true";
    return word === "null" ? null : new PdfOperator(word);
  }

  private skipRegular(): void {
    const { bytes } = this;
    while (this.position < bytes.length) {
      const code = bytes[this.position]!;
      if (isSpace(code) || isDelimiter(code)) return;
      this.position += 1;
    }
  }

  private readHex(): Buffer {
    const end = this.bytes.indexOf(0x3e, this.position);
    const stop = end === -1 ? this.bytes.length : end;
    const digits = this.bytes.toString("latin1", this.position + 1, stop).replace(/[^0-9a-f]/gi, "");
    this.position = stop + 1;
    return Buffer.from(digits.length % 2 === 0 ? digits : `${digits}0`, "hex");
  }

  private readLiteral(): Buffer {
    const out: number[] = [];
    const escapes: Readonly<Record<string, number>> = { n: 10, r: 13, t: 9, b: 8, f: 12 };
    let depth = 0;
    const { bytes } = this;
    while (this.position < bytes.length) {
      const code = bytes[this.position]!;
      this.position += 1;
      const char = String.fromCharCode(code);
      if (char === "\\") {
        const next = String.fromCharCode(bytes[this.position] ?? 0);
        const octal = /^[0-7]{1,3}/.exec(
          bytes.toString("latin1", this.position, this.position + 3),
        )?.[0];
        if (octal) {
          out.push(Number.parseInt(octal, 8) & 0xff);
          this.position += octal.length;
          continue;
        }
        this.position += 1;
        if (next === "\r" && bytes[this.position] === 10) this.position += 1;
        else if (next !== "\n" && next !== "\r") out.push(escapes[next] ?? next.charCodeAt(0));
        continue;
      }
      if (char === "(") {
        depth += 1;
        if (depth === 1) continue;
      } else if (char === ")") {
        depth -= 1;
        if (depth === 0) break;
      }
      out.push(code);
    }
    return Buffer.from(out);
  }
}

function inflate(data: Buffer): Buffer {
  return inflateSync(data, {
    finishFlush: constants.Z_SYNC_FLUSH,
    maxOutputLength: MAX_INFLATED_BYTES,
  });
}

function undoPredictor(data: Buffer, parameters: PdfDict): Buffer {
  const predictor = Number(parameters.get("Predictor") ?? 1);
  if (predictor < 10) return data;
  const colors = Number(parameters.get("Colors") ?? 1);
  const bits = Number(parameters.get("BitsPerComponent") ?? 8);
  const width = Math.ceil((Number(parameters.get("Columns") ?? 1) * colors * bits) / 8);
  const pixel = Math.max(1, Math.ceil((colors * bits) / 8));
  const rows = Math.floor(data.length / (width + 1));
  const out = Buffer.alloc(rows * width);
  for (let row = 0; row < rows; row += 1) {
    const filter = data[row * (width + 1)]!;
    for (let column = 0; column < width; column += 1) {
      const index = row * width + column;
      const left = column >= pixel ? out[index - pixel]! : 0;
      const up = row > 0 ? out[index - width]! : 0;
      const corner = row > 0 && column >= pixel ? out[index - width - pixel]! : 0;
      const estimate = left + up - corner;
      const nearest = [left, up, corner].reduce((best, value) =>
        Math.abs(estimate - value) < Math.abs(estimate - best) ? value : best,
      );
      const base = [0, left, up, (left + up) >> 1, nearest][filter] ?? 0;
      out[index] = data[row * (width + 1) + 1 + column]! + base;
    }
  }
  return out;
}

function decodeAscii85(data: Buffer): Buffer {
  const text = data.toString("latin1").replace(/\s/g, "").replace(/^<~/, "").replace(/~>[^]*$/, "");
  const out: number[] = [];
  let group: number[] = [];
  const flush = (count: number): void => {
    const value = group.reduce((total, digit) => total * 85 + digit, 0);
    for (let index = 0; index < count; index += 1) {
      out.push(Math.floor(value / 256 ** (3 - index)) & 0xff);
    }
    group = [];
  };
  for (const char of text) {
    if (char === "z" && group.length === 0) out.push(0, 0, 0, 0);
    else {
      group.push(char.charCodeAt(0) - 33);
      if (group.length === 5) flush(4);
    }
  }
  if (group.length > 1) {
    const count = group.length - 1;
    while (group.length < 5) group.push(84);
    flush(count);
  }
  return Buffer.from(out);
}

const GLYPHS: Readonly<Record<string, string>> = {
  space: " ",
  hyphen: "-",
  period: ".",
  comma: ",",
  colon: ":",
  semicolon: ";",
  parenleft: "(",
  parenright: ")",
  bracketleft: "[",
  bracketright: "]",
  slash: "/",
  quotesingle: "'",
  quotedbl: '"',
  quoteleft: "‘",
  quoteright: "’",
  quotedblleft: "“",
  quotedblright: "”",
  endash: "–",
  emdash: "—",
  bullet: "•",
  ellipsis: "…",
  fi: "fi",
  fl: "fl",
  ff: "ff",
  ffi: "ffi",
  ffl: "ffl",
  zero: "0",
  one: "1",
  two: "2",
  three: "3",
  four: "4",
  five: "5",
  six: "6",
  seven: "7",
  eight: "8",
  nine: "9",
  plus: "+",
  minus: "−",
  equal: "=",
  percent: "%",
  ampersand: "&",
  at: "@",
  numbersign: "#",
  underscore: "_",
  asterisk: "*",
  exclam: "!",
  question: "?",
  dollar: "$",
  bar: "|",
  less: "<",
  greater: ">",
  braceleft: "{",
  braceright: "}",
  backslash: "\\",
  degree: "°",
  copyright: "©",
  registered: "®",
  trademark: "™",
};
const windows1252 = new TextDecoder("windows-1252");

function glyphToText(name: string): string {
  const known = GLYPHS[name];
  if (known !== undefined) return known;
  if (name.length === 1) return name;
  const hex = /^(?:uni|u)([0-9A-Fa-f]{4,6})/.exec(name)?.[1];
  return hex ? String.fromCodePoint(Number.parseInt(hex, 16)) : "";
}

function utf16(bytes: Buffer): string {
  return Buffer.from(bytes).swap16().toString("utf16le");
}

class CharacterMap {
  private readonly codes = new Map<string, string>();
  private readonly lengths = new Set<number>();

  constructor(source: Buffer) {
    const lexer = new PdfLexer(source);
    let operands: unknown[] = [];
    for (let token = lexer.read(); token !== END; token = lexer.read()) {
      if (!(token instanceof PdfOperator)) {
        operands.push(token);
        continue;
      }
      if (token.name === "endbfchar") this.addPairs(operands);
      if (token.name === "endbfrange") this.addRanges(operands);
      operands = [];
    }
  }

  get isEmpty(): boolean {
    return this.codes.size === 0;
  }

  decode(bytes: Buffer, defaultLength: number): string {
    const lengths = [...this.lengths].sort((left, right) => left - right);
    let text = "";
    let index = 0;
    while (index < bytes.length) {
      const length = lengths.find((size) =>
        this.codes.has(bytes.toString("hex", index, index + size)),
      );
      if (length !== undefined) {
        text += this.codes.get(bytes.toString("hex", index, index + length))!;
        index += length;
      } else index += defaultLength;
    }
    return text;
  }

  private add(code: string, value: string): void {
    this.codes.set(code, value);
    this.lengths.add(code.length / 2);
  }

  private addPairs(operands: readonly unknown[]): void {
    for (let index = 0; index + 1 < operands.length; index += 2) {
      const [code, value] = [operands[index], operands[index + 1]];
      if (Buffer.isBuffer(code) && Buffer.isBuffer(value) && value.length % 2 === 0) {
        this.add(code.toString("hex"), utf16(value));
      }
    }
  }

  private addRanges(operands: readonly unknown[]): void {
    for (let index = 0; index + 2 < operands.length; index += 3) {
      const [low, high, target] = operands.slice(index, index + 3);
      if (!Buffer.isBuffer(low) || !Buffer.isBuffer(high)) continue;
      const first = Number.parseInt(low.toString("hex"), 16);
      const last = Math.min(Number.parseInt(high.toString("hex"), 16), first + 0xffff);
      for (let code = first; code <= last; code += 1) {
        const hex = code.toString(16).padStart(low.length * 2, "0");
        if (Array.isArray(target)) {
          const value: unknown = target[code - first];
          if (Buffer.isBuffer(value) && value.length % 2 === 0) this.add(hex, utf16(value));
        } else if (Buffer.isBuffer(target) && target.length >= 2 && target.length % 2 === 0) {
          const value = Buffer.from(target);
          const tail = value.readUInt16BE(value.length - 2) + code - first;
          value.writeUInt16BE(tail & 0xffff, value.length - 2);
          this.add(hex, utf16(value));
        }
      }
    }
  }
}

interface PdfFont {
  decode(bytes: Buffer): string;
  width(bytes: Buffer): number;
}

class PdfDocument {
  private readonly bytes: Buffer;
  private readonly objects = new Map<number, unknown>();
  private readonly streams = new Map<number, PdfStream>();
  private readonly fonts = new Map<unknown, PdfFont>();
  private root: PdfDict | undefined;

  constructor(bytes: Buffer) {
    this.bytes = bytes;
    this.scanObjects();
    if (this.isEncrypted()) throw new PdfError("the PDF is encrypted");
    this.expandObjectStreams();
    this.root = this.findRoot();
  }

  listPages(): PdfDict[] {
    const pages: PdfDict[] = [];
    const seen = new Set<unknown>();
    const visit = (value: unknown, inherited: PdfDict): void => {
      const node = this.dict(value);
      if (!node || seen.has(node)) return;
      seen.add(node);
      const merged: PdfDict = new Map([...inherited, ...node]);
      const kids = this.resolve(node.get("Kids"));
      if (Array.isArray(kids)) {
        const resources = merged.get("Resources");
        const passed: PdfDict = new Map(resources === undefined ? [] : [["Resources", resources]]);
        for (const kid of kids) visit(kid, passed);
      } else pages.push(merged);
    };
    visit(this.root?.get("Pages"), new Map());
    if (pages.length > 0) return pages;
    return [...this.objects.values()].filter(
      (value): value is PdfDict => value instanceof Map && this.name(value.get("Type")) === "Page",
    );
  }

  extractPage(page: PdfDict): string {
    const contents = this.resolve(page.get("Contents"));
    const parts = Array.isArray(contents) ? contents : [page.get("Contents")];
    const data = parts.flatMap((part) => {
      const stream = this.stream(part);
      return stream ? [this.decode(stream), Buffer.from("\n")] : [];
    });
    const layout = new PageLayout();
    this.runContent(Buffer.concat(data), this.dict(page.get("Resources")), layout, 0);
    return layout.toString();
  }

  private scanObjects(): void {
    const text = this.bytes.toString("latin1");
    const header = /(\d+)\s+\d+\s+obj\b/g;
    for (let match = header.exec(text); match; match = header.exec(text)) {
      const number = Number(match[1]);
      const lexer = new PdfLexer(this.bytes, header.lastIndex);
      const value = lexer.read();
      const keyword = /^\s*stream(?:\r\n|\n|\r)/.exec(
        text.slice(lexer.position, lexer.position + 64),
      );
      if (value instanceof Map && keyword) {
        const start = lexer.position + keyword[0].length;
        const declared = value.get("Length");
        let end = typeof declared === "number" ? start + declared : -1;
        if (end === -1 || !/^\s*endstream/.test(text.slice(end, end + 32))) {
          end = text.indexOf("endstream", start);
          if (end === -1) end = this.bytes.length;
        }
        this.streams.set(number, { dict: value, raw: this.bytes.subarray(start, end) });
        header.lastIndex = end;
      } else header.lastIndex = Math.max(header.lastIndex, lexer.position);
      this.objects.set(number, value);
    }
  }

  private isEncrypted(): boolean {
    const isMarked = [...this.streams.values()].some(({ dict }) => dict.has("Encrypt"));
    return isMarked || /trailer[^]{0,2000}?\/Encrypt\b/.test(this.bytes.toString("latin1"));
  }

  private expandObjectStreams(): void {
    for (const stream of this.streams.values()) {
      if (this.name(stream.dict.get("Type")) !== "ObjStm") continue;
      const data = this.decode(stream);
      const first = Number(this.resolve(stream.dict.get("First")) ?? 0);
      const index = new PdfLexer(data);
      for (let count = Number(this.resolve(stream.dict.get("N")) ?? 0); count > 0; count -= 1) {
        const number = index.read();
        const offset = index.read();
        if (typeof number !== "number" || typeof offset !== "number") break;
        if (!this.objects.has(number)) {
          this.objects.set(number, new PdfLexer(data, first + offset).read());
        }
      }
    }
  }

  private findRoot(): PdfDict | undefined {
    const catalogs = [...this.objects.values()].filter(
      (value): value is PdfDict => value instanceof Map && this.name(value.get("Type")) === "Catalog",
    );
    return catalogs.at(-1);
  }

  private resolve(value: unknown): unknown {
    let current = value;
    for (let depth = 0; current instanceof PdfRef && depth < 32; depth += 1) {
      current = this.objects.get(current.number);
    }
    return current;
  }

  private dict(value: unknown): PdfDict | undefined {
    const resolved = this.resolve(value);
    return resolved instanceof Map ? (resolved as PdfDict) : undefined;
  }

  private stream(value: unknown): PdfStream | undefined {
    return value instanceof PdfRef ? this.streams.get(value.number) : undefined;
  }

  private name(value: unknown): string | undefined {
    const resolved = this.resolve(value);
    return resolved instanceof PdfName ? resolved.value : undefined;
  }

  private decode({ dict, raw }: PdfStream): Buffer {
    const list = (value: unknown): unknown[] => {
      const resolved = this.resolve(value);
      return Array.isArray(resolved) ? resolved : resolved === undefined ? [] : [resolved];
    };
    const parameters = list(dict.get("DecodeParms"));
    let data = raw;
    for (const [index, filter] of list(dict.get("Filter")).entries()) {
      switch (this.name(filter)) {
        case "FlateDecode":
        case "Fl":
          data = undoPredictor(inflate(data), this.dict(parameters[index]) ?? new Map());
          break;
        case "ASCII85Decode":
        case "A85":
          data = decodeAscii85(data);
          break;
        case "ASCIIHexDecode":
        case "AHx":
          data = Buffer.from(data.toString("latin1").replace(/[^0-9a-f]/gi, ""), "hex");
          break;
        default:
          return Buffer.alloc(0);
      }
    }
    return data;
  }

  private font(value: unknown): PdfFont {
    const cached = this.fonts.get(value instanceof PdfRef ? value.number : value);
    if (cached) return cached;
    const font = this.createFont(this.dict(value) ?? new Map());
    this.fonts.set(value instanceof PdfRef ? value.number : value, font);
    return font;
  }

  private createFont(dict: PdfDict): PdfFont {
    const isComposite = this.name(dict.get("Subtype")) === "Type0";
    const mapStream = this.stream(dict.get("ToUnicode"));
    const map = mapStream && new CharacterMap(this.decode(mapStream));
    const differences = this.readDifferences(dict);
    const widths = this.resolve(dict.get("Widths"));
    const firstChar = Number(this.resolve(dict.get("FirstChar")) ?? 0);
    const matrix = this.resolve(dict.get("FontMatrix"));
    const unit = Array.isArray(matrix) ? Math.abs(Number(matrix[0])) * 1_000 || 1 : 1;
    const cidWidth = isComposite ? this.readCidWidths(dict) : undefined;
    const decodeSimple = (bytes: Buffer): string => {
      let text = "";
      for (const code of bytes) text += differences.get(code) ?? windows1252.decode(Uint8Array.of(code));
      return text;
    };
    return {
      decode: (bytes) => {
        if (map && !map.isEmpty) {
          const text = map.decode(bytes, isComposite ? 2 : 1);
          if (text || isComposite) return text;
        }
        return isComposite ? "" : decodeSimple(bytes);
      },
      width: (bytes) => {
        let total = 0;
        if (cidWidth) {
          for (let index = 0; index + 1 < bytes.length; index += 2) {
            total += cidWidth(bytes.readUInt16BE(index));
          }
          return total;
        }
        for (const code of bytes) {
          const width = Array.isArray(widths) ? this.resolve(widths[code - firstChar]) : undefined;
          total += typeof width === "number" ? width * unit : 500;
        }
        return total;
      },
    };
  }

  private readCidWidths(font: PdfDict): (cid: number) => number {
    const descendants = this.resolve(font.get("DescendantFonts"));
    const descendant = this.dict(Array.isArray(descendants) ? descendants[0] : undefined);
    const fallback = Number(this.resolve(descendant?.get("DW")) ?? 1_000);
    const listed = this.resolve(descendant?.get("W"));
    const items = Array.isArray(listed) ? listed.map((item) => this.resolve(item)) : [];
    const widths = new Map<number, number>();
    for (let index = 0; index < items.length; ) {
      const first = Number(items[index]);
      const next = items[index + 1];
      if (Array.isArray(next)) {
        for (const [offset, width] of next.entries()) widths.set(first + offset, Number(width));
        index += 2;
        continue;
      }
      const last = Math.min(Number(next), first + 0xffff);
      for (let cid = first; cid <= last; cid += 1) widths.set(cid, Number(items[index + 2]));
      index += 3;
    }
    return (cid) => widths.get(cid) ?? fallback;
  }

  private readDifferences(font: PdfDict): Map<number, string> {
    const glyphs = new Map<number, string>();
    const items = this.resolve(this.dict(font.get("Encoding"))?.get("Differences"));
    let code = 0;
    for (const item of Array.isArray(items) ? items : []) {
      const value = this.resolve(item);
      if (typeof value === "number") code = value;
      else if (value instanceof PdfName) {
        const text = glyphToText(value.value);
        if (text) glyphs.set(code, text);
        code += 1;
      }
    }
    return glyphs;
  }

  private runContent(
    data: Buffer,
    resources: PdfDict | undefined,
    layout: PageLayout,
    depth: number,
  ): void {
    const lexer = new PdfLexer(data);
    const fonts = this.dict(resources?.get("Font"));
    const forms = this.dict(resources?.get("XObject"));
    let operands: unknown[] = [];
    const number = (index: number): number => Number(operands.at(index) ?? 0) || 0;
    for (let token = lexer.read(); token !== END; token = lexer.read()) {
      if (!(token instanceof PdfOperator)) {
        operands.push(token);
        continue;
      }
      const last = operands.at(-1);
      switch (token.name) {
        case "BT":
          layout.beginText();
          break;
        case "Tf": {
          const fontName = operands.at(-2);
          const font = fontName instanceof PdfName ? fonts?.get(fontName.value) : undefined;
          layout.setFont(font === undefined ? undefined : this.font(font), number(-1));
          break;
        }
        case "Td":
          layout.move(number(-2), number(-1));
          break;
        case "TD":
          layout.leading = -number(-1);
          layout.move(number(-2), number(-1));
          break;
        case "TL":
          layout.leading = number(-1);
          break;
        case "Tc":
          layout.charSpacing = number(-1);
          break;
        case "Tw":
          layout.wordSpacing = number(-1);
          break;
        case "Tm":
          layout.setMatrix([number(-6), number(-5), number(-4), number(-3), number(-2), number(-1)]);
          break;
        case "T*":
          layout.nextLine();
          break;
        case "Tj":
          if (Buffer.isBuffer(last)) layout.show(last);
          break;
        case "'":
        case '"':
          layout.nextLine();
          if (Buffer.isBuffer(last)) layout.show(last);
          break;
        case "TJ":
          for (const item of Array.isArray(last) ? (last as unknown[]) : []) {
            if (Buffer.isBuffer(item)) layout.show(item);
            else if (typeof item === "number") layout.kern(item);
          }
          break;
        case "q":
          layout.save();
          break;
        case "Q":
          layout.restore();
          break;
        case "cm":
          layout.transform([number(-6), number(-5), number(-4), number(-3), number(-2), number(-1)]);
          break;
        case "BI": {
          const end = data.indexOf("EI", lexer.position);
          lexer.position = end === -1 ? data.length : end + 2;
          break;
        }
        case "Do": {
          const reference = last instanceof PdfName ? forms?.get(last.value) : undefined;
          const form = this.stream(reference);
          if (!form || depth >= MAX_FORM_DEPTH || this.name(form.dict.get("Subtype")) !== "Form") break;
          layout.save();
          const own = this.dict(form.dict.get("Resources")) ?? resources;
          this.runContent(this.decode(form), own, layout, depth + 1);
          layout.restore();
        }
      }
      operands = [];
    }
  }
}

type Matrix = [number, number, number, number, number, number];
const IDENTITY: Matrix = [1, 0, 0, 1, 0, 0];

function multiply(left: Matrix, right: Matrix): Matrix {
  return [
    left[0] * right[0] + left[1] * right[2],
    left[0] * right[1] + left[1] * right[3],
    left[2] * right[0] + left[3] * right[2],
    left[2] * right[1] + left[3] * right[3],
    left[4] * right[0] + left[5] * right[2] + right[4],
    left[4] * right[1] + left[5] * right[3] + right[5],
  ];
}

interface TextRun {
  x: number;
  y: number;
  end: number;
  size: number;
  text: string;
}

class PageLayout {
  leading = 0;
  charSpacing = 0;
  wordSpacing = 0;
  private readonly runs: TextRun[] = [];
  private readonly saved: Matrix[] = [];
  private page: Matrix = IDENTITY;
  private line: Matrix = IDENTITY;
  private cursor: Matrix = IDENTITY;
  private font: PdfFont | undefined;
  private size = 1;

  beginText(): void {
    this.setMatrix(IDENTITY);
  }

  setMatrix(matrix: Matrix): void {
    this.line = matrix;
    this.cursor = matrix;
  }

  setFont(font: PdfFont | undefined, size: number): void {
    this.font = font;
    this.size = size || 1;
  }

  move(x: number, y: number): void {
    this.setMatrix(multiply([1, 0, 0, 1, x, y], this.line));
  }

  nextLine(): void {
    this.move(0, -(this.leading || this.size));
  }

  save(): void {
    this.saved.push(this.page);
  }

  restore(): void {
    this.page = this.saved.pop() ?? this.page;
  }

  transform(matrix: Matrix): void {
    this.page = multiply(matrix, this.page);
  }

  kern(amount: number): void {
    const last = this.runs.at(-1);
    if (amount < KERN_GAP && last && !last.text.endsWith(" ")) last.text += " ";
    this.advance((-amount / 1_000) * this.size);
  }

  show(bytes: Buffer): void {
    const text = this.font?.decode(bytes) ?? windows1252.decode(bytes);
    const [, , , , x, y] = multiply(this.cursor, this.page);
    const width = ((this.font?.width(bytes) ?? bytes.length * 500) / 1_000) * this.size;
    const spaces = bytes.filter((code) => code === 0x20).length;
    this.advance(width + bytes.length * this.charSpacing + spaces * this.wordSpacing);
    const [, , , , end] = multiply(this.cursor, this.page);
    const scale = Math.abs(this.cursor[3] * this.page[3]) || 1;
    if (text) this.runs.push({ x, y, end, size: this.size * scale, text });
  }

  toString(): string {
    const rows: { y: number; size: number; runs: TextRun[] }[] = [];
    for (const run of this.runs) {
      const row = rows.findLast(({ y, size }) => Math.abs(y - run.y) < Math.max(size, run.size) * 0.4);
      if (row) row.runs.push(run);
      else rows.push({ y: run.y, size: run.size, runs: [run] });
    }
    rows.sort((above, below) => below.y - above.y);
    let previous: (typeof rows)[number] | undefined;
    const lines: string[] = [];
    for (const row of rows) {
      if (previous && previous.y - row.y > Math.max(previous.size, row.size) * 1.9) lines.push("");
      lines.push(this.joinRow(row.runs));
      previous = row;
    }
    return lines
      .map((line) => line.replace(/\s+$/, ""))
      .join("\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
  }

  private joinRow(runs: TextRun[]): string {
    const ordered = runs.toSorted((left, right) => left.x - right.x);
    let text = "";
    let end: number | undefined;
    for (const run of ordered) {
      const gap = end === undefined ? 0 : run.x - end;
      if (gap > run.size * 2) text += "  ";
      else if (gap > run.size * WORD_GAP && !text.endsWith(" ") && !run.text.startsWith(" ")) {
        text += " ";
      }
      text += run.text;
      end = run.end;
    }
    return text;
  }

  private advance(distance: number): void {
    this.cursor = multiply([1, 0, 0, 1, distance, 0], this.cursor);
  }
}

export interface PdfPageRange {
  first: number;
  last: number;
}

export interface PdfText {
  pageCount: number;
  pages: { number: number; text: string }[];
}

export function parsePageRange(text: string): PdfPageRange {
  const match = /^\s*(\d+)\s*(?:-\s*(\d+)\s*)?$/.exec(text);
  const first = Number(match?.[1]);
  const last = Number(match?.[2] ?? match?.[1]);
  if (!match || first < 1 || last < first) {
    throw new PdfError('pages must look like "3" or "1-5"');
  }
  return { first, last };
}

export function countPdfPages(bytes: Uint8Array): number {
  return new PdfDocument(Buffer.from(bytes)).listPages().length;
}

export function extractPdfText(bytes: Uint8Array, range?: PdfPageRange): PdfText {
  const document = new PdfDocument(Buffer.from(bytes));
  const all = document.listPages();
  const first = range?.first ?? 1;
  const selected = all.slice(first - 1, range?.last);
  return {
    pageCount: all.length,
    pages: selected.map((page, index) => ({
      number: first + index,
      text: document.extractPage(page),
    })),
  };
}
