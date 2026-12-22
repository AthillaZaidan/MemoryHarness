import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { AnthropicAdapter } from "../src/api-lane/adapters/anthropic.js";
import { CacheSimAdapter, type ScriptedResponderResult } from "../src/api-lane/adapters/cache-sim.js";
import { createWiredApiLane, getSessionServices, type WiredApiLane, type WiredApiLaneOptions } from "../src/api-lane/factory.js";
import { AllowAllPermissionPolicy } from "../src/core/permissions.js";
import { loadPricingTable } from "../src/core/telemetry.js";
import type { AdapterRequest, LaneEvent, SessionRecord, ToolCall } from "../src/core/types.js";
import { findPairingErrors } from "./support/fakes.js";

let baseDir: string;
let root: string;
let wired: WiredApiLane;
let requests: AdapterRequest[];

const uses = (...calls: [string, Record<string, unknown>][]): ScriptedResponderResult => ({
  stopReason: "tool_use",
  text: "",
  toolCalls: calls.map(([name, args], index): ToolCall => ({ id: `${name}_${index}`, name, args })),
  outputTokens: 20,
});
const says = (text: string): ScriptedResponderResult => ({ stopReason: "end_turn", text });

function wire(
  script: ScriptedResponderResult[],
  options: Partial<WiredApiLaneOptions> = {},
): WiredApiLane {
  requests = [];
  wired = createWiredApiLane({
    projectRoot: root,
    baseDir: path.join(baseDir, "home"),
    sessionId: "s",
    permissions: new AllowAllPermissionPolicy(),
    clock: { now: () => 1_800_000_000_000 },
    systemPrompt: "system ".repeat(500),
    foldThresholdTokens: 0,
    ...options,
    adapter: new CacheSimAdapter({
      responder: (request) => {
        expect(findPairingErrors(request.nodes)).toEqual([]);
        requests.push(request);
        const step = script.shift();
        if (!step) throw new Error("Script exhausted");
        const id = `r${requests.length}`;
        const toolCalls = step.toolCalls?.map((call) => ({ ...call, id: `${id}_${call.id}` }));
        return { ...step, toolCalls, rawProviderBlocks: [{ text: step.text, toolCalls }] };
      },
    }),
  });
  return wired;
}

async function run(text = "do it"): Promise<LaneEvent[]> {
  const events: LaneEvent[] = [];
  for await (const event of wired.lane.runTurn({ text })) events.push(event);
  expect(events.filter((event) => event.type === "error")).toEqual([]);
  return events;
}

const results = (events: LaneEvent[]) =>
  events.flatMap((event) => (event.type === "tool_result" ? [event.toolResult] : []));
const records = <K extends SessionRecord["kind"]>(kind: K) =>
  wired.store
    .getRecords()
    .filter((r): r is Extract<SessionRecord, { kind: K }> => r.kind === kind);
const outputFiles = () => readdirSync(path.join(wired.store.sessionDir, "outputs")).sort();
const git = (...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], {
    cwd: root,
    stdio: "ignore",
  });

beforeEach(() => {
  baseDir = mkdtempSync(path.join(tmpdir(), "mh-factory-"));
  root = path.join(baseDir, "work");
  mkdirSync(root);
  writeFileSync(path.join(root, "a.txt"), "alpha\n");
});

afterEach(async () => {
  await wired.store.close();
  rmSync(baseDir, { recursive: true, force: true });
});

describe("git workspace", () => {
  beforeEach(() => {
    git("init", "-q");
    git("add", "a.txt");
    git("commit", "-qm", "init");
  });

  test("spills large shell output once and recalls it through unfold", async () => {
    wire([
      uses(["run_shell", { command: "seq 1 9000; echo NEEDLE; exit 3" }]),
      uses(["unfold", { ref: "out_1", pattern: "needle" }]),
      says("found"),
    ]);
    const [spilled, recalled] = results(await run());
    expect(spilled).toMatchObject({ artifactRefs: ["out_1"], exitCode: 3, isError: true });
    expect(spilled!.content).toContain("[out_1] run_shell");
    expect(Buffer.byteLength(spilled!.content)).toBeLessThanOrEqual(8 * 1024);
    expect(recalled!.content).toContain("L9001: NEEDLE");
    expect(outputFiles()).toEqual(["out_1.txt"]);
    expect(records("artifact_register")).toMatchObject([
      { ref: "out_1", tool: "run_shell", exitCode: 3, previewSent: spilled!.content },
    ]);
  });

  test("keeps sibling captures distinct and removes inlined ones", async () => {
    const dump = (letter: string) => `yes ${letter} | head -n 12000`;
    writeFileSync(path.join(root, "big.txt"), "file line ".repeat(3_000));
    wire([
      uses(
        ["read_file", { path: "big.txt" }],
        ["run_shell", { command: "echo small" }],
        ["run_shell", { command: dump("b") }],
        ["run_shell", { command: dump("c") }],
      ),
      says("ok"),
    ]);
    const spilled = results(await run());
    expect(spilled.map((result) => result.artifactRefs)).toEqual([
      ["out_1"],
      undefined,
      ["out_2"],
      ["out_3"],
    ]);
    expect(outputFiles()).toEqual(["out_1.txt", "out_2.txt", "out_3.txt"]);
    expect(await wired.artifacts.readViewText("out_1")).toStartWith("file line");
    expect(await wired.artifacts.readViewText("out_2")).toStartWith("b\n");
    expect(await wired.artifacts.readViewText("out_3")).toStartWith("c\n");
  });

  test("carries the first line number of a read into its result", async () => {
    writeFileSync(path.join(root, "n.txt"), "1\n2\n3\n");
    wire([
      uses(["read_file", { path: "n.txt", startLine: 2 }], ["run_shell", { command: "echo x" }]),
      says("ok"),
    ]);
    const [read, shell] = results(await run());
    expect(read).toMatchObject({ content: "2\n3", startLine: 2 });
    expect(shell).not.toHaveProperty("startLine");
  });

  test("bounds reads and searches by default", async () => {
    writeFileSync(path.join(root, "big.txt"), "file line\n".repeat(3_000));
    wire([
      uses(["read_file", { path: "big.txt" }], ["grep", { pattern: "file line" }]),
      says("ok"),
    ]);
    const [read, grep] = results(await run());
    expect(read!.artifactRefs).toBeUndefined();
    expect(read!.content).toEndWith("[lines 1-1535 of 3000; continue with startLine=1536]");
    expect(grep!.content).toEndWith("[stopped after 100 matches; narrow the search]");
  });

  test("stores JSON captures under the view used by the preview", async () => {
    writeFileSync(
      path.join(root, "big.json"),
      JSON.stringify({ items: Array.from({ length: 6_000 }, (_, i) => i) }),
    );
    wire([uses(["run_shell", { command: "cat big.json" }]), says("ok")]);
    await run();
    const entry = wired.artifacts.get("out_1")!;
    expect(entry).toMatchObject({ view: "json_pretty", lines: 6_004 });
    expect((await wired.artifacts.readViewText("out_1")).split("\n")).toHaveLength(entry.lines);
  });

  test("discard discloses exact files and stores a patch", async () => {
    wire([
      uses(["branch", { goal: "try beta" }]),
      uses(["edit_file", { path: "a.txt", oldString: "alpha", newString: "beta" }]),
      uses(["discard", { reason: "beta is wrong" }]),
      says("noted"),
    ]);
    const closed = results(await run()).at(-1)!;
    expect(closed.content).toContain("Context discarded. Files were NOT reverted");
    expect(closed.content).toContain("reason: beta is wrong");
    expect(closed.content).toContain("filesChanged (NOT reverted): a.txt\n");
    expect(closed.content).toContain("diffArtifactRef: out_1");
    expect(await wired.artifacts.readViewText("out_1")).toContain("-alpha\n+beta");
    expect(wired.artifacts.get("out_1")!.kind).toBe("patch");
    expect(readFileSync(path.join(root, "a.txt"), "utf8")).toBe("beta\n");
    expect(requests.at(-1)!.nodes).toHaveLength(3);
  });

  test("folded branches unfold with single line prefixes and no avoidable misses", async () => {
    wire([
      uses(["branch", { goal: "look" }]),
      uses(["read_file", { path: "a.txt" }]),
      uses(["fold", { findings: ["a.txt holds alpha"] }]),
      uses(["unfold", { ref: "br_1" }]),
      says("done"),
      says("again"),
    ]);
    const unfolded = results(await run()).at(-1)!;
    await run("continue");
    const lines = unfolded.content.split("\n").slice(1).filter(Boolean);
    expect(lines[0]).toStartWith("L1: rendererVersion=1");
    lines.forEach((line, index) => {
      expect(line).toStartWith(`L${index + 1}: `);
      expect(line).not.toMatch(/^L\d+: L\d+:/);
    });
    const usage = records("usage_record");
    expect(usage).toHaveLength(6);
    expect(usage.every((record) => record.avoidableMissTokens === 0)).toBe(true);
    expect(usage.slice(1).every((record) => record.cacheRead > 0)).toBe(true);
    const summary = wired.telemetry.getSummary("lane_1");
    expect(summary.totalCostUsd).toBeGreaterThan(0);
    expect(summary.peakBranchContext).toBeGreaterThan(0);
  });
});

describe("non-git workspace", () => {
  test("records edit baselines per window and persists them", async () => {
    wire([
      uses(["edit_file", { path: "early.txt", oldString: "", newString: "x" }]),
      uses(["branch", { goal: "edit" }]),
      uses(["edit_file", { path: "a.txt", oldString: "alpha", newString: "beta" }]),
      uses(["discard", { reason: "no" }]),
      says("ok"),
    ]);
    const closed = results(await run()).at(-1)!;
    expect(closed.content).toContain("filesChanged (NOT reverted): a.txt\n");
    expect(closed.content).toContain("non-git workspace: shell side effects not snapshotted");
    const backup = records("snapshot_record")
      .flatMap((record) => record.nonGitBackups ?? [])
      .find((entry) => entry.relPath === "a.txt")!;
    expect(backup.postSha256).toBeDefined();
    const original = path.join(wired.store.sessionDir, backup.backupRelPath!);
    expect(readFileSync(original, "utf8")).toBe("alpha\n");

    await wired.store.close();
    wire([]);
    expect((await wired.snapshots.listChangedFiles("snap_1")) as string[]).toEqual([
      "early.txt",
      "a.txt",
    ]);
  });

  test("reports unknown changes once a shell command has run", async () => {
    wire([
      uses(["edit_file", { path: "a.txt", oldString: "alpha", newString: "beta" }]),
      says("edited"),
      uses(["run_shell", { command: "touch side-effect" }]),
      says("ran"),
    ]);
    await run();
    expect((await wired.snapshots.listChangedFiles("snap_1")) as string[]).toEqual(["a.txt"]);
    await run();
    expect(await wired.snapshots.listChangedFiles("snap_1")).toBe("unknown");
  });

  test("shares one set of services between lanes on the same store", async () => {
    const first = wire([]);
    const second = wire([], { store: first.store, laneId: "lane_2" });
    expect(second.artifacts).toBe(first.artifacts);
    expect(second.snapshots).toBe(first.snapshots);
    expect(records("lane_create").map((record) => record.laneId)).toEqual(["lane_1", "lane_2"]);
  });

  test("appends instructions once and keeps them fixed for the life of the lane", async () => {
    wire([says("one"), says("two")], { systemPrompt: "base", instructions: "\nUse tabs.\n" });
    await run();
    await run();
    expect(requests.map((request) => request.systemPrompt)).toEqual(
      Array(2).fill("base\n\nUse tabs."),
    );
    await wired.store.close();
    wire([says("three")], { systemPrompt: "base", instructions: "Use spaces." });
    await run();
    expect(requests[0]!.systemPrompt).toBe("base\n\nUse tabs.");
    wire([], { store: wired.store, laneId: "plain", systemPrompt: "base", instructions: "  " });
    expect(records("lane_create").at(-1)!.systemPrompt).toBe("base");
  });

  test("records the endpoint once and delivers steering with the tool results", async () => {
    const endpoint = "http://127.0.0.1:11434/v1";
    const queued = ["also check b.txt", "/stats"];
    const options = { endpoint, getSteering: () => queued.splice(0) };
    wire([uses(["read_file", { path: "a.txt" }]), says("ok")], options);
    await run();
    expect(wired.lane.endpoint).toBe(endpoint);
    expect(records("lane_create")[0]!.endpoint).toBe(endpoint);
    expect(requests[1]!.nodes.at(-1)!.irView.text).toBe("also check b.txt");
    await wired.store.close();
    wire([], { endpoint: "http://elsewhere/v1" });
    expect(wired.lane.endpoint).toBe(endpoint);
  });

  test("applies the adapter's one hour cache retention to the lane", () => {
    const { store } = wire([]);
    const permissions = new AllowAllPermissionPolicy();
    const { lane } = createWiredApiLane({
      projectRoot: root,
      store,
      permissions,
      laneId: "long",
      adapter: new AnthropicAdapter({ apiKey: "test", cacheRetention: "1h" }),
    });
    expect(lane.ttlMs).toBe(3_600_000);
  });

  test("honors a pricing table given after the services already exist", () => {
    const { store, telemetry } = wire([]);
    const known = Object.values(loadPricingTable().models)[0]!;
    const custom = { ...known, modelId: "house-model", inputPerMTok: 123 };
    expect(telemetry.getPricingEntry("house-model")).toBeUndefined();
    const services = getSessionServices(store, {
      pricingTable: { updatedAt: "2026-12-22", currency: "USD", models: { "house-model": custom } },
    });
    expect(services.telemetry).toBe(telemetry);
    expect(telemetry.getPricingEntry("house-model")).toEqual(custom);
    expect(telemetry.getPricingEntry(known.modelId)).toEqual(known);
    expect(loadPricingTable().models["house-model"]).toBeUndefined();
  });

  test("releases the session lock when wiring fails", async () => {
    await wire([]).store.close();
    expect(() => wire([], { modelId: "other" })).toThrow("different provider or model");
    expect(existsSync(path.join(wired.store.sessionDir, "session.lock"))).toBe(false);
  });
});
