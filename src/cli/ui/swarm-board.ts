import { style, type StyleName, type TermCaps } from "./caps.js";
import {
  displayWidth,
  expandTabs,
  graphemeWidth,
  graphemes,
  sanitizeLine,
  sanitizeText,
  truncateWidth,
  wrapProse,
} from "./width.js";

export type SwarmMemberState = "working" | "waiting" | "stopped" | "killed";

export interface SwarmBoardMemberView {
  name: string;
  role: "coordinator" | "worker";
  state: SwarmMemberState;
  lane: string;
  model: string;
  channels: readonly string[];
  parkedOn?: string;
  lastPostSeq?: number;
  workspaceBranch?: string;
}

export interface SwarmBoardChannelView {
  name: string;
  topic: string;
  subscriberCount: number;
  archived: boolean;
  unreadCount?: number;
}

export interface SwarmBoardMessageView {
  seq: number;
  ts: string;
  channel: string;
  agent: string;
  text: string;
  mentions: readonly string[];
  channelMentions: readonly string[];
}

export interface SwarmBoardPicture {
  title: string;
  headSeq: number;
  activeChannel: string;
  members: readonly SwarmBoardMemberView[];
  channels: readonly SwarmBoardChannelView[];
  messages: readonly SwarmBoardMessageView[];
  scroll: number;
  draft?: string;
  draftCursor?: number;
  statusHint?: string;
  isEmbeddedInAgentWindow?: boolean;
}

export interface SwarmBoardScreenResult {
  lines: string[];
  maxScroll: number;
  cursorRow?: number;
  cursorCol?: number;
}

const NARROW_COLUMNS = 72;
const SHORT_ROWS = 18;
const MAX_ROSTER_ROWS = 6;
const MIN_ROSTER_ROWS = 2;
const DEFAULT_INLINE_WIDTH = 100;
const COMPOSER_PROMPT = "> ";

const STATE_GLYPHS: Readonly<
  Record<SwarmMemberState, { unicode: string; plain: string; color: StyleName }>
> = {
  working: { unicode: "●", plain: "*", color: "success" },
  waiting: { unicode: "○", plain: "o", color: "frost" },
  stopped: { unicode: "◌", plain: "-", color: "muted" },
  killed: { unicode: "✕", plain: "x", color: "error" },
};

const WORKER_COLORS: readonly StyleName[] = [
  "bough",
  "frost",
  "sand",
  "gold",
  "olive",
  "honey",
];

const INLINE_TOKEN_RE =
  /(?<![A-Za-z0-9_.])(@#[A-Za-z0-9][A-Za-z0-9_-]*|@[A-Za-z0-9][A-Za-z0-9_-]*)|(\[done\]|\[stall\])/g;

function sep(caps: TermCaps): string {
  return caps.unicode ? " · " : " | ";
}

function ellipsis(caps: TermCaps): string {
  return caps.unicode ? "…" : "...";
}

function ruleChar(caps: TermCaps): string {
  return caps.unicode ? "─" : "-";
}

function stateGlyph(caps: TermCaps, state: SwarmMemberState): string {
  const spec = STATE_GLYPHS[state];
  return style(caps, spec.color, caps.unicode ? spec.unicode : spec.plain);
}

function shortModel(modelId: string): string {
  return sanitizeLine(modelId)
    .replace(/^claude-/, "")
    .replace(/-\d{8}$/, "")
    .replace(/(\d)-(\d+)(?=-|$)/, "$1.$2")
    .replaceAll("-", " ");
}

function hashName(name: string): number {
  let hash = 0;
  for (let i = 0; i < name.length; i += 1) {
    hash = (hash * 31 + name.charCodeAt(i)) >>> 0;
  }
  return hash;
}

function senderStyle(
  name: string,
  memberByName: ReadonlyMap<string, SwarmBoardMemberView>,
): StyleName {
  const member = memberByName.get(name);
  if (member?.role === "coordinator" || name === "coordinator") {
    return "ember";
  }
  return WORKER_COLORS[hashName(name) % WORKER_COLORS.length]!;
}

function fit(line: string, width: number, caps: TermCaps): string {
  if (width <= 0) return "";
  return truncateWidth(line, width, ellipsis(caps));
}

function spread(left: string, right: string, width: number, caps: TermCaps): string {
  if (width <= 0) return "";
  const rightWidth = displayWidth(right);
  if (rightWidth === 0) return fit(left, width, caps);
  if (rightWidth >= width) return fit(right, width, caps);
  const maxLeft = Math.max(0, width - rightWidth - 1);
  if (maxLeft === 0) return fit(right, width, caps);
  const head = fit(left, maxLeft, caps);
  const gap = Math.max(1, width - displayWidth(head) - rightWidth);
  return fit(`${head}${" ".repeat(gap)}${right}`, width, caps);
}

function formatCounts(
  members: readonly SwarmBoardMemberView[],
  caps: TermCaps,
): string {
  if (members.length === 0) return style(caps, "muted", "0 members");
  const counts: Record<SwarmMemberState, number> = {
    working: 0,
    waiting: 0,
    stopped: 0,
    killed: 0,
  };
  for (const member of members) {
    counts[member.state] += 1;
  }
  const parts: string[] = [];
  if (counts.working > 0) parts.push(style(caps, "success", `${counts.working} working`));
  if (counts.waiting > 0) parts.push(style(caps, "frost", `${counts.waiting} waiting`));
  if (counts.stopped > 0) parts.push(style(caps, "muted", `${counts.stopped} stopped`));
  if (counts.killed > 0) parts.push(style(caps, "error", `${counts.killed} killed`));
  return parts.join(style(caps, "muted", sep(caps)));
}

function formatChannelName(name: string): string {
  const clean = sanitizeLine(name);
  if (clean === "*") return "*all";
  return clean.startsWith("#") ? clean : `#${clean}`;
}

function formatMessageTime(ts: string): string {
  const clean = sanitizeLine(ts);
  const match = /(?:^|[T\s])(\d{2}:\d{2})(?::\d{2})?/.exec(clean);
  if (match?.[1]) return match[1];
  const parsed = Date.parse(clean);
  if (Number.isFinite(parsed)) {
    const date = new Date(parsed);
    const hh = String(date.getUTCHours()).padStart(2, "0");
    const mm = String(date.getUTCMinutes()).padStart(2, "0");
    return `${hh}:${mm}`;
  }
  return truncateWidth(clean, 5, "");
}

function sanitizeBody(text: string): string {
  return expandTabs(sanitizeText(text));
}

function sanitizeDraft(text: string | undefined): string {
  if (!text) return "";
  return expandTabs(sanitizeText(text)).replace(/\n+/g, " ");
}

function sanitizeDraftWithCursor(
  rawText: string | undefined,
  rawCursor: number | undefined,
): { draft: string; cursor: number } {
  if (!rawText) return { draft: "", cursor: 0 };
  const draft = sanitizeDraft(rawText);
  if (rawCursor === undefined) return { draft, cursor: draft.length };
  let split = Math.max(0, Math.min(rawText.length, Math.floor(rawCursor)));
  if (split > 0 && rawText[split - 1] === "\r" && rawText[split] === "\n") {
    split += 1;
  }
  const cursor = Math.min(draft.length, sanitizeDraft(rawText.slice(0, split)).length);
  return { draft, cursor };
}

function highlightLine(
  line: string,
  caps: TermCaps,
  mentions: ReadonlySet<string>,
  channelMentions: ReadonlySet<string>,
): string {
  if (!caps.color) return line;
  return line.replace(
    INLINE_TOKEN_RE,
    (full, mentionToken: string | undefined, tagToken: string | undefined) => {
      if (tagToken === "[done]") return style(caps, ["bold", "success"], tagToken);
      if (tagToken === "[stall]") return style(caps, ["bold", "warning"], tagToken);
      if (!mentionToken) return full;
      if (mentionToken.startsWith("@#")) {
        const bare = mentionToken.slice(2).toLowerCase();
        const isKnown =
          channelMentions.size === 0 || channelMentions.has(bare) || channelMentions.has(`#${bare}`);
        return style(caps, isKnown ? ["bold", "frost"] : "frost", mentionToken);
      }
      const bare = mentionToken.slice(1).toLowerCase();
      if (bare === "all") return style(caps, ["bold", "accent"], mentionToken);
      const isKnown = mentions.size === 0 || mentions.has(bare) || mentions.has(`@${bare}`);
      return style(caps, isKnown ? ["bold", "ember"] : "ember", mentionToken);
    },
  );
}

function renderHeaderBar(
  picture: Pick<SwarmBoardPicture, "title" | "headSeq" | "members">,
  caps: TermCaps,
  width: number,
): string {
  const titleText = sanitizeLine(picture.title) || "Swarm Board";
  const left = style(caps, "bold", titleText);
  const counts = formatCounts(picture.members, caps);
  const head = style(caps, "muted", `#${picture.headSeq}`);
  const right = `${counts}${style(caps, "muted", sep(caps))}${head}`;
  if (displayWidth(left) + displayWidth(right) + 2 <= width) {
    return spread(left, right, width, caps);
  }
  const compactRight = head;
  if (width >= 24) {
    return spread(`${left}  ${counts}`, compactRight, width, caps);
  }
  return spread(left, compactRight, width, caps);
}

function renderChannelTabs(
  channels: readonly SwarmBoardChannelView[],
  activeChannel: string,
  caps: TermCaps,
  width: number,
): string {
  const activeClean = sanitizeLine(activeChannel);
  const items: { key: string; text: string }[] = [];

  if (activeClean === "*" || (channels.length > 0 && !channels.some((c) => c.name === activeClean))) {
    const isActive = activeClean === "*";
    const label = activeClean === "*" ? "*all" : formatChannelName(activeClean);
    items.push({
      key: activeClean,
      text: isActive
        ? style(caps, ["bold", "ember", "highlight"], ` ${label} `)
        : style(caps, "muted", label),
    });
  }

  for (const channel of channels) {
    const isActive = channel.name === activeClean;
    const base = formatChannelName(channel.name);
    const unread =
      channel.unreadCount && channel.unreadCount > 0 ? ` (${channel.unreadCount})` : "";
    const archived = channel.archived
      ? width >= NARROW_COLUMNS
        ? " [archived]"
        : caps.unicode
          ? " ⊘"
          : " [arch]"
      : "";
    const raw = `${base}${unread}${archived}`;
    if (isActive) {
      items.push({
        key: channel.name,
        text: style(caps, ["bold", "ember", "highlight"], ` ${raw} `),
      });
    } else if (channel.archived) {
      items.push({
        key: channel.name,
        text: style(caps, ["muted", "dim"], raw),
      });
    } else {
      items.push({
        key: channel.name,
        text: style(caps, "muted", raw),
      });
    }
  }

  if (items.length === 0) return "";
  const activeIndex = Math.max(0, items.findIndex((item) => item.key === activeClean));
  const joiner = "  ";
  const joinerWidth = joiner.length;

  let first = 0;
  const span = (from: number, to: number): number => {
    let total = from > 0 ? 2 : 0;
    for (let i = from; i <= to; i += 1) {
      if (i > from) total += joinerWidth;
      total += displayWidth(items[i]!.text);
    }
    return total;
  };
  while (first < activeIndex && span(first, activeIndex) > width) {
    first += 1;
  }

  const prefix = first > 0 ? style(caps, "muted", caps.unicode ? "‹ " : "< ") : "";
  const bar = `${prefix}${items.slice(first).map((item) => item.text).join(joiner)}`;
  return fit(bar, width, caps);
}

function formatMemberDetail(member: SwarmBoardMemberView): string {
  const parts: string[] = [];
  if (member.state === "waiting" && member.parkedOn) {
    parts.push(`parked: ${sanitizeLine(member.parkedOn)}`);
  } else if (member.lastPostSeq !== undefined) {
    parts.push(`#${member.lastPostSeq}`);
  } else if (member.parkedOn) {
    parts.push(sanitizeLine(member.parkedOn));
  }
  if (member.workspaceBranch) {
    parts.push(sanitizeLine(member.workspaceBranch));
  }
  return parts.join(" · ");
}

function renderRosterPanel(
  members: readonly SwarmBoardMemberView[],
  caps: TermCaps,
  width: number,
  maxRows: number,
): string[] {
  if (members.length === 0) {
    return [fit(style(caps, "muted", "  (no swarm members)"), width, caps)];
  }
  const hasOverflow = members.length > maxRows;
  const shown = hasOverflow ? members.slice(0, Math.max(1, maxRows - 1)) : members;
  const memberByName = new Map(members.map((m) => [m.name, m]));
  const nameCol = Math.min(
    18,
    Math.max(8, ...shown.map((m) => displayWidth(sanitizeLine(m.name)))),
  );
  const modelCol = Math.min(
    18,
    Math.max(6, ...shown.map((m) => displayWidth(shortModel(m.model)))),
  );

  const lines = shown.map((member) => {
    const cleanName = sanitizeLine(member.name);
    const glyph = stateGlyph(caps, member.state);
    const nameColor = senderStyle(member.name, memberByName);
    const paddedName = fit(cleanName, nameCol, caps);
    const namePad = " ".repeat(Math.max(0, nameCol - displayWidth(paddedName)));
    const model = fit(shortModel(member.model), modelCol, caps);
    const modelPad = " ".repeat(Math.max(0, modelCol - displayWidth(model)));
    const detail = formatMemberDetail(member);
    const detailFormatted = detail
      ? style(caps, "muted", caps.unicode ? detail : detail.replaceAll(" · ", " | "))
      : "";
    const left = `${glyph} ${style(caps, member.role === "coordinator" ? ["bold", nameColor] : nameColor, paddedName)}${namePad}  ${style(caps, "muted", model)}${modelPad}`;
    return detailFormatted ? spread(left, detailFormatted, width, caps) : fit(left, width, caps);
  });

  if (hasOverflow) {
    const hidden = members.length - shown.length;
    lines.push(
      fit(
        style(caps, "muted", `  ${ellipsis(caps)} ${hidden} more member${hidden === 1 ? "" : "s"}`),
        width,
        caps,
      ),
    );
  }
  return lines;
}

function renderRosterStrip(
  members: readonly SwarmBoardMemberView[],
  caps: TermCaps,
  width: number,
): string {
  if (members.length === 0) return fit(style(caps, "muted", "(no members)"), width, caps);
  const memberByName = new Map(members.map((m) => [m.name, m]));
  const items = members.map((member) => {
    const name = sanitizeLine(member.name);
    const color = senderStyle(member.name, memberByName);
    return `${stateGlyph(caps, member.state)} ${style(caps, color, name)}`;
  });
  const joiner = "  ";
  const shown: string[] = [];
  let used = 0;
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i]!;
    const extra = (shown.length > 0 ? joiner.length : 0) + displayWidth(item);
    const remaining = items.length - i - 1;
    const reserve = remaining > 0 ? `  +${remaining}`.length : 0;
    if (shown.length > 0 && used + extra + reserve > width) {
      shown.push(style(caps, "muted", `+${items.length - i}`));
      break;
    }
    shown.push(item);
    used += extra;
  }
  return fit(shown.join(joiner), width, caps);
}

function shouldShowChannelBadge(
  activeChannel: string,
  messages: readonly SwarmBoardMessageView[],
): boolean {
  const activeClean = sanitizeLine(activeChannel);
  if (activeClean === "*") return true;
  if (messages.length === 0) return false;
  return messages.some((msg) => sanitizeLine(msg.channel) !== activeClean);
}

function renderMessageLines(
  messages: readonly SwarmBoardMessageView[],
  activeChannel: string,
  members: readonly SwarmBoardMemberView[],
  caps: TermCaps,
  width: number,
  isCompact: boolean,
): string[] {
  if (messages.length === 0) {
    const target = formatChannelName(activeChannel);
    return [fit(style(caps, "muted", `No messages on ${target} yet.`), width, caps)];
  }

  const memberByName = new Map(members.map((m) => [m.name, m]));
  const showChannel = shouldShowChannelBadge(activeChannel, messages);
  const out: string[] = [];

  for (const message of messages) {
    const seqText = `#${message.seq}`;
    const timeText = formatMessageTime(message.ts);
    const cleanChannel = sanitizeLine(message.channel);
    const channelText = showChannel ? ` ${formatChannelName(cleanChannel)}` : "";
    const cleanAgent = sanitizeLine(message.agent) || "unknown";
    const mentions = new Set(message.mentions.map((m) => sanitizeLine(m).toLowerCase()));
    const channelMentions = new Set(message.channelMentions.map((c) => sanitizeLine(c).toLowerCase()));

    const badgePlain = `${seqText} ${timeText}${channelText} ${cleanAgent}`;
    const agentColor = senderStyle(cleanAgent, memberByName);
    const badgeStyled = [
      style(caps, "muted", seqText),
      style(caps, "muted", timeText),
      ...(showChannel ? [style(caps, "frost", formatChannelName(cleanChannel))] : []),
      style(caps, ["bold", agentColor], cleanAgent),
    ].join(" ");

    const body = sanitizeBody(message.text);

    if (isCompact || width < NARROW_COLUMNS) {
      out.push(fit(badgeStyled, width, caps));
      const indent = width >= 12 ? "  " : "";
      const bodyWidth = Math.max(1, width - indent.length);
      const wrapped = wrapProse(body, bodyWidth).split("\n");
      for (const line of wrapped) {
        const styled = highlightLine(line, caps, mentions, channelMentions);
        out.push(fit(`${indent}${styled}`, width, caps));
      }
      continue;
    }

    const prefixWidth = displayWidth(badgePlain) + 2;
    const minBodyWidth = Math.max(16, Math.floor(width / 2));
    if (width - prefixWidth < minBodyWidth) {
      out.push(fit(badgeStyled, width, caps));
      const indent = "  ";
      const wrapped = wrapProse(body, Math.max(1, width - indent.length)).split("\n");
      for (const line of wrapped) {
        const styled = highlightLine(line, caps, mentions, channelMentions);
        out.push(fit(`${indent}${styled}`, width, caps));
      }
      continue;
    }

    const bodyWidth = Math.max(1, width - prefixWidth);
    const wrapped = wrapProse(body, bodyWidth).split("\n");
    const pad = " ".repeat(prefixWidth);
    for (let i = 0; i < wrapped.length; i += 1) {
      const styled = highlightLine(wrapped[i]!, caps, mentions, channelMentions);
      if (i === 0) {
        out.push(fit(`${badgeStyled}  ${styled}`, width, caps));
      } else {
        out.push(fit(`${pad}${styled}`, width, caps));
      }
    }
  }

  return out;
}

function renderRule(width: number, caps: TermCaps, rightLabel?: string): string {
  const ch = ruleChar(caps);
  if (!rightLabel) return style(caps, "muted", ch.repeat(Math.max(0, width)));
  const label = ` ${rightLabel} `;
  const labelWidth = displayWidth(label);
  if (labelWidth >= width) return fit(style(caps, "muted", rightLabel), width, caps);
  const leftLen = Math.max(0, width - labelWidth - 2);
  const rightLen = Math.max(0, width - leftLen - labelWidth);
  return fit(
    `${style(caps, "muted", ch.repeat(leftLen))}${style(caps, "warning", label)}${style(caps, "muted", ch.repeat(rightLen))}`,
    width,
    caps,
  );
}

function renderComposerLine(
  picture: Pick<SwarmBoardPicture, "activeChannel" | "draft" | "draftCursor" | "statusHint">,
  caps: TermCaps,
  width: number,
  rowIndex: number,
): { line: string; cursorRow: number; cursorCol: number } {
  const promptWidth = displayWidth(COMPOSER_PROMPT);
  const innerWidth = Math.max(0, width - promptWidth);
  const prompt = style(caps, "ember", COMPOSER_PROMPT);
  const { draft, cursor: rawCursor } = sanitizeDraftWithCursor(picture.draft, picture.draftCursor);

  if (draft === "") {
    const placeholder = sanitizeLine(
      picture.statusHint ?? `message ${formatChannelName(picture.activeChannel)}`,
    );
    const line = fit(`${prompt}${style(caps, "muted", placeholder)}`, width, caps);
    return {
      line,
      cursorRow: rowIndex,
      cursorCol: Math.min(Math.max(0, width - 1), promptWidth),
    };
  }

  const allGraphemes = graphemes(draft);

  let cursorIndex = 0;
  let utf16Pos = 0;
  for (let i = 0; i < allGraphemes.length; i += 1) {
    const g = allGraphemes[i]!;
    if (utf16Pos >= rawCursor) break;
    utf16Pos += g.length;
    cursorIndex = i + 1;
  }

  const widths = allGraphemes.map((g) => graphemeWidth(g));
  let start = 0;
  let usedToCursor = 0;
  for (let i = 0; i < cursorIndex; i += 1) usedToCursor += widths[i]!;
  while (start < cursorIndex && usedToCursor >= Math.max(1, innerWidth)) {
    usedToCursor -= widths[start]!;
    start += 1;
  }

  let visible = "";
  let used = 0;
  for (let i = start; i < allGraphemes.length; i += 1) {
    const w = widths[i]!;
    if (used + w > innerWidth) break;
    visible += allGraphemes[i]!;
    used += w;
  }

  const line = fit(`${prompt}${visible}`, width, caps);
  const cursorCol = Math.min(Math.max(0, width - 1), promptWidth + Math.max(0, usedToCursor));
  return { line, cursorRow: rowIndex, cursorCol };
}

function renderKeyFooter(caps: TermCaps, width: number): string {
  const arrow = caps.unicode ? "↑/↓" : "Up/Dn";
  const keys = [
    "Alt-S/Esc back",
    "Tab channel",
    `${arrow} scroll`,
    "Enter post",
    "Ctrl-T agents",
  ];
  const joiner = sep(caps);
  while (keys.length > 2 && displayWidth(keys.join(joiner)) > width) {
    keys.pop();
  }
  return fit(style(caps, "muted", keys.join(joiner)), width, caps);
}

export function renderSwarmBoardScreen(
  picture: SwarmBoardPicture,
  caps: TermCaps,
  cols: number,
  rows: number,
): SwarmBoardScreenResult {
  const width = Math.max(0, Math.floor(cols));
  const height = Math.max(0, Math.floor(rows));
  if (width === 0 || height === 0) {
    return { lines: [], maxScroll: 0 };
  }

  const isWide = width >= NARROW_COLUMNS && height >= SHORT_ROWS;
  const headerLines: string[] = [];

  headerLines.push(renderHeaderBar(picture, caps, width));

  if (height >= 5 && (picture.channels.length > 0 || picture.activeChannel === "*")) {
    const tabLine = renderChannelTabs(picture.channels, picture.activeChannel, caps, width);
    if (tabLine) headerLines.push(tabLine);
  }

  if (isWide) {
    headerLines.push(renderRule(width, caps));
    const maxRosterRows = Math.max(
      MIN_ROSTER_ROWS,
      Math.min(MAX_ROSTER_ROWS, Math.floor(height / 4)),
    );
    headerLines.push(...renderRosterPanel(picture.members, caps, width, maxRosterRows));
    headerLines.push(renderRule(width, caps));
  } else if (height >= 7) {
    headerLines.push(renderRosterStrip(picture.members, caps, width));
    if (height >= 10) {
      headerLines.push(renderRule(width, caps));
    }
  }

  const showFooterRule = height >= 8;
  const showFooterKeys = height >= 3;
  const showComposer = height >= 2;
  const footerHeight = (showFooterRule ? 1 : 0) + (showComposer ? 1 : 0) + (showFooterKeys ? 1 : 0);

  const feedLines = renderMessageLines(
    picture.messages,
    picture.activeChannel,
    picture.members,
    caps,
    width,
    !isWide,
  );

  const bodyHeight = Math.max(0, height - headerLines.length - footerHeight);
  const maxScroll = bodyHeight > 0 ? Math.max(0, feedLines.length - bodyHeight) : 0;
  const requestedScroll = Number.isFinite(picture.scroll) ? Math.floor(picture.scroll) : 0;
  const scroll = Math.max(0, Math.min(requestedScroll, maxScroll));

  const end = feedLines.length - scroll;
  const start = Math.max(0, end - bodyHeight);
  const visibleFeed = bodyHeight > 0 ? feedLines.slice(start, end) : [];

  const lines: string[] = [...headerLines, ...visibleFeed];
  while (lines.length < headerLines.length + bodyHeight) {
    lines.push("");
  }

  if (showFooterRule) {
    const scrollHint =
      scroll > 0
        ? `${caps.unicode ? "↓" : "v"} ${scroll} newer line${scroll === 1 ? "" : "s"}`
        : picture.statusHint && sanitizeDraft(picture.draft) !== ""
          ? sanitizeLine(picture.statusHint)
          : undefined;
    lines.push(renderRule(width, caps, scrollHint));
  }

  let cursorRow: number | undefined;
  let cursorCol: number | undefined;
  if (showComposer) {
    const composer = renderComposerLine(picture, caps, width, lines.length);
    lines.push(composer.line);
    cursorRow = composer.cursorRow;
    cursorCol = composer.cursorCol;
  }

  if (showFooterKeys) {
    lines.push(renderKeyFooter(caps, width));
  }

  const fitted = lines.slice(0, height).map((line) => fit(line, width, caps));
  while (fitted.length < height) fitted.push("");

  return {
    lines: fitted,
    maxScroll,
    ...(cursorRow !== undefined && cursorRow < height ? { cursorRow, cursorCol } : {}),
  };
}

export function renderSwarmBoardInline(
  picture: Omit<SwarmBoardPicture, "scroll">,
  caps: TermCaps,
  cols?: number,
): string {
  const width =
    cols !== undefined
      ? Math.max(1, Math.floor(cols))
      : caps.isTTY
        ? Math.max(20, caps.columns - 1)
        : DEFAULT_INLINE_WIDTH;

  const lines: string[] = [];
  const titleText = sanitizeLine(picture.title) || "Swarm Board";
  const channelLabel = formatChannelName(picture.activeChannel);
  const headerLeft = `${style(caps, "bold", titleText)}${style(caps, "muted", sep(caps))}${style(caps, "frost", channelLabel)}`;
  const headerRight = `${formatCounts(picture.members, caps)}${style(caps, "muted", sep(caps))}${style(caps, "muted", `#${picture.headSeq}`)}`;
  lines.push(spread(headerLeft, headerRight, width, caps));

  if (picture.channels.length > 0) {
    lines.push(renderChannelTabs(picture.channels, picture.activeChannel, caps, width));
  }
  if (picture.members.length > 0) {
    lines.push(renderRosterStrip(picture.members, caps, width));
  }

  lines.push(renderRule(width, caps));
  lines.push(
    ...renderMessageLines(
      picture.messages,
      picture.activeChannel,
      picture.members,
      caps,
      width,
      width < NARROW_COLUMNS,
    ),
  );

  if (picture.statusHint) {
    lines.push(fit(style(caps, "muted", sanitizeLine(picture.statusHint)), width, caps));
  }

  return lines.map((line) => fit(line, width, caps)).join("\n");
}

export function renderSwarmStatus(
  picture: Pick<SwarmBoardPicture, "title" | "headSeq" | "members" | "channels">,
  caps: TermCaps,
): string {
  const titleText = sanitizeLine(picture.title) || "Swarm Board";
  const lines: string[] = [
    `${style(caps, "bold", titleText)}${style(caps, "muted", sep(caps))}${formatCounts(picture.members, caps)}${style(caps, "muted", sep(caps))}${style(caps, "muted", `board #${picture.headSeq}`)}`,
  ];

  lines.push(style(caps, "bold", `Members (${picture.members.length}):`));
  if (picture.members.length === 0) {
    lines.push(style(caps, "muted", "  (none)"));
  } else {
    const memberByName = new Map(picture.members.map((m) => [m.name, m]));
    for (const member of picture.members) {
      const cleanName = sanitizeLine(member.name);
      const nameColor = senderStyle(member.name, memberByName);
      const meta: string[] = [member.role];
      const model = shortModel(member.model);
      if (model) meta.push(model);
      const lane = sanitizeLine(member.lane);
      if (lane) meta.push(lane);
      const detail = formatMemberDetail(member);
      if (detail) meta.push(caps.unicode ? detail : detail.replaceAll(" · ", " | "));
      if (member.channels.length > 0) {
        meta.push(member.channels.map(formatChannelName).join(", "));
      }
      lines.push(
        `  ${stateGlyph(caps, member.state)} ${style(caps, member.role === "coordinator" ? ["bold", nameColor] : nameColor, cleanName)}  ${style(caps, "muted", meta.join(sep(caps)))}`,
      );
    }
  }

  lines.push(style(caps, "bold", `Channels (${picture.channels.length}):`));
  if (picture.channels.length === 0) {
    lines.push(style(caps, "muted", "  (none)"));
  } else {
    for (const channel of picture.channels) {
      const name = formatChannelName(channel.name);
      const badges: string[] = [];
      if (channel.archived) badges.push("[archived]");
      if (channel.unreadCount && channel.unreadCount > 0) {
        badges.push(`${channel.unreadCount} unread`);
      }
      badges.push(
        `${channel.subscriberCount} sub${channel.subscriberCount === 1 ? "" : "s"}`,
      );
      const topic = sanitizeLine(channel.topic);
      const nameStyled = channel.archived
        ? style(caps, ["muted", "dim"], name)
        : style(caps, "frost", name);
      const rest = [...badges, ...(topic ? [topic] : [])].join(sep(caps));
      lines.push(`  ${nameStyled}${style(caps, "muted", sep(caps))}${style(caps, "muted", rest)}`);
    }
  }

  return lines.join("\n");
}
