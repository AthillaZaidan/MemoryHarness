import { homedir } from "node:os";
import path from "node:path";
import { readJson, writePrivateJson } from "./project-grants.js";

export class KeyStore {
  private readonly filePath: string;

  constructor(homeDir: string = homedir()) {
    this.filePath = path.join(homeDir, ".memoryharness", "auth.json");
  }

  get(variable: string): string | undefined {
    const { [variable]: key } = this.readAll();
    return typeof key === "string" && key ? key : undefined;
  }

  set(variable: string, key: string): void {
    this.save({ ...this.readAll(), [variable]: key });
  }

  remove(variable: string): boolean {
    const { [variable]: removed, ...rest } = this.readAll();
    if (removed === undefined) return false;
    this.save(rest);
    return true;
  }

  private readAll(): Record<string, unknown> {
    const { keys } = (readJson(this.filePath) ?? {}) as { keys?: unknown };
    return typeof keys === "object" && keys !== null ? { ...keys } : {};
  }

  private save(keys: Record<string, unknown>): void {
    writePrivateJson(this.filePath, { version: 1, keys });
  }
}

let savedKeys: KeyStore | undefined;

export function useSavedKeys(store: KeyStore | undefined): void {
  savedKeys = store;
}

export function readCredential(
  variable: string,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  return env[variable]?.trim() || savedKeys?.get(variable);
}

export function findCredential(
  variables: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  return (
    variables.find((name) => env[name]?.trim()) ?? variables.find((name) => savedKeys?.get(name))
  );
}

export function describeCredential(
  variable: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  return `${variable} is ${env[variable]?.trim() ? "set" : "saved"}`;
}
