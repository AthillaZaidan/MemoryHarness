export type Theme = "auto" | "dark" | "light" | "none";

export interface TermStream {
  isTTY?: boolean;
  columns?: number;
  rows?: number;
}

export interface TermCaps {
  readonly isTTY: boolean;
  readonly color: boolean;
  readonly truecolor: boolean;
  readonly cursor: boolean;
  readonly plain: boolean;
  readonly unicode: boolean;
  readonly motion: boolean;
  readonly pixels: boolean;
  readonly theme: Theme;
  readonly columns: number;
  readonly rows: number;
}

export interface DetectTermCapsOptions {
  stream: TermStream;
  env?: NodeJS.ProcessEnv;
  noColor?: boolean;
  plain?: boolean;
  motion?: boolean;
  theme?: Theme;
  platform?: NodeJS.Platform;
}

const DEFAULT_COLUMNS = 80;
const DEFAULT_ROWS = 24;

const SGR = {
  bold: [1, 22],
  dim: [2, 22],
  italic: [3, 23],
  underline: [4, 24],
  inverse: [7, 27],
  strike: [9, 29],
  black: [30, 39],
  red: [31, 39],
  green: [32, 39],
  yellow: [33, 39],
  blue: [34, 39],
  magenta: [35, 39],
  cyan: [36, 39],
  white: [37, 39],
  gray: [90, 39],
  brightRed: [91, 39],
  brightGreen: [92, 39],
  brightYellow: [93, 39],
  brightBlue: [94, 39],
  brightMagenta: [95, 39],
  brightCyan: [96, 39],
  brightWhite: [97, 39],
  ember: ["38;5;209", 39],
  emberLight: ["38;5;166", 39],
  frost: ["38;5;110", 39],
  frostLight: ["38;5;61", 39],
  bough: ["38;5;175", 39],
  boughLight: ["38;5;132", 39],
  gold: ["38;5;215", 39],
  goldLight: ["38;5;94", 39],
  olive: ["38;5;107", 39],
  oliveLight: ["38;5;64", 39],
  honey: ["38;5;221", 39],
  honeyLight: ["38;5;136", 39],
  crimson: ["38;5;197", 39],
  crimsonLight: ["38;5;161", 39],
  sand: ["38;5;180", 39],
  sandLight: ["38;5;95", 39],
  selected: ["48;5;236", 49],
  selectedLight: ["48;5;254", 49],
} as const satisfies Record<string, readonly [number | string, number]>;

type AnsiName = keyof typeof SGR;
type RoleName = "accent" | "muted" | "success" | "warning" | "error" | "code" | "highlight";
export type StyleName = AnsiName | RoleName;

const DARK_ROLES: Readonly<Record<RoleName, AnsiName>> = {
  accent: "gold",
  muted: "gray",
  success: "olive",
  warning: "honey",
  error: "crimson",
  code: "sand",
  highlight: "selected",
};

const LIGHT_ROLES: Readonly<Record<RoleName | "ember" | "frost" | "bough", AnsiName>> = {
  accent: "goldLight",
  muted: "gray",
  success: "oliveLight",
  warning: "honeyLight",
  error: "crimsonLight",
  code: "sandLight",
  highlight: "selectedLight",
  ember: "emberLight",
  frost: "frostLight",
  bough: "boughLight",
};

function readPositive(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
}

function detectUnicode(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): boolean {
  const locale = env["LC_ALL"] || env["LC_CTYPE"] || env["LANG"];
  if (locale) return /utf-?8/i.test(locale);
  return platform !== "win32" || Boolean(env["WT_SESSION"]);
}

function detectPixels(env: NodeJS.ProcessEnv): boolean {
  const isNested = ["TMUX", "STY", "ZELLIJ", "SSH_CONNECTION", "SSH_TTY"].some((name) => env[name]);
  return !isNested && (/kitty|ghostty/.test(env["TERM"] ?? "") || env["TERM_PROGRAM"] === "ghostty");
}

export function detectTermCaps(options: DetectTermCapsOptions): TermCaps {
  const { stream, theme = "auto", platform = process.platform } = options;
  const env = options.env ?? process.env;
  const isTTY = stream.isTTY === true;
  const isCapable = isTTY && env["TERM"] !== "dumb";
  const isPlainRequested = options.plain === true;
  const isColorDenied = isPlainRequested || options.noColor === true || Boolean(env["NO_COLOR"]);
  const forced = env["FORCE_COLOR"];
  const isColorForced = forced !== undefined && !["", "0", "false"].includes(forced);
  const isColorForcedOff = forced === "0" || forced === "false";
  const isColorDefault = isCapable && theme !== "none";
  const color = !isColorDenied && (isColorForced || (!isColorForcedOff && isColorDefault));
  const cursor = isCapable && !isColorDenied;
  const unicode = detectUnicode(env, platform);
  const isStill = options.motion === false || Boolean(env["MH_NO_MOTION"]);
  const truecolor = color && /^(?:truecolor|24bit)$/i.test(env["COLORTERM"] ?? "");
  return {
    isTTY,
    color,
    truecolor,
    cursor,
    plain: !color && !cursor,
    unicode,
    motion: isTTY && color && cursor && unicode && !isStill,
    pixels: isTTY && truecolor && cursor && detectPixels(env),
    theme,
    get columns() {
      return readPositive(stream.columns, DEFAULT_COLUMNS);
    },
    get rows() {
      return readPositive(stream.rows, DEFAULT_ROWS);
    },
  };
}

export function isRich({ isTTY, color, cursor, unicode }: TermCaps): boolean {
  return isTTY && color && cursor && unicode;
}

export function layoutWidth(caps: TermCaps): number {
  return caps.isTTY ? caps.columns : Number.POSITIVE_INFINITY;
}

function resolveStyle(name: StyleName, theme: Theme): AnsiName {
  const roles: Readonly<Record<string, AnsiName>> = theme === "light" ? LIGHT_ROLES : DARK_ROLES;
  return roles[name] ?? (name as AnsiName);
}

export function style(
  caps: Pick<TermCaps, "color" | "theme">,
  names: StyleName | readonly StyleName[],
  text: string,
): string {
  if (!caps.color || text === "") return text;
  const codes = [names].flat().map((name) => SGR[resolveStyle(name as StyleName, caps.theme)]);
  const open = codes.map(([start]) => `\x1b[${start}m`).join("");
  const close = codes
    .map(([, end]) => `\x1b[${end}m`)
    .reverse()
    .join("");
  return text
    .split("\n")
    .map((line) => (line ? `${open}${line}${close}` : line))
    .join("\n");
}
