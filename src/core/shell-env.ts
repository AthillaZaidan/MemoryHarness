import { sanitizeShellEnv } from "./permissions.js";

const QUIET_SETTINGS = {
  TERM: "dumb",
  NO_COLOR: "1",
  PAGER: "cat",
  GIT_PAGER: "cat",
  GH_PAGER: "cat",
  MANPAGER: "cat",
  EDITOR: "false",
  VISUAL: "false",
  GIT_EDITOR: "false",
  GIT_SEQUENCE_EDITOR: "false",
  GIT_TERMINAL_PROMPT: "0",
  DEBIAN_FRONTEND: "noninteractive",
  CARGO_TERM_PROGRESS_WHEN: "never",
  PIP_NO_INPUT: "1",
  PIP_PROGRESS_BAR: "off",
};

const COLOR_SWITCHES = ["COLORTERM", "FORCE_COLOR", "CLICOLOR_FORCE"];

export function createUnattendedShellEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const kept = Object.entries(sanitizeShellEnv(env)).filter(([key]) => !COLOR_SWITCHES.includes(key));
  return { ...Object.fromEntries(kept), ...QUIET_SETTINGS };
}
