import { BUILT_IN_AGENTS, loadAgentDefinitions, type AgentDefinition } from "./agents.js";
import { loadCustomCommands, type CustomCommand } from "./commands.js";
import { loadSkills, type Skill } from "./skills.js";
import type { SourceQuery } from "./sources.js";

export interface Customizations {
  skills: readonly Skill[];
  commands: readonly CustomCommand[];
  agents: readonly AgentDefinition[];
  warnings: readonly string[];
}

export const NO_CUSTOMIZATIONS: Customizations = Object.freeze({
  skills: [],
  commands: [],
  agents: BUILT_IN_AGENTS,
  warnings: [],
});

export function loadCustomizations(query: SourceQuery): Customizations {
  const skills = loadSkills(query);
  const commands = loadCustomCommands(query);
  const agents = loadAgentDefinitions(query);
  return {
    skills: skills.items,
    commands: commands.items,
    agents: agents.items,
    warnings: [...skills.warnings, ...commands.warnings, ...agents.warnings],
  };
}
