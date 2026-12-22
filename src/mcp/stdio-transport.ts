import { resolveBinaryOnPath, type JsonObject, type SpawnImpl } from "../cli-lane/cli-runner.js";
import { LineProcess } from "../cli-lane/line-process.js";
import {
  isResponse,
  McpConnectionError,
  requestCancelled,
  type McpTransport,
  type RequestHooks,
} from "./transport.js";

export interface StdioTransportOptions {
  command: string;
  args: readonly string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  spawnImpl?: SpawnImpl;
}

interface PendingRequest {
  resolve(response: JsonObject): void;
  reject(error: Error): void;
}

export class StdioTransport implements McpTransport {
  onServerMessage = (_message: JsonObject): void => undefined;
  onClosed = (_error: Error): void => undefined;
  private readonly options: StdioTransportOptions;
  private readonly pending = new Map<unknown, PendingRequest>();
  private process: LineProcess | undefined;
  private isClosing = false;

  constructor(options: StdioTransportOptions) {
    this.options = options;
  }

  async start(): Promise<void> {
    const { command, args, cwd, env, spawnImpl } = this.options;
    this.process = new LineProcess({
      binary: command.includes("/") || spawnImpl ? command : resolveBinaryOnPath(command),
      args: [...args],
      cwd,
      env,
      spawnImpl,
      onMessage: (message) => this.accept(message),
      onExit: ({ exitCode, signal, spawnError, diagnostics }) => {
        const state = spawnError?.message ?? `it exited with ${signal ?? `code ${exitCode}`}`;
        const detail = diagnostics ? `: ${diagnostics.slice(-600)}` : "";
        this.fail(new McpConnectionError(`the server process stopped; ${state}${detail}`));
      },
    });
  }

  request(message: JsonObject & { id: number }, { signal }: RequestHooks = {}): Promise<JsonObject> {
    const { process } = this;
    if (!process?.isRunning) {
      return Promise.reject(new McpConnectionError("the server process is not running"));
    }
    if (signal?.aborted) return Promise.reject(requestCancelled(signal));
    return new Promise<JsonObject>((resolve, reject) => {
      const onAbort = (): void => {
        this.pending.delete(message.id);
        process.write({
          jsonrpc: "2.0",
          method: "notifications/cancelled",
          params: { requestId: message.id, reason: "cancelled by the client" },
        });
        reject(requestCancelled(signal));
      };
      const settle =
        <T>(finish: (value: T) => void) =>
        (value: T): void => {
          signal?.removeEventListener("abort", onAbort);
          finish(value);
        };
      this.pending.set(message.id, { resolve: settle(resolve), reject: settle(reject) });
      signal?.addEventListener("abort", onAbort, { once: true });
      process.write(message);
    });
  }

  async notify(message: JsonObject): Promise<void> {
    this.process?.write(message);
  }

  close(): void {
    this.isClosing = true;
    this.process?.stop();
    this.fail(new McpConnectionError("the connection was closed"));
  }

  private accept(message: JsonObject): void {
    if (!isResponse(message)) {
      this.onServerMessage(message);
      return;
    }
    const request = this.pending.get(message["id"]);
    this.pending.delete(message["id"]);
    request?.resolve(message);
  }

  private fail(error: Error): void {
    const waiting = [...this.pending.values()];
    this.pending.clear();
    for (const request of waiting) request.reject(error);
    if (!this.isClosing) this.onClosed(error);
  }
}
