import path from "node:path";
import { parseMarkdownDocument, readText } from "./frontmatter.js";
import {
  listSourceDirectories,
  readSourceFiles,
  type Loaded,
  type SourceQuery,
  type SourceScope,
} from "./sources.js";

const COMMAND_PARENTS = [".memoryharness", ".claude"];
const COMMAND_NAME = /^[\w][\w.:-]{0,63}$/;
const SHELL_SEGMENT = /!`([^`\n]+)`/g;
const PLACEHOLDER = /\$(?:ARGUMENTS(?:\[(\d+)\])?|([1-9])(?!\d|\.\d))/g;
const ARGUMENT = /"([^"]*)"(?=\s|$)|'([^']*)'(?=\s|$)|\S+/g;

export interface CustomCommand {
  name: string;
  description: string;
  argumentHint?: string;
  template: string;
  label: string;
  scope: SourceScope;
}

export type CommandSegment = { type: "text" | "shell"; content: string };

export function loadCustomCommands(query: SourceQuery): Loaded<CustomCommand> {
  const sources = listSourceDirectories(query, COMMAND_PARENTS, "commands");
  const { items: files, warnings } = readSourceFiles(sources, (relative) =>
    relative.endsWith(".md") ? relative.slice(0, -3).split(path.posix.sep).join(":") : undefined,
  );
  const commands = new Map<string, CustomCommand>();
  for (const { name, label, scope, content } of files) {
    const document = parseMarkdownDocument(content);
    if (!COMMAND_NAME.test(name)) {
      warnings.push(`${label}: ignored because its name is not valid`);
    } else if (!document.body) {
      warnings.push(`${label}: ignored because it is empty`);
    } else if (!commands.has(name)) {
      const [firstLine = ""] = document.body.split("\n", 1);
      commands.set(name, {
        name,
        description: readText(document, "description") ?? firstLine.replace(/^#+\s*/, ""),
        argumentHint: readText(document, "argument-hint"),
        template: document.body,
        label,
        scope,
      });
    }
  }
  return { items: [...commands.values()], warnings };
}

export function splitArguments(text: string): string[] {
  return [...text.matchAll(ARGUMENT)].map(([word, double, single]) => double ?? single ?? word);
}

export function renderCommand(template: string, argumentText: string): CommandSegment[] {
  const words = splitArguments(argumentText);
  let isUsed = false;
  const fill = (text: string): string =>
    text.replace(PLACEHOLDER, (_match, index?: string, position?: string) => {
      isUsed = true;
      if (index !== undefined) return words[Number(index)] ?? "";
      if (position !== undefined) return words[Number(position) - 1] ?? "";
      return argumentText;
    });
  const segments: CommandSegment[] = [];
  let end = 0;
  for (const match of template.matchAll(SHELL_SEGMENT)) {
    segments.push({ type: "text", content: fill(template.slice(end, match.index)) });
    segments.push({ type: "shell", content: fill(match[1]!) });
    end = match.index + match[0].length;
  }
  segments.push({ type: "text", content: fill(template.slice(end)) });
  if (!isUsed && argumentText) {
    segments.push({ type: "text", content: `\n\nArguments: ${argumentText}` });
  }
  return segments.filter(({ content }) => content !== "");
}
