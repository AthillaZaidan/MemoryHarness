import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { isImageType, PDF_MEDIA_TYPE, type RawMedia } from "./media-store.js";
import {
  countPdfPages,
  extractPdfText,
  parsePageRange,
  PdfError,
  type PdfPageRange,
  type PdfText,
} from "./pdf-text.js";

const MAX_IMAGE_BYTES = 3_750_000;
const MAX_IMAGE_SIDE = 8_000;
const RESIZED_SIDE = 2_000;
const MAX_NATIVE_PDF_BYTES = 20 * 1024 * 1024;
const MAX_NATIVE_PDF_PAGES = 100;
const CONVERT_TIMEOUT_MS = 30_000;
const MAX_TOOL_OUTPUT = 64 * 1024 * 1024;

const run = promisify(execFile);

export type SupportsMedia = (mediaType: string) => boolean | Promise<boolean>;

export interface ReadMediaRequest {
  bytes: Buffer;
  name: string;
  mediaType: string;
  pages?: string;
  supports: SupportsMedia;
}

export interface MediaReading {
  text: string;
  media: RawMedia[];
}

interface ImageSize {
  width: number;
  height: number;
}

function readJpegSize(bytes: Buffer): ImageSize | undefined {
  let offset = 2;
  while (offset + 9 < bytes.length && bytes[offset] === 0xff) {
    const marker = bytes[offset + 1]!;
    const isFrame = marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker);
    if (isFrame) {
      return { height: bytes.readUInt16BE(offset + 5), width: bytes.readUInt16BE(offset + 7) };
    }
    offset += 2 + bytes.readUInt16BE(offset + 2);
  }
  return undefined;
}

export function readImageSize(bytes: Buffer, mediaType: string): ImageSize | undefined {
  if (bytes.length < 30) return undefined;
  switch (mediaType) {
    case "image/png":
      return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
    case "image/gif":
      return { width: bytes.readUInt16LE(6), height: bytes.readUInt16LE(8) };
    case "image/jpeg":
      return readJpegSize(bytes);
    default:
      return undefined;
  }
}

function describeBytes(bytes: number): string {
  return bytes >= 1_000_000 ? `${(bytes / 1_000_000).toFixed(1)} MB` : `${Math.ceil(bytes / 1_000)} KB`;
}

async function shrinkImage(bytes: Buffer): Promise<Buffer> {
  const directory = await mkdtemp(path.join(tmpdir(), "mh-image-"));
  const source = path.join(directory, "source");
  const target = path.join(directory, "target.jpg");
  const bounds = `${RESIZED_SIDE}x${RESIZED_SIDE}>`;
  const attempts: [string, string[]][] = [
    ["sips", ["-s", "format", "jpeg", "-Z", String(RESIZED_SIDE), source, "--out", target]],
    ["magick", [source, "-resize", bounds, target]],
    ["convert", [source, "-resize", bounds, target]],
  ];
  try {
    await writeFile(source, bytes, { mode: 0o600 });
    for (const [command, args] of attempts) {
      try {
        await run(command, args, { timeout: CONVERT_TIMEOUT_MS });
        return await readFile(target);
      } catch {
        continue;
      }
    }
    throw new Error("the image is too large to send, and no tool is available to resize it");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

async function readImage({ bytes, name, mediaType }: ReadMediaRequest): Promise<MediaReading> {
  const size = readImageSize(bytes, mediaType);
  const dimensions = size ? `, ${size.width}x${size.height}` : "";
  const label = `Image ${name} (${mediaType}, ${describeBytes(bytes.length)}${dimensions})`;
  const isTooLarge =
    bytes.length > MAX_IMAGE_BYTES || Math.max(size?.width ?? 0, size?.height ?? 0) > MAX_IMAGE_SIDE;
  if (!isTooLarge) return { text: `${label}, attached.`, media: [{ mediaType, data: bytes, name }] };
  const data = await shrinkImage(bytes);
  return {
    text: `${label}, attached after resizing to fit ${RESIZED_SIDE} pixels.`,
    media: [{ mediaType: "image/jpeg", data, name }],
  };
}

async function extractWithPoppler(bytes: Buffer, range?: PdfPageRange): Promise<PdfText> {
  const directory = await mkdtemp(path.join(tmpdir(), "mh-pdf-"));
  const source = path.join(directory, "source.pdf");
  try {
    await writeFile(source, bytes, { mode: 0o600 });
    const limits = range ? ["-f", String(range.first), "-l", String(range.last)] : [];
    const { stdout } = await run("pdftotext", ["-layout", ...limits, source, "-"], {
      timeout: CONVERT_TIMEOUT_MS,
      maxBuffer: MAX_TOOL_OUTPUT,
    });
    const first = range?.first ?? 1;
    const pages = stdout
      .split("\f")
      .slice(0, -1)
      .map((text, index) => ({ number: first + index, text: text.trimEnd() }));
    const { stdout: info } = await run("pdfinfo", [source], { timeout: CONVERT_TIMEOUT_MS });
    const pageCount = Number(/^Pages:\s+(\d+)/m.exec(info)?.[1] ?? first + pages.length - 1);
    return { pageCount, pages };
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

async function extractText(bytes: Buffer, range?: PdfPageRange): Promise<PdfText> {
  try {
    return await extractWithPoppler(bytes, range);
  } catch {
    return extractPdfText(bytes, range);
  }
}

function tryCountPages(bytes: Buffer): number | undefined {
  try {
    return countPdfPages(bytes) || undefined;
  } catch {
    return undefined;
  }
}

async function readPdf(request: ReadMediaRequest): Promise<MediaReading> {
  const { bytes, name, pages, supports } = request;
  const range = pages === undefined ? undefined : parsePageRange(pages);
  const size = describeBytes(bytes.length);
  if (!range && bytes.length <= MAX_NATIVE_PDF_BYTES && (await supports(PDF_MEDIA_TYPE))) {
    const count = tryCountPages(bytes);
    if (count !== undefined && count <= MAX_NATIVE_PDF_PAGES) {
      return {
        text: `PDF ${name} (${size}, ${count} pages), attached.`,
        media: [{ mediaType: PDF_MEDIA_TYPE, data: bytes, name: path.basename(name), pages: count }],
      };
    }
  }
  const { pageCount, pages: extracted } = await extractText(bytes, range);
  if (extracted.length === 0) {
    throw new PdfError(range ? `the PDF has only ${pageCount} pages` : "the PDF has no readable pages");
  }
  const hasText = extracted.some(({ text }) => text.trim());
  const body = extracted.map(({ number, text }) => `--- page ${number} ---\n${text}`).join("\n\n");
  const note = hasText ? "" : "\n[No text found; the pages are probably scanned images.]";
  return { text: `PDF ${name} (${size}, ${pageCount} pages)\n${body}${note}`, media: [] };
}

export async function readMedia(request: ReadMediaRequest): Promise<MediaReading> {
  const { mediaType, supports, name } = request;
  if (!isImageType(mediaType)) return readPdf(request);
  if (!(await supports(mediaType))) {
    throw new Error(`${name} is an image, and this model cannot view images`);
  }
  return readImage(request);
}
