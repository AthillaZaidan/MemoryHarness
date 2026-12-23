import { ProjectTrust } from "../core/project-trust.js";
import { findPlugins } from "../plugins/discover.js";
import { PluginHost, type PluginStatus, type PluginView } from "../plugins/host.js";
import type { Plugin } from "../plugins/types.js";
import { loadConfig } from "./config.js";
import { style, type StyleName, type TermCaps } from "./ui/caps.js";
import { sanitizeLine } from "./ui/width.js";

const STATUS_TEXT: Readonly<Record<PluginStatus, readonly [string, StyleName]>> = {
  loading: ["loading", "muted"],
  ready: ["ready", "success"],
  untrusted: ["needs your approval", "warning"],
  failed: ["failed", "error"],
};

export interface PluginHostSetup {
  projectRoot: string;
  homeDir?: string;
  baseDir?: string;
  inline?: readonly Plugin[];
  loadsFiles?: boolean;
}

export function startPluginHost(setup: PluginHostSetup): PluginHost {
  const { projectRoot, homeDir, baseDir, inline, loadsFiles = true } = setup;
  const host = new PluginHost({
    workspace: projectRoot,
    trust: new ProjectTrust({ projectRoot, baseDir }),
    plugins: inline,
    sources: loadsFiles
      ? findPlugins({
          workspace: projectRoot,
          homeDir,
          settings: loadConfig({ workspace: projectRoot, homeDir }).user.plugins,
        })
      : [],
  });
  host.start();
  return host;
}

export function describePluginProblems(plugins: readonly PluginView[]): string[] {
  const waiting = plugins.filter(({ status }) => status === "untrusted");
  if (waiting.length === 0) return [];
  const labels = waiting.map(({ label }) => label).join(", ");
  return [
    `This repository has plugins that run code on your machine: ${labels}. Read them, then approve them with /plugins trust.`,
  ];
}

export function renderPlugins(plugins: readonly PluginView[], caps: TermCaps): string {
  if (plugins.length === 0) {
    return "No plugins. Put one in ~/.memoryharness/plugins or list it under plugins in ~/.memoryharness/config.json.";
  }
  const lines = plugins.map(({ name, label, status, error, toolNames, commandNames }) => {
    const [text, color] = STATUS_TEXT[status];
    const head = [style(caps, "bold", sanitizeLine(name)), style(caps, color, text)].join("  ");
    const offers = [
      ...(toolNames.length > 0 ? [`tools: ${toolNames.join(", ")}`] : []),
      ...(commandNames.length > 0 ? [`commands: /${commandNames.join(", /")}`] : []),
    ];
    return [
      head,
      ...(label === name ? [] : [`  ${style(caps, "muted", sanitizeLine(label))}`]),
      ...offers.map((line) => `  ${sanitizeLine(line)}`),
      ...(error ? [`  ${sanitizeLine(error)}`] : []),
    ].join("\n");
  });
  const isWaiting = plugins.some(({ status }) => status === "untrusted");
  return [
    ...lines,
    ...(isWaiting
      ? ["", "Plugins run with your full access. Read them, then approve them with /plugins trust."]
      : []),
  ].join("\n");
}

export async function runPluginCommand(
  { action, ...setup }: PluginHostSetup & { action: "list" | "trust" },
  { output, caps }: { output: NodeJS.WritableStream; caps: TermCaps },
): Promise<number> {
  const host = startPluginHost(setup);
  try {
    await host.ready();
    const plugins = action === "trust" ? await host.trust() : host.list();
    if (action === "trust" && plugins.length === 0) {
      output.write("No plugin is waiting for approval.\n");
      return 0;
    }
    output.write(`${renderPlugins(plugins, caps)}\n`);
    return plugins.some(({ status }) => status === "failed") ? 1 : 0;
  } finally {
    await host.close();
  }
}
