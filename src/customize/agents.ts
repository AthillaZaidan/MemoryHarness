import type { PermissionRule } from "../core/permission-rules.js";
import { parseMarkdownDocument, readText, type MarkdownDocument } from "./frontmatter.js";
import { listSourceDirectories, readSourceFiles, type Loaded, type SourceQuery } from "./sources.js";

const AGENT_PARENTS = [".memoryharness", ".claude"];
const AGENT_NAME = /^[\w][\w.-]{0,63}$/;
const CLAUDE_MODELS = ["haiku", "sonnet", "opus"] as const;

export type ClaudeModel = (typeof CLAUDE_MODELS)[number];

const VENDOR_TOOLS: Readonly<Record<string, string>> = {
  Agent: "agent",
  Bash: "run_shell",
  Edit: "edit_file",
  Glob: "glob",
  Grep: "grep",
  MultiEdit: "edit_file",
  Read: "read_file",
  Skill: "skill",
  Task: "agent",
  WebFetch: "webfetch",
  WebSearch: "websearch",
  Write: "edit_file",
};

export interface AgentDefinition {
  name: string;
  description: string;
  prompt: string;
  label: string;
  tools?: readonly string[];
  limits?: readonly PermissionRule[];
  lane?: string;
  claudeModel?: ClaudeModel;
  effort?: string;
  isReadOnly: boolean;
}

export const BUILT_IN_AGENTS: readonly AgentDefinition[] = Object.freeze([
  {
    name: "general",
    description: "Any task, with the same tools as you",
    prompt: "",
    label: "built in",
    isReadOnly: false,
  },
  {
    name: "explore",
    description: "Read-only search of the workspace and the web, on Haiku if you run on Claude; cannot edit files or run commands",
    prompt:
      "You search and read; you do not change anything. Try several names and patterns before you conclude that something does not exist. Report what you found with file paths and line numbers, quote the lines that matter, and say what you did not check.",
    label: "built in",
    tools: ["read_file", "grep", "glob", "webfetch", "websearch", "skill"],
    claudeModel: "haiku",
    effort: "low",
    isReadOnly: true,
  },
]);

function readToolAccess({
  attributes,
}: MarkdownDocument): Pick<AgentDefinition, "tools" | "limits"> {
  const value = attributes["tools"];
  const text = Array.isArray(value) ? value.join(", ") : String(value ?? "");
  const entries = [...text.matchAll(/([\w*.-]+)(?:\(([^)]*)\))?/g)].map(([, name, pattern]) => ({
    tool: VENDOR_TOOLS[name!] ?? name!.replace(/^mcp__(.+?)__/, "$1_"),
    pattern: pattern?.trim().replace(/:\*$/, " *"),
  }));
  if (entries.length === 0 || entries.some(({ tool }) => tool === "*")) return {};
  const tools = [...new Set(entries.map(({ tool }) => tool))];
  const limited = tools.filter((name) =>
    entries.every(({ tool, pattern }) => tool !== name || Boolean(pattern)),
  );
  const limits = limited.flatMap((name): PermissionRule[] => [
    { tool: name, pattern: "*", action: "deny" },
    ...entries
      .filter(({ tool }) => tool === name)
      .map(({ tool, pattern }): PermissionRule => ({ tool, pattern: pattern!, action: "allow" })),
  ]);
  return { tools, ...(limits.length > 0 ? { limits } : {}) };
}

function readModel(document: MarkdownDocument): Pick<AgentDefinition, "lane" | "claudeModel"> {
  const model = readText(document, "model");
  const claudeModel = CLAUDE_MODELS.find((name) => name === model);
  const lane = readText(document, "lane") ?? (claudeModel || model === "inherit" ? undefined : model);
  return { lane, ...(claudeModel && !lane ? { claudeModel } : {}) };
}

export function loadAgentDefinitions(query: SourceQuery): Loaded<AgentDefinition> {
  const sources = listSourceDirectories(query, AGENT_PARENTS, "agents");
  const { items: files, warnings } = readSourceFiles(sources, (relative) =>
    relative.endsWith(".md") ? relative.slice(0, -3).split("/").at(-1) : undefined,
  );
  const definitions = new Map<string, AgentDefinition>();
  for (const { name: fileName, label, content } of files) {
    const document = parseMarkdownDocument(content);
    const name = readText(document, "name") ?? fileName;
    const description = readText(document, "description");
    if (!AGENT_NAME.test(name)) {
      warnings.push(`${label}: ignored because its name is not valid`);
    } else if (!description) {
      warnings.push(`${label}: ignored because it has no description`);
    } else if (!definitions.has(name)) {
      definitions.set(name, {
        name,
        description: description.replace(/\s+/g, " "),
        prompt: document.body,
        label,
        ...readToolAccess(document),
        ...readModel(document),
        isReadOnly: document.attributes["readonly"] === true,
      });
    }
  }
  const custom = [...definitions.values()];
  const builtIn = BUILT_IN_AGENTS.filter(({ name }) => !definitions.has(name));
  return { items: [...builtIn, ...custom], warnings };
}
