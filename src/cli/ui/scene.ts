import type { TermCaps } from "./caps.js";

export type Rgb = readonly [number, number, number];

export interface Palette {
  stem: Rgb;
  branch: Rgb;
  sun: Rgb;
  night: Rgb;
  dusk: Rgb;
  ground: Rgb;
  text: Rgb;
  spark: Rgb;
  star: Rgb;
  bands: readonly Rgb[];
}

export interface Moment {
  stem: number;
  branch: number;
  sun: number;
  light: number;
  dusk: number;
  iris: number;
  opening: number;
  clock: number;
}

const DARK: Palette = {
  stem: [237, 125, 79],
  branch: [201, 93, 114],
  sun: [246, 180, 75],
  night: [50, 41, 57],
  dusk: [45, 43, 68],
  ground: [46, 38, 54],
  text: [247, 234, 216],
  spark: [246, 180, 75],
  star: [226, 219, 238],
  bands: [[128, 70, 58], [112, 61, 57], [97, 54, 57], [84, 49, 56], [73, 45, 56], [64, 43, 56], [57, 42, 57]],
};

const LIGHT: Palette = {
  stem: [224, 106, 53],
  branch: [184, 79, 99],
  sun: [227, 154, 20],
  night: [251, 246, 238],
  dusk: [226, 222, 240],
  ground: [243, 230, 212],
  text: [58, 42, 51],
  spark: [224, 106, 53],
  star: [150, 128, 176],
  bands: [[253, 220, 160], [252, 225, 175], [251, 230, 189], [251, 234, 202], [251, 238, 213], [251, 241, 223], [251, 244, 231]],
};

const MARK_HEIGHT = 56;
const MARK_WIDTH = 52;
const CENTER_X = 32;
const CENTER_Y = 49;
const BASE = 60;
const STEM = { left: 6, right: 16 };
const ARCH_RADIUS = 21;
const ARCH_HALF = 5;
const SUN = 11;
const ARC_SHARE = 0.85;
const ARC_LENGTH = (Math.PI * ARCH_RADIUS) / ARC_SHARE;
const HORIZON_SHARE = 0.7;
const SPARK_COLUMNS = 7;
const STAR_AREA = 90;
const HALO = 34;
const RIM = 1.2;
const SHADES_PER_PIXEL = 4;

export const clamp = (value: number): number => Math.min(1, Math.max(0, value));
export const phase = (progress: number, from: number, to: number): number =>
  clamp((progress - from) / (to - from));
export const mix = (from: Rgb, to: Rgb, share: number): Rgb => [
  Math.round(from[0] + (to[0] - from[0]) * share),
  Math.round(from[1] + (to[1] - from[1]) * share),
  Math.round(from[2] + (to[2] - from[2]) * share),
];
const fraction = (value: number): number => value - Math.floor(value);
const scatter = (seed: number): number => fraction(Math.sin(seed * 127.1 + 11.7) * 43_758.5453);
const pack = ([red, green, blue]: Rgb, isVisible = true): number =>
  (((isVisible ? 255 : 0) << 24) | (blue << 16) | (green << 8) | red) >>> 0;
const unpack = (pixel: number): Rgb => [pixel & 255, (pixel >>> 8) & 255, (pixel >>> 16) & 255];

export function paletteOf(theme: TermCaps["theme"]): Palette {
  return theme === "light" ? LIGHT : DARK;
}

export interface SceneSize {
  columns: number;
  rows: number;
  width: number;
  height: number;
}

export class Scene {
  readonly size: SceneSize;
  readonly pixels: Uint32Array;
  readonly captionRow: number;
  private readonly palette: Palette;
  private readonly shadeOf: Uint16Array;
  private readonly shades: Uint32Array;
  private readonly horizon: number;
  private readonly scale: number;
  private readonly stemHeight: number;
  private readonly originX: number;
  private readonly originY: number;
  private readonly sunX: number;
  private readonly sunY: number;
  private readonly reach: number;
  private readonly unitX: number;
  private readonly unitY: number;
  private readonly soft: number;

  constructor(size: SceneSize, theme: TermCaps["theme"]) {
    this.size = size;
    const { columns, rows, width, height } = size;
    const tall = rows * 2;
    this.palette = paletteOf(theme);
    this.unitX = columns / width;
    this.unitY = tall / height;
    this.soft = Math.sqrt(this.unitX * this.unitY);
    this.scale =
      Math.max(3, Math.round(Math.min((tall * 0.52) / MARK_HEIGHT, (columns * 0.5) / MARK_WIDTH) * 10)) / 10;
    this.stemHeight = Math.round(MARK_HEIGHT * this.scale) / this.scale;
    this.horizon = Math.round((tall * HORIZON_SHARE) / 2) * 2;
    this.originX = Math.round((columns - MARK_WIDTH * this.scale) / 2) - STEM.left * this.scale;
    this.originY = this.horizon - BASE * this.scale;
    this.sunX = this.originX + CENTER_X * this.scale;
    this.sunY = this.originY + CENTER_Y * this.scale;
    this.reach = Math.hypot(
      Math.max(this.sunX, columns - this.sunX),
      Math.max(this.sunY, tall - this.sunY),
    );
    this.captionRow = Math.min(rows - 2, this.horizon / 2 + Math.max(1, Math.round(rows * 0.08)));
    this.pixels = new Uint32Array(width * height);
    this.shades = new Uint32Array(Math.ceil((this.reach / this.soft) * SHADES_PER_PIXEL) + 2);
    this.shadeOf = new Uint16Array(width * height);
    for (let y = 0, index = 0; y < height; y += 1) {
      const down = ((y + 0.5) * this.unitY - this.sunY) ** 2;
      for (let x = 0; x < width; x += 1, index += 1) {
        const distance = Math.sqrt(((x + 0.5) * this.unitX - this.sunX) ** 2 + down);
        this.shadeOf[index] = Math.round((distance / this.soft) * SHADES_PER_PIXEL);
      }
    }
  }

  render(moment: Moment): Uint32Array {
    this.paintSky(moment);
    this.paintStars(moment);
    this.paintSparks(moment);
    this.paintGround(moment);
    this.paintMark(moment);
    this.closeIris(moment);
    this.closeHorizon(moment);
    return this.pixels;
  }

  sample(column: number, row: number): { color: Rgb; isVisible: boolean } {
    const x = Math.floor((column + 0.5) / this.unitX);
    const y = Math.floor((row * 2 + 1) / this.unitY);
    const pixel = this.pixels[y * this.size.width + x] ?? 0;
    return { color: unpack(pixel), isVisible: pixel >>> 24 > 127 };
  }

  private shadeAt(distance: number, { light, dusk, clock }: Moment): Rgb {
    const { bands, night, spark, sun } = this.palette;
    const dark = mix(night, this.palette.dusk, dusk);
    const edge = light * this.reach - distance;
    if (edge < -this.soft) return dark;
    const bandWidth = this.reach / bands.length;
    const place = distance / bandWidth + Math.sin(clock * 9 - distance / bandWidth) * 0.12;
    const band = Math.min(bands.length - 1, Math.max(0, Math.floor(place)));
    const next = bands[Math.min(bands.length - 1, band + 1)]!;
    const flat = mix(bands[band]!, next, clamp(1 - ((band + 1 - place) * bandWidth) / this.soft));
    const warm = mix(flat, sun, 0.3 * light * Math.exp(-((distance / (HALO * this.scale)) ** 2)));
    const rim = light < 1 && light > 0 ? 0.35 * clamp(1 - edge / 2) : 0;
    return mix(dark, mix(mix(warm, dark, dusk), spark, rim * (1 - dusk)), clamp(edge / this.soft + 1));
  }

  private paintSky(moment: Moment): void {
    const { shades, shadeOf, pixels } = this;
    for (let index = 0; index < shades.length; index += 1) {
      shades[index] = pack(this.shadeAt((index * this.soft) / SHADES_PER_PIXEL, moment));
    }
    const end = Math.round(this.horizon / this.unitY) * this.size.width;
    for (let index = 0; index < end; index += 1) pixels[index] = shades[shadeOf[index]!]!;
  }

  private paintDot(centerX: number, centerY: number, radius: number, color: Rgb, strength: number): void {
    const { width } = this.size;
    const spread = radius + this.soft;
    const lowest = Math.round(this.horizon / this.unitY) - 1;
    const fromX = Math.max(0, Math.floor((centerX - spread) / this.unitX));
    const toX = Math.min(width - 1, Math.ceil((centerX + spread) / this.unitX));
    const fromY = Math.max(0, Math.floor((centerY - spread) / this.unitY));
    const toY = Math.min(lowest, Math.ceil((centerY + spread) / this.unitY));
    for (let y = fromY; y <= toY; y += 1) {
      for (let x = fromX; x <= toX; x += 1) {
        const distance = Math.hypot((x + 0.5) * this.unitX - centerX, (y + 0.5) * this.unitY - centerY);
        this.blend(y * width + x, color, strength * clamp((spread - distance) / spread) ** 1.5);
      }
    }
  }

  private blend(index: number, color: Rgb, share: number): void {
    if (share > 0.01) this.pixels[index] = pack(mix(unpack(this.pixels[index]!), color, share));
  }

  private paintStars({ dusk, light, clock }: Moment): void {
    if (dusk <= 0) return;
    const { columns } = this.size;
    const count = Math.round((columns * this.horizon) / STAR_AREA);
    for (let index = 0; index < count; index += 1) {
      const x = scatter(index + 300) * columns;
      const y = scatter(index + 700) * this.horizon * 0.92;
      const distance = Math.hypot(x - this.sunX, y - this.sunY);
      const isOut = clamp((distance - light * this.reach * 0.8) / 8);
      const twinkle = 0.65 + 0.35 * Math.sin(clock * 14 + index * 2.4);
      const size = 0.28 + scatter(index + 900) ** 4 * 0.6;
      this.paintDot(x, y, size, this.palette.star, dusk * isOut * twinkle);
    }
  }

  private paintSparks({ light, clock, dusk }: Moment): void {
    const { columns } = this.size;
    for (let index = 0; index < columns / SPARK_COLUMNS; index += 1) {
      const life = fraction(scatter(index) + clock * (0.7 + scatter(index + 90) * 0.6));
      const y = this.horizon - 1 - life * this.horizon * 0.9;
      const x = scatter(index + 40) * columns + Math.sin(life * 6 + index) * 2;
      const isLit = Math.hypot(x - this.sunX, y - this.sunY) < light * this.reach;
      if (isLit) this.paintDot(x, y, 0.5, this.palette.spark, light * (1 - dusk) * (1 - life) ** 1.5);
    }
  }

  private paintGround({ light, clock, sun }: Moment): void {
    const { width, height, rows } = this.size;
    const first = Math.round(this.horizon / this.unitY);
    this.pixels.fill(pack(this.palette.ground), first * width);
    const strength = Math.min(light, sun);
    if (strength <= 0) return;
    for (let y = first; y < height; y += 1) {
      const depth = (y + 0.5) * this.unitY - this.horizon;
      const far = depth / (rows * 2 - this.horizon);
      const half = (SUN + 16 * far) * this.scale;
      const wave = Math.sin(depth * 2.1 - clock * 16) + Math.sin(depth * 0.9 + clock * 9) * 0.6;
      const aroundCaption = Math.abs((y + 0.5) * this.unitY - this.captionRow * 2 - 1);
      const calm = clamp((aroundCaption - 1) / 1.2);
      const fade = strength * 0.5 * (1 - far) ** 1.4 * calm;
      const reachX = half * clamp(0.75 + wave * 0.3);
      const from = Math.max(0, Math.floor((this.sunX - reachX) / this.unitX));
      const to = Math.min(width - 1, Math.ceil((this.sunX + reachX) / this.unitX));
      const crest = clamp(0.35 + wave * 0.65);
      for (let x = from; x <= to; x += 1) {
        const side = Math.abs((x + 0.5) * this.unitX - this.sunX) / reachX;
        this.blend(y * width + x, this.palette.sun, fade * crest * clamp((1 - side) * 3));
      }
    }
  }

  private paintMark(moment: Moment): void {
    const { width, height } = this.size;
    const { scale, originX, originY, soft, palette } = this;
    const right = originX + (CENTER_X + ARCH_RADIUS + ARCH_HALF) * scale;
    const fromX = Math.max(0, Math.floor((originX + STEM.left * scale) / this.unitX) - 1);
    const toX = Math.min(width - 1, Math.ceil(right / this.unitX) + 1);
    const fromY = Math.max(0, Math.floor((originY + (BASE - this.stemHeight) * scale) / this.unitY) - 1);
    const toY = Math.min(height, Math.round(this.horizon / this.unitY)) - 1;
    const sunDrop = (1 - moment.sun) * (BASE - CENTER_Y + SUN + 1);
    const stemTop = BASE - this.stemHeight * moment.stem;
    const cover = (distance: number): number => clamp(0.5 - (distance * scale) / soft);
    for (let row = fromY; row <= toY; row += 1) {
      const y = ((row + 0.5) * this.unitY - originY) / scale;
      const rise = Math.min(0, y - CENTER_Y);
      const sunRise = Math.min(0, y - sunDrop - CENTER_Y);
      for (let column = fromX; column <= toX; column += 1) {
        const x = ((column + 0.5) * this.unitX - originX) / scale;
        const index = row * width + column;
        const side = x - CENTER_X;
        this.blend(index, palette.sun, cover(Math.sqrt(side * side + sunRise * sunRise) - SUN));
        const turned =
          y < CENTER_Y
            ? (1 - Math.atan2(-rise, side) / Math.PI) * ARC_SHARE
            : ARC_SHARE + ((1 - ARC_SHARE) * (y - CENTER_Y)) / (BASE - CENTER_Y);
        const ring = Math.abs(Math.sqrt(side * side + rise * rise) - ARCH_RADIUS) - ARCH_HALF;
        const grown = moment.branch >= 1 ? -1 : (turned - moment.branch) * ARC_LENGTH;
        this.blend(index, palette.branch, cover(Math.max(ring, grown, STEM.right - x - 0.5)));
        const stem = Math.max(STEM.left - x, x - STEM.right, stemTop - y);
        this.blend(index, palette.stem, moment.stem > 0 ? cover(stem) : 0);
      }
    }
  }

  private closeIris({ iris }: Moment): void {
    if (iris >= 1) return;
    const { pixels, shadeOf, palette } = this;
    const edge = (iris * this.reach * SHADES_PER_PIXEL) / this.soft;
    const rimWidth = (RIM * SHADES_PER_PIXEL) / this.soft;
    const hidden = pack(palette.sun, false);
    for (let index = 0; index < pixels.length; index += 1) {
      const depth = edge - shadeOf[index]!;
      if (depth <= 0) pixels[index] = hidden;
      else if (depth < rimWidth) {
        pixels[index] = pack(mix(palette.sun, unpack(pixels[index]!), depth / rimWidth));
      }
    }
  }

  private closeHorizon({ opening }: Moment): void {
    if (opening >= 1) return;
    const { width, height, columns, rows } = this.size;
    const { pixels, palette, horizon, sunX } = this;
    const spread = phase(opening, 0.35, 1) ** 2;
    const tall = 0.5 + spread * rows * 2;
    const wide = phase(opening, 0, 0.45) * Math.max(sunX, columns - sunX) * 1.02;
    const hidden = pack(palette.sun, false);
    for (let y = 0; y < height; y += 1) {
      const away = Math.abs((y + 0.5) * this.unitY - horizon);
      const start = y * width;
      if (away > tall) {
        pixels.fill(hidden, start, start + width);
        continue;
      }
      const shine = Math.max((1 - spread) * clamp(1.6 - away / 1.2), clamp(1 - (tall - away) / RIM));
      for (let x = 0; x < width; x += 1) {
        const index = start + x;
        const isInside = Math.abs((x + 0.5) * this.unitX - sunX) < wide;
        pixels[index] = isInside ? pack(mix(unpack(pixels[index]!), palette.sun, shine)) : hidden;
      }
    }
  }
}
