import type { ContextReport } from "../../core/context-parts.js";
import { isRich, style, type TermCaps } from "./caps.js";
import { shortCount } from "./stats.js";
import { friendlyModel, renderBar, renderMeter } from "./trunk.js";
import { sanitizeLine, truncateWidth } from "./width.js";

const NAME_WIDTH = 10;
const COUNT_WIDTH = 7;

export interface ContextViewState {
  report: ContextReport;
  modelId: string;
  budget: number;
}

export function renderContextView({ report, modelId, budget }: ContextViewState, caps: TermCaps, growth = 1): string {
  const { total, parts, largest } = report;
  const muted = (text: string): string => style(caps, "muted", text);
  const fit = (line: string): string => truncateWidth(line, caps.columns - 1);
  const summary = `${shortCount(total)} of ${shortCount(budget)} tokens`;
  const describeLargest = ({ tokens, tool, target }: ContextReport["largest"][number]): string =>
    `${shortCount(tokens).padStart(COUNT_WIDTH)}  ${[tool, sanitizeLine(target)].filter(Boolean).join(" ")}`;
  if (!isRich(caps)) {
    return [
      `Context of ${modelId}: ${summary}, compacted at that size`,
      ...parts.map(({ name, tokens, detail }) => `  ${name.padEnd(NAME_WIDTH)}${shortCount(tokens).padStart(COUNT_WIDTH)}  ${detail}`),
      ...(largest.length > 0 ? ["Largest tool results:", ...largest.map((result) => `  ${describeLargest(result)}`)] : []),
    ]
      .map(fit)
      .join("\n");
  }
  const trunk = (shape: string): string => style(caps, "ember", shape);
  return [
    `${trunk("◉")} ${style(caps, "bold", `Context of ${friendlyModel(modelId)}`)}`,
    `${trunk("│")}  ${renderMeter(caps, total * growth, budget, "ember")}  ${muted(`${summary}, then mh compacts`)}`,
    trunk("│"),
    ...parts.map(({ name, tokens, detail }, index) =>
      [
        trunk(index === parts.length - 1 ? "╰─" : "├─"),
        style(caps, "accent", name.padEnd(NAME_WIDTH)),
        `${renderBar(caps, (tokens / total) * growth, "ember")}${" ".repeat(Math.max(1, 6 - `${Math.round((tokens / total) * growth * 100)}%`.length))}`,
        `${shortCount(tokens).padStart(COUNT_WIDTH - 1)}  ${muted(detail ?? "")}`,
      ].join(" "),
    ),
    ...(largest.length > 0 ? ["", muted("   largest tool results"), ...largest.map((result) => `   ${muted(describeLargest(result))}`)] : []),
  ]
    .map(fit)
    .join("\n");
}
