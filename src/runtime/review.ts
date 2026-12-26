import { execFileSync } from "node:child_process";
import { style, type TermCaps } from "../cli/ui/caps.js";
import { describeLane, listOtherProviders } from "./second-opinion.js";

export type ReviewLens = "correctness" | "security";
export type ReviewSeverity = "CRITICAL" | "HIGH" | "MEDIUM" | "LOW";

export const DEFAULT_REVIEW_MAX_BYTES = 64_000;
const LINE_MERGE_DISTANCE = 8;

const SEVERITY_RANK: Readonly<Record<ReviewSeverity, number>> = {
  CRITICAL: 0,
  HIGH: 1,
  MEDIUM: 2,
  LOW: 3,
};

const LENS_TITLES: Readonly<Record<ReviewLens, string>> = {
  correctness: "Correctness & Edge Cases",
  security: "Security & Robustness",
};

const LENS_FOCUS: Readonly<Record<ReviewLens, string>> = {
  correctness:
    "concrete bugs, logic errors, regressions, off-by-one/boundary mistakes, broken contracts, and missing edge cases",
  security:
    "security vulnerabilities (injection, auth/permission bypass, path traversal, secret exposure), concurrency/race conditions, error-handling gaps, resource leaks, and violated invariants",
};

const LENSES: readonly ReviewLens[] = ["correctness", "security"];

const INVALID_REF_PATTERN = /^-|[\s\0]/;

export interface CollectReviewDiffOptions {
  projectRoot: string;
  base?: string;
  staged?: boolean;
  maxBytes?: number;
}

export interface ReviewDiff {
  label: string;
  files: string[];
  stats: string;
  diffText: string;
  truncated: boolean;
  isEmpty: boolean;
}

export interface ReviewerSpec {
  id: string;
  lane: string;
  label: string;
  lens: ReviewLens;
  lensTitle: string;
}

export interface PickReviewersOptions {
  activeLane: string;
  availableLanes: readonly string[];
  requestedLanes?: readonly string[];
}

export interface ReviewFinding {
  severity: ReviewSeverity;
  file: string;
  line: number;
  title: string;
  explanation: string;
  reviewer: string;
}

export interface ReviewerResult {
  reviewer: ReviewerSpec;
  rawReport: string;
  status: "done" | "failed" | "stopped";
  error?: string;
}

export interface SynthesizedFinding {
  severity: ReviewSeverity;
  file: string;
  line: number;
  title: string;
  explanation: string;
  reviewers: string[];
  votes: number;
  consensus: boolean;
}

export interface ReviewerSummary {
  id: string;
  label: string;
  lane: string;
  lens: ReviewLens;
  status: "done" | "failed" | "stopped";
  findingCount: number;
  error?: string;
}

export interface ReviewCounts {
  critical: number;
  high: number;
  medium: number;
  low: number;
  total: number;
  consensus: number;
}

export interface SynthesizedReview {
  diffLabel?: string;
  diffFiles?: string[];
  truncated?: boolean;
  totalReviewers: number;
  completedReviewers: number;
  reviewerSummaries: ReviewerSummary[];
  findings: SynthesizedFinding[];
  consensusFindings: SynthesizedFinding[];
  singleFindings: SynthesizedFinding[];
  counts: ReviewCounts;
}

function runGit(projectRoot: string, args: readonly string[], maxBuffer = 16 * 1024 * 1024): string {
  return execFileSync("git", ["-c", "core.fsmonitor=false", ...args], {
    cwd: projectRoot,
    encoding: "utf8",
    maxBuffer,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function hasGitRef(projectRoot: string, ref: string): boolean {
  try {
    runGit(projectRoot, ["rev-parse", "--verify", "--quiet", "--end-of-options", ref]);
    return true;
  } catch {
    return false;
  }
}

function assertValidRef(projectRoot: string, ref: string): void {
  const trimmed = ref.trim();
  if (!trimmed || INVALID_REF_PATTERN.test(trimmed)) {
    throw new Error(`Invalid git base ref: "${ref}"`);
  }
  if (!hasGitRef(projectRoot, `${trimmed}^{commit}`)) {
    throw new Error(`Git ref not found: "${trimmed}"`);
  }
}

function truncateUtf8(text: string, maxBytes: number): { text: string; truncated: boolean } {
  const bytes = Buffer.byteLength(text, "utf8");
  if (bytes <= maxBytes) return { text, truncated: false };
  const buf = Buffer.from(text, "utf8");
  let end = Math.max(0, maxBytes);
  // Avoid splitting a multi-byte UTF-8 character (continuation bytes match 10xxxxxx).
  while (end > 0 && end < buf.length && (buf[end]! & 0xc0) === 0x80) {
    end -= 1;
  }
  const sliced = buf.subarray(0, end).toString("utf8");
  const lastNewline = sliced.lastIndexOf("\n");
  const clean = lastNewline >= sliced.length * 0.5 ? sliced.slice(0, lastNewline + 1) : sliced;
  return { text: clean, truncated: true };
}

function readDiff(
  projectRoot: string,
  label: string,
  diffArgs: readonly string[],
  maxBytes: number,
): ReviewDiff {
  const maxBuffer = Math.max(16 * 1024 * 1024, maxBytes * 2);
  const rawDiff = runGit(projectRoot, ["diff", ...diffArgs], maxBuffer);
  const rawFiles = runGit(projectRoot, ["diff", "--name-only", ...diffArgs], maxBuffer);
  const rawStats = runGit(projectRoot, ["diff", "--stat", ...diffArgs], maxBuffer);
  const files = rawFiles
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  const stats = rawStats.trim();
  const { text: diffText, truncated } = truncateUtf8(rawDiff, maxBytes);
  return {
    label,
    files,
    stats,
    diffText,
    truncated,
    isEmpty: rawDiff.trim().length === 0 && files.length === 0,
  };
}

export function collectReviewDiff({
  projectRoot,
  base,
  staged = false,
  maxBytes = DEFAULT_REVIEW_MAX_BYTES,
}: CollectReviewDiffOptions): ReviewDiff {
  if (base !== undefined && staged) {
    throw new Error("Cannot combine --staged with an explicit base ref.");
  }
  try {
    runGit(projectRoot, ["rev-parse", "--show-toplevel"]);
  } catch {
    throw new Error(`Not a git repository: ${projectRoot}`);
  }
  if (staged) {
    return readDiff(projectRoot, "staged changes", ["--cached", "--"], maxBytes);
  }
  if (base !== undefined) {
    const trimmed = base.trim();
    assertValidRef(projectRoot, trimmed);
    return readDiff(
      projectRoot,
      `${trimmed}...HEAD`,
      ["--end-of-options", `${trimmed}...HEAD`, "--"],
      maxBytes,
    );
  }
  if (!hasGitRef(projectRoot, "HEAD")) {
    return readDiff(projectRoot, "staged changes", ["--cached", "--"], maxBytes);
  }
  const working = readDiff(projectRoot, "working tree + staged changes", ["HEAD", "--"], maxBytes);
  if (!working.isEmpty) return working;
  if (hasGitRef(projectRoot, "HEAD~1")) {
    return readDiff(
      projectRoot,
      "last commit (HEAD~1..HEAD)",
      ["HEAD~1..HEAD", "--"],
      maxBytes,
    );
  }
  return working;
}

function makeReviewer(index: number, lane: string, lens: ReviewLens): ReviewerSpec {
  const baseLabel = describeLane(lane);
  return {
    id: `reviewer-${index + 1}`,
    lane,
    label: `${baseLabel} · ${lens}`,
    lens,
    lensTitle: LENS_TITLES[lens],
  };
}

export function pickReviewers({
  activeLane,
  availableLanes,
  requestedLanes,
}: PickReviewersOptions): ReviewerSpec[] {
  const explicit = (requestedLanes ?? []).map((lane) => lane.trim()).filter(Boolean);
  if (explicit.length === 1) {
    const lane = explicit[0]!;
    return [makeReviewer(0, lane, "correctness"), makeReviewer(1, lane, "security")];
  }
  if (explicit.length >= 2) {
    return explicit.map((lane, index) => makeReviewer(index, lane, LENSES[index % LENSES.length]!));
  }
  const others = listOtherProviders(availableLanes, activeLane);
  if (others.length > 0) {
    return [
      makeReviewer(0, activeLane, "correctness"),
      makeReviewer(1, others[0]!, "security"),
    ];
  }
  return [
    makeReviewer(0, activeLane, "correctness"),
    makeReviewer(1, activeLane, "security"),
  ];
}

export function buildReviewerPrompt({
  diff,
  lens,
  reviewerLabel,
}: {
  diff: ReviewDiff;
  lens: ReviewLens;
  reviewerLabel: string;
}): string {
  const fileList =
    diff.files.length > 0 ? diff.files.join(", ") : "(none listed)";
  const truncationNote = diff.truncated
    ? "\nNote: the diff above was truncated due to size. Use read_file/grep to inspect truncated files if needed."
    : "";
  return [
    `You are an adversarial read-only code reviewer (${reviewerLabel}).`,
    `Primary lens: ${LENS_TITLES[lens]} — hunt aggressively for ${LENS_FOCUS[lens]}.`,
    "",
    "Rules:",
    "- Report ONLY concrete, real issues backed by exact `path:line` evidence.",
    "- Zero style nitpicks, formatting suggestions, or speculative hypotheticals.",
    "- You may use read-only tools (read_file, grep, glob) to inspect surrounding context, but do not edit files or run commands.",
    "- Output one finding per line using this exact format:",
    "  SEVERITY | path:line | title — explanation",
    "  where SEVERITY is CRITICAL, HIGH, MEDIUM, or LOW.",
    "- If there are no concrete issues, output exactly: NO_ISSUES",
    "",
    `Scope: ${diff.label}`,
    `Files (${diff.files.length}): ${fileList}`,
    ...(diff.stats ? ["", "Stats:", diff.stats] : []),
    "",
    "```diff",
    diff.diffText.trimEnd(),
    "```",
    truncationNote,
  ]
    .filter((line, index, all) => !(line === "" && all[index - 1] === ""))
    .join("\n")
    .trim();
}

function normalizeFilePath(raw: string): string {
  return raw
    .trim()
    .replace(/^[`'"]+|[`'",;:]+$/g, "")
    .replace(/^(?:\.\/)+/, "")
    .replace(/^[ab]\//, "");
}

function splitTitleAndExplanation(raw: string): { title: string; explanation: string } {
  const cleaned = raw.trim().replace(/^\*{1,2}(.+?)\*{1,2}$/, "$1").trim();
  const match = /\s+[—–-]\s+/.exec(cleaned);
  if (!match) return { title: cleaned, explanation: "" };
  const title = cleaned.slice(0, match.index).replace(/\*{1,2}/g, "").trim();
  const explanation = cleaned.slice(match.index + match[0].length).trim();
  return { title, explanation };
}

const PRIMARY_FINDING_RE =
  /^(?:[-*+]\s+|\d+\.\s+)?(?:\*{1,2}|\[)?(CRITICAL|HIGH|MEDIUM|LOW)(?:\*{1,2}|\])?\s*\|\s*`?([^\s|`]+?):(\d+)(?:-\d+)?`?\s*\|\s*(.+)$/i;

const FALLBACK_SEVERITY_RE =
  /(?:^|[\s(*\[]+)(?:\*{1,2}|\[)?(CRITICAL|HIGH|MEDIUM|LOW)(?:\*{1,2}|\])?(?=[\s:)\]*—–-])/i;

const FALLBACK_LOCATION_RE =
  /`?((?:[a-zA-Z0-9_./-]+\/)?[a-zA-Z0-9_.-]+\.[a-zA-Z0-9_]+):(\d+)(?:-\d+)?`?/;

function parseFallbackLine(line: string, reviewerLabel: string): ReviewFinding | undefined {
  const trimmed = line.trim();
  if (!/^[-*+]\s+|^\d+\.\s+/.test(trimmed)) return undefined;
  const sevMatch = FALLBACK_SEVERITY_RE.exec(trimmed);
  const locMatch = FALLBACK_LOCATION_RE.exec(trimmed);
  if (!sevMatch || !locMatch) return undefined;
  const severity = sevMatch[1]!.toUpperCase() as ReviewSeverity;
  const file = normalizeFilePath(locMatch[1]!);
  const lineNumber = Number.parseInt(locMatch[2]!, 10);
  if (!file || !Number.isFinite(lineNumber) || lineNumber <= 0) return undefined;
  let rest = trimmed
    .replace(/^(?:[-*+]\s+|\d+\.\s+)/, "")
    .replace(sevMatch[0], " ")
    .replace(locMatch[0], " ")
    .replace(/^[\s:|—–\-•,()]+/, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!rest) rest = `${severity} issue at ${file}:${lineNumber}`;
  const { title, explanation } = splitTitleAndExplanation(rest);
  return { severity, file, line: lineNumber, title, explanation, reviewer: reviewerLabel };
}

export function parseReviewFindings(rawReport: string, reviewerLabel: string): ReviewFinding[] {
  const stripped = rawReport
    .replace(/```[\s\S]*?```/g, (block) => {
      const inner = block.replace(/^```[^\n]*\n?/, "").replace(/\n?```$/, "").trim();
      return inner;
    })
    .trim();
  if (!stripped || /^NO_ISSUES\b[.!]*$/i.test(stripped)) return [];

  const findings: ReviewFinding[] = [];
  for (const rawLine of stripped.split("\n")) {
    const line = rawLine.trim();
    if (!line || /^NO_ISSUES\b[.!]*$/i.test(line)) continue;
    const primary = PRIMARY_FINDING_RE.exec(line);
    if (primary) {
      const severity = primary[1]!.toUpperCase() as ReviewSeverity;
      const file = normalizeFilePath(primary[2]!);
      const lineNumber = Number.parseInt(primary[3]!, 10);
      const { title, explanation } = splitTitleAndExplanation(primary[4]!);
      if (file && Number.isFinite(lineNumber) && lineNumber > 0 && title) {
        findings.push({
          severity,
          file,
          line: lineNumber,
          title,
          explanation,
          reviewer: reviewerLabel,
        });
      }
      continue;
    }
    const fallback = parseFallbackLine(line, reviewerLabel);
    if (fallback) findings.push(fallback);
  }
  return findings;
}

export function synthesizeReview(
  reviewerResults: readonly ReviewerResult[],
  meta: { diffLabel?: string; diffFiles?: string[]; truncated?: boolean } = {},
): SynthesizedReview {
  const reviewerSummaries: ReviewerSummary[] = [];
  const allFindings: ReviewFinding[] = [];

  for (const result of reviewerResults) {
    const parsed =
      result.status === "done"
        ? parseReviewFindings(result.rawReport, result.reviewer.label)
        : [];
    allFindings.push(...parsed);
    reviewerSummaries.push({
      id: result.reviewer.id,
      label: result.reviewer.label,
      lane: result.reviewer.lane,
      lens: result.reviewer.lens,
      status: result.status,
      findingCount: parsed.length,
      ...(result.error ? { error: result.error } : {}),
    });
  }

  const clusters: SynthesizedFinding[] = [];
  for (const finding of allFindings) {
    const match = clusters.find(
      (cluster) =>
        cluster.file === finding.file &&
        Math.abs(cluster.line - finding.line) <= LINE_MERGE_DISTANCE &&
        !cluster.reviewers.includes(finding.reviewer),
    );
    if (!match) {
      clusters.push({
        severity: finding.severity,
        file: finding.file,
        line: finding.line,
        title: finding.title,
        explanation: finding.explanation,
        reviewers: [finding.reviewer],
        votes: 1,
        consensus: false,
      });
      continue;
    }
    if (SEVERITY_RANK[finding.severity] < SEVERITY_RANK[match.severity]) {
      match.severity = finding.severity;
      match.title = finding.title;
      match.line = finding.line;
    }
    if (
      finding.explanation &&
      !match.explanation.toLowerCase().includes(finding.explanation.toLowerCase())
    ) {
      match.explanation = match.explanation
        ? `${match.explanation} | ${finding.explanation}`
        : finding.explanation;
    }
    match.reviewers.push(finding.reviewer);
    match.votes = match.reviewers.length;
    match.consensus = match.votes >= 2;
  }

  clusters.sort(
    (a, b) =>
      SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity] ||
      b.votes - a.votes ||
      a.file.localeCompare(b.file) ||
      a.line - b.line,
  );

  const consensusFindings = clusters.filter((item) => item.consensus);
  const singleFindings = clusters.filter((item) => !item.consensus);
  const counts: ReviewCounts = {
    critical: clusters.filter((f) => f.severity === "CRITICAL").length,
    high: clusters.filter((f) => f.severity === "HIGH").length,
    medium: clusters.filter((f) => f.severity === "MEDIUM").length,
    low: clusters.filter((f) => f.severity === "LOW").length,
    total: clusters.length,
    consensus: consensusFindings.length,
  };

  return {
    ...meta,
    totalReviewers: reviewerResults.length,
    completedReviewers: reviewerResults.filter((r) => r.status === "done").length,
    reviewerSummaries,
    findings: clusters,
    consensusFindings,
    singleFindings,
    counts,
  };
}

function severityStyle(severity: ReviewSeverity): "error" | "warning" | "accent" | "muted" {
  switch (severity) {
    case "CRITICAL":
    case "HIGH":
      return "error";
    case "MEDIUM":
      return "warning";
    case "LOW":
      return "muted";
  }
}

function formatFindingLines(
  finding: SynthesizedFinding,
  totalReviewers: number,
  caps: Pick<TermCaps, "color" | "theme" | "unicode">,
): string[] {
  const badge = style(caps, [severityStyle(finding.severity), "bold"], `[${finding.severity}]`);
  const voteTag = finding.consensus
    ? ` ${style(caps, ["success", "bold"], `[${finding.votes}/${totalReviewers}]`)}`
    : "";
  const location = style(caps, "code", `${finding.file}:${finding.line}`);
  const header = `  ${badge}${voteTag} ${location} — ${style(caps, "bold", finding.title)}`;
  const lines = [header];
  if (finding.explanation) {
    lines.push(`    ${finding.explanation}`);
  }
  lines.push(`    ${style(caps, "muted", `reported by: ${finding.reviewers.join(", ")}`)}`);
  return lines;
}

export function formatReviewReport(
  synthesized: SynthesizedReview,
  caps: Pick<TermCaps, "color" | "theme" | "unicode">,
): string {
  const rule = caps.unicode ? "─" : "-";
  const headerLine = [
    style(caps, "bold", "Adversarial Review"),
    synthesized.diffLabel ? `— ${synthesized.diffLabel}` : "",
    synthesized.diffFiles ? `(${synthesized.diffFiles.length} file${synthesized.diffFiles.length === 1 ? "" : "s"})` : "",
    synthesized.truncated ? style(caps, "warning", "[truncated]") : "",
  ]
    .filter(Boolean)
    .join(" ");

  const lines: string[] = [headerLine, style(caps, "muted", rule.repeat(60))];
  lines.push(style(caps, "bold", "Reviewers:"));
  for (const reviewer of synthesized.reviewerSummaries) {
    const statusText =
      reviewer.status === "done"
        ? `${reviewer.findingCount} finding${reviewer.findingCount === 1 ? "" : "s"}`
        : `${reviewer.status}${reviewer.error ? `: ${reviewer.error}` : ""}`;
    lines.push(`  - ${reviewer.label} (${statusText})`);
  }
  lines.push("");

  if (synthesized.findings.length === 0) {
    lines.push(style(caps, "success", "No concrete issues found (NO_ISSUES)."));
  } else {
    if (synthesized.consensusFindings.length > 0) {
      lines.push(
        style(
          caps,
          ["success", "bold"],
          `Consensus (${synthesized.consensusFindings.length})`,
        ),
      );
      for (const finding of synthesized.consensusFindings) {
        lines.push(...formatFindingLines(finding, synthesized.totalReviewers, caps));
      }
      lines.push("");
    }
    if (synthesized.singleFindings.length > 0) {
      lines.push(
        style(
          caps,
          "bold",
          `Single-Reviewer Findings (${synthesized.singleFindings.length})`,
        ),
      );
      for (const finding of synthesized.singleFindings) {
        lines.push(...formatFindingLines(finding, synthesized.totalReviewers, caps));
      }
      lines.push("");
    }
  }

  const { counts } = synthesized;
  lines.push(
    style(
      caps,
      "muted",
      `Summary: ${counts.total} total (${counts.consensus} consensus) | CRITICAL: ${counts.critical}, HIGH: ${counts.high}, MEDIUM: ${counts.medium}, LOW: ${counts.low}`,
    ),
  );
  return lines.join("\n");
}
