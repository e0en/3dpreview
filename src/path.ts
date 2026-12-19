import { defaults, type SliceSettings } from "./sliceSettings.ts";
import type { Sublayer } from "./palette.ts";

const limit = 200 * 1024 ** 2;
const pathLimit = 1024 ** 3;

export function checkFileSize(name: string, size: number) {
  if (size <= limit) return;
  if (!/\.b?gcode$/i.test(name)) throw Error("File exceeds the 200 MiB limit.");
  if (size > pathLimit) throw Error("File exceeds the 1 GiB limit.");
}

export type ReportMemory = (workingBytes: number) => void;

import { stride } from "./pathLayout.ts";

// Layer ends are cumulative path counts. Read the last extrusion before GPU upload releases the chunks.
export function layerHeights({ chunks, layers, low }: Model) {
  let chunk = 0,
    base = 0;
  return Float32Array.from(layers, (end) => {
    if (!end) return low[2];
    while (end > base + chunks[chunk].length / stride) {
      base += chunks[chunk++].length / stride;
    }
    return chunks[chunk][(end - base - 1) * stride + 5];
  });
}

export { stride, pathAttributes } from "./pathLayout.ts";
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
  repair?: "winding" | "flap" | "gap" | "vase" | "base";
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
