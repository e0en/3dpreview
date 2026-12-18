import url from "../native/target/wasm32-unknown-unknown/release/fdm_preview.wasm?url";
import {
  chunkSize,
  stride,
  parse,
  type Model,
  type ReportMemory,
} from "./path.ts";
import type { Palette } from "./palette.ts";

type Core = {
  memory: WebAssembly.Memory;
  input(length: number): number;
  parse(): number;
  metadata(): number;
  segments(): number;
  medium(
    color: number,
    clear: number,
    reference: number,
    scatter: number,
  ): number;
};

async function instantiate() {
  const response = await fetch(url);
  if (!response.ok) throw Error("Cannot load preview core.");
  const { instance } = await WebAssembly.instantiate(
    await response.arrayBuffer(),
  );
  return instance.exports as unknown as Core;
}

export async function loadMedium() {
  const core = await instantiate();
  return (color: string, clear: number, reference = 0, scatter = 1) => {
    const offset = core.medium(
      Number.parseInt(color.slice(1), 16),
      clear,
      reference,
      scatter,
    );
    const data = new Float64Array(core.memory.buffer, offset, 8);
    return { absorption: data.slice(0, 3), scattering: data.slice(4, 7) };
  };
}

export async function parseCore(
  bytes: Uint8Array,
  palette: Palette,
  report: ReportMemory | undefined,
  sourceBytes: number,
): Promise<Model> {
  // A contiguous Wasm vector and its transfer copies can exceed the wasm32
  // address space for large files. Keep the chunked parser for those jobs.
  if (bytes.length > 64 * 1024 ** 2)
    return parse(bytes, palette, report, sourceBytes);
  const core = await instantiate();
  report?.(sourceBytes + bytes.length);
  const input = core.input(bytes.length);
  new Uint8Array(core.memory.buffer, input, bytes.length).set(bytes);
  let size: number;
  try {
    size = core.parse();
  } catch (error) {
    if (error instanceof WebAssembly.RuntimeError)
      return parse(bytes, palette, report, sourceBytes);
    throw error;
  }
  const meta = JSON.parse(
    new TextDecoder().decode(
      new Uint8Array(core.memory.buffer, core.metadata(), size),
    ),
  );
  if (meta.error) throw Error(meta.error);
  palette.set(meta.filament);
  palette.set(meta.extruder, true);
  const { layers, tools, low, high } = meta;
  const count = layers.at(-1);
  report?.(sourceBytes + core.memory.buffer.byteLength + count * stride * 4);
  const segments = new Float32Array(
    core.memory.buffer,
    core.segments(),
    count * stride,
  );
  const chunks = [];
  for (let i = 0; i < segments.length; i += chunkSize * stride)
    chunks.push(segments.slice(i, i + chunkSize * stride));
  return { layers, tools, low, high, chunks, colors: palette.resolve() };
}
