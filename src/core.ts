import url from "../native/target/wasm32-unknown-unknown/release/fdm_preview.wasm?url";
import { optics, parseStream, slicer } from "./bridge.ts";
import type { ReportMemory } from "./path.ts";

let cached: Promise<WebAssembly.Module> | undefined;
// Layer workers share compiled code. Their memories and slicing state stay private.
export function reuseModule(module: WebAssembly.Module) {
  cached = Promise.resolve(module);
}
export function compileCore() {
  return (cached ??= loadModule());
}
async function loadModule() {
  const response = await fetch(url);
  if (!response.ok) throw Error("Cannot load preview core.");
  return response.headers.get("Content-Type")?.startsWith("application/wasm")
    ? WebAssembly.compileStreaming(response)
    : WebAssembly.compile(await response.arrayBuffer());
}
export async function loadMedium() {
  return optics(await compileCore());
}

export async function parseCore(
  bytes: Uint8Array,
  name: string,
  plate?: string,
  report?: ReportMemory,
) {
  return parseStream(await compileCore(), bytes, name, plate, report);
}
export async function loadSlicer(paint: Parameters<typeof slicer>[1]) {
  return slicer(await compileCore(), paint);
}
