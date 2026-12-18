import {
  defaults,
  settingsError,
  type SliceSettings,
} from "./sliceSettings.ts";
import type { Sublayer } from "./palette.ts";

const limit = 200 * 1024 ** 2;
const pathLimit = 1024 ** 3;

export function checkFileSize(name: string, size: number) {
  if (size <= limit) return;
  if (!/\.b?gcode$/i.test(name)) throw Error("File exceeds the 200 MiB limit.");
  if (size > pathLimit) throw Error("File exceeds the 1 GiB limit.");
}

export type ReportMemory = (workingBytes: number) => void;

export const stride = 15;
export const chunkSize = 65536;
export type Model = {
  chunks: Float32Array[];
  layers: number[];
  framing?: { el: number; width: number; height: number };
  low: number[];
  high: number[];
  tools: number[];
  colors: string[];
  // Presence enables blending. Full Spectrum projects can keep their own physical colors.
  colorMix?: Record<number, string> | "spectrum";
  sublayers?: [number, Sublayer[]][];
  beadProfile?: [number, number];
  sliceSettings?: SliceSettings;
  repair?: "winding" | "gap" | "vase" | "base";
};

export async function read(
  bytes: Uint8Array,
  name: string,
  plate: string | undefined,
  progress: ((message: string) => void) | undefined,
  settings: SliceSettings | (() => Promise<SliceSettings>) = defaults,
  mtl = "",
  report: ReportMemory | undefined,
  parser: typeof import("./core.ts").parseCore,
) {
  async function slice() {
    const options =
      typeof settings === "function" ? await settings() : settings;
    const error = settingsError(options);
    if (error) throw Error(error);
    progress?.("Preparing model…");
    const { sliceModel } = await import("./slice.ts");
    return {
      model: await sliceModel(bytes, name, options, progress, mtl, report),
    };
  }
  if (/\.(stl|obj|step|stp)$/i.test(name)) return slice();
  report?.(bytes.byteLength);
  const result = await parser(bytes, name, plate, report);
  if ("plates" in result && !result.plates.length) return slice();
  return result;
}

export function rotationBounds(
  { low, high, chunks }: Model,
  lookInside = false,
) {
  const [cx, cy, cz] = low.map((v, i) => (high[i] + v) / 2);
  const flat =
    high[2] - low[2] < 0.35 * Math.max(high[0] - low[0], high[1] - low[1]);
  const el = flat || lookInside ? 38 : 22;
  const angle = (el * Math.PI) / 180;
  const sin = Math.sin(angle),
    cos = Math.cos(angle);
  // Each endpoint sweeps a circle. Include the bead width and both layer faces.
  let width = 0,
    height = 0;
  for (const chunk of chunks) {
    for (let i = 0; i < chunk.length; i += stride) {
      for (let end = 0; end < 2; end++) {
        const p = i + 3 * end,
          section = i + (end ? 13 : 6);
        const x = chunk[p] - cx,
          y = chunk[p + 1] - cy,
          z = chunk[p + 2] - cz;
        const radius = Math.sqrt(x * x + y * y) + chunk[section] / 2;
        const vertical = Math.max(
          Math.abs(z),
          Math.abs(z - chunk[section + 1]),
        );
        width = Math.max(width, 2 * radius);
        height = Math.max(height, 2 * (vertical * cos + radius * sin));
      }
    }
  }
  return { el, width, height };
}
