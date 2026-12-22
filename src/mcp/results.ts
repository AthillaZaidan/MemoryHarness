import { isJsonObject, readText, type JsonObject } from "../cli-lane/cli-runner.js";
import type { ToolExecution } from "../api-lane/tools.js";
import { sniffMediaType, type RawMedia } from "../core/media-store.js";
import type { SupportsMedia } from "../core/read-media.js";

async function readBinary(
  data: unknown,
  mimeType: string,
  supportsMedia: SupportsMedia | undefined,
  media: RawMedia[],
): Promise<string> {
  const bytes = Buffer.from(String(data ?? ""), "base64");
  const mediaType = sniffMediaType(bytes);
  if (mediaType && (await supportsMedia?.(mediaType))) {
    media.push({ mediaType, data: bytes });
    return `[${mediaType}, ${bytes.length} bytes, attached]`;
  }
  return `[${mediaType ?? mimeType}, ${bytes.length} bytes, not shown because this model cannot read it]`;
}

async function readBlock(
  block: JsonObject,
  supportsMedia: SupportsMedia | undefined,
  media: RawMedia[],
): Promise<string> {
  const mimeType = readText(block["mimeType"]) ?? "binary data";
  switch (block["type"]) {
    case "text":
      return typeof block["text"] === "string" ? block["text"] : "";
    case "image":
    case "audio":
      return readBinary(block["data"], mimeType, supportsMedia, media);
    case "resource": {
      const resource = isJsonObject(block["resource"]) ? block["resource"] : {};
      return readResourceContent(resource, supportsMedia, media);
    }
    case "resource_link":
      return `[resource ${readText(block["uri"]) ?? "?"}${block["name"] ? ` (${String(block["name"])})` : ""}]`;
    default:
      return JSON.stringify(block);
  }
}

async function readResourceContent(
  resource: JsonObject,
  supportsMedia: SupportsMedia | undefined,
  media: RawMedia[],
): Promise<string> {
  const uri = readText(resource["uri"]) ?? "resource";
  if (typeof resource["text"] === "string") return `[${uri}]\n${resource["text"]}`;
  const mimeType = readText(resource["mimeType"]) ?? "binary data";
  return `[${uri}] ${await readBinary(resource["blob"], mimeType, supportsMedia, media)}`;
}

export async function readToolResult(
  result: JsonObject,
  supportsMedia?: SupportsMedia,
): Promise<ToolExecution> {
  const media: RawMedia[] = [];
  const blocks = Array.isArray(result["content"]) ? result["content"].filter(isJsonObject) : [];
  const texts: string[] = [];
  for (const block of blocks) texts.push(await readBlock(block, supportsMedia, media));
  const text = texts.filter(Boolean).join("\n");
  const structured = result["structuredContent"];
  const rawText = text || (structured === undefined ? "(no output)" : JSON.stringify(structured, null, 2));
  return {
    rawText,
    isError: result["isError"] === true,
    ...(media.length > 0 ? { media } : {}),
  };
}

export async function readResourceResult(
  result: JsonObject,
  supportsMedia?: SupportsMedia,
): Promise<ToolExecution> {
  const media: RawMedia[] = [];
  const contents = Array.isArray(result["contents"]) ? result["contents"].filter(isJsonObject) : [];
  const texts: string[] = [];
  for (const item of contents) texts.push(await readResourceContent(item, supportsMedia, media));
  return {
    rawText: texts.join("\n\n") || "(empty resource)",
    isError: false,
    ...(media.length > 0 ? { media } : {}),
  };
}

export function readPromptText(result: JsonObject): string {
  const messages = Array.isArray(result["messages"]) ? result["messages"].filter(isJsonObject) : [];
  return messages
    .map(({ role, content }) => {
      const block = isJsonObject(content) ? content : {};
      const resource = isJsonObject(block["resource"]) ? block["resource"] : {};
      const text = readText(block["text"]) ?? readText(resource["text"]) ?? "";
      return role === "assistant" && text ? `[assistant]\n${text}` : text;
    })
    .filter(Boolean)
    .join("\n\n");
}
