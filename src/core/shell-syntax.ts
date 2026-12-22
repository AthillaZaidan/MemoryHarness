export interface ShellAnalysis {
  segments: string[];
  isOpaque: boolean;
  writesFiles: boolean;
}

const WRAPPERS: ReadonlySet<string> = new Set([
  "builtin",
  "command",
  "env",
  "exec",
  "nice",
  "nohup",
  "sudo",
  "time",
  "xargs",
]);
const ASSIGNMENT = /^[A-Za-z_]\w*\+?=/;
const SAFE_REDIRECT_TARGET = /^\s*(?:&\s*[\d-]|\/dev\/(?:null|stdout|stderr)(?=$|[\s;&|)]))/;
const GIT_OPTIONS_WITH_VALUE: ReadonlySet<string> = new Set([
  "-C",
  "-c",
  "--git-dir",
  "--work-tree",
  "--namespace",
]);

class ShellScanner {
  readonly segments: string[] = [];
  isOpaque = false;
  writesFiles = false;
  private readonly text: string;
  private position = 0;

  constructor(text: string) {
    this.text = text;
  }

  scan(terminator?: string): void {
    let current = "";
    const finish = (): void => {
      const segment = current.trim();
      if (segment) this.segments.push(segment);
      current = "";
    };
    while (this.position < this.text.length) {
      const char = this.text[this.position]!;
      const next = this.text[this.position + 1];
      if (char === terminator) {
        this.position += 1;
        finish();
        return;
      }
      if (char === "\\") {
        current += this.text.slice(this.position, this.position + 2);
        this.position += 2;
      } else if (char === "'") {
        current += this.readSingleQuoted();
      } else if (char === '"') {
        current += this.readDoubleQuoted();
      } else if (char === "`" || (char === "$" && next === "(")) {
        current += this.readSubstitution(char);
      } else if (char === "(" || char === "{") {
        this.isOpaque = true;
        if (char === "(") {
          this.position += 1;
          this.scan(")");
        } else {
          current += char;
          this.position += 1;
        }
      } else if (char === "#" && (current === "" || /\s$/.test(current))) {
        const end = this.text.indexOf("\n", this.position);
        this.position = end === -1 ? this.text.length : end;
      } else if (char === ">" || char === "<") {
        this.readRedirect(char);
        current += char;
      } else if (char === "&" && /[<>]$/.test(current)) {
        current += char;
        this.position += 1;
      } else if (/[;&|\n]/.test(char)) {
        finish();
        this.position += 1;
      } else {
        current += char;
        this.position += 1;
      }
    }
    if (terminator !== undefined) this.isOpaque = true;
    finish();
  }

  private readRedirect(char: string): void {
    const rest = this.text.slice(this.position);
    if (/^[<>]\(/.test(rest) || rest.startsWith("<<")) this.isOpaque = true;
    const operator = /^(?:>>|>\||>|<<<|<<-?|<)/.exec(rest)?.[0] ?? char;
    if (char === ">" && !SAFE_REDIRECT_TARGET.test(rest.slice(operator.length))) {
      this.writesFiles = true;
    }
    this.position += operator.length;
  }

  private readSingleQuoted(): string {
    const end = this.text.indexOf("'", this.position + 1);
    if (end === -1) this.isOpaque = true;
    const stop = end === -1 ? this.text.length : end + 1;
    const quoted = this.text.slice(this.position, stop);
    this.position = stop;
    return quoted;
  }

  private readDoubleQuoted(): string {
    let quoted = '"';
    this.position += 1;
    while (this.position < this.text.length) {
      const char = this.text[this.position]!;
      if (char === '"') {
        this.position += 1;
        return `${quoted}"`;
      }
      if (char === "\\") {
        quoted += this.text.slice(this.position, this.position + 2);
        this.position += 2;
      } else if (char === "`" || (char === "$" && this.text[this.position + 1] === "(")) {
        quoted += this.readSubstitution(char);
      } else {
        quoted += char;
        this.position += 1;
      }
    }
    this.isOpaque = true;
    return quoted;
  }

  private readSubstitution(char: string): string {
    this.isOpaque = true;
    const start = this.position;
    this.position += char === "`" ? 1 : 2;
    this.scan(char === "`" ? "`" : ")");
    return this.text.slice(start, this.position);
  }
}

export function analyzeShell(command: string): ShellAnalysis {
  const scanner = new ShellScanner(command);
  scanner.scan();
  const { segments, isOpaque, writesFiles } = scanner;
  return { segments, isOpaque, writesFiles };
}

export function splitWords(segment: string): string[] {
  return (segment.match(/(?:[^\s"'\\]|\\.|"(?:[^"\\]|\\.)*"|'[^']*')+/g) ?? []).map((word) =>
    word.replace(/\\(.)|["']/g, "$1"),
  );
}

function skipGitOptions(words: readonly string[]): string[] {
  let index = 1;
  while (words[index]?.startsWith("-")) {
    index += GIT_OPTIONS_WITH_VALUE.has(words[index]!) ? 2 : 1;
  }
  return ["git", ...words.slice(index)];
}

export function normalizeShellSegment(segment: string): string {
  let words = splitWords(segment.replace(/^[{(!\s]+/, ""));
  for (;;) {
    const first = words[0];
    if (first === undefined) return "";
    if (ASSIGNMENT.test(first)) words = words.slice(1);
    else if (WRAPPERS.has(first)) {
      words = words.slice(1);
      while (words[0]?.startsWith("-")) words = words.slice(1);
    } else break;
  }
  const name = words[0]!.split("/").at(-1)!;
  return (name === "git" ? skipGitOptions(words) : [name, ...words.slice(1)]).join(" ");
}
