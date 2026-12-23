import { style, type StyleName, type TermCaps } from "./caps.js";

interface Grammar {
  line?: readonly string[];
  blocks?: readonly (readonly [string, string])[];
  quotes?: string;
  keywords?: ReadonlySet<string>;
  ignoresCase?: boolean;
  hasKeys?: boolean;
  hasVariables?: boolean;
}

const words = (text: string): ReadonlySet<string> => new Set(text.split(" "));
const C_BLOCK = ["/*", "*/"] as const;

const SCRIPT: Grammar = {
  line: ["//"],
  blocks: [C_BLOCK, ["`", "`"]],
  quotes: `"'`,
  keywords: words(
    "abstract as async await break case catch class const continue declare default delete do else enum export extends false finally for from function get if implements import in instanceof interface keyof let namespace new null of private protected public readonly return satisfies set static super switch this throw true try type typeof undefined var void while yield",
  ),
};
const PYTHON: Grammar = {
  line: ["#"],
  blocks: [['"""', '"""'], ["'''", "'''"]],
  quotes: `"'`,
  keywords: words(
    "False None True and as assert async await break case class continue def del elif else except finally for from global if import in is lambda match nonlocal not or pass raise return self try while with yield",
  ),
};
const COMPILED: Grammar = {
  line: ["//"],
  blocks: [C_BLOCK],
  quotes: `"`,
  keywords: words(
    "abstract as async auto await bool boolean break byte case catch chan char class const continue crate default defer delete do double dyn else enum extends extern false final finally float fn for foreach func fun go goto guard if impl implements import in int interface internal let long loop map match mod move mut namespace new nil null nullptr override package private protected pub public range ref return select self short sizeof static string struct super switch template this throw throws trait true try type typedef union unsafe unsigned use using val var virtual void when where while",
  ),
};
const RUBY: Grammar = {
  line: ["#"],
  quotes: `"'`,
  keywords: words(
    "BEGIN END alias and begin break case class def do else elsif end ensure false for if in module next nil not or redo rescue retry return self super then true undef unless until when while yield",
  ),
};
const SHELL: Grammar = {
  line: ["#"],
  quotes: `"'`,
  hasVariables: true,
  keywords: words(
    "alias case cd do done elif else esac eval exec exit export fi for function if in local return select set source sudo then unset until while",
  ),
};
const SQL: Grammar = {
  line: ["--"],
  blocks: [C_BLOCK],
  quotes: `"'`,
  ignoresCase: true,
  keywords: words(
    "add all alter and as asc begin between by case check column commit constraint create cross default delete desc distinct drop else end exists foreign from full group having if in index inner insert into is join key left like limit not null offset on or order outer primary references returning right rollback select set table then union unique update using values view when where with",
  ),
};
const DATA: Grammar = {
  line: ["//"],
  blocks: [C_BLOCK],
  quotes: `"'`,
  hasKeys: true,
  keywords: words("true false null"),
};
const SETTINGS: Grammar = {
  line: ["#"],
  quotes: `"'`,
  hasKeys: true,
  keywords: words("true false null yes no on off"),
};
const STYLES: Grammar = { blocks: [C_BLOCK], quotes: `"'`, hasKeys: true };
const MARKUP: Grammar = { blocks: [["<!--", "-->"]], quotes: `"'` };

const LANGUAGES: Readonly<Record<string, Grammar>> = Object.fromEntries(
  (
    [
      ["js jsx mjs cjs ts tsx mts cts javascript typescript", SCRIPT],
      ["py python python3", PYTHON],
      ["c h cc cpp c++ hpp cs csharp c# java kt kotlin swift go golang rs rust scala dart php", COMPILED],
      ["rb ruby", RUBY],
      ["sh bash zsh fish shell console terminal dockerfile makefile make", SHELL],
      ["sql mysql postgres postgresql sqlite", SQL],
      ["json jsonc json5", DATA],
      ["yaml yml toml ini env conf", SETTINGS],
      ["css scss less", STYLES],
      ["html xml svg vue svelte", MARKUP],
    ] as const
  ).flatMap(([names, grammar]) => names.split(" ").map((name) => [name, grammar])),
);

const WORD = /[\p{L}_][\p{L}\p{N}_]*/uy;
const KEY = /[\p{L}_][\p{L}\p{N}_.-]*(?=\s*[:=])/uy;
const NUMBER = /(?:0x[\da-f_]+|\d[\d_]*(?:\.\d+)?(?:e[+-]?\d+)?)[a-z%]*/iy;
const VARIABLE = /\$(?:\{[^}]*\}|\w+|[@#?*!$-])/y;
const TAG = /<\/?[\w:-]+|\/?>/y;

const matchAt = (pattern: RegExp, line: string, index: number): string => {
  pattern.lastIndex = index;
  return pattern.exec(line)?.[0] ?? "";
};

function endOfString(line: string, start: number, quote: string): number {
  for (let index = start; index < line.length; index += 1) {
    if (line[index] === "\\") index += 1;
    else if (line.startsWith(quote, index)) return index + quote.length;
  }
  return -1;
}

function paintDiff(caps: TermCaps, line: string): string {
  if (line.startsWith("@@")) return style(caps, "frost", line);
  if (/^(?:\+\+\+|---|diff |index )/.test(line)) return style(caps, "muted", line);
  if (line.startsWith("+")) return style(caps, "success", line);
  if (line.startsWith("-")) return style(caps, "error", line);
  return line;
}

export type LinePainter = (line: string) => string;

export function createHighlighter(language: string, caps: TermCaps): LinePainter {
  const name = language.toLowerCase();
  if (name === "diff" || name === "patch") return (line) => paintDiff(caps, line);
  const grammar = Object.hasOwn(LANGUAGES, name) ? LANGUAGES[name] : undefined;
  if (!grammar) return (line) => line;
  const isMarkup = grammar === MARKUP;
  let open: { closer: string; look: StyleName } | undefined;

  return (line) => {
    let output = "";
    let plain = "";
    const put = (text: string, look?: StyleName): void => {
      if (!look) {
        plain += text;
        return;
      }
      output += plain + style(caps, look, text);
      plain = "";
    };
    let index = 0;
    while (index < line.length) {
      if (open) {
        const end = endOfString(line, index, open.closer);
        put(line.slice(index, end < 0 ? line.length : end), open.look);
        if (end < 0) break;
        open = undefined;
        index = end;
        continue;
      }
      const isWordStart = index === 0 || !/[\p{L}\p{N}_]/u.test(line[index - 1]!);
      const comment = grammar.line?.find((marker) => line.startsWith(marker, index));
      if (comment && (comment !== "#" || index === 0 || /\s/.test(line[index - 1]!))) {
        put(line.slice(index), "muted");
        break;
      }
      const block = grammar.blocks?.find(([opener]) => line.startsWith(opener, index));
      if (block) {
        const look = /^[/<]/.test(block[0]) ? "muted" : "success";
        put(block[0], look);
        open = { closer: block[1], look };
        index += block[0].length;
        continue;
      }
      const character = line[index]!;
      if (grammar.quotes?.includes(character)) {
        const end = endOfString(line, index + 1, character);
        if (end > 0) {
          const isKey = grammar.hasKeys === true && /^\s*:/.test(line.slice(end));
          put(line.slice(index, end), isKey ? "frost" : "success");
          index = end;
          continue;
        }
      }
      const special =
        (grammar.hasVariables && matchAt(VARIABLE, line, index)) || (isMarkup && matchAt(TAG, line, index));
      if (special) {
        put(special, "frost");
        index += special.length;
        continue;
      }
      const key = grammar.hasKeys && isWordStart ? matchAt(KEY, line, index) : "";
      const isLeading = /^[\s-]*$/.test(line.slice(0, index));
      if (key && isLeading) {
        put(key, "frost");
        index += key.length;
        continue;
      }
      const number = isWordStart ? matchAt(NUMBER, line, index) : "";
      if (number) {
        put(number, "warning");
        index += number.length;
        continue;
      }
      const word = isWordStart ? matchAt(WORD, line, index) : "";
      if (word) {
        const isKeyword = grammar.keywords?.has(grammar.ignoresCase ? word.toLowerCase() : word);
        const isCall = !grammar.hasVariables && !isMarkup && line[index + word.length] === "(";
        put(word, isKeyword ? "bough" : isCall ? "frost" : undefined);
        index += word.length;
        continue;
      }
      put(character);
      index += 1;
    }
    return output + plain;
  };
}
