import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { deflateSync } from "node:zlib";
import { AnthropicAdapter } from "../src/api-lane/adapters/anthropic.js";
import { CacheSimAdapter } from "../src/api-lane/adapters/cache-sim.js";
import { GeminiAdapter } from "../src/api-lane/adapters/gemini.js";
import { OpenAICompatAdapter } from "../src/api-lane/adapters/openai-compat.js";
import { createWiredApiLane } from "../src/api-lane/factory.js";
import { estimateMediaTokens, MediaStore, PDF_MEDIA_TYPE, sniffMediaType } from "../src/core/media-store.js";
import { extractPdfText, parsePageRange } from "../src/core/pdf-text.js";
import { AllowAllPermissionPolicy } from "../src/core/permissions.js";
import { readImageSize, readMedia } from "../src/core/read-media.js";
import type { ContextNode, MediaBlock, ProviderAdapter, ToolResult } from "../src/core/types.js";

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);

function buildPdf(contents: readonly string[], { isCompressed = false } = {}): Buffer {
  const parts: Buffer[] = [Buffer.from("%PDF-1.4\n")];
  const add = (number: number, body: string | Buffer): void => {
    parts.push(Buffer.from(`${number} 0 obj\n`), Buffer.from(body), Buffer.from("\nendobj\n"));
  };
  const kids = contents.map((_text, index) => `${10 + index * 2} 0 R`).join(" ");
  add(1, "<< /Type /Catalog /Pages 2 0 R >>");
  add(2, `<< /Type /Pages /Kids [${kids}] /Count ${contents.length} /Resources << /Font << /F1 3 0 R >> >> >>`);
  add(3, "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding << /Differences [1 /fi] >> >>");
  for (const [index, content] of contents.entries()) {
    add(10 + index * 2, `<< /Type /Page /Parent 2 0 R /Contents ${11 + index * 2} 0 R >>`);
    const data = isCompressed ? deflateSync(Buffer.from(content, "latin1")) : Buffer.from(content, "latin1");
    const filter = isCompressed ? " /Filter /FlateDecode" : "";
    add(
      11 + index * 2,
      Buffer.concat([
        Buffer.from(`<< /Length ${data.length}${filter} >>\nstream\n`),
        data,
        Buffer.from("\nendstream"),
      ]),
    );
  }
  parts.push(Buffer.from("trailer << /Root 1 0 R >>\n%%EOF"));
  return Buffer.concat(parts);
}

const PAGES = [
  "BT /F1 12 Tf 72 700 Td (Quarterly \\(draft\\) report) Tj 0 -14 Td [(Wor) 20 (ld) -400 (peace)] TJ ET",
  "BT /F1 12 Tf 72 700 Td (De\\001ne x) Tj 200 0 Td <42> Tj ET",
];

let root: string;
let store: MediaStore;

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "mh-media-"));
  store = new MediaStore(root);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("PDF text", () => {
  test.each([false, true])("extracts lines, escapes and ligatures (compressed: %p)", (isCompressed) => {
    const { pageCount, pages } = extractPdfText(buildPdf(PAGES, { isCompressed }));
    expect(pageCount).toBe(2);
    expect(pages[0]!.text).toBe("Quarterly (draft) report\nWorld peace");
    expect(pages[1]!.text).toMatch(/^Define x\s+B$/);
  });

  test("selects pages and rejects bad ranges and encrypted files", () => {
    const range = parsePageRange("2");
    expect(extractPdfText(buildPdf(PAGES), range).pages.map(({ number }) => number)).toEqual([2]);
    for (const text of ["0", "3-1", "x", "1,2"]) expect(() => parsePageRange(text)).toThrow("pages");
    const locked = Buffer.concat([buildPdf(PAGES), Buffer.from("trailer << /Encrypt 9 0 R >>")]);
    expect(() => extractPdfText(locked)).toThrow("encrypted");
  });
});

describe("readMedia", () => {
  test("attaches a small image with its size", async () => {
    const request = { bytes: PNG, name: "a.png", mediaType: "image/png" };
    const reading = await readMedia({ ...request, supports: () => true });
    expect(reading.text).toBe("Image a.png (image/png, 1 KB, 1x1), attached.");
    expect(reading.media[0]).toMatchObject({ mediaType: "image/png", name: "a.png" });
    await expect(readMedia({ ...request, supports: () => false })).rejects.toThrow(
      "cannot view images",
    );
  });

  test("attaches a PDF only when the model reads PDFs and no page range is given", async () => {
    const request = { bytes: buildPdf(PAGES), name: "a.pdf", mediaType: PDF_MEDIA_TYPE };
    const native = await readMedia({ ...request, supports: () => true });
    expect(native.media).toHaveLength(1);
    expect(native.media[0]!.pages).toBe(2);
    const text = await readMedia({ ...request, supports: () => false });
    expect(text.media).toEqual([]);
    expect(text.text).toContain("--- page 1 ---");
    expect(text.text).toContain("Quarterly (draft) report");
    const ranged = await readMedia({ ...request, pages: "2", supports: () => true });
    expect(ranged.text).not.toContain("page 1 ---");
    await expect(readMedia({ ...request, pages: "9", supports: () => true })).rejects.toThrow(
      "only 2 pages",
    );
  });

  test("recognizes formats by content", () => {
    expect(sniffMediaType(PNG)).toBe("image/png");
    expect(sniffMediaType(buildPdf(PAGES))).toBe(PDF_MEDIA_TYPE);
    expect(sniffMediaType(Buffer.from("RIFF\0\0\0\0WEBPVP8 "))).toBe("image/webp");
    expect(sniffMediaType(Buffer.from("hello"))).toBeUndefined();
    const jpeg = Buffer.alloc(32);
    jpeg.set([0xff, 0xd8, 0xff, 0xe0, 0, 4, 0, 0, 0xff, 0xc0, 0, 17, 8, 0, 5, 0, 7]);
    expect(readImageSize(jpeg, "image/jpeg")).toEqual({ width: 7, height: 5 });
  });
});

describe("MediaStore", () => {
  test("stores content once, privately, and only loads its own files", () => {
    const first = store.save({ mediaType: "image/png", data: PNG, name: "a.png" });
    expect(store.save({ mediaType: "image/png", data: PNG }).ref).toBe(first.ref);
    expect(statSync(path.join(root, first.ref)).mode & 0o777).toBe(0o600);
    expect(new MediaStore(root).load(first.ref)).toBe(PNG.toString("base64"));
    expect(store.load("media/../../etc/passwd")).toBeUndefined();
    expect(store.load(`media/${"0".repeat(64)}.png`)).toBeUndefined();
    expect(() => store.save({ mediaType: "image/tiff", data: PNG })).toThrow("Unsupported");
  });
});

describe("provider payloads", () => {
  const node = (id: string, role: "user" | "assistant", irView: object): ContextNode => ({
    nodeId: id,
    parentId: null,
    laneId: "l",
    epoch: 1,
    role,
    irView: { role, text: "", ...irView },
    rawProviderBlocks: [],
    provider: "p",
    modelId: "m",
    toolCallIds: [],
  });

  function format(adapter: ProviderAdapter, load = store.load) {
    const image: MediaBlock = store.save({ mediaType: "image/png", data: PNG });
    const pdf = store.save({ mediaType: PDF_MEDIA_TYPE, data: buildPdf(PAGES), name: "a.pdf" });
    const result: ToolResult = { toolUseId: "c1", content: "seen", isError: false, media: [image] };
    const nodes = [
      node("n1", "user", { text: "look", media: [pdf] }),
      node("n2", "assistant", { toolCalls: [{ id: "c1", name: "read_file", args: {} }] }),
      node("n3", "user", { toolResults: [result] }),
    ];
    const request = adapter.formatRequest({
      requestId: "r",
      laneId: "l",
      modelId: "m",
      effort: "",
      systemPrompt: "",
      tools: [],
      nodes,
      loadMedia: load,
    });
    return JSON.parse(request.serializedPayload);
  }

  test("anthropic puts documents in messages and images in tool results", () => {
    const { messages } = format(new AnthropicAdapter());
    expect(messages[0].content.map(({ type }: { type: string }) => type)).toEqual(["document", "text"]);
    expect(messages[2].content[0].content[1]).toMatchObject({
      type: "image",
      source: { type: "base64", media_type: "image/png", data: PNG.toString("base64") },
    });
  });

  test("gemini nests images in the function response", () => {
    const { contents } = format(new GeminiAdapter());
    expect(contents[0].parts[0].inlineData.mimeType).toBe(PDF_MEDIA_TYPE);
    expect(contents[2].parts[0].functionResponse.parts[0].inlineData.mimeType).toBe("image/png");
  });

  test("openai sends tool images in a following user message", () => {
    const { messages } = format(new OpenAICompatAdapter());
    expect(messages[0].content[0]).toMatchObject({ type: "file", file: { filename: "a.pdf" } });
    expect(messages[2]).toEqual({ role: "tool", tool_call_id: "c1", content: "seen" });
    expect(messages[3].content[0].image_url.url).toStartWith("data:image/png;base64,");
  });

  test("a missing file leaves the text intact", () => {
    const { messages } = format(new AnthropicAdapter(), () => undefined);
    expect(messages[2].content[0].content).toBe("seen");
  });
});

test("read_file stores an image and replays it from the session", async () => {
  writeFileSync(path.join(root, "shot.png"), PNG);
  let step = 0;
  const adapter = Object.assign(
    new CacheSimAdapter({
      modelId: "claude-sonnet-5-6",
      responder: () => {
        step += 1;
        const toolCalls = [{ id: "c1", name: "read_file", args: { path: "shot.png" } }];
        return step === 1
          ? { stopReason: "tool_use", text: "", toolCalls, rawProviderBlocks: toolCalls }
          : { stopReason: "end_turn", text: "ok" };
      },
    }),
    { supportsMedia: () => true },
  );
  const { lane, store: session, media } = createWiredApiLane({
    projectRoot: root,
    baseDir: path.join(root, ".home"),
    adapter,
    permissions: new AllowAllPermissionPolicy(),
  });
  for await (const event of lane.runTurn({ text: "look at it" })) void event;
  const [result] = lane.tree.getActivePath()[2]!.irView.toolResults!;
  expect(result!.content).toContain("Image shot.png");
  expect(media.load(result!.media![0]!.ref)).toBe(PNG.toString("base64"));
  expect(estimateMediaTokens(result!.media)).toBe(1_600);
  await session.close();
});
