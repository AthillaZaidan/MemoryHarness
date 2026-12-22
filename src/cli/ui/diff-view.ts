import { truncateText } from "../../core/summarizer.js";
import { style, type StyleName, type TermCaps } from "./caps.js";
import { escapeControls } from "./width.js";

export const DIFF_PREVIEW_LINES = 40;
const MAX_LINE_CHARACTERS = 500;
const HUNK_HEADER = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/;

export interface DiffStat {
  added: number;
  removed: number;
}

export interface DiffPreview extends DiffStat {
  diff: string;
}

export interface DiffViewOptions {
  caps: TermCaps;
  title?: string;
  maxLines?: number;
}

type DiffLineKind = "meta" | "hunk" | "added" | "removed" | "context";

interface DiffLine {
  kind: DiffLineKind;
  text: string;
}

const LINE_STYLES: Readonly<Record<DiffLineKind, StyleName | undefined>> = {
  meta: "muted",
  hunk: "accent",
  added: "success",
  removed: "error",
  context: undefined,
};

function classifyBySign(text: string): DiffLineKind {
  if (text.startsWith("+")) return "added";
  if (text.startsWith("-")) return "removed";
  return "context";
}

function parseDiff(diff: string): DiffLine[] {
  const lines = diff.replace(/\r?\n$/, "").split(/\r?\n/);
  if (diff.trim() === "") return [];
  const hasHunks = lines.some((line) => HUNK_HEADER.test(line));
  let oldLeft = 0;
  let newLeft = 0;
  return lines.map((text): DiffLine => {
    if (!hasHunks) {
      return { kind: /^(?:--- |\+\+\+ )/.test(text) ? "meta" : classifyBySign(text), text };
    }
    if (oldLeft > 0 || newLeft > 0) {
      if (text.startsWith("\\")) return { kind: "meta", text };
      const kind = classifyBySign(text);
      if (kind !== "added") oldLeft -= 1;
      if (kind !== "removed") newLeft -= 1;
      return { kind, text };
    }
    const hunk = HUNK_HEADER.exec(text);
    if (!hunk) return { kind: "meta", text };
    oldLeft = Number(hunk[1] ?? 1);
    newLeft = Number(hunk[2] ?? 1);
    return { kind: "hunk", text };
  });
}

export function countDiff(diff: string): DiffStat {
  const lines = parseDiff(diff);
  return {
    added: lines.filter(({ kind }) => kind === "added").length,
    removed: lines.filter(({ kind }) => kind === "removed").length,
  };
}

export function renderDiffStat(caps: TermCaps, { added, removed }: DiffStat): string {
  return `${style(caps, "success", `+${added}`)} ${style(caps, "error", `-${removed}`)}`;
}

export function renderDiff(input: string | DiffPreview, options: DiffViewOptions): string {
  const { caps, title, maxLines = DIFF_PREVIEW_LINES } = options;
  const { diff, added, removed } =
    typeof input === "string" ? { diff: input, ...countDiff(input) } : input;
  const lines = parseDiff(diff);
  const stat = renderDiffStat(caps, { added, removed });
  const header = title ? `${style(caps, "bold", escapeControls(title))} ${stat}` : stat;
  const shown = lines.slice(0, maxLines).map(({ kind, text }) => {
    const safe = escapeControls(truncateText(text, MAX_LINE_CHARACTERS));
    const name = LINE_STYLES[kind];
    return name ? style(caps, name, safe) : safe;
  });
  const hidden = lines.length - shown.length;
  const notice =
    hidden > 0
      ? [
          style(
            caps,
            "warning",
            `${caps.unicode ? "…" : "..."} ${hidden} more diff line${hidden === 1 ? "" : "s"} not shown`,
          ),
        ]
      : [];
  return [header, ...shown, ...notice].join("\n");
}
