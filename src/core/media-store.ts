import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import type { MediaBlock } from "./types.js";

export const PDF_MEDIA_TYPE = "application/pdf";
const EXTENSIONS: Readonly<Record<string, string>> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
  [PDF_MEDIA_TYPE]: "pdf",
};
const REF_PATTERN = /^media\/[0-9a-f]{64}\.(?:png|jpg|gif|webp|pdf)$/;
const MAX_CACHED_CHARS = 64 * 1024 * 1024;
const IMAGE_TOKENS = 1_600;
const PDF_PAGE_TOKENS = 2_500;

export type LoadMedia = (ref: string) => string | undefined;

export interface RawMedia {
  mediaType: string;
  data: Uint8Array;
  name?: string;
  pages?: number;
}

export function isImageType(mediaType: string): boolean {
  return mediaType.startsWith("image/");
}

export function estimateMediaTokens(media: readonly MediaBlock[] = []): number {
  return media.reduce(
    (total, { mediaType, pages = 1 }) =>
      total + (isImageType(mediaType) ? IMAGE_TOKENS : pages * PDF_PAGE_TOKENS),
    0,
  );
}

export function sniffMediaType(bytes: Uint8Array): string | undefined {
  const head = Buffer.from(bytes.subarray(0, 16));
  if (head.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"))) return "image/png";
  if (head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return "image/jpeg";
  const text = head.toString("latin1");
  if (/^GIF8[79]a/.test(text)) return "image/gif";
  if (text.startsWith("RIFF") && text.slice(8, 12) === "WEBP") return "image/webp";
  return text.startsWith("%PDF-") ? PDF_MEDIA_TYPE : undefined;
}

export class MediaStore {
  private readonly sessionDir: string;
  private readonly cache = new Map<string, string>();
  private cachedChars = 0;

  constructor(sessionDir: string) {
    this.sessionDir = sessionDir;
  }

  save({ mediaType, data, name, pages }: RawMedia): MediaBlock {
    const extension = EXTENSIONS[mediaType];
    if (!extension) throw new Error(`Unsupported media type ${mediaType}`);
    const digest = createHash("sha256").update(data).digest("hex");
    const ref = `media/${digest}.${extension}`;
    const filePath = path.join(this.sessionDir, ref);
    mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
    const temporary = `${filePath}.${process.pid}.tmp`;
    writeFileSync(temporary, data, { mode: 0o600 });
    renameSync(temporary, filePath);
    return {
      ref,
      mediaType,
      bytes: data.byteLength,
      ...(name === undefined ? {} : { name }),
      ...(pages === undefined ? {} : { pages }),
    };
  }

  readonly load: LoadMedia = (ref) => {
    const cached = this.cache.get(ref);
    if (cached !== undefined) return cached;
    if (!REF_PATTERN.test(ref)) return undefined;
    try {
      const encoded = readFileSync(path.join(this.sessionDir, ref)).toString("base64");
      if (this.cachedChars + encoded.length > MAX_CACHED_CHARS) {
        this.cache.clear();
        this.cachedChars = 0;
      }
      this.cache.set(ref, encoded);
      this.cachedChars += encoded.length;
      return encoded;
    } catch {
      return undefined;
    }
  };
}

export interface LoadedMedia extends MediaBlock {
  data: string;
}

export function loadAll(
  media: readonly MediaBlock[] = [],
  load: LoadMedia | undefined,
): LoadedMedia[] {
  return media.flatMap((block) => {
    const data = load?.(block.ref);
    return data === undefined ? [] : [{ ...block, data }];
  });
}
