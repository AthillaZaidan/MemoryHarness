import type { InputSource } from "./input.js";

const MAX_MASK = 40;
const PASTE_MARKER = /\x1b\[20[01]~/g;
const ESCAPE_SEQUENCE = /\x1b(?:\[[0-?]*[ -/]*[@-~])?/g;

export interface SecretInputOptions {
  input: InputSource;
  output: NodeJS.WritableStream;
  signal?: AbortSignal;
}

export function readSecret(
  question: string,
  { input, output, signal }: SecretInputOptions,
): Promise<string | undefined> {
  if (signal?.aborted) return Promise.resolve(undefined);
  output.write(question);
  return new Promise((resolve) => {
    let secret = "";
    const finish = (value: string | undefined): void => {
      input.off("data", accept);
      input.off("end", stop);
      signal?.removeEventListener("abort", stop);
      input.setRawMode?.(false);
      input.pause();
      output.write("\n");
      resolve(value);
    };
    const stop = (): void => finish(undefined);
    const accept = (chunk: Buffer | string): void => {
      const text = String(chunk).replace(PASTE_MARKER, "").replace(ESCAPE_SEQUENCE, "");
      for (const character of text) {
        if (character === "\r" || character === "\n") return finish(secret.trim());
        if (character === "\x03" || character === "\x04") return stop();
        if (character === "\x15") secret = "";
        else if (character === "\x7f" || character === "\b") secret = secret.slice(0, -1);
        else if (character >= " ") {
          secret += character;
          if (secret.length <= MAX_MASK) output.write("*");
        }
      }
    };
    input.setRawMode?.(true);
    input.on("data", accept);
    input.on("end", stop);
    signal?.addEventListener("abort", stop, { once: true });
    input.resume();
  });
}
