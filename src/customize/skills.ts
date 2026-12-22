import { readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import {
  objectSchema,
  readOptionalText,
  readTextArgument,
  ToolArgumentError,
  type HarnessTool,
} from "../api-lane/toolset.js";
import { isPathInside } from "../core/permissions.js";
import type { PermissionPolicy } from "../core/types.js";
import { parseMarkdownDocument, readText } from "./frontmatter.js";
import {
  listSourceDirectories,
  readSourceFiles,
  type Loaded,
  type SourceQuery,
  type SourceScope,
} from "./sources.js";

export const SKILL_TOOL_NAME = "skill";

const SKILL_FILE = "SKILL.md";
const SKILL_PARENTS = [".memoryharness", ".agents", ".claude"];
const SKILL_NAME = /^[\w][\w.:-]{0,63}$/;
const MAX_LISTED_FILES = 60;
const MAX_FILE_BYTES = 128 * 1_024;
const LIST_BUDGET_CHARS = 12_000;
const MAX_DESCRIPTION_CHARS = 600;
const MIN_DESCRIPTION_CHARS = 40;

export interface Skill {
  name: string;
  description: string;
  directory: string;
  filePath: string;
  label: string;
  scope: SourceScope;
  isModelInvocable: boolean;
}

export function loadSkills(query: SourceQuery): Loaded<Skill> {
  const sources = listSourceDirectories(query, SKILL_PARENTS, "skills");
  const { items: files, warnings } = readSourceFiles(
    sources,
    (relative) => {
      if (path.posix.basename(relative) !== SKILL_FILE) return undefined;
      const directory = path.posix.dirname(relative);
      return directory === "." ? undefined : path.posix.basename(directory);
    },
    { leafMarker: SKILL_FILE },
  );
  const skills = new Map<string, Skill>();
  for (const { filePath, name: folder, label, scope, content } of files) {
    const document = parseMarkdownDocument(content);
    const name = readText(document, "name") ?? folder;
    const description = readText(document, "description");
    if (!SKILL_NAME.test(name)) {
      warnings.push(`${label}: ignored because its name is not valid`);
    } else if (!description) {
      warnings.push(`${label}: ignored because it has no description`);
    } else if (!skills.has(name)) {
      skills.set(name, {
        name,
        description: description.replace(/\s+/g, " "),
        directory: path.dirname(filePath),
        filePath,
        label,
        scope,
        isModelInvocable: document.attributes["disable-model-invocation"] !== true,
      });
    }
  }
  return { items: [...skills.values()], warnings };
}

function listBundledFiles(directory: string): string[] {
  const found: string[] = [];
  const visit = (relative: string): void => {
    for (const entry of readdirSync(path.join(directory, relative), { withFileTypes: true })) {
      if (found.length > MAX_LISTED_FILES) return;
      if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
      const child = path.posix.join(relative, entry.name);
      if (entry.isDirectory()) visit(child);
      else if (child !== SKILL_FILE) found.push(child);
    }
  };
  visit("");
  return found.sort();
}

export function renderSkill(skill: Skill): string {
  const { body } = parseMarkdownDocument(readFileSync(skill.filePath, "utf8"));
  const files = listBundledFiles(skill.directory);
  const hidden = files.length > MAX_LISTED_FILES;
  const listing = [
    ...files.slice(0, MAX_LISTED_FILES).map((file) => `- ${file}`),
    ...(hidden ? ["- [more files]"] : []),
  ];
  return [
    `<skill name="${skill.name}" directory=${JSON.stringify(skill.directory)}>`,
    body,
    ...(listing.length > 0
      ? [
          "",
          `Bundled files, relative to the skill directory. Read one with ${SKILL_TOOL_NAME}({ name, file }); run a script by its absolute path:`,
          ...listing,
        ]
      : []),
    "</skill>",
  ].join("\n");
}

function readBundledFile({ name, directory }: Skill, file: string): string {
  const filePath = path.resolve(directory, file);
  if (!statSync(filePath, { throwIfNoEntry: false })?.isFile()) {
    throw new ToolArgumentError(`${name} has no file ${file}`);
  }
  if (!isPathInside(realpathSync(directory), realpathSync(filePath))) {
    throw new ToolArgumentError(`${file} is outside the skill directory`);
  }
  const bytes = readFileSync(filePath);
  if (bytes.subarray(0, 8_192).includes(0)) {
    throw new ToolArgumentError(`${file} is a binary file: ${filePath}`);
  }
  if (bytes.length <= MAX_FILE_BYTES) return bytes.toString("utf8");
  return `${bytes.toString("utf8", 0, MAX_FILE_BYTES)}\n[cut at 128 KB; the whole file is ${filePath}]`;
}

function suggestSkills(skills: readonly Skill[], name: string): string {
  const words = name.toLowerCase().split(/[^a-z0-9]+/).filter((word) => word.length > 2);
  const scored = skills
    .map((skill) => {
      const text = `${skill.name} ${skill.description}`.toLowerCase();
      return { skill, score: words.filter((word) => text.includes(word)).length };
    })
    .filter(({ score }) => score > 0)
    .sort((left, right) => right.score - left.score)
    .slice(0, 8);
  return scored.length > 0
    ? ` Close matches: ${scored.map(({ skill }) => skill.name).join(", ")}.`
    : "";
}

function listWithin(skills: readonly Skill[], budgetChars: number): string[] {
  const nameChars = skills.reduce((total, { name }) => total + name.length + 5, 0);
  const costAt = (limit: number): number =>
    skills.reduce((total, { description }) => total + Math.min(description.length, limit), nameChars);
  let limit = MAX_DESCRIPTION_CHARS;
  while (limit > MIN_DESCRIPTION_CHARS && costAt(limit) > budgetChars) limit -= 20;
  const isNameOnly = costAt(limit) > budgetChars;
  const lines: string[] = [];
  let used = 0;
  for (const { name, description } of skills) {
    const line = isNameOnly ? `- ${name}` : `- ${name}: ${clip(description, limit)}`;
    used += line.length + 1;
    if (used > budgetChars && lines.length > 0) {
      return [...lines, `- [${skills.length - lines.length} more; ask for one by name or topic]`];
    }
    lines.push(line);
  }
  return lines;
}

function clip(text: string, limit: number): string {
  return text.length <= limit ? text : `${text.slice(0, limit - 3).trimEnd()}...`;
}

export function describeSkills(
  skills: readonly Skill[],
  budgetChars: number = LIST_BUDGET_CHARS,
): string {
  const invocable = skills.filter(({ isModelInvocable }) => isModelInvocable);
  const own = listWithin(invocable.filter(({ scope }) => scope === "project"), budgetChars);
  const shared = invocable.filter(({ scope }) => scope === "user");
  const remaining = budgetChars - own.join("\n").length;
  return [...own, ...listWithin(shared, Math.max(remaining, budgetChars / 2))].join("\n");
}

export function createSkillTool({
  skills,
  permissions,
}: {
  skills: readonly Skill[];
  permissions: PermissionPolicy;
}): HarnessTool {
  return {
    definition: {
      name: SKILL_TOOL_NAME,
      description:
        "Load a skill: instructions for one kind of task, sometimes with bundled files. The system prompt lists the available skills. Call this before you start work that a skill covers, then follow what it says. Pass file to read one of the skill's bundled files.",
      inputSchema: objectSchema(
        {
          name: { type: "string", description: "Name of the skill." },
          file: { type: "string", description: "Bundled file to read, relative to the skill." },
        },
        ["name"],
      ),
    },
    isConcurrencySafe: true,
    execute: async (args, { signal }) => {
      const name = readTextArgument(args, "name").replace(/^\//, "");
      const file = readOptionalText(args, "file");
      const skill = skills.find((entry) => entry.name === name && entry.isModelInvocable);
      if (!skill) {
        throw new ToolArgumentError(`there is no skill "${name}".${suggestSkills(skills, name)}`);
      }
      const decision = await permissions.check({
        toolName: SKILL_TOOL_NAME,
        target: name,
        reason: `Load the skill ${name}`,
        args,
        access: "read",
        signal,
      });
      if (decision === "deny") {
        return { rawText: `Permission denied for the skill ${name}.`, isError: true };
      }
      const rawText = file === undefined ? renderSkill(skill) : readBundledFile(skill, file);
      return { rawText, isError: false, keepInline: true };
    },
  };
}
