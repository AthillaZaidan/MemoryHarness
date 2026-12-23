import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { chmodSync, writeFileSync } from "node:fs";
import path from "node:path";
import { PassThrough } from "node:stream";
import type { CliChildProcess, JsonObject, SpawnImpl } from "../../src/cli-lane/cli-runner.js";

export interface Move {
  text?: string;
  calls?: { name: string; args: JsonObject }[];
  hang?: boolean;
  fail?: string;
  exit?: string;
}

export interface Seen {
  sessionId: string;
  input: string;
}

interface ToolAnswer {
  text: string;
  isError: boolean;
}

abstract class FakeChild extends EventEmitter implements CliChildProcess {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  protected isAlive = true;
  private partial = "";

  constructor() {
    super();
    this.stdin.on("data", (chunk) => {
      this.partial += String(chunk);
      const lines = this.partial.split("\n");
      this.partial = lines.pop()!;
      for (const line of lines) if (line.trim()) this.receive(JSON.parse(line) as JsonObject);
    });
  }

  protected abstract receive(message: JsonObject): void;

  kill(signal: NodeJS.Signals = "SIGTERM"): boolean {
    this.exit(null, signal);
    return true;
  }

  protected send(message: JsonObject): void {
    if (this.isAlive) this.stdout.write(`${JSON.stringify(message)}\n`);
  }

  protected exit(code: number | null, signal: NodeJS.Signals | null = null): void {
    if (!this.isAlive) return;
    this.isAlive = false;
    this.stdout.end();
    this.stderr.end();
    setTimeout(() => this.emit("close", code, signal), 0);
  }
}

async function callMcp(
  { url, authorization }: { url: string; authorization: string },
  method: string,
  params: JsonObject,
  signal?: AbortSignal,
): Promise<JsonObject> {
  const response = await fetch(url, {
    method: "POST",
    headers: { authorization, "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    signal,
  });
  if (!response.ok) throw new Error(`MCP ${response.status}`);
  const messages = (await response.text())
    .split("\n")
    .filter((line) => line.startsWith("data: "))
    .map((line) => JSON.parse(line.slice(6)) as JsonObject);
  return messages.find(({ id }) => id === 1)!["result"] as JsonObject;
}

function readAnswer(result: JsonObject): ToolAnswer {
  const [block] = result["content"] as { text: string }[];
  return { text: block!.text, isError: result["isError"] === true };
}

export abstract class FakeVendor {
  readonly moves: Move[] = [];
  readonly seen: Seen[] = [];
  readonly spawns: string[][] = [];
  readonly environments: NodeJS.ProcessEnv[] = [];
  readonly sessions = new Set<string>();
  readonly messageIds = new Set<string>();
  readonly spawnImpl: SpawnImpl = (_command, args, options) => {
    this.spawns.push(args);
    this.environments.push(options.env);
    return this.createChild(args, options.env);
  };

  protected abstract createChild(args: string[], env: NodeJS.ProcessEnv): CliChildProcess;

  play(...moves: Move[]): void {
    this.moves.push(...moves);
  }

  next(sessionId: string, input: string): Move {
    this.seen.push({ sessionId, input });
    const move = this.moves.shift();
    if (!move) throw new Error(`The script has no move for: ${input}`);
    return move;
  }
}

export function installFakeBinary(directory: string, name: string): string {
  const binaryPath = path.join(directory, name);
  writeFileSync(binaryPath, "#!/bin/sh\nexit 1\n");
  chmodSync(binaryPath, 0o755);
  return binaryPath;
}

class FakeClaudeChild extends FakeChild {
  private readonly vendor: FakeClaude;
  private readonly args: string[];
  private readonly sessionId: string;
  private readonly server: { url: string; authorization: string };
  private readonly queued: string[] = [];
  private isBusy = false;
  private isRejected = false;

  constructor(vendor: FakeClaude, args: string[], env: NodeJS.ProcessEnv) {
    super();
    this.vendor = vendor;
    this.args = args;
    const resumed = this.option("--resume");
    const isFork = args.includes("--fork-session");
    this.sessionId = resumed && !isFork ? resumed : randomUUID();
    const { mcpServers } = JSON.parse(this.option("--mcp-config")!) as {
      mcpServers: { mh: { url: string; headers: { Authorization: string } } };
    };
    this.server = {
      url: mcpServers.mh.url,
      authorization: mcpServers.mh.headers.Authorization.replace(
        "${MH_MCP_TOKEN}",
        env["MH_MCP_TOKEN"]!,
      ),
    };
    const resumeAt = this.option("--resume-session-at");
    if (resumed && !vendor.sessions.has(resumed)) {
      this.reject(`No conversation found with session ID: ${resumed}`);
    } else if (resumeAt && !vendor.messageIds.has(resumeAt)) {
      this.reject(`No message found with message.uuid of: ${resumeAt}`);
    }
  }

  protected receive(message: JsonObject): void {
    const { content } = message["message"] as { content: { text: string }[] };
    this.queued.push(content.map(({ text }) => text).join("\n"));
    if (!this.isBusy && !this.isRejected) void this.runTurn();
  }

  private reject(reason: string): void {
    this.isRejected = true;
    this.stderr.write(`${reason}\n`);
    setTimeout(() => this.exit(1), 1);
  }

  private option(name: string): string | undefined {
    const index = this.args.indexOf(name);
    return index === -1 ? undefined : this.args[index + 1];
  }

  private emitAssistant(block: JsonObject): void {
    const uuid = randomUUID();
    this.vendor.messageIds.add(uuid);
    this.emitMessage({ type: "assistant", uuid, message: { content: [block] } });
  }

  private emitMessage(message: JsonObject): void {
    this.send({ ...message, session_id: this.sessionId });
  }

  private async runTurn(): Promise<void> {
    this.isBusy = true;
    await callMcp(this.server, "initialize", {});
    if (!this.isAlive) return;
    this.vendor.sessions.add(this.sessionId);
    this.emitMessage({
      type: "system",
      subtype: "init",
      mcp_servers: [{ name: "mh", status: "connected" }],
    });
    if (this.vendor.rateLimit) {
      this.emitMessage({ type: "rate_limit_event", rate_limit_info: this.vendor.rateLimit });
    }
    let input = this.queued.splice(0).join("\n");
    for (;;) {
      const move = this.vendor.next(this.sessionId, input);
      if (move.hang) return;
      if (move.exit !== undefined) {
        this.stderr.write(move.exit);
        this.exit(1);
        return;
      }
      if (move.fail !== undefined) {
        this.isBusy = false;
        this.emitMessage({ type: "result", subtype: "success", is_error: true, result: move.fail });
        return;
      }
      const calls = (move.calls ?? []).map((call) => ({ ...call, id: `toolu_${randomUUID()}` }));
      this.emitStep(move.text, calls);
      if (calls.length === 0) {
        this.isBusy = false;
        this.emitMessage({ type: "result", subtype: "success", is_error: false, result: move.text });
        return;
      }
      const outputs: string[] = [];
      for (const { id, name, args } of calls) {
        const params = { name, arguments: args, _meta: { "claudecode/toolUseId": id } };
        try {
          outputs.push(readAnswer(await callMcp(this.server, "tools/call", params)).text);
        } catch {
          return;
        }
      }
      if (!this.isAlive) return;
      input = [...outputs, ...this.queued.splice(0)].join("\n");
    }
  }

  private emitStep(
    text: string | undefined,
    calls: readonly { id: string; name: string; args: JsonObject }[],
  ): void {
    const event = (value: JsonObject): void =>
      this.emitMessage({ type: "stream_event", event: value });
    const usage = { input_tokens: 2, cache_read_input_tokens: 100, cache_creation_input_tokens: 10 };
    event({ type: "message_start", message: { id: "msg", usage } });
    if (text) {
      event({ type: "content_block_delta", delta: { type: "text_delta", text } });
      this.emitAssistant({ type: "text", text });
    }
    for (const { id, name, args } of calls) {
      this.emitAssistant({ type: "tool_use", id, name: `mcp__mh__${name}`, input: args });
    }
    event({
      type: "message_delta",
      delta: { stop_reason: calls.length > 0 ? "tool_use" : "end_turn" },
      usage: { output_tokens: 20 },
    });
    event({ type: "message_stop" });
  }
}

export class FakeClaude extends FakeVendor {
  rateLimit: JsonObject | undefined;

  protected createChild(args: string[], env: NodeJS.ProcessEnv): CliChildProcess {
    return new FakeClaudeChild(this, args, env);
  }
}

interface AcpServerEntry {
  url: string;
  headers: { value: string }[];
}

class FakeAgyChild extends FakeChild {
  private readonly vendor: FakeAgy;
  private readonly servers = new Map<string, { url: string; authorization: string }>();
  private readonly turns = new Map<string, AbortController>();
  private readonly permissions = new Map<string, (outcome: JsonObject) => void>();
  private isEager = false;

  constructor(vendor: FakeAgy) {
    super();
    this.vendor = vendor;
  }

  protected receive(message: JsonObject): void {
    const { id, method } = message;
    if (method === undefined) {
      const { outcome } = message["result"] as { outcome: JsonObject };
      this.permissions.get(String(id))?.(outcome);
      return;
    }
    const params = message["params"] as JsonObject;
    this.vendor.requests.push({ method: String(method), params });
    if (method === "session/cancel") {
      this.turns.get(String(params["sessionId"]))?.abort();
      return;
    }
    const reply = (body: JsonObject): void => this.send({ jsonrpc: "2.0", id, ...body });
    void this.handle(String(method), params).then(
      (result) => reply({ result }),
      (error: Error) => reply({ error: { code: -32_000, message: error.message } }),
    );
  }

  private async handle(method: string, params: JsonObject): Promise<JsonObject> {
    const sessionId = String(params["sessionId"]);
    switch (method) {
      case "initialize":
        return { agentInfo: { name: "agy", version: this.vendor.version } };
      case "session/new":
        if (this.vendor.isSignedOut) throw new Error("Authentication required");
        return this.load(randomUUID(), params);
      case "session/resume":
        if (!this.vendor.sessions.has(sessionId)) throw new Error("Session not found");
        return this.load(sessionId, params);
      case "session/fork":
        if (!this.servers.has(sessionId)) throw new Error("Session is not loaded");
        return this.load(randomUUID(), params);
      case "session/close":
        this.turns.get(sessionId)?.abort();
        this.servers.delete(sessionId);
        return {};
      case "session/prompt": {
        const prompt = params["prompt"] as { text: string }[];
        return this.runTurn(sessionId, prompt.map(({ text }) => text).join("\n"));
      }
      default:
        return {};
    }
  }

  private load(sessionId: string, params: JsonObject): JsonObject {
    const [server] = params["mcpServers"] as AcpServerEntry[];
    this.servers.set(sessionId, { url: server!.url, authorization: server!.headers[0]!.value });
    this.vendor.sessions.add(sessionId);
    const { antigravity } = params["_meta"] as { antigravity: { eagerMcpServers?: string[] } };
    this.isEager = antigravity.eagerMcpServers?.includes("mh") ?? false;
    return { sessionId };
  }

  private update(sessionId: string, update: JsonObject): void {
    this.send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update } });
  }

  private requestPermission(sessionId: string, toolCall: JsonObject): Promise<JsonObject> {
    const id = randomUUID();
    const options = [
      { optionId: "allow", kind: "allow_once" },
      { optionId: "deny", kind: "reject_once" },
    ];
    const outcome = new Promise<JsonObject>((resolve) => this.permissions.set(id, resolve));
    this.send({
      jsonrpc: "2.0",
      id,
      method: "session/request_permission",
      params: { sessionId, toolCall, options },
    });
    return outcome;
  }

  private async runTurn(sessionId: string, prompt: string): Promise<JsonObject> {
    const turn = new AbortController();
    this.turns.set(sessionId, turn);
    let input = prompt;
    for (let step = 1; ; step += 1) {
      const move = this.vendor.next(sessionId, input);
      if (move.exit !== undefined) {
        this.exit(1);
        return new Promise(() => undefined);
      }
      if (move.fail !== undefined) throw new Error(move.fail);
      if (move.hang) {
        await new Promise((resolve) => turn.signal.addEventListener("abort", resolve));
        return { stopReason: "cancelled" };
      }
      if (move.text) {
        const content = { type: "text", text: move.text };
        this.update(sessionId, { sessionUpdate: "agent_message_chunk", content });
      }
      const turnUsage = {
        inputTokens: 1_000 * step,
        cachedReadTokens: 5_000 * step,
        outputTokens: 10 * step,
      };
      this.update(sessionId, {
        sessionUpdate: "usage_update",
        used: 6_000 + step,
        _meta: { antigravity: { turnUsage } },
      });
      if (!move.calls?.length) return { stopReason: "end_turn", usage: turnUsage };
      const outputs: string[] = [];
      for (const { name, args } of move.calls) {
        const toolCall = this.isEager
          ? { name: `mcp_mh_${name}`, args: { ...args, toolSummary: "Working" } }
          : { name: "call_mcp_tool", args: { ServerName: "mh", ToolName: name, Arguments: args } };
        const outcome = await this.requestPermission(sessionId, toolCall);
        if (outcome["optionId"] !== "allow") throw new Error("mh tool was not allowed");
        const _meta = { "antigravity.google/conversation_id": sessionId, progressToken: "p" };
        try {
          const result = await callMcp(
            this.servers.get(sessionId)!,
            "tools/call",
            { name, arguments: args, _meta },
            turn.signal,
          );
          outputs.push(readAnswer(result).text);
        } catch {
          return { stopReason: "cancelled" };
        }
      }
      if (turn.signal.aborted) return { stopReason: "cancelled" };
      input = outputs.join("\n");
    }
  }
}

export class FakeAgy extends FakeVendor {
  readonly requests: { method: string; params: JsonObject }[] = [];
  isSignedOut = false;
  version = "1.6.2";

  protected createChild(): CliChildProcess {
    return new FakeAgyChild(this);
  }
}
