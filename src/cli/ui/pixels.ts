import { promisify } from "node:util";
import { deflate } from "node:zlib";
import type { Caption } from "./cells.js";
import { mix, type Scene } from "./scene.js";

const compress = promisify(deflate);
const IMAGE_IDS = [48_211, 48_212] as const;
const CHUNK_CHARS = 4_096;

export async function encodePixels({ pixels, size }: Scene, frame: number): Promise<string> {
  const { columns, rows, width, height } = size;
  const packed = await compress(new Uint8Array(pixels.buffer), { level: 1 });
  const payload = packed.toString("base64");
  const shown = IMAGE_IDS[frame % 2]!;
  const old = IMAGE_IDS[(frame + 1) % 2]!;
  let text = "\x1b[H";
  for (let start = 0; start < payload.length; start += CHUNK_CHARS) {
    const head =
      start === 0
        ? `a=T,f=32,o=z,s=${width},v=${height},c=${columns},r=${rows},i=${shown},p=1,z=-1,C=1,`
        : "";
    const more = start + CHUNK_CHARS < payload.length ? 1 : 0;
    text += `\x1b_G${head}q=2,m=${more};${payload.slice(start, start + CHUNK_CHARS)}\x1b\\`;
  }
  return frame === 0 ? text : `${text}\x1b_Ga=d,d=I,i=${old},q=2\x1b\\`;
}

export function clearPixels(): string {
  return IMAGE_IDS.map((id) => `\x1b_Ga=d,d=I,i=${id},q=2\x1b\\`).join("");
}

export function encodeCaption(scene: Scene, { row, letters }: Caption): string {
  return letters
    .map(({ column, letter, color, share }) => {
      const { color: back, isVisible } = scene.sample(column, row);
      const at = `\x1b[${row + 1};${column + 1}H`;
      if (!isVisible || share === 0) return `${at}\x1b[0m `;
      return `${at}\x1b[38;2;${mix(back, color, share).join(";")}m${letter}`;
    })
    .join("");
}
