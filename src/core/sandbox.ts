import { accessSync, constants, lstatSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

export const SANDBOX_MODES = ["off", "workspace", "strict"] as const;
export type SandboxMode = (typeof SANDBOX_MODES)[number];
export type SandboxBackend = "seatbelt" | "bwrap" | "none";

export interface SandboxSupport {
  supported: boolean;
  backend: SandboxBackend;
  path?: string;
  reason?: string;
}

export interface SandboxDetectOptions {
  env?: NodeJS.ProcessEnv;
  isExecutable?: (filePath: string) => boolean;
}

export interface SandboxCommandOptions {
  mode: SandboxMode;
  workspaceRoot: string;
  cwd?: string;
  extraWritePaths?: readonly string[];
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  support?: SandboxSupport;
  shellPath?: string;
  tempDir?: string;
}

export interface WrappedCommand {
  file: string;
  args: string[];
  sandboxed: boolean;
  backend: SandboxBackend;
  mode: SandboxMode;
  profile?: string;
}

export class SandboxUnavailableError extends Error {
  constructor(mode: SandboxMode, reason: string) {
    super(`OS sandbox mode "${mode}" is unavailable: ${reason}`);
    this.name = "SandboxUnavailableError";
  }
}

const SEATBELT_PATH = "/usr/bin/sandbox-exec";
const SEATBELT_WRITE_DEVICES = ["/dev/null", "/dev/tty"] as const;
const SEATBELT_WRITE_DEVICE_DIRS = ["/dev/fd"] as const;

export function parseSandboxMode(value: string): SandboxMode | undefined {
  const normalized = value.trim().toLowerCase();
  return (SANDBOX_MODES as readonly string[]).includes(normalized)
    ? (normalized as SandboxMode)
    : undefined;
}

export function normalizeSandboxConfig(value: unknown): SandboxMode | undefined {
  if (value === false) return "off";
  if (value === true) return "workspace";
  if (typeof value === "string") return parseSandboxMode(value);
  return undefined;
}

function defaultIsExecutable(filePath: string): boolean {
  try {
    accessSync(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function findOnPath(
  name: string,
  env: NodeJS.ProcessEnv,
  isExecutable: (filePath: string) => boolean,
): string | undefined {
  const pathValue = env["PATH"] ?? "";
  for (const dir of pathValue.split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, name);
    if (isExecutable(candidate)) return candidate;
  }
  return undefined;
}

export function detectSandboxSupport(
  platform: NodeJS.Platform = process.platform,
  options: SandboxDetectOptions = {},
): SandboxSupport {
  const isExecutable = options.isExecutable ?? defaultIsExecutable;
  const env = options.env ?? process.env;
  if (platform === "darwin") {
    if (isExecutable(SEATBELT_PATH)) {
      return { supported: true, backend: "seatbelt", path: SEATBELT_PATH };
    }
    return {
      supported: false,
      backend: "none",
      reason: `${SEATBELT_PATH} not found or not executable`,
    };
  }
  if (platform === "linux") {
    const bwrapPath = findOnPath("bwrap", env, isExecutable);
    if (bwrapPath) {
      return { supported: true, backend: "bwrap", path: bwrapPath };
    }
    return {
      supported: false,
      backend: "none",
      reason: "bwrap (bubblewrap) not found on PATH",
    };
  }
  return {
    supported: false,
    backend: "none",
    reason: `OS sandboxing is not supported on platform "${platform}"`,
  };
}

export function escapeSbplString(value: string): string {
  if (value.includes("\0")) {
    throw new Error("Sandbox path must not contain NUL bytes");
  }
  return value
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\r/g, "\\r")
    .replace(/\n/g, "\\n")
    .replace(/\t/g, "\\t");
}

function pathExists(target: string): boolean {
  try {
    lstatSync(target);
    return true;
  } catch {
    return false;
  }
}

function resolveCanonicalPath(target: string): string {
  const absolute = path.resolve(target);
  let current = absolute;
  const missing: string[] = [];
  while (!pathExists(current)) {
    const parent = path.dirname(current);
    if (parent === current) return absolute;
    missing.unshift(path.basename(current));
    current = parent;
  }
  try {
    return path.join(realpathSync(current), ...missing);
  } catch {
    return absolute;
  }
}

function addWithRealpath(target: Set<string>, candidate: string | undefined): void {
  if (!candidate) return;
  const normalized = path.resolve(candidate);
  const canonical = resolveCanonicalPath(normalized);
  target.add(canonical);
  if (normalized !== canonical) target.add(normalized);
}

function isInsideOrEqual(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

export interface SeatbeltProfileOptions {
  mode: Exclude<SandboxMode, "off">;
  workspaceRoot: string;
  extraWritePaths?: readonly string[];
  env?: NodeJS.ProcessEnv;
  tempDir?: string;
}

export function buildSeatbeltProfile(options: SeatbeltProfileOptions): string {
  const env = options.env ?? process.env;
  const writeDirs = new Set<string>();
  addWithRealpath(writeDirs, options.workspaceRoot);
  addWithRealpath(writeDirs, "/tmp");
  addWithRealpath(writeDirs, "/private/tmp");
  addWithRealpath(writeDirs, options.tempDir ?? tmpdir());
  addWithRealpath(writeDirs, env["TMPDIR"]);
  for (const extra of options.extraWritePaths ?? []) {
    addWithRealpath(writeDirs, extra);
  }

  const allowRules: string[] = [
    ...SEATBELT_WRITE_DEVICES.map((dev) => `  (literal "${escapeSbplString(dev)}")`),
    ...SEATBELT_WRITE_DEVICE_DIRS.map((dir) => `  (subpath "${escapeSbplString(dir)}")`),
    ...[...writeDirs].map((dir) => `  (subpath "${escapeSbplString(dir)}")`),
  ];

  const lines = [
    "(version 1)",
    "(allow default)",
    "(deny file-write*)",
    "(allow file-write*",
    ...allowRules,
    ")",
  ];
  if (options.mode === "strict") {
    lines.push("(deny network-outbound)");
  }
  return lines.join("\n");
}

export interface BwrapArgsOptions {
  mode: Exclude<SandboxMode, "off">;
  workspaceRoot: string;
  cwd?: string;
  extraWritePaths?: readonly string[];
  shellPath?: string;
}

export function buildBwrapArgs(command: string, options: BwrapArgsOptions): string[] {
  const workspace = resolveCanonicalPath(options.workspaceRoot);
  const cwd = options.cwd ? resolveCanonicalPath(options.cwd) : workspace;
  const args: string[] = [
    "--ro-bind",
    "/",
    "/",
    "--dev",
    "/dev",
    "--proc",
    "/proc",
    "--tmpfs",
    "/tmp",
    "--bind",
    workspace,
    workspace,
  ];
  const tmpCanonical = resolveCanonicalPath("/tmp");
  const seen = new Set<string>([workspace]);
  for (const extra of options.extraWritePaths ?? []) {
    const resolved = resolveCanonicalPath(extra);
    if (
      resolved === "/tmp" ||
      resolved === tmpCanonical ||
      [...seen].some((root) => isInsideOrEqual(root, resolved))
    ) {
      continue;
    }
    seen.add(resolved);
    args.push("--bind", resolved, resolved);
  }
  args.push("--chdir", cwd, "--die-with-parent");
  if (options.mode === "strict") {
    args.push("--unshare-net");
  }
  args.push("--", options.shellPath ?? "sh", "-c", command);
  return args;
}

export function wrapSandboxedCommand(
  command: string,
  options: SandboxCommandOptions,
): WrappedCommand {
  const { mode } = options;
  if (mode === "off") {
    return {
      file: options.shellPath ?? "/bin/sh",
      args: ["-c", command],
      sandboxed: false,
      backend: "none",
      mode,
    };
  }
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const support = options.support ?? detectSandboxSupport(platform, { env });
  if (!support.supported || support.backend === "none") {
    throw new SandboxUnavailableError(
      mode,
      support.reason ?? "no supported OS sandbox backend found",
    );
  }
  if (support.backend === "seatbelt") {
    const profile = buildSeatbeltProfile({
      mode,
      workspaceRoot: options.workspaceRoot,
      extraWritePaths: options.extraWritePaths,
      env,
      tempDir: options.tempDir,
    });
    const shell = options.shellPath ?? "/bin/sh";
    return {
      file: support.path ?? SEATBELT_PATH,
      args: ["-p", profile, shell, "-c", command],
      sandboxed: true,
      backend: "seatbelt",
      mode,
      profile,
    };
  }
  const args = buildBwrapArgs(command, {
    mode,
    workspaceRoot: options.workspaceRoot,
    cwd: options.cwd,
    extraWritePaths: options.extraWritePaths,
    shellPath: options.shellPath ?? "sh",
  });
  return {
    file: support.path ?? "bwrap",
    args,
    sandboxed: true,
    backend: "bwrap",
    mode,
  };
}
