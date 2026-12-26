import { execFile } from "node:child_process";
import { isRich, type TermCaps } from "./ui/caps.js";
import { stripAnsi } from "./ui/width.js";

export const NOTIFICATION_METHODS = ["auto", "osc9", "osc777", "bell", "os"] as const;
export type NotificationMethod = (typeof NOTIFICATION_METHODS)[number];
export type TerminalNotificationMethod = "osc9" | "osc777" | "bell";

export interface NotificationSettings {
  enabled?: boolean;
  minTurnSeconds?: number;
  onPermission?: boolean;
  onAgentDone?: boolean;
  method?: NotificationMethod;
}

export type NotificationsConfig = boolean | NotificationSettings;

export interface ResolvedNotificationConfig {
  readonly enabled: boolean;
  readonly minTurnSeconds: number;
  readonly onPermission: boolean;
  readonly onAgentDone: boolean;
  readonly method: NotificationMethod;
}

export type NotificationEvent =
  | { kind: "turn_end"; elapsedMs: number; status?: string }
  | { kind: "permission"; toolName: string; target?: string }
  | { kind: "agent_done"; agentId: string; status: string; description?: string };

export type RunOsNotification = (command: string, args: readonly string[]) => void;

export interface NotifierOptions {
  config?: NotificationsConfig;
  caps: TermCaps;
  write: (text: string) => void;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  runOs?: RunOsNotification;
}

const DEFAULT_MIN_TURN_SECONDS = 15;
const MAX_MIN_TURN_SECONDS = 86_400;
const MAX_TITLE_CHARS = 80;
const MAX_BODY_CHARS = 200;
const OS_TIMEOUT_MS = 5_000;

const NOTIFICATION_KEYS: ReadonlySet<string> = new Set([
  "enabled",
  "minTurnSeconds",
  "onPermission",
  "onAgentDone",
  "method",
]);

const UNSAFE_NOTIFICATION_CHARS =
  /[\u0000-\u001f\u007f-\u009f\u061c\u200b\u200e\u200f\u2028-\u202e\u2060-\u206f\ufeff\ufff9-\ufffb\u{e0000}-\u{e007f}]/gu;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isNotificationsConfig(value: unknown): value is NotificationsConfig {
  if (typeof value === "boolean") return true;
  if (!isPlainObject(value)) return false;
  for (const key of Object.keys(value)) {
    if (!NOTIFICATION_KEYS.has(key)) return false;
  }
  const { enabled, minTurnSeconds, onPermission, onAgentDone, method } = value;
  return (
    (enabled === undefined || typeof enabled === "boolean") &&
    (minTurnSeconds === undefined ||
      (typeof minTurnSeconds === "number" &&
        Number.isFinite(minTurnSeconds) &&
        minTurnSeconds >= 0 &&
        minTurnSeconds <= MAX_MIN_TURN_SECONDS)) &&
    (onPermission === undefined || typeof onPermission === "boolean") &&
    (onAgentDone === undefined || typeof onAgentDone === "boolean") &&
    (method === undefined || (NOTIFICATION_METHODS as readonly unknown[]).includes(method))
  );
}

export function resolveNotificationConfig(
  config: NotificationsConfig | undefined,
): ResolvedNotificationConfig {
  if (config === false) {
    return {
      enabled: false,
      minTurnSeconds: DEFAULT_MIN_TURN_SECONDS,
      onPermission: false,
      onAgentDone: false,
      method: "auto",
    };
  }
  const settings: NotificationSettings = isPlainObject(config) ? config : {};
  return {
    enabled: settings.enabled ?? true,
    minTurnSeconds: settings.minTurnSeconds ?? DEFAULT_MIN_TURN_SECONDS,
    onPermission: settings.onPermission ?? true,
    onAgentDone: settings.onAgentDone ?? true,
    method: settings.method ?? "auto",
  };
}

export function sanitizeNotificationText(text: string, maxChars = MAX_BODY_CHARS): string {
  const cleaned = stripAnsi(text)
    .replace(UNSAFE_NOTIFICATION_CHARS, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (cleaned.length <= maxChars) return cleaned;
  return maxChars <= 3 ? cleaned.slice(0, maxChars) : `${cleaned.slice(0, maxChars - 3)}...`;
}

export function detectNotificationMethod(env: NodeJS.ProcessEnv = process.env): TerminalNotificationMethod {
  const termProgram = (env["TERM_PROGRAM"] ?? "").toLowerCase();
  const term = (env["TERM"] ?? "").toLowerCase();
  if (
    termProgram === "ghostty" ||
    termProgram === "wezterm" ||
    termProgram === "kitty" ||
    term.includes("ghostty") ||
    term.includes("kitty") ||
    Boolean(env["GHOSTTY_RESOURCES_DIR"]) ||
    Boolean(env["KITTY_WINDOW_ID"]) ||
    Boolean(env["WEZTERM_EXECUTABLE"])
  ) {
    return "osc777";
  }
  if (
    termProgram === "iterm.app" ||
    termProgram === "iterm2" ||
    termProgram === "conemu" ||
    Boolean(env["WT_SESSION"])
  ) {
    return "osc9";
  }
  return "bell";
}

export function formatNotification(
  method: TerminalNotificationMethod,
  title: string,
  body: string,
): string {
  if (method === "bell") return "\x07";
  const cleanTitle = sanitizeNotificationText(title, MAX_TITLE_CHARS);
  const cleanBody = sanitizeNotificationText(body, MAX_BODY_CHARS);
  if (method === "osc9") {
    const message = cleanTitle && cleanBody ? `${cleanTitle}: ${cleanBody}` : cleanTitle || cleanBody;
    return `\x1b]9;${message}\x07`;
  }
  const safeTitle = cleanTitle.replaceAll(";", ",");
  const safeBody = cleanBody.replaceAll(";", ",");
  return `\x1b]777;notify;${safeTitle};${safeBody}\x07`;
}

function defaultRunOs(command: string, args: readonly string[]): void {
  try {
    const child = execFile(command, [...args], { timeout: OS_TIMEOUT_MS }, () => undefined);
    child.on("error", () => undefined);
    child.unref?.();
  } catch {
    // Notifications must never crash the session.
  }
}

export function sendOsNotification(
  title: string,
  body: string,
  {
    platform = process.platform,
    runOs = defaultRunOs,
  }: { platform?: NodeJS.Platform; runOs?: RunOsNotification } = {},
): boolean {
  const cleanTitle = sanitizeNotificationText(title, MAX_TITLE_CHARS);
  const cleanBody = sanitizeNotificationText(body, MAX_BODY_CHARS);
  if (platform === "darwin") {
    runOs("osascript", [
      "-e",
      "on run argv\n  display notification (item 2 of argv) with title (item 1 of argv)\nend run",
      cleanTitle,
      cleanBody,
    ]);
    return true;
  }
  if (platform === "linux") {
    runOs("notify-send", [cleanTitle, cleanBody]);
    return true;
  }
  return false;
}

export function shouldNotify(
  config: ResolvedNotificationConfig,
  caps: TermCaps,
  event: NotificationEvent,
): boolean {
  if (!config.enabled || !isRich(caps)) return false;
  switch (event.kind) {
    case "turn_end":
      return event.elapsedMs / 1_000 >= config.minTurnSeconds;
    case "permission":
      return config.onPermission;
    case "agent_done":
      return config.onAgentDone;
  }
}

function describeEvent(event: NotificationEvent): { title: string; body: string } {
  switch (event.kind) {
    case "turn_end": {
      const seconds = Math.max(0, Math.round(event.elapsedMs / 1_000));
      const outcome = event.status && event.status !== "end_turn" ? ` (${event.status})` : "";
      return {
        title: "MemoryHarness",
        body: `Turn finished in ${seconds}s${outcome}`,
      };
    }
    case "permission": {
      const detail = event.target ? `${event.toolName}: ${event.target}` : event.toolName;
      return {
        title: "MemoryHarness: Permission needed",
        body: detail,
      };
    }
    case "agent_done": {
      const detail = event.description ? ` - ${event.description}` : "";
      return {
        title: "MemoryHarness",
        body: `Agent ${event.agentId} ${event.status}${detail}`,
      };
    }
  }
}

export class Notifier {
  readonly config: ResolvedNotificationConfig;
  private readonly caps: TermCaps;
  private readonly write: (text: string) => void;
  private readonly env: NodeJS.ProcessEnv;
  private readonly platform: NodeJS.Platform;
  private readonly runOs: RunOsNotification;

  constructor(options: NotifierOptions) {
    this.config = resolveNotificationConfig(options.config);
    this.caps = options.caps;
    this.write = options.write;
    this.env = options.env ?? process.env;
    this.platform = options.platform ?? process.platform;
    this.runOs = options.runOs ?? defaultRunOs;
  }

  notify(event: NotificationEvent): boolean {
    if (!shouldNotify(this.config, this.caps, event)) return false;
    const { title, body } = describeEvent(event);
    if (this.config.method === "os") {
      if (sendOsNotification(title, body, { platform: this.platform, runOs: this.runOs })) {
        return true;
      }
      this.write(formatNotification(detectNotificationMethod(this.env), title, body));
      return true;
    }
    const method =
      this.config.method === "auto" ? detectNotificationMethod(this.env) : this.config.method;
    this.write(formatNotification(method, title, body));
    return true;
  }

  turnEnd(elapsedMs: number, status?: string): boolean {
    return this.notify({ kind: "turn_end", elapsedMs, status });
  }

  permissionNeeded(toolName: string, target?: string): boolean {
    return this.notify({ kind: "permission", toolName, target });
  }

  agentDone(agentId: string, status: string, description?: string): boolean {
    return this.notify({ kind: "agent_done", agentId, status, description });
  }
}
