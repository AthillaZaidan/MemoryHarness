import { loadCustomCommands, type CustomCommand } from "./commands.js";
import { loadSkills, type Skill } from "./skills.js";
import type { SourceQuery } from "./sources.js";

export interface Customizations {
  skills: readonly Skill[];
  commands: readonly CustomCommand[];
  warnings: readonly string[];
}

export const NO_CUSTOMIZATIONS: Customizations = Object.freeze({
  skills: [],
  commands: [],
  warnings: [],
});

export function loadCustomizations(query: SourceQuery): Customizations {
  const skills = loadSkills(query);
  const commands = loadCustomCommands(query);
  return {
    skills: skills.items,
    commands: commands.items,
    warnings: [...skills.warnings, ...commands.warnings],
  };
}
