import { isJsonObject, readText, type JsonObject, type SpawnImpl } from "./cli-runner.js";
import { LineProcess, type LineProcessExit } from "./line-process.js";
import { classifyVendorFailure, VendorCliError } from "./vendor-session.js";

export interface AcpClientOptions {
  binary: string;
  binaryName: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  spawnImpl?: SpawnImpl;
  onUpdate: (sessionId: string, update: JsonObject) => void;
  onRequest: (method: string, params: JsonObject) => JsonObject | undefined;
  onExit: (error: Error) => void;
}

interface PendingRequest {
  resolve(result: JsonObject): void;
  reject(error: Error): void;
}

export class AcpClient {
  private readonly options: AcpClientOptions;
  private readonly process: LineProcess;
  private readonly pending = new Map<number, PendingRequest>();
  private nextId = 0;

  constructor(options: AcpClientOptions) {
    this.options = options;
    const { binary, args, cwd, env, spawnImpl } = options;
    this.process = new LineProcess({
      binary,
      args,
      cwd,
      env,
      spawnImpl,
      onMessage: (message) => this.accept(message),
      onExit: (exit) => this.fail(exit),
    });
  }

  get isRunning(): boolean {
    return this.process.isRunning;
  }

  request(method: string, params: JsonObject): Promise<JsonObject> {
    this.nextId += 1;
    const id = this.nextId;
    if (!this.isRunning) {
      const { binaryName } = this.options;
      return Promise.reject(new VendorCliError("cli_exit", `${binaryName} is not running`));
    }
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.process.write({ jsonrpc: "2.0", id, method, params });
    });
  }

  notify(method: string, params: JsonObject): void {
    this.process.write({ jsonrpc: "2.0", method, params });
  }

  stop(): void {
    this.process.stop();
  }

  private accept(message: JsonObject): void {
    const { id, method } = message;
    const params = isJsonObject(message["params"]) ? message["params"] : {};
    if (typeof method === "string") {
      if (id === undefined) this.acceptNotification(method, params);
      else this.answer(id, method, params);
      return;
    }
    const waiting = this.pending.get(Number(id));
    if (!waiting) return;
    this.pending.delete(Number(id));
    const { error, result } = message;
    if (isJsonObject(error)) waiting.reject(this.describe(error));
    else waiting.resolve(isJsonObject(result) ? result : {});
  }

  private acceptNotification(method: string, params: JsonObject): void {
    const sessionId = readText(params["sessionId"]);
    if (method !== "session/update" || !sessionId || !isJsonObject(params["update"])) return;
    this.options.onUpdate(sessionId, params["update"]);
  }

  private answer(id: unknown, method: string, params: JsonObject): void {
    const result = this.options.onRequest(method, params);
    this.process.write({
      jsonrpc: "2.0",
      id,
      ...(result
        ? { result }
        : { error: { code: -32_601, message: `Unsupported method ${method}` } }),
    });
  }

  private describe(error: JsonObject): Error {
    const data = error["data"];
    const detail = [
      readText(error["message"]) ?? "unknown error",
      typeof data === "string" ? data : data === undefined ? "" : JSON.stringify(data),
    ];
    return classifyVendorFailure(this.options.binaryName, detail.filter(Boolean).join(": "));
  }

  private fail({ exitCode, signal, spawnError, diagnostics }: LineProcessExit): void {
    const { binaryName, onExit } = this.options;
    const status = `${binaryName} exited with ${signal ?? `code ${exitCode}`}`;
    const error = spawnError
      ? new VendorCliError("cli_spawn_failed", `Could not start ${binaryName}: ${spawnError.message}`)
      : classifyVendorFailure(
          binaryName,
          diagnostics ? `${status}: ${diagnostics}` : status,
          "cli_exit",
        );
    for (const { reject } of this.pending.values()) reject(error);
    this.pending.clear();
    onExit(error);
  }
}
