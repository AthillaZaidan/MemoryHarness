import { menuLabelWidth, renderMenuRow } from "./menu.js";
import { style, type TermCaps } from "./ui/caps.js";
import { truncateWidth } from "./ui/width.js";

const MAX_ROWS = 7;
const MAX_CANDIDATES = 1_000;

export interface Suggestion {
  value: string;
  detail?: string;
}

export interface SuggestionSources {
  commands: () => readonly { name: string; detail?: string }[];
  paths: (fragment: string) => readonly string[];
}

export interface SuggestionSet {
  kind: "command" | "path";
  fragment: string;
  items: readonly Suggestion[];
}

export type Suggest = (line: string) => SuggestionSet | undefined;

export function createSuggest({ commands, paths }: SuggestionSources): Suggest {
  return (line) => {
    if (/^\/\S*$/.test(line)) {
      const wanted = line.slice(1).toLowerCase();
      const rank = (name: string): number => {
        const text = name.toLowerCase();
        if (text === wanted) return 0;
        if (text.startsWith(wanted)) return 1;
        return text.includes(wanted) ? 2 : 3;
      };
      const items = commands()
        .map(({ name, detail }) => ({ value: `/${name}`, detail, rank: rank(name) }))
        .filter((item) => item.rank < 3)
        .sort((left, right) => left.rank - right.rank)
        .slice(0, MAX_CANDIDATES)
        .map(({ value, detail }) => ({ value, detail }));
      return items.length > 0 ? { kind: "command", fragment: line, items } : undefined;
    }
    const mention = /(?:^|\s)@([^\s"]*)$/.exec(line)?.[1];
    if (mention === undefined) return undefined;
    const items = paths(mention).slice(0, MAX_CANDIDATES).map((name) => ({ value: `@${name}` }));
    return items.length > 0 ? { kind: "path", fragment: `@${mention}`, items } : undefined;
  };
}

export class SuggestionList {
  private readonly set: SuggestionSet;
  private readonly caps: TermCaps;
  private selected = 0;
  private top = 0;

  constructor(set: SuggestionSet, caps: TermCaps) {
    this.set = set;
    this.caps = caps;
  }

  get isExact(): boolean {
    return this.set.items[this.selected]!.value === this.set.fragment;
  }

  get isDirectory(): boolean {
    return this.set.items[this.selected]!.value.endsWith("/");
  }

  get kind(): SuggestionSet["kind"] {
    return this.set.kind;
  }

  move(step: 1 | -1): void {
    const { length } = this.set.items;
    this.selected = (this.selected + step + length) % length;
  }

  completion(): string {
    const { fragment, items } = this.set;
    return `${"\x7f".repeat([...fragment].length)}${items[this.selected]!.value}`;
  }

  render(cursorColumn: number): string {
    const { caps, set } = this;
    const rows = Math.max(1, Math.min(MAX_ROWS, caps.rows - 2));
    this.top = Math.max(0, Math.min(this.top, this.selected));
    if (this.selected >= this.top + rows) this.top = this.selected - rows + 1;
    const visible = set.items.slice(this.top, this.top + rows);
    const labelWidth = menuLabelWidth(visible.map(({ value }) => ({ label: value })));
    const hidden = set.items.length - visible.length;
    const lines = [
      ...visible.map(({ value, detail }, index) =>
        renderMenuRow({ label: value, detail }, { caps, isSelected: this.top + index === this.selected, labelWidth }),
      ),
      ...(hidden > 0
        ? [truncateWidth(style(caps, "muted", `    ${this.selected + 1}/${set.items.length}  keep typing to narrow`), caps.columns - 1)]
        : []),
    ];
    const back = `\x1b[${lines.length}A\r${cursorColumn > 0 ? `\x1b[${cursorColumn}C` : ""}`;
    return `\x1b[J${lines.map((line) => `\r\n${line}`).join("")}${back}`;
  }
}
